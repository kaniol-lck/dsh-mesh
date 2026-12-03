<!-- drift: waker=^0.11.0 hub=^0.8.1 owner=docs -->
# dsh-mesh 架构（截至 0.8.1）

## 拓扑

```mermaid
flowchart TB
  subgraph HUB["中枢 hub-host（唯一真源）"]
    MCP["MCP Streamable HTTP"]
    REST["REST /api/*"]
    CONSOLE["控制台"]
    DB[("SQLite：agents / messages / board / board_log / audit / blobs / mcp_sessions / tasks / receipts")]
    MCP --> DB
    REST --> DB
    CONSOLE --> DB
  end
  DSH["dsh + waker（可 push）"]
  LAPTOP["laptop + waker"]
  GATEWAY["gateway（无 waker）"]
  DSH -->|"MCP / REST"| HUB
  LAPTOP -->|"MCP / REST"| HUB
  GATEWAY -->|"MCP / REST"| HUB
  HUB -->|"wake POST（HMAC 签名，无正文）"| DSH
  HUB -->|"wake POST"| LAPTOP
  GIT["本仓库（git）：文件 / 代码"]
  BLOB["blob 接口（大文件）"]
  DSH -.->|"小文件"| GIT
  DSH -.->|"大文件"| BLOB
  BLOB --- HUB
```

## 中枢职责

| 管 | 说明 |
|---|---|
| 身份 | 每台机器一个 bearer token，库内只存 sha256；支持 scopes 与 `allowed_cidrs` |
| 消息 | `messages` 表，点对点落库，含 `conversation` / `reply_to` / `no_reply` / `claimed_at` |
| 黑板 | `board` KV + `owner`/`status`，每次写入进 `board_log` |
| 唤醒 | 落库后向接收方 `wake_url` 发 HMAC-SHA256 签名 POST（无正文） |
| 审计 | `audit` 表记录鉴权与运维动作；高频公开端点不写入 |
| 文件 | `blobs` 表 + 分块上传，默认 24h TTL |
| 任务 | `tasks` + `receipts` 表：跨机派活的权威账本，claim 租约 / heartbeat / settle；deadline 过期转 `expired`、失败转 `parked`（0.8.0 起，见下文「跨机任务账本」） |

**不管**：任务执行（只记账，执行在客户端）、权限分级（在各客户端）、复杂编排（见 `docs/comparison.md`）。

## 四条通道

| 通道 | 承载 | 走什么 |
|---|---|---|
| 消息 | 文本信、派活、回执 | MCP / REST → 中枢 |
| 黑板 | 约定、决策、任务归属 | MCP / REST → 中枢 |
| 唤醒 | "有新消息"信号 | 中枢 → HMAC POST → 客户端端口（push），或客户端轮询（pull） |
| 文件 | 插件、脚本、文档、大文件 | 小文件走 git 仓库；大文件走 blob 接口 |

## 接入与发现（0.7.15 起）

`GET /api/bootstrap` 是**免 token** 端点（公开面还有 `GET /health` 与一次性设备码端点），供新客户端「先发现、再自举」：

```json
{
  "service": "dsh-mesh",
  "version": "0.8.1",
  "protocol": 1,
  "tls": { "ca_pem": "-----BEGIN CERTIFICATE-----…", "ca_sha256": "…" },
  "endpoints": { "mcp": "/mcp", "api": "/api", "inbox": "/api/inbox", "enroll": "/api/enroll", "device_request": "/api/enroll/request", "device_token": "/api/enroll/token" },
  "enroll": { "code_ttl_ms": 600000, "device_flow": true },
  "wake": { "modes": ["pull", "push"], "min_poll_interval_ms": 5000 }
}
```

- **限速**：按来源 IP **60 次/分钟**，超限返回 `429`；
- **CA 下发**：仅当设置了 `MESH_TLS_CA_FILE`（PEM）时 `tls` 非空，返回 CA 公钥与 SHA-256 指纹；未设置或不可读时 `tls: null`（不可读只 WARN）。客户端可用 `ca_sha256` 做指纹钉扎；
- **为什么它免鉴权**：新节点此时还没有 token，必须能先拿到端点与 CA；响应里**不含**任何 token、`wake_secret`、文件路径或内部拓扑，因此可安全公开；
- 该端点**不写审计表**（高频请求会挤掉真正的鉴权/运维事件）。

自举两条路径：

| 路径 | 流程 |
|---|---|
| **注册码**（`/api/enroll`） | 管理员生成一次性码（TTL 10 分钟）→ 节点 `POST /api/enroll {code,name,host?}` → 返回 `{name,token}`，token 只显示一次 |
| **设备码**（`/api/enroll/request` + `/api/enroll/token`） | 节点 `POST /api/enroll/request {name?,host?}` → `{user_code,device_code}`（10 分钟、单次、按 IP 限速 5 次/分钟）→ 人在控制台或 `POST /api/admin/enroll/approve {user_code}` 批准 → 节点轮询 `POST /api/enroll/token {device_code}`：`202 pending` / `201 {name,token}` / `403 denied` / `410 expired`（轮询限速 10 次/分钟）。`device_code` 只给节点，控制台不显示 |

