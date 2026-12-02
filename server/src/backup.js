import { getDb } from './db.js'
import { decrypt, parseJson, now } from './utils.js'

/** 生成快照：全部数据 + 按负责人分组（公海单列） */
export async function buildSnapshot() {
  const db = getDb()
  const [users, roles, departments, fields, customers, followUps, logs, settings, pools, userPools] = await Promise.all([
    db.query('SELECT * FROM users ORDER BY created_at'),
    db.query('SELECT * FROM roles ORDER BY created_at'),
    db.query('SELECT * FROM departments ORDER BY sort_order'),
    db.query('SELECT * FROM custom_fields ORDER BY sort_order'),
    db.query('SELECT * FROM customers ORDER BY id'),
    db.query('SELECT * FROM follow_ups ORDER BY id'),
    db.query('SELECT * FROM operation_logs ORDER BY id'),
    db.query('SELECT * FROM settings ORDER BY key'),
    db.query('SELECT * FROM pools ORDER BY sort_order'),
    db.query('SELECT * FROM user_pools'),
  ])

  // 按负责人分组：公海一组，每个 owner 一组
  const groups = {}
  const pool = []
  for (const c of customers.rows) {
    if (c.owner_id == null) {
      pool.push(c)
    } else {
      const key = c.owner_id
      if (!groups[key]) {
        groups[key] = {
          owner_id: c.owner_id,
          owner_name: c.owner_name || c.owner_id,
          customers: [],
        }
      }
      groups[key].customers.push(c)
    }
  }
  const byOwner = Object.values(groups)

  const snapshot = {
    format: 'yunke-crm-pro-backup',
    version: 2,
    exported_at: now(),
    stats: {
      users: users.rows.length,
      roles: roles.rows.length,
      departments: departments.rows.length,
      custom_fields: fields.rows.length,
      customers: customers.rows.length,
      pool: pool.length,
      owner_groups: byOwner.length,
      follow_ups: followUps.rows.length,
      operation_logs: logs.rows.length,
      pools: pools.rows.length,
      user_pools: userPools.rows.length,
    },
    data: {
      users: users.rows,
      pools: pools.rows,
      user_pools: userPools.rows,
      roles: roles.rows,
      departments: departments.rows,
      custom_fields: fields.rows.map(f => ({ ...f, options: parseJson(f.options, []) })),
      settings: settings.rows,
      customers: customers.rows.map(c => ({ ...c, custom_data: parseJson(c.custom_data, {}) })),
      follow_ups: followUps.rows,
      operation_logs: logs.rows.map(l => ({ ...l, detail: parseJson(l.detail, null) })),
      // 分组视图，便于按负责人/公海单独恢复
      groups: {
        pool: { owner_id: null, owner_name: '公海', customers: pool.map(c => ({ ...c, custom_data: parseJson(c.custom_data, {}) })) },
        by_owner: byOwner.map(g => ({ ...g, customers: g.customers.map(c => ({ ...c, custom_data: parseJson(c.custom_data, {}) })) })),
      },
    },
  }
  return snapshot
}

/** 读取 WebDAV 配置（解密密码） */
export async function getBackupConfig() {
  const r = await getDb().query('SELECT * FROM backup_config WHERE id=$1', ['default'])
  const c = r.rows[0] || {}
  return {
    enabled: !!c.enabled,
    url: c.url || '',
    username: c.username || '',
    password: decrypt(c.password_enc),
    remote_dir: c.remote_dir || '/',
    frequency: c.frequency || 'daily',
    keep_count: c.keep_count ?? 10,
    last_backup_at: c.last_backup_at || null,
    last_error: c.last_error || null,
  }
}

/** WebDAV Basic Auth 头 */
function authHeader(username, password) {
  if (!username) return {}
  const token = Buffer.from(`${username}:${password}`).toString('base64')
  return { Authorization: `Basic ${token}` }
}

/** 规范化 WebDAV 目录 URL（去掉结尾斜杠） */
function normalizeUrl(url) {
  return String(url || '').replace(/\/+$/, '')
}

/** 测试 WebDAV 连接：PROPFIND 目录 */
export async function testWebDav(cfg) {
  const url = normalizeUrl(cfg.url)
  if (!url) throw new Error('请填写 WebDAV 地址')
  const res = await fetch(url, {
    method: 'PROPFIND',
    headers: { ...authHeader(cfg.username, cfg.password), Depth: '0' },
  })
  if (res.ok || res.status === 207) return { ok: true, status: res.status }
  throw new Error(`连接失败（HTTP ${res.status}），请检查地址/账号/密码`)
}

/** 确保远端目录存在（MKCOL，遇到已存在错误忽略） */
async function ensureDir(baseUrl, dir, auth) {
  const segments = String(dir || '').split('/').filter(Boolean)
  let cur = baseUrl
  for (const seg of segments) {
    cur += '/' + encodeURIComponent(seg)
    try {
      await fetch(cur, { method: 'MKCOL', headers: auth })
    } catch { /* 目录已存在或不支持，忽略，PUT 时再验证 */ }
  }
  return cur
}

