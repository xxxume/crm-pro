import { useState, type FormEvent } from 'react'
import type { Customer, CustomField } from '../types'
import { api } from '../api'

interface Props {
  customer: Customer | null
  fields: CustomField[]
  onSaved: () => void
  onClose: () => void
}

const empty = {
  name: '', company: '', phone: '', email: '', status: 'lead',
  source: '', industry: '', level: '', region: '', notes: '',
}

export function CustomerForm({ customer, fields, onSaved, onClose }: Props) {
  const [form, setForm] = useState<Record<string, any>>(() => ({
    ...empty,
    ...(customer || {}),
    custom_data: customer?.custom_data || {},
  }))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const set = (k: string, v: any) => setForm(f => ({ ...f, [k]: v }))
  const setCustom = (k: string, v: any) =>
    setForm(f => ({ ...f, custom_data: { ...f.custom_data, [k]: v } }))

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!form.name?.trim()) { setError('客户姓名必填'); return }
    setError(''); setBusy(true)
    try {
      if (customer) {
        await api(`/api/customers/${customer.id}`, { method: 'PUT', body: form })
      } else {
        await api('/api/customers', { method: 'POST', body: form })
      }
      onSaved()
      onClose()
    } catch (err: any) {
      setError(err.message || '保存失败')
    } finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal">
        <div className="modal-head">
          <h3>{customer ? '编辑客户' : '新增客户'}</h3>
          <button className="modal-x" onClick={onClose}>×</button>
        </div>
        <form onSubmit={submit} className="modal-body">
          <div className="form-grid">
            <label>客户姓名 <em>*</em><input value={form.name || ''} onChange={e => set('name', e.target.value)} /></label>
            <label>公司<input value={form.company || ''} onChange={e => set('company', e.target.value)} /></label>
            <label>电话<input value={form.phone || ''} onChange={e => set('phone', e.target.value)} /></label>
            <label>邮箱<input value={form.email || ''} onChange={e => set('email', e.target.value)} /></label>
            <label>状态
              <select value={form.status || 'lead'} onChange={e => set('status', e.target.value)}>
                <option value="lead">潜在客户</option>
                <option value="contacted">跟进中</option>
                <option value="won">已成交</option>
                <option value="lost">已流失</option>
              </select>
            </label>
            <label>来源<input value={form.source || ''} onChange={e => set('source', e.target.value)} /></label>
            <label>行业<input value={form.industry || ''} onChange={e => set('industry', e.target.value)} /></label>
            <label>级别
              <select value={form.level || ''} onChange={e => set('level', e.target.value)}>
                <option value="">未设置</option>
                <option value="A">A 级</option><option value="B">B 级</option><option value="C">C 级</option>
              </select>
            </label>
            <label>地区<input value={form.region || ''} onChange={e => set('region', e.target.value)} /></label>
          </div>

          {fields.length > 0 && (
            <div className="custom-fields">
              <div className="section-subtitle">自定义字段</div>
              <div className="form-grid">
                {fields.map(f => (
                  <label key={f.id}>{f.label}{f.required && <em> *</em>}
                    {f.field_type === 'select' ? (
                      <select value={form.custom_data?.[f.field_key] || ''}
                        onChange={e => setCustom(f.field_key, e.target.value)}>
                        <option value="">请选择</option>
                        {f.options.map(o => <option key={o} value={o}>{o}</option>)}
                      </select>
                    ) : f.field_type === 'textarea' ? (
                      <textarea value={form.custom_data?.[f.field_key] || ''}
                        onChange={e => setCustom(f.field_key, e.target.value)} rows={2} />
                    ) : (
                      <input type={f.field_type === 'number' ? 'number' : f.field_type === 'date' ? 'date' : 'text'}
                        value={form.custom_data?.[f.field_key] || ''}
                        onChange={e => setCustom(f.field_key, e.target.value)} />
                    )}
                  </label>
                ))}
              </div>
            </div>
          )}

          <label>备注<textarea value={form.notes || ''} onChange={e => set('notes', e.target.value)} rows={3} /></label>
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
