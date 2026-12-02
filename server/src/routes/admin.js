import { Router } from 'express'
import { getDb } from '../db.js'
import { requireAuth, requireManage, requireSuper, writeLog } from '../auth.js'
import { hashPassword, uid, now, clientIp, parseJson } from '../utils.js'

const router = Router()
// 所有管理接口需要登录 + 管理权限
router.use(requireAuth, requireManage)

// ==================== 成员管理 ====================

/** GET /api/admin/users —— 成员列表 */
router.get('/users', async (req, res, next) => {
  try {
    const db = getDb()
    const r = await db.query(
      `SELECT u.id, u.username, u.display_name, u.email, u.phone, u.department_id,
              u.role_id, u.status, u.is_super, u.last_login_at, u.created_at,
              u.permissions_override, u.data_scope_override,
              r.name AS role_name, r.code AS role_code, r.data_scope AS role_data_scope,
              r.permissions AS role_permissions, d.name AS department_name
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN departments d ON d.id = u.department_id
       ORDER BY u.is_super DESC, u.created_at ASC`)
    // 附带每个用户已配置的可见池 id
    const pr = await db.query('SELECT user_id,pool_id FROM user_pools')
    const byUser = {}
    for (const p of pr.rows) (byUser[p.user_id] ||= []).push(p.pool_id)
    res.json({ list: r.rows.map(u => ({
      ...u,
      pool_ids: byUser[u.id] || [],
      permissions_override_parsed: u.permissions_override ? parseJson(u.permissions_override, []) : null,
      role_permissions_parsed: parseJson(u.role_permissions, []),
    })) })
  } catch (err) { next(err) }
})

