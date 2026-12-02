import { Router } from 'express'
import { getDb } from '../db.js'
import { requireAuth, requirePerm, dataScopeClause, canAccessCustomer, canAccessPool, visiblePoolIds, writeLog } from '../auth.js'
import { now, clientIp, parseJson, escapeLike } from '../utils.js'

const router = Router()
router.use(requireAuth)

/** 客户字段白名单（写库用） */
const FIELDS = ['name', 'company', 'phone', 'email', 'status', 'source',
  'industry', 'level', 'region', 'notes', 'custom_data']

function buildValues(body) {
  const out = {}
  for (const f of FIELDS) {
    if (body[f] !== undefined) out[f] = f === 'custom_data'
      ? JSON.stringify(parseJson(body[f], {}))
      : (body[f] === '' ? null : body[f])
  }
  return out
}

function shape(row) {
  return { ...row, custom_data: parseJson(row.custom_data, {}) }
}

/**
 * 统一的 SQL 占位符构建器：add(sqlFragment, ...values)
 * 片段里用 ? 占位，自动替换为递增的 $n，避免编号冲突。
 */
class Query {
  constructor() { this.conds = []; this.params = [] }
  add(fragment, ...values) {
    let i = 0
    const sql = fragment.replace(/\?/g, () => {
      this.params.push(values[i++])
      return `$${this.params.length}`
    })
    this.conds.push(sql)
  }
  addRaw(sql, ...values) {
    for (const v of values) this.params.push(v)
    this.conds.push(sql)
  }
  where() { return this.conds.length ? 'WHERE ' + this.conds.join(' AND ') : '' }
}

// ==================== 统计（必须放在 /:id 之前）====================

