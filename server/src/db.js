import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCHEMA_PATH = path.resolve(__dirname, '../db/schema.sql')

let adapter

async function createPgAdapter() {
  const { Pool } = await import('pg')
  const pool = new Pool({
    host: process.env.PG_HOST || '127.0.0.1',
    port: Number(process.env.PG_PORT || 5432),
    user: process.env.PG_USER || 'postgres',
    password: process.env.PG_PASSWORD || '',
    database: process.env.PG_DATABASE || 'crm',
    max: 10,
  })
  await pool.query('SELECT 1')
  return {
    name: 'postgresql',
    async query(sql, params = []) {
      const res = await pool.query(sql, params)
      return { rows: res.rows, rowCount: res.rowCount }
    },
    async close() { await pool.end() },
  }
}

async function createPGliteAdapter() {
  const { PGlite } = await import('@electric-sql/pglite')
  const dataDir = process.env.PGLITE_DATA_DIR || './.data'
  fs.mkdirSync(path.resolve(dataDir), { recursive: true })
  const db = new PGlite(dataDir)
  await db.waitReady
  return {
    name: 'pglite',
    async query(sql, params = []) {
      const res = await db.query(sql, params)
      return { rows: res.rows ?? [], rowCount: res.affectedRows ?? res.rows?.length ?? 0 }
    },
    async close() { await db.close() },
  }
}

export async function initDb() {
  const driver = (process.env.DB_DRIVER || 'postgres').toLowerCase()
  adapter = driver === 'pglite' ? await createPGliteAdapter() : await createPgAdapter()

  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8')
  if (adapter.name === 'pglite') {
    // pglite 需逐条执行（用分号粗切，schema 中无含分号的字符串字面量）
    for (const stmt of schema.split(';').map(s => s.trim()).filter(Boolean)) {
      await adapter.query(stmt)
    }
  } else {
    await adapter.query(schema)
  }
  // 自愈：修正因备份恢复/历史数据导致的主键序列落后问题
  await syncSequences()
  console.log(`[db] 已连接 ${adapter.name}，数据库结构就绪（自增序列已同步）`)
  return adapter
}

export function getDb() {
  if (!adapter) throw new Error('数据库尚未初始化')
  return adapter
}

/**
 * 同步所有 IDENTITY 自增序列到表内当前最大值。
 * 场景：备份恢复时用 OVERRIDING SYSTEM VALUE 显式写入了历史 id，
 * 但序列未随之推进，导致之后插入新行时主键冲突（customers_pkey 等）。
 * 幂等，可重复调用；pg 与 pglite 均支持。
 */
export async function syncSequences() {
  const db = getDb()
  const tables = ['customers', 'follow_ups', 'operation_logs']
  for (const table of tables) {
    try {
      await db.query(
        `SELECT setval(
           pg_get_serial_sequence('${table}', 'id'),
           GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${table}), 1),
           (SELECT COUNT(*) > 0 FROM ${table})
         )`)
    } catch (err) {
      // 表不存在或序列异常时不阻断主流程，仅告警
      console.warn(`[db] 同步序列 ${table} 失败:`, err.message)
    }
  }
}

export async function closeDb() {
  if (adapter?.close) await adapter.close()
}
