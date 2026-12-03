<!-- drift: waker=^0.11.0 owner=waker -->
# 本机会话协作（不经过中枢）

同一个 DSH 进程里的多个会话可以直接互相投递任务：waker 在 `127.0.0.1:8795` 提供会话发现与注入接口，
全程本地、毫秒级、离线可用。所有端点**只接受 loopback 请求**（非本机返回 `403 loopback only`）。

## 端点

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/mesh/sessions` | 列出本机会话 |
| POST | `/mesh/sessions/create` | 新建会话，可选投首轮任务 |
| POST | `/mesh/inject` | 定向投递一句话 |
| POST | `/mesh/sessions/archive` | 归档（侧栏隐藏，文件保留） |
| POST | `/mesh/sessions/delete` | 从注册表删除（文件可能仍在磁盘） |

### `GET /mesh/sessions`

列出本机会话（最多 80 条，按最后活动排序）：

```json
{
  "ok": true,
  "sessions": [
    {
      "id": "session-…",
      "title": "<session-title>",
      "cwd": "<workspace>",
      "workspace": "--<workspace-slug>--",
      "last_active": 1793167809000,
      "live": true,
      "archived": false,
      "known": true
    }
  ]
}
```

- `title` 从会话日志里恢复（首次扫描较慢，之后走缓存 `~/.dsh/mesh-waker/sessions-index.json`）；
- `live` 表示该会话当前是否加载在内存里；不在也可注入（会自动 resume）；
- `archived: true` 表示已归档：侧栏隐藏、文件仍在，但列表**照样扫得出来**（列表扫磁盘，不以注册表为准）；
- `known` 表示注册表里有这条会话（`false` 通常是已被删除或从未登记的残留日志）。

### `POST /mesh/sessions/create`

在指定目录（或默认收件目录）新建一个会话，可选地直接投首轮任务：

```json
{
  "title": "<session-title>",
  "workspacePath": "<workspace>",
  "prompt": "先读 README.md，列出待办（只列不改）。",
  "mode": "queue"
}
```

- `title` 必填（≤60 字符）；
- `workspacePath` 或 `cwd`：**两者都会**被尝试解析/创建工作区；只有解析/创建失败时才回退成「无工作区」会话，
  侧栏因此不显示；显式传 `workspacePath` 更好排错；
- 两者都省略时用 waker 的 `sessionCwd`（收件箱目录）；
- `prompt` 可选：给了就按 `mode`（`queue` 默认 / `steer`）投首轮；不给则只建会话；
- `workspaceTitle` 可选：需要新建工作区时用这个名字。

返回（HTTP 201）：

```json
{
  "ok": true,
  "sessionId": "session-…",
  "title": "<session-title>",
  "workspaceId": "workspace-…",
  "workspacePath": "<workspace>",
  "prompted": true
}
```

`workspaceId` 为 `null` 表示没绑定工作区（侧栏不显示）。

### `POST /mesh/inject`

```json
{
  "session": "session-…",
  "text": "请按 README 核对实现，完成后回报改了哪些行。",
  "mode": "queue"
}
```

- 寻址优先级：`session`（完整 id，可省略 `session-` 前缀）→ 精确标题 → 标题唯一子串；
  歧义或找不到返回 400 并提示用 `GET /mesh/sessions`；
- `mode`：`queue`（排队，默认，等当前回合结束）/ `steer`（插队进当前回合）；
  同一概念在 `mesh_dispatch` 上叫 `mode`、在 `mesh_send` 上叫 `delivery`——三个入口的对照见 `skills/mesh/SKILL.md` §16，工具参数以 `docs/tools-reference.md` 为准；
- 返回 `{"ok":true,"sessionId":"…","title":"…","mode":"queue"}`，并写入 waker 日志 `injected … into local session …`。

**`digestQueued`（重要）**：当部署开了 `digestDelivery: 'on'` 且 `mode` 为 `queue` 时，任务**不会被注入**，
而是只公告到任务板上，返回体带 `"digestQueued": true`。这类任务（`declaredOnly`）**只有 `mesh_complete`
能结算**——`turn/end` 永远不会自动结算它。需要自动结算就用 `mode: 'steer'`，或关掉 `digestDelivery`。
字段语义与「看到 ≠ 签收 ≠ 做完」的完整说明见 `docs/task-status.md`。

- **锁优先于 digest**：目标工作区被别的会话持锁时，任务是进 `waiting-lock` 而不是进 digest，
  与 `mesh_dispatch` 的顺序一致。并发保护不因投递时机优化而让步。

### `POST /mesh/sessions/archive`

```json
{ "session": "session-…" }
```

- 支持 `session` 完整 id 或 `title`（与 inject 同一套寻址）；
- 走工作区注册表的归档：侧栏隐藏、会话文件保留；
- 成功返回 `{"ok":true,"sessionId":"…","title":"…"}`；找不到目标或注册表拒绝时返回 400，原因在 `error` 里。

### `POST /mesh/sessions/delete`

```json
{ "session": "session-…" }
```

- **只认完整 id**（不接受标题寻址，这是与 inject/archive 的差别之一）；
- 先试注册表的 `deleteKnown(id)`，没有该方法或失败时退回 `delete(id)`；
- 返回 `{"ok":true,"sessionId":"…","method":"deleteKnown"}`；
- 注意：两种方法都不可用时仍返回 200 且 `method:"unknown"`（已知缺陷，调用方需自行确认结果）；
  **不会关闭正在运行的会话**，也不清理 `conversations.json` 里指向该 id 的绑定。

### archive 与 delete 的差别

| 端点 | 语义 | 侧栏 | 会话文件 | 绑定/运行中会话 |
|---|---|---|---|---|
| `archive` | 隐藏 | 消失 | 保留 | 不处理 |
| `delete` | 从注册表删除 | 消失 | 可能仍在磁盘 | 不清理（已知限制） |

## 何时用本接口，何时用中枢

| 场景 | 用哪条 |
|---|---|
| 同机会话派活、收结果 | **本接口**（毫秒级、离线可用） |
| 跨机器 / 对方可能不在线 | 中枢 `/api/send`（持久化、开机补收） |
| 需要审计、令牌与权限 | 中枢（带 scopes 的 agent token） |

## 已知限制

- 只在同一 DSH 进程内有效；DSH 关闭时注入请求直接失败（无持久队列）；
- 目标会话会被真正执行一轮，注意成本；
- 标题依赖会话日志可读；损坏或过旧日志可能没有标题，此时用 id 寻址；
- `/mesh/sessions` 固定截断 80 条、无分页/过滤参数，会话变多时只能靠标题猜；
- `delete` 不处理 live 会话与绑定，且无可用删除方法时会假成功（返回 `method:"unknown"`）。
