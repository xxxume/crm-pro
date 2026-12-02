import { useEffect, useState, type FormEvent } from 'react'
import { api, post, del } from '../api'
import type { Customer, FollowUp } from '../types'
import { METHOD_LABELS } from '../types'
import { useDialog } from '../components/Dialog'

interface Props {
  customer: Customer
  canDelete: (authorId: string) => boolean
  onClose: () => void
}

export function FollowUpPanel({ customer, canDelete, onClose }: Props) {
  const dlg = useDialog()
  const [list, setList] = useState<FollowUp[]>([])
  const [content, setContent] = useState('')
  const [method, setMethod] = useState('phone')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      const r = await api<{ list: FollowUp[] }>(`/api/customers/${customer.id}/followups`)
      setList(r.list)
    } catch (e: any) { setError(e.message) }
  }
  useEffect(() => { load() }, [customer.id])

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!content.trim()) { setError('请输入跟进内容'); return }
    setError(''); setBusy(true)
    try {
      await post(`/api/customers/${customer.id}/followups`, { method, content: content.trim() })
      setContent('')
      await load()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  async function remove(id: number) {
    if (!await dlg.confirm({ title: '删除跟进', danger: true, message: '确认删除这条跟进记录？', confirmText: '确认删除' })) return
    try { await del(`/api/followups/${id}`); dlg.toast({ message: '已删除', type: 'success' }); await load() }
    catch (err: any) { setError(err.message) }
  }

  return (
    <div className="drawer-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="drawer">
        <div className="drawer-head">
          <div>
            <h3>跟进记录</h3>
            <p className="drawer-sub">{customer.name} · {customer.company || '无公司'}</p>
          </div>
          <button className="modal-x" onClick={onClose}>×</button>
        </div>
        <form onSubmit={submit} className="drawer-form">
          <div className="method-row">
            {Object.entries(METHOD_LABELS).map(([k, label]) => (
              <button type="button" key={k}
                className={`method-chip ${method === k ? 'active' : ''}`}
                onClick={() => setMethod(k)}>{label}</button>
            ))}
          </div>
          <textarea value={content} onChange={e => setContent(e.target.value)}
            placeholder="记录本次跟进的内容…" rows={3} />
          {error && <div className="form-error">{error}</div>}
          <button className="btn btn-primary btn-block" disabled={busy}>{busy ? '提交中…' : '添加跟进'}</button>
        </form>
        <div className="drawer-list">
          <div className="drawer-list-title">历史跟进（{list.length}）</div>
          {list.length === 0 && <div className="empty-mini">暂无跟进记录</div>}
          {list.map(f => (
            <div className="followup-item" key={f.id}>
              <div className="followup-meta">
                <span className={`followup-method method-${f.method}`}>{METHOD_LABELS[f.method] || f.method}</span>
                <span className="followup-author">{f.author_name}</span>
                <span className="followup-time">{new Date(f.follow_at).toLocaleString('zh-CN')}</span>
                {canDelete(f.author_id) && (
                  <button className="link-danger" onClick={() => remove(f.id)}>删除</button>
                )}
              </div>
              <div className="followup-content">{f.content}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
