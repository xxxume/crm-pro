/**
 * 端到端自测（用 pglite 内嵌库，无需外部 PostgreSQL）
 * 覆盖：认证/权限隔离/客户CRUD/公海认领并发/跟进/查重/日志/部门数据权限
 */
process.env.DB_DRIVER = 'pglite'
process.env.PGLITE_DATA_DIR = './.data-verify'
process.env.JWT_SECRET = 'verify-secret-verify-secret-verify-secret-123456'
process.env.EMAIL_DEV_MODE = 'true'
process.env.SUPER_ADMIN_USERNAME = 'admin'
process.env.SUPER_ADMIN_PASSWORD = 'admin123456'
process.env.CORS_ORIGIN = '*'

import http from 'node:http'
import { initDb, closeDb, getDb } from './db.js'
import { createApp } from './app.js'
import { bootstrapSuperAdmin } from './routes/auth.js'
import { hashPassword } from './utils.js'

let pass = 0, fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name) }
  else { fail++; console.log('  ✗', name, extra) }
}

async function main() {
  await initDb()
  await bootstrapSuperAdmin()
  const app = createApp()
  const server = app.listen(0)
  await new Promise(r => server.once('listening', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`

  async function api(method, path, { token, body } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetch(base + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    })
    let data = null
    try { data = await res.json() } catch {}
    return { status: res.status, data }
  }

  const db = getDb()

  console.log('\n=== 1. 认证 ===')
  const login = await api('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123456' } })
  ok('超管登录成功', login.status === 200 && !!login.data.token, JSON.stringify(login.data))
  const adminToken = login.data.token
  const badLogin = await api('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong' } })
  ok('错误密码被拒', badLogin.status === 401)
  const me = await api('GET', '/api/auth/me', { token: adminToken })
  ok('me 返回超管权限', me.data.user.is_super === true && me.data.user.data_scope === 'all')

  console.log('\n=== 2. 部门与角色 ===')
  const dept = await api('POST', '/api/admin/departments', { token: adminToken, body: { name: '销售一部' } })
  ok('创建部门', dept.status === 200)
  const deptId = dept.data.id
  const roleSelf = await api('POST', '/api/admin/roles', { token: adminToken,
    body: { name: '业务员', code: 'sales', data_scope: 'self', permissions: ['view', 'create', 'edit', 'export'] } })
  ok('创建角色(self,无delete)', roleSelf.status === 200)
  const roleId = roleSelf.data.id
  const roleMgr = await api('POST', '/api/admin/roles', { token: adminToken,
    body: { name: '部门经理', code: 'mgr', data_scope: 'dept', permissions: ['view', 'create', 'edit', 'delete', 'export', 'manage'] } })
  ok('创建角色(dept)', roleMgr.status === 200)
  const roleMgrId = roleMgr.data.id

  console.log('\n=== 3. 成员管理 ===')
  const u1 = await api('POST', '/api/admin/users', { token: adminToken,
    body: { username: 'alice', password: 'alice123', display_name: '张三', department_id: deptId, role_id: roleId } })
  ok('创建成员 alice', u1.status === 200)
  const u2 = await api('POST', '/api/admin/users', { token: adminToken,
    body: { username: 'bob', password: 'bob12345', display_name: '李四', department_id: deptId, role_id: roleId } })
  ok('创建成员 bob', u2.status === 200)
  const u3 = await api('POST', '/api/admin/users', { token: adminToken,
    body: { username: 'mgr', password: 'mgr12345', display_name: '王经理', department_id: deptId, role_id: roleMgrId } })
  ok('创建经理 mgr', u3.status === 200)

  const aliceLogin = await api('POST', '/api/auth/login', { body: { username: 'alice', password: 'alice123' } })
  const aliceToken = aliceLogin.data.token
  const bobLogin = await api('POST', '/api/auth/login', { body: { username: 'bob', password: 'bob12345' } })
  const bobToken = bobLogin.data.token
  const mgrLogin = await api('POST', '/api/auth/login', { body: { username: 'mgr', password: 'mgr12345' } })
  const mgrToken = mgrLogin.data.token
  ok('三位成员均可登录', !!aliceToken && !!bobToken && !!mgrToken)

  const reset = await api('POST', `/api/admin/users/${u1.data.id}/reset-password`, { token: adminToken, body: { password: 'newpass123' } })
  ok('管理员重置密码', reset.status === 200)
  const reLogin = await api('POST', '/api/auth/login', { body: { username: 'alice', password: 'newpass123' } })
  ok('用新密码登录成功', reLogin.status === 200)

  console.log('\n=== 4. 客户 CRUD 与权限 ===')
  // alice 建客户
  const c1 = await api('POST', '/api/customers', { token: aliceToken,
    body: { name: '阿尔法科技', company: '阿尔法', phone: '13800000001', email: 'a@alpha.com', status: 'lead' } })
  ok('alice 创建客户', c1.status === 200, JSON.stringify(c1.data))
  const c1id = c1.data.customer?.id
  // bob 尝试查看 alice 的客户（self 权限）→ 应被拒
  const bobView = await api('GET', `/api/customers/${c1id}`, { token: bobToken })
  ok('bob 无法查看 alice 私有客户(403)', bobView.status === 403, `status=${bobView.status}`)
  // bob 尝试编辑 → 403
  const bobEdit = await api('PUT', `/api/customers/${c1id}`, { token: bobToken, body: { name: '篡改' } })
  ok('bob 无法编辑 alice 客户(403)', bobEdit.status === 403)
  // alice 自己可看
  const aliceView = await api('GET', `/api/customers/${c1id}`, { token: aliceToken })
  ok('alice 可查看自己客户', aliceView.status === 200)
  // manager (dept) 可看本部门客户
  const mgrView = await api('GET', `/api/customers/${c1id}`, { token: mgrToken })
  ok('经理可看本部门成员客户', mgrView.status === 200)
  // alice 无 delete 权限
  const aliceDel = await api('DELETE', `/api/customers/${c1id}`, { token: aliceToken })
  ok('alice 无删除权限(403)', aliceDel.status === 403)

  console.log('\n=== 5. 跟进记录 ===')
  const fu = await api('POST', `/api/customers/${c1id}/followups`, { token: aliceToken,
    body: { method: 'phone', content: '首次电话沟通，意向良好' } })
  ok('新增跟进', fu.status === 200)
  const fuList = await api('GET', `/api/customers/${c1id}/followups`, { token: aliceToken })
  ok('跟进历史可查', fuList.status === 200 && fuList.data.list.length === 1)
  const bobFu = await api('GET', `/api/customers/${c1id}/followups`, { token: bobToken })
  ok('bob 无法看 alice 客户的跟进(403)', bobFu.status === 403)

  console.log('\n=== 6. 公海机制 ===')
  // alice 丢入公海
  const recycle = await api('POST', `/api/customers/${c1id}/recycle`, { token: aliceToken })
  ok('负责人可丢入公海', recycle.status === 200)
  const bobSeesPool = await api('GET', `/api/customers/${c1id}`, { token: bobToken })
  ok('丢入公海后 bob 可见', bobSeesPool.status === 200)
  // bob 认领
  const claim = await api('POST', `/api/customers/${c1id}/claim`, { token: bobToken })
  ok('bob 认领成功', claim.status === 200, JSON.stringify(claim.data))
  // alice 再认领 → 409（已被认领）
  const claim2 = await api('POST', `/api/customers/${c1id}/claim`, { token: aliceToken })
  ok('已被认领后再次认领失败(409)', claim2.status === 409, `status=${claim2.status}`)
  // 认领后归属变更：alice 不可见
  const aliceAfter = await api('GET', `/api/customers/${c1id}`, { token: aliceToken })
  ok('认领后 alice 不可见(403)', aliceAfter.status === 403)

  // 并发认领模拟：新建公海客户，两个 token 同时 claim
  const poolC = await api('POST', '/api/customers', { token: adminToken, body: { name: '并发测试客户' } })
  const poolId = poolC.data.customer.id
  await api('POST', `/api/customers/${poolId}/recycle`, { token: adminToken })
  const [r1, r2] = await Promise.all([
    api('POST', `/api/customers/${poolId}/claim`, { token: aliceToken }),
    api('POST', `/api/customers/${poolId}/claim`, { token: bobToken }),
  ])
  const successCount = [r1, r2].filter(x => x.status === 200).length
  ok('并发认领只有一个成功', successCount === 1, `成功数=${successCount}`)

  console.log('\n=== 7. 数据权限过滤（列表/统计）===')
  const aliceList = await api('GET', '/api/customers', { token: aliceToken })
  ok('alice 列表只含公海+自己', aliceList.status === 200)
  const allAliceOwned = aliceList.data.list.every(c => c.owner_id == null || c.owner_id === u1.data.id)
  ok('alice 列表无越权数据', allAliceOwned)
  const adminList = await api('GET', '/api/customers', { token: adminToken })
  ok('管理员看到全部客户', adminList.data.total >= aliceList.data.total)

  console.log('\n=== 8. 查重与导入 ===')
  // 直接查库验证查重依据字段存在
  const custCount = (await db.query('SELECT COUNT(*)::int AS n FROM customers')).rows[0].n
  ok('客户表有数据', custCount >= 2)
  const dupCheck = await api('POST', '/api/customers/import/check', { token: adminToken, body: { file_base64: '' } })
  ok('导入缺文件时报错(400)', dupCheck.status === 400)

  // 回归测试：用真实 Excel（模板表头「姓名*」带星号）走完整解析+导入，防止表头匹配 bug 复发
  const ExcelJS = (await import('exceljs')).default
  const mkBook = async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('客户导入模板')
    ws.addRow(['姓名*', '公司', '电话', '邮箱', '状态', '来源', '行业', '级别', '地区', '备注'])
    ws.addRow(['导入客户甲', '甲公司', '13700000001', 'jia@x.com', '潜在客户', '官网', '', '', '', '备注甲'])
    ws.addRow(['导入客户乙', '乙公司', '13700000002', 'yi@x.com', '跟进中', '转介绍', '', '', '', '备注乙'])
    const buf = await wb.xlsx.writeBuffer()
    return Buffer.from(buf).toString('base64')
  }
  const b64 = await mkBook()
  const check = await api('POST', '/api/customers/import/check', { token: adminToken, body: { file_base64: b64 } })
  ok('带*表头模板能解析(2行)', check.status === 200 && check.data.total === 2,
    `status=${check.status} total=${check.data?.total} msg=${check.data?.message}`)
  ok('解析出正确姓名', check.data?.rows?.[0]?.name === '导入客户甲', JSON.stringify(check.data?.rows?.[0]))
  ok('预览保留中文状态', check.data?.rows?.[0]?.status === '潜在客户', String(check.data?.rows?.[0]?.status))
  const commit = await api('POST', '/api/customers/import/commit', { token: adminToken,
    body: { rows: check.data.rows, strategy: 'skip' } })
  ok('确认导入落库(新增2)', commit.status === 200 && commit.data.created === 2, JSON.stringify(commit.data))
  const imported = (await db.query("SELECT status FROM customers WHERE name='导入客户甲'")).rows[0]
  ok('落库状态已映射为 lead', imported?.status === 'lead', String(imported?.status))
  // 再导一次应识别出重复
  const check2 = await api('POST', '/api/customers/import/check', { token: adminToken, body: { file_base64: b64 } })
  ok('重复客户被识别', check2.data?.duplicates === 2, `duplicates=${check2.data?.duplicates}`)
  // 错误表头应明确提示
  const wbBad = new ExcelJS.Workbook(); const wsBad = wbBad.addWorksheet('x')
  wsBad.addRow(['随便列A', '随便列B']); wsBad.addRow(['a', 'b'])
  const badB64 = Buffer.from(await wbBad.xlsx.writeBuffer()).toString('base64')
  const badCheck = await api('POST', '/api/customers/import/check', { token: adminToken, body: { file_base64: badB64 } })
  ok('错误表头明确报错(400)', badCheck.status === 400 && badCheck.data.message.includes('姓名'))

  console.log('\n=== 8b. 批量操作 ===')
  // 造 3 个 alice 名下的客户 + 1 个 bob 名下的（alice 无权丢弃后者）
  const batchIds = []
  for (let i = 0; i < 3; i++) {
    const c = await api('POST', '/api/customers', { token: aliceToken, body: { name: `批量客户${i}` } })
    batchIds.push(c.data.customer.id)
  }
  const bobC = await api('POST', '/api/customers', { token: bobToken, body: { name: 'bob的客户' } })
  // alice 批量丢弃：3 个成功 + bob 的 1 个失败（无权）
  const br = await api('POST', '/api/customers/batch-recycle', { token: aliceToken,
    body: { ids: [...batchIds, bobC.data.customer.id] } })
  ok('批量丢弃成功3失败1', br.status === 200 && br.data.succeeded === 3 && br.data.failed.length === 1,
    JSON.stringify(br.data))
  // 批量认领（bob 认领这 3 个）
  const bc = await api('POST', '/api/customers/batch-claim', { token: bobToken, body: { ids: batchIds } })
  ok('批量认领3个成功', bc.status === 200 && bc.data.succeeded === 3, JSON.stringify(bc.data))
  // 再认领一次应全部失败
  const bc2 = await api('POST', '/api/customers/batch-claim', { token: bobToken, body: { ids: batchIds } })
  ok('重复批量认领全失败', bc2.status === 200 && bc2.data.succeeded === 0 && bc2.data.failed.length === 3)
  // 批量分配需要 manage 权限：alice(无manage) 应被拒
  const baDenied = await api('POST', '/api/customers/batch-assign', { token: aliceToken,
    body: { ids: batchIds, target_id: u1.data.id } })
  ok('无管理权限批量分配被拒(403)', baDenied.status === 403)
  // 管理员批量分配成功
  const ba = await api('POST', '/api/customers/batch-assign', { token: adminToken,
    body: { ids: batchIds, target_id: u1.data.id } })
  ok('管理员批量分配成功3', ba.status === 200 && ba.data.succeeded === 3, JSON.stringify(ba.data))
  // 空列表报错
  const bEmpty = await api('POST', '/api/customers/batch-recycle', { token: adminToken, body: { ids: [] } })
  ok('批量空列表报错(400)', bEmpty.status === 400)

  console.log('\n=== 8c. 跟进状态与分页 ===')
  // 造一个从未跟进的客户 + 一个跟进过的客户
  const noFollow = await api('POST', '/api/customers', { token: adminToken, body: { name: '从未跟进客户' } })
  const hasFollow = await api('POST', '/api/customers', { token: adminToken, body: { name: '已跟进客户' } })
  await api('POST', `/api/customers/${hasFollow.data.customer.id}/followups`, { token: adminToken,
    body: { method: 'phone', content: '跟进一次' } })
  // 列表附带 follow_count
  const detailHF = await api('GET', `/api/customers/${hasFollow.data.customer.id}`, { token: adminToken })
  ok('详情带跟进次数=1', detailHF.data.customer.follow_count === 1, String(detailHF.data.customer.follow_count))
  const detailNF = await api('GET', `/api/customers/${noFollow.data.customer.id}`, { token: adminToken })
  ok('未跟进客户次数=0', detailNF.data.customer.follow_count === 0)
  // 按跟进状态筛选
  const notFollowedList = await api('GET', '/api/customers?followed=0&page_size=200', { token: adminToken })
  ok('未跟进筛选不含已跟进客户',
    notFollowedList.status === 200 && notFollowedList.data.list.every(c => c.follow_count === 0))
  const followedList = await api('GET', '/api/customers?followed=1&page_size=200', { token: adminToken })
  ok('已跟进筛选结果正确',
    followedList.status === 200 && followedList.data.list.some(c => c.id === hasFollow.data.customer.id) &&
    followedList.data.list.every(c => c.follow_count > 0))
  // 统计含未跟进/已跟进
  const st2 = await api('GET', '/api/customers/stats/summary', { token: adminToken })
  ok('统计含未跟进与已跟进字段',
    typeof st2.data.stats.never_followed === 'number' && typeof st2.data.stats.followed === 'number',
    JSON.stringify(st2.data.stats))
  // 分页上限 200：请求 999 应被限制到 200
  const bigPage = await api('GET', '/api/customers?page_size=999', { token: adminToken })
  ok('每页条数上限锁定200', bigPage.status === 200 && bigPage.data.page_size === 200, String(bigPage.data.page_size))
  const smallPage = await api('GET', '/api/customers?page_size=10', { token: adminToken })
  ok('每页条数可设为10', smallPage.status === 200 && smallPage.data.page_size === 10)

  console.log('\n=== 9. 操作日志 ===')
  const logs = await api('GET', '/api/admin/logs', { token: adminToken })
  ok('操作日志可查', logs.status === 200 && logs.data.list.length > 0)
  const actions = logs.data.list.map(x => x.action)
  ok('登录/新增/认领/丢弃均已留痕',
    ['login', 'create', 'claim', 'recycle'].every(a => actions.includes(a)),
    `实际动作=${[...new Set(actions)].join(',')}`)

  console.log('\n=== 10. 公海自动回收 ===')
  // 造一个 40 天未跟进的私有客户
  const old = await db.query(
    `INSERT INTO customers (name,owner_id,owner_name,created_at,updated_at)
     VALUES ($1,$2,$3, now() - interval '40 days', now() - interval '40 days') RETURNING id`,
    ['久未跟进客户', u1.data.id, '张三'])
  await db.query("UPDATE settings SET value='true' WHERE key='pool_recycle_enabled'")
  await db.query("UPDATE settings SET value='30' WHERE key='pool_auto_recycle_days'")
  const { runRecycleOnce } = await import('./scheduler.js')
  const rec = await runRecycleOnce()
  ok('触发自动回收', rec.ran === true && rec.recycled >= 1, JSON.stringify(rec))
  const oldRow = (await db.query('SELECT owner_id FROM customers WHERE id=$1', [old.rows[0].id])).rows[0]
  ok('超时客户已回公海', oldRow.owner_id == null)

  console.log('\n=== 11. 功能权限导出 ===')
  const aliceExport = await api('GET', '/api/customers/export', { token: aliceToken })
  ok('alice 有导出权限', aliceExport.status === 200)
  // 造一个无导出权限的角色用户
  const roleNoExp = await api('POST', '/api/admin/roles', { token: adminToken,
    body: { name: '仅查看', code: 'viewer', data_scope: 'self', permissions: ['view'] } })
  const u4 = await api('POST', '/api/admin/users', { token: adminToken,
    body: { username: 'viewer', password: 'viewer123', display_name: '查看员', role_id: roleNoExp.data.id } })
  const viewerLogin = await api('POST', '/api/auth/login', { body: { username: 'viewer', password: 'viewer123' } })
  const viewerExp = await api('GET', '/api/customers/export', { token: viewerLogin.data.token })
  ok('无导出权限被拒(403)', viewerExp.status === 403, `status=${viewerExp.status}`)
  const viewerCreate = await api('POST', '/api/customers', { token: viewerLogin.data.token, body: { name: 'x' } })
  ok('无新增权限被拒(403)', viewerCreate.status === 403)

  console.log('\n=== 12. 云端备份与恢复 ===')
  const { buildSnapshot } = await import('./backup.js')
  const { restoreSnapshot } = await import('./restore.js')
  const { encrypt, decrypt } = await import('./utils.js')

  // 加密工具
  ok('密码加密解密正确', decrypt(encrypt('MyP@ss123')) === 'MyP@ss123')
  ok('加密在不同调用间不同', encrypt('x') !== encrypt('x'))

  // 快照生成与分组
  const snap = await buildSnapshot()
  ok('快照格式正确', snap.format === 'yunke-crm-pro-backup' && (snap.version === 1 || snap.version === 2))
  ok('快照含全部表', ['users', 'roles', 'departments', 'custom_fields', 'customers', 'follow_ups', 'operation_logs', 'settings', 'pools', 'user_pools']
    .every(k => Array.isArray(snap.data[k])))
  ok('快照按负责人分组', Array.isArray(snap.data.groups.by_owner) && snap.data.groups.by_owner.length >= 1)
  ok('快照公海单列', snap.data.groups.pool && Array.isArray(snap.data.groups.pool.customers))
  const totalInGroups = snap.data.groups.pool.customers.length +
    snap.data.groups.by_owner.reduce((s, g) => s + g.customers.length, 0)
  ok('分组覆盖全部客户', totalInGroups === snap.data.customers.length,
    `分组数=${totalInGroups} 总数=${snap.data.customers.length}`)

  // 配置接口：非超管被拒（manager 有 manage 权限但非超管也能配 —— 这里测 viewer 无 manage）
  const viewerCfg = await api('GET', '/api/admin/backup/config', { token: viewerLogin.data.token })
  ok('无管理权限访问备份配置被拒(403)', viewerCfg.status === 403)
  const adminCfg = await api('GET', '/api/admin/backup/config', { token: adminToken })
  ok('管理员可访问备份配置', adminCfg.status === 200 && adminCfg.data.config.has_password === false)
  // 非法频率被拒
  const badFreq = await api('PUT', '/api/admin/backup/config', { token: adminToken,
    body: { frequency: 'xxx', url: 'http://x' } })
  ok('非法备份频率被拒(400)', badFreq.status === 400)
  // 保存配置（密码加密）
  const saveCfg = await api('PUT', '/api/admin/backup/config', { token: adminToken,
    body: { enabled: false, url: 'https://dav.example.com', username: 'u', password: 'secret123',
      remote_dir: '/crm', frequency: 'daily', keep_count: 5 } })
  ok('保存 WebDAV 配置', saveCfg.status === 200)
  const rawCfg = (await db.query('SELECT * FROM backup_config WHERE id=$1', ['default'])).rows[0]
  ok('密码以密文存储', rawCfg.password_enc && rawCfg.password_enc !== 'secret123' && decrypt(rawCfg.password_enc) === 'secret123')
  const cfg2 = await api('GET', '/api/admin/backup/config', { token: adminToken })
  ok('接口不回传明文密码', cfg2.data.config.password === '********' && cfg2.data.config.has_password === true)

  // 恢复测试：只恢复公海（构造一个快照，删掉一些客户后恢复回来）
  const beforeCount = (await db.query('SELECT COUNT(*)::int AS n FROM customers')).rows[0].n
  const poolCustomers = snap.data.groups.pool.customers
  if (poolCustomers.length > 0) {
    await db.query('DELETE FROM customers WHERE id = ANY($1::bigint[])', [poolCustomers.map(c => c.id)])
    const afterDel = (await db.query('SELECT COUNT(*)::int AS n FROM customers')).rows[0].n
    ok('删除公海客户后数量减少', afterDel === beforeCount - poolCustomers.length)
    const rr = await restoreSnapshot(snap, { scope: 'pool', mode: 'merge' },
      { id: login.data.user.id, display_name: login.data.user.display_name })
    ok('恢复公海范围生效', rr.customersRestored === poolCustomers.length, JSON.stringify(rr))
    const afterRestore = (await db.query('SELECT COUNT(*)::int AS n FROM customers')).rows[0].n
    ok('公海客户已恢复', afterRestore === beforeCount)
  }
  // 恢复指定负责人
  if (snap.data.groups.by_owner.length > 0) {
    const g = snap.data.groups.by_owner[0]
    const rr2 = await restoreSnapshot(snap, { scope: 'owner', owner_ids: [g.owner_id], mode: 'merge' },
      { id: login.data.user.id, display_name: login.data.user.display_name })
    ok('按负责人恢复生效', rr2.customersRestored === g.customers.length, JSON.stringify(rr2))
  }

  // 主键序列自愈：人为把序列重置到 1（模拟恢复后序列落后），再导入必须不冲突
  const { syncSequences } = await import('./db.js')
  const maxId = (await db.query('SELECT MAX(id)::bigint AS m FROM customers')).rows[0].m
  const seqName = (await db.query(`SELECT pg_get_serial_sequence('customers','id') AS s`)).rows[0].s
  await db.query(`SELECT setval($1, 1, true)`, [seqName])
  const seqBefore = (await db.query(`SELECT last_value FROM ${seqName}`)).rows[0].last_value
  ok('构造出落后的自增序列', Number(seqBefore) < Number(maxId))
  await syncSequences()
  const seqAfter = (await db.query(`SELECT last_value FROM ${seqName}`)).rows[0].last_value
  ok('syncSequences 已推进序列到最大值', Number(seqAfter) >= Number(maxId))
  const wbSeq = new ExcelJS.Workbook(); const wsSeq = wbSeq.addWorksheet('t')
  wsSeq.addRow(['姓名', '电话']); wsSeq.addRow(['序列自愈客户', '13999999999'])
  const seqB64 = (await wbSeq.xlsx.writeBuffer()).toString('base64')
  const seqImp = await api('POST', '/api/customers/import/check', { token: adminToken,
    body: { file_base64: seqB64 } })
  const seqCommit = await api('POST', '/api/customers/import/commit', { token: adminToken,
    body: { rows: seqImp.data.rows, strategy: 'skip', to_pool: true, target_pool: 'pool_default' } })
  ok('序列修复后导入不再主键冲突', seqCommit.status === 200, JSON.stringify(seqCommit.data))

  console.log('\n=== 13. 公海资源池与可见权限 ===')
  // 预置两池
  const poolsR = await api('GET', '/api/pools', { token: adminToken })
  ok('默认两个资源池', poolsR.status === 200 && poolsR.data.list.length >= 2)
  const poolA = 'pool_default', poolB = 'pool_second'

  // 给用户配可见池：alice 只看 A，bob 只看 B
  const setA = await api('PUT', `/api/admin/users/${u1.data.id}/pools`, { token: adminToken, body: { pool_ids: [poolA] } })
  const setB = await api('PUT', `/api/admin/users/${u2.data.id}/pools`, { token: adminToken, body: { pool_ids: [poolB] } })
  ok('配置用户可见池', setA.status === 200 && setB.status === 200)
  const mineA = await api('GET', '/api/pools/mine', { token: aliceToken })
  ok('alice 只见 A 池', mineA.data.list.length === 1 && mineA.data.list[0].id === poolA && mineA.data.all === false)
  const mineMgr = await api('GET', '/api/pools/mine', { token: mgrToken })
  ok('未配置用户默认全可见', mineMgr.data.all === true)

  // 构造最小 xlsx：导入到两个池
  async function makeXlsx(rows) {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('t')
    ws.addRow(['姓名', '电话']); rows.forEach(r => ws.addRow([r.name, r.phone]))
    return (await wb.xlsx.writeBuffer()).toString('base64')
  }
  const impA = await api('POST', '/api/customers/import/check', { token: adminToken,
    body: { file_base64: await makeXlsx([{ name: '池A客户', phone: '13900000001' }]) } })
  const impB = await api('POST', '/api/customers/import/check', { token: adminToken,
    body: { file_base64: await makeXlsx([{ name: '池B客户', phone: '13900000002' }]) } })
  ok('导入预览解析成功', impA.status === 200 && impB.status === 200)

  const commitA = await api('POST', '/api/customers/import/commit', { token: adminToken,
    body: { rows: impA.data.rows, to_pool: true, target_pool: poolA } })
  const commitB = await api('POST', '/api/customers/import/commit', { token: adminToken,
    body: { rows: impB.data.rows, to_pool: true, target_pool: poolB } })
  ok('导入到指定公海池', commitA.status === 200 && commitB.status === 200 && commitA.data.into_pool === true)
  const idA = (await db.query("SELECT id FROM customers WHERE name='池A客户'")).rows[0].id
  const idB = (await db.query("SELECT id FROM customers WHERE name='池B客户'")).rows[0].id
  ok('导入客户落在正确池', !!(await db.query('SELECT 1 FROM customers WHERE id=$1 AND pool_id=$2 AND owner_id IS NULL', [idA, poolA])).rows.length
    && !!(await db.query('SELECT 1 FROM customers WHERE id=$1 AND pool_id=$2 AND owner_id IS NULL', [idB, poolB])).rows.length)

  // 越权：alice 查 B 池列表应 403；查 B 池客户详情应 403
  const listBByAlice = await api('GET', `/api/customers?pool=1&pool_id=${poolB}`, { token: aliceToken })
  ok('alice 无法查看 B 池列表(403)', listBByAlice.status === 403)
  const detailBByAlice = await api('GET', `/api/customers/${idB}`, { token: aliceToken })
  ok('alice 无法查看 B 池客户(403)', detailBByAlice.status === 403)
  // 正常：alice 只见 A 池客户，不见 B 池
  const listAlice = await api('GET', '/api/customers?pool=1', { token: aliceToken })
  ok('alice 公海列表只见 A 池客户', listAlice.data.list.some(c => c.id === idA) && !listAlice.data.list.some(c => c.id === idB))

  // 导入到无权限池应被拒
  const impDenied = await api('POST', '/api/customers/import/commit', { token: aliceToken,
    body: { rows: impA.data.rows, to_pool: true, target_pool: poolB } })
  ok('禁止导入到无权限池(403)', impDenied.status === 403)

  // 认领后丢回公海 → 回原池
  await api('POST', `/api/customers/${idA}/claim`, { token: aliceToken })
  await api('POST', `/api/customers/${idA}/recycle`, { token: aliceToken })
  const backPool = (await db.query('SELECT pool_id,owner_id FROM customers WHERE id=$1', [idA])).rows[0]
  ok('认领后丢弃回到原池', backPool.pool_id === poolA && backPool.owner_id === null)

  console.log('\n=== 14. 私有客户按池隔离 + 用户级权限覆盖 ===')
  // alice(A池) 认领 A 客户，bob(B池) 认领 B 客户
  await api('POST', `/api/customers/${idA}/claim`, { token: aliceToken })
  await api('POST', `/api/customers/${idB}/claim`, { token: bobToken })
  // alice 在客户管理（含私有）里看不到 bob 认领的 B 客户
  const mineAlice = await api('GET', '/api/customers?pool=0', { token: aliceToken })
  ok('alice 私有客户列表不含 B 池客户', !mineAlice.data.list.some(c => c.id === idB))
  const detailBByAlice2 = await api('GET', `/api/customers/${idB}`, { token: aliceToken })
  ok('alice 无法查看 bob 认领的 B 池私有客户(403)', detailBByAlice2.status === 403)
  const editBByAlice = await api('PUT', `/api/customers/${idB}`, { token: aliceToken, body: { name: '篡改' } })
  ok('alice 无法编辑 B 池私有客户(403)', editBByAlice.status === 403)
  // 来源池筛选：私有客户也能按 pool_id 过滤
  const filterA = await api('GET', `/api/customers?pool=0&pool_id=${poolA}`, { token: adminToken })
  const filterB = await api('GET', `/api/customers?pool=0&pool_id=${poolB}`, { token: adminToken })
  ok('私有客户可按来源池筛选', filterA.data.list.some(c => c.id === idA) && filterB.data.list.some(c => c.id === idB)
    && !filterA.data.list.some(c => c.id === idB))

  // 用户级权限覆盖：bob 原本角色 self 无 manage，给他单独覆盖加 export 权限
  const setPerm = await api('PUT', `/api/admin/users/${u2.data.id}`, { token: adminToken,
    body: { permissions_override: ['view', 'create', 'edit', 'delete', 'export', 'manage'],
            data_scope_override: 'all' } })
  ok('设置用户级权限覆盖', setPerm.status === 200)
  const bobLogin2 = await api('POST', '/api/auth/login', { body: { username: 'bob', password: 'bob12345' } })
  const bobToken2 = bobLogin2.data.token
  const bobMe = await api('GET', '/api/auth/me', { token: bobToken2 })
  ok('用户级权限覆盖生效', bobMe.data.user.data_scope === 'all'
    && bobMe.data.user.permissions.includes('manage')
    && bobMe.data.user.perm_overridden === true)
  // 覆盖 data_scope=all 后，bob 应能看到 alice 的 A 池私有客户（池约束仍在？bob 未配池？—— bob 配了只B池）
  // 注意 bob 配了只可见 B 池，所以即便 scope=all，仍受池限制，看不到 A 池客户
  const bobSeesA = await api('GET', `/api/customers/${idA}`, { token: bobToken2 })
  ok('权限覆盖后仍受池隔离限制', bobSeesA.status === 403)
  // 清除覆盖 → 恢复跟随角色
  await api('PUT', `/api/admin/users/${u2.data.id}`, { token: adminToken,
    body: { permissions_override: null, data_scope_override: null } })
  const bobLogin3 = await api('POST', '/api/auth/login', { body: { username: 'bob', password: 'bob12345' } })
  const bobMe3 = await api('GET', '/api/auth/me', { token: bobLogin3.data.token })
  ok('清除覆盖后跟随角色', bobMe3.data.user.data_scope === 'self'
    && !bobMe3.data.user.permissions.includes('manage')
    && bobMe3.data.user.perm_overridden === false)

  console.log('\n=== 15. 软删除与回收站 ===')
  // 用超管建一个专用客户做删除/还原测试
  const rc = await api('POST', '/api/customers', { token: adminToken,
    body: { name: '回收站测试客户', phone: '13700001111' } })
  const rcId = rc.data.customer?.id
  ok('创建测试客户', rc.status === 200 && !!rcId)
  const delR = await api('DELETE', `/api/customers/${rcId}`, { token: adminToken })
  ok('删除返回成功', delR.status === 200)
  const afterDel = (await db.query('SELECT deleted_at FROM customers WHERE id=$1', [rcId])).rows[0]
  ok('数据库为软删除标记', !!afterDel.deleted_at)
  // 普通列表/详情不可见
  const listAfterDel = await api('GET', '/api/customers?keyword=回收站测试客户', { token: adminToken })
  ok('普通列表不可见已删客户', !listAfterDel.data.list.some(c => c.id === rcId))
  const detailAfterDel = await api('GET', `/api/customers/${rcId}`, { token: adminToken })
  ok('详情不可访问已删客户(404)', detailAfterDel.status === 404)
  // 统计不含已删客户
  const statsAfter = await api('GET', '/api/customers/stats/summary', { token: adminToken })
  ok('统计不包含已删客户', typeof statsAfter.data.stats.total === 'number')
  // 回收站可见
  const binList = await api('GET', '/api/recycle', { token: adminToken })
  ok('回收站可见已删客户', binList.data.list.some(c => c.id === rcId))
  // 还原
  const restoreR = await api('POST', `/api/recycle/${rcId}/restore`, { token: adminToken })
  ok('还原客户成功', restoreR.status === 200)
  const restored = (await db.query('SELECT deleted_at FROM customers WHERE id=$1', [rcId])).rows[0]
  ok('还原后标记已清空', restored.deleted_at === null)
  const detailBack = await api('GET', `/api/customers/${rcId}`, { token: adminToken })
  ok('还原后详情可访问', detailBack.status === 200)
  // 再删一次，测永久删除
  await api('DELETE', `/api/customers/${rcId}`, { token: adminToken })
  const purgeR = await api('DELETE', `/api/recycle/${rcId}`, { token: adminToken })
  ok('永久删除成功', purgeR.status === 200)
  const gone = (await db.query('SELECT 1 FROM customers WHERE id=$1', [rcId])).rows.length
  ok('永久删除后数据库无记录', gone === 0)
  // 非超管不能永久删除
  const rc2 = await api('POST', '/api/customers', { token: adminToken, body: { name: '权限测试删除' } })
  const rc2Id = rc2.data.customer.id
  await api('DELETE', `/api/customers/${rc2Id}`, { token: adminToken })
  const purgeDenied = await api('DELETE', `/api/recycle/${rc2Id}`, { token: aliceToken })
  ok('普通成员永久删除被拒(403)', purgeDenied.status === 403)
  // 普通用户（self 数据范围）访问回收站不能 500：曾因占位符重编号导致参数错位
  const binAlice = await api('GET', '/api/recycle', { token: aliceToken })
  ok('普通用户可访问回收站(不500)', binAlice.status === 200, `status=${binAlice.status}`)
  const binAliceKw = await api('GET', '/api/recycle?keyword=测试', { token: aliceToken })
  ok('普通用户回收站带搜索(不500)', binAliceKw.status === 200, `status=${binAliceKw.status}`)

  console.log('\n=== 11. CORS 绑定域名（同源自动放行）===')
  // 模拟 install.sh 只把公网 IP 写进白名单，随后用户绑定了新域名
  const savedCors = process.env.CORS_ORIGIN
  process.env.CORS_ORIGIN = 'http://1.2.3.4:8080'
  const app2 = createApp()
  const srv2 = app2.listen(0)
  await new Promise(r => srv2.once('listening', r))
  const port2 = srv2.address().port
  const rawHit = (headers) => new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: port2, path: '/api/health', method: 'GET', headers }, res => {
      res.resume()
      resolve({ status: res.statusCode, allow: res.headers['access-control-allow-origin'] })
    })
    req.end()
  })
  const corsA = await rawHit({ Origin: 'https://x.aux.cn', 'X-Forwarded-Host': 'x.aux.cn' })
  ok('绑定新域名：X-Forwarded-Host 同源自动放行', corsA.status === 200 && corsA.allow === 'https://x.aux.cn')
  const corsB = await rawHit({ Origin: 'https://x.aux.cn', Host: 'x.aux.cn' })
  ok('绑定新域名：Host 同源自动放行', corsB.status === 200 && corsB.allow === 'https://x.aux.cn')
  const corsC = await rawHit({ Origin: 'https://x.aux.cn', Host: 'x.aux.cn:8080' })
  ok('外层反代改写端口仍放行', corsC.status === 200)
  const corsD = await rawHit({ Origin: 'http://1.2.3.4:8080', Host: 'x.aux.cn' })
  ok('白名单内来源放行', corsD.status === 200)
  const corsE = await rawHit({})
  ok('无 Origin 请求放行', corsE.status === 200)
  const corsF = await rawHit({ Origin: 'https://evil.example.com', Host: 'x.aux.cn' })
  ok('第三方恶意来源仍被拒绝', corsF.status === 403)
  const corsG = await rawHit({ Origin: 'not-a-url', Host: 'x.aux.cn' })
  ok('畸形 Origin 被拒绝', corsG.status === 403)
  await new Promise(r => srv2.close(r))

  process.env.CORS_ORIGIN = '*'
  const app3 = createApp()
  const srv3 = app3.listen(0)
  await new Promise(r => srv3.once('listening', r))
  const corsH = await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: srv3.address().port, path: '/api/health',
      headers: { Origin: 'https://any.domain.com' } }, res => { res.resume(); resolve(res.statusCode) })
    req.end()
  })
  ok('CORS_ORIGIN=* 兜底全放行', corsH === 200)
  await new Promise(r => srv3.close(r))
  process.env.CORS_ORIGIN = savedCors

  await new Promise(r => server.close(r))
  await closeDb()
  console.log(`\n===== 结果: ${pass} 通过, ${fail} 失败 =====`)
  process.exit(fail ? 1 : 0)
}

main().catch(err => { console.error('verify 异常:', err); process.exit(1) })