/** 上传快照到 WebDAV，返回远端文件名 */
export async function uploadSnapshot(cfg, snapshot, filename) {
  const baseUrl = normalizeUrl(cfg.url)
  if (!baseUrl) throw new Error('未配置 WebDAV 地址')
  const auth = authHeader(cfg.username, cfg.password)
  const dirUrl = await ensureDir(baseUrl, cfg.remote_dir, auth)
  const fileUrl = `${dirUrl}/${encodeURIComponent(filename)}`
  const body = JSON.stringify(snapshot)
  const res = await fetch(fileUrl, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' },
    body,
  })
  if (!res.ok && res.status !== 201 && res.status !== 204) {
    throw new Error(`上传失败（HTTP ${res.status}）：${await res.text().catch(() => '')}`.slice(0, 200))
  }
  return { fileUrl, size: Buffer.byteLength(body, 'utf8') }
}

/** 列出 WebDAV 目录中的备份文件（解析 PROPFIND XML） */
export async function listRemoteBackups(cfg) {
  const baseUrl = normalizeUrl(cfg.url)
  const auth = authHeader(cfg.username, cfg.password)
  const dirUrl = await ensureDir(baseUrl, cfg.remote_dir, auth)
  const res = await fetch(dirUrl, {
    method: 'PROPFIND',
    headers: { ...auth, Depth: '1' },
  })
  if (!res.ok && res.status !== 207) throw new Error(`读取备份列表失败（HTTP ${res.status}）`)
  const xml = await res.text()
  // 从 <d:href>...</d:href> 和 <d:getcontentlength> 解析
  const items = []
  const re = /<[a-z]?:?href>([^<]+)<\/[a-z]?:?href>/gi
  let m
  while ((m = re.exec(xml))) {
    let href = m[1]
    try { href = decodeURIComponent(href) } catch {}
    const name = href.split('/').pop()
    if (name && /^crm-backup-.*\.json$/i.test(name)) {
      // 尝试匹配对应大小
      const sizeRe = new RegExp(`<[^>]*href>[^<]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^<]*</[^>]*>[\\s\\S]{0,400}?<[^>]*getcontentlength>([0-9]+)<`, 'i')
      const sm = xml.match(sizeRe)
      items.push({ name, size: sm ? Number(sm[1]) : 0, href })
    }
  }
  return items.sort((a, b) => b.name.localeCompare(a.name))
}

/** 从 WebDAV 下载备份快照 */
export async function downloadSnapshot(cfg, filename) {
  const baseUrl = normalizeUrl(cfg.url)
  const auth = authHeader(cfg.username, cfg.password)
  const dirUrl = await ensureDir(baseUrl, cfg.remote_dir, auth)
  const url = `${dirUrl}/${encodeURIComponent(filename)}`
  const res = await fetch(url, { method: 'GET', headers: auth })
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`)
  const text = await res.text()
  const snap = JSON.parse(text)
  if (snap.format !== 'yunke-crm-pro-backup') throw new Error('文件格式不正确，不是云客 CRM 备份')
  return snap
}

/** 清理云端旧备份（保留最近 keep_count 个） */
export async function pruneRemote(cfg, keepCount) {
  const list = await listRemoteBackups(cfg)
  if (list.length <= keepCount) return 0
  const baseUrl = normalizeUrl(cfg.url)
  const auth = authHeader(cfg.username, cfg.password)
  const dirUrl = await ensureDir(baseUrl, cfg.remote_dir, auth)
  let deleted = 0
  for (const item of list.slice(keepCount)) {
    try {
      await fetch(`${dirUrl}/${encodeURIComponent(item.name)}`, { method: 'DELETE', headers: auth })
      deleted++
    } catch { /* 忽略单个删除失败 */ }
  }
  return deleted
}

/** 执行一次完整备份（生成快照+上传+记历史），供手动与定时共用 */
export async function runBackup(trigger = 'manual') {
  const cfg = await getBackupConfig()
  if (!cfg.enabled || !cfg.url) throw new Error('备份未启用或未配置 WebDAV')
  const snapshot = await buildSnapshot()
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const filename = `crm-backup-${ts}.json`
  let result
  try {
    result = await uploadSnapshot(cfg, snapshot, filename)
    await getDb().query('UPDATE backup_config SET last_backup_at=$1, last_error=NULL, updated_at=$1 WHERE id=$2',
      [now(), 'default'])
    await getDb().query(
      `INSERT INTO backup_history (filename,size_bytes,trigger,status,stats,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [filename, result.size, trigger, 'success', JSON.stringify(snapshot.stats), now()])
    // 清理旧备份（best-effort）
    try { await pruneRemote(cfg, cfg.keep_count) } catch { /* ignore */ }
    return { ok: true, filename, size: result.size, stats: snapshot.stats }
  } catch (err) {
    await getDb().query('UPDATE backup_config SET last_error=$1, updated_at=$2 WHERE id=$3',
      [err.message, now(), 'default'])
    await getDb().query(
      `INSERT INTO backup_history (filename,trigger,status,error,created_at) VALUES ($1,$2,$3,$4,$5)`,
      [filename, trigger, 'failed', err.message, now()])
    throw err
  }
}
