import { Router } from 'express'
import { getDb } from '../db.js'
import { requireAuth, requireManage, writeLog } from '../auth.js'
import { encrypt, now, parseJson } from '../utils.js'
import {
  buildSnapshot, getBackupConfig, testWebDav, runBackup,
  listRemoteBackups, downloadSnapshot, pruneRemote,
} from '../backup.js'
import { restoreSnapshot } from '../restore.js'

const router = Router()
router.use(requireAuth, requireManage)

/** GET /api/admin/backup/config */
router.get('/config', async (req, res, next) => {
  try {
    const cfg = await getBackupConfig()
    // 不回传明文密码，只告诉前端是否已配置
    res.json({ config: { ...cfg, password: cfg.password ? '********' : '', has_password: !!cfg.password } })
  } catch (err) { next(err) }
})

/** PUT /api/admin/backup/config —— 保存 WebDAV 配置 */
router.put('/config', async (req, res, next) => {
  try {
    const { enabled, url, username, password, remote_dir, frequency, keep_count } = req.body || {}
    if (enabled && !url) return res.status(400).json({ message: '启用备份需填写 WebDAV 地址' })
    if (!['off', 'hourly', '6hours', 'daily', 'weekly'].includes(frequency)) {
      return res.status(400).json({ message: '备份频率非法' })
    }
    const cfg = await getBackupConfig()
    const pwdToSave = password && password !== '********' ? password : cfg.password
    await getDb().query(
      `UPDATE backup_config
       SET enabled=$1, url=$2, username=$3, password_enc=$4, remote_dir=$5,
           frequency=$6, keep_count=$7, last_error=NULL, updated_at=$8
       WHERE id='default'`,
      [!!enabled, String(url || '').trim(), String(username || '').trim(),
       encrypt(pwdToSave), String(remote_dir || '/').trim(), frequency,
       Math.max(1, Math.min(100, Number(keep_count) || 10)), now()])
    await writeLog({ user: req.user, action: 'backup_config', targetType: 'backup',
      detail: { enabled, url, frequency }, ip: null })
    res.json({ message: '备份配置已保存' })
  } catch (err) { next(err) }
})

/** POST /api/admin/backup/test —— 测试 WebDAV 连接（用已保存配置，或用请求里的临时配置） */
router.post('/test', async (req, res, next) => {
  try {
    const saved = await getBackupConfig()
    const cfg = {
      url: req.body?.url || saved.url,
      username: req.body?.username || saved.username,
      password: req.body?.password && req.body.password !== '********' ? req.body.password : saved.password,
      remote_dir: req.body?.remote_dir || saved.remote_dir,
    }
    await testWebDav(cfg)
    res.json({ message: '连接成功' })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

/** POST /api/admin/backup/run —— 立即备份 */
router.post('/run', async (req, res, next) => {
  try {
    const result = await runBackup('manual')
    await writeLog({ user: req.user, action: 'backup_run', targetType: 'backup',
      detail: { filename: result.filename, size: result.size }, ip: null })
    res.json({ message: `备份成功：${result.filename}`, ...result })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

/** GET /api/admin/backup/history —— 本地备份历史 */
router.get('/history', async (req, res, next) => {
  try {
    const r = await getDb().query(
      'SELECT * FROM backup_history ORDER BY created_at DESC LIMIT 50')
    res.json({ list: r.rows.map(x => ({ ...x, stats: parseJson(x.stats, null) })) })
  } catch (err) { next(err) }
})

/** GET /api/admin/backup/remote —— 列出云端备份文件 */
router.get('/remote', async (req, res, next) => {
  try {
    const cfg = await getBackupConfig()
    const list = await listRemoteBackups(cfg)
    res.json({ list })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

/** GET /api/admin/backup/snapshot —— 下载当前快照（本地文件，不上传） */
router.get('/snapshot', async (req, res, next) => {
  try {
    const snap = await buildSnapshot()
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="crm-snapshot-${new Date().toISOString().slice(0, 10)}.json"`)
    res.send(JSON.stringify(snap, null, 2))
  } catch (err) { next(err) }
})

/** POST /api/admin/backup/prune —— 手动清理云端旧备份 */
router.post('/prune', async (req, res, next) => {
  try {
    const cfg = await getBackupConfig()
    const n = await pruneRemote(cfg, cfg.keep_count)
    res.json({ message: `已清理 ${n} 个旧备份`, deleted: n })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

/** GET /api/admin/backup/preview —— 预览某个云端备份的内容统计（恢复前确认） */
router.post('/preview', async (req, res, next) => {
  try {
    const { filename } = req.body || {}
    if (!filename) return res.status(400).json({ message: '请选择备份文件' })
    let snap
    if (filename === '__local_upload__' && req.body.snapshot) {
      snap = req.body.snapshot
    } else {
      const cfg = await getBackupConfig()
      snap = await downloadSnapshot(cfg, filename)
    }
    // 汇总按负责人/公海的分组统计，供前端展示
    const groups = snap.data?.groups || {}
    res.json({
      exported_at: snap.exported_at,
      stats: snap.stats,
      pool_count: (groups.pool?.customers || []).length,
      owner_groups: (groups.by_owner || []).map(g => ({
        owner_id: g.owner_id, owner_name: g.owner_name, count: g.customers.length,
      })),
      // 可选负责人列表（从备份的 users 中取）
      members: (snap.data?.users || []).map(u => ({ id: u.id, display_name: u.display_name })),
    })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

/** POST /api/admin/backup/restore —— 从云端或上传的快照恢复 */
router.post('/restore', async (req, res, next) => {
  try {
    const { filename, snapshot, scope, owner_ids, mode } = req.body || {}
    if (!filename && !snapshot) return res.status(400).json({ message: '请选择备份来源' })
    let snap = snapshot
    if (!snap) {
      const cfg = await getBackupConfig()
      snap = await downloadSnapshot(cfg, filename)
    }
    const result = await restoreSnapshot(snap, {
      scope: scope || 'full', owner_ids: owner_ids || [], mode: mode || 'merge',
    }, req.user)
    await writeLog({ user: req.user, action: 'restore', targetType: 'backup',
      detail: { filename, scope, mode, ...result }, ip: null })
    res.json({ message: `恢复完成：${result.customersRestored} 个客户、${result.followUpsRestored} 条跟进`, ...result })
  } catch (err) { res.status(400).json({ message: err.message }) }
})

export default router