router.get('/stats/summary', requirePerm('view'), async (req, res, next) => {
  try {
    const db = getDb()
    const q = new Query()
    const scope = await dataScopeClause(req.user, 'c')
    if (scope.sql) {
      // scope.sql 已用 $n 占位且自带 params，需要按当前偏移重编号
      const clean = scope.sql.replace(/^\s*AND\s+/i, '')
      const renum = clean.replace(/\$(\d+)/g, (_, d) => `$${Number(d) + q.params.length}`)
      q.addRaw(renum, ...scope.params)
    }
    // mine 的占位符放在所有 scope 参数之后，避免与 scope 的 $1 冲突
    const mineParam = `$${q.params.length + 1}`
    // 性能优化：跟进次数一次性预聚合（原方案对每个客户跑一次子查询，客户上千后明显变慢）
    const r = await db.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE c.owner_id IS NULL)::int AS pool,
         COUNT(*) FILTER (WHERE c.owner_id = ${mineParam})::int AS mine,
         COUNT(*) FILTER (WHERE c.status='lead')::int AS lead,
         COUNT(*) FILTER (WHERE c.status='contacted')::int AS contacted,
         COUNT(*) FILTER (WHERE c.status='won')::int AS won,
         COUNT(*) FILTER (WHERE c.status='lost')::int AS lost,
         COUNT(*) FILTER (WHERE fc.n IS NULL OR fc.n = 0)::int AS never_followed,
         COUNT(*) FILTER (WHERE fc.n > 0)::int AS followed
       FROM customers c
       LEFT JOIN (SELECT customer_id, COUNT(*)::int AS n FROM follow_ups GROUP BY customer_id) fc
         ON fc.customer_id = c.id
       ${q.where()}`,
      [...q.params, req.user.id])
    res.json({ stats: r.rows[0] })
  } catch (err) { next(err) }
})

// ==================== 列表（含数据权限过滤）====================

router.get('/', requirePerm('view'), async (req, res, next) => {
  try {
    const db = getDb()
    const {
      keyword, status, source, owner, pool, pool_id, follow_from, follow_to, followed,
      sort = 'updated_at', order = 'desc', page = 1, page_size = 20,
    } = req.query

    const q = new Query()
    // 数据权限（关键：业务员只能看自己范围内 + 公海）
    const scope = await dataScopeClause(req.user, 'c')
    if (scope.sql) {
      const clean = scope.sql.replace(/^\s*AND\s+/i, '')
      const renum = clean.replace(/\$(\d+)/g, (_, d) => `$${Number(d) + q.params.length}`)
      q.addRaw(renum, ...scope.params)
    }

    if (keyword) {
      const kw = `%${escapeLike(keyword)}%`
      q.add(`(c.name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\')`,
        kw, kw, kw, kw)
    }
    if (status) q.add('c.status = ?', status)
    if (source) q.add('c.source = ?', source)
    if (owner) q.add('c.owner_id = ?', owner)
    if (pool === '1') q.add('c.owner_id IS NULL')
    if (pool === '0') q.add('c.owner_id IS NOT NULL')
    // 指定资源池（仅公海客户有意义）。校验可见性，防止越权窥探其它池。
    if (pool_id) {
      if (!(await canAccessPool(req.user, pool_id))) {
        return res.status(403).json({ message: '无权查看该资源池' })
      }
      q.add('c.pool_id = ?', pool_id)
    }
    if (follow_from) q.add('c.last_follow_at >= ?', follow_from)
    if (follow_to) q.add('c.last_follow_at <= ?', follow_to)
    // 跟进状态：用实际跟进记录数判断（认领会设置 last_follow_at，不能用它判断）
    if (followed === '1') q.add('EXISTS (SELECT 1 FROM follow_ups f WHERE f.customer_id = c.id)')
    if (followed === '0') q.add('NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.customer_id = c.id)')

    const where = q.where()
    const allowedSort = { updated_at: 'c.updated_at', created_at: 'c.created_at',
      name: 'c.name', last_follow_at: 'c.last_follow_at' }
    const sortCol = allowedSort[sort] || 'c.updated_at'
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const size = Math.min(Math.max(Number(page_size) || 20, 1), 200)
    const off = (Number(page) - 1) * size

    // 附带跟进次数，供前端显示「已跟进 N 次 / 未跟进」
    const listR = await db.query(
      `SELECT c.*, COALESCE(fc.n, 0)::int AS follow_count
       FROM customers c
       LEFT JOIN (SELECT customer_id, COUNT(*)::int AS n FROM follow_ups GROUP BY customer_id) fc
         ON fc.customer_id = c.id
       ${where} ORDER BY ${sortCol} ${dir} NULLS LAST LIMIT $${q.params.length + 1} OFFSET $${q.params.length + 2}`,
      [...q.params, size, off])
    const countR = await db.query(`SELECT COUNT(*)::int AS n FROM customers c ${where}`, q.params)
    res.json({ list: listR.rows.map(shape), total: countR.rows[0].n, page: Number(page), page_size: size })
  } catch (err) { next(err) }
})

/** GET /api/customers/:id —— 详情 */
router.get('/:id', requirePerm('view'), async (req, res, next) => {
  try {
    const r = await getDb().query(
      `SELECT c.*, (SELECT COUNT(*)::int FROM follow_ups f WHERE f.customer_id = c.id) AS follow_count
       FROM customers c WHERE c.id=$1`, [req.params.id])
    if (!r.rows.length || r.rows[0].deleted_at) return res.status(404).json({ message: '客户不存在' })
    if (!(await canAccessCustomer(req.user, r.rows[0]))) {
      return res.status(403).json({ message: '无权查看该客户' })
    }
    res.json({ customer: shape(r.rows[0]) })
  } catch (err) { next(err) }
})

