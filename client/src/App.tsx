import { useCallback, useEffect, useState } from 'react'
import { api, post, getToken, clearToken, ApiError } from './api'
import type { User, Stats } from './types'
import { Login } from './pages/Login'
import { CustomerPage } from './pages/Customers'
import { PoolPage } from './pages/Pool'
import { AdminPage } from './pages/Admin'
import { ChangePassword } from './pages/ChangePassword'

type Page = 'customers' | 'pool' | 'admin'

const NAV: { key: Page; label: string; icon: string; perm?: string }[] = [
  { key: 'customers', label: '客户管理', icon: '▦' },
  { key: 'pool', label: '客户公海', icon: '◈' },
  { key: 'admin', label: '后台管理', icon: '⚙', perm: 'manage' },
]

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState<Page>('customers')
  const [stats, setStats] = useState<Stats | null>(null)
  const [showPwd, setShowPwd] = useState(false)

  const loadMe = useCallback(async () => {
    if (!getToken()) { setLoading(false); return }
    try {
      const r = await api<{ user: User }>('/api/auth/me')
      setUser(r.user)
      if (r.user.must_change_pwd) setShowPwd(true)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) clearToken()
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { loadMe() }, [loadMe])

  const loadStats = useCallback(async () => {
    try {
      const r = await api<{ stats: Stats }>('/api/customers/stats/summary')
      setStats(r.stats)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => { if (user) loadStats() }, [user, page, loadStats])

  const onLogin = (u: User) => {
    setUser(u)
    if (u.must_change_pwd) setShowPwd(true)
  }

  const logout = async () => {
    try { await post('/api/auth/logout') } catch { /* ignore */ }
    clearToken()
    setUser(null)
    setStats(null)
  }

  if (loading) {
    return <div className="boot"><div className="boot-logo">客</div><p>加载中…</p></div>
  }

  if (!user) return <Login onLogin={onLogin} />

  const can = (action: string) => user.permissions.includes(action as any)
  const visibleNav = NAV.filter(n => !n.perm || can(n.perm))

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">客</span>
          <span className="brand-text">云客 CRM<small>客户管理系统</small></span>
        </div>
        <nav className="nav">
          {visibleNav.map(n => (
            <button key={n.key}
              className={`nav-item ${page === n.key ? 'active' : ''}`}
              onClick={() => setPage(n.key)}>
              <span className="nav-icon">{n.icon}</span>{n.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="side-stat">客户总数 <b>{stats?.total ?? '—'}</b></div>
          <div className="side-stat">公海客户 <b>{stats?.pool ?? '—'}</b></div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="topbar-title">
            {page === 'customers' ? '客户管理' : page === 'pool' ? '客户公海' : '后台管理'}
          </div>
          <div className="topbar-user">
            <div className="user-badge">
              <span className="avatar">{user.display_name.slice(0, 1)}</span>
              <span className="user-info">
                <b>{user.display_name}</b>
                <small>{user.is_super ? '超级管理员' : (user.role_name || '成员')}</small>
              </span>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => setShowPwd(true)}>改密</button>
            <button className="btn btn-ghost btn-sm" onClick={logout}>退出</button>
          </div>
        </header>

        <div className="content">
          {page === 'customers' && <CustomerPage user={user} onStatsChange={loadStats} />}
          {page === 'pool' && <PoolPage onStatsChange={loadStats} />}
          {page === 'admin' && <AdminPage user={user} />}
        </div>
      </main>

      {showPwd && <ChangePassword onClose={() => setShowPwd(false)} onChange={() => {
        setUser(u => u ? { ...u, must_change_pwd: false } : u)
      }} />}
    </div>
  )
}
