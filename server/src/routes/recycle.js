import { Router } from 'express'
import { getDb } from '../db.js'
import { requireAuth, requirePerm, requireManage, dataScopeClause, canAccessPool, writeLog } from '../auth.js'
import { now, clientIp, escapeLike } from '../utils.js'

const router = Router()
router.use(requireAuth, requirePerm('view'))

/** GET /api/recycle —— 回收站列表（当前权限范围内已删除的客户） */
router.get('/', async (req, res, next) => {
  try {
    const db = getDb()
    const { keyword, page = 1, page_size = 20 } = req.query
    // 用包含已删除的范围，再强制只看已删除
    const scope = await dataScopeClause(req.user, 'c', true)
    const conds = ['c.deleted_at IS NOT NULL']
    const params = []
    // conds[0] 不含占位符，scope 的 $1 就是整条 WHERE 的第 1 个参数，不能重编号
    const whereSql = scope.sql.replace(/^\s*AND\s+/i, '')
    if (whereSql) {
      conds.push(whereSql)
      params.push(...scope.params)
    }
    if (keyword) {
      const kw = `%${escapeLike(keyword)}%`
      params.push(kw, kw)
      conds.push(`(c.name LIKE $${params.length - 1} ESCAPE '\\' OR c.phone LIKE $${params.length} ESCAPE '\\')`)
    }
    const where = 'WHERE ' + conds.join(' AND ')
    const size = Math.min(Math.max(Number(page_size) || 20, 1), 200)
    const off = (Number(page) - 1) * size
    const listR = await db.query(
      `SELECT c.* FROM customers c ${where}
       ORDER BY c.deleted_at DESC NULLS LAST LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, size, off])
    const countR = await db.query(`SELECT COUNT(*)::int AS n FROM customers c ${where}`, params)
    res.json({ list: listR.rows, total: countR.rows[0].n, page: Number(page), page_size: size })
  } catch (err) { next(err) }
})

/** 还原单条：校验归属与资源池，池不在了归默认池、负责人失效则回公海 */
async function restoreOne(user, id) {
  const db = getDb()
  const cur = (await db.query('SELECT * FROM customers WHERE id=$1', [id])).rows[0]
  if (!cur) return { ok: false, reason: '客户不存在' }
  if (!cur.deleted_at) return { ok: false, reason: '客户未删除' }
  if (!(await canAccessPool(user, cur.pool_id))) return { ok: false, reason: '无权操作该资源池' }
  // 负责人仍是启用成员才保留，否则回公海
  let ownerId = cur.owner_id, ownerName = cur.owner_name, deptId = cur.department_id
  if (ownerId) {
    const u = (await db.query("SELECT id,display_name,department_id FROM users WHERE id=$1 AND status='active'", [ownerId])).rows[0]
    if (!u) { ownerId = null; ownerName = null; deptId = null }
    else { ownerName = u.display_name; deptId = u.department_id }
  }
  // 池被删除则归默认池
  let poolId = cur.pool_id
  if (poolId) {
    const p = (await db.query('SELECT id FROM pools WHERE id=$1', [poolId])).rows[0]
    if (!p) poolId = 'pool_default'
  }
  await db.query(
    `UPDATE customers SET owner_id=$1, owner_name=$2, department_id=$3, pool_id=$4, deleted_at=NULL, updated_at=$5
     WHERE id=$6`,
    [ownerId, ownerName, deptId, poolId, now(), id])
  await writeLog({ user, action: 'restore_customer', targetType: 'customer', targetId: id,
    targetName: cur.name, detail: { from: 'recycle' }, ip: null })
  return { ok: true }
}

/** POST /api/recycle/:id/restore —— 还原单个 */
router.post('/:id/restore', requirePerm('edit'), async (req, res, next) => {
  try {
    const r = await restoreOne(req.user, req.params.id)
    if (!r.ok) return res.status(400).json({ message: r.reason })
    res.json({ message: '客户已还原' })
  } catch (err) { next(err) }
})

/** POST /api/recycle/restore —— 批量还原 */
router.post('/restore', requirePerm('edit'), async (req, res, next) => {
  try {
    const { ids } = req.body || {}
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ message: '请选择客户' })
    let succeeded = 0
    const failed = []
    for (const id of ids) {
      const r = await restoreOne(req.user, id)
      if (r.ok) succeeded++
      else failed.push({ id, reason: r.reason })
    }
    res.json({ message: `成功还原 ${succeeded} 条`, succeeded, failed })
  } catch (err) { next(err) }
})

/** DELETE /api/recycle/:id —— 永久删除（不可恢复，需管理权限） */
router.delete('/:id', requireManage, async (req, res, next) => {
  try {
    const db = getDb()
    const cur = (await db.query('SELECT * FROM customers WHERE id=$1', [req.params.id])).rows[0]
    if (!cur) return res.status(404).json({ message: '客户不存在' })
    if (!cur.deleted_at) return res.status(400).json({ message: '客户不在回收站' })
    if (!(await canAccessPool(req.user, cur.pool_id))) return res.status(403).json({ message: '无权操作该资源池' })
    await db.query('DELETE FROM follow_ups WHERE customer_id=$1', [req.params.id])
    await db.query('DELETE FROM customers WHERE id=$1', [req.params.id])
    await writeLog({ user: req.user, action: 'purge', targetType: 'customer', targetId: req.params.id,
      targetName: cur.name, ip: clientIp(req) })
    res.json({ message: '客户已永久删除' })
  } catch (err) { next(err) }
})

/** DELETE /api/recycle —— 清空回收站（需管理权限） */
router.delete('/', requireManage, async (req, res, next) => {
  try {
    const db = getDb()
    // 只清当前用户可见范围内的已删除客户
    const scope = await dataScopeClause(req.user, 'c', true)
    const where = `WHERE c.deleted_at IS NOT NULL${scope.sql}`
    const idsR = await db.query(`SELECT c.id FROM customers c ${where}`, scope.params)
    const ids = idsR.rows.map(r => r.id)
    if (ids.length) {
      await db.query(`DELETE FROM follow_ups WHERE customer_id = ANY($1::bigint[])`, [ids])
      await db.query(`DELETE FROM customers WHERE id = ANY($1::bigint[])`, [ids])
    }
    await writeLog({ user: req.user, action: 'purge', targetType: 'customer',
      detail: { clear_all: true, count: ids.length }, ip: clientIp(req) })
    res.json({ message: `已清空回收站，永久删除 ${ids.length} 条` })
  } catch (err) { next(err) }
})

export default router