/** POST /api/customers —— 新增 */
router.post('/', requirePerm('create'), async (req, res, next) => {
  try {
    const v = buildValues(req.body || {})
    if (!v.name) return res.status(400).json({ message: '客户姓名必填' })
    const db = getDb()
    const idR = await db.query(
      `INSERT INTO customers (name,company,phone,email,status,source,industry,level,region,notes,custom_data,
         owner_id,owner_name,department_id,created_by,created_by_name,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING id`,
      [v.name, v.company ?? null, v.phone ?? null, v.email ?? null, v.status || 'lead',
       v.source ?? null, v.industry ?? null, v.level ?? null, v.region ?? null, v.notes ?? null,
       v.custom_data || '{}', req.user.id, req.user.display_name, req.user.department_id || null,
       req.user.id, req.user.display_name, now(), now()])
    const id = idR.rows[0].id
    const row = (await db.query('SELECT * FROM customers WHERE id=$1', [id])).rows[0]
    await writeLog({ user: req.user, action: 'create', targetType: 'customer',
      targetId: id, targetName: v.name, detail: { company: v.company }, ip: clientIp(req) })
    res.json({ message: '客户已创建', customer: shape(row) })
  } catch (err) { next(err) }
})

/** PUT /api/customers/:id —— 编辑（含数据权限）*/
router.put('/:id', requirePerm('edit'), async (req, res, next) => {
  try {
    const db = getDb()
    const cur = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    if (!cur) return res.status(404).json({ message: '客户不存在' })
    if (!(await canAccessCustomer(req.user, cur))) {
      return res.status(403).json({ message: '无权编辑该客户' })
    }
    const v = buildValues(req.body || {})
    const sets = []
    const params = []
    let n = 0
    for (const [k, val] of Object.entries(v)) {
      params.push(val); sets.push(`${k}=$${++n}`)
    }
    params.push(now()); sets.push(`updated_at=$${++n}`)
    params.push(req.params.id)
    await db.query(`UPDATE customers SET ${sets.join(',')} WHERE id=$${n + 1}`, params)
    const row = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    await writeLog({ user: req.user, action: 'edit', targetType: 'customer',
      targetId: req.params.id, targetName: row.name, detail: { fields: Object.keys(v) }, ip: clientIp(req) })
    res.json({ message: '已保存', customer: shape(row) })
  } catch (err) { next(err) }
})

/** DELETE /api/customers/:id —— 删除（含数据权限）*/
router.delete('/:id', requirePerm('delete'), async (req, res, next) => {
  try {
    const db = getDb()
    const cur = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    if (!cur) return res.status(404).json({ message: '客户不存在' })
    if (!(await canAccessCustomer(req.user, cur))) {
      return res.status(403).json({ message: '无权删除该客户' })
    }
    await db.query('UPDATE customers SET deleted_at=$1, updated_at=$1 WHERE id=$2', [now(), req.params.id])
    await writeLog({ user: req.user, action: 'delete', targetType: 'customer',
      targetId: req.params.id, targetName: cur.name, detail: { soft_delete: true }, ip: clientIp(req) })
    res.json({ message: '客户已移入回收站' })
  } catch (err) { next(err) }
})

// ==================== 公海机制 ====================

/** POST /api/customers/:id/recycle —— 丢入公海 */
router.post('/:id/recycle', async (req, res, next) => {
  try {
    const db = getDb()
    const cur = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    if (!cur) return res.status(404).json({ message: '客户不存在' })
    if (cur.owner_id == null) return res.status(400).json({ message: '该客户已在公海' })
    const isOwner = cur.owner_id === req.user.id
    if (!isOwner && !req.user.permissions.includes('manage')) {
      return res.status(403).json({ message: '只有负责人或管理员可丢弃' })
    }
    // 可指定目标池（管理员跨池移动）；未指定则保留原 pool_id，自动回到原池
    const targetPool = req.body?.pool_id || cur.pool_id || 'pool_default'
    await db.query(
      'UPDATE customers SET owner_id=NULL, owner_name=NULL, department_id=NULL, pool_id=$1, updated_at=$2 WHERE id=$3',
      [targetPool, now(), req.params.id])
    await writeLog({ user: req.user, action: 'recycle', targetType: 'customer',
      targetId: req.params.id, targetName: cur.name,
      detail: { from_owner: cur.owner_name, pool_id: targetPool }, ip: clientIp(req) })
    res.json({ message: '客户已丢入公海' })
  } catch (err) { next(err) }
})