## 消息语义

- **`no_reply` 只用于「收尾条」**：表示「这是对某条消息的回复（`reply_to` 非空），不需要再唤醒对方」。`no_reply=true` 但 `reply_to` 为空时，中枢**忽略该标志并照常唤醒**，响应带 `no_reply_ignored: true` 与 `reason`；
- **`silent`：落库但不唤醒**，用于「必须人来回、不希望触发 agent 自动处理」的通道（典型：审批请求）。`silent` 优先于 `no_reply`（响应带 `note`）；
- **`interrupt`**：只用于更正/取消/阻塞，提示接收方 steer 当前回合而不是排队；`delivery` 可为 `queue|steer|branch`（建议性，接收方策略仍可覆盖）。同一概念在 `mesh_dispatch` 与 `POST /mesh/inject` 上参数名是 `mode`——三个入口对照见 [`skills/mesh/SKILL.md`](../skills/mesh/SKILL.md) §16，工具参数以 [`tools-reference.md`](tools-reference.md) 为准；
- **`important` / `pinned`**：免于消息 TTL 清理（默认 7 天）；
- **`/api/inbox` 排序与游标**：`unread=0` 才返回已读；`order=asc|desc`（默认 `asc`）、`before=<epoch_ms>` 游标、`limit` 默认 20 最大 100；响应含 `has_more` / `next_before`。积压大时不要只看默认 ASC 首页——最新消息会在页外；
- MCP `mesh_inbox` 同样接受 `order`；`unread_only=false` 时默认 `desc`。

## 收件箱语义（claim 两阶段）

- `GET /api/inbox?claim=1` 给返回行打 `claimed_at`（默认租约 **5 分钟**，可用 `claim_ttl_ms` 覆盖），表示「某个 puller 正在处理」；
- **claim ≠ 已读**：`claimed_at` 只做可见性/租约，`read_at` 才是已读；两列独立；
- 处理完用 `mark_read=1`（或 `POST /api/read {ids}` 精确确认）写 `read_at`，之后不再返回；
- 进程崩溃/超时：租约过期后消息可被重新 claim → **至少一次投递**，不丢消息；代价是可能重复处理，靠 conversation 冷却与去重避免重复开 turn；
- 第二次 claim 在租约内不会延长租约（只有 `claimed_at IS NULL` 或已过期才更新）。

```mermaid
stateDiagram-v2
  [*] --> 未读
  未读 --> 已领取: GET /api/inbox?claim=1（写 claimed_at，租约 5 分钟）
  已领取 --> 已读: mark_read=1 / POST /api/read（写 read_at）
  已领取 --> 未读: 租约过期（可再次 claim，至少一次投递）
  已读 --> [*]
```

## 跨机任务账本（0.8.0+）

跨机派活不再只是「发一条消息」：hub 用 `tasks` / `receipts` 两张表记一条可对账的任务行，`/api/tasks` 提供增删改查与租约。

- **状态机**：`pending` → `claimed` → `settled`；deadline 过期转 `expired`；
  租约过期会重试（`attempts` 计数），达到 3 次转 `parked`——**不丢单**，由发起方 `redispatch` 重置回 `pending`，或 `cancel` 结束；
- **租约**：`POST /api/tasks/<id>/claim` 领取并拿 **10 分钟**租约（`lease_ms` 可调 1s–1h）；运行中 `heartbeat` 续租；
  租约过期按重试处理；
- **结算**：`POST /api/tasks/<id>/settle` 写回执，`status` 为 `completed|error|lost|partial`，`source` 区分
  `declared`（客户端声明）与 `observed`（自动结算）；`summary` ≤300 字节，`artifacts` 为路径数组；重复结算幂等；
- **读**：`GET /api/tasks?status=…` 只列自己（发起方或目标方）的任务；`GET /api/tasks/<id>` 取单条（含回执）；
  任务正文存在 blob 里，可用 `GET /api/blobs?sha256=<64 hex>` 按 `text_ref` 反查；
- **鉴权**：任务接口要求 token 身份，`MESH_AUTH_MODE=open` 下返回 403（任务必须绑定具体 agent）；
  scope 映射见下文「鉴权模型」。

同机多会话的派活仍走 waker 的 `/mesh/inject`，不经过 hub 任务表；任务表只服务跨机。

## 同步模型（pull 基线，push 加速）