/** POST /api/admin/users —— 新增成员 */
router.post('/users', async (req, res, next) => {
  try {
    const { username, password, display_name, email, phone, department_id, role_id, permissions_override, data_scope_override } = req.body || {}
    if (!username || !password) return res.status(400).json({ message: '账号和密码必填' })
    if (String(password).length < 6) return res.status(400).json({ message: '密码至少 6 位' })
    const db = getDb()
    const dup = await db.query('SELECT id FROM users WHERE username = $1', [String(username).trim()])
    if (dup.rows.length) return res.status(409).json({ message: '该账号已存在' })

    const id = uid()
    await db.query(
      `INSERT INTO users (id, username, password_hash, display_name, email, phone, department_id, role_id, status,
         permissions_override, data_scope_override, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, String(username).trim(), hashPassword(password), display_name || username,
       email || null, phone || null, department_id || null, role_id || null, 'active',
       permissions_override ? JSON.stringify(permissions_override) : null,
       data_scope_override || null, now()],
    )
    await writeLog({ user: req.user, action: 'user_create', targetType: 'user',
      targetId: id, targetName: display_name || username,
      detail: { username }, ip: clientIp(req) })
    res.json({ message: '成员已创建', id })
  } catch (err) { next(err) }
})

/** PUT /api/admin/users/:id —— 编辑成员 */
router.put('/users/:id', async (req, res, next) => {
  try {
    const { display_name, email, phone, department_id, role_id, status } = req.body || {}
    const db = getDb()
    const target = await db.query('SELECT * FROM users WHERE id = $1', [req.params.id])
    if (!target.rows.length) return res.status(404).json({ message: '成员不存在' })
    const t = target.rows[0]

    // 超级管理员不能被禁用/改角色（保护）
    if (t.is_super && status === 'disabled') {
      return res.status(403).json({ message: '不能禁用超级管理员' })
    }
    // 非超管不能操作超管
    if (t.is_super && !req.user.is_super) {
      return res.status(403).json({ message: '无权操作超级管理员' })
    }

    // 权限覆盖：显式传 null/空数组表示清除覆盖（跟随角色）；未传则保留原值
    let permOverride = t.permissions_override
    if (req.body.permissions_override !== undefined) {
      const po = req.body.permissions_override
      permOverride = (po === null || po === '' || (Array.isArray(po) && po.length === 0))
        ? null : JSON.stringify(Array.isArray(po) ? po : parseJson(po, []))
    }
    let scopeOverride = t.data_scope_override
    if (req.body.data_scope_override !== undefined) {
      const so = req.body.data_scope_override
      scopeOverride = (so === null || so === '') ? null : so
    }

    await db.query(
      `UPDATE users SET display_name=$1, email=$2, phone=$3, department_id=$4, role_id=$5,
         status=$6, permissions_override=$7, data_scope_override=$8, updated_at=$9
       WHERE id=$10`,
      [display_name ?? t.display_name, email ?? t.email, phone ?? t.phone,
       department_id ?? t.department_id, role_id ?? t.role_id,
       status ?? t.status, permOverride, scopeOverride, now(), req.params.id],
    )
    await writeLog({ user: req.user, action: 'user_edit', targetType: 'user',
      targetId: req.params.id, targetName: display_name || t.display_name,
      detail: { status: status ?? t.status, perm_overridden: !!permOverride, scope_override: scopeOverride }, ip: clientIp(req) })
    res.json({ message: '已保存' })
  } catch (err) { next(err) }
})

/** POST /api/admin/users/:id/reset-password —— 重置成员密码 */
router.post('/users/:id/reset-password', async (req, res, next) => {
  try {
    const { password } = req.body || {}
    if (!password || String(password).length < 6) return res.status(400).json({ message: '新密码至少 6 位' })
    const db = getDb()
    const target = await db.query('SELECT * FROM users WHERE id = $1', [req.params.id])
    if (!target.rows.length) return res.status(404).json({ message: '成员不存在' })
    if (target.rows[0].is_super && !req.user.is_super) {
      return res.status(403).json({ message: '无权重置超级管理员密码' })
    }
    await db.query('UPDATE users SET password_hash=$1, must_change_pwd=true, updated_at=$2 WHERE id=$3',
      [hashPassword(password), now(), req.params.id])
    await writeLog({ user: req.user, action: 'reset_pwd', targetType: 'user',
      targetId: req.params.id, targetName: target.rows[0].display_name, ip: clientIp(req) })
    res.json({ message: '密码已重置，该成员下次登录需修改' })
  } catch (err) { next(err) }
})

/** PUT /api/admin/users/:id/pools —— 设置成员可见的资源池（空数组=不限制/全可见） */
router.put('/users/:id/pools', async (req, res, next) => {
  try {
    const { pool_ids } = req.body || {}
    if (!Array.isArray(pool_ids)) return res.status(400).json({ message: 'pool_ids 必须是数组' })
    const db = getDb()
    const target = (await db.query('SELECT id,display_name,is_super FROM users WHERE id=$1', [req.params.id])).rows[0]
    if (!target) return res.status(404).json({ message: '成员不存在' })
    // 校验池 id 合法性
    const valid = new Set((await db.query('SELECT id FROM pools')).rows.map(p => p.id))
    const ids = [...new Set(pool_ids)].filter(x => valid.has(x))
    await db.query('DELETE FROM user_pools WHERE user_id=$1', [req.params.id])
    if (ids.length) {
      const vals = ids.map((pid, i) => `($1,$${i + 2})`).join(',')
      await db.query(`INSERT INTO user_pools (user_id,pool_id) VALUES ${vals}`, [req.params.id, ...ids])
    }
    await writeLog({ user: req.user, action: 'user_edit', targetType: 'user',
      targetId: req.params.id, targetName: target.display_name,
      detail: { visible_pools: ids.length ? ids : 'all' }, ip: clientIp(req) })
    res.json({ message: ids.length ? '可见资源池已保存' : '已设为不限制（全部可见）', pool_ids: ids })
  } catch (err) { next(err) }
})

/** DELETE /api/admin/users/:id —— 删除成员（仅超管，且有客户归属检查） */
router.delete('/users/:id', requireSuper, async (req, res, next) => {
  try {
    const db = getDb()
    const target = await db.query('SELECT * FROM users WHERE id = $1', [req.params.id])
    if (!target.rows.length) return res.status(404).json({ message: '成员不存在' })
    if (target.rows[0].is_super) return res.status(403).json({ message: '不能删除超级管理员' })
    // 名下客户先释放到公海
    await db.query('UPDATE customers SET owner_id=NULL, owner_name=NULL, department_id=NULL, updated_at=$1 WHERE owner_id=$2',
      [now(), req.params.id])
    await db.query('DELETE FROM users WHERE id = $1', [req.params.id])
    await writeLog({ user: req.user, action: 'user_delete', targetType: 'user',
      targetId: req.params.id, targetName: target.rows[0].display_name, ip: clientIp(req) })
    res.json({ message: '成员已删除，其名下客户已回到公海' })
  } catch (err) { next(err) }
})

// ==================== 角色管理 ====================

/** GET /api/admin/roles */
router.get('/roles', async (req, res, next) => {
  try {
    const r = await getDb().query('SELECT * FROM roles ORDER BY is_system DESC, created_at ASC')
    res.json({ list: r.rows.map(x => ({ ...x, permissions: parseJson(x.permissions, []) })) })
  } catch (err) { next(err) }
})

/** POST /api/admin/roles */
router.post('/roles', async (req, res, next) => {
  try {
    const { name, code, data_scope, permissions, description } = req.body || {}
    if (!name || !code) return res.status(400).json({ message: '角色名称和标识必填' })
    if (!['self', 'dept', 'all'].includes(data_scope)) return res.status(400).json({ message: '数据范围非法' })
    const db = getDb()
    const dup = await db.query('SELECT id FROM roles WHERE code=$1 OR name=$2', [code, name])
    if (dup.rows.length) return res.status(409).json({ message: '角色标识或名称已存在' })
    const id = uid()
    await db.query(
      `INSERT INTO roles (id,name,code,data_scope,permissions,is_system,description)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, name, code, data_scope, JSON.stringify(permissions || ['view']), false, description || null])
    await writeLog({ user: req.user, action: 'role_create', targetType: 'role',
      targetId: id, targetName: name, detail: { data_scope, permissions }, ip: clientIp(req) })
    res.json({ message: '角色已创建', id })
  } catch (err) { next(err) }
})