/**
 * POST /api/customers/:id/claim —— 认领公海客户（并发安全）
 * 用单条条件 UPDATE ... WHERE owner_id IS NULL 保证原子性：
 * 两个业务员同时认领，只有一个 rowCount=1 成功。
 */
router.post('/:id/claim', async (req, res, next) => {
  try {
    const db = getDb()
    // 先校验该客户所在资源池是否对当前用户可见
    const cur = (await db.query('SELECT pool_id FROM customers WHERE id=$1', [req.params.id])).rows[0]
    if (cur && !(await canAccessPool(req.user, cur.pool_id))) {
      return res.status(403).json({ message: '无权认领该资源池的客户' })
    }
    const r = await db.query(
      `UPDATE customers
       SET owner_id=$1, owner_name=$2, department_id=$3, last_follow_at=$4, updated_at=$4
       WHERE id=$5 AND owner_id IS NULL AND deleted_at IS NULL`,
      [req.user.id, req.user.display_name, req.user.department_id || null, now(), req.params.id])
    if (r.rowCount === 0) {
      const exists = await db.query('SELECT owner_name FROM customers WHERE id=$1', [req.params.id])
      if (!exists.rows.length) return res.status(404).json({ message: '客户不存在' })
      return res.status(409).json({ message: `认领失败，该客户已被 ${exists.rows[0].owner_name || '他人'} 认领` })
    }
    const row = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    await writeLog({ user: req.user, action: 'claim', targetType: 'customer',
      targetId: req.params.id, targetName: row.name, ip: clientIp(req) })
    res.json({ message: '认领成功', customer: shape(row) })
  } catch (err) { next(err) }
})

/**
 * POST /api/customers/batch/recycle —— 批量丢入公海
 * 逐条校验权限（负责人本人或管理角色），返回成功/失败统计。
 */
router.post('/batch-recycle', async (req, res, next) => {
  try {
    const { ids } = req.body || {}
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ message: '请选择客户' })
    const db = getDb()
    let succeeded = 0
    const failed = []
    for (const id of ids) {
      try {
        const cur = (await db.query('SELECT id,name,owner_id,owner_name,pool_id FROM customers WHERE id=$1', [id])).rows[0]
        if (!cur) { failed.push({ id, reason: '客户不存在' }); continue }
        if (cur.owner_id == null) { failed.push({ id, name: cur.name, reason: '已在公海' }); continue }
        const isOwner = cur.owner_id === req.user.id
        if (!isOwner && !req.user.permissions.includes('manage')) {
          failed.push({ id, name: cur.name, reason: '无权操作' }); continue
        }
        const targetPool = req.body?.pool_id || cur.pool_id || 'pool_default'
        await db.query(
          'UPDATE customers SET owner_id=NULL,owner_name=NULL,department_id=NULL,pool_id=$1,updated_at=$2 WHERE id=$3',
          [targetPool, now(), id])
        await writeLog({ user: req.user, action: 'recycle', targetType: 'customer',
          targetId: id, targetName: cur.name, detail: { batch: true, from_owner: cur.owner_name, pool_id: targetPool }, ip: clientIp(req) })
        succeeded++
      } catch (e) { failed.push({ id, reason: e.message }) }
    }
    res.json({ message: `成功 ${succeeded} 条`, succeeded, failed })
  } catch (err) { next(err) }
})

/**
 * POST /api/customers/batch/assign —— 批量分配（管理权限）
 */
