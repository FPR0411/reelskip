# 最小共享缓存后端

一个 Node 进程、一个 SQLite 文件，运行时使用 Node 自带的 HTTP 和 SQLite 模块。
后端负责共享标记的保存与读取，模型调用仍由插件使用用户自己的 API Key 完成。

当前源码兼容v1–v7提示词以及`outline-v1-json`分段提纲版本，按版本分别存储和查询，旧记录继续保留。
`outline-v1-json`候选在原有字段之外额外携带`topic`与`sections`；分段提纲与广告区间在同一次请求内一起校验，且不得相交。
v3及以后允许证据列表为空，其他身份、编号、时间区间和上传限流校验继续执行。零广告结果同样可共享。

后端独立部署使用`powershell -NoProfile -File server/deploy-api.ps1`，保留首页和公开下载包，备份数据库并更新API、Nginx与隐私说明。
2026-10-01部署 `20261001-224000-5cd21d32ab06` 仅更新后端校验模块，保留官网、公开`0.1.6` ZIP与SQLite结构；扩展`0.1.8`试用包可直接查询和上传共享标记。
原有158条缓存逐条比对保持原样；真实v5标记上传、读取、幂等和客户端本地回填已通过，见 [部署记录](DEPLOYMENT.md)。

2026-10-02按用户要求撤下识别结果列表页面和`/v1/results`。官网保留蓝白主题、导航图标、真实示例和汇总统计；共享查询、上传、原有缓存数据与模型资源继续保留。

## 公开首页统计

`GET /v1/stats` 返回公开汇总，可直接用于首页；即使配置了私有共享令牌，该汇总接口仍公开。
只输出视频数、分 P 数、有效记录数、广告段数、广告总秒数、统计口径和更新时间。
每个 BV 计一个视频，每个 `(BV, 分 P)` 选择最新有效记录，避免不同字幕、CID 和提示词版本重复计时。
零广告结果计入视频数；撤销记录排除。服务端缓存60秒，入库与本进程撤销时失效；HTTP 采用60秒公共缓存。
首页“累计节省时间”指上述广告时长之和，各视频分 P 计一次；当前没有播放次数累计。
首页脚本仅向本站读取汇总，使用与页面同源的脚本和连接策略。

### README 动态徽章

`GET /v1/badges/videos`、`GET /v1/badges/segments`和`GET /v1/badges/saved-time`分别提供缓存视频、广告片段和节省时间，响应遵循Shields Endpoint JSON格式。
三个接口复用同一份去重统计，公开只读，固定字段与标签，HTTP缓存300秒；私有令牌配置下仍可公开读取，查询保持IP提交计数原值。
时间按广告总时长换算为秒、分钟或小时。服务器继续保持现有数据收集范围。

## 启动

语音模型不由本服务托管。扩展固定从 Hugging Face 原站或其镜像下载同一份快照并在本机校验，
因此服务端没有模型目录、没有对应的 Nginx 路由，也不需要额外的上传脚本。
详见 [部署记录](DEPLOYMENT.md)。

运行环境：Node.js 22.13+ 的 22.x 或 Node.js 24+。当前已在 Node 22.23.2 验证，
该环境的 `node:sqlite` 会输出实验性 API 提示。

在项目根目录执行：

```sh
npm run server
```

默认监听 `127.0.0.1:8788`，数据库自动创建为 `data/shared-cache.sqlite`。
运行服务直接使用项目代码和 Node 标准库，开发依赖用于测试和静态检查。

需要自定义配置时，将 `.env.example` 复制为同目录 `.env`，修改后运行：

```sh
node --env-file=server/.env server/index.js
```

| 配置                         | 默认值                          | 含义                                                                 |
| ---------------------------- | ------------------------------- | -------------------------------------------------------------------- |
| `REELSKIP_HOST`              | `127.0.0.1`                     | 监听地址                                                             |
| `REELSKIP_PORT`              | `8788`                          | 监听端口                                                             |
| `REELSKIP_DB_PATH`           | 项目 `data/shared-cache.sqlite` | SQLite 文件路径                                                      |
| `REELSKIP_SHARED_TOKEN`      | 空                              | 可选独立共享令牌；填写后查询和提交都须带该令牌                       |
| `REELSKIP_TRUSTED_PROXIES`   | 空                              | 可信代理的实际连接 IP，逗号分隔；只有这些连接可提供 `X-Real-IP`      |
| `REELSKIP_CONSENSUS_ENABLED` | `false`                         | 显式设为 `true` 才启用多来源一致发布；早期部署默认首条有效投稿即收录 |

## 限流与记录

- 每个来源 IP 的提交请求，相邻放行时间至少间隔 **1000ms**。
- 超限返回 `429`，响应头 `Retry-After` 提供建议等待秒数。
- 重复上传、无效 JSON、无效字段和认证失败都会消耗提交间隔。
- SQLite 事务串行决定是否放行，并发请求和服务重启沿用同一计数状态。
- 每日记录 `attempts`（收到的提交数）、`limited`（限流次数）、`stored`（新增标记数）。
- 每日次数用于观察，准入规则固定为每秒一次。
- IP 计数逻辑保留最近 **7 个 UTC 日期**，运行期间定期清理。
- IPv4 与 IPv4-mapped IPv6 地址统一；普通 IPv6 按 `/64` 网段共享限额。
- 同一出口 IP 的用户共享额度；查询与健康检查使用独立只读路径。

