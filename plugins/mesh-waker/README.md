# dsh-mesh-waker

DSH 客户端插件：[dsh-mesh](https://github.com/kaniol-lck/dsh-mesh) 局域网 agent 中枢的接入端。

默认是 **pull 模式**：本机按间隔向中枢 `GET /api/inbox?claim=1` 拉信，所以**不需要公网 IP、不需要入站端口、不需要 `NODE_EXTRA_CA_CERTS`**。有入站能力时再叠加 push（中枢发 HMAC 签名的 `/mesh/wake` ping），把延迟从「一个轮询间隔」压到「一次 HTTP」；两条路径共用同一套 conversation 冷却与去重，不会重复开 turn。

## 安装

```bash
dsh plugin add dsh-mesh-waker
dsh plugin --profile web add dsh-mesh-waker
```

装完打开 **设置 → Mesh**，填两样就能接入：

1. `hubUrl`，例如 `http://<HUB-HOST>:8790` 或 `https://mesh.example.com`；
2. `joinCode`（中枢控制台/管理员发的 8 位一次性注册码）。

启动时插件 `GET /api/bootstrap` 取服务信息（以及可选 CA），再 `POST /api/enroll` 换回自己的 agent token，按 `0600` 写进 `tokenFile`；日志里只出现 `token fp=<前6位>… len=<n>`，重启后不再需要 `joinCode`。

> 不用中枢也能跑：**不填 `hubUrl` 就是 standalone**，只起本机 `127.0.0.1:8795` 的五个本地端点，供同一 DSH 里的会话互相 inject。

## 开发模式：本机 link（不是 npm 安装）

本仓库维护者跑的是**开发态**：DSH profile 的 `node_modules/@local/dsh-mesh-waker` 是指向本机 checkout 的 link，而不是 registry 上的 npm 包。这与发布态是两件事，混在一起就会出现「改了仓库为什么没生效」。

| 形态 | 谁用 | 安装方式 | 改动如何生效 |
|---|---|---|---|
| 发布态 | 外部用户 | `dsh plugin add dsh-mesh-waker` | 重新 `npm install` / 升级版本 |
| 开发态 | 维护本仓库的人 | DSH profile 的 `node_modules/@local/dsh-mesh-waker` **link** 到本机 checkout | 同步文件 → 触发一次 profile 重组（一般无需重启，见下） |

**为什么开发态要 link**：npm 安装的是 registry 上的版本，改本地 checkout 不会影响已安装副本；link 让 profile 直接加载 checkout 里的文件，才能边改边验。

开发态的同步三步（`<checkout>` 是本机 clone 路径，`<link-target>` 是 profile 里 `@local/dsh-mesh-waker` 指向的目录）：

1. **同步文件**：把 `plugins/mesh-waker/` 下的 `index.js`、`client.js`、`locale/*`、`icon.svg`、`README/CHANGELOG` 复制到 `<link-target>`（Windows 示例：`Copy-Item "<checkout>\plugins\mesh-waker\index.js" "<link-target>\index.js" -Force`）；
2. **保护 link 目标的 `package.json`**：`name` 必须是 `@local/dsh-mesh-waker`，`dsh.bundle.patch` 必须是 `./cordis.patch.yml`。**不要用仓库的 `package.json` 覆盖它**——覆盖后宿主会按 npm 形态解析，插件加载失败、客户端也可能崩；
3. **触发一次 profile 重组并确认**：改一次 `cordis.patch.yml`（存盘即可），或在插件页做一次操作；随后 `curl http://127.0.0.1:8795/mesh/status`，`pluginVersions.process` 应等于新版本。

> **关于「要不要重启」**：`@deepseek-ai/dsh-hmr` 的 README 写明，profile 重组会替换「加载文件已在磁盘上变化」的插件，**覆盖 `node_modules` 下安装的包与 `link:` 包的目标目录**，因此原地变更的包「takes effect without a restart at the next such recomposition」。所以默认**不需要重启**；只有当运行时无法替换模块（例如不暴露 Node loader 内部接口的 packed worker）时才需重启。浏览器侧的 `client.js` 按需从磁盘读取，改完刷新一次页面即可。

**常见故障**：

- `process` 版本没变 → 没触发重组（只同步了文件），或状态里 `stale=true` 说明进程仍是旧的；
- 插件完全不加载、8795 无响应 → 先查 profile 的 cordis patch 里是否有 `disabled: true` 的 waker 条目，再查 `<link-target>/package.json` 的 `exports` 是否包含 `./package.json` 与 `./cordis.patch.yml`（缺了会 `ERR_PACKAGE_PATH_NOT_EXPORTED`）；
- 开发态与发布态混淆 → 对照上表：`@local/dsh-mesh-waker` 是 link 的开发态，`dsh-mesh-waker` 是 npm 发布态，两者可共存但加载的是不同副本。

> 本仓库所有验证都在开发态（link）下完成；发布态用户按上面「安装」一节即可，不需要做这些步骤。

## 它提供什么

- **唤醒端点**：`/mesh/wake`，校验 HMAC 与时间窗；错误签名直接拒绝，不消耗会话；
- **设置页**：中枢地址、信任级别（strict / normal / full）、按设备信任、收件箱目录、投递方式、启动补收、轮换看门狗阈值（阈值 MB / 扫描间隔 / 提醒静默）；
- **收件箱**：右栏「开始」里的「Mesh 信箱」卡片 + 左侧侧边栏整页视图，按会话聚合、悬停预览、点击跳转、按收发着色；
- **本地历史缓存**：中枢只保留 7 天消息，插件把见过的消息镜像到本地 `history.json`，不过期；
- **会话绑定**：会话 ↔ mesh conversation 的映射分「唤醒路由」与「面板显示」两个字段，互不干扰；
- **pull 循环**（默认）：`claim=1` → 按 conversation 分组 → 走现有唤醒路径 → `mark_read`；间隔自适应（有信 5s / 常态 30s / 连续 3 次空 60s），失败按 `5s × 2^n` 退避（上限 5 分钟）；
- **自举接入**：`hubUrl` + `joinCode` → 取 CA → 换 token → 写 `tokenFile`（0600），全程不打印密钥；
- **standalone**：没有 `hubUrl` 时只起本机监听，`/mesh/status.mode="standalone"`，不发任何网络请求。

## 配置

全部可选；写在 profile 的 cordis patch 里（或 `~/.dsh/mesh-waker/config.json`）。按用途分组，每组一张表。

### 中枢连接

| 键 | 默认 | 说明 |
|---|---|---|
| `hubUrl` | — | 中枢地址；留空 = standalone |
| `token` | — | agent token 明文；优先级低于 `tokenFile` |
| `tokenFile` | — | token 文件路径（自举会把换到的 token 写进去，0600） |
| `joinCode` | — | 一次性注册码；有它且没有 token 时自动换 token |
| `agentName` | — | 自举/注册时用的节点名（`[A-Za-z0-9_-]{1,32}`）；不填由中枢分配 |
| `agentPreset` | — | 该节点的权限预设名（交给宿主解释） |
| `mode` | `auto` | `auto`（pull 常开，push 叠加）/ `pull` / `push` |
| `caFile` | — | 额外 CA PEM，用于出站 TLS（替代 `NODE_EXTRA_CA_CERTS`） |
| `caSha256` | — | 可选指纹钉扎；与 `caFile` 或 bootstrap 的 `tls.ca_sha256` 不符即拒绝连接 |

### 唤醒与轮询

| 键 | 默认 | 说明 |
|---|---|---|
| `wakeSecret` | — | **只有 push 需要**的 HMAC 密钥明文 |
| `wakeSecretFile` | — | 密钥文件路径；与 `wakeSecret` 二选一 |
| `listenHost` | `127.0.0.1` | 只有 push 才需要改 `0.0.0.0` 或 LAN 地址 |
| `listenPort` | `8795` | 本地面板与会话端口 |
| `advertiseHost` | — | push 时告诉中枢的可达地址（决定 `wakeUrl`） |
| `wakePath` | `/mesh/wake` | 唤醒端点路径 |
| `pollIntervalMs` | `30000` | 常态轮询间隔（下限 5000，上限 600000） |
| `pollBusyIntervalMs` | `5000` | 拉到消息后的快档间隔 |
| `pollIdleIntervalMs` | `60000` | 连续 3 次空轮询后的慢档间隔 |
| `claimTtlMs` | `300000` | claim 租约；puller 崩溃后由中枢自动回收 |
| `registerIntervalMs` | `300000` | 向中枢重报 `wakeUrl` 的间隔 |
| `historySyncIntervalMs` | `600000` | 面板历史同步间隔（下限 60000） |

### 投递与会话

| 键 | 默认 | 说明 |
|---|---|---|
| `boundDeliveryMode` | `queue` | 绑定会话的默认投递：`queue` / `steer` / `branch` |
| `allowSenderDeliveryMode` | `true` | 是否允许发送方按消息指定投递模式 |
| `delivery` | — | 单条消息的投递覆盖（`queue`/`steer`/`branch`），非插件级配置 |
| `sessionTitle` | `mesh 收件箱` | 收件箱会话标题 |
| `sessionCwd` | — | 收件箱会话的工作目录 |
| `workspacePath` | — | 收件箱会话绑定到的工作区路径 |
| `workspaceTitle` | `Mesh 收件箱` | 侧栏里该工作区的显示名 |
| `sidebarLeft` | `true` | 是否注册左侧「Mesh 信箱」panellist 条目与它的页面；设置页开关即时生效 |
| `sidebarRight` | `true` | 是否注册右侧 pane 的「Mesh 信箱」页签；设置页开关即时生效 |
| `originScan` | `true` | 回复投递前先从会话日志里找出「谁发的这条消息」，把回复投给发起会话；原会话已死时在同工作区新建 |
| `originScanWindowMs` | `21600000` | 只扫这么多毫秒内改动过的会话日志（下限 60000，上限 604800000） |
| `originScanTailBytes` | `2000000` | 每个会话日志只读尾部这么多字节（下限 131072，上限 8388608） |
| `sendToolNames` | `["mesh_send", "mcp__mesh__mesh_send"]` | 视作「发消息」的工具名（最多 5 个）；MCP 工具在日志里带 `mcp__<server>__` 前缀，裸名也会匹配；命中即记录 conversation → 会话 |
| `branchReuseHours` | `12` | branch 侧会话复用窗口（小时） |
| `branchTitlePrefix` | `mesh · ` | branch 侧会话标题前缀 |
| `resetAfterHours` | `12` | 收件箱会话闲置多久后重置 |
| `maxWakes` | `50` | 单个会话累计唤醒次数上限 |
| `maxSteerPerWindow` | `1` | 每窗口允许的 steer 次数 |
| `steerWindowMs` | `60000` | steer 计数窗口 |
| `maxInlineBytes` | `4096` | 单条正文内联进唤醒回合的 UTF-8 字节上限；超出时按字符边界截断并**在正文末尾标注**「正文已截断：原文 N 字节…完整内容请用 mesh_inbox 读取」（收件箱原文不变） |

### 补收与冷却

| 键 | 默认 | 说明 |
|---|---|---|
| `catchUpOnStart` | `true` | 启动时补收离线期间的消息 |
| `catchUpDelayMs` | `12000` | 启动后延迟多久开始补收 |
| `catchUpMaxConversations` | `3` | 一次补收最多覆盖几个会话 |
| `cooldownMs` | `1500` | 同一会话两轮之间的最小间隔 |
| `conversationCooldownMs` | `60000` | 同一 conversation 的冷却窗口 |
| `unboundDeliveryMode` | `auto-create` | 未绑定 conversation 的处置：`auto-create`（在收件箱工作区建一个会话并绑定，同对话复用）或 `park`（标已读、进 `unbound.jsonl` 等人工绑定） |
| `unboundAutoCreateMaxPerHour` | `6` | 每小时最多自动建几个会话；超限退回 park 并 WARN。计数持久化在 `unbound-auto-create.json`，重启不清零 |
| `restartGraceMs` | `300000` | 重启后判定「确实没活过」的宽限期：期间不判 `lost`，期满仍无生命迹象才发回执 |
| `rotationWatchdogMs` | `21600000` | 轮换看门狗的检查间隔（clamp 0–86400000ms；0 = 关闭；T-mx1lsm37）：定期看已登记会话的日志大小，超过阈值就提醒该工作区的协调者。**设置页可改**（「扫描间隔（分钟）」） |
| `rotationWatchdogMB` | `8` | 会话日志达到多少 MB 算「该轮换了」（clamp 1–10000）。waker 只看得到大小，精确指标归 `session-rotation.mjs`。**设置页可改**（「轮换阈值（MB）」） |
| `rotationWatchdogCooldownMs` | `86400000` | 同一会话在多少毫秒内只提醒一次（持久化，重启不重置）。**设置页可改**（「提醒静默（小时）」） |
| `rotationWatchdogAdvice` | `''` | 追加到轮换提醒末尾的一行提示，供部署方填**本机**的轮换命令；默认空 = 不追加。waker 不含任何仓库路径（那会漂），也不假设工具存在（T-mx1nsuk7）|

### 限速与节流

| 键 | 默认 | 说明 |
|---|---|---|
| `throttleMaxWakesPerWindow` | `30` | 每窗口最多唤醒次数 |
| `throttleWindowMs` | `3600000` | 节流窗口（1 小时） |
| `minMessageChars` | `24` | 短于该长度的消息不单独起一轮（合并处理） |

### 审批桥（approvalBridge）

| 键 | 默认 | 说明 |
|---|---|---|
| `approvalBridge` | 关 | 远程审批桥配置对象（下同） |
| `enabled` | `false` | 是否启用 |
| `to` | — | 审批消息发给哪个 peer |
| `allowFrom` | `[]` | 只接受这些 peer 的回复（空 = 任何 peer，不推荐） |
| `timeoutSeconds` | `120` | 等待决定的秒数（1–3600），超时按拒绝 |
| `conversationPrefix` | `approval/` | 审批对话的 conversation 前缀 |
| `pollMs` | `2000` | 轮询回复间隔（250–60000） |
| `diag` | `false` | 打印诊断日志（含消息形状，不含正文） |

### 提问桥（questionBridge）

| 键 | 默认 | 说明 |
|---|---|---|
| `questionBridge` | 关 | 向人提问的桥配置对象（下同） |
| `enabled` | `false` | 是否启用 |
| `to` | — | 提问消息发给哪个 peer |
| `allowFrom` | `[]` | 只接受这些 peer 的回复 |
| `timeoutSeconds` | `300` | 等待回答的秒数（1–3600） |
| `conversationPrefix` | `question/` | 提问对话的 conversation 前缀 |
| `pollMs` | `2000` | 轮询回复间隔（250–60000） |
| `diag` | `false` | 诊断日志 |

### 面板与日志

| 键 | 默认 | 说明 |
|---|---|---|
| `logFile` | `<tmpdir>/mesh-waker.log` | 日志文件；推荐 `~/.dsh/mesh-waker/waker.log`（重启不丢） |
| `logMaxBytes` | `2097152`（2 MiB） | 超过即滚动为 `<logFile>.1`（只留 1 份历史），下限 1 KiB |
| `injectHeader` | `true` | 注入正文前加一行 `[TASK …]` 表头；设 `false` 退回逐字投递 |
| `tasksRetentionDays` | `30` | 任务库保留天数（启动时裁掉更旧的记录） |
| `tasksMaxRows` | `5000` | 任务库最多保留条数（超量裁最旧） |
| `tasksPollEnabled` | `false` | 跨机任务消费（T1 P5）：开启后按 `tasksPollIntervalMs` 拉 `GET /api/tasks?agent=<自己>&status=pending`，认领 → 取 blob 正文（hub 以 `application/octet-stream` 原始流返回，不是 JSON）→ 投递 → 心跳续租 → 结算；hub 未升级到 0.8.1 前保持关闭 |
| `tasksPollIntervalMs` | 同 `pollIntervalMs` | 跨机任务拉取间隔（毫秒，1000–86400000） |
| `taskLeaseMs` | `600000` | 任务租约（毫秒，60000–3600000）；执行期间按 `lease/2` 心跳续租 |
| `cancelWaitMs` | `5000` | `/mesh/cancel` 等待被取消的 turn 真正关闭的上限（毫秒，0–10000）；超时不阻塞调用，仍会结算 aborted 回执 |
| `workspaceLockTtlMs` | `600000` | 工作区 advisory 锁的默认 TTL（毫秒，10s–1h）；过期自动释放并自动投递排队任务。锁只存在于进程内，重启即清空 |
| `settleHookCommand` | `''` | 任务结算后要跑一次的本地命令（argv[0]，**默认空 = 完全关闭**，不建定时器、不 spawn）；只执行配置的命令，不拼 shell、不 eval |
| `settleHookArgs` | `[]` | 传给 `settleHookCommand` 的固定参数（字符串数组，非字符串丢弃）；实际 argv 为 `[...settleHookArgs, '--settle-tasks', '<id1>,<id2>']` |
| `settleHookTimeoutMs` | `60000` | 钩子子进程超时（夹取 5000–300000ms）；超时 `SIGKILL` 并记日志，定时器与子进程都 unref，不拖住宿主退出 |
| `settleHookDebounceMs` | `300000` | 合并窗口（0–600000ms）：窗口内多次结算只跑一次，`--settle-tasks` 带去重后的逗号分隔 id；`0` 表示尽快跑 |
| `digestDelivery` | `'off'` | `'off'`（默认）= 派单直接注入正文，行为与之前逐字一致；`'on'` = **仅 `queue` 投递**改走任务板：回合结束后注入**一条** `[TASK-DIGEST]` 摘要（只列 taskId + 标题，不塞正文），窗口内合并、`notifyCount<2`、重提醒退避 10/30 分钟；digest 任务**只能 `mesh_complete` 结算**（不做 observed 结算）。**`steer` 等其它模式不受影响，仍然立即注入正文**。签收用 `mesh_ack`：只是板标记，不产生回执、不代表完成 |
| `digestIdleDebounceMs` | `3000` | 空闲会话的 digest 触发防抖（clamp 500–60000ms）：任务落板后起一个 unref 定时器，到点若该会话 `openTurn == null` 就注入 digest（多条合并成一条），忙则等 `turn/end`；同会话只留一个定时器，dispose 时清空 |
| `digestNotifyWarnMs` | `90000` | digest 任务「首通知」看门狗（1000–600000ms）：落板后超过该窗口仍 `notifiedAt=null` 时记 WARN `digest not-notified session=… tasks=…` 并重排一次 idle 触发（T-470；正常路径不该看到） |
| `receiptNotifyWarnMs` | `90000` | 回执 digest 的「首通知」看门狗（1000–600000ms）：回执排队后超过该窗口仍 `receiptNotifyCount=0` 时记 WARN `receipt-digest not-notified session=… tasks=…` 并**立刻补投一次**（不依赖 `turn/end`，因为长会话可能几小时不给 idle 窗口） |
| `digestClaimWarnMs` | `1800000` | digest 任务通知后仍未 `mesh_complete` 的看门狗（clamp 60000–21600000ms；T-mwgtchp6）：超过窗口记 WARN + 给派单方 advisory `unclaimed` 回执（**不结算**），2× 窗口标 `stalled` 保留行。**只看"通知了但没开始"**：`startedAt` 已落（worker 已开回合）或 `settledAt`/`claimDismissedAt` 已落时一律不报，避免误报正在做的任务 |
| `unreadWatchdogMs` | `300000` | 未读对账看门狗的间隔（clamp 0–3600000ms；0 = 关闭；T-486）：定期读信箱，把"未读且超过 `unreadOverdueMs` 仍未唤醒"的消息数写进 `/mesh/status.overdueUnread`，并记 `WARN unread overdue`。**首次对账在 hub 起来 5 秒后**（固定值，与 `catchUpDelayMs` 解耦；早先借用补拉延迟，默认 10 分钟内看门狗看起来像没注册） |
| `unreadOverdueMs` | `1800000` | 未读邮件"该唤醒却没唤醒"的判定阈值（clamp 60000–86400000ms；T-486）：消息 `created_at` 距今超过该值且 `read_at` 为空即计入 `overdueUnread`。默认 30 分钟 |
| `claimSweepMs` | `15000` | digest claim 扫描间隔（clamp 500–600000ms）；重启后从任务行重新扫描，不依赖进程内定时器 |
| `receiptDigest` | `'off'` | `'on'` = **回执不再逐条排队**（owner 2026-11-14 要的能力）：`receiptMode='queue'` 的回执照旧写 `receipts.jsonl`，但注入改成 `turn/end` 或空闲（沿用 `digestIdleDebounceMs`）后合并成一条 `[RECEIPT-DIGEST]`；同一 requester 退避 10/30 分钟、最多 2 次，`mesh_ack({ids})` 签收后不再提醒（板标记，不产生新回执）。`file`/`wake` 语义不变，默认 `'off'` |
| `roleInstructions` | `{}` | B 档角色注入：`{ "<role>": "<文件路径或文本>" }`（role ∈ `waker\|docs\|hub\|ops`）。目标会话 id 命中注册表 `workers[<role>].sessionId` 时，在注入文本**末尾**追加 `## 角色卡（自动注入 · <role>）` + 内容；值为路径时相对**目标会话 cwd** 解析（读不到只记 `role-card missing` 日志，不报错、不阻断）。默认空对象 = 零行为变化 |
| `maxCoordinatorsPerWorkspace` | `3` | 同一工作区允许同时在线的协调数量上限（1–20）；超过后 claim 返回 409 + 现有列表 |
| `coordinatorLeaseMs` | `600000` | 协调租约（毫秒，60000–3600000）；执行期间按 `/mesh/coordinator/heartbeat` 续期，过期转 stale |
| `coordinatorPendingTtlMs` | `1800000` | 待批准认领的存活时间（毫秒，60000–86400000），过期自动失效 |
| `coordinatorOwnerTokenFile` | 空 | owner 批准令牌文件路径（JSON `{token}` 或纯文本）；配置后空工作区首次 claim 必须带 `ownerToken`，否则首任自动批准（v0 限制，README 有说明） |
| `compactTaskText` | `true` | 启动时把仍内嵌正文的任务行迁移为 `textRef`（内容寻址存 `texts/<sha256>.txt`）；迁移失败不改写任务库 |
| `storageTiers` | `true` | 任务/回执按工作区分层存放（区内 `ws/<slug>/`、跨区 `local/`）；首次启动把旧单文件拆分并保留 `*.legacy.jsonl` |
| `requireNamespacedIds` | `false` | 跨区任务（落 `local/`）的单号建议带命名空间（如 `dsh-mesh/T-123`）；默认只 WARN，设 `true` 时拒绝裸 `T-…` 单号 |
| `logsRetentionDays` | `30` | 日志保留天数：启动时删除 `local/logs/` 与 `ws/*/logs/` 下超期的按天文件（与 `tasksRetentionDays` 对齐） |
| `entryLabel` | `Mesh 信箱` | 信箱入口显示名（侧栏 tooltip、页面标题、设置页跳转文案共用；≤40 字） |

### 信任与权限

| 键 | 默认 | 说明 |
|---|---|---|
| `trust` | `normal` | 本机默认信任档：`strict` / `normal` / `full`（见下节） |
| `trustByPeer` | `{}` | 按发送方覆盖信任档，如 `{"<peer>":"strict"}` |
| `permissionPresetByTrust` | 见下节 | 信任档 → DSH 权限预设的映射 |

**激活矩阵**：

| hubUrl | token | joinCode | 行为 |
|---|---|---|---|
| 无 | 任意 | 任意 | **standalone**：只绑 `listenHost:listenPort`，不发任何网络请求 |
| 有 | 有 | 任意 | 正常启动，`mode` 决定 pull / push / auto |
| 有 | 无 | 有 | **自举**：`/api/bootstrap` → `/api/enroll` → token 写 `tokenFile`(0600) → 继续启动 |
| 有 | 无 | 无 | standalone，且 `lastError="missing token (provide joinCode or tokenFile)"`（不静默退出） |

CA 只记 sha256 前 16 位，token 只记 `fp=<前6位>… len=<n>`；任何日志都不打印密钥。

## 会话身份：任何会话都能自查（0.8.1）

**一个会话是不是本工作区的协调，只认 `~/.dsh/mesh-waker/workspaces.json` 里该工作区的 `coordinator` 字段是否等于自己的 sessionId。** 会话标题、DSH 的 `workspace.json` 标题、`mesh_whoami`（机器身份）**都不是**判据——已有默认会话因工作区标题「mesh · 协调」误判自己是协调。

自查方式（loopback）：

```bash
curl.exe -s "http://127.0.0.1:8795/mesh/session/identity?session=<自己的 sessionId>"
# primary 路由位：{"ok":true,"sessionId":"session-…","cwd":"D:\\…\\public","workspace":"dsh-mesh","routingRole":"primary","isPrimaryRouter":true,"primaryRouterSessionId":"session-…","isCoordinator":true,"coordinatorSessionId":"session-…","role":null}
# worker 会话：{"ok":true,…,"routingRole":"none","isPrimaryRouter":false,"primaryRouterSessionId":"session-…","isCoordinator":false,"coordinatorSessionId":"session-…","role":"waker"}
# 普通会话：  {"ok":true,…,"routingRole":"none","isPrimaryRouter":false,"primaryRouterSessionId":"session-…","isCoordinator":false,"coordinatorSessionId":"session-…","role":null}
# 专项 L1：   {"ok":true,…,"workspace":"dsh-mesh","roleKind":"derived","derived":true,"parent":"session-…","routingRole":"none","isPrimaryRouter":false,"role":null}   ← cwd 在 .wt/<名> 之下
# 查不到时：  {"ok":false,"sessionId":"…","reason":"session not found on this machine"}   ← 不猜、不给默认值
```

- **默认新建的会话不是 primary 路由位**，除非注册表显式登记；`role` **只**来自注册表 `workers[<role>].sessionId`（**不看标题**，标题是显示文本），解析不出为 `null`。
- **`roleKind` 是「哪一层」的唯一拼写**（`primary` / `worker:<role>` / `derived` / `member`），角色行与 `mesh_sessions` 的 `role` 列都走同一个解析器（`lib/role-line.mjs` 的 `roleKindFor()`），因此两边不会给出互相矛盾的答案。
- **专项 L1 = `derived`**：cwd 落在某个**已注册工作区根目录之下**（不是等于；典型 `<repo>/.wt/<名>`，也包括派活 cwd 用过的共享 `.wt`）时，该会话是本工作区的一个**专项 L1**：`workspace` 报**最外层**注册根（wrapper 目录即便自己也被登记成工作区，也不会抢走父层）、`parent` 报该工作区当前 primary（没有则 `unknown`）、`derived:true`。cwd 恰好等于注册根仍是 primary/member 语义；`role` 保留注册表值（专项会话通常为 `null`）。
- 注册 worker 的优先级高于 `derived`、approved 的 primary 又高于 worker：一支按单派生、同时被登记成 worker 的会话仍报 `worker(<role>)`；一个 primary 在自己的工作树里仍报 `primary`。
- **命名（未发布）**：`coordinator` / `isCoordinator` / `coordinatorSessionId` 是**旧名**，语义 = 「primary 路由位」；新代码请用 `routingRole`（`primary` / `member` / `none`）、`isPrimaryRouter`、`primaryRouterSessionId`。旧字段**保留且值不变**，只是 `deprecated alias`，下个主题版本移除；`/mesh/coordinator/*` 端点与注册表字段名本轮不改。
- waker 自己创建的会话（`/mesh/sessions/create`、`mesh_dispatch --create`、收件箱会话等）会在**首个 prompt** 前带一行身份头，之后不再重复：
  `[身份] sessionId=<id> workspace=<slug> routingRole=primary|member|none isPrimaryRouter=true|false primaryRouterSessionId=<id|none>`
- 不经过 waker 的普通用户会话无法自动注入，**请调上面的端点自查**。

### 协调认领（多协调在线，2026-11-10）

默认新建的会话**不会自动**成为协调；必须显式认领并获批：

```bash
# 1) 认领（body: session / slug / channel / ownerToken? / permanent?）
curl.exe -X POST http://127.0.0.1:8795/mesh/coordinator/claim -d '{"session":"<自己的 id>","channel":"chat"}'
#    → {"ok":true,"slug":"dsh-mesh","status":"pending","coordinators":[…]}

# 2) 批准（已批准的协调用 by，或 owner 用 ownerToken）
curl.exe -X POST http://127.0.0.1:8795/mesh/coordinator/approve -d '{"session":"<被批准者>","slug":"dsh-mesh","by":"<已批准的协调 id>"}'
# 3) 拒绝 / 交回 / 续租
curl.exe -X POST http://127.0.0.1:8795/mesh/coordinator/reject  -d '{"session":"<id>","slug":"dsh-mesh","by":"<协调 id>"}'
curl.exe -X POST http://127.0.0.1:8795/mesh/coordinator/release -d '{"session":"<id>","slug":"dsh-mesh"}'
curl.exe -X POST http://127.0.0.1:8795/mesh/coordinator/heartbeat -d '{"session":"<id>","slug":"dsh-mesh"}'
```

- 数据模型：`workspaces.json.<slug>.coordinators[]`（`sessionId / channel / isPrimary / status / permanent / claimedAt / leaseUntil / approvedBy / requestedAt`），`coordinator` 字段始终等于 primary；
- 同一工作区**允许多个协调同时在线**，上限 `maxCoordinatorsPerWorkspace`（默认 3），超出 claim 返回 409 + 现有列表；
- **空工作区 bootstrap**：配置了 `coordinatorOwnerTokenFile` 时必须带 `ownerToken`；未配置时首任自动批准并标记 `approvedBy:"bootstrap"` + 写 WARN 日志（**v0 限制**，后续接 owner 审批）；
- 待批准项 30 分钟 TTL（`coordinatorPendingTtlMs`）；租约过期转 `stale` 并可再次认领；primary 失效时按 `claimedAt` 最早顺位；
- **永久协调**：claim 带 `permanent:true` → 成员上记 `permanent:true` 且 `leaseUntil:null`，不参与租约过期；heartbeat 对 null 保持不变。适合固定 primary（如 L1 综合管理），普通协调仍用有限租约；
  - **`permanent` 由 claim 决定，approve 不会把它变回有限租约**（T-mwmcgl07）。轮换的正常时序是「旧协调仍 approved → 新会话 claim（落在 pending）→ 旧协调 approve」——
    早先 approve 无条件写 `now + coordinatorLeaseMs`，于是每次轮换都把永久申请降级成 10 分钟成员，10 分钟内无人续租就被 `expireCoordinators` 剪掉、`coordinator` 变空、消息回流退役会话。
    现在 approve 按成员的 `permanent` 决定：`permanent:true → leaseUntil:null`，否则仍是有限租约；该字段随注册表持久化（重启后仍在），`coordinatorsView` 也会回显它。
- **不按标题派生**：coordinator 只来自 `coordinators[]`（claim/approve）或旧文件的标量字段；旧标量指向归档/不存在会话时清空，标题只做显示——用户改名不会改变路由位；
- 身份端点据此回答：`isPrimaryRouter` = 在 **approved** 的 `coordinators[]` 中（旧名 `isCoordinator`）；`routingRole` 为 `primary`（approved 且 `isPrimary`）、`member`（approved 非 primary）或 `none`；另返回 `coordinatorStatus`、`isPrimary`、`primaryRouterSessionId`（旧名 `coordinatorSessionId`）。
- 另返回 `roleKind` / `derived` / `parent`（见上「专项 L1 = `derived`」）；对专项会话，`primaryRouterSessionId` 与 `coordinatorSessionId` 指向**父工作区**的 primary。

### 角色卡自动注入（B 档，未发布）

派活正文首行的「角色卡：先读 `.worklog/roles/<role>.md`」靠人写，漏写就失效。配置 `roleInstructions` 后，waker 在 `/mesh/inject`、`mesh_dispatch` 与 `/mesh/sessions/create` 构建 prompt 时，按**工作区注册表** `workers[<role>].sessionId` 反查目标会话的 role（**不看标题**；标题可被用户改名），并把对应角色卡**追加到末尾**：

```text
…原任务正文…

## 角色卡（自动注入 · docs）
<.worklog/roles/docs.md 的内容>
```

- 值为路径时相对**目标会话 cwd** 解析（worker 的 cwd 就是仓库，`.worklog/roles/docs.md` 直接命中）；读不到记 `role-card missing role=… path=…`，**不报错、不阻断投递**。
- 成功记 `role-card injected role=… session=… source=registry slug=… chars=…`；未配置、目标未登记为 worker、或内容为空时 prompt **逐字不变**（默认 `{}` 零行为变化）。
- 角色卡永远**排在最后**：前面是 `[角色]` 行、任务头、正文。

### `[角色]` 行覆盖所有投递路径（未发布）

注入正文第一行的 `[角色]` 行（`lib/role-line.mjs`）曾经只覆盖 `mesh_dispatch` 与 `POST /mesh/inject` 两条路径，其余投递点（轮换提醒、task digest、receipt digest、回执通知、wake、会话创建首 prompt、绑定补投、跨机任务投递）都是裸文本。后果不是少一行提示：协调会话收到一条没有角色行的 `[轮换提醒]` 后，当场用 `wait_agent` 等回执（它只接收本会话自己派生的 subagent 输入），把回合耗在等一个永远不会在本回合到达的东西上。

现在是**单一投递入口**：

| 层 | 谁 | 规矩 |
|---|---|---|
| 传输 | `promptWithResume(sessionId, content, mode)` | 只允许被 `deliverText()` 调用（唯一例外见下） |
| 投递 | `deliverText(sessionId, text, { parts, cwd, roleCardText, mode })` | 拼 `roleLineFor()` 的 `[角色]` 行（多段 content 时拼在第一个 text part 之前），再交给传输 |
| 子系统 | `lib/*.mjs`（如 `receipt-flow.mjs`） | 通过 `deps.deliverText` 投递，**不认识**传输层名字 |

- **唯一豁免**：工作区锁释放后的补投（`flushWaitingTasks`）。那段文本在挂起时已由 `composeTaskText()` 拼好 `[角色]` 行，再走 `deliverText()` 会多出一行；豁免在 `test/role-line-coverage.test.mjs` 的 `TRANSPORT_WHITELIST` 里带理由登记。
- **机械校验**：`test/role-line-coverage.test.mjs` 扫 `plugins/mesh-waker/index.js` 源码，任何不在 `deliverText` 内、又不在白名单里的 `promptWithResume(` 调用都会**让测试变红**；白名单里过期的条目同样变红（避免死豁免遮住下一条裸调用）。`lib/*.mjs` 里出现传输层名字同样变红。
- **实跑校验**：同一测试文件驱动真实路径（`mesh_dispatch`、digest、轮换提醒、会话创建），断言**投递出去的正文以 `[角色] ` 开头**。
- **四个分支，顺序固定**：`primary` → `worker(<role>)` → `derived` → `member`。`derived` 是专项 L1：正文写 `[角色] workspace=<slug> role=derived（专项 L1：本单的预处理/派单/验收归你，交付物与回执回父会话；未经 brief 允许不要再派单）。` —— 它既不是 worker（那不是它的注册角色），也不是 member（它会预处理/派单/验收自己这一单）；把它叫成 member 正是「兄弟 L1 把专项会话当执行会话使唤」的来源。
- **为什么不是「记得加」**：这个保证曾经是一句记忆，而记忆是错的。现在它是「传输层只有一个调用者」这个结构性质 —— 新投递点想绕过它，不是忘记一行文案，而是必须改掉一个会让测试变红的调用。
- 工作区解析不出来时仍返回空串（记 `role-line skipped … reason=…`），正文逐字不变：一行装饰文案不该有能力阻断投递。

### 通知类正文末尾的「不要 wait_agent」（未发布）

轮换提醒、task digest、receipt digest 的正文末尾统一补一句常量 `WAIT_AGENT_HINT`（`lib/role-line.mjs`）：

```text
回执/后续会以新回合进来；不要用 wait_agent 等它（它只等本会话自己派生的 subagent）。
```

判据与投递时机**未变**（轮换冷却、digest 退避、签收标记都照旧），只是把「回执不在本回合」写进了正文末尾 —— 与 `[角色]` 行里 primary 那句是同一件事，因为通知的读者可能是 worker 或 member，也可能从没派过单。

### 两套签收标记（T-476，未发布）

一个任务有两个读者，签收因此有两个标记，互不影响：

| 字段 | 谁写 | 作用 |
|---|---|---|
| `ackedAt` / `ackBy` | 执行会话（target session） | 表示「这条派单通知我看过了」，停掉 task digest 的提醒 |
| `receiptAckedAt` / `receiptAckBy` | 派单方（requester） | 表示「这条回执我看过了」，停掉 receipt digest 的提醒 |

`mesh_ack` 按调用方自动选边：调用方是 target 就写 `ackedAt`，是 `receiptDigestSessionId` 就写 `receiptAckedAt`（两者都满足时两个都写）。历史上 worker 签收自己的任务会把派单方的回执通知一起取消（实测丢 3 条），现在不会了——老数据按 `ackBy === receiptDigestSessionId` 兼容读取。


### digest 投递的可观测性（未发布）

**defer 之后怎么补投（T-476）**：idle 触发撞上回合中时不再只留一条 `deferred` 日志干等 `turn/end` —— 同一次 defer 会**重排**该会话的 idle 定时器（延迟翻倍、上限 60s、最多 6 次），因此长回合结束后也会自己再试；`turn/end` 到达时另有快路径立即尝试。两条都不成立（事件丢失或长会话无 idle）时，`digestNotifyWarnMs` / `receiptNotifyWarnMs` 到点会记 WARN 并**直接补投一次**。每次 `turn/end` 到达还会记一行限流诊断 `turn-end seen session=… turn=…`（每会话每分钟最多 1 行），用来一眼确认事件链没断。

- 任务行与 `GET /mesh/tasks/<id>` 已带 `notifiedAt` / `notifyCount`：`notifiedAt=null` 表示**还没通知过**（不是「在排队」），`notifiedAt` 有值表示已投过 digest、等 worker 签收（`ackedAt`）。
- 静默返回现在都有日志：`digest deferred session=… reason=turn-open`（idle 触发撞上回合中，改由 `turn/end` 补投）、`digest skipped … reason=in-flight`（同会话已有在飞 digest）、`digest not-notified …`（超过 `digestNotifyWarnMs` 仍未投出，WARN + 重排一次）。
- digest 任务正文从不注入（只落 `texts/`），所以 `mesh_cancel` 无需「撤回正文」；非 digest 的 queue 投递一旦 prompt 进了宿主队列，cancel 只能停 turn、不能撤回已入队文本（已知限制）。

### digest 不重复排队：排队 ≠ 已送达（未发布）

`queue` 模式的 digest 只是被**追加到宿主队列**，要到当前回合结束才真正变成一个回合。此前记账只按 `notifyCount < 2` 判断候选，注入返回就 `notifyCount+1`，于是「已排队、还没被读到」与「已送达」在账本上不可区分：退避重试、`turn/end` 快路径、watchdog 的 last-resort 任何一条到期，都会把同一批任务再拼一次。实测（虾酱 `session-cf796d04`）：15:45 排入一条，16:03 同一任务又被排一次（`notifyCount` 1→2），GUI 里出现两条排队消息。

现在注入时把该批 `taskIds` 记进插件内存（`lib/digest-queue.mjs`，每会话每类保留最近 `DIGEST_QUEUE_CAP` 批）：

- **候选筛选排除「未消费」批次**：`digestCandidates()` / `receiptDigestCandidates()` 接受 `unconsumedIds`，只要任务在这批里就**不**再进 digest —— 退避重试与 watchdog last-resort 走同一筛选，所以没有任何一条路径能造出副本；没有可投的新任务时不生成 digest。
- **消费判定**：该会话出现 `turn/start`（时间晚于该批注入时刻）→ 这批被那一回合承载、标记已消费。`queue` 模式必然开新回合，所以**正在跑的回合不算消费**；注入途中宿主就开了回合（T-470 那类竞争）也算已消费，不会卡到永远。
- **已消费但未签收**：仍按 `MAX_NOTIFY=2` 允许一次提醒，但文案带 `[REMINDER]` 且多一行「重提：…不是新任务」（receipt 侧同样处理），避免看起来像同一内容的第二条队列消息。
- 日志：`digest-queue queued session=… kind=task|receipt ids=… turn=…`（入队）、`digest-queue consumed … waited=…ms`（被回合承载）、`digest-queue expired … waited=…ms`（超过 `DIGEST_QUEUE_STALE_MS` 仍无人消费，释放 id）、`digest skipped … reason=queued-unconsumed ids=…`（因为还在队列里而不重发）。
- **过期释放**：一批超过 `DIGEST_QUEUE_STALE_MS`（60 分钟）仍没有 `turn/start`（排队消息被删、宿主丢弃）就**不再占着**这些 id —— 否则「等待消费」会变成「永远不再提醒」，比重复更糟。代价是最坏多一次提醒（仍带 `[REMINDER]`，且 `MAX_NOTIFY=2` 封顶）。
- **已知边界**：这份台账只在进程内存里（它描述的是「本宿主队列里还有什么」）。插件重启后，重启前已入队的批次不再被追踪，其 id 会按退避重新变成候选——但没有 `turn/start` 就不会有第二个副本进队列，最坏是多一次提醒。

## 信任与权限

**信任档只在本机设置，中枢与对端都不能提升它**（代码注释原话：a remote message can never turn this machine into an unapproved execution surface）。远端能做的只有：在本机允许的档位内发消息。

| 档位 | 被远程唤醒的这一轮允许做什么 |
|---|---|
| `strict` | 只读：只读取、只回复；不写文件、不执行命令、不装东西。要动手的事写进回信请人批准 |
| `normal`（默认） | 能直接办的就办；写文件/装插件/改系统/提权这类先申请批准 |
| `full` | 按完全信任执行，不停下来征求批准；只有不可逆操作才先确认 |

- `trustByPeer` 按发送方覆盖默认档（存 `<tokenFile 目录>/trust.json`，或用 `POST /mesh/trust` 修改，**仅 loopback**）；
- `permissionPresetByTrust` 把信任档映射到 DSH 权限预设，默认 `strict → read-only`、`normal → workspace-write`、`full → danger-full-access`；只有宿主的预设名不同或你想让某档更保守时才需要改；
- `normal`/`strict` 下的「申请批准」走审批桥（`approvalBridge`，fail-closed、超时按拒绝），不是聊天问答；审批桥没启用时，危险操作会停在本机提示上等人处理。

## 任务回执（0.5.1）

`/mesh/inject` 可以带 `meta.taskId`（不污染正文）：插件在该会话的回合结束时写**恰好一条**回执，一个 taskId 只结算一次；配合 `dsh-mesh-dispatch` 使用：

```bash
npx dsh-mesh-dispatch --target "<session-id>" --file task.txt --task T-20261029-hub
npx dsh-mesh-dispatch --target "<session-id>" --file task.txt --task --receipt queue
```

> `--title` 已移除：标题只做显示，派活只认 session id（或 `--role` / `--coordinator` 这类注册表寻址）。

`--task` 不带值时自动生成 `T-<base36 时间戳>`；`--receipt` 可覆盖全局默认（并隐含开启 task）。

| 键 | 默认 | 说明 |
|---|---|---|
| `receiptMode` | `queue` | **默认 `queue`（T-483）**：不传 `receipt` 的派单，回执会投给派单方（开启 `receiptDigest` 时走合并通知）。`file` 改为**显式 opt-in**：只写 JSONL、不通知（脚本里写死 `--receipt file` 的仍安静）；`wake` 额外唤醒（需 `wakeSecret`，否则降级 queue 并记 WARN） |
| `receiptFile` | `~/.dsh/mesh-waker/receipts.jsonl` | 追加写，一行一条 JSON（0600） |
| `receiptTo` | 空 | 兜底回执会话（**只认 session id**，标题不是地址）；为空则不兜底，只写文件 |
| `receiptSummaryChars` | `300` | 摘要按**码点**截断，不会切出半个字符 |
| `receiptStallMs` | `600000` | 注入后这么久仍无 `turn/start`，判 `not-started` |
| `startedClaimWindowMs` | `30000` | `baselineTurn=null`（注入时还没有回合信息）时，`turn/start` 距注入不超过此窗口才认领 `started`；超窗保持 pending（不造进度） |
| `receiptNoticeSummary` | `false` | 注入的回执通知是否附带摘要正文。默认只发状态行（回执是完成信号，不是信件）；`error`/`lost` 始终附一行 `reasonDetail`（≤120 字）供处置；摘要仍写入 `receipts.jsonl`、面板与任务 API 可查 |
| `receiptSummary`（单次） | `false` | 派活时按单索要摘要：`mesh_dispatch` 参数 / `/mesh/inject` 的 `meta.receiptSummary` / CLI `--receipt-summary`；batch 任一成员 opt-in 即整批带摘要（body 上限 min(`maxInlineBytes`, 8 KiB)） |

回执字段：`taskId / sessionId / turn / status / reasonKind / reasonDetail / injectedAt / endedAt / durationMs / summary / receiptMode / baselineTurn / settledTurn / injectedDuringTurn`（声明式结算另可带 `answer` / `answerChars` / `answerTruncated`，T-487 咨询答复）；派活时另可带 `git`（结算时刻快照 `{cwd, branch, head, dirty}`，非 git 工作区为 `null`）、`artifacts`（派生产物清单，见上）与 `warnings`（例如 `expectBranch` 不一致）；`mesh_dispatch` 的**返回体**带派发时刻的 `git` 快照与 `warnings`，便于在任务开跑前就发现分支不对。`status` ∈ `completed | aborted | blocked | error | max-tokens | interrupted | forked | not-started`；`reasonDetail` 放 `error.code` 或 abort 原因。`baselineTurn`/`settledTurn` 是结算诊断：`queue` 注入发生在回合进行中时 `baselineTurn` 等于该回合，只有更晚回合的 `turn/end` 才会结算（`settledTurn > baselineTurn`），`steer` 则同一回合即可。注入给接收方的通知首行是 `[RECEIPT] <taskId> <status> <durationMs>ms`；**0.7.28 起默认只有这一行**（摘要留在文件/面板/API，避免回执被当成回信对刷）。`status ∈ {error, lost}` 时附一行 `reasonDetail`（≤120 字）。**要摘要有两个开关（0.8.1 起）**：全局配置 `receiptNoticeSummary: true`，或单次派活 `receiptSummary: true`（工具参数 / `meta.receiptSummary` / CLI `--receipt-summary`）——后者让跨工作区的派活方不必改对端配置也能索要摘要。批次聚合通知同样尊重这两个开关：任一成员 opt-in 即整批带摘要，成员摘要缩进两格、失败项仍带 `← 失败`；**批次 body 总长上限 = min(`maxInlineBytes`, 8 KiB)**，超限按顺序截断并在末尾追加 `…（摘要已截断，详见 GET /mesh/tasks/<id>）`；单条摘要与批次成员摘要都按 `receiptSummaryChars`（默认 300）截断。**取详情的三条现成途径**：`GET /mesh/tasks/<id>` 的 `receiptSummary`、`receipts.jsonl` 的 `summary`（批次记录在 `tasks[].summary`）、面板「派活任务」右栏。

**回执投递给谁（0.7.7 / 0.7.24 收紧 / T-mwwdyc7i 改判据 / T-MXB81Y0Q 定继任规则）**：优先投给**派活方**（requester），且以投递时刻的事实为准——

1. requester 仍是本机会话且**未归档** → 投它（现状不变）；
2. requester **已归档/已删除** → 查它所属工作区（`workspaces.json` 的 cwd 匹配，取不到时按任务行所在工作区）的 `.worklog/team.json`：同一成员（`sessions[]` 里确实含该 requester id）的**唯一** `active` 会话即继任会话，投给它，日志写 `receipt rerouted task=… requester=… → successor=… member=…`；
3. 没有 `team.json`、requester 不在任何成员名下、或该成员有多个 `active`（多命中）→ **不猜**：回执只留文件，`/mesh/status.lastError` 写明 `taskId + requester + 原因`，`mesh_dispatch` 的返回值用 `receiptNotice` 当场说明；
4. **不投给「当前 primary 路由位」碰运气**：路由位解决接活，不解决回执归属。

`receiptTo` 只兜底「从未解析出 requester」的老路径（例如历史行里 requester 是标题/标签）；file 模式始终只写文件。`mesh_dispatch` 在可判定「本次不会有通知」时（file 模式，或 requester 已归档且无继任）返回 `receiptNotice`，一句话说明并指向 `mesh_tasks` / `receipts.jsonl`。file 模式也会在 waker 日志留一行 `receipt <id> <status> → file only (requester=有/无, receiptTo=有/无)`。

**磁盘行只有 `requester`，没有 `requesterSessionId`**（T-mwxx12b8）：这是两种形状，别混。内存任务对象（`pendingTasks`，由 `registerPendingTask` 构造）带 `requesterSessionId`；磁盘任务行从来只有 `requester`（实测本机 766 行、750 有 `requester`、**0** 有 `requesterSessionId`）。所以任何拿**行**投递回执的地方都必须 `resolveRequesterSessionId(row.requester)`（**只把 `requester` 当 session id 解析**，解析不到返回 `null` 不抛），照 `routeForSessions()` 的用法。曾经 `settleRowByDeclaration()` 读 `updated.requesterSessionId` 恒为 null，导致回执跳过 digest、落到 `config.receiptTo`——虾酱 3 条完工回执全部投给了一个不相干的历史会话。

requester 缺失时按**目标会话的 cwd** 推断，只有一个判据（owner 2026-12-05 之后不再有标题兜底）：

1. **注册表真源**：`workspaces.json` 里该 cwd 条目的 `coordinators[]`，取 `status=approved` 且（`permanent=true` 或 `leaseUntil > now`）的成员。恰好一个 → 用它，日志 `requester inferred from workspace: <title> (<id>) source=registry why=primary|sole-approved|legacy-scalar`；**多个都合格或一个都没有 → 不猜**，保持 `ambiguous` + file-only（`source=registry why=multiple-primaries|no-primary`）。活跃时间从不用来挑赢家。
2. 注册表没有活认领 → **如实返回 `none`**：回执只落文件并记 `receipt … lost/completed → file only (requester=无 …)`。**不会**退化成「找标题像协调者的会话」——那条路径已删除。

**为什么**：标题是用户随时可改的显示文本，不是身份。`.worklog/WORKLOG.md:594`（2026-11-19）记过一次同类事故（`coord-scope` 按标题选会话，改名后恒报 0 越界），当时只修了那一个脚本；4 天后同一个正则在这里发作——旧会话 `session-7fa21aa4`（标题 `mesh · 协调`、未归档）成了仓库根下唯一「协调」标题会话，所有未署名回执全推给它。**2026-12-05 的结论是把它根除**：标题不再参与寻址与任何判断，于是「退化路径」本身被删除，不再需要靠 WARN 提醒它的存在。门禁 `scripts/check-no-title-identity.mjs` 保留：把标题变成判断的调用点必须在**调用行本身或紧邻上一行**写 `// title-identity-allowed: <理由>`，否则 CI 红。

判据是**行级**的（T-mwwfvvzw 返工）：定义行与 `export { … }` 列表自动放行，其余调用点没有就近理由就红——**没有**文件级豁免，也**不**再「函数体内任意位置出现 fallback 就放行」（首版正是这两条导致 `index.js` 从未被扫描、三种插针全部漏报）。行号漂移会红，逼人维护。门禁自带 11 例测试 `test/check-no-title-identity.test.mjs`。

`roles` 与 `GET /mesh/session/identity` 的 `role` 只来自注册表：`workers[role].sessionId` 是**唯一**来源，`roleSource` 取 `registry` / `registry-ambiguous` / `none`（**没有** `title-fallback`）。条目里手写的 `roles[]` 原样保留；`rolesUnrecognized` 只读兼容、不再写入（没有任何东西能再产生标题片段）。

1. `requester`（`/mesh/inject` 的 body 字段或 `mesh_dispatch` 的工具参数，CLI `--requester` 会带）解析成功且未归档 → 只投给该会话；`mesh_dispatch` 被模型调用时若宿主把调用方 session 传给 handler（`_extra`/第二参数），自动用它；
2. requester 已归档/已删除 → 按上面的继任规则改投同一成员的 active 会话；没有唯一继任 → 只写文件（**不回退 `receiptTo`**，也不猜）；
3. requester 从未解析成功（标题/标签等历史行）→ 记录 `lastError`（`requester not resolved … falling back to receiptTo`）后回退 `receiptTo`；
4. 都没有 → 只写文件，`lastError` 说明原因。

batch 聚合通知（以及 batch alert）投给该 batch 的**第一个 requester**；batch 内混有多个 requester 时，其余记日志与回执行（`batch … mixed requesters`）。`/mesh/status` 的 `pendingTaskList` 每行带 `requester`/`requesterSessionId`、`injectedAtTurn`/`sameTurnInjected`/`baselineTurn`，`lastReceipt.deliveredTo` 是实际投到的会话 id。

**同一轮内注入多个任务（0.7.9 收紧）**：`queue` 任务的 prompt 各占一个后续回合，所以同一开放轮内先后注入的第二个任务会等到更晚的一轮（`baselineTurn` 按同轮队列位次+1），**不会被第一个任务的 `turn/end` 带走**；位次判断不确定时宁可保持 pending（等 `receiptStallMs` 报 `not-started`），也不发假回执。`steer` 仍按插入当前轮处理。

> 回执只走**本机** inject，绝不推到 hub；`receiptTo` 解析不到时只写文件并置 `lastError`，不会去打扰别的会话。日志与回执里没有 token、密钥。

## 任务库（0.7.11）

派活的任务正文与生命周期会落盘，事后可查「这单到底要求了什么」，也能把 task → 回执 → 目标会话串起来。

**存储**（`~/.dsh/mesh-waker/`，0600）——任务与回执按「派活两端的最低公共祖先」分层（详见仓库 `.worklog/docs-internal/storage-tiers.md`）：

- `workspaces.json`：本机工作区注册表 `{machine, workspaces: {slug: {cwd, coordinator, coordinatorStale?, roles, slug?}}}`；首次启动按会话索引的 cwd 自动生成，已存在时只增补新 cwd，**不覆盖人工修改**（`GET /mesh/workspaces` 只读查看）。slug 取 cwd 目录名，`public / src / dist / app / main / build` 这类泛化名改用父目录（`…\dsh-mesh\public` → `dsh-mesh`），人工写入 `"slug": "xxx"` 优先且重启不改；`coordinator` 取该 cwd 下「· 协调 / · coordinator」会话（允许编号，如「协调 2」「coordinator-3」）中**最近活跃**的一个，超过 7 天标 `coordinatorStale: true` 并 WARN；只含 `*-selftest-* / test-* / *-test` 会话且从无任务记录的临时工作区不进注册表（已有条目与空 `ws/` 目录会被收敛清理）。启动会做一次幂等收敛：同一 realpath 去重、同 slug 合并、旧 slug 的 `ws/` 目录迁移，日志 `workspaces: converged merged=<n> ephemeral=<n> reslugged=<n>`；无变化时标 `(no changes)`；
- 区内任务/回执写 `ws/<slug>/tasks.jsonl` 与 `ws/<slug>/receipts.jsonl`；同机跨区写 `local/tasks.jsonl` 与 `local/receipts.jsonl`；记录带 `scope`（`workspace`/`machine`）、`origin`、跨区时的 `peers`，无法判定归属时进 `local/` 并标 `scopeUncertain: true`；
- 旧版单文件 `tasks.jsonl` / `receipts.jsonl` 在 `storageTiers` 为 true 时首次启动自动拆分（先写临时文件再原子替换），完成后改名为 `*.legacy.jsonl` 保留；中途失败不改动旧文件。`storageTiers: false` 可关闭分层，`compactTaskText: false` 可关闭正文迁移；
- `tasks.jsonl` 字段：`taskId / batchId / thread / requester / targetSessionId / targetTitle / subject（正文首行 ≤120 字）/ textBytes / textRef / createdAt / deadlineMs / status / startedAt / settledAt / durationMs / receiptMode / receiptRef / receiptSummary / refs[] / reusedId? / scope / origin / peers? / workspace?`（`reusedId: true` 表示同一 taskId 在 24 小时内重复注册；`receiptMode` 是投递时实际生效的回执模式，重启补发 `lost` 时据此通知等待方）；
- 正文按内容寻址存 `texts/<sha256>.txt`（0600，相同正文只写一次，不分层），jsonl 只记 `textRef: "sha256:…"`；旧行若仍内嵌 `text`（或旧版 `tasks/<taskId>.md`），启动时会一次性迁移（迁移失败不修改 jsonl）；
- **保留策略**：`tasksRetentionDays`（默认 30 天）与 `tasksMaxRows`（默认 5000 条），启动时对**所有层合并后**按「超龄或超量」裁最旧的，并压实各层文件（被裁任务的正文文件一并清理）；
- **读取聚合**：`GET /mesh/tasks`、`GET /mesh/batches`、`/mesh/status.pendingTaskList` 与面板都读取「`local/` + 全部 `ws/*/`」的聚合结果，对外行为不变；按 id 查找时先本工作区、再 `local/`，都没有就明确说不存在；
- **正文隐私**：日志只打 `textBytes` 与 `subject`，**从不打印正文**；列表 API 默认不含正文，只有详情 API（或 `?include=text`）经解析器返回全文。
- **日志分层（0.7.31，与任务同构）**：全局事件（启动、注册、同步、无归属错误）进 `local/logs/YYYY-MM-DD.log`；某工作区会话/任务的事件进 `ws/<slug>/logs/YYYY-MM-DD.log`。文件按**本地日期**每天一个（跨零点自动换文件），单文件超 `logMaxBytes` 时追加序号 `YYYY-MM-DD-2.log`；启动时按 `logsRetentionDays`（默认 30）清理过期按天文件；旧 `waker.log` 不逐行拆分，直接保留为 `local/logs/legacy-waker.log`。`registered …` / `history sync …` 两类固定心跳只在内容变化时立即记，未变化时每小时记一次 `(unchanged, <n> repeats)`；其它事件照常逐条记录。排查用只读 `GET /mesh/logs?day=&scope=all|local|<slug>&tail=N` 拿跨层合并视图（每条带 `file`/`scope`）。

**API**（仅本机 loopback）：

| 端点 | 用途 |
|---|---|
| `GET /mesh/sessions/:id` | **只读**会话存活探针（T-488）：`{id, title, cwd, workspace, archived, live, turnOpen, turn, lastActivityAt, lastTurnStartedAt, pendingTaskCount}`。`turnOpen` 直接读 liveness 账本（不经过 `livenessFor`，**查询不会创建/改变任何状态**）；`turn` = 开着的回合号，否则最近一次 `turn/start` 的回合号；`lastActivityAt` = 最近 `session/event` 时间戳（`last_active` 仍是文件 mtime，两者不同）；`pendingTaskCount` 是**数量**（该会话名下未结算任务数）。未知 id → **404**，body 带 `error: session not found: <id>`（不返回 200 空对象） |
| `GET /mesh/sessions` | 列表每条新增 `turnOpen` 与 `lastActivityAt`（T-488）；`last_active` 保持旧语义不变 |
| `GET /mesh/tasks?status=&session=&batch=&limit=&offset=&include=text` | 列表（跨层聚合，默认不含正文；`include=text` 时每条附 `text`（经 `textRef`/旧 `text` 解析）；默认 `limit=50`、`createdAt` 倒序、返回 `total`；`session` 同时匹配目标会话与 requester） |
| `GET /mesh/tasks/:id` | 详情：全文 + 回执摘要（`receiptSummary`/`receiptRef`）+ 目标会话 `{sessionId, title, live}` |
| `DELETE /mesh/tasks/:id` | 取消：**先停 turn 再结算**（回执 `aborted`，行状态 `cancelled`）；已 settled/stalled 返回 **409**，历史不改写 |
| `POST /mesh/cancel` | 体 `{task?, session?, reason?}`：按 task 或 session（id/精确标题/唯一子串）取消，**只停 turn、不删会话**；等到 turn 关闭（≤`cancelWaitMs`）后把仍 pending 的任务结算为 `aborted`（`reasonDetail: cancelled by <by>[: reason]`）并投递回执；无 task 且无 open turn → **409 nothing to cancel**；未知 task → **404**；task 与 session 指向不同会话 → **400**。返回 `{ok, action, taskId, sessionId, by, turnWasOpen, turnStopped, sessionLive, taskStatus, receipt?}`；`dryRun:true` 时**只读**：返回 `{dryRun:true, turnWasOpen, turn, sessionLive, taskStatus}`，**不 cancel、不停回合、不写回执、不改任务行**（查询「它在跑吗」不应变成「把它停掉」，T-488） |
| `mesh_cancel`（工具） | 同 `POST /mesh/cancel`，`by` 取调用会话（拿不到报错不猜）；**停 turn 不等于删会话**（删会话用 `/mesh/sessions/delete`）；`dryRun:true` 零副作用（只报 `turnWasOpen`/`turn`/`sessionLive`/`taskStatus`） |
| `POST /mesh/workspace/lock` | 体 `{workspace?, sessionId?, ttlMs?, reason?}`：按 workspace（slug 或 cwd）取 advisory 锁；被他人持有 → **409** + `holder`（含 `ownerSessionId`/`expiresAt`）；同会话重复取锁 → 幂等续期（`renewed:true`） |
| `POST /mesh/workspace/unlock` | 体 `{workspace?, sessionId?}`：只有持有人能释放（他人 → 409）；返回 `{released, lock?}` |
| `GET /mesh/workspace/lock?workspace=` | 当前锁（无锁 `lock:null`）；`GET /mesh/workspaces` 每条也带 `lock` |
| `mesh_lock`（工具） | `{action:"acquire"\|"release"\|"status", workspace?, ttlMs?, reason?}`；`ownerSessionId` 取调用会话（拿不到报错不猜），`workspace` 省略时按调用会话 cwd 解析，解析不到列出候选 |
| `mesh_tasks`（工具） | `{session?, include?:'meta'\|'text', status?:'unacked'\|'all', limit?}`：列发给调用方会话（或显式 `session`）的任务；默认只列 `ackedAt` 为空且未 settled 的；`include:'text'` 带正文，正文文件缺失时该条 `textMissing:true` 不报错；输出 `count` / `unackedCount` 与列表同源 |
| `mesh_tasks`（工具） | `{session?, include?:'meta'\|'text', status?:'unacked'\|'all', limit?}`：列发给调用方会话（或显式 `session`）的任务；默认 `unacked` = `ackedAt` 为空且未关闭——包含进行中的任务**和已 settled 但回执未签收的任务**（`receiptDigest`），每条带 `receiptStatus`/`settledAt`/`acked`；`include:'text'` 带正文，正文文件缺失时该条 `textMissing:true` 不报错；输出 `count` / `unackedCount` 与列表同源 |
| `mesh_ack`（工具） | `{ids: string[], force?: boolean}`：批量签收（≤50），只写任务行 `ackedAt`/`ackBy`——**不产生回执、不注入、不等待**；返回 `{acked, skipped:[{id, reason}]}`（`not-found`/`not-mine`/`already-acked`/`settled`）。默认只能签收自己会话的任务，`force:true` 供协调代签（会让 worker 不再被提醒）。**签收 ≠ 完成**，任务仍需 `mesh_complete`；`dismissClaim:true` 是另一件事——**派单方**显式停掉该任务的 claim 看门狗（返回 `{dismissed, skipped}`，目标会话自 dismiss 会被拒 `dismiss-is-requester-side`） |
| `mesh_sessions`（工具） | `{workspace?, live?, includeArchived?, limit?}`：列**本机**会话，与 `GET /mesh/sessions` 同一数据源（`listLocalSessions()`），**不走 hub、不返回远端 agent**；每行 `sessionId`/`title`/`cwd`/`workspace`/`workspaceSlug`/`role`/`live`/`turnOpen`/`archived`/`lastActivityAt`；`role` 是层（`primary` / `worker:<role>` / `derived` / `member`，与身份端点/角色行同一个解析器；解析不出按 `member` 显示并记日志，不让一列展示值拖垮列表）；`workspace` 收注册表 slug、绝对 cwd 或 `workspace` 字段里的存储目录名；默认不含归档、按最后活动倒序；`limit` 默认 50（夹取 1–200），`total` 是过滤后总数、`count` 是返回行数；**无匹配时返回 `note`**，明说「本机没有匹配的会话」——空数组只代表本次查询无结果，不代表本机没有别的会话。探针抛错时**报错而不返回空列表**（「查不到」不能变成「不存在」） |
| `GET /mesh/workspaces` | 本机工作区注册表（只读）：`{machine, count, workspaces}`；每条带 `cwdExists`（`true`/`false`；UNC 或无法判定时为 `null`，并附 `cwdExistsReason`，见 T-mws1zens）与 `lock` |
| `POST /mesh/workspaces/prune` | 体 `{apply?, force?}`（loopback）：清掉 `cwd` 已不存在的僵尸工作区。**默认 dry-run**，返回 `{dryRun:true, stale:[{slug,cwd,reason,workerCount,workers,coordinatorCount,coordinators}], skipped:[…], removed:[]}`；`{apply:true}` 才写，写前备份 `workspaces.json.bak-prune-<yyyyMMdd-HHmmss>`。保守判据：UNC 路径 `skipped: unc`、`ephemeral` 条目跳过、有 workers/coordinators 成员的默认不删（`skipped: has-members`，要 `force:true`）；只删注册表条目，`ws/<slug>/` 下的任务与回执**不删**。 |
| `GET /mesh/threads` | 线程列表：`{ thread, targetSessionId, targetTitle, count, lastTaskId, updatedAt, taskIds[] }`（`taskIds` 从任务库派生，按 createdAt 升序） |

**取消（0.8.1）：停 turn，不删会话**——`POST /mesh/cancel` 与 `mesh_cancel({task})` 会先调 `sessionController.cancel` 停掉该会话当前 turn，再等 `cancelWaitMs`（默认 5s）确认 turn 关闭；仍未结算的任务立即写 `aborted` 回执（`reasonDetail` 带 `cancelled by <by>`）并投给 requester。面板「取消任务」按钮走同一条路径，note 里显示「turn 已停，会话仍在 / turn 未在 5s 内关闭」这类真实结果，不再无条件「已取消」。**停止 turn ≠ 删除/归档会话**：会话仍在，可以继续接下一单；要删会话请用 `/mesh/sessions/delete`。

**来源回退（未发布）**：`/mesh/inject` 未传 `requester` 时按 `draft.callerSession || draft.origin || draft.workspace` 回退，表头显示 `FROM unknown(<来源>)`；CLI `mesh-dispatch` 未传 `--requester` 时默认取环境变量 `DSH_SESSION_ID`（显式值优先，回退时在 stderr 提示），都不存在才保留裸 `unknown`。

**线程（0.7.21）**：派活可带 `thread`（≤128 字节）把后续补丁归到同一线索。绑定写在 `~/.dsh/mesh-waker/threads.json`（0600，只在成功投递后更新）：`{ "TH-1": { targetSessionId, targetTitle, lastTaskId, count, updatedAt } }`。之后 `mesh_dispatch({ thread, text })` **可省略 `target`**，按绑定投递；未知 thread 直接报错并列出已知项（不猜、不回落到默认会话）；显式传 `target` 时以 target 为准并**改绑**该线程（日志 `thread TH-x rebound: old -> new`）。回执仍按 `requester` 返回派活方。

**回执同样合并**：`receiptDigest:'on'` 时 `queue` 回执不再逐条注入——requester 空闲（`digestIdleDebounceMs` 防抖）或 `turn/end` 后收到一条 `[RECEIPT-DIGEST]`，`mesh_ack` 签收后停止提醒；`file`/`wake` 不变。

**任务 digest 与签收（未发布，owner 2026-11-14 定）**：`digestDelivery:'on'` 时派单**不再直接注入正文**，只登记到任务板；会话 `turn/end` 之后注入一条 `[TASK-DIGEST] N 条待办（未签收）` 摘要（每行 `- <taskId> <标题>`，末尾提示用 `mesh_tasks({include:'text'})` 取正文、`mesh_ack({ids})` 签收），同一会话同时只有一条在飞 digest，重提醒退避 10/30 分钟且最多 2 次。digest **只改变 `queue` 排队行为**：`mode:'steer'`（明确要求立刻打断）仍然直接注入正文，且 steer 任务不会被列进 digest；**空闲会话不需要等下一个 turn**——落板后 `digestIdleDebounceMs`（默认 3s）到点且会话空闲就注入，多条会在窗口内合并成一条。**签收只是板标记**：不产生回执、不注入、不唤醒，也不改变任务生命周期；digest 模式的任务只能由 `mesh_complete` 结算（不做 observed 结算）。默认 `'off'`，与旧行为逐字一致。

**目标 cwd 已不存在时的派活（未发布，T-mws1zens）**：`git worktree remove` 不会删会话记录，于是「会话还 live、目录已经没了」是常态。派活前会先校验目标 cwd：本地绝对路径不存在 → `mesh_dispatch` 抛错、`/mesh/inject` 返回 **409**（body 带 `details:{sessionId,cwd,reason:"cwd-missing"}`），**不写任务行、不建工作区**；cwd 为空（历史索引缺 cwd）或 UNC 路径无法判定时不拒绝，但响应里带 `warning`/`cwdWarning`，不再静默。`POST /mesh/workspaces/prune` 用来清理已经生成的僵尸工作区（默认 dry-run，UNC/ephemeral/有成员的一律保守跳过）。跨 worktree 派活仍然算跨区（落 `local/`），这条语义没变。

**工作区锁（未发布，owner 2026-11-12 定 B 案）**：同一 workspace 里「会改 git」的任务应当串行。`POST /mesh/workspace/lock`（或 `mesh_lock({action:"acquire"})`）按 workspace 取一把 **advisory 锁**；持锁期间向该 workspace 的派活**照常登记任务与回执，但不投递 prompt**，任务行状态为 `waiting-lock`（等锁不消耗 baselineTurn、不会误判 `not-started`）；锁释放或过期后由 sweeper 自动投递一次。锁被他人持有时 `acquire` 返回 409（带持有人与到期时间），**不抢、不猜**；同会话重复 `acquire` 幂等续期。锁**只在进程内**：重启后 `GET /mesh/workspace/lock` 为空（日志 `workspace locks: cleared on start`）。**边界**：插件不创建 worktree、不切换分支、不跨机同步锁、不阻止任何读操作；`workspaceLockTtlMs` 控制默认 TTL。

**状态流转（0.7.14 起含 `started`，0.7.26 起含 `lost`）**：派活写 `pending` → 目标会话的 `turn/start` 且该 turn 归属此任务时写 `started`（含 `startedAt`；**digest 任务同样如此**，结算仍走 declared-only）→ 结算写 `settled`（补 `settledAt/durationMs/receiptRef/receiptSummary`）；超时未动写 `stalled`（即回执的 `not-started`）；`DELETE` 或批次取消写 `cancelled`；目标 workspace 被他人持锁时写 `waiting-lock`（锁释放后回到 `pending` 并投递，等锁期间不消耗 turn、不触发 `not-started`）。**宿主重启不等于任务死了（T-mwxjfvwn）**：旧行为是「上一进程遗留的 `pending/started`（`settledAt=null`）一律标 `lost` 并补发回执」。那条推理的前提是「本进程内存里没有它」，而 DSH 会话是持久化的——重启后它还在、还能继续干活。`T-MWXHO5U1` 因此被判 `lost`（会话 5 分半后仍在活动），回执里的「resend if still needed」是假话。

现在是**两阶段**：

1. **启动**只判有证据的：会话不存在 / 已归档 → `lost`；**判活只认三条**——`live === true`、`turnOpen === true`、`lastActivityAt > processStartedAt`（**本进程启动之后**仍有活动）→ `defer`（回 `pending`，记 `deferredAt` + `deferredReason: 'session-alive-after-restart'`，**不发回执**）；其余 → **hold**（`deferredReason: 'awaiting-restart-grace'`），不判死。
2. **`restartGraceMs`（默认 5 分钟）之后**再判一次：仍无任何生命迹象才算证据，判 `lost` 并发回执；期间恢复的清掉 deferred 字段留在 `pending`。**两种启动结论都进复查**，否则被 `defer` 的行写一次就再没人看。

> **判活不能用「建单之后有活动」**（T-mwxmcynk 收窄）：`lastActivityAt > row.createdAt` 几乎恒真，且它描述的正是**重启之前**发生的事——恰是重启无法与「任务已死」区分的那类证据。留着它会让所有安静行永久判活、复查路径变成死代码。重启伪造不出来的只有「本进程启动之后的活动」。

探针（`listLocalSessions()`）抛错时**整轮跳过**并 `WARN`，一行都不判。历史误判的 `lost` 行会被有证据地复活：`reasonDetail: 'host restart'` + 会话 `live` + **`lastActivityAt > settledAt`**（被判死之后还活过）→ 回 `pending` + `resurrectedAt`；达不到这个条件的一律不动。取消/停滞可以发生在 `pending` 或 `started`。

**`stalled` 可自愈（L2-20261124-03）**：`stalled` 曾经是单向门——看门狗只写不读，而取消接口把它当终态，于是「已被接单却显示卡住」的行既不会自愈也关不掉。现在 `claimSweep()` 每轮先做一次正向检查：`stalled` 且（`startedAt > 0` 或 `ackedAt > 0`）且**未结算** → 恢复 `pending` 并记 `resumedAt`（日志 `digest task resumed … reason=started|acked`），`stalledAt` 保留为历史；恢复后的行不会再被下一轮标回（`claimState` 把 `stalledAt` 视为「已升级过」）。**已 settled 的 stalled 行是历史，永不改写**（那是真卡住后被人关掉的记录）。

**咨询类任务的答案交付（T-487）**：只回答、不改代码的任务，「产物就是答案」，而 `mesh_complete` 的 `summary` 上限 300 字装不下它。
现在 `mesh_complete` 多了可选 `answer`：

```js
mesh_complete({
  taskId: 'T-xxx', status: 'done',
  summary: '推荐 10809，回退 10818/10808，别用 SP-WB',   // ≤300 字，进通知
  answer: <完整答复全文>,                                  // 进回执 + 任务 API
})
```

- 完整正文写进**回执**（`receipts.jsonl` 的 `answer` 字段，带 `answerChars`），并镜像到任务行，`GET /mesh/tasks/<id>` 的 `task.receiptAnswer` 直接可读；
- 派单方收到的通知仍是「状态行 + 摘要」，**额外一行**指向全文：`完整答复 N 字见 GET /mesh/tasks/<id> 的 receiptAnswer（同 receipts.jsonl）`——不把 KB 级正文塞进一个回合；
- 上限 20000 码点；超出会被截断并在回执里标 `answerTruncated: true`（`answerChars` 仍是原始长度），**绝不静默丢**；
- **不传 `answer` 时行为逐字不变**（回执里没有这三个字段，通知也没有那行提示）——普通工程任务照旧。

**同机回信有三条路，语义不同（T-487 更正）**：

| 做法 | 落在哪 | 后果 |
|---|---|---|
| `mesh_complete({answer})` | **回执通道** | 同一单闭环：派单方收到完成通知 + 指向全文，无需再处理任何东西 → **咨询交付首选** |
| `mesh_dispatch({target: <派单方 session id>})` | **任务板** | 在**派单方板上新生成一条任务**，它得自己 ack/complete，多一轮往返 |
| `mesh_send` | hub 的 agent→agent **跨机**通道 | 同机必然被拒（`refusing to send a message to yourself`，设计使然）——它寻址的是**机器**，不是会话 |

所以「同机没办法回复派单方」是**错的**：`mesh_dispatch` 到派单方 session id 是通的（实测 `check-delivery => INJECTED`）。`mesh_send` 被拒不是缺通道，而是选错了工具。
只是对**咨询**这类「产物就是答案」的交付，走回执（`answer`）比开一条新任务更省事、也不会把答案截断在 300 字。
**兜底**：worker 既不 `mesh_complete` 也不写回执时，由 claim 看门狗覆盖——通知后 `digestClaimWarnMs`（默认 30 分钟）无声明即 `WARN digest task unclaimed` + 给派单方 advisory 回执，2× 窗口后行标 `stalled`（T-485）。

**ack 不是完成（T-485）**：digest 任务被通知后，worker 按角色卡**先 `mesh_ack`**，再干活、最后 `mesh_complete`。
因此看门狗盯的正是「已通知 → 已声明」这段，而它恰好**在 ack 之后**——`claimState` 曾把 `ackedAt` 当成「已解决」，
结果是**按规矩签收的 worker 让告警永久静默**（T-mwj664cc 就是这么丢的：通知→ack→回合结束→无声明，30 分钟后什么都没发生）。
现在只有两种东西能让看门狗闭嘴：

| 标记 | 谁写 | 语义 | 会停看门狗吗 |
|---|---|---|---|
| `settledAt` | 结算（`mesh_complete` / `turn/end`） | 任务真的结束了 | **会** |
| `ackedAt` / `ackBy` | worker 的 `mesh_ack` | 「我看到了」，**不是**完成 | **不会**（T-485 前会，属 bug） |
| `receiptAckedAt` / `receiptAckBy` | 派单方对回执的签收 | 「这条回执我看过了」 | **不会**（且只有已结算的行才会有） |
| `claimDismissedAt` / `claimDismissedBy` | **派单方** `mesh_ack({dismissClaim:true})` | 显式免打扰：这条别再提醒我 | **会** |

**窗口语义**：`digestClaimWarnMs`（默认 30 分钟）从 `notifiedAt` 起算——到点仍无 `settledAt` → 日志 `WARN digest task unclaimed`
（带 `started=` / `acked=` 便于判断卡在哪一步）+ 给派单方一条 `status: unclaimed` 的 advisory 回执，**行保持 `pending`**；
到 2× 窗口仍未声明 → 行标 `stalled` 并保留待人工处置。扫描间隔 `claimSweepMs`（默认 15 秒）。
**免打扰只能由派单方发起**：目标会话调 `dismissClaim:true` 会被拒（`skipped: [{reason:"dismiss-is-requester-side"}]`），
否则 worker 又能把自己的告警关掉。dismissal 只停告警，不结算、不写回执。

**`lost` 不是终态（T-484）**：重启对账只是「没收到声明」的临时判断，不代表活没干完。
此后目标会话调用 `mesh_complete(status:"done"|"partial")` 命中 `status=lost` 的行时，waker 会**把行翻回 `settled`**
（`receiptStatus` = `completed`/`partial`，写 `recoveredAt`，原时间保留在 `lostAt`），回执 `source: "declared"`，
并在通知里明写「此前因宿主重启被标 lost，worker 已补交，无需重派」——派单方不必重派。
**幂等边界不变**：已 `settled` 的行再次声明仍被拒收（不降级、不写第二条回执），但拒收会向派单方发一条
`[RECEIPT-ADVISORY] <id> already <status> — duplicate <status> declaration from <session> ignored`，不再只有日志。

**未结算的行同样可被声明结算（T-mwtaoe4s）**：宿主重启或插件重载后，账本里可能还躺着
`pending`/`started`/`waiting-lock` 的行，而 `pendingTasks` 已经空了。这类行以前会和终态一起回
`alreadySettled:true` 并被丢弃——worker 以为活已完，成果再没人登记。现在它们与 `lost` 一样接受
`mesh_complete`，真正写 `settled` + `receiptStatus` 并发回执；**不伪造** `lostAt`/`recoveredAt`
（那两个只属于真的被标过 lost 的行），返回体带 `recovered:true` 与 `declaredRowStatus` 说明命中的是哪种行。
真正终态（`settled`/`cancelled`/`stalled`）仍拒收并仍发 advisory。

状态流转图（含恢复边）：

```text
pending ──turn/start──▶ started ──turn/end / mesh_complete──▶ settled
   │                      │
   ├──stall──▶ stalled    └──cancel──▶ cancelled
   │             │
   │             └──resumed (startedAt/ackedAt 存在且未结算)──▶ pending  (resumedAt, stalledAt 保留)
   │
   ├──restart──▶ lost ──mesh_complete(done|partial)──▶ settled  (recoveredAt, lostAt 保留)
   │
   └──runtime forgot it (pending/started/waiting-lock) ──mesh_complete──▶ settled  (无 recoveredAt/lostAt)
```**`durationMs` 口径**：任务库的 `durationMs` 从 `startedAt` 算起（未被观测到开始的从 `createdAt` 算），回执里的 `durationMs` 仍从投递时算。`refs[]` 由派活方经 `meta.refs` 传入（只存字符串，waker 不解析 `.worklog`）。

**面板**：任务面板在「Mesh 信箱」页面顶部标签「派活任务」里（与「信箱」并列）；设置页只保留一行跳转说明。**左右分栏**：左栏按批次聚合（组头 `B-xxx · done/total · 总耗时`，可折叠；无 batchId 归「未分组」置底），行内 `ID / 状态 / 耗时(人读) / 目标会话`；右栏为选中任务详情（创建→开始→结束时间线、正文全文、回执摘要、refs、打开会话/取消任务），空态「选择左侧任务查看详情」；窄屏（<900px）退化为上下布局。顶部统计 `pending/进行中/今日完成/停滞`，支持状态与目标会话过滤；右栏 tab 顶部还有一条「派活任务：N 条待办/进行中」入口摘要。入口名可用 `entryLabel` 配置（默认 `Mesh 信箱`）。

「打开会话」依赖宿主 `uiWorkspace`：`package.json` 的 `dsh.client.inject` 必须包含 `@deepseek-ai/dsh-client-ui-workspace`（它提供 uiWorkspace 服务），client 运行时 `inject` 同时声明 `uiWorkspace`——**两者缺一，`ctx.uiWorkspace` 都是 undefined**。改完包声明后**需要重启宿主**才生效。target 直接传裸 session id（宿主 `replaceMain(summary.id, …)` 同样如此）；成功会切到该会话并提示；会话已归档/跨工作区或宿主无导航时显示明确提示，并提供「复制会话 id」「复制任务标记 `[TASK T-xxx]`」两个退路。控件挂载/点击时会在控制台打印一次 `[mesh-waker] uiWorkspace …` 与 `openSession target` 便于排查。

两个「打开任务面板」入口（右栏 tab 的服务行、设置页「任务与回执」）走宿主 `ctx.layout.selectPanel('mesh-inbox')` 切主视图，并用共享 tab store 让页面直接落在「派活任务」标签；`dsh.client.inject` 因此还要包含 `@deepseek-ai/dsh-client-ui-layout`、运行时 `inject` 声明 `layout`（同样需重启生效）。导航不可用/切换失败时，按钮旁边会显示明确提示（右栏还带「复制入口」）。

## 设置页（0.7.13）

设置页按功能分五章、每章可折叠：**接入**（中枢登记/控制台/唤醒端口/接入向导占位）、**唤醒行为**（信任级别、投递方式、`maxWakes`、`resetAfterHours`、启动补收、投递模式、发送方指定、按设备信任）、**界面**（`entryLabel`、收件箱目录、本机会话归档）、**任务与回执**（回执状态、任务库保留策略、去任务面板）、**维护**（本地缓存、清缓存、轮换令牌、右栏状态）。

- **可编辑**：`saveConfig` 白名单内的字段（`trust` / `delivery` / `maxWakes` / `resetAfterHours` / `catchUpOnStart` / `boundDeliveryMode` / `allowSenderDeliveryMode` / `workspacePath` / 轮换看门狗三阈值等）在 UI 里直接改，保存走 `POST /mesh/config`，成功提示「已保存，插件将重载」、失败显示服务端原文；保存后重新拉 `/mesh/status`，控件值以服务端为准（轮换阈值读 `status.rotationWatchdog.mb / intervalMs / cooldownMs`，卡片按分钟/小时显示，保存时换算成毫秒）。
- **只读**：不在白名单里的项（如 `entryLabel`、`tasksRetentionDays`、`tasksMaxRows`）灰显并在 tooltip 标注「需改配置文件并重启」，不做成假可编辑。
- 布局：每行 flex（`min-height:32px`、`gap:16px`），标题/说明 `flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap`，控件 `flex-shrink:0`，完整文本放行级 `title`。

## 批次与进度判定（0.5.2）

**batch**：一次派 N 单，全部结束才通知一次。`dsh-mesh-dispatch` 加 `--batch [id]`（同 id 的多次调用归同一批，不带值自动生成 `B-<base36>`）与 `--deadline 2h|90m|600s`：

```bash
npx dsh-mesh-dispatch --target "<session-id-a>" --file t1.txt --batch B-20261029 --deadline 90m
npx dsh-mesh-dispatch --target "<session-id-b>" --file t2.txt --batch B-20261029
```

批次内单任务**不单独打扰**（回执按 `file` 处理），只有聚合回执走 `barrierMode`：

```
[BATCH] B-20261029 3/3 done in 42m
✅ T-114 hub bootstrap        8m  completed
❌ T-115 waker pull          12m  error(provider_error)
⏳ T-116 docs onboarding         not-started
```

JSONL：`{kind:"batch", batchId, tasks:[{taskId,status,durationMs,summary}], startedAt, endedAt, done, total}`。deadline 到点仍有未结 → 发一次「部分完成」聚合，未结项带**当前 liveness**；随后清批次。

**liveness**：每个会话从事件流派生状态（`session/event`），判定顺序固定：

| state | 判据 | detail 示例 |
|---|---|---|
| `not-started` | 有 pending 任务但从未收到 `turn/start` | `no turn/start since injection` |
| `lost` | 插件重启时 pending 仍开着（多半打断了回合） | `plugin restarted while the turn was open` |
| `waiting-approval` | 有未决 `approval/asked` | `bash 2m` |
| `waiting-job` | 有未结算 `job/registered` | `job-7 1m` |
| `waiting-tool` | 有未返回 `tool/call` | `read_file 3m` |
| `stalled` | turn 开着、无 job/approval/tool 且静默超过 `stallQuietMs` | `quiet 6m (turn 4)` |
| `idle` | `openTurn === null` | — |
| `working` | 其余（turn 开着且有近期事件） | `turn 4` |

批次进行中，某任务处于 `stalled`/`waiting-approval`/`waiting-job` 且已挂起超过 `waitLongMs` → 发**一次** `[BATCH-ALERT]`（同批次同任务同状态只发一次），**不结算**该任务，批次继续等 `turn/end` 或 deadline。

| 键 | 默认 | 说明 |
|---|---|---|
| `stallQuietMs` | `300000` | 静默多久判 `stalled` |
| `waitLongMs` | `1800000` | 挂起多久发「挂了很久」提醒 |
| `batchDeadlineMs` | `7200000` | 批次兜底 deadline |
| `barrierMode` | `wake` | 聚合回执投递方式 `file|queue|wake` |
| `alertMode` | `queue` | 中途告警方式 |
| `batchFile` | `~/.dsh/mesh-waker/batches.json` | 批次持久化（0600，启动恢复，>24h 清理） |

HTTP（loopback）：`GET /mesh/batches`、`GET /mesh/batches/<id>`（含每个任务的 liveness）、`DELETE /mesh/batches/<id>`（取消，不再回执）。

## 本机会话协作（不经过中枢）

同机、同一个 DSH 里的多个会话可以直接互相派活：waker 在 `127.0.0.1:8795` 暴露会话发现与注入接口，全程本地、毫秒级、离线可用。所有端点**只接受 loopback 请求**。

| 端点 | 作用 |
|---|---|
| `GET /mesh/sessions` | 列出本机会话（按最后活动排序）：`id` / `title` / `titleSource` / `cwd` / `workspace` / `last_active` / `live` / `archived`。**`title` 以 DSH 实际标题为准**（`titleSource: "dsh"`，读 `~/.dsh/storages/session_projcache/sessions/<id>.json` 的 `record.rows.title.val`），读不到才退回本地索引快照（`titleSource: "cached"`）；两者不一致时该条另带 `titleStale: true`。分页参数 `limit`（默认 80，夹取到 1–500）、`offset`（默认 0）、`archived`（`1`/`0`/省略）、`cwd`（精确匹配）、`q`（标题子串，大小写不敏感）；响应含 `{ ok, total, limit, offset, sessions }`，`total` 是过滤后总数。`?live=1` 仍只返回未归档会话 |
| `POST /mesh/inject` | 向已有会话投一轮任务：**只按 `session`（完整 id）寻址**（可省略 `session-` 前缀）。带 `title` 而没有 session id 的请求返回 **400** 并说明「标题只做显示，请传 session id」——不猜、不模糊匹配。`mode` 为 `queue`（默认，等当前回合）或 `steer`（打断当前回合） |
| `POST /mesh/sessions/create` | 新建会话并绑定工作区，可选首轮 `prompt`；`title` 是**新建会话的名字**（不是寻址）；返回 `sessionId` / `workspaceId` / `workspacePath` / `prompted` |
| `POST /mesh/sessions/archive` | 归档会话：按 `session`（id）寻址；日志保留、侧栏隐藏；存活的会话会被宿主拒绝（`workspace/session-active`） |
| `POST /mesh/sessions/delete` | 删除会话：**只按 `session`（id，可省略 `session-` 前缀）寻址**；按标题请求返回 400。先停掉在跑的 agent（`sessionController.cancel` + 宿主 dispose 钩子），摘掉 `conversations.json` 里指向它的绑定，再删会话目录；停不下来的返回 **409**，不会假报成功 |

可直接复制：

```powershell
# 1. 看看有哪些会话
curl.exe -s http://127.0.0.1:8795/mesh/sessions

# 2. 给某个会话派活（只认 session id；标题会 400，因为它可被随时改名）
curl.exe -s -X POST http://127.0.0.1:8795/mesh/inject -H 'content-type: application/json' -d '{"session":"session-…","text":"列出 README 与实现不一致处，只列不改"}'

# 3. 新建执行会话并立刻投首轮任务（cwd 指向具体仓库根）
curl.exe -s -X POST http://127.0.0.1:8795/mesh/sessions/create -H 'content-type: application/json' -d '{"title":"<session-title>","cwd":"<workspace>","prompt":"先读 hub/README.md，列出与 docs 不一致处"}'

# 4. 归档 / 删除（都按完整 id）
curl.exe -s -X POST http://127.0.0.1:8795/mesh/sessions/archive -H 'content-type: application/json' -d '{"session":"session-…"}'
curl.exe -s -X POST http://127.0.0.1:8795/mesh/sessions/delete -H 'content-type: application/json' -d '{"session":"session-…"}'
```

`delete` 只删 waker 能发现的会话（目标必须出现在 `GET /mesh/sessions` 里），不接受路径；`inject`、`archive`、`delete` **一律只按 session id 寻址**，带 `title` 没有 id 的请求返回 400 并说明「标题不能用来定位会话」。

细节与约定见 [docs/local-sessions.md](https://github.com/kaniol-lck/dsh-mesh/blob/main/docs/local-sessions.md)；端点验收：`node test/waker-endpoints.test.js`。

## 多会话分工（任何项目可用）

派活能力长在插件里：装了 waker 的项目，模型可以直接调 `mesh_dispatch` 工具，CLI 也行——**不需要**本仓的 `dsh-mesh-dispatch`。

**3 步示例**（任何项目根目录）：

```bash
# 1. 看本机有哪些会话（?live=1 只看未归档；id/title/archived 都在返回里）
curl.exe -s "http://127.0.0.1:8795/mesh/sessions?live=1"

# 2. 派活（带 taskId 才会写回执；同一批用同一个 batchId，全部结束只叫一次）
dsh-mesh-dispatch --target "<session-title>" --file task.txt --task --batch B-20261030 --deadline 90m
# → sent session=session-… task=T-mf3k… batch=B-20261030

# 3. 读回执（默认 ~/.dsh/mesh-waker/receipts.jsonl；批次的聚合行 kind="batch"）
tail -n 2 ~/.dsh/mesh-waker/receipts.jsonl
```

**跨机派活（`--transport hub`，需要 hub 0.8.1 及以上）**：正文不再内联，而是作为 blob 上传到 hub，任务行只带 `sha256` 引用；本机只留一行 `scope:"hub"` 的引用（不含正文、不建会话、不注入），由对端 waker 拉取执行。

```bash
# 前缀式 taskId 必须满足 <PREFIX>-<YYYYMMDD>-<SEQ>（hub 拒绝裸 T-NNN）
dsh-mesh-dispatch --transport hub --to dsh-peer-b \
  --text "在 matebook 上跑一次构建" --task DMSH-20261108-01 --expect "构建日志里出现 BUILD OK"
# → dispatched transport=hub to=dsh-peer-b task=DMSH-20261108-01 sha256=sha256:… bytes=… originWs=dsh-mesh blob=<id>

# 先看计划、零网络（不传 --to 之外任何东西也不会发请求）
dsh-mesh-dispatch --transport hub --to dsh-peer-b --text "…" --dry-run
```

前提：本机 waker 已连上 hub（`hubUrl` + token）；CLI 只与本机 waker 的 loopback 端点通信（`/mesh/hub/blob`、`/mesh/hub/tasks`、`/mesh/tasks/hub-ref`），**不持有 token**。hub 不可达 / 409 / 400 时退出码非 0，且**不会**写本地引用行（避免同一个任务被本地也执行一次）。

模型入口（工具）参数与 CLI 一一对应：

| 工具参数 | CLI | 说明 |
|---|---|---|
| `target`（必填） | `--target` | 会话 id、完整标题或唯一标题子串 |
| `text`（必填） | `--text` / `--file` | 原文投递，≤64 KiB；注入时正文前会加一行 `[TASK <id> · THREAD <id|-> · BATCH <id|-> · FROM <requester>] <时间>` 表头（`injectHeader:false` 可关），账本里可直接引用该 taskId；未传 `requester` 时 `FROM` 回退到调用方 `callerSession`/`origin`/`workspace`（显示 `unknown(<来源>)`），无来源才保留裸 `unknown` |
| `createIfMissing` | `--create` | 解析不到时按 `target` 当标题**新建会话**再投递；新会话默认落在**调用方会话所在工作区**（不再用收件箱/`sessionCwd`），拿不到调用方 cwd 且未传 `workspacePath` 时**直接拒绝**并给三条出路 |
| `workspacePath` | （CLI 用 `--create` + 自身 `cwd`） | 新建会话要落在哪个工作区（绝对路径）；省略时继承调用方会话 cwd。与调用方工作区不同 → **拒绝创建**（报出两边 slug/路径 + 改派/继承/换会话发起三条指引），不做静默跨区新建 |
| `cwd` | — | `workspacePath` 的别名 |
| `mode` | `--mode` | `queue`（默认，等当前回合）或 `steer`（打断） |
| `taskId` | `--task [id]` | 不传自动 `T-<base36>`；不带值也自动生成 |
| `batchId` | `--batch [id]` | 同批次 barrier：全部结束只回执一次 |
| `receipt` | `--receipt` | `file`/`queue`/`wake`，覆盖插件默认 |
| `deadline` | `--deadline` | `30m`/`2h`/`600s`，默认 `batchDeadlineMs` |
| `subject` | （CLI 暂缺） | 任务库/面板显示的可读标题（≤120 字）；省略时由正文首行清洗（优先加粗片段、去掉 `任务（…）：`/`【…】` 前缀与 `**`）。目前只有工具参数支持 |
| `thread` | `--thread` | 线索 id（≤128 字节，如 `TH-1`）：已知 thread 可省略 `target`，后续补丁续派到同一会话；显式 target 会改绑 |
| `requester` | `--requester` | 回执收件人：会话 id 或标题，服务端解析（CLI 原样透传，不自己解析）。不传时 waker 先按**目标会话的 cwd** 推断同工作区协调会话（唯一或明显最新者），推断不出才回退 `receiptTo`；`receipt` 为 `file`（默认）时只写 `receipts.jsonl`，不注入任何会话 |
| `expectBranch` | `--expect-branch` | 期望目标工作区所在分支；不一致只在派活返回体与回执里给 `warnings`（不阻断任务）。声明它时 CLI 会自动生成 taskId 以便回执携带 |
| `artifacts` | `--artifact`（可重复） | 最多 10 个**相对目标工作区**的路径（拒绝绝对路径与 `..`）。结算时回执列出每项 `{path, exists, sizeBytes, mtimeMs}`，不存在也列出（`exists:false`）；批次记录同样携带。**插件不创建文件** |

**新建会话的工作区归属（未发布版起）**：createIfMissing 新会话默认继承**调用方会话的 cwd/工作区**；需要指定时用 workspacePath（别名 cwd，绝对路径）。拿不到调用方 cwd 又没传 workspacePath → 直接拒绝（不回退收件箱）；workspacePath 与调用方工作区不同 → 也直接拒绝，并给出三条出路（改派该区已有会话 target:<id> / 去掉 workspacePath 继承本区 / 到目标工作区的会话里发起）。返回体带 workspacePath 与实际 workspace slug，便于确认落在哪里。

**返回体还报「任务落在哪一层」（T-mwtaoe4s）**：`ledgerScope`（`workspace`/`machine`）与 `ledgerWorkspace` 是任务行**实际写入的账本层**，与 `workspace`（会话所在工作区）不是一回事——之前两者不一致时响应不说，于是「会话在工作区里、任务却进了 `local/`」看不出来。现在任务行真的落进机器账本（`scope=machine` 且 `scopeUncertain=true`）时还会附一条 warning 说明原因与出路。

**共享工作树的边界（未发布）**：`mesh_dispatch` 只**回读**目标工作区的 git 信息（分支/HEAD/是否脏）并校验 `expectBranch`、`artifacts`，**不创建 worktree、不切换分支、不加树锁、不把派生产物写回主工作区**——这些属于工作流/约定层，由协调会话与 owner 决定。

工具描述里明确写了：投递后**不要轮询等待**，插件会在回合结束时写回执；要「全部完成再叫我」就用同一个 `batchId`。

**任务 ID 会随正文交给会话**：注入到目标会话的正文前有一行 `[TASK <id> · THREAD <id|-> · BATCH <id|-> · FROM <requester>] <本地时间>` 表头（默认开启，`injectHeader: false` 关闭；表头在**注册任务之后**渲染，`TASK` 一定是真实 id，不会出现 `-`），正文本身逐字不变；会话可以直接在自己的账本/WORKLOG 里引用该 taskId/thread，不用再从派活正文里猜。

**表头第二行：怎么回信（T-mwxn99u7）**：`FROM` 只说了谁派单，没说怎么回，于是 worker 要么猜、要么被 `mesh_` 前缀骗去用 hub 的 `mesh_send`（本地会话不在 hub 里，发不出去），要么回头问人「我该回给哪个会话」——owner 抱怨的正是这个。现在 `[TASK …]` 行之后固定多**一行**：

```
REPLY: 回信＝mesh_complete({taskId:'T-xxx'})（交付结果并终结本单，回执直接投给 <requester>）· mesh_tasks 查看派给自己的单 · 不要用 mesh_send／mesh_inbox（跨机 hub agent 通道，本地会话不在其中）
```

用真实 taskId 代入；无 taskId 的 `POST /mesh/inject` 只给 `mesh_tasks` + 通道警告，不给 `mesh_complete` 假承诺。**只加一行**是有意的：注入正文越长，worker 越容易略过真正的工作内容。

**「谁派的」在任务板上可查（T-mwxn99u7）**：`mesh_tasks` 每行带 `requester`（回信地址）、`requesterTitle`（会话已归档/不存在时为 `null`，不编造、不抛错）与 `targetSessionId`；字段名与 `GET /mesh/tasks` 的 `taskRowForApi` 一致，两套投影不会各说各话。

**worker 侧线程工具（0.7.23，`mesh_thread`）**：`action=list`（`scope=mine|all`）看绑定；`action=subscribe, thread=TH-1` 把**调用方会话**绑到该线程（已被别的会话占用 → 拒绝并报占用者，不抢）；`action=release, thread=TH-1` 只有当前绑定者能解绑，解绑后该线程从 `threads.json` 移除——未来不带 `target` 的派活会报 `unknown thread`，即「交回协调」语义。调用方会话来自宿主传入的 caller（`extra.agent.id`/`sessionId`），拿不到就明确报错，不猜默认会话。同一逻辑也暴露为 loopback HTTP：`POST /mesh/threads/subscribe`、`POST /mesh/threads/release`（body `{thread, sessionId}`）；`GET /mesh/threads` 每条新增 `subscribedBy`（`dispatch`/`self`）与 `taskIds[]`。

**worker 侧完成声明（0.7.31，`mesh_complete`）**：被派活的会话可主动声明结果——`mesh_complete({taskId, status: 'done'|'partial'|'blocked', summary?, detail?})`。命中**属于调用方会话的在飞任务**才结算：`done→completed`、`partial→partial`、`blocked→failed`（`detail` 成为回执 `reasonDetail`），`summary` 用会话自己写的（≤300 字，只落 `receipts.jsonl`），回执 `source=declared`；未知 taskId、别人的任务、已结算任务都明确报错（已结算返回 `alreadySettled:true`，不重复投递）。**「已结算」只指真正的终态**：`lost`/`pending`/`started`/`waiting-lock` 这类未结算行仍可被声明结算（返回 `recovered:true` 与 `declaredRowStatus`），因为它们代表「运行时把这条丢了」，不是「活已经做完」。未声明的任务仍按 `turn/end` 自动结算，回执 `source=observed`。HTTP 侧：`POST /mesh/tasks/complete`（body `{taskId, status, summary?, detail?, sessionId}`）。

**自查工具是否注册成功**：`GET /mesh/status` 的 `tools` 字段给出 `{dispatch, ask, thread, complete}` 四个布尔值，失败原因在 `toolsError`（例如 `host exposes no tools service`）。工具注册会等待宿主 tools 服务就绪（最多重试 5 次、每次 500ms），每次成功/失败都写一行到 waker 日志；模型说「工具未注册」时先看这些字段，不要猜。

```bash
# 新建一个执行会话并投第一单（--create 的典型用法）
dsh-mesh-dispatch --target "worker-a" --create --text "先读 README，列出与实现不一致处" --task --batch B-a
```

CLI 只依赖 Node 内置 `fetch`，通过 `--waker` 指向本机 waker（默认 `http://127.0.0.1:8795`）；连不上时退出码 2。

## 主题路由（`topics`，已移除）

`topics` 曾把远端的一个稳定标签解析成「标题匹配的本地会话」。它**已被删除**，原因与本仓
2026-12-05 的收敛同一条：它靠 `session.title` 选址，而标题是用户随时可改的显示文本。

- 配置里的 `topics` / `titlePattern` 现在**被忽略**（不再解析、不再告警），`/mesh/status`
  也不再输出 `topics` 字段。
- 该功能自引入起**从未被配置过**（本机与发布模板里都没有条目），所以删除它不改变任何在用的
  行为。
- 需要「远端投给本机某个会话」时，走 `/mesh/bind`（把 conversation 绑定到 **session id**）
  或 `/mesh/admin/bindings` 查看当前绑定；按标签自动解析不再提供。

## 远程审批（approvalBridge，0.6.0）

人不在电脑前时，让 DSH 的审批请求走 mesh：危险命令触发 `approval/request` → waker 给 owner 的 peer 发一条**静默消息** → owner 回 `approve` / `deny` → 命令放行或被拒。

```yaml
approvalBridge:
  enabled: true                 # 默认 false：不配就完全不接管（零影响）
  to: 'dsh-kaniol-pc'           # 审批请求发给谁
  allowFrom: ['dsh-kaniol-pc']  # 只接受这些 sender 的回复；空=只通知、不接受回复
  timeoutSeconds: 120           # 超时后 next() 交回本地提示框，绝不自动放行
  conversationPrefix: 'approval/'
  pollMs: 2000
  diag: false                   # true 时打印请求字段名/类型（不含命令全文），用于核对内核形状
```

消息长这样（`conversation: approval/<callId 前 8 位>`，`silent: true`）：

```
【审批请求】bash · 会话「mesh · hub」
摘要：run a dangerous command
request_id：call-12345678
回复方式：approve 放行 / deny 拒绝（只回一个词即可）。
120s 内未回复则转本地提示框；超时不会自动放行。
```

- **判定**：`approve/allow/同意/批准/放行` → `allowed-once`；`deny/reject/拒绝/不同意/驳回` → `rejected`；同时出现两边词或其它内容 → **rejected（fail-closed）**。
- **超时**：一律 `next()` 透传本地提示框——不自动放行，也不静默拒绝。无人值守时误杀一个长任务比多问一次更糟。
- **为什么 silent**：唤醒 agent 等于把「批准权」交给可能被注入的 agent；silent 只落收件箱，`allowFrom` 之外的人回复会被忽略并保持未读。
- **防自批**：审批会话（`approval/` 前缀）由 bridge 独占消费，pull 循环不会把它注入任何会话；bridge 正在等待的会话会跳过消费，避免抢答。
- **审计**：每次决定写一行 `approval decision call=… by=… outcome=… ms=…`，不含命令全文。

## 向人提问（mesh_ask / questionBridge，0.7.0）

**提问是商量，不是安全闸门**：危险命令放行仍走 approval（fail-closed）；`mesh_ask` 只承载「发不发版 / 选哪个方案 / 继续还是停」这类协调决策，超时返回**未回答**，绝不替调用者挑默认值。

```yaml
questionBridge:
  enabled: true                # 默认 false；控制 user-questions 接缝与默认收件人
  to: 'dsh-kaniol-pc'
  allowFrom: ['dsh-kaniol-pc'] # 只接受这些 peer 的回复；空=不等待，直接 unanswered
  timeoutSeconds: 300          # 1–3600（建议 ≥30）
  pollMs: 2000
  conversationPrefix: 'question/'
  diag: false
```

模型侧直接调工具（也可只传 `to`，不依赖 enabled）：

```js
mesh_ask({
  question: '这版要不要现在发到 npm？',
  options: ['现在发', '等 CI 绿了再发', '先不发'],
  timeoutSeconds: 300,
})
// → { status: 'answered', answer: '等 CI 绿了再发', by: 'dsh-kaniol-pc', ms: 41230, questionId: 'q-…' }
// 超时 → { status: 'unanswered', timeoutSeconds: 300, questionId: 'q-…' }
```

- **消息**：`silent: true`（不唤醒任何 agent）、`conversation = question/<id 前 10 位>`，正文是问题 + 编号选项 + 「回 1/2/3 或直接回复文字」+ 超时说明。
- **回答**：纯数字命中选项 → 返回该选项文本；否则原样返回文字（去首尾空白、截 2000）。
- **超时**：`unanswered`，不带任何选项；调用方自己决定怎么继续。
- **隔离**：`question/` 会话由提问工具独占消费（claim + read），pull/push/catch-up 都不注入、不建会话；桥在发送**之前**就登记该会话，避免消息落库瞬间被常规 wake 抢走。`allowFrom` 外的回复忽略并保持未读（日志 `question ignored`，按消息去重）。
- **遗留清理**：历史上被误建的 `mesh · question/…` 会话（0.7.3 之前）请运营者手工归档；插件不会自动删除，以免误删真实会话。
- **可选接缝**：运行时若存在 `ctx.userQuestions` 服务才挂 `user-questions/request`（形状不认识或超时一律 `next()` 交回本地 UI）；没有接缝只记一行 `user-questions seam absent; mesh_ask only`，工具照常可用。插件**不 import** `@deepseek-ai/dsh-user-questions` 或 `dsh-user-approval`，缺包不影响加载。

### `/mesh/status` 的待办字段（0.7.2）

运营者不用翻日志就能发现「现在有东西在等我」，`GET /mesh/status`（仅本机）新增：

| 字段 | 形如 | 说明 |
|---|---|---|
| `pendingQuestions` | `[{conversation, askedAt, expiresAt, preview, options}]` | 正在等待回答的 `mesh_ask` 问题；`preview` 单行 ≤80 字符；回答或超时后自动消失；无则为 `[]` |
| `pendingApprovals` | `[{conversation, askedAt, expiresAt, preview, toolName}]` | 正在等待决定的审批请求；`preview` 形如 `bash · <摘要>`；无则为 `[]` |

两个字段都只在本机 status 输出里；`conversation` 可以直接用来在收件箱里定位原消息（问题/审批消息本身仍按各自桥的隔离规则处理）。

## 日志与取证（0.7.5）

- **路径**：默认 `<tmpdir>/mesh-waker.log`（重启/清临时目录会丢）；生产建议 `logFile: ~/.dsh/mesh-waker/waker.log`。
- **滚动**：单文件超过 `logMaxBytes`（默认 2 MiB）时改名为 `<logFile>.1`，新文件从空开始；只保留 1 份历史，不引第三方库。
- **状态**：`/mesh/status` 的 `logFile` / `logBytes` 可直接确认「插件在写、写在哪、多大」。
- **定位重复报错**：

```bash
grep -c "pull failed" ~/.dsh/mesh-waker/waker.log     # 同类错误出现次数
tail -n 50 ~/.dsh/mesh-waker/waker.log                # 最近上下文
```

## 会话标题的用途（只做显示）

标题是**显示文本**，用户随时可以改名，因此它**从不参与寻址或任何判断**（owner 2026-12-05）。

- `GET /mesh/sessions` 每条带 `titleSource`（`dsh`/`cached`）：`title` 以 DSH 实际标题为准
  （`titleSource: "dsh"`，读 `~/.dsh/storages/session_projcache/sessions/<id>.json` 的
  `record.rows.title.val`），读不到才退回本地索引快照（`titleSource: "cached"`）。两者不一致时该条另带
  `titleStale: true` 并在 `waker.log` 记一行 `title stale <sessionId> index=<a> dsh=<b>`——这是**显示层的
  提示**，不再有任何投递闸门挂在它上面（按标题投递这条路已经不存在）。
- 唯一的取标题时机是「**已知 session id、准备展示给人看**」：会话列表、回执/日志里的「给谁」、
  审批通知里的会话名、工作区锁的 owner 标签。这些路径统一走一个 `sessionId → 显示名` 的辅助函数，
  按需读这一个会话的标题，读不到就回落显示 **session id**（不显示空串或 `null`）。
- 启动路径（`apply()` 里的工作区识别与注册）**不读标题**：建会话、更新注册表都只看 cwd 与 id。

## 面板操作（0.7.6）

设置页「本机会话」列表（数据来自 `GET /mesh/sessions`）：

- **归档可见**：`archived: true` 的行置灰（opacity 0.55）并显示「已归档」标签，不给归档按钮；
- **归档操作**：活跃会话行有「归档」按钮，调 `POST /mesh/sessions/archive`，成功后刷新列表；
- **删除只走 CLI**：面板**不提供删除**，避免误删会话目录。需要删除时用
  `curl.exe -s -X POST http://127.0.0.1:8795/mesh/sessions/delete -H 'content-type: application/json' -d '{"session":"session-…"}'`
  （**只认 session id**；带 `title` 会被 400 拒绝，标题是显示文本、用户可随时改名）。

**已知限制（宿主无归档移除 API）**：插件可见的 `ctx.workspaceRegistry` 只有 `archiveSession` / `deleteKnown` / `archivedSessionIds`，没有 unarchive 或从归档集合删除 id 的接口（`unarchiveSession` 只在 workspace-controller 的命令/远程面，插件拿不到）。因此删除一个**已归档**会话后，宿主归档集合里会永久留着那个 id；waker 用本地 tombstone（`~/.dsh/mesh-waker/archived-tombstones.json`，0600）在 `/mesh/sessions` 输出里把它减掉——删除后归档视图不再显示该 id；若同一 id 被重新归档，tombstone 自动清除。

## 依赖

中枢本体见 [hub/](https://github.com/kaniol-lck/dsh-mesh/tree/main/hub)，Docker 一条命令即可起：

```bash
cd hub && cp .env.example .env && docker compose up -d --build
```

## 许可

MIT

## 角色投影（`/mesh/roles`，0.9.0 起）

工作区的「角色 → 当前会话」只有一份真源在仓库侧（`team.json`，`rotate-session` 是唯一写者）。waker 作为 `workspaces.json` 的唯一写者，接收**通告**而不是被直接改文件：`POST /mesh/roles`（loopback only）把映射写进工作区条目的 `roleSessions` 与 `roleProjection`；`GET /mesh/roles?workspace=<slug>` 读回。`/mesh/status.roleProjection` 给出当前工作区的计数。

### 三个状态，别混（T-489）

判断一个角色指向的会话能不能用，**不能用「此刻有没有加载进内存」**——闲置是常驻角色会话的正常状态（本机 dsh-mesh 的 5 个常驻会话长期是 `ok:true, archived:false, live:false`）。三者分开：

| 状态 | 含义 | 投递行为 |
|---|---|---|
| `live` | 已加载进内存 | 直接投递 |
| `idle` | 会话**存在**但未加载 | **正常投递**；`promptWithResume()` 会先 `agents.resume` 把冷会话唤起来再投 |
| `archived` / `missing` | 已归档 / 本机查无此会话 | 不投递，park 并记 `role-unresolved` |

### `unresolved` 与 `idle` 的语义

- `roleProjection.unresolved`：推送里**用不了**的 sessionId 列表——本机查无此会话，或该会话已归档。这是需要人看一眼的信号。
- `roleProjection.idle`：**存在但当时未加载**的 sessionId 列表。这是**正常**状态，不需要处理；列出来只是为了让人不必猜「冷会话是不是坏了」。

> 0.9.0 之前 `unresolved` 是用「是否加载」算的，于是冷会话被报成 unresolved，接力随之 park——既不投递也不唤醒，日志还看着像会话没了。T-489 修的就是这个。`unresolved` 字段名保留（向后兼容），含义收窄；`idle` 是新增字段，`/mesh/status.roleProjection` 同时给两个计数。老数据里没有 `idle` 时按空数组处理。

## 跨机消息绑定（`/mesh/bind`）

这条路径**只服务跨机来件**：hub 把消息 ping 给 waker，若该 `conversation` 有 `deliverTo`（或面板绑定 `panelSessionId`），waker 直接把 wake prompt 投进那个会话（默认 `mode: 'queue'`，像用户打字一样排队）。**未绑定的 conversation 会新建一个会话并绑上**（`unboundDeliveryMode` 默认 `'auto-create'`，T-mwzfxyb7）：会话建在收件箱工作区（`workspacePath`/`sessionCwd`）、标题取对话名、绑定并记 `deliverToAuto`，日志写 `conversation=<c> target=auto-created session=<id> reason=unbound`；同一对话后续消息复用该会话。没有配置收件箱工作区时**直接 park，不猜路径**。每小时最多建 `unboundAutoCreateMaxPerHour`（默认 6）个，超限退回 park 并 `WARN`；计数持久化，重启不清零。

> **为什么曾经不这么做，现在又做了**：T-426 当年禁掉自动建会话是**止血**——投递失败会清掉绑定，对话变「未绑定」，下一步就掉进新建的收件箱会话，每次重试炸一个（19 个收件箱会话，12 个在同一天）。那一步已修好（投递失败**保留绑定**、标 deferred、留未读），病根没了，owner 2026-11-28 决定恢复，并保留 per-hour 上限防爆。升级**不重放**历史积压（否则一次性炸一批），重放只走 `mesh_rebind({replay:true})`。

`'park'` 仍可用（显式配置），行为回到 T-490：标已读 + 进 `unbound.jsonl` 队列，日志写 `target=parked reason=unbound`；已有绑定则写 `target=<sessionId> reason=bound`。

**改绑**：`mesh_rebind({conversation, to?, replay?})`。不传 `to` 绑到调用方会话（自动建出来的会话可以自己说「这不该投我」）；传 `to` 绑到指定会话，解析不到报错。改绑已绑定到活会话的对话允许，但一定记 `old→new` 与调用方。

> **本机会话之间不要用这套。** 同机派活走 `/mesh/inject`（命令行：`npx dsh-mesh-dispatch --target "<session-id>" --file task.txt`，需要唤醒时加 `--wake`）——毫秒级、离线可用，不必让消息绕中枢一圈。

### `POST /mesh/bind`

```json
{ "conversation": "conv/wake-verify", "sessionId": "session-…", "deliver": true, "backfill": 12 }
```

| 字段 | 说明 |
|---|---|
| `conversation` | 必填，≤120 字节，与对方 `mesh_send` 用的 conversation 一致 |
| `sessionId` | 必填，本机会话 id（`GET /mesh/sessions`） |
| `deliver` | 默认 `true`；`false` 只做面板展示绑定（写 `panelSessionId`），不投递 |
| `backfill` | 可选，绑定时把该 conversation 最近 N 条补投进会话（默认 12，仅 `deliver:true` 时生效） |

响应：`{ "ok": true, "conversation": "conv/wake-verify", "sessionId": "session-…", "deliverTo": "session-…", "backfilled": 0 }`

投递到绑定会话失败（会话已删除/归档、prompt 被拒）**不再清掉 `deliverTo`，也不回退到收件箱**：绑定保留、消息保持 unread，日志写 `conversation=<c> target=deferred reason=delivery-failed session=<id>`，等会话恢复或人工重新 `/mesh/bind` 后重投。`/mesh/bind` 的 `backfill` 补投只是把历史当上下文送进会话，**不会**把消息标成已读。

### `GET /mesh/admin/bindings`

```json
{
  "ok": true,
  "self": "dsh-kaniol-pc",
  "bindings": [
    { "conversation": "conv/wake-verify", "panelSessionId": "session-…", "deliverTo": "session-…", "wakes": 1, "title": "conv/wake-verify" }
  ]
}
```

只列 `panelSessionId` 或 `deliverTo` 非空的 conversation；`wakes` 是该 conversation 的累计投递次数（每次成功投进绑定会话 +1）。

### `POST /mesh/admin/unbind`

```json
{ "conversation": "conv/wake-verify", "keepDisplaying": false }
```

清掉绑定；`keepDisplaying: true` 只清 `deliverTo`、保留面板展示绑定，默认两个都清。响应 `{ "ok": true, "conversation": "conv/wake-verify", "entry": { … } }`。

以上管理端点都**只接受 loopback**；绑定的读写落在 token 同目录的 `conversations.json`，重启后保留。

### 端到端自检

1. `POST /mesh/sessions/create` 建一个临时会话（`cwd` 指向具体仓库根）；
2. `POST /mesh/bind` 把 `conv/x` 绑到它；
3. 从**另一台机器或另一身份**发：`mesh_send({ to: "<本机>", conversation: "conv/x", body: "…" })`；
4. 判据：`GET /mesh/admin/bindings` 中该条 `wakes` +1，临时会话 `last_active` 前进，且会话日志里出现带消息正文的 wake prompt；
5. 清理：`POST /mesh/admin/unbind` → 归档/删除临时会话 → `/mesh/admin/bindings` 无残留。

**常见「投了但没落到绑定会话」**：正文 <24 字且是 ack 词（`收到`/`ok`/`ping`…）被 trivial 拦；同一 conversation 60 秒内的重复 ping 被 cooldown 吃掉；waker 正忙（`busy`）或该 conversation 触顶（默认 30 次/小时）。命中时会写进 waker 日志与 `/mesh/status` 的 `throttled`。

## 与中枢控制台的分工

设置 → Mesh 只管理**本机**：唤醒（trust / 投递方式 / 启动补收）、收件箱与历史缓存、会话绑定、本机会话（`/mesh/sessions` 系列）。它不代理任何中枢管理请求。

管理动作留在中枢自带控制台 `hubUrl/console`：发注册码、批准新节点、轮换/吊销令牌、改 scopes、看审计。面板里只有一行只读的「中枢控制台 → 打开」：`/mesh/status` 的 `hubConsoleUrl` 由 `hubUrl` 去尾斜杠后拼 `/console` 得到，按钮就是 `window.open(hubConsoleUrl, '_blank', 'noopener,noreferrer')`；没有 `hubUrl` 时该字段为 `null`，整行不渲染。

**为什么不把 admin token 放进插件**：

1. admin token 是**全权**——能轮换/吊销任何 agent、改 scopes、发注册码，泄漏一次等于中枢失守；
2. 面板走 loopback 且**无鉴权**，同机任何进程都能读它的状态接口，把 admin token 塞进来等于把全权面交给本机所有程序；
3. 插件的 `cordis.patch.yml` 是**明文落盘**（还有各种 `.bak`），写进去就长期存在，也容易随备份、截图或排障日志外流。

管理动作一律在控制台完成，它自己有登录会话与 CSRF 校验；插件这边只保留只读跳转。
