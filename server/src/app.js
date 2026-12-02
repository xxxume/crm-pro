import express from 'express'
import cors from 'cors'
import authRoutes from './routes/auth.js'
import adminRoutes from './routes/admin.js'
import customerRoutes from './routes/customers.js'
import followupRoutes from './routes/followups.js'
import excelRoutes from './routes/excel.js'
import backupRoutes from './routes/backup.js'
import poolRoutes from './routes/pools.js'
import recycleRoutes from './routes/recycle.js'

export function createApp() {
  const app = express()

  const origins = (process.env.CORS_ORIGIN || 'http://localhost:8080')
    .split(',').map(s => s.trim()).filter(Boolean)

  // 前端与 API 由同一 nginx 反代，浏览器 Origin 与请求 Host 同源。
  // 绑定任意域名/IP/端口时自动放行，无需再改 .env 的 CORS_ORIGIN。
  // 兼容宝塔等外层反代：优先比对 X-Forwarded-Host，其次 Host，忽略端口差异。
  const isSameOrigin = (origin, req) => {
    try {
      const o = new URL(origin)
      const hosts = [req.headers['x-forwarded-host'], req.headers.host]
        .flatMap(v => String(v || '').split(','))
        .map(s => s.trim().toLowerCase()).filter(Boolean)
      return hosts.some(h => h === o.host.toLowerCase() || h.replace(/:\d+$/, '') === o.hostname.toLowerCase())
    } catch { return false }
  }

  app.use((req, res, next) => cors({
    origin(origin, callback) {
      if (!origin || origins.includes('*') || origins.includes(origin) || isSameOrigin(origin, req)) {
        return callback(null, true)
      }
      callback(new Error(`CORS 不允许的来源: ${origin}`))
    },
    credentials: true,
  })(req, res, next))
  app.use(express.json({ limit: '100mb' })) // Excel 导入 / 备份快照上传需要较大体积

  app.get('/api/health', (_req, res) => res.json({ ok: true, ts: Date.now() }))

  // 挂载路由。注意顺序：excel 的 /customers/import/* 与 /customers/export 需在 customerRoutes 的 /:id 之前，
  // 但它们挂在不同前缀下，这里用统一 /api 前缀，靠各 router 内部路径区分。
  app.use('/api/auth', authRoutes)
  app.use('/api/admin/backup', backupRoutes) // 备份管理（须在 admin 之前）
  app.use('/api/pools', poolRoutes)          // 公海资源池
  app.use('/api/recycle', recycleRoutes)     // 回收站（须在 customers 之前）
  app.use('/api/admin', adminRoutes)
  app.use('/api', excelRoutes)       // /api/customers/import/*, /api/customers/export
  app.use('/api', followupRoutes)    // /api/customers/:id/followups, /api/followups/:id
  app.use('/api/customers', customerRoutes) // /api/customers, /api/customers/:id

  app.use('/api', (_req, res) => res.status(404).json({ message: '接口不存在' }))
  app.use((err, _req, res, _next) => {
    console.error('[error]', err)
    if (err.message?.startsWith('CORS')) return res.status(403).json({ message: err.message })
    res.status(500).json({ message: '服务器内部错误' })
  })
  return app
}
