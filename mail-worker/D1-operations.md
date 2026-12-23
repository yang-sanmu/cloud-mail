# Cloud Mail 的 D1 收信与维护

以下命令在 `mail-worker` 目录运行。生产环境的 Worker 为 `cloud-mail`，D1 数据库为 `mail`。命令使用项目内的 Wrangler 和当前登录账号。部署配置和凭据留在本机。

## 用量检查

```sh
node scripts/d1-usage.mjs
node scripts/d1-usage.mjs --watch
```

第一条命令查询一次。第二条每 5 分钟在当前终端打印一次，按 Ctrl+C 停止。脚本需要 `wrangler.toml` 中的 `account_id` 或环境变量 `CLOUDFLARE_ACCOUNT_ID`，以及能查询账户分析数据的 Wrangler 登录。没有常驻服务，也不会发送外部消息。

按 [D1 免费额度](https://developers.cloudflare.com/d1/platform/pricing/) 计算整个账户自 UTC 00:00 起的用量。北京时间和新加坡时间每天 08:00 重置。读写任一达到 80% 预警，90% 标为紧急。单次检查退出码 0 表示正常，1 表示达到预警线，2 表示查询失败。分析统计会延迟。

## 测试与发布顺序

```sh
npx --no-install vitest run --config test/vitest.mail.config.mjs
npx --no-install wrangler deploy --dry-run
npx --no-install wrangler d1 migrations list mail --remote
```

测试使用本地 D1 和 Node SQLite。不要用仓库的 `npm test` 作为单元测试命令，它会部署测试 Worker。

对于升级前已有 `idx_email_to_type_del_id` 的数据库，先部署新 Worker，确认新版已接管流量，再应用 `0001_email_write_indexes.sql`。旧 Worker 的地址搜索强制使用将被移除的旧索引。检查待执行列表中只有预期迁移后使用以下命令。

```sh
npx --no-install wrangler d1 migrations apply mail --remote
```

无附件收件直接以可见状态入库。有附件的邮件保留两个步骤。每小时检查超过 10 分钟仍为保存中的收件。已经结束保存但处于删除状态的邮件不会被恢复，自动清理仍按原保留期限执行。

`0002_drop_unused_email_indexes.sql` 进一步移除 5 个低价值二级索引（`name` / `subject` / `send_email` / `noone_id` / `type_name`），将 `user_id = 0` 单封邮件入库写入从 11 压降至 6 行写（清理 `DELETE` 计 1 行写）；同时收信入口默认静默丢弃 OpenAI 营销域（`email.openai.com`）与登录/2FA/换绑/改密/Passkey/定时任务等纯通知邮件（不调 `setReject`，不写 D1，不影响管理员邮箱，且含 6 位码/封号工单/Plus 开通确认/验证码关键词的标题绝对放行；可通过 `silent_drop_openai_noise = false` 关闭）。先部署新版 Worker 再执行迁移。

`0003_drop_redundant_email_indexes.sql` 继续移除 2 个冗余全局索引（`idx_email_type_id` 与 `idx_email_type_create_time`，保留主键 `email_id` + `idx_email_create_time` + `idx_email_to_type_del_id`），将 `user_id = 0` 单封邮件入库写入从 6 压降至 **4 行写**（免费写入容量再提升 50%），并配合 Isolate 内存短缓存降低 90%+ KV 读；如需关闭 WebSocket 实时推送以省去 Durable Objects 请求，可在 `[vars]` 中设置 `ws_notify = false`。先部署新版 Worker 再执行迁移。

## 回滚

如需退回使用旧索引的 Worker，先检查剩余写入额度。重建全量索引会产生写入。先恢复索引，再回滚 Worker。

```sh
npx --no-install wrangler d1 execute mail --remote --file rollback/0003_drop_redundant_email_indexes.sql
npx --no-install wrangler d1 execute mail --remote --file rollback/0002_drop_unused_email_indexes.sql
npx --no-install wrangler d1 execute mail --remote --file rollback/0001_email_write_indexes.sql
```

回滚脚本只改索引，保留迁移记录。若之后重发新版并且迁移已经登记，需在新版接管后用 `wrangler d1 execute mail --remote --file migrations/0001_email_write_indexes.sql` 重放幂等脚本。