/** PUT /api/admin/roles/:id */
router.put('/roles/:id', async (req, res, next) => {
  try {
    const { name, data_scope, permissions, description } = req.body || {}
    if (!['self', 'dept', 'all'].includes(data_scope)) return res.status(400).json({ message: '数据范围非法' })
    const db = getDb()
    const t = await db.query('SELECT * FROM roles WHERE id=$1', [req.params.id])
    if (!t.rows.length) return res.status(404).json({ message: '角色不存在' })
    await db.query(
      `UPDATE roles SET name=$1, data_scope=$2, permissions=$3, description=$4 WHERE id=$5`,
      [name ?? t.rows[0].name, data_scope, JSON.stringify(permissions || []),
       description ?? t.rows[0].description, req.params.id])
    await writeLog({ user: req.user, action: 'role_edit', targetType: 'role',
      targetId: req.params.id, targetName: name || t.rows[0].name,
      detail: { data_scope, permissions }, ip: clientIp(req) })
    res.json({ message: '角色已保存' })
  } catch (err) { next(err) }
})

/** DELETE /api/admin/roles/:id */
router.delete('/roles/:id', async (req, res, next) => {
  try {
    const db = getDb()
    const t = await db.query('SELECT * FROM roles WHERE id=$1', [req.params.id])
    if (!t.rows.length) return res.status(404).json({ message: '角色不存在' })
    if (t.rows[0].is_system) return res.status(403).json({ message: '系统内置角色不可删除' })
    const used = await db.query('SELECT COUNT(*)::int AS n FROM users WHERE role_id=$1', [req.params.id])
    if (used.rows[0].n > 0) return res.status(409).json({ message: '该角色下还有成员，无法删除' })
    await db.query('DELETE FROM roles WHERE id=$1', [req.params.id])
    await writeLog({ user: req.user, action: 'role_delete', targetType: 'role',
      targetId: req.params.id, targetName: t.rows[0].name, ip: clientIp(req) })
    res.json({ message: '角色已删除' })
  } catch (err) { next(err) }
})

// ==================== 部门管理 ====================

router.get('/departments', async (req, res, next) => {
  try {
    const r = await getDb().query('SELECT * FROM departments ORDER BY sort_order ASC, created_at ASC')
    res.json({ list: r.rows })
  } catch (err) { next(err) }
})

router.post('/departments', async (req, res, next) => {
  try {
    const { name, parent_id, sort_order } = req.body || {}
    if (!name) return res.status(400).json({ message: '部门名称必填' })
    const id = uid()
    await getDb().query(
      'INSERT INTO departments (id,name,parent_id,sort_order) VALUES ($1,$2,$3,$4)',
      [id, name, parent_id || null, sort_order || 0])
    await writeLog({ user: req.user, action: 'dept_create', targetType: 'dept',
      targetId: id, targetName: name, ip: clientIp(req) })
    res.json({ message: '部门已创建', id })
  } catch (err) { next(err) }
})

router.put('/departments/:id', async (req, res, next) => {
  try {
    const { name, parent_id, sort_order } = req.body || {}
    // 防止自引用
    if (parent_id === req.params.id) return res.status(400).json({ message: '上级部门不能是自己' })
    await getDb().query('UPDATE departments SET name=$1, parent_id=$2, sort_order=$3 WHERE id=$4',
      [name, parent_id || null, sort_order || 0, req.params.id])
    await writeLog({ user: req.user, action: 'dept_edit', targetType: 'dept',
      targetId: req.params.id, targetName: name, ip: clientIp(req) })
    res.json({ message: '部门已保存' })
  } catch (err) { next(err) }
})

router.delete('/departments/:id', async (req, res, next) => {
  try {
    const db = getDb()
    const child = await db.query('SELECT COUNT(*)::int AS n FROM departments WHERE parent_id=$1', [req.params.id])
    if (child.rows[0].n > 0) return res.status(409).json({ message: '请先删除子部门' })
    const users = await db.query('SELECT COUNT(*)::int AS n FROM users WHERE department_id=$1', [req.params.id])
    if (users.rows[0].n > 0) return res.status(409).json({ message: '该部门下还有成员，无法删除' })
    await db.query('DELETE FROM departments WHERE id=$1', [req.params.id])
    await writeLog({ user: req.user, action: 'dept_delete', targetType: 'dept',
      targetId: req.params.id, ip: clientIp(req) })
    res.json({ message: '部门已删除' })
  } catch (err) { next(err) }
})

