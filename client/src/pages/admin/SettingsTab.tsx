import { useEffect, useState, type FormEvent } from 'react'
import { api, put } from '../../api'

export function SettingsTab() {
  const [form, setForm] = useState({
    pool_recycle_enabled: 'false',
    pool_auto_recycle_days: '30',
    import_duplicate_strategy: 'skip',
  })
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api<{ settings: Record<string, string> }>('/api/admin/settings').then(r => {
      setForm(f => ({
        ...f,
        pool_recycle_enabled: r.settings.pool_recycle_enabled || 'false',
        pool_auto_recycle_days: r.settings.pool_auto_recycle_days || '30',
        import_duplicate_strategy: r.settings.import_duplicate_strategy || 'skip',
      }))
    }).catch(() => {})
  }, [])

  async function submit(e: FormEvent) {
    e.preventDefault()
    const days = Number(form.pool_auto_recycle_days)
    if (form.pool_recycle_enabled === 'true' && (!Number.isInteger(days) || days < 1)) {
      setError('回收天数必须是不小于 1 的整数'); return
    }
    setBusy(true); setError(''); setSaved(false)
    try {
      await put('/api/admin/settings', { settings: form })
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <form onSubmit={submit} style={{ maxWidth: 640 }}>
      <div className="panel-head"><h3>公海规则设置</h3></div>
      <div className="settings-body">
        <div className="setting-item">
          <div>
            <b>启用自动回收</b>
            <p>开启后，超过设定天数未跟进的私有客户将自动回到公海</p>
          </div>
          <label className="toggle-switch">
            <input type="checkbox" checked={form.pool_recycle_enabled === 'true'}
              onChange={e => setForm({ ...form, pool_recycle_enabled: e.target.checked ? 'true' : 'false' })} />
            <span />
          </label>
        </div>
        <div className="setting-item">
          <div>
            <b>未跟进回收天数</b>
            <p>客户最后跟进时间超过此天数即被回收。首次建客户未跟进时以创建时间计算。</p>
          </div>
          <input type="number" min="1" value={form.pool_auto_recycle_days}
            onChange={e => setForm({ ...form, pool_auto_recycle_days: e.target.value })}
            style={{ width: 90 }} />
        </div>
        <div className="setting-item">
          <div>
            <b>导入查重默认策略</b>
            <p>批量导入遇到重复客户时的默认处理方式</p>
          </div>
          <select value={form.import_duplicate_strategy}
            onChange={e => setForm({ ...form, import_duplicate_strategy: e.target.value })}>
            <option value="skip">跳过重复</option>
            <option value="update">更新已有客户</option>
          </select>
        </div>
        <p className="hint">自动回收任务在服务端每小时执行一次。回收动作会记入操作日志。</p>
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions" style={{ justifyContent: 'flex-start' }}>
          <button className="btn btn-primary" disabled={busy}>{busy ? '保存中…' : '保存设置'}</button>
          {saved && <span className="saved-tip">✓ 已保存</span>}
        </div>
      </div>
    </form>
  )
}
