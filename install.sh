#!/usr/bin/env bash
# ============================================================
# 云客 CRM Pro · Docker 一键安装脚本
# 用法：在 crm-pro 目录下执行  bash install.sh
# ============================================================
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log_info() { printf "${BLUE}[信息]${NC} %s\n" "$*"; }
log_ok()   { printf "${GREEN}[成功]${NC} %s\n" "$*"; }
log_warn() { printf "${YELLOW}[提示]${NC} %s\n" "$*"; }
log_err()  { printf "${RED}[错误]${NC} %s\n" "$*"; }
die()      { log_err "$*"; exit 1; }

echo ""
echo "============================================"
echo "   云客 CRM Pro · Docker 一键安装"
echo "============================================"
echo ""

[ -f docker-compose.yml ] || die "请在 crm-pro 目录下运行本脚本"
command -v docker >/dev/null 2>&1 || die "未检测到 Docker。请先安装：curl -fsSL https://get.docker.com | bash"
if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else die "未检测到 Docker Compose"; fi
log_ok "Docker 环境就绪（$COMPOSE）"

detect_ip() {
  local ip=""
  for url in "https://ifconfig.me" "https://api.ipify.org" "https://ipinfo.io/ip"; do
    ip=$(curl -fsS --max-time 4 "$url" 2>/dev/null | tr -d '[:space:]' || true)
    [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && { echo "$ip"; return 0; }
  done
  return 1
}
gen_hex() {
  local n="$1"
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$n"
  elif [ -r /dev/urandom ]; then head -c "$n" /dev/urandom | od -An -tx1 | tr -d ' \n'
  else date +%s%N | sha256sum | cut -c1-$(( n * 2 )); fi
}

if [ -t 0 ]; then INTERACTIVE=1; else INTERACTIVE=0; fi
NEED_CREATE=1
if [ -f .env ]; then
  log_warn "检测到已存在的 .env"
  if [ "$INTERACTIVE" = "1" ]; then
    printf "保留现有配置？(回车=保留 / n=重新生成): "; read -r keep || keep=""
    case "$keep" in [Nn]*) cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"; log_warn "已备份旧配置" ;; *) log_ok "保留现有 .env"; NEED_CREATE=0 ;; esac
  else
    log_ok "非交互模式，保留现有 .env"; NEED_CREATE=0
  fi
fi

if [ "$NEED_CREATE" = "1" ]; then
  log_info "探测公网 IP..."
  PUBLIC_IP=$(detect_ip || true)
  if [ -n "$PUBLIC_IP" ]; then DEFAULT_CORS="http://${PUBLIC_IP}:8080"; log_ok "公网 IP：${PUBLIC_IP}"
  else DEFAULT_CORS="http://localhost:8080"; log_warn "未探测到公网 IP，用 ${DEFAULT_CORS}（之后可改 .env）"; fi

  CORS_ORIGIN="$DEFAULT_CORS"; WEB_PORT="8080"; ADMIN_USER="admin"
  ADMIN_PWD="Admin@$(gen_hex 4)"   # 随机初始密码，字母数字混合

  if [ "$INTERACTIVE" = "1" ]; then
    printf "额外放行来源 CORS_ORIGIN [%s]（同源已自动放行，直接回车即可）: " "$DEFAULT_CORS"; read -r ans || ans=""
    CORS_ORIGIN="${ans:-$DEFAULT_CORS}"
    printf "前端端口 WEB_PORT [8080]: "; read -r ans || ans=""; WEB_PORT="${ans:-8080}"
    printf "超级管理员账号 [admin]: "; read -r ans || ans=""; ADMIN_USER="${ans:-admin}"
    printf "超级管理员初始密码 [%s]: " "$ADMIN_PWD"; read -r ans || ans=""
    ADMIN_PWD="${ans:-$ADMIN_PWD}"
  fi

  JWT_SECRET=$(gen_hex 48)
  PG_PASSWORD=$(gen_hex 16)

  cat > .env <<EOF
# 由 install.sh 自动生成于 $(date '+%Y-%m-%d %H:%M:%S')
JWT_SECRET=${JWT_SECRET}
PG_PASSWORD=${PG_PASSWORD}
CORS_ORIGIN=${CORS_ORIGIN}
SUPER_ADMIN_USERNAME=${ADMIN_USER}
SUPER_ADMIN_PASSWORD=${ADMIN_PWD}
WEB_PORT=${WEB_PORT}
EMAIL_DEV_MODE=true
EOF
  chmod 600 .env
  log_ok "配置已写入 .env（权限 600）"
  echo ""
  echo "  ┌────────────────────────────────────────────┐"
  echo "  │  请保存下面的初始管理员账号（首次登录用）  │"
  echo "  │  账号: ${ADMIN_USER}"
  echo "  │  密码: ${ADMIN_PWD}"
  echo "  └────────────────────────────────────────────┘"
  echo "  访问地址   : ${CORS_ORIGIN}"
  echo "  域名绑定   : 反代后用域名直接访问即可，同源自动放行，无需改 CORS_ORIGIN"
  echo "              若登录报「CORS 不允许的来源」，把 .env 的 CORS_ORIGIN 改为 * 后重启 api"
  echo "  提示：登录后请到右上角「改密」修改初始密码"
fi

