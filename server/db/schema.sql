-- ============================================================
-- 云客 CRM Pro · 数据库结构（标准 PostgreSQL，pg / pglite 兼容）
-- 幂等：可重复执行，只建不存在的表/索引
-- ============================================================

-- ---------- 部门表（支持树形）----------
CREATE TABLE IF NOT EXISTS departments (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  parent_id   TEXT,
  sort_order  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 角色表（功能权限 + 数据权限）----------
-- data_scope: self=本人可见 / dept=本部门可见 / all=全部数据可见
-- permissions: JSON 数组，如 ["view","create","edit","delete","export"]
CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  code        TEXT NOT NULL UNIQUE,
  data_scope  TEXT NOT NULL DEFAULT 'self',
  permissions TEXT NOT NULL DEFAULT '["view"]',
  is_system   BOOLEAN NOT NULL DEFAULT false,
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 用户表 ----------
-- status: active=启用 / disabled=禁用
CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  username          TEXT NOT NULL UNIQUE,
  password_hash     TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  email             TEXT,
  phone             TEXT,
  department_id     TEXT REFERENCES departments(id) ON DELETE SET NULL,
  role_id           TEXT REFERENCES roles(id) ON DELETE SET NULL,
  status            TEXT NOT NULL DEFAULT 'active',
  must_change_pwd   BOOLEAN NOT NULL DEFAULT false,
  is_super          BOOLEAN NOT NULL DEFAULT false,
  -- 用户级权限覆盖：NULL=跟随角色；非 NULL=用这里的值（JSON 数组 / 数据范围标识）
  permissions_override TEXT,
  data_scope_override  TEXT,
  last_login_at     TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 公海资源池 ----------
-- 一个池存放一批公海客户；客户表用 pool_id 标记所属池
CREATE TABLE IF NOT EXISTS pools (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  color       TEXT NOT NULL DEFAULT '#3b82f6',
  sort_order  INT NOT NULL DEFAULT 0,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 用户可见资源池（按用户配置）----------
-- 约定：超管全可见；表中无任何记录的用户默认全可见（向后兼容）；
--       一旦为用户配置了记录，则仅可见配置中的池。
CREATE TABLE IF NOT EXISTS user_pools (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pool_id  TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, pool_id)
);
CREATE INDEX IF NOT EXISTS idx_user_pools_user ON user_pools(user_id);

-- ---------- 自定义字段定义 ----------
-- field_type: text / number / date / select / textarea
-- options: select 类型的选项，JSON 数组
CREATE TABLE IF NOT EXISTS custom_fields (
  id          TEXT PRIMARY KEY,
  field_key   TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL,
  field_type  TEXT NOT NULL DEFAULT 'text',
  options     TEXT NOT NULL DEFAULT '[]',
  required    BOOLEAN NOT NULL DEFAULT false,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  sort_order  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 客户表 ----------
-- owner_id: NULL 表示在公海
-- custom_data: JSON 对象，存放自定义字段值
CREATE TABLE IF NOT EXISTS customers (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name              TEXT NOT NULL,
  company           TEXT,
  phone             TEXT,
  email             TEXT,
  status            TEXT NOT NULL DEFAULT 'lead',
  source            TEXT,
  industry          TEXT,
  level             TEXT,
  region            TEXT,
  notes             TEXT,
  custom_data       TEXT NOT NULL DEFAULT '{}',
  owner_id          TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_name        TEXT,
  -- 来源资源池：认领后仍保留，丢回公海时自动回到该池；NULL 表示历史公海客户（归入默认池）
  pool_id           TEXT REFERENCES pools(id) ON DELETE SET NULL,
  department_id     TEXT REFERENCES departments(id) ON DELETE SET NULL,
  last_follow_at    TIMESTAMPTZ,
  created_by        TEXT,
  created_by_name   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 软删除标记：NULL=正常；非 NULL=已删除（进入回收站）
  deleted_at        TIMESTAMPTZ
);
-- 存量库升级：为已存在的表补齐新列（新库上面已含，此处幂等）
ALTER TABLE customers ADD COLUMN IF NOT EXISTS pool_id TEXT REFERENCES pools(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions_override TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS data_scope_override TEXT;
CREATE INDEX IF NOT EXISTS idx_customers_owner ON customers(owner_id);
CREATE INDEX IF NOT EXISTS idx_customers_pool ON customers(pool_id);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);
CREATE INDEX IF NOT EXISTS idx_customers_lastfollow ON customers(last_follow_at);
CREATE INDEX IF NOT EXISTS idx_customers_deleted ON customers(deleted_at);
-- 注：phone/email/name 已有索引（idx_customers_phone/email/name），查重直接复用

-- ---------- 跟进记录（永久留存）----------
CREATE TABLE IF NOT EXISTS follow_ups (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  author_id   TEXT,
  author_name TEXT,
  method      TEXT NOT NULL DEFAULT 'phone',
  content     TEXT NOT NULL,
  follow_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_followups_customer ON follow_ups(customer_id);

-- ---------- 操作日志 ----------
-- action: login/logout/create/edit/delete/import/export/claim/recycle/assign/reset_pwd/user_*
CREATE TABLE IF NOT EXISTS operation_logs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operator_id   TEXT,
  operator_name TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  target_name   TEXT,
  detail        TEXT,
  ip            TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_logs_created ON operation_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_action ON operation_logs(action);

-- ---------- 系统设置（公海规则等）----------
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  description TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- WebDAV 备份配置（单条记录）----------
-- password_enc: AES-256-GCM 加密后的密码（base64），密钥取自 JWT_SECRET
CREATE TABLE IF NOT EXISTS backup_config (
  id              TEXT PRIMARY KEY DEFAULT 'default',
  enabled         BOOLEAN NOT NULL DEFAULT false,
  url             TEXT NOT NULL DEFAULT '',
  username        TEXT NOT NULL DEFAULT '',
  password_enc    TEXT NOT NULL DEFAULT '',
  remote_dir      TEXT NOT NULL DEFAULT '/',
  frequency       TEXT NOT NULL DEFAULT 'daily',
  keep_count      INT NOT NULL DEFAULT 10,
  last_backup_at  TIMESTAMPTZ,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO backup_config (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;

-- ---------- 备份历史 ----------
CREATE TABLE IF NOT EXISTS backup_history (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  filename    TEXT NOT NULL,
  size_bytes  INT NOT NULL DEFAULT 0,
  trigger     TEXT NOT NULL DEFAULT 'manual',
  status      TEXT NOT NULL DEFAULT 'success',
  stats       TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_backup_history_created ON backup_history(created_at DESC);

-- ---------- 默认资源池 + 存量公海客户迁移（幂等）----------
-- 预置两个池；旧库第一次升级时把没有 pool_id 的公海客户归入默认池
INSERT INTO pools (id, name, description, color, sort_order, enabled) VALUES
  ('pool_default', '默认公海池', '系统默认资源池', '#3b82f6', 0, true),
  ('pool_second',  '第二公海池', '第二批客户资源池', '#8b5cf6', 1, true)
ON CONFLICT (id) DO NOTHING;
UPDATE customers SET pool_id='pool_default' WHERE pool_id IS NULL;

-- ---------- 默认系统设置 ----------
INSERT INTO settings (key, value, description) VALUES
  ('pool_auto_recycle_days', '30', '客户超过 N 天未跟进自动回收进公海，0=关闭'),
  ('pool_recycle_enabled', 'false', '是否启用自动回收'),
  ('duplicate_check_fields', '["phone","email","name"]', '导入查重依据字段'),
  ('import_duplicate_strategy', 'skip', '查重策略: skip=跳过 / update=更新')
ON CONFLICT (key) DO NOTHING;