// ==================== 自定义字段 ====================

router.get('/fields', async (req, res, next) => {
  try {
    const r = await getDb().query('SELECT * FROM custom_fields ORDER BY sort_order ASC, created_at ASC')
    res.json({ list: r.rows.map(x => ({ ...x, options: parseJson(x.options, []) })) })
  } catch (err) { next(err) }
})

router.post('/fields', async (req, res, next) => {
  try {
    const { field_key, label, field_type, options, required, sort_order } = req.body || {}
    if (!field_key || !label) return res.status(400).json({ message: '字段标识和名称必填' })
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(field_key)) {
      return res.status(400).json({ message: '字段标识只能含字母、数字、下划线，且以字母开头' })
    }
    const db = getDb()
    const dup = await db.query('SELECT id FROM custom_fields WHERE field_key=$1', [field_key])
    if (dup.rows.length) return res.status(409).json({ message: '字段标识已存在' })
    const id = uid()
    await db.query(
      `INSERT INTO custom_fields (id,field_key,label,field_type,options,required,sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, field_key, label, field_type || 'text', JSON.stringify(options || []),
       !!required, sort_order || 0])
    await writeLog({ user: req.user, action: 'field_create', targetType: 'field',
      targetId: id, targetName: label, ip: clientIp(req) })
    res.json({ message: '字段已创建', id })
  } catch (err) { next(err) }
})

router.put('/fields/:id', async (req, res, next) => {
  try {
    const { label, field_type, options, required, enabled, sort_order } = req.body || {}
    await getDb().query(
      `UPDATE custom_fields SET label=$1, field_type=$2, options=$3, required=$4, enabled=$5, sort_order=$6 WHERE id=$7`,
      [label, field_type, JSON.stringify(options || []), !!required, enabled !== false, sort_order || 0, req.params.id])
    await writeLog({ user: req.user, action: 'field_edit', targetType: 'field',
      targetId: req.params.id, targetName: label, ip: clientIp(req) })
    res.json({ message: '字段已保存' })
  } catch (err) { next(err) }
})

router.delete('/fields/:id', async (req, res, next) => {
  try {
    await getDb().query('DELETE FROM custom_fields WHERE id=$1', [req.params.id])
    await writeLog({ user: req.user, action: 'field_delete', targetType: 'field',
      targetId: req.params.id, ip: clientIp(req) })
    res.json({ message: '字段已删除（历史客户数据中该字段值仍保留）' })
  } catch (err) { next(err) }
})

// ==================== 系统设置（公海规则）====================

router.get('/settings', async (req, res, next) => {
  try {
    const r = await getDb().query('SELECT * FROM settings ORDER BY key ASC')
    const obj = {}
    for (const row of r.rows) obj[row.key] = row.value
    res.json({ settings: obj })
  } catch (err) { next(err) }
})

router.put('/settings', async (req, res, next) => {
  try {
    const { settings } = req.body || {}
    if (!settings || typeof settings !== 'object') return res.status(400).json({ message: '设置格式错误' })
    const db = getDb()
    for (const [key, value] of Object.entries(settings)) {
      await db.query(
        `INSERT INTO settings (key,value,updated_at) VALUES ($1,$2,$3)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`,
        [key, String(value), now()])
    }
    await writeLog({ user: req.user, action: 'settings_edit', targetType: 'settings',
      detail: settings, ip: clientIp(req) })
    res.json({ message: '设置已保存' })
  } catch (err) { next(err) }
})

// ==================== 操作日志 ====================

router.get('/logs', async (req, res, next) => {
  try {
    const { action, operator, from, to, page = 1, page_size = 50 } = req.query
    const db = getDb()
    const conds = []
    const params = []
    const add = (sql, val) => { params.push(val); conds.push(sql.replace('?', `$${params.length}`)) }
    if (action) add('action = ?', action)
    if (operator) add('operator_name LIKE ?', `%${operator}%`)
    if (from) add('created_at >= ?', from)
    if (to) add('created_at <= ?', to)
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : ''
    const size = Math.min(Number(page_size) || 50, 200)
    const offset = (Number(page) - 1) * size
    const listR = await db.query(
      `SELECT * FROM operation_logs ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, size, offset])
    const countR = await db.query(`SELECT COUNT(*)::int AS n FROM operation_logs ${where}`, params)
    res.json({ list: listR.rows, total: countR.rows[0].n, page: Number(page), page_size: size })
  } catch (err) { next(err) }
})

export default router