这套限流面向提交控量。一个来源持续按每秒一次提交，仍可积累大量记录；多 IP 也有各自的额度。
需要收紧内测参与范围时，可以配置独立共享令牌。部署时应同时关注磁盘空间和服务器负载。

## 缓存规则

默认 `REELSKIP_CONSENSUS_ENABLED=false`，结构校验通过的首条普通有效提交直接成为共享缓存，照顾早期用户较少时的可用性。将其显式设为 `true` 后，新结果需来自至少两个不同 IPv4 `/24` 或 IPv6 `/64` 网络且严格一致才自动发布；网络地址仅作为保守反滥用信号，不等于两个独立用户证明。已发布结果不被匿名投票覆盖，冲突候选进入本机审核队列。

共享记录可从扩展弹窗提交「报告错误并重新分析」：由用户本机授权的 AI 对同一视频和字幕重新分析，上传的是原记录身份与新候选，完整字幕不上传。报告候选始终隔离为待审核项，不因普通投稿策略关闭而自动覆盖旧记录；维护者在服务器本机查看 `reports` 队列后，可用 `approve <candidate-id> <审核依据>` 采纳，系统会停用被报告的旧记录并保留审核历史。普通冲突候选使用 `queue` 与 `approve`。

## 接口

| 请求                                                                    | 返回                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `GET /healthz`                                                          | `200`，健康状态                                                    |
| `GET /v1/segments?...`                                                  | 命中 `200`；未命中或已撤销 `404`                                   |
| `POST /v1/candidates`                                                   | 新记录 `201`；幂等重试 `200`；限流 `429`；冲突 `409`；已撤销 `410` |
| `POST /v1/reports`                                                      | 新报告候选 `201`；重复报告 `200`；目标已失效 `404`；限流 `429`     |
| `OPTIONS /v1/segments`、`OPTIONS /v1/candidates`、`OPTIONS /v1/reports` | `204`，跨域预检                                                    |

请求及响应字段与 [共享协议](../docs/shared-cache-api.md) 一致。
单次提交上限为 **64 KiB**，正文读取等待上限 **10 秒**。
查询和提交支持可选 `Authorization: Bearer <独立共享令牌>`。

## 公开域名接入

1. 在同一台服务器运行 Node 服务，保持监听 `127.0.0.1`。
2. 用现有 Nginx 的 HTTPS 域名转发到 `127.0.0.1:8788`，参考 `nginx.conf.example`。
3. 设置 `REELSKIP_TRUSTED_PROXIES=127.0.0.1,::1`。Nginx 必须用 `$remote_addr` **覆盖** `X-Real-IP`。
4. 插件设置中填写公开 HTTPS 域名根地址，分别开启共享读取或上传并授权域名；配置令牌时两端使用同值。
5. 新分析结果按设置自动上传；也可在工具栏弹窗点击「上传到线上缓存」，再点击「读取线上缓存」验证；其他浏览器可复用该标记。

当前线上目标、自动部署脚本和操作记录见 [DEPLOYMENT.md](DEPLOYMENT.md)。

转发链为一层自有 Nginx → Node；增加其他代理时，应重新核对实际连接地址和真实 IP 来源。
本机开发的 HTTP 地址用于服务测试，插件配置使用公开 HTTPS 域名。
正式运行可交给现有 systemd 或进程管理工具，固定工作目录和环境文件，使用单独的系统账号。

## 查看计数、审核与撤销

使用相同配置和数据库文件执行：

```sh
npm run server -- stats
npm run server -- recent
npm run server -- queue
npm run server -- reports
npm run server -- moderation
npm run server -- approve <candidate-id> <reason>
npm run server -- revoke <submission-id>
```

通过环境文件启动服务时，管理命令也读取相同文件：

```sh
node --env-file=server/.env server/index.js stats
node --env-file=server/.env server/index.js recent
node --env-file=server/.env server/index.js queue
node --env-file=server/.env server/index.js reports
node --env-file=server/.env server/index.js moderation
node --env-file=server/.env server/index.js approve <candidate-id> <reason>
node --env-file=server/.env server/index.js revoke <submission-id>
```

管理命令在服务器本机运行。`recent` 显示最近 20 条标记；`stats` 显示最多 100 行 IP 日计数。
撤销保留数据库原记录供核对，已经进入其他用户浏览器本地缓存的副本需要由对应用户清理。

## 数据与隐私

服务器保存上传标记及有限证据，另保存来源 IP（IPv6 为网段）、UTC 日期和提交计数。
查询响应只投影标记字段。IP 日计数仅通过本机管理命令查看。
提交字段白名单确保 API Key、B站 Cookie 和完整字幕字段留在各自链路；共享认证令牌来自请求头。
运行时为本进程创建的文件设置私有权限掩码，部署者仍需核对系统账号、数据目录权限和备份策略。
维护者应在实际共享服务的隐私政策中披露 IP 计数及保留期，数据库备份和代理日志单独管理。

## 验证

```sh
node --test tests/server.test.js
npm run verify
```

正式测试包含真实本机 HTTP + SQLite + 插件 SharedClient/IndexedDB 链路，
以及 1000ms 间隔、并发、重启、跨午夜、错误请求、代理伪造、幂等、冲突、撤销和数据保留。
