import { useState } from 'react'
import type { User } from '../types'
import { UsersTab } from './admin/UsersTab'
import { RolesTab } from './admin/RolesTab'
import { DepartmentsTab } from './admin/DepartmentsTab'
import { FieldsTab } from './admin/FieldsTab'
import { SettingsTab } from './admin/SettingsTab'
import { LogsTab } from './admin/LogsTab'
import { BackupTab } from './admin/BackupTab'

type Tab = 'users' | 'roles' | 'departments' | 'fields' | 'settings' | 'logs' | 'backup'

export function AdminPage({ user }: { user: User }) {
  const [tab, setTab] = useState<Tab>('users')
  const canManage = user.permissions.includes('manage')
  const isSuper = user.is_super

  const allTabs = [
    { key: 'users', label: '成员管理', superOnly: false },
    { key: 'roles', label: '角色权限', superOnly: false },
    { key: 'departments', label: '部门管理', superOnly: false },
    { key: 'fields', label: '自定义字段', superOnly: false },
    { key: 'settings', label: '公海规则', superOnly: false },
    { key: 'logs', label: '操作日志', superOnly: false },
    { key: 'backup', label: '云端备份', superOnly: true },
  ]
  const tabs = allTabs.filter(t => !t.superOnly || isSuper) as { key: Tab; label: string }[]

  if (!canManage) {
    return <div className="panel"><div className="empty" style={{ padding: 60 }}>你没有后台管理权限</div></div>
  }

  return (
    <div>
      <div className="tabs">
        {tabs.map(t => (
          <button key={t.key} className={`tab ${tab === t.key ? 'active' : ''}`}
            onClick={() => setTab(t.key)}>{t.label}</button>
        ))}
      </div>
      <div className="panel">
        {tab === 'users' && <UsersTab isSuper={isSuper} />}
        {tab === 'roles' && <RolesTab />}
        {tab === 'departments' && <DepartmentsTab />}
        {tab === 'fields' && <FieldsTab />}
        {tab === 'settings' && <SettingsTab />}
        {tab === 'logs' && <LogsTab />}
        {tab === 'backup' && isSuper && <BackupTab />}
      </div>
    </div>
  )
}
