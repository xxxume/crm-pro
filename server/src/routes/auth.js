import { Router } from 'express'
import { getDb } from '../db.js'
import { signToken, requireAuth, writeLog } from '../auth.js'
import { hashPassword, verifyPassword, uid, now, clientIp } from '../utils.js'

const router = Router()

/**
 * 系统启动时确保超级管理员存在。
 * 从环境变量 SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD 读取，
 * 默认 admin / admin123456（生产务必修改）。
 */
export async function bootstrapSuperAdmin() {
  const db = getDb()
  const r = await db.query("SELECT id FROM users WHERE is_super = true LIMIT 1")
  if (r.rows.length) return { created: false }

  const username = process.env.SUPER_ADMIN_USERNAME || 'admin'
  const password = process.env.SUPER_ADMIN_PASSWORD || 'admin123456'

  // 确保有一个超级管理员角色（兜底）
  let roleR = await db.query("SELECT id FROM roles WHERE code = 'super_admin' LIMIT 1")
  let roleId
  if (!roleR.rows.length) {
    roleId = uid()
    await db.query(
      `INSERT INTO roles (id, name, code, data_scope, permissions, is_system, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [roleId, '超级管理员', 'super_admin', 'all',
       JSON.stringify(['view', 'create', 'edit', 'delete', 'export', 'manage']),
       true, '系统内置最高权限角色'],
    )
  } else {
    roleId = roleR.rows[0].id
  }

  // 若同名账号已存在则升级为超管，否则新建
  const exist = await db.query('SELECT id FROM users WHERE username = $1', [username])
  if (exist.rows.length) {
    await db.query('UPDATE users SET is_super = true, role_id = $2, status = $1 WHERE id = $3',
      ['active', roleId, exist.rows[0].id])
  } else {
    await db.query(
      `INSERT INTO users (id, username, password_hash, display_name, role_id, is_super, must_change_pwd, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [uid(), username, hashPassword(password), '超级管理员', roleId,
       true, password === 'admin123456', 'active'],
    )
  }
  console.log(`[auth] 超级管理员已就绪：${username}（请尽快修改初始密码）`)
  return { created: true, username, password }
}

/** POST /api/auth/login —— 账号密码登录 */
router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body || {}
    if (!username || !password) return res.status(400).json({ message: '请输入账号和密码' })

    const db = getDb()
    const r = await db.query('SELECT * FROM users WHERE username = $1', [String(username).trim()])
    const user = r.rows[0]
    if (!user) return res.status(401).json({ message: '账号或密码错误' })
    if (user.status !== 'active') return res.status(403).json({ message: '账号已被禁用，请联系管理员' })
    if (!verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ message: '账号或密码错误' })
    }

    await db.query('UPDATE users SET last_login_at = $1 WHERE id = $2', [now(), user.id])
    const token = signToken(user)

    const infoR = await db.query(
      `SELECT u.id, u.username, u.display_name, u.email, u.phone, u.department_id,
              u.role_id, u.is_super, u.must_change_pwd,
              r.name AS role_name, r.code AS role_code, r.data_scope, r.permissions,
              d.name AS department_name
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN departments d ON d.id = u.department_id
       WHERE u.id = $1`, [user.id])
    const info = infoR.rows[0]

    await writeLog({
      user: { id: user.id, display_name: user.display_name },
      action: 'login', targetType: 'user', targetId: user.id,
      targetName: user.display_name, ip: clientIp(req),
    })

    res.json({
      token,
      user: {
        ...info,
        is_super: !!info.is_super,
        permissions: info.is_super
          ? ['view', 'create', 'edit', 'delete', 'export', 'manage']
          : JSON.parse(info.permissions || '[]'),
        data_scope: info.is_super ? 'all' : (info.data_scope || 'self'),
      },
    })
  } catch (err) { next(err) }
})

/** GET /api/auth/me —— 获取当前用户 */
router.get('/me', requireAuth, (req, res) => {
  const u = req.user
  res.json({
    user: {
      id: u.id, username: u.username, display_name: u.display_name,
      email: u.email, phone: u.phone, department_id: u.department_id,
      department_name: u.department_name, role_id: u.role_id,
      role_name: u.role_name, role_code: u.role_code,
      is_super: u.is_super, must_change_pwd: u.must_change_pwd,
      data_scope: u.data_scope, permissions: u.permissions,
      perm_overridden: !!u.perm_overridden, scope_overridden: !!u.scope_overridden,
    },
  })
})

/** POST /api/auth/change-password —— 修改自己密码 */
router.post('/change-password', requireAuth, async (req, res, next) => {
  try {
    const { old_password, new_password } = req.body || {}
    if (!new_password || String(new_password).length < 6) {
      return res.status(400).json({ message: '新密码至少 6 位' })
    }
    const db = getDb()
    const r = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id])
    if (!verifyPassword(old_password, r.rows[0].password_hash)) {
      return res.status(400).json({ message: '原密码错误' })
    }
    await db.query(
      'UPDATE users SET password_hash = $1, must_change_pwd = false, updated_at = $2 WHERE id = $3',
      [hashPassword(new_password), now(), req.user.id],
    )
    await writeLog({
      user: req.user, action: 'reset_pwd', targetType: 'user',
      targetId: req.user.id, targetName: req.user.display_name,
      detail: { self: true }, ip: clientIp(req),
    })
    res.json({ message: '密码已修改' })
  } catch (err) { next(err) }
})

/** POST /api/auth/logout —— 登出（JWT 无状态，仅记日志） */
router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await writeLog({ user: req.user, action: 'logout', targetType: 'user',
      targetId: req.user.id, targetName: req.user.display_name, ip: clientIp(req) })
    res.json({ message: '已退出' })
  } catch (err) { next(err) }
})

export default router
