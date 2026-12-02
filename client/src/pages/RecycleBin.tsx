import { useCallback, useEffect, useState } from 'react'
import { api, post, del } from '../api'
import type { Customer, User, Pool } from '../types'
import { useDialog } from '../components/Dialog'

export function RecycleBin({ user, onClose, onDone }: {
  user: User; onClose: () => void; onDone: () => void
}) {
  const dlg = useDialog()
  const canManage = user.is_super || user.permissions.includes('manage' as any)
  const [list, setList] = useState<Customer[]>([])
  const [total, setTotal] = useState(0)
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const pageSize = 20
  const [pools, setPools] = useState<Pool[]>([])
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setBusy(true)
    const q = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
    if (keyword) q.set('keyword', keyword)
    try {
      const [r, pr] = await Promise.all([
        api<{ list: Customer[]; total: number }>(`/api/recycle?${q}`),
        api<{ list: Pool[] }>('/api/pools/mine').catch(() => ({ list: [] })),
      ])
      setList(r.list); setTotal(r.total); setPools(pr.list)
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
    finally { setBusy(false) }
  }, [page, pageSize, keyword])
  useEffect(() => { load() }, [load])

  async function restore(c: Customer) {
    try {
      await post(`/api/recycle/${c.id}/restore`)
      dlg.toast({ message: `已还原「${c.name}」`, type: 'success' })
      load(); onDone()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function purge(c: Customer) {
    if (!await dlg.confirm({ title: '永久删除', danger: true,
      message: `确认永久删除「${c.name}」？\n此操作不可恢复，其跟进记录也会一并删除。`,
      confirmText: '永久删除' })) return
    try {
      await del(`/api/recycle/${c.id}`)
      dlg.toast({ message: '已永久删除', type: 'success' })
      load()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function clearAll() {
    if (!await dlg.confirm({ title: '清空回收站', danger: true,
      message: `确认清空回收站中全部 ${total} 条客户？\n此操作不可恢复。`, confirmText: '全部清空' })) return
    try {
      const r = await del<{ message: string }>('/api/recycle')
      dlg.toast({ message: r.message, type: 'success' })
      setPage(1); load(); onDone()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal" style={{ maxWidth: 900 }}>
        <div className="modal-head">
          <h3>♻ 回收站 <span className="hint" style={{ marginLeft: 8 }}>共 {total} 条已删除客户</span></h3>
          <button className="modal-x" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <div className="toolbar" style={{ padding: '0 0 12px', border: 0 }}>
            <input className="search" placeholder="搜索已删客户姓名/电话…" value={keyword}
              onChange={e => { setKeyword(e.target.value); setPage(1) }} />
            <div className="toolbar-spacer" />
            {canManage && total > 0 && <button className="btn btn-ghost btn-sm" style={{ color: 'var(--danger)' }} onClick={clearAll}>清空回收站</button>}
          </div>
          <p className="hint">删除的客户保留在此，可随时还原；还原后负责人/资源池失效的会自动归位。永久删除不可恢复。</p>
          <div className="table-wrap" style={{ maxHeight: 420 }}>
            <table className="table table-compact">
              <thead><tr><th>客户</th><th>电话</th><th>来源池</th><th>原负责人</th><th>删除时间</th><th style={{ width: 140 }}>操作</th></tr></thead>
              <tbody>
                {busy && <tr><td colSpan={6} className="td-center">加载中…</td></tr>}
                {!busy && list.length === 0 && <tr><td colSpan={6} className="td-center empty">回收站是空的</td></tr>}
                {list.map(c => {
                  const p = pools.find(x => x.id === c.pool_id)
                  return (
                    <tr key={c.id}>
                      <td><b>{c.name}</b>{c.company && <span className="muted"> · {c.company}</span>}</td>
                      <td>{c.phone || '-'}</td>
                      <td>{p ? <span className="pool-mini-tag" style={{ borderColor: p.color }}>{p.name}</span> : '-'}</td>
                      <td>{c.owner_name || <span className="pool-tag">公海</span>}</td>
                      <td className="muted">{c.deleted_at ? new Date(c.deleted_at).toLocaleString('zh-CN') : '-'}</td>
                      <td><div className="row-actions">
                        <button className="link" onClick={() => restore(c)}>还原</button>
                        {canManage && <button className="link link-danger" onClick={() => purge(c)}>永久删除</button>}
                      </div></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="pagination">
            <span>共 {total} 条</span>
            <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button>
            <span>第 {page} / {Math.max(1, Math.ceil(total / pageSize))} 页</span>
            <button className="btn btn-ghost btn-sm" disabled={page * pageSize >= total} onClick={() => setPage(p => p + 1)}>下一页</button>
          </div>
        </div>
      </div>
    </div>
  )
}
