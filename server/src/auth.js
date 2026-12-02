import jwt from 'jsonwebtoken'
import { getDb } from './db.js'
import { parseJson } from './utils.js'

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me'
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d'

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, username: user.username },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN },
  )
}

export function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET) } catch { return null }
}

/** 从 header 提取 token */
export function tokenFrom(req) {
  const h = req.headers.authorization || ''
  if (h.startsWith('Bearer ')) return h.slice(7)
  return null
}

/**
 * 加载完整用户信息（含角色权限、部门）。
 * 返回 null 表示用户不存在/被禁用。
 */
export async function loadUser(userId) {
  const db = getDb()
  const r = await db.query(
    `SELECT u.id, u.username, u.display_name, u.email, u.phone, u.department_id,
            u.role_id, u.status, u.is_super, u.permissions_override, u.data_scope_override,
            r.name AS role_name, r.code AS role_code, r.data_scope, r.permissions,
            d.name AS department_name, d.parent_id AS department_parent
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN departments d ON d.id = u.department_id
     WHERE u.id = $1`,
    [userId],
  )
  if (!r.rows.length) return null
  const u = r.rows[0]
  if (u.status !== 'active') return null
  // 用户级覆盖优先，留空则跟随角色
  const perms = u.permissions_override != null && u.permissions_override !== ''
    ? parseJson(u.permissions_override, [])
    : parseJson(u.permissions, [])
  const scope = u.data_scope_override || u.data_scope || 'self'
  return {
    ...u,
    is_super: !!u.is_super,
    permissions: u.is_super
      ? ['view', 'create', 'edit', 'delete', 'export', 'manage']
      : perms,
    data_scope: u.is_super ? 'all' : scope,
    // 标记是否使用了覆盖（前端展示用）
    perm_overridden: u.permissions_override != null && u.permissions_override !== '',
    scope_overridden: !!u.data_scope_override,
  }
}

/**
 * 鉴权中间件：要求已登录。把 req.user 填充好。
 */
export async function requireAuth(req, res, next) {
  const token = tokenFrom(req)
  if (!token) return res.status(401).json({ message: '未登录' })
  const payload = verifyToken(token)
  if (!payload?.sub) return res.status(401).json({ message: '登录已失效，请重新登录' })
  try {
    const user = await loadUser(payload.sub)
    if (!user) return res.status(403).json({ message: '账号不存在或已被禁用' })
    req.user = user
    next()
  } catch (err) {
    next(err)
  }
}

/** 超级管理员守卫 */
export function requireSuper(req, res, next) {
  if (!req.user?.is_super) return res.status(403).json({ message: '仅超级管理员可操作' })
  next()
}

/** 管理权限守卫（超级管理员 或 拥有 manage 权限） */
export function requireManage(req, res, next) {
  if (!req.user?.permissions.includes('manage')) {
    return res.status(403).json({ message: '需要管理权限' })
  }
  next()
}

/**
 * 功能权限守卫工厂：requirePerm('create') / requirePerm('export')
 * 通过 requireAuth 后使用。
 */
export function requirePerm(action) {
  return (req, res, next) => {
    if (!req.user?.permissions.includes(action)) {
      return res.status(403).json({ message: `无「${ACTION_LABEL[action] || action}」权限` })
    }
    next()
  }
}

export const ACTION_LABEL = {
  view: '查看', create: '新增', edit: '编辑', delete: '删除',
  export: '导出', manage: '管理',
}

/**
 * 当前用户可见的公海池 id 列表。
 *  - 超管：null（表示全部）
 *  - user_pools 无记录：null（向后兼容，默认全可见）
 *  - 已配置：返回 id 数组（仅可见这些池的公海客户）
 */
export async function visiblePoolIds(user) {
  if (user?.is_super) return null
  const db = getDb()
  const r = await db.query('SELECT pool_id FROM user_pools WHERE user_id=$1', [user.id])
  return r.rows.length ? r.rows.map(x => x.pool_id) : null
}

/** 判断用户是否可访问某资源池的公海客户 */
export async function canAccessPool(user, poolId) {
  const ids = await visiblePoolIds(user)
  if (ids === null) return true
  if (!poolId) return true // 历史公海客户无 pool_id，兼容放行
  return ids.includes(poolId)
}

