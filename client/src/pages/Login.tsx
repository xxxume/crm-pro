import { useState, type FormEvent } from 'react'
import { post, setToken } from '../api'
import type { User } from '../types'

export function Login({ onLogin }: { onLogin: (u: User) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!username.trim() || !password) { setError('请输入账号和密码'); return }
    setError(''); setBusy(true)
    try {
      const r = await post<{ token: string; user: User }>('/api/auth/login', {
        username: username.trim(), password,
      })
      setToken(r.token)
      onLogin(r.user)
    } catch (err: any) {
      setError(err.message || '登录失败')
    } finally { setBusy(false) }
  }

  return (
    <div className="login-page">
      <div className="login-box">
        <div className="login-brand">
          <span className="login-mark">客</span>
          <h1>云客 CRM</h1>
          <p>私有化客户管理系统</p>
        </div>
        <form onSubmit={submit} className="login-form">
          <label>账号
            <input value={username} onChange={e => setUsername(e.target.value)}
              placeholder="请输入账号" autoComplete="username" autoFocus />
          </label>
          <label>密码
            <input type="password" value={password} onChange={e => setPassword(e.target.value)}
              placeholder="请输入密码" autoComplete="current-password" />
          </label>
          {error && <div className="form-error">{error}</div>}
          <button className="btn btn-primary btn-block" disabled={busy} type="submit">
            {busy ? '登录中…' : '登录'}
          </button>
        </form>
        <div className="login-foot">账号由管理员分配 · 首次使用请联系管理员</div>
      </div>
    </div>
  )
}
