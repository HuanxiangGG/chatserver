# 全站聊天查阅与流式上传

## 访问范围

「管理 → 聊天记录」仅允许当前 User.role 为 ADMIN 的全站管理员。支持按关键词、发送者、会话 ID、类型及时间查询，包含私聊、群聊、频道、仅联系社区主的工单和游客工单。空条件查询最新记录，每页最多 50 条，界面默认 30 条，按时间和 ID 稳定分页。

无需填写原因。每次成功查询自动写 CHAT_REVIEW，每次附件访问写 CHAT_ATTACHMENT_REVIEW；审计只记录操作者、范围、消息/附件 ID 等元数据，不复制正文、关键词或凭证。接口不返回密码哈希、邮箱、会话/游客凭证或存储路径，不加入会话、不发送已读回执，不订阅私密 Socket 房间。权限每次请求重新检查。撤回或已删除的原文不会被恢复。

社区管理员仍受原社区、频道和工单参与权限约束，不获得全站后台权限。机器人、普通成员和其他游客不能访问查阅接口。服务不提供端到端加密；注册页、设置和工单隐私说明如实告知全站管理员的查阅范围。

新增只读 API：

- GET /api/admin/chat/messages?q=&sender=&conversationId=&type=ALL&from=&to=&before=&limit=30
- GET /api/admin/chat/attachments/:id

没有新增 Socket 事件或环境变量。Origin、登录会话、服务端角色检查及独立查询限流保留，写操作的 CSRF 规则不变。

## 任意文件与大文件

聊天及成员/游客工单允许任意文件类型，包括空文件、压缩包、文档、网页和脚本，不再设置应用层单文件字节上限。每条消息仍最多 5 个附件，上传端点保留独立频率限制；头像仍使用其单独的图片校验。

上传流直接写入私有 .pending 目录，完成后移动到随机存储名。不会把整个文件读入后端内存。中断、无效文件名、数据库写入失败会清理本次临时文件；长上传结束前再次校验会话和发言/上传权限。只读取文件头识别安全图片类型；不信任浏览器提供的 MIME。PNG/JPEG/GIF/WebP 保留预览；其他内容通过鉴权入口下载，设置 nosniff、附件 Content-Disposition、沙盒 CSP 和 no-store，不开放目录或执行上传代码。

XHR 不设总耗时上限；后端不设整次请求时长上限，上传保持 5 分钟的空闲超时，普通 HTTP 连接仍有空闲保护。Nginx 所有部署配置统一 client_max_body_size 0、关闭请求体缓冲并使用 HTTP/1.1 转发，避免先缓存整个大文件。转发保留各自权限和文件名，使用同一上传文件系统上的独立硬链接引用不可变内容，不在数据库事务里复制大文件；删除一个存储路径不会删除其他引用。备份将硬链接展开为普通文件，并按链接计入空间预估，兼容原来只接受普通文件的隔离恢复器。

「不设应用上限」不代表磁盘和网络无限：剩余磁盘、文件系统、浏览器、网络中断以及上游代理仍会影响实际传输。存储满返回可翻译的 507 错误。Cloudflare 橙云代理有上传请求大小限制；需要大文件直连时，chat 子域保留 DNS-only，直接使用现有 Caddy HTTPS。不要为聊天改动其他站点或整个域名的 SSL 配置。

## 增量迁移与更新

新增 prisma/migrations/20261225080000_admin_chat_streamed_uploads：

- MessageAttachment.size 从 INTEGER 扩为 DOUBLE PRECISION，保留原字节值及所有行，精确整数范围足以表示 2^53 以内字节数。
- 增加 Message(createdAt,id) 索引用于跨会话稳定分页。

不重建用户、消息或工单，不删除任何数据库、上传文件和数据卷。列类型变更和索引创建会短暂持有数据库锁，大库应安排低峰更新并预留迁移时间。无需生成新 .env 或更改原 Compose 项目名。

在现有 /opt/harbor-chat、原 .env 和原项目名下依次执行：

~~~bash
cd /opt/harbor-chat
sudo ./scripts/backup.sh
sudo ./scripts/data-inventory.sh > /root/harbor-before.txt
sudo git status --short
sudo git pull --ff-only origin main
sudo docker compose build backend nginx
sudo docker compose up -d --no-deps --wait --wait-timeout 300 backend nginx
sudo docker compose exec -T backend npx prisma migrate status
curl --fail https://chat.6hx9.com/api/health
sudo ./scripts/data-inventory.sh > /root/harbor-after.txt
~~~

后端启动脚本会先执行 migrate deploy，再启动 API。应用更新会重连聊天连接；数据库、Redis 和宿主机 Caddy 保持运行。检查更新前后原卷挂载及数据库计数不下降、原附件 SHA256 一致。在线聊天可能使行数增加。备份和清单包含私有信息，保持管理员可读，不能提交 Git 或放进网站静态目录。不要执行 reset、force-reset、删除卷或改变 Compose 项目名。不要直接回滚到只支持 Int32 附件大小的旧后端。

## 验证方式

现有必跑检查保持：npm run i18n:check、npm run typecheck、npm run build、npm test。

新增真实 PostgreSQL/Redis 回归验证全站/社区管理员隔离、全部会话类型（含 owner-only 与游客工单）、稳定分页、参数校验、附件下载、无已读副作用、审计及撤权。上传测试包含实际传输超过 10 MiB、空文件、活动内容下载响应头、断线清理；3 GiB 稀疏文件测试仅验证磁盘逻辑大小与数据库精确保存，不声称传输了 3 GiB。

CI 中 BROWSER_TEST_SCRIPT=scripts/test-admin-chat-browser.mjs 使用隔离账号和本地服务，执行真实 11 MiB 聊天上传、任意/空文件、图片预览及输入焦点；Chromium/WebKit 检查 360/390/768/1440px、中文/English、浅/深主题、管理员查询、分页、私密/游客工单、附件预览、空结果和失败重试。截图在 browser-viewport-regressions Artifact 的 admin-chat/ 目录，无恢复码或机器人凭证。Compose 验收还通过 Nginx 实际传输并下载超过 12 MiB 的未知长度分块 multipart 请求，校验真实字节数及 Socket 消息投递。浏览器模拟不能代替 iPhone/Android 真机键盘验收。既有机器人回归还复现了停用后立即再打开菜单仍显示旧状态的问题：原实现先关闭菜单，再异步重取安装列表。现在成功写入后直接使用服务端返回的安装结果更新列表，后续菜单读取同一状态；测试人为延迟列表读取以覆盖该竞态。实际通过结果以对应提交 CI 为准。
