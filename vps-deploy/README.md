# Cloud Mail VPS 自托管部署说明

在 Debian/Ubuntu VPS（如 AWS Lightsail 1 GB）上直接运行原版 `cloud-mail`（`mail-worker` + `mail-vue`），全部 D1 / KV / Durable Objects 数据持久化到本地 SQLite（`/var/lib/cloud-mail`），配合 `cf-email-relay` Worker 实现 **0 Cloudflare D1/KV/DO 额度消耗**。

> 完整的 **切回老 CF 模式 / 老模式再切回 VPS / 更换迁移新 VPS** 运维手册见主项目文档：
> `e:\gpt-free-register\docs\cloudmail-vps-switch-and-migration.md`

## 本地打包更新并发布到 VPS

```powershell
# 1. 在 mail-worker 目录构建最新 bundle 与前端 dist
cd e:\cloud-mail\mail-worker
npx wrangler deploy --dry-run --outdir ..\vps-deploy\bundle

# 2. 同步 bundle/index.js、server.mjs（如有变更也可同步 dist 与 systemd unit）到 VPS 并重启服务
scp e:\cloud-mail\vps-deploy\bundle\index.js <你的VPS别名>:/opt/cloud-mail/bundle/index.js
scp e:\cloud-mail\vps-deploy\server.mjs <你的VPS别名>:/opt/cloud-mail/server.mjs
ssh <你的VPS别名> "sudo systemctl restart cloud-mail-vps"
```

## 常用维护命令（VPS 端）

```bash
sudo systemctl status cloud-mail-vps cloudflared-mail --no-pager
sudo journalctl -u cloud-mail-vps -n 100 --no-pager
curl -s http://127.0.0.1:8787/_internal/health
du -sh /var/lib/cloud-mail && free -h
```

## 关键配置项（`/etc/cloud-mail/config.json`，权限 `600`）

参考 `config.example.json`：
- `min_email_id`：每次启动若当前 SQLite `email` 自增序列低于此值，自动垫高至该值（用于跨库切换时保证 `email_id` 单调递增）。
- `initial_public_token`：首次启动若 KV 中尚无 `public_key:`，自动写入此令牌，便于无缝复用既有 `CLOUDMAIL_AUTH_TOKEN`。
- `auto_clean_days`：首次初始化自动开启定期清理天数（默认 `7` 天；已在 WebUI 修改为非 0 值时重启不会覆盖）。
- `no_recipient`：默认 `0`（开启无人收件），确保 Catch-All 随机邮箱与 iCloud 转发地址不被拒收。
