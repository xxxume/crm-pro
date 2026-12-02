import { getDb } from './db.js'
import { now } from './utils.js'
import { runBackup } from './backup.js'

/** 执行一次公海自动回收：超过 N 天未跟进的私有客户回收进公海 */
export async function runRecycleOnce() {
  const db = getDb()
  const settingR = await db.query('SELECT value FROM settings WHERE key=$1', ['pool_auto_recycle_days'])
  const enabledR = await db.query('SELECT value FROM settings WHERE key=$1', ['pool_recycle_enabled'])
  const enabled = String(enabledR.rows[0]?.value || 'false').toLowerCase() === 'true'
  const days = Number(settingR.rows[0]?.value || 0)
  if (!enabled || !days || days <= 0) return { ran: false }

  const cutoff = new Date(Date.now() - days * 86400000).toISOString()
  const r = await db.query(
    `UPDATE customers
     SET owner_id=NULL, owner_name=NULL, department_id=NULL,
         pool_id=COALESCE(pool_id,'pool_default'), updated_at=$1
     WHERE owner_id IS NOT NULL AND COALESCE(last_follow_at, created_at) < $2
     RETURNING id, name, owner_name`,
    [now(), cutoff])
  const recycled = r.rows.length
  if (recycled > 0) {
    await db.query(
      `INSERT INTO operation_logs (operator_name, action, target_type, detail, created_at)
       VALUES ($1,$2,$3,$4,$5)`,
      ['系统定时任务', 'recycle', 'customer',
       JSON.stringify({ reason: `超过 ${days} 天未跟进`, count: recycled, ids: r.rows.map(x => x.id) }), now()])
    console.log(`[scheduler] 自动回收 ${recycled} 个客户进公海（${days} 天未跟进）`)
  }
  return { ran: true, recycled }
}

/** 按配置的频率判断是否该自动备份 */
function shouldAutoBackup(frequency, lastAt) {
  if (!frequency || frequency === 'off') return false
  if (!lastAt) return true
  const elapsed = Date.now() - new Date(lastAt).getTime()
  const intervals = {
    hourly: 1 * 3600 * 1000,
    '6hours': 6 * 3600 * 1000,
    daily: 24 * 3600 * 1000,
    weekly: 7 * 24 * 3600 * 1000,
  }
  return elapsed >= (intervals[frequency] || Infinity)
}

/** 检查并执行自动备份 */
export async function runAutoBackupIfDue() {
  try {
    const cfgR = await getDb().query('SELECT * FROM backup_config WHERE id=$1', ['default'])
    const cfg = cfgR.rows[0]
    if (!cfg?.enabled || !cfg.url) return
    if (!shouldAutoBackup(cfg.frequency, cfg.last_backup_at)) return
    const result = await runBackup('auto')
    console.log(`[scheduler] 自动备份成功：${result.filename}`)
  } catch (err) {
    console.error('[scheduler] 自动备份失败:', err.message)
  }
}

/** 启动定时任务 */
export function startScheduler() {
  // 启动时各检查一次
  runRecycleOnce().catch(e => console.error('[scheduler] 回收首检失败:', e.message))
  setTimeout(() => runAutoBackupIfDue().catch(() => {}), 8000)

  // 每 5 分钟检查一次自动备份（频率判断在内部按配置精确控制）
  setInterval(() => {
    runRecycleOnce().catch(e => console.error('[scheduler] 回收失败:', e.message))
    runAutoBackupIfDue().catch(e => console.error('[scheduler] 备份检查失败:', e.message))
  }, 5 * 60 * 1000).unref?.()

  console.log('[scheduler] 定时任务已启动（公海回收 + 云端备份）')
}
