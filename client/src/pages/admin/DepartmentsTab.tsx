import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, post, put, del } from '../../api'
import type { Department } from '../../types'
import { useDialog } from '../../components/Dialog'

export function DepartmentsTab() {
  const dlg = useDialog()
  const [list, setList] = useState<Department[]>([])
  const [modal, setModal] = useState<Department | null | undefined>(undefined)

  const load = useCallback(async () => {
    const r = await api<{ list: Department[] }>('/api/admin/departments')
    setList(r.list)
  }, [])
  useEffect(() => { load() }, [load])

  const nameOf = (id: string | null) => id ? list.find(d => d.id === id)?.name || id : '无'

  async function remove(d: Department) {
    if (!await dlg.confirm({ title: '删除部门', danger: true, message: `确认删除部门「${d.name}」？`, confirmText: '确认删除' })) return
    try { await del(`/api/admin/departments/${d.id}`); dlg.toast({ message: '已删除', type: 'success' }); load() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div>
      <div className="panel-head">
        <div><h3>部门管理</h3><p className="hint">设置上级部门后，"本部门可见"角色将可看到子部门成员的客户。</p></div>
        <button className="btn btn-primary btn-sm" onClick={() => setModal(null)}>+ 新增部门</button>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>部门名称</th><th>上级部门</th><th>排序</th><th style={{ width: 120 }}>操作</th></tr></thead>
          <tbody>
            {list.length === 0 && <tr><td colSpan={4} className="td-center empty">暂无部门</td></tr>}
            {list.map(d => (
              <tr key={d.id}>
                <td><b>{d.name}</b></td>
                <td>{nameOf(d.parent_id)}</td>
                <td>{d.sort_order}</td>
                <td><div className="row-actions">
                  <button className="link" onClick={() => setModal(d)}>编辑</button>
                  <button className="link link-danger" onClick={() => remove(d)}>删除</button>
                </div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {modal !== undefined && <DeptModal dept={modal} depts={list}
        onClose={() => setModal(undefined)} onSaved={() => { load(); setModal(undefined) }} />}
    </div>
  )
}

function DeptModal({ dept, depts, onClose, onSaved }: {
  dept: Department | null; depts: Department[]
  onClose: () => void; onSaved: () => void
}) {
  const [name, setName] = useState(dept?.name || '')
  const [parent, setParent] = useState(dept?.parent_id || '')
  const [sort, setSort] = useState(dept?.sort_order || 0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!name) { setError('部门名称必填'); return }
    setBusy(true); setError('')
    try {
      const payload = { name, parent_id: parent || null, sort_order: Number(sort) }
      if (dept) await put(`/api/admin/departments/${dept.id}`, payload)
      else await post('/api/admin/departments', payload)
      onSaved()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal" style={{ maxWidth: 440 }}>
        <div className="modal-head"><h3>{dept ? '编辑部门' : '新增部门'}</h3><button className="modal-x" onClick={onClose}>×</button></div>
        <form onSubmit={submit} className="modal-body">
          <label>部门名称 <em>*</em><input value={name} onChange={e => setName(e.target.value)} /></label>
          <label>上级部门<select value={parent} onChange={e => setParent(e.target.value)}>
            <option value="">无（顶级部门）</option>
            {depts.filter(d => d.id !== dept?.id).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select></label>
          <label>排序<input type="number" value={sort} onChange={e => setSort(Number(e.target.value))} /></label>
          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button className="btn btn-primary" disabled={busy}>保存</button>
          </div>
        </form>
      </div>
    </div>
  )
}