router.post('/batch-assign', requirePerm('manage'), async (req, res, next) => {
  try {
    const { ids, target_id } = req.body || {}
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ message: '请选择客户' })
    if (!target_id) return res.status(400).json({ message: '请选择目标成员' })
    const db = getDb()
    const u = (await db.query(
      'SELECT id,display_name,department_id FROM users WHERE id=$1 AND status=$2',
      [target_id, 'active'])).rows[0]
    if (!u) return res.status(404).json({ message: '目标成员不存在或已禁用' })
    let succeeded = 0
    const failed = []
    for (const id of ids) {
      try {
        const r = await db.query(
          `UPDATE customers SET owner_id=$1,owner_name=$2,department_id=$3,updated_at=$4
           WHERE id=$5 AND deleted_at IS NULL RETURNING id,name`,
          [u.id, u.display_name, u.department_id, now(), id])
        if (!r.rows.length) { failed.push({ id, reason: '客户不存在' }); continue }
        await writeLog({ user: req.user, action: 'assign', targetType: 'customer',
          targetId: id, targetName: r.rows[0].name,
          detail: { batch: true, to_owner: u.display_name }, ip: clientIp(req) })
        succeeded++
      } catch (e) { failed.push({ id, reason: e.message }) }
    }
    res.json({ message: `成功分配 ${succeeded} 条给 ${u.display_name}`, succeeded, failed })
  } catch (err) { next(err) }
})

/**
 * POST /api/customers/batch/claim —— 批量认领公海客户（并发安全）
 */
router.post('/batch-claim', async (req, res, next) => {
  try {
    const { ids } = req.body || {}
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ message: '请选择客户' })
    const db = getDb()
    let succeeded = 0
    const failed = []
    for (const id of ids) {
      try {
        const cur = (await db.query('SELECT owner_name,pool_id FROM customers WHERE id=$1', [id])).rows[0]
        if (cur && !(await canAccessPool(req.user, cur.pool_id))) {
          failed.push({ id, name: cur.name, reason: '无权认领该资源池' }); continue
        }
        const r = await db.query(
          `UPDATE customers SET owner_id=$1,owner_name=$2,department_id=$3,last_follow_at=$4,updated_at=$4
           WHERE id=$5 AND owner_id IS NULL AND deleted_at IS NULL RETURNING id,name`,
          [req.user.id, req.user.display_name, req.user.department_id || null, now(), id])
        if (!r.rows.length) {
          const ex = (await db.query('SELECT owner_name FROM customers WHERE id=$1', [id])).rows[0]
          failed.push({ id, reason: ex ? `已被 ${ex.owner_name || '他人'} 认领` : '客户不存在' })
          continue
        }
        await writeLog({ user: req.user, action: 'claim', targetType: 'customer',
          targetId: id, targetName: r.rows[0].name, detail: { batch: true }, ip: clientIp(req) })
        succeeded++
      } catch (e) { failed.push({ id, reason: e.message }) }
    }
    res.json({ message: `成功认领 ${succeeded} 条`, succeeded, failed })
  } catch (err) { next(err) }
})

/** POST /api/customers/:id/assign —— 管理员分配客户给成员 */
router.post('/:id/assign', requirePerm('manage'), async (req, res, next) => {
  try {
    const { target_id } = req.body || {}
    if (!target_id) return res.status(400).json({ message: '请选择目标成员' })
    const db = getDb()
    const u = (await db.query(
      'SELECT id,display_name,department_id FROM users WHERE id=$1 AND status=$2',
      [target_id, 'active'])).rows[0]
    if (!u) return res.status(404).json({ message: '目标成员不存在或已禁用' })
    const r = await db.query(
      `UPDATE customers SET owner_id=$1, owner_name=$2, department_id=$3, updated_at=$4
       WHERE id=$5 AND deleted_at IS NULL RETURNING id, name`,
      [u.id, u.display_name, u.department_id, now(), req.params.id])
    if (!r.rows.length) return res.status(404).json({ message: '客户不存在' })
    await writeLog({ user: req.user, action: 'assign', targetType: 'customer',
      targetId: req.params.id, targetName: r.rows[0].name,
      detail: { to_owner: u.display_name }, ip: clientIp(req) })
    res.json({ message: `已分配给 ${u.display_name}` })
  } catch (err) { next(err) }
})

export default router
