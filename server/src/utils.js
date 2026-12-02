import crypto from 'node:crypto'

/** 生成 UUID（用 crypto.randomUUID，Node 18+） */
export function uid() {
  return crypto.randomUUID()
}

/** 生成 6 位数字验证码 */
export function genCode() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

/** 加盐哈希密码（scrypt，Node 内置，无外部依赖） */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return `scrypt$${salt}$${hash}`
}

/** 校验密码 */
export function verifyPassword(password, stored) {
  try {
    const [algo, salt, hash] = String(stored).split('$')
    if (algo !== 'scrypt' || !salt || !hash) return false
    const calc = crypto.scryptSync(String(password), salt, 64).toString('hex')
    return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'))
  } catch {
    return false
  }
}

/** 安全的 JSON 解析 */
export function parseJson(str, fallback) {
  if (str == null) return fallback
  try { return typeof str === 'string' ? JSON.parse(str) : str } catch { return fallback }
}

/** 转义 LIKE 通配符，防止搜索注入 */
export function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, '\\$&')
}

/** 获取客户端 IP */
export function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.headers['x-real-ip']
    || req.socket?.remoteAddress
    || ''
}

/** 现在时间 ISO 字符串 */
export function now() {
  return new Date().toISOString()
}

// ============ AES-256-GCM 加解密（用于 WebDAV 密码）============
function encKey() {
  // 用 JWT_SECRET 派生 32 字节密钥，保证与部署密钥绑定
  return crypto.createHash('sha256').update(process.env.JWT_SECRET || 'dev-secret').digest()
}

/** 加密字符串，返回 base64(iv|tag|ciphertext) */
export function encrypt(text) {
  if (!text) return ''
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv)
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

/** 解密 encrypt() 生成的字符串 */
export function decrypt(payload) {
  if (!payload) return ''
  try {
    const buf = Buffer.from(payload, 'base64')
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const enc = buf.subarray(28)
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  } catch { return '' }
}
