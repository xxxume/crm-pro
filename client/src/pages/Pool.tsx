import { useCallback, useEffect, useState } from 'react'
import { api, post, put, del } from '../api'
import type { Customer, Pool, CustomField } from '../types'
import { STATUS_META } from '../types'
import { useDialog } from '../components/Dialog'
import { ImportDialog } from './ImportDialog'

export function PoolPage({ onStatsChange }: { onStatsChange: () => void }) {
  const dlg = useDialog()
  const [list, setList] = useState<Customer[]>([])
  const [total, setTotal] = useState(0)
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  // 资源池：'__all__' 表示全部可见池
  const [pools, setPools] = useState<Pool[]>([])
  const [activePool, setActivePool] = useState('__all__')
  const [canManage, setCanManage] = useState(false)
  const [poolModal, setPoolModal] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [fields, setFields] = useState<CustomField[]>([])

  const loadPools = useCallback(async () => {
    try {
      const [r, fr, me] = await Promise.all([
        api<{ list: Pool[]; all: boolean }>('/api/pools/mine'),
        api<{ list: CustomField[] }>('/api/admin/fields').catch(() => ({ list: [] })),
        api<{ user: { permissions: string[]; is_super: boolean } }>('/api/auth/me').catch(() => null),
      ])
      setPools(r.list)
      setFields(fr.list)
      setCanManage(!!me?.user?.is_super || (me?.user?.permissions || []).includes('manage'))
    } catch (e: any) { setError(e.message) }
  }, [])

  useEffect(() => { loadPools() }, [loadPools])

  const load = useCallback(async () => {
    setLoading(true)
    const q = new URLSearchParams({ page: String(page), page_size: String(pageSize), pool: '1' })
    if (keyword) q.set('keyword', keyword)
    if (activePool !== '__all__') q.set('pool_id', activePool)
    try {
      const r = await api<{ list: Customer[]; total: number }>(`/api/customers?${q}`)
      setList(r.list); setTotal(r.total)
      setSelected(new Set())
    } catch (e: any) { setError(e.message) }
    finally { setLoading(false) }
  }, [page, pageSize, keyword, activePool])

  useEffect(() => { load() }, [load])

  async function claim(c: Customer) {
    try {
      await post(`/api/customers/${c.id}/claim`)
      load(); onStatsChange()
      dlg.toast({ message: `已成功认领「${c.name}」`, type: 'success' })
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  const selectedIds = Array.from(selected)
  const toggleAll = () => setSelected(selected.size === list.length ? new Set() : new Set(list.map(c => c.id)))
  const toggleOne = (id: number) => setSelected(prev => {
    const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next
  })

  async function batchClaim() {
    if (!selectedIds.length) return
    if (!await dlg.confirm({
      title: '批量认领', message: `确认认领选中的 ${selectedIds.length} 个客户？\n已被他人认领的会自动跳过。`,
      confirmText: '确认认领',
    })) return
    try {
      const r = await post<{ succeeded: number; failed: any[] }>('/api/customers/batch-claim', { ids: selectedIds })
      dlg.toast({
        message: r.failed.length ? `认领 ${r.succeeded} 条，${r.failed.length} 条失败` : `成功认领 ${r.succeeded} 条`,
        type: r.failed.length ? 'error' : 'success',
      })
      load(); onStatsChange()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div className="panel">
      <div className="pool-tabs">
        <button className={`pool-tab ${activePool === '__all__' ? 'active' : ''}`}
          onClick={() => { setActivePool('__all__'); setPage(1) }}>
          全部公海 <span className="pool-tab-count">{pools.reduce((s, p) => s + p.customer_count, 0)}</span>
        </button>
        {pools.map(p => (
          <button key={p.id} className={`pool-tab ${activePool === p.id ? 'active' : ''}`}
            onClick={() => { setActivePool(p.id); setPage(1) }}>
            <span className="pool-dot" style={{ background: p.color }} />{p.name}
            <span className="pool-tab-count">{p.customer_count}</span>
          </button>
        ))}
        {canManage && <button className="pool-tab pool-manage" onClick={() => setPoolModal(true)}>⚙ 管理资源池</button>}
      </div>
      <div className="toolbar">
        <input className="search" placeholder="在当前公海池中搜索…" value={keyword}
          onChange={e => { setKeyword(e.target.value); setPage(1) }} />
        <div className="toolbar-spacer" />
        <button className="btn btn-ghost" onClick={() => setImportOpen(true)}>导入到公海</button>
        <span className="hint">不同资源池按成员权限隔离，认领后归你私有</span>
      </div>

      {selected.size > 0 && (
        <div className="batch-bar">
          <span>已选 <b>{selected.size}</b> 条</span>
          <button className="btn btn-primary" onClick={batchClaim}>批量认领</button>
          <button className="btn btn-ghost" onClick={() => setSelected(new Set())}>取消选择</button>
        </div>
      )}

      {error && <div className="form-error" style={{ margin: '12px 16px' }}>{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead><tr>
            <th className="check-col"><input type="checkbox" className="row-check"
              checked={list.length > 0 && selected.size === list.length} onChange={toggleAll} /></th>
            <th>客户</th><th>公司</th><th>电话</th><th>状态</th>
            <th>跟进情况</th><th>来源</th><th>进入公海/创建</th><th style={{ width: 120 }}>操作</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={9} className="td-center">加载中…</td></tr>}
            {!loading && list.length === 0 && <tr><td colSpan={9} className="td-center empty">公海暂无客户</td></tr>}
            {list.map(c => (
              <tr key={c.id} className={selected.has(c.id) ? 'row-selected' : ''}>
                <td className="check-col"><input type="checkbox" className="row-check"
                  checked={selected.has(c.id)} onChange={() => toggleOne(c.id)} /></td>
                <td><b>{c.name}</b></td>
                <td>{c.company || '-'}</td>
                <td>{c.phone || '-'}</td>
                <td><span className={`status-tag ${STATUS_META[c.status]?.cls || ''}`}>{STATUS_META[c.status]?.label || c.status}</span></td>
                <td>{(c.follow_count ?? 0) > 0
                  ? <span className="follow-tag followed">已跟进 {c.follow_count} 次</span>
                  : <span className="follow-tag never">未跟进</span>}</td>
                <td>{c.source || '-'}</td>
                <td>{new Date(c.created_at).toLocaleDateString('zh-CN')}</td>
                <td><button className="btn btn-primary btn-sm" onClick={() => claim(c)}>认领</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pagination">
        <span>共 {total} 条</span>
        <label className="page-size">每页
          <select value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1) }}>
            {[10, 20, 50, 100, 200].map(n => <option key={n} value={n}>{n} 条</option>)}
          </select>
        </label>
        <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button>
        <span>第 {page} / {Math.max(1, Math.ceil(total / pageSize))} 页</span>
        <button className="btn btn-ghost btn-sm" disabled={page * pageSize >= total} onClick={() => setPage(p => p + 1)}>下一页</button>
      </div>
      {poolModal && <PoolManager onClose={() => { setPoolModal(false); loadPools(); load() }} />}
      {importOpen && <ImportDialog fields={fields} onClose={() => setImportOpen(false)}
        onDone={() => { loadPools(); load(); onStatsChange() }} />}
    </div>
  )
}

/** 资源池管理弹窗（管理权限） */
function PoolManager({ onClose }: { onClose: () => void }) {
  const dlg = useDialog()
  const [list, setList] = useState<Pool[]>([])
  const [form, setForm] = useState({ name: '', description: '', color: '#3b82f6' })
  const [editing, setEditing] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try { const r = await api<{ list: Pool[] }>('/api/pools'); setList(r.list) }
    catch (e: any) { setError(e.message) }
  }, [])
  useEffect(() => { load() }, [load])

  async function save() {
    if (!form.name.trim()) { setError('池名称必填'); return }
    try {
      if (editing) await put(`/api/pools/${editing}`, form)
      else await post('/api/pools', form)
      setForm({ name: '', description: '', color: '#3b82f6' }); setEditing(null); setError('')
      load()
    } catch (e: any) { setError(e.message) }
  }

  async function remove(p: Pool) {
    if (!await dlg.confirm({ title: '删除资源池', danger: true,
      message: `确认删除「${p.name}」？其中客户将迁回默认公海池。` })) return
    try { await del(`/api/pools/${p.id}`); load() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal" style={{ maxWidth: 560 }}>
        <div className="modal-head"><h3>管理公海资源池</h3><button className="modal-x" onClick={onClose}>×</button></div>
        <div className="modal-body">
          <div className="form-grid pool-form">
            <label>池名称<input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="如：华东区公海" /></label>
            <label>颜色<input type="color" value={form.color} onChange={e => setForm({ ...form, color: e.target.value })} /></label>
            <label style={{ gridColumn: '1 / -1' }}>说明<input value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} placeholder="可选" /></label>
          </div>
          <div className="modal-actions" style={{ justifyContent: 'flex-start' }}>
            {editing && <button className="btn btn-ghost" onClick={() => { setEditing(null); setForm({ name: '', description: '', color: '#3b82f6' }) }}>取消编辑</button>}
            <button className="btn btn-primary" onClick={save}>{editing ? '保存修改' : '+ 新建资源池'}</button>
          </div>
          {error && <div className="form-error">{error}</div>}
          <table className="table table-compact" style={{ marginTop: 12 }}>
            <thead><tr><th>池</th><th>客户数</th><th>状态</th><th style={{ width: 120 }}>操作</th></tr></thead>
            <tbody>{list.map(p => (
              <tr key={p.id}>
                <td><span className="pool-dot" style={{ background: p.color }} />{p.name}</td>
                <td>{p.customer_count}</td>
                <td>{p.enabled ? <span className="ok-tag">启用</span> : <span className="dup-tag">停用</span>}</td>
                <td><div className="row-actions">
                  <button className="link" onClick={() => { setEditing(p.id); setForm({ name: p.name, description: p.description || '', color: p.color }) }}>编辑</button>
                  {p.id !== 'pool_default' && <button className="link link-danger" onClick={() => remove(p)}>删除</button>}
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
