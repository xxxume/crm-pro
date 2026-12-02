import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, post, put, del } from '../../api'
import type { RoleItem, Action } from '../../types'
import { ACTION_LABELS, SCOPE_LABELS, type Role } from '../../types'
import { useDialog } from '../../components/Dialog'

export function RolesTab() {
  const dlg = useDialog()
  const [list, setList] = useState<RoleItem[]>([])
  const [modal, setModal] = useState<RoleItem | null | undefined>(undefined)

  const load = useCallback(async () => {
    const r = await api<{ list: RoleItem[] }>('/api/admin/roles')
    setList(r.list)
  }, [])
  useEffect(() => { load() }, [load])

  async function remove(r: RoleItem) {
    if (!await dlg.confirm({ title: '删除角色', danger: true, message: `确认删除角色「${r.name}」？`, confirmText: '确认删除' })) return
    try { await del(`/api/admin/roles/${r.id}`); dlg.toast({ message: '已删除', type: 'success' }); load() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div>
      <div className="panel-head">
        <div>
          <h3>角色权限</h3>
          <p className="hint">功能权限控制可执行的操作；数据权限控制可见的数据范围。超管始终拥有全部权限。</p>
        </div>
        <button className="btn btn-primary btn-sm" onClick={() => setModal(null)}>+ 新增角色</button>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr>
            <th>角色</th><th>标识</th><th>数据范围</th><th>功能权限</th><th>类型</th><th style={{ width: 120 }}>操作</th>
          </tr></thead>
          <tbody>{list.map(r => (
            <tr key={r.id}>
              <td><b>{r.name}</b></td>
              <td><code>{r.code}</code></td>
              <td><span className="scope-tag">{SCOPE_LABELS[r.data_scope]}</span></td>
              <td><div className="perm-tags">
                {r.permissions.length ? r.permissions.map(p =>
                  <span key={p} className="perm-tag">{ACTION_LABELS.find(a => a.key === p)?.label || p}</span>)
                  : <span className="muted">无</span>}
              </div></td>
              <td>{r.is_system ? <span className="super-tag">内置</span> : '自定义'}</td>
              <td><div className="row-actions">
                <button className="link" onClick={() => setModal(r)}>编辑</button>
                {!r.is_system && <button className="link link-danger" onClick={() => remove(r)}>删除</button>}
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {modal !== undefined && <RoleModal role={modal} onClose={() => setModal(undefined)}
        onSaved={() => { load(); setModal(undefined) }} />}
    </div>
  )
}

function RoleModal({ role, onClose, onSaved }: {
  role: RoleItem | null; onClose: () => void; onSaved: () => void
}) {
  const [name, setName] = useState(role?.name || '')
  const [code, setCode] = useState(role?.code || '')
  const [scope, setScope] = useState<Role>(role?.data_scope || 'self')
  const [perms, setPerms] = useState<Action[]>(role?.permissions || ['view'])
  const [desc, setDesc] = useState(role?.description || '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function toggle(p: Action) {
    setPerms(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!name || (!role && !code)) { setError('角色名称与标识必填'); return }
    setBusy(true); setError('')
    try {
      const payload = { name, code, data_scope: scope, permissions: perms, description: desc }
      if (role) await put(`/api/admin/roles/${role.id}`, payload)
      else await post('/api/admin/roles', payload)
      onSaved()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <div className="modal-head"><h3>{role ? '编辑角色' : '新增角色'}</h3><button className="modal-x" onClick={onClose}>×</button></div>
        <form onSubmit={submit} className="modal-body">
          <div className="form-grid">
            <label>角色名称 <em>*</em><input value={name} onChange={e => setName(e.target.value)} /></label>
            <label>角色标识 <em>*</em><input value={code} onChange={e => setCode(e.target.value)} disabled={!!role} placeholder="如 sales" /></label>
          </div>
          <label>数据范围
            <select value={scope} onChange={e => setScope(e.target.value as Role)}>
              {(Object.keys(SCOPE_LABELS) as Role[]).map(k => <option key={k} value={k}>{SCOPE_LABELS[k]}</option>)}
            </select>
          </label>
          <div className="perm-check">
            <div className="section-subtitle">功能权限</div>
            <div className="perm-grid">
              {ACTION_LABELS.map(a => (
                <label key={a.key} className="check-item">
                  <input type="checkbox" checked={perms.includes(a.key)} onChange={() => toggle(a.key)} />
                  <span>{a.label}</span>
                </label>
              ))}
            </div>
          </div>
          <label>说明<input value={desc} onChange={e => setDesc(e.target.value)} /></label>
          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
          </div>
        </form>
      </div>
    </div>
  )
}