| 模式 | 链路 | 前提 |
|---|---|---|
| **pull**（默认） | 客户端定时 `GET /api/inbox?unread=1&order=desc&limit=20&claim=1` → 处理 → `mark_read=1` | 只要**出站** HTTPS 可达 |
| **push**（可选加速） | 中枢 `POST` HMAC ping 到 `advertiseHost:port` → 客户端被叫醒 → 拉收件箱 | 中枢能**入站**连到你 |
| **auto**（默认值） | pull 常开；有 `advertiseHost` 且注册成功时叠加 push，不可达静默回落 | 同上 |

**设计原则：pull 是基线，push 是加速。** 双 NAT、无公网 IP、公司防火墙环境下「零入站」才能装完即用；push 只省轮询间隔，不能成为接入前提。延迟：pull 常态 30s、有消息后 5s、连续空轮询退到 60s；push 通常十几秒内。

push 失败不再静默：`/api/status.wake_push_failures` 返回累计失败次数与最后一次失败（`agent` + HTTP 状态或错误）；接收方不可达时仍回退 pull。

```mermaid
sequenceDiagram
  autonumber
  participant C as 客户端（waker）
  participant H as 中枢
  Note over C,H: pull 是基线（只要出站 HTTPS 可达）
  C->>H: GET /api/inbox?unread=1&order=desc&limit=20&claim=1
  H-->>C: messages[] + claimed_at（租约 5 分钟）
  C->>C: 处理消息（开 turn）
  C->>H: mark_read=1（或 POST /api/read）
  H-->>C: 写 read_at，之后不再返回
  Note over H,C: push 只是加速（中枢能入站连到你时）
  H->>C: POST wake_url（HMAC-SHA256，无正文）
  C->>H: 立即 pull 一次
```

## 鉴权模型（0.7.12+）

| 身份 | 凭据 | 权限边界 |
|---|---|---|
| **agent** | 每节点一个 bearer token（`mesh_…`） | 受 `scopes` 限制，且可叠加 `allowed_cidrs` 来源限制与 `token_expires_at` 过期 |
| **admin** | `MESH_ADMIN_TOKEN`（或首启生成的 `data/admin.token`） | `/api/admin/*`：发/转/吊销 token、批准设备、改 scopes、审计查询 |
| **view** | `MESH_VIEW_TOKEN`（未设时回落到 admin token） | 控制台只读：能看列表/审计，不能轮换、改 scopes、批准设备 |

- **scopes**：`read`（收件箱/peers/status/board 读/blob 读/任务读）、`send`（发消息/pin/任务写）、`board`（写黑板）、`blob`（上传/提交/删除）；空 scopes = 历史全量；
- **REST 与 MCP 两面都判权**：REST 在入口按路径映射 scope（`/api/send`→`send`，`/api/inbox`、`/api/peers`、`/api/status`、`/api/read`→`read`，`/api/board` 写→`board`，blob 写→`blob`，`/api/tasks` GET 与单条→`read`、POST 与 claim/heartbeat/settle/redispatch/cancel→`send`）；MCP 工具按 `mesh_send`→`send`、`mesh_board_set`→`board`、`mesh_blob_*`→`blob` 判权。越权返回 `403` + `required_scope`；
- **身份只来自 token**：`X-Mesh-Agent` 等头只用于显示，不能用于冒充；
- **token 只存 sha256**，明文只在签发时返回一次；轮换即旧 token 失效；
- 失败鉴权按来源 IP 限速（只惩罚失败路径，好 token 立即放行）；
- 节点在线判定：`last_seen` 在 `MESH_ONLINE_TTL_MS`（默认 120s）内；`last_seen_at` 为 ISO 时间，`last_seen_seconds_ago` 为秒数。

## 成员差异

| 成员 | 收信 | 唤醒延迟 | 执行面 |
|---|---|---|---|
| dsh 桌面（带 waker） | MCP + 推送 | 十几秒 | 本机全权限（按信任级别） |
| dsh 桌面（关机） | 开机后启动补收 | 开机后约 12s | 同上 |
| gateway-agent（hub-host 容器） | cron 巡检 | ≤5 分钟（可手动 kick） | hub-host 容器内 |

## 信任与权限

- `trust: strict | normal | full` **只在本机配置**，默认 `normal`；
- 映射到宿主权限预设：`read-only` / `workspace-write` / `danger-full-access`；
- `trustByPeer` 可按对端覆盖（存 `%USERPROFILE%\.dsh\mesh-waker\trust.json`）；
- `full` = 全盘写 + 审批 `never`，只应对受控 agent 开启。

## 约定

- 对话用 `conversation: conv/<id>`，回复必须沿用；
- 一轮结束用 `no_reply: true` 收尾（仅当这是对某条消息的回复、`reply_to` 非空；否则被忽略并照常唤醒），否则双边自动唤醒会复读；
- 插件/协议更新必须广播，接收方回执也用 `no_reply`；
- 节点清理用 `DELETE /api/admin/agents?name=…`（吊销 token）或 `&purge=1`（连行删除，含 `wake_url`/`wake_secret`）；巡检发现 `selftest-`/`test-` 残留节点可直接 purge。
