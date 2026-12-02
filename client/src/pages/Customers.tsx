import { useCallback, useEffect, useState } from 'react'
import { api, post, del, download } from '../api'
import type { Customer, CustomField, Stats, User, Pool } from '../types'
import { STATUS_META, type CustomerStatus } from '../types'
import { useDialog } from '../components/Dialog'
import { CustomerForm } from './CustomerForm'
import { FollowUpPanel } from './FollowUpPanel'
import { ImportDialog } from './ImportDialog'
import { RecycleBin } from './RecycleBin'

interface Props { user: User; onStatsChange: () => void }

export function CustomerPage({ user, onStatsChange }: Props) {
  const dlg = useDialog()
  const [list, setList] = useState<Customer[]>([])
  const [total, setTotal] = useState(0)
  const [stats, setStats] = useState<Stats | null>(null)
  const [fields, setFields] = useState<CustomField[]>([])
  const [members, setMembers] = useState<{ id: string; display_name: string; role_name: string | null }[]>([])
  const [keyword, setKeyword] = useState('')
  const [status, setStatus] = useState('')
  const [followed, setFollowed] = useState('')
  const [pool, setPool] = useState('0')
  const [sourcePool, setSourcePool] = useState('')  // 来源池筛选（'' = 全部）
  const [pools, setPools] = useState<Pool[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<Customer | null | undefined>(undefined)
  const [followUp, setFollowUp] = useState<Customer | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [recycleOpen, setRecycleOpen] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<number>>(new Set())

  const can = (a: string) => user.permissions.includes(a as any)

  const load = useCallback(async () => {
    setLoading(true); setError('')
    const q = new URLSearchParams({ page: String(page), page_size: String(pageSize), pool })
    if (keyword) q.set('keyword', keyword)
    if (status) q.set('status', status)
    if (followed) q.set('followed', followed)
    if (sourcePool) q.set('pool_id', sourcePool)
    try {
      const [r, s] = await Promise.all([
        api<{ list: Customer[]; total: number }>(`/api/customers?${q}`),
        api<{ stats: Stats }>('/api/customers/stats/summary'),
      ])
      setList(r.list); setTotal(r.total); setStats(s.stats)
      setSelected(new Set())
    } catch (e: any) { setError(e.message) }
    finally { setLoading(false) }
  }, [page, pageSize, keyword, status, followed, pool, sourcePool])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    api<{ list: Pool[] }>('/api/pools/mine').then(r => setPools(r.list)).catch(() => {})
    api<{ list: CustomField[] }>('/api/admin/fields').then(r => setFields(r.list.filter(f => f.enabled))).catch(() => {})
    if (can('manage')) {
      api<{ list: any[] }>('/api/admin/users').then(r => setMembers(
        r.list.filter(u => u.status === 'active').map(u => ({
          id: u.id, display_name: u.display_name, role_name: u.role_name,
        })))).catch(() => {})
    }
  }, [])

  const refresh = () => { load(); onStatsChange() }

  function reportResult(r: { succeeded: number; failed: { name?: string; reason: string }[] }, action: string) {
    if (r.failed.length === 0) {
      dlg.toast({ message: `${action}成功 ${r.succeeded} 条`, type: 'success' })
    } else {
      dlg.toast({ message: `${action} ${r.succeeded} 条，${r.failed.length} 条失败（${r.failed[0].reason}）`, type: 'error' })
    }
  }

  // ---------- 单条操作 ----------
  async function recycle(c: Customer) {
    if (!await dlg.confirm({
      title: '丢入公海', danger: true,
      message: `确认将「${c.name}」丢入公海？\n丢入后你将无法再查看该客户。`,
      confirmText: '确认丢弃',
    })) return
    try { await post(`/api/customers/${c.id}/recycle`); dlg.toast('已丢入公海'); refresh() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function claim(c: Customer) {
    try { await post(`/api/customers/${c.id}/claim`); dlg.toast({ message: `已认领「${c.name}」`, type: 'success' }); refresh() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function assign(c: Customer) {
    const target = await pickMember(`分配「${c.name}」`)
    if (!target) return
    try { await post(`/api/customers/${c.id}/assign`, { target_id: target }); dlg.toast('分配成功'); refresh() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function remove(c: Customer) {
    if (!await dlg.confirm({
      title: '删除客户', danger: true,
      message: `确认删除客户「${c.name}」？\n此操作不可恢复，跟进记录也会一并删除。`,
      confirmText: '确认删除',
    })) return
    try { await del(`/api/customers/${c.id}`); dlg.toast('已删除'); refresh() }
    catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  function pickMember(message: string): Promise<string | null> {
    return dlg.select({
      title: '选择成员',
      message,
      options: members.map(m => ({ value: m.id, label: m.display_name, hint: m.role_name || '' })),
      confirmText: '确认分配',
    })
  }

  // ---------- 批量操作 ----------
  const selectedIds = Array.from(selected)
  const toggleAll = () => {
    if (selected.size === list.length) setSelected(new Set())
    else setSelected(new Set(list.map(c => c.id)))
  }
  const toggleOne = (id: number) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  async function batchRecycle() {
    if (!selectedIds.length) return
    if (!await dlg.confirm({
      title: '批量丢入公海', danger: true,
      message: `确认将选中的 ${selectedIds.length} 个客户丢入公海？\n无权限操作的客户会自动跳过。`,
      confirmText: '确认丢弃',
    })) return
    try {
      const r = await post<{ succeeded: number; failed: any[] }>('/api/customers/batch-recycle', { ids: selectedIds })
      reportResult(r, '丢弃')
      refresh()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function batchAssign() {
    if (!selectedIds.length) return
    const target = await pickMember(`将选中的 ${selectedIds.length} 个客户分配给：`)
    if (!target) return
    try {
      const r = await post<{ succeeded: number; failed: any[] }>('/api/customers/batch-assign', { ids: selectedIds, target_id: target })
      reportResult(r, '分配')
      refresh()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function batchClaim() {
    if (!selectedIds.length) return
    if (!await dlg.confirm({
      title: '批量认领',
      message: `确认认领选中的 ${selectedIds.length} 个客户？\n已被他人认领的会自动跳过。`,
      confirmText: '确认认领',
    })) return
    try {
      const r = await post<{ succeeded: number; failed: any[] }>('/api/customers/batch-claim', { ids: selectedIds })
      reportResult(r, '认领')
      refresh()
    } catch (e: any) { dlg.toast({ message: e.message, type: 'error' }) }
  }

  async function batchDelete() {
    if (!selectedIds.length) return
    if (!await dlg.confirm({
      title: '批量删除', danger: true,
      message: `确认删除选中的 ${selectedIds.length} 个客户？\n此操作不可恢复。`,
      confirmText: '确认删除',
    })) return
    let okCount = 0, failCount = 0
    for (const id of selectedIds) {
      try { await del(`/api/customers/${id}`); okCount++ } catch { failCount++ }
    }
    dlg.toast({ message: `已删除 ${okCount} 条${failCount ? `，${failCount} 条无权限` : ''}`, type: failCount ? 'error' : 'success' })
    refresh()
  }

  const allSelected = list.length > 0 && selected.size === list.length

  return (
    <div>
      <div className="stat-row">
        <div className="stat-card"><span>客户总数</span><b>{stats?.total ?? '—'}</b></div>
        <div className="stat-card"><span>我的客户</span><b>{stats?.mine ?? '—'}</b></div>
        <div className="stat-card"><span>公海客户</span><b>{stats?.pool ?? '—'}</b></div>
        <div className="stat-card"><span>跟进中</span><b>{stats?.contacted ?? '—'}</b></div>
        <div className="stat-card"><span>已跟进</span><b>{stats?.followed ?? '—'}</b></div>
        <div className="stat-card stat-never"><span>未跟进</span><b>{stats?.never_followed ?? '—'}</b></div>
      </div>

      <div className="panel">
        <div className="pool-tabs">
          <button className={`pool-tab ${sourcePool === '' ? 'active' : ''}`}
            onClick={() => { setSourcePool(''); setPage(1) }}>全部来源池</button>
          {pools.map(p => (
            <button key={p.id} className={`pool-tab ${sourcePool === p.id ? 'active' : ''}`}
              onClick={() => { setSourcePool(p.id); setPage(1) }}>
              <span className="pool-dot" style={{ background: p.color }} />{p.name}
            </button>
          ))}
        </div>
        <div className="toolbar">
          <input className="search" placeholder="搜索姓名/公司/电话/邮箱…" value={keyword}
            onChange={e => { setKeyword(e.target.value); setPage(1) }} />
          <select value={status} onChange={e => { setStatus(e.target.value); setPage(1) }}>
            <option value="">全部状态</option>
            {(Object.keys(STATUS_META) as CustomerStatus[]).map(k =>
              <option key={k} value={k}>{STATUS_META[k].label}</option>)}
          </select>
          <select value={followed} onChange={e => { setFollowed(e.target.value); setPage(1) }}>
            <option value="">全部跟进状态</option>
            <option value="1">已跟进</option>
            <option value="0">未跟进</option>
          </select>
          <select value={pool} onChange={e => { setPool(e.target.value); setPage(1) }}>
            <option value="0">私有客户</option>
            <option value="1">公海客户</option>
          </select>
          <select value={sourcePool} onChange={e => { setSourcePool(e.target.value); setPage(1) }}>
            <option value="">全部来源池</option>
            {pools.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button className="btn btn-ghost" onClick={() => { setKeyword(''); setStatus(''); setFollowed(''); setSourcePool(''); setPage(1) }}>重置</button>
          <div className="toolbar-spacer" />
          {can('export') && <button className="btn btn-ghost" onClick={() => download('/api/customers/export', '客户数据.xlsx')}>导出</button>}
          {can('create') && <button className="btn btn-ghost" onClick={() => setImportOpen(true)}>导入</button>}
          <button className="btn btn-ghost" onClick={() => setRecycleOpen(true)} title="查看已删除客户">♻ 回收站</button>
          {can('create') && <button className="btn btn-primary" onClick={() => setEditing(null)}>+ 新增客户</button>}
        </div>

        {selected.size > 0 && (
          <div className="batch-bar">
            <span>已选 <b>{selected.size}</b> 条</span>
            {pool === '0' && <button className="btn btn-ghost" onClick={batchRecycle}>丢入公海</button>}
            {pool === '1' && <button className="btn btn-primary" onClick={batchClaim}>批量认领</button>}
            {can('manage') && <button className="btn btn-ghost" onClick={batchAssign}>批量分配</button>}
            {can('delete') && <button className="btn btn-ghost" style={{ color: 'var(--danger)' }} onClick={batchDelete}>批量删除</button>}
            <button className="btn btn-ghost" onClick={() => setSelected(new Set())}>取消选择</button>
          </div>
        )}

        {error && <div className="form-error" style={{ margin: '12px 16px' }}>{error}</div>}

        <div className="table-wrap">
          <table className="table">
            <thead><tr>
              <th className="check-col"><input type="checkbox" className="row-check" checked={allSelected} onChange={toggleAll} /></th>
              <th>客户</th><th>来源池</th><th>公司</th><th>电话</th><th>状态</th>
              <th>跟进情况</th><th>负责人</th><th>最后跟进</th><th style={{ width: 200 }}>操作</th>
            </tr></thead>
            <tbody>
              {loading && <tr><td colSpan={10} className="td-center">加载中…</td></tr>}
              {!loading && list.length === 0 && <tr><td colSpan={10} className="td-center empty">暂无客户</td></tr>}
              {list.map(c => (
                <tr key={c.id} className={selected.has(c.id) ? 'row-selected' : ''}>
                  <td className="check-col"><input type="checkbox" className="row-check"
                    checked={selected.has(c.id)} onChange={() => toggleOne(c.id)} /></td>
                  <td><b>{c.name}</b>{c.level && <span className="level-tag">{c.level}级</span>}</td>
                  <td>{(() => { const p = pools.find(x => x.id === c.pool_id); return p
                    ? <span className="pool-mini-tag" style={{ borderColor: p.color }}>{p.name}</span>
                    : <span className="pool-tag">未分组</span> })()}</td>
                  <td>{c.company || '-'}</td>
                  <td>{c.phone || '-'}</td>
                  <td><span className={`status-tag ${STATUS_META[c.status]?.cls || ''}`}>{STATUS_META[c.status]?.label || c.status}</span></td>
                  <td>{(c.follow_count ?? 0) > 0
                    ? <span className="follow-tag followed">已跟进 {c.follow_count} 次</span>
                    : <span className="follow-tag never">未跟进</span>}</td>
                  <td>{c.owner_name ? <span className="owner-tag">{c.owner_name}</span> : <span className="pool-tag">公海</span>}</td>
                  <td>{c.last_follow_at ? new Date(c.last_follow_at).toLocaleDateString('zh-CN') : '-'}</td>
                  <td>
                    <div className="row-actions">
                      {can('view') && <button className="link" onClick={() => setFollowUp(c)}>跟进</button>}
                      {can('edit') && <button className="link" onClick={() => setEditing(c)}>编辑</button>}
                      {c.owner_id && (c.owner_id === user.id || can('manage')) &&
                        <button className="link" onClick={() => recycle(c)}>丢弃</button>}
                      {!c.owner_id && <button className="link link-primary" onClick={() => claim(c)}>认领</button>}
                      {can('manage') && c.owner_id && <button className="link" onClick={() => assign(c)}>分配</button>}
                      {can('delete') && <button className="link link-danger" onClick={() => remove(c)}>删除</button>}
                    </div>
                  </td>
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
      </div>

      {editing !== undefined && <CustomerForm customer={editing} fields={fields}
        onSaved={refresh} onClose={() => setEditing(undefined)} />}
      {followUp && <FollowUpPanel customer={followUp}
        canDelete={(authorId) => authorId === user.id || can('manage')}
        onClose={() => setFollowUp(null)} />}
      {importOpen && <ImportDialog fields={fields} onClose={() => setImportOpen(false)} onDone={refresh} />}
      {recycleOpen && <RecycleBin user={user} onClose={() => setRecycleOpen(false)} onDone={refresh} />}
    </div>
  )
}
