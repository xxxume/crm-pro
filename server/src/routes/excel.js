import { Router } from 'express'
import ExcelJS from 'exceljs'
import { getDb, syncSequences } from '../db.js'
import { requireAuth, requirePerm, dataScopeClause, canAccessPool, writeLog } from '../auth.js'
import { now, clientIp, parseJson } from '../utils.js'

const router = Router()
router.use(requireAuth)

const COLUMN_MAP = {
  '姓名': 'name', '客户姓名': 'name', 'name': 'name',
  '公司': 'company', '公司名称': 'company', 'company': 'company',
  '电话': 'phone', '手机号': 'phone', '联系电话': 'phone', 'phone': 'phone',
  '邮箱': 'email', '邮箱地址': 'email', 'email': 'email',
  '状态': 'status', 'status': 'status',
  '来源': 'source', 'source': 'source',
  '行业': 'industry', 'industry': 'industry',
  '级别': 'level', '客户级别': 'level', 'level': 'level',
  '地区': 'region', 'region': 'region',
  '备注': 'notes', 'notes': 'notes',
}
const STATUS_MAP = { '潜在客户': 'lead', '跟进中': 'contacted', '已成交': 'won', '已流失': 'lost' }

/**
 * 表头规范化：去掉必填星号(*)、括号说明、空白，转小写。
 * 这样「姓名*」「姓名（必填）」「 Name 」都能匹配到 name。
 */
function normalizeHeader(h) {
  return String(h ?? '')
    .replace(/[＊*]/g, '')
    .replace(/[（(].*?[）)]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}
const NORM_MAP = Object.fromEntries(
  Object.entries(COLUMN_MAP).map(([k, v]) => [normalizeHeader(k), v])
)

/** 读取单元格文本：兼容富文本、公式、数字、日期等类型 */
function cellText(cell) {
  if (!cell) return ''
  const v = cell.value
  if (v == null) return ''
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  if (typeof v === 'object') {
    if (Array.isArray(v)) return v.map(x => x?.text ?? '').join('').trim()
    if (v.text != null) return String(v.text).trim()
    if (v.result != null) return String(v.result).trim()
    return ''
  }
  return String(v).trim()
}

/** POST /api/customers/import/check —— 上传 Excel 解析预览 + 查重（不落库）*/
router.post('/customers/import/check', requirePerm('create'), async (req, res, next) => {
  try {
    const b64 = req.body?.file_base64
    if (!b64) return res.status(400).json({ message: '缺少文件内容' })
    const buf = Buffer.from(b64, 'base64')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf)
    const ws = wb.worksheets[0]
    if (!ws) return res.status(400).json({ message: 'Excel 无工作表' })

    const headers = []
    ws.getRow(1).eachCell((cell) => headers.push(cellText(cell)))
    const keys = headers.map(h => NORM_MAP[normalizeHeader(h)] || null)

    // 记录每条数据对应的真实行号，避免空行导致自定义字段错位
    const rows = []
    const rowNos = []
    ws.eachRow((row, rowNo) => {
      if (rowNo === 1) return
      const obj = {}
      row.eachCell((cell, colNo) => {
        const key = keys[colNo - 1]
        if (key) obj[key] = cellText(cell)
      })
      // 整行为空则跳过
      if (Object.values(obj).some(v => v !== '')) {
        rows.push(obj)
        rowNos.push(rowNo)
      }
    })

    // 识别不到「姓名」列时，给出明确提示（模板表头是「姓名*」）
    if (!keys.includes('name')) {
      return res.status(400).json({
        message: `未识别到「姓名」列。请确认首行为表头，且包含「姓名」或「姓名*」列。当前识别到的表头：${headers.join('、') || '（空）'}`,
      })
    }
    if (rows.length === 0) {
      return res.status(400).json({ message: '表格中没有数据行，请从第 2 行开始填写客户数据' })
    }

    // 自定义字段列也尝试识别（表头按 label 或 field_key 匹配，同样做规范化）
    const fieldR = await getDb().query('SELECT field_key,label FROM custom_fields WHERE enabled=true')
    const customDefs = fieldR.rows
    for (const f of customDefs) {
      const idx = headers.findIndex(h =>
        normalizeHeader(h) === normalizeHeader(f.label) ||
        normalizeHeader(h) === normalizeHeader(f.field_key))
      if (idx >= 0) {
        rows.forEach((obj, i) => {
          const cell = ws.getRow(rowNos[i]).getCell(idx + 1)
          obj.custom_data = obj.custom_data || {}
          obj.custom_data[f.field_key] = cellText(cell)
        })
      }
    }

    // 查重（性能版）：只把本次导入涉及的值交给数据库比对，
    // 原来是把全表客户拉到内存做 N×M 双重循环，数据量大时非常慢。
    const db = getDb()
    const settings = parseJson((await db.query(
      "SELECT value FROM settings WHERE key='duplicate_check_fields'")).rows[0]?.value, ['phone', 'email', 'name'])
    const checkFields = settings.filter(f => ['phone', 'email', 'name'].includes(f))
    const norm = v => String(v ?? '').trim().toLowerCase()

    // 按字段收集待查值（去重），构建 Map 索引供 O(1) 命中
    const valuesByField = {}
    for (const f of checkFields) {
      valuesByField[f] = [...new Set(rows.map(r => norm(r[f])).filter(Boolean))]
    }
    const index = {} // field -> Map(value -> customer)
    for (const f of checkFields) {
      index[f] = new Map()
      const vals = valuesByField[f]
      if (!vals.length) continue
      // 一次查询取回所有可能冲突的行（只含相关值，且排除已软删除）
      const r = await db.query(
        `SELECT id,name,company,phone,email FROM customers
         WHERE deleted_at IS NULL AND LOWER(COALESCE(${f},'')) = ANY($1::text[])`,
        [vals])
      for (const c of r.rows) {
        const key = norm(c[f])
        if (key && !index[f].has(key)) index[f].set(key, c) // 同一值只保留首条
      }
    }

    const seen = new Set()
    const result = rows.map((row, i) => {
      let dupWith = null
      for (const f of checkFields) {
        const key = norm(row[f])
        if (!key) continue
        const hit = index[f].get(key)
        if (hit) { dupWith = { id: hit.id, name: hit.name, company: hit.company, field: f }; break }
      }
      // 文件内部重复
      const sig = (row.phone || row.email || row.name || '').toLowerCase()
      if (!dupWith && sig && seen.has(sig)) dupWith = { field: '文件内重复' }
      if (sig) seen.add(sig)
      return { index: i, ...row, duplicate: dupWith }
    })

    res.json({
      total: result.length,
      duplicates: result.filter(r => r.duplicate).length,
      rows: result,
      custom_fields: customDefs,
    })
  } catch (err) { next(err) }
})

