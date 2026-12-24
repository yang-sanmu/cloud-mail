# Cloud Mail VPS 自托管部署说明

在 Debian/Ubuntu VPS（如 AWS Lightsail 1G）上直接运行原版 `cloud-mail`（`mail-worker` + `mail-vue`），全部 D1/KV/Durable Objects 数据持久化到本地 SQLite，配合 `cf-email-relay` Worker 达到 **0 Cloudflare D1/KV/DO 额度消耗**。

## 本地打包更新并发布到 VPS

```powershell
# 1. 在 mail-worker 目录构建最新 bundle 与前端 dist
cd e:\cloud-mail\mail-worker
npx wrangler deploy --dry-run --outdir ..\vps-deploy\bundle

# 2. 同步 bundle/index.js、dist 与 server.mjs 到 VPS 并重启服务
scp e:\cloud-mail\vps-deploy\bundle\index.js aws-Singapore-1:/opt/cloud-mail/bundle/index.js
scp e:\cloud-mail\vps-deploy\server.mjs aws-Singapore-1:/opt/cloud-mail/server.mjs
ssh aws-Singapore-1 "sudo systemctl restart cloud-mail-vps"
```

## 常用维护命令（VPS 端）

```bash
sudo systemctl status cloud-mail-vps cloudflared
sudo journalctl -u cloud-mail-vps -n 100 --no-pager
curl -s http://127.0.0.1:8787/_internal/health
```
