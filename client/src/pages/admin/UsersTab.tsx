import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, post, put, del } from '../../api'
import type { User, Department, RoleItem, Pool, Action } from '../../types'
import { ACTION_LABELS, SCOPE_LABELS } from '../../types'
import { useDialog } from '../../components/Dialog'

interface Member extends User {}

export function UsersTab({ isSuper }: { isSuper: boolean }) {
  const dlg = useDialog()
  const [list, setList] = useState<Member[]>([])
  const [depts, setDepts] = useState<Department[]>([])
  const [roles, setRoles] = useState<RoleItem[]>([])
  const [pools, setPools] = useState<Pool[]>([])
  const [modal, setModal] = useState<Member | null | undefined>(undefined)
  const [resetFor, setResetFor] = useState<Member | null>(null)

  const load = useCallback(async () => {
    const [u, d, r, p] = await Promise.all([
      api<{ list: Member[] }>('/api/admin/users'),
      api<{ list: Department[] }>('/api/admin/departments'),
      api<{ list: RoleItem[] }>('/api/admin/roles'),
      api<{ list: Pool[] }>('/api/pools').catch(() => ({ list: [] })),
    ])
    setList(u.list); setDepts(d.list); setRoles(r.list); setPools(p.list)
  }, [])
  useEffect(() => { load() }, [load])

  async function toggleStatus(m: Member) {
    const next = m.status === 'active' ? 'disabled' : 'active'
    if (!await dlg.confirm({ title: next === 'disabled' ? '禁用成员' : '启用成员',
      message: `确认${next === 'disabled' ? '禁用' : '启用'}成员「${m.display_name}」？`, danger: next === 'disabled' })) return
    try {
      await put(`/api/admin/users/${m.id}`, { status: next })
      dlg.toast({ message: '已保存', type: 'success' })
      load()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function remove(m: Member) {
    if (!await dlg.confirm({ title: '删除成员', danger: true,
      message: `确认删除成员「${m.display_name}」？\n其名下客户将回到公海。`, confirmText: '确认删除' })) return
    try { await del(`/api/admin/users/${m.id}`); dlg.toast({ message: '已删除', type: 'success' }); load() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div>
      <div className="panel-head">
        <h3>成员管理</h3>
        <button className="btn btn-primary btn-sm" onClick={() => setModal(null)}>+ 新增成员</button>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr>
            <th>成员</th><th>账号</th><th>部门</th><th>角色</th><th>功能权限</th><th>数据范围</th><th>可见公海池</th><th>状态</th><th>最后登录</th><th style={{ width: 200 }}>操作</th>
          </tr></thead>
          <tbody>
            {list.map(m => (
              <tr key={m.id}>
                <td><b>{m.display_name}</b>{m.is_super && <span className="super-tag">超管</span>}</td>
                <td>{m.username}</td>
                <td>{m.department_name || '-'}</td>
                <td>{m.role_name || (m.is_super ? '超级管理员' : '-')}</td>
                <td>{(m as any).permissions_override_parsed
                  ? <span className="override-tag">自定义（{((m as any).permissions_override_parsed as string[]).join('、') || '无'}）</span>
                  : <span className="scope-tag">跟随角色</span>}</td>
                <td><span className="scope-tag">{m.is_super ? '全部' : (m.data_scope === 'all' ? '全部' : m.data_scope === 'dept' ? '本部门' : '本人')}</span>
                  {(m as any).data_scope_override && <span className="override-tag" title="已单独覆盖">✎</span>}</td>
                <td>{m.is_super || !m.pool_ids?.length
                  ? <span className="scope-tag">全部</span>
                  : <span className="pool-tags">{m.pool_ids.map(id => {
                      const p = pools.find(x => x.id === id)
                      return <span key={id} className="pool-mini-tag" style={{ borderColor: p?.color }}>{p?.name || id}</span>
                    })}</span>}</td>
                <td><span className={`status-dot ${m.status === 'active' ? 'on' : 'off'}`}>{m.status === 'active' ? '启用' : '禁用'}</span></td>
                <td>{m.last_login_at ? new Date(m.last_login_at).toLocaleString('zh-CN') : '从未'}</td>
                <td><div className="row-actions">
                  <button className="link" onClick={() => setModal(m)}>编辑</button>
                  <button className="link" onClick={() => setResetFor(m)}>重置密码</button>
                  {!m.is_super && <button className="link" onClick={() => toggleStatus(m)}>{m.status === 'active' ? '禁用' : '启用'}</button>}
                  {isSuper && !m.is_super && <button className="link link-danger" onClick={() => remove(m)}>删除</button>}
                </div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {modal !== undefined && <UserModal member={modal} depts={depts} roles={roles} pools={pools}
        onClose={() => setModal(undefined)} onSaved={() => { load(); setModal(undefined) }} />}
      {resetFor && <ResetPwd member={resetFor} onClose={() => setResetFor(null)} />}
    </div>
  )
}

function UserModal({ member, depts, roles, pools, onClose, onSaved }: {
  member: Member | null; depts: Department[]; roles: RoleItem[]; pools: Pool[]
  onClose: () => void; onSaved: () => void
}) {
  const [f, setF] = useState({
    username: '', password: '', display_name: '', email: '', phone: '',
    department_id: '', role_id: '',
  })
  const [poolIds, setPoolIds] = useState<string[]>([])
  // 权限覆盖：null=跟随角色；数组=自定义权限
  const [permOverride, setPermOverride] = useState<Action[] | null>(null)
  // 数据范围覆盖：''=跟随角色
  const [scopeOverride, setScopeOverride] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (member) setF({
      username: member.username, password: '', display_name: member.display_name,
      email: member.email || '', phone: member.phone || '',
      department_id: member.department_id || '', role_id: member.role_id || '',
    })
    setPoolIds(member?.pool_ids || [])
    const m = member as any
    setPermOverride(m?.permissions_override_parsed ?? null)
    setScopeOverride(m?.data_scope_override || '')
  }, [member])

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError('')
    if (!member && (!f.username || !f.password)) { setError('账号和密码必填'); return }
    setBusy(true)
    try {
      const payload = {
        username: f.username, password: f.password, display_name: f.display_name,
        email: f.email, phone: f.phone,
        department_id: f.department_id || null, role_id: f.role_id || null,
        permissions_override: permOverride, data_scope_override: scopeOverride || null,
      }
      let uid = member?.id
      if (member) await put(`/api/admin/users/${member.id}`, payload)
      else { const created = await post<{ id: string }>('/api/admin/users', payload); uid = created.id }
      // 保存可见资源池（空数组=全部可见）
      if (uid) await put(`/api/admin/users/${uid}/pools`, { pool_ids: poolIds })
      onSaved()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <div className="modal-head"><h3>{member ? '编辑成员' : '新增成员'}</h3><button className="modal-x" onClick={onClose}>×</button></div>
        <form onSubmit={submit} className="modal-body">
          <div className="form-grid">
            <label>账号 <em>*</em><input value={f.username} onChange={e => setF({ ...f, username: e.target.value })} disabled={!!member} /></label>
            <label>姓名<input value={f.display_name} onChange={e => setF({ ...f, display_name: e.target.value })} /></label>
            {!member && <label>密码 <em>*</em><input type="password" value={f.password} onChange={e => setF({ ...f, password: e.target.value })} placeholder="至少6位" /></label>}
            <label>手机<input value={f.phone} onChange={e => setF({ ...f, phone: e.target.value })} /></label>
            <label>邮箱<input value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></label>
            <label>部门<select value={f.department_id} onChange={e => setF({ ...f, department_id: e.target.value })}>
              <option value="">未分配</option>{depts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select></label>
            <label>角色<select value={f.role_id} onChange={e => setF({ ...f, role_id: e.target.value })}>
              <option value="">未分配</option>{roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select></label>
          </div>
          <div className="pool-perm">
            <div className="pool-perm-head">
              <b>可见公海资源池</b>
              <span className="hint">不勾选 = 全部可见</span>
              <div className="pool-perm-actions">
                <button type="button" className="link" onClick={() => setPoolIds(pools.map(p => p.id))}>全选</button>
                <button type="button" className="link" onClick={() => setPoolIds([])}>清空</button>
              </div>
            </div>
            <div className="pool-perm-list">
              {pools.map(p => (
                <label key={p.id} className="pool-check">
                  <input type="checkbox" checked={poolIds.includes(p.id)}
                    onChange={e => setPoolIds(prev => e.target.checked ? [...prev, p.id] : prev.filter(x => x !== p.id))} />
                  <span className="pool-dot" style={{ background: p.color }} />{p.name}
                </label>
              ))}
              {pools.length === 0 && <span className="hint">暂无资源池</span>}
            </div>
          </div>

          <div className="perm-override">
            <div className="pool-perm-head"><b>功能权限</b>
              <span className="hint">留空跟随角色；勾选则按这里的功能权限生效</span>
            </div>
            <div className="perm-mode">
              <label className="pool-check">
                <input type="radio" name="permMode" checked={permOverride === null}
                  onChange={() => setPermOverride(null)} />跟随角色
              </label>
              <label className="pool-check">
                <input type="radio" name="permMode" checked={permOverride !== null}
                  onChange={() => setPermOverride(member ? ((member as any).role_permissions_parsed || []) : ['view'])} />自定义
              </label>
              {permOverride === null && member && (
                <span className="hint">角色默认：{(((member as any).role_permissions_parsed || []) as string[]).join('、') || '无'}</span>
              )}
            </div>
            {permOverride !== null && (
              <div className="pool-perm-list">
                {ACTION_LABELS.map(a => (
                  <label key={a.key} className="pool-check">
                    <input type="checkbox" checked={permOverride.includes(a.key)}
                      onChange={e => setPermOverride(prev => {
                        const cur = prev || []
                        return e.target.checked ? [...cur, a.key] : cur.filter(x => x !== a.key)
                      })} />{a.label}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="perm-override">
            <div className="pool-perm-head"><b>数据范围</b>
              <span className="hint">留空跟随角色</span>
            </div>
            <select value={scopeOverride} onChange={e => setScopeOverride(e.target.value)}>
              <option value="">跟随角色（{member ? (SCOPE_LABELS[(member as any).role_data_scope as keyof typeof SCOPE_LABELS] || '本人可见') : '本人可见'}）</option>
              {(Object.keys(SCOPE_LABELS) as (keyof typeof SCOPE_LABELS)[]).map(k =>
                <option key={k} value={k}>{SCOPE_LABELS[k]}</option>)}
            </select>
          </div>

          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
          </div>
        </form>
      </div>
    </div>
  )
}

function ResetPwd({ member, onClose }: { member: Member; onClose: () => void }) {
  const dlg = useDialog()
  const [pwd, setPwd] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (pwd.length < 6) { setError('密码至少 6 位'); return }
    setBusy(true); setError('')
    try {
      await post(`/api/admin/users/${member.id}/reset-password`, { password: pwd })
      onClose(); dlg.toast({ message: '密码已重置，该成员下次登录需修改', type: 'success' })
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }
  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal" style={{ maxWidth: 400 }}>
        <div className="modal-head"><h3>重置「{member.display_name}」密码</h3><button className="modal-x" onClick={onClose}>×</button></div>
        <form onSubmit={submit} className="modal-body">
          <label>新密码<input type="password" value={pwd} onChange={e => setPwd(e.target.value)} placeholder="至少 6 位" /></label>
          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button className="btn btn-primary" disabled={busy}>确认重置</button>
          </div>
        </form>
      </div>
    </div>
  )
}