/**
 * 计算当前用户的数据可见范围 SQL 片段与参数。
 * 用于客户列表、统计等查询，保证业务员看不到越权数据。
 *
 * 规则：
 *  - 超管：不加任何限制
 *  - all: 仅受资源池可见性限制
 *  - dept: owner 属于本部门及子部门 或 自己，且属于可见池
 *  - self: owner_id = 当前用户，且属于可见池
 *
 * 资源池可见性（严格隔离）：配置了可见池的用户，其可见的**所有客户**
 * （含认领后的私有客户）都必须属于可见池；未配置者不受池限制。
 */
export async function dataScopeClause(user, alias = 'c', includeDeleted = false) {
  // 超管也需过滤软删除（回收站单独走 includeDeleted=true）
  if (user.is_super) return { sql: includeDeleted ? '' : ` AND ${alias}.deleted_at IS NULL`, params: [] }

  // 1) owner/dept 核心范围（占位符从 $1 起）
  let core = { sql: '', params: [] }
  if (user.data_scope === 'dept') {
    const deptIds = await collectDeptAndChildren(user.department_id)
    const ids = deptIds.length ? deptIds : ['__none__']
    const ph = ids.map((_, i) => `$${i + 1}`).join(',')
    core = {
      sql: ` AND (${alias}.owner_id IS NULL OR ${alias}.department_id IN (${ph}) OR ${alias}.owner_id = $${ids.length + 1})`,
      params: [...ids, user.id],
    }
  } else if (user.data_scope === 'self') {
    core = {
      sql: ` AND (${alias}.owner_id IS NULL OR ${alias}.owner_id = $1)`,
      params: [user.id],
    }
  }

  // 2) 资源池可见性（严格隔离：含私有客户）
  const poolIds = await visiblePoolIds(user)
  let poolSql = '', poolParams = []
  if (poolIds && poolIds.length) {
    const start = core.params.length
    const ph = poolIds.map((_, i) => `$${start + i + 1}`).join(',')
    // 历史无池客户（pool_id IS NULL）放行，避免老数据不可见
    poolSql = ` AND (${alias}.pool_id IN (${ph}) OR ${alias}.pool_id IS NULL)`
    poolParams = poolIds
  } else if (poolIds && poolIds.length === 0) {
    // 配置了「一个池都不可见」：仅看历史无池客户
    poolSql = ` AND ${alias}.pool_id IS NULL`
  }

  const deletedSql = includeDeleted ? '' : ` AND ${alias}.deleted_at IS NULL`
  return { sql: core.sql + poolSql + deletedSql, params: [...core.params, ...poolParams] }
}

/** 递归收集部门及其所有子部门 id */
async function collectDeptAndChildren(rootId) {
  if (!rootId) return []
  const db = getDb()
  const result = [rootId]
  const queue = [rootId]
  while (queue.length) {
    const parent = queue.shift()
    const r = await db.query('SELECT id FROM departments WHERE parent_id = $1', [parent])
    for (const row of r.rows) {
      if (!result.includes(row.id)) {
        result.push(row.id)
        queue.push(row.id)
      }
    }
  }
  return result
}

/**
 * 判断当前用户是否可操作某个客户（用于 edit/delete/认领等单点校验）。
 */
export async function canAccessCustomer(user, customer, allowDeleted = false) {
  // 已软删除的客户在普通流程中一律不可见
  if (customer.deleted_at && !allowDeleted) return false
  // 资源池可见性对所有客户生效（含认领后的私有客户），严格隔离
  if (!(await canAccessPool(user, customer.pool_id))) return false
  if (customer.owner_id == null) return true   // 公海客户过池校验即可
  if (user.data_scope === 'all') return true
  if (customer.owner_id === user.id) return true
  if (user.data_scope === 'dept') {
    const deptIds = await collectDeptAndChildren(user.department_id)
    return customer.department_id && deptIds.includes(customer.department_id)
  }
  return false
}

/** 写操作日志（内部调用，失败不影响主流程） */
export async function writeLog({ user, action, targetType, targetId, targetName, detail, ip }) {
  try {
    const db = getDb()
    await db.query(
      `INSERT INTO operation_logs (operator_id, operator_name, action, target_type, target_id, target_name, detail, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [user?.id || null, user?.display_name || '系统', action, targetType || null,
       targetId != null ? String(targetId) : null, targetName || null,
       detail ? JSON.stringify(detail) : null, ip || null],
    )
  } catch (err) {
    console.error('[log] 写日志失败:', err.message)
  }
}
