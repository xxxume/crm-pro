# 云客 CRM Pro · Docker 部署指南

## 一、准备

- Linux 服务器（宝塔面板服务器适用）
- Docker 20.10+ 与 Docker Compose v2

宝塔装 Docker：软件商店搜「Docker管理器」，或终端执行 `curl -fsSL https://get.docker.com | bash`。
验证：`docker --version && docker compose version`。

安全组放行 `8080`（默认前端端口）。数据库端口不需要放行。

## 二、一键部署

```bash
# 1. 上传 crm-pro-docker.zip 到服务器并解压
cd /www/wwwroot
unzip crm-pro-docker.zip && cd crm-pro

# 2. 跑一键脚本
bash install.sh
```

脚本会自动：
- 检查 Docker 环境
- 探测公网 IP 填入 CORS
- 生成 JWT 密钥、数据库密码、随机的超管初始密码
- 写 `.env`（权限 600）并在屏幕上打印**管理员账号密码**（务必记下）
- 拉起 db / api / web 三个容器

访问 `http://服务器IP:8080`，用屏幕打印的账号密码登录，登录后立即点右上角「改密」。

## 三、手动部署（可选）

```bash
cp .env.example .env
# 编辑 .env，填好 JWT_SECRET / PG_PASSWORD / CORS_ORIGIN / SUPER_ADMIN_PASSWORD
openssl rand -hex 48   # 生成 JWT_SECRET
docker compose up -d --build
```

## 四、初始化使用流程

1. 用超管登录 → 右上角改密
2. 后台管理 → 部门管理：建部门
3. 后台管理 → 角色权限：按岗位建角色（配置功能权限 + 数据范围）
4. 后台管理 → 成员管理：新增成员，分配部门与角色
5. 后台管理 → 自定义字段：按需加字段
6. 后台管理 → 公海规则：设置自动回收天数
7. 业务中使用：新增客户、加跟进、丢公海、认领、导入导出
8. **后台管理 → 云端备份**：配置 WebDAV 网盘，开启自动备份（见第八节）

## 五、运维命令

```bash
docker compose ps                 # 容器状态（三个都应 healthy/up）
docker compose logs -f api        # 后端日志
docker compose logs -f web        # 前端 Nginx 日志
docker compose restart api        # 重启后端
docker compose up -d --build      # 改代码后重新构建
docker compose down               # 停止（数据保留在卷 crm-pro-pgdata）
docker compose down -v            # 停止并删除数据卷（数据清空，谨慎）
```

## 六、备份恢复

```bash
# 备份
docker exec crm-pro-db pg_dump -U crm crm > backup_$(date +%F).sql
# 恢复
cat backup_2026-01-01.sql | docker exec -i crm-pro-db psql -U crm crm
```

建议加 cron 每天自动备份并把 sql 传走。

## 七、配置域名 + HTTPS

8080 端口前面挂宿主机 Nginx 反代 + 证书（宝塔可直接操作）：

1. 宝塔建站填域名（纯静态，不建数据库）
2. 站点设置 → 反向代理 → 目标 URL `http://127.0.0.1:8080`
3. SSL → Let's Encrypt 申请 → 强制 HTTPS
4. 直接用域名访问即可 —— 前端与 API 同源，后端会自动放行，无需改 `.env`
   （仅当外层反代未透传 `Host` 时才需要把 `CORS_ORIGIN` 填为域名或 `*`）

更安全的做法：把 compose 里 web 端口改成 `127.0.0.1:8080:80`，只允许本机访问。

## 八、常见问题

**Q：容器起不来？** A：`docker compose ps` 看哪个容器异常，`docker compose logs api` 看报错。常见是 `.env` 必填项没配。

**Q：绑定域名后登录报「CORS 不允许的来源: https://xxx」？** A：外层反代没把 `Host`/`X-Forwarded-Host` 透传成域名，后端认不出同源。两种解法（任选）：
```bash
# ① 精确放行（推荐）
sed -i 's|^CORS_ORIGIN=.*|CORS_ORIGIN=https://你的域名|' .env
docker compose up -d --force-recreate api
# ② 兜底放行全部来源（私有化部署 + JWT 鉴权下可接受）
sed -i 's|^CORS_ORIGIN=.*|CORS_ORIGIN=*|' .env
docker compose up -d --force-recreate api
```
不需要重新构建镜像，改完重启 api 立即生效。新版后端已支持同源自动放行，全新安装不会再遇到此问题。

**Q：忘记超管密码？** A：进容器重置（会生成新密码哈希）：
```bash
docker exec -it crm-pro-api sh
# 在容器内用 node 生成 scrypt 哈希后更新数据库，或删库重建（会丢数据）
```

**Q：导入 Excel 失败？** A：先下载模板，按模板表头填；首行必须是表头，姓名列必填。

**Q：自动回收没生效？** A：后台管理 → 公海规则，确认"启用自动回收"已开、天数正确。任务每小时执行一次，也可手动触发（重启 api 时会检查一次）。

**Q：如何更新版本？** A：覆盖源码后 `docker compose up -d --build`，数据在卷里不会丢。

## 八、云端备份与异地恢复

系统内置 WebDAV 云端备份（仅超级管理员可见），把数据快照存到你自己的网盘，网站崩溃也能在新机器恢复。

### 配置备份

后台管理 →「云端备份」→ 备份设置：

- **WebDAV 地址**：如坚果云 `https://dav.jianguoyun.com/dav/`、OneDrive、Nextcloud 等
- **用户名 / 密码**：坚果云请用「应用密码」（不是登录密码）
- **远端目录**：如 `/crm-backup`（可选）
- **自动备份频率**：关闭 / 每小时 / 每 6 小时 / 每天 / 每周
- **云端保留份数**：自动清理旧备份，默认 10

填好后点「测试连接」，通过再「保存配置」。点「立即备份」可马上生成一份快照上传。

> 密码用 AES 加密存库，接口不会回传明文。

### 备份内容

快照是 JSON 文件（含客户、跟进、成员、角色、部门、自定义字段、操作日志、系统设置），并按**负责人分组、公海单列**——所以能分别恢复某个人的客户或全部公海。

也可以点「下载本地快照」存一份到自己电脑，双保险。

### 异地恢复（网站崩了换机器）

1. 在新机器全新安装本系统（用新的安装包，参考前面步骤）
2. 用超管登录 → 后台管理 → 云端备份 → 恢复数据
3. 两种方式选其一：
   - 配置了同一个 WebDAV → 云端列表会列出历史备份，点「选择」
   - 没有 WebDAV → 点「上传本地备份」，选之前下载的 JSON 快照
4. 预览确认（能看到公海 N 个、各负责人 N 个）
5. 选恢复范围：
   - **全部数据**：成员/角色/字段/客户/跟进/日志全恢复（换机器重建用它）
   - **仅公海客户**：只恢复公海
   - **指定负责人的客户**：勾选要恢复的成员
6. 选恢复模式：
   - **合并**（推荐）：保留现有数据，按 ID 更新
   - **覆盖**：先清空对应数据再导入（谨慎）
7. 点「开始恢复」，完成后自动刷新

> 恢复前建议先对当前数据做一次备份，防止误操作。首次换机器恢复请用「全部数据 + 覆盖」。