# ---------- 检测旧数据卷：若存在且本次重新生成了配置，自动同步密码 ----------
SYNC_PG_PWD=0
if docker volume inspect crm-pro-pgdata >/dev/null 2>&1; then
  log_warn "检测到已存在的数据库卷 crm-pro-pgdata（内含历史数据）"
  if [ "$NEED_CREATE" = "1" ]; then
    echo "  ⚠ 本次配置生成了新的数据库密码，需同步到旧库，否则 api 会启动失败。"
    if [ "$INTERACTIVE" = "1" ]; then
      printf "  要清空旧数据重新开始吗？(y=清空重建 / N=保留旧数据并自动同步密码): "; read -r wipe || wipe=""
      case "$wipe" in
        [Yy]*) log_warn "将删除旧数据卷..."; docker volume rm crm-pro-pgdata >/dev/null 2>&1 || true; log_ok "旧卷已删除" ;;
        *) SYNC_PG_PWD=1; log_ok "将保留旧数据并自动同步数据库密码" ;;
      esac
    else
      SYNC_PG_PWD=1
      log_ok "非交互模式：保留旧卷并自动同步数据库密码"
    fi
  fi
fi

echo ""
log_info "开始构建镜像（首次约 1-3 分钟）..."
$COMPOSE build

# ---------- 分阶段启动：先起数据库，处理好密码，再起后端/前端 ----------
log_info "先启动数据库..."
$COMPOSE up -d db
NEW_PG_PWD=$(grep '^PG_PASSWORD=' .env | cut -d= -f2- | tr -d '\r\n')

# 用「.env 的密码实际连上数据库」作为真正的就绪信号。
# 不能只用 pg_isready——它在 PostgreSQL 首次初始化用户/库之前就会返回成功，
# 导致误判为密码不一致（全新安装时尤其明显）。
log_info "等待数据库完成初始化（含用户与建库）..."
DB_OK=0
for i in $(seq 1 60); do
  if docker exec -e PGPASSWORD="$NEW_PG_PWD" crm-pro-db psql -h 127.0.0.1 -U crm -d crm -c 'select 1;' >/dev/null 2>&1; then
    DB_OK=1; break
  fi
  sleep 1
done

if [ "$DB_OK" != "1" ]; then
  # 用预期密码连不上：可能是旧数据卷用了不同密码。尝试用 postgres 超级用户对齐。
  log_warn "预期密码暂不可用，尝试对齐数据库密码（旧数据卷场景）..."
  PWD_ALIGNED=0
  for i in $(seq 1 30); do
    if docker exec -u postgres crm-pro-db psql -c "ALTER USER crm WITH PASSWORD '$NEW_PG_PWD';" >/dev/null 2>&1; then
      PWD_ALIGNED=1; break
    fi
    sleep 1
  done
  if [ "$PWD_ALIGNED" = "1" ]; then
    # 对齐后再验证一次
    for i in $(seq 1 20); do
      if docker exec -e PGPASSWORD="$NEW_PG_PWD" crm-pro-db psql -h 127.0.0.1 -U crm -d crm -c 'select 1;' >/dev/null 2>&1; then
        DB_OK=1; break
      fi
      sleep 1
    done
  fi
fi

if [ "$DB_OK" != "1" ]; then
  log_err "数据库始终无法用配置密码连接。数据库日志："
  docker logs crm-pro-db --tail 40 2>/dev/null || true
  echo ""
  echo "  可手动排查："
  echo "    docker exec -u postgres crm-pro-db psql -c \"ALTER USER crm WITH PASSWORD '$NEW_PG_PWD';\""
  exit 1
fi
log_ok "数据库已就绪且密码校验通过"

log_info "启动后端与前端（强制重建，确保使用最新配置）..."
$COMPOSE up -d --force-recreate api web

echo ""
log_info "等待服务就绪..."
sleep 15
$COMPOSE ps

# ---------- 自动诊断：api 未就绪时打印日志与排查提示 ----------
API_CID=$($COMPOSE ps -q api 2>/dev/null || true)
if [ -n "$API_CID" ]; then
  API_HEALTH=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$API_CID" 2>/dev/null || echo unknown)
else
  API_HEALTH="not-started"
fi
if [ "$API_HEALTH" != "healthy" ]; then
  echo ""
  log_err "后端服务未能正常启动（状态: ${API_HEALTH}）。以下是 api 日志，请据此排查："
  echo "--------------------------------------------"
  $COMPOSE logs --tail 40 api 2>/dev/null || true
  echo "--------------------------------------------"
  echo "常见原因："
  echo "  1) 数据库密码不匹配：旧数据卷还在，但 .env 里是新的 PG_PASSWORD"
  echo "     → 想保留旧数据：把 .env 的 PG_PASSWORD 改回旧值后 docker compose up -d"
  echo "     → 不需要旧数据：docker compose down -v 然后重新 bash install.sh"
  echo "  2) 旧版本残留的表结构冲突：docker compose down -v 重建"
  echo "  3) 端口 3001 被占用：检查 docker compose ps"
  echo ""
  log_warn "修复后执行 docker compose up -d 即可，无需重新构建。"
  exit 1
fi

echo ""
log_ok "============================================"
log_ok " 部署完成！"
log_ok "============================================"
echo ""
echo "  访问地址：$(grep '^CORS_ORIGIN=' .env | cut -d= -f2-)"
echo "  管理员账号：$(grep '^SUPER_ADMIN_USERNAME=' .env | cut -d= -f2-)"
echo "  管理员密码：$(grep '^SUPER_ADMIN_PASSWORD=' .env | cut -d= -f2-)"
echo ""
echo "  常用命令："
echo "   docker compose logs -f api      # 后端日志"
echo "   docker compose ps               # 容器状态"
echo "   docker compose down             # 停止（数据不丢）"
echo ""