/** POST /api/customers/import/commit —— 确认导入（跳过重复或更新）*/
router.post('/customers/import/commit', requirePerm('create'), async (req, res, next) => {
  try {
    const { rows, strategy = 'skip', target_pool, to_pool } = req.body || {}
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ message: '没有可导入的数据' })
    const db = getDb()
    // 兜底自愈：修正可能落后于历史数据的主键序列，避免导入时主键冲突
    await syncSequences()

    // to_pool=true 表示导入到公海；target_pool 指定目标池
    const intoPool = to_pool === true || to_pool === '1' || !!target_pool
    let poolId = null
    if (intoPool) {
      poolId = target_pool || 'pool_default'
      const exists = (await db.query('SELECT id FROM pools WHERE id=$1 AND enabled=true', [poolId])).rows[0]
      if (!exists) return res.status(400).json({ message: '目标资源池不存在或已停用' })
      if (!(await canAccessPool(req.user, poolId))) {
        return res.status(403).json({ message: '无权导入到该资源池' })
      }
    }
    let created = 0, updated = 0, skipped = 0

    for (const row of rows) {
      if (row.duplicate && strategy === 'skip') { skipped++; continue }
      const name = row.name
      if (!name) { skipped++; continue }
      const status = STATUS_MAP[row.status] || row.status || 'lead'
      const customData = JSON.stringify(parseJson(row.custom_data, {}))

      if (row.duplicate?.id && strategy === 'update') {
        await db.query(
          `UPDATE customers SET company=$1,phone=$2,email=$3,status=$4,source=$5,industry=$6,level=$7,region=$8,notes=$9,
             custom_data=$10,updated_at=$11 WHERE id=$12`,
          [row.company || null, row.phone || null, row.email || null, status, row.source || null,
           row.industry || null, row.level || null, row.region || null, row.notes || null,
           customData, now(), row.duplicate.id])
        updated++
      } else {
        // 导入到公海：owner 留空并记录资源池；否则导入到自己名下
        await db.query(
          `INSERT INTO customers (name,company,phone,email,status,source,industry,level,region,notes,custom_data,
             owner_id,owner_name,pool_id,department_id,created_by,created_by_name,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [name, row.company || null, row.phone || null, row.email || null, status, row.source || null,
           row.industry || null, row.level || null, row.region || null, row.notes || null, customData,
           intoPool ? null : req.user.id, intoPool ? null : req.user.display_name, poolId,
           intoPool ? null : (req.user.department_id || null),
           req.user.id, req.user.display_name, now(), now()])
        created++
      }
    }
    await writeLog({ user: req.user, action: 'import', targetType: 'customer',
      detail: { total: rows.length, created, updated, skipped, strategy, into_pool: intoPool, pool_id: poolId }, ip: clientIp(req) })
    res.json({ message: '导入完成', created, updated, skipped, into_pool: intoPool, pool_id: poolId })
  } catch (err) { next(err) }
})

/** GET /api/customers/export —— 导出当前权限范围内的客户为 Excel */
router.get('/customers/export', requirePerm('export'), async (req, res, next) => {
  try {
    const db = getDb()
    const scope = await dataScopeClause(req.user, 'c')
    const where = scope.sql ? `WHERE 1=1 ${scope.sql}` : ''
    const r = await db.query(`SELECT c.* FROM customers c ${where} ORDER BY c.id ASC`, scope.params)
    const fieldsR = await db.query('SELECT field_key,label FROM custom_fields WHERE enabled=true ORDER BY sort_order')

    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('客户数据')
    const baseHeaders = ['姓名', '公司', '电话', '邮箱', '状态', '来源', '行业', '级别', '地区', '备注', '负责人', '归属部门', '最后跟进', '创建时间']
    const customHeaders = fieldsR.rows.map(f => f.label)
    ws.addRow([...baseHeaders, ...customHeaders])
    ws.getRow(1).font = { bold: true }

    const statusLabel = { lead: '潜在客户', contacted: '跟进中', won: '已成交', lost: '已流失' }
    for (const c of r.rows) {
      const custom = parseJson(c.custom_data, {})
      ws.addRow([
        c.name, c.company, c.phone, c.email, statusLabel[c.status] || c.status,
        c.source, c.industry, c.level, c.region, c.notes,
        c.owner_name || '（公海）', c.department_name || '',
        c.last_follow_at ? new Date(c.last_follow_at).toLocaleString('zh-CN') : '',
        new Date(c.created_at).toLocaleString('zh-CN'),
        ...fieldsR.rows.map(f => custom[f.field_key] ?? ''),
      ])
    }
    ws.columns.forEach(col => { col.width = 16 })

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="customers_${new Date().toISOString().slice(0, 10)}.xlsx"`)
    await wb.xlsx.write(res)
    await writeLog({ user: req.user, action: 'export', targetType: 'customer',
      detail: { count: r.rows.length }, ip: clientIp(req) })
    res.end()
  } catch (err) { next(err) }
})

/** GET /api/customers/import/template —— 下载导入模板 */
router.get('/customers/import/template', requirePerm('create'), async (req, res, next) => {
  try {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('客户导入模板')
    const fieldsR = await getDb().query('SELECT label FROM custom_fields WHERE enabled=true ORDER BY sort_order')
    ws.addRow(['姓名*', '公司', '电话', '邮箱', '状态', '来源', '行业', '级别', '地区', '备注', ...fieldsR.rows.map(f => f.label)])
    ws.getRow(1).font = { bold: true }
    ws.addRow(['示例客户', '示例公司', '13800138000', 'demo@example.com', '潜在客户', '官网', '', '', '', '备注示例'])
    ws.columns.forEach(col => { col.width = 18 })
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', 'attachment; filename="customer_import_template.xlsx"')
    await wb.xlsx.write(res)
    res.end()
  } catch (err) { next(err) }
})

export default router
