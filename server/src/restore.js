import { getDb, syncSequences } from './db.js'
import { writeLog } from './auth.js'
import { parseJson, now } from './utils.js'

/**
 * 从快照恢复数据。
 * scope:
 *   - full      全量恢复（成员/角色/部门/字段/客户/跟进/日志/设置）
 *   - pool      只恢复公海客户（及基础数据）
 *   - owner     只恢复指定负责人的客户（需 owner_ids）
 * mode:
 *   - merge     合并（默认，按 id 冲突时更新）
 *   - overwrite 覆盖（先清空对应数据再导入）
 */
export async function restoreSnapshot(snapshot, { scope = 'full', owner_ids = [], mode = 'merge' }, user) {
  const db = getDb()
  const data = snapshot?.data
  if (!data || !Array.isArray(data.customers)) throw new Error('备份文件不含客户数据')

  let customersRestored = 0
  let followUpsRestored = 0

  if (mode === 'overwrite') {
    if (scope === 'full') {
      // 全量覆盖：清空全部业务数据（保留 users 表结构）
      await db.query('DELETE FROM follow_ups')
      await db.query('DELETE FROM customers')
      await db.query('DELETE FROM operation_logs')
      await db.query('DELETE FROM custom_fields')
      await db.query('DELETE FROM departments')
      await db.query('DELETE FROM user_pools')
      await db.query('DELETE FROM roles')
      await db.query('DELETE FROM users')
      // 池单独处理：恢复快照中的池；若快照无池数据则重建默认两池
      await db.query('DELETE FROM pools')
    } else {
      // 范围覆盖：只清对应客户及其跟进
      if (scope === 'pool') {
        const ids = data.customers.filter(c => c.owner_id == null).map(c => c.id)
        if (ids.length) {
          await db.query(`DELETE FROM follow_ups WHERE customer_id = ANY($1::bigint[])`, [ids])
          await db.query(`DELETE FROM customers WHERE id = ANY($1::bigint[])`, [ids])
        }
      } else if (scope === 'owner') {
        const ids = data.customers.filter(c => owner_ids.includes(c.owner_id)).map(c => c.id)
        if (ids.length) {
          await db.query(`DELETE FROM follow_ups WHERE customer_id = ANY($1::bigint[])`, [ids])
          await db.query(`DELETE FROM customers WHERE id = ANY($1::bigint[])`, [ids])
        }
      }
    }
  }

  // 0) 资源池：兼容老快照（无 pools 字段）用默认两池兜底
  const pools = Array.isArray(data.pools) && data.pools.length ? data.pools : [
    { id: 'pool_default', name: '默认公海池', description: '系统默认资源池', color: '#3b82f6', sort_order: 0, enabled: true, created_at: now() },
    { id: 'pool_second', name: '第二公海池', description: '第二批客户资源池', color: '#8b5cf6', sort_order: 1, enabled: true, created_at: now() },
  ]
  for (const p of pools) {
    await upsertRow('pools', p, ['id', 'name', 'description', 'color', 'sort_order', 'enabled', 'created_at'])
  }
  // 用户可见池：快照中有该字段才先清后插；老快照无该字段则保留现状
  if (Array.isArray(data.user_pools)) {
    await db.query('DELETE FROM user_pools')
    for (const up of data.user_pools) {
      if (!up.user_id || !up.pool_id) continue
      await db.query(`INSERT INTO user_pools (user_id,pool_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [up.user_id, up.pool_id])
    }
  }

  // 1) 基础数据（全量/范围恢复都需要，否则负责人和字段对不上）
  await upsertRows('roles', data.roles, ['id', 'name', 'code', 'data_scope', 'permissions', 'is_system', 'description', 'created_at'])
  await upsertRows('departments', data.departments, ['id', 'name', 'parent_id', 'sort_order', 'created_at'])
  await upsertRows('users', data.users, [
    'id', 'username', 'password_hash', 'display_name', 'email', 'phone',
    'department_id', 'role_id', 'status', 'must_change_pwd', 'is_super',
    'permissions_override', 'data_scope_override',
    'last_login_at', 'created_at', 'updated_at',
  ])
  await upsertRows('custom_fields', data.custom_fields, [
    'id', 'field_key', 'label', 'field_type', 'required', 'enabled', 'sort_order', 'created_at',
  ], row => ({ ...row, options: JSON.stringify(row.options || []) }))

  // 2) 客户（按范围筛选）
  let targets = data.customers
  if (scope === 'pool') targets = targets.filter(c => c.owner_id == null)
  else if (scope === 'owner') targets = targets.filter(c => owner_ids.includes(c.owner_id))

  for (const c of targets) {
    const row = {
      ...c,
      pool_id: c.pool_id || 'pool_default', // 老快照无 pool_id 时归入默认池
      custom_data: JSON.stringify(parseJson(c.custom_data, {})),
    }
    await upsertRow('customers', row, [
      'id', 'name', 'company', 'phone', 'email', 'status', 'source', 'industry', 'level', 'region',
      'notes', 'custom_data', 'owner_id', 'owner_name', 'pool_id', 'department_id', 'last_follow_at',
      'created_by', 'created_by_name', 'created_at', 'updated_at', 'deleted_at',
    ])
    customersRestored++
  }

  // 3) 跟进记录（只恢复属于已恢复客户的）
  const targetIds = new Set(targets.map(c => c.id))
  for (const f of (data.follow_ups || [])) {
    if (!targetIds.has(f.customer_id)) continue
    await upsertRow('follow_ups', f, [
      'id', 'customer_id', 'author_id', 'author_name', 'method', 'content', 'follow_at', 'created_at',
    ])
    followUpsRestored++
  }

  // 4) 全量时恢复操作日志与系统设置
  if (scope === 'full') {
    for (const l of (data.operation_logs || [])) {
      await upsertRow('operation_logs', {
        ...l, detail: l.detail == null ? null : JSON.stringify(l.detail),
      }, ['id', 'operator_id', 'operator_name', 'action', 'target_type', 'target_id', 'target_name', 'detail', 'ip', 'created_at'])
    }
    if (Array.isArray(data.settings)) {
      for (const s of data.settings) {
        await db.query(
          `INSERT INTO settings (key,value,description,updated_at) VALUES ($1,$2,$3,$4)
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, description=EXCLUDED.description`,
          [s.key, s.value, s.description || null, now()])
      }
    }
  }

  // 恢复时显式写入了历史 id（OVERRIDING SYSTEM VALUE），必须同步自增序列，
  // 否则恢复后新增/导入客户会因主键冲突失败。
  await syncSequences()

  await writeLog({
    user, action: 'restore', targetType: 'backup',
    detail: { scope, mode, owner_ids, customersRestored, followUpsRestored, source: snapshot.exported_at },
    ip: null,
  })

  return { customersRestored, followUpsRestored, scope, mode }
}

/** 具有 GENERATED ALWAYS AS IDENTITY 主键的表（恢复时需保留原 ID） */
const IDENTITY_TABLES = new Set(['customers', 'follow_ups', 'operation_logs'])

/** 插入或按主键更新一行 */
async function upsertRow(table, row, columns) {
  const db = getDb()
  const cols = columns.filter(c => row[c] !== undefined)
  const vals = cols.map(c => row[c] ?? null)
  const ph = cols.map((_, i) => `$${i + 1}`).join(',')
  const updates = cols.filter(c => c !== 'id').map(c => `${c}=EXCLUDED.${c}`).join(',')
  // GENERATED ALWAYS 列必须显式声明 OVERRIDING SYSTEM VALUE 才能插入指定的 id，
  // 这样跟进记录的 customer_id 关联才不会错位。
  const override = IDENTITY_TABLES.has(table) ? 'OVERRIDING SYSTEM VALUE' : ''
  await db.query(
    `INSERT INTO ${table} (${cols.join(',')}) ${override} VALUES (${ph})
     ON CONFLICT (id) DO UPDATE SET ${updates}`,
    vals)
}

/** 批量 upsert */
async function upsertRows(table, rows = [], columns, transform = x => x) {
  for (const row of rows) await upsertRow(table, transform(row), columns)
}
