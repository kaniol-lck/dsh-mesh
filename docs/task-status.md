<!-- drift: waker=^0.10.0 owner=waker -->
# 任务状态字段契约

> 适用范围：`/mesh/tasks/<id>`、`/mesh/status.pendingTaskList`、`tasks.jsonl` 的字段。
> 这些字段是**跨边界契约**：waker 写，L1 / 看板 / 脚本读。改语义必须同时改读取方与本文。

## 1. 两个正交维度

一条任务由两件事共同描述，不要混成一个：

| 维度 | 取值 | 含义 |
|---|---|---|
| 投递方式 | `declaredOnly: false`（默认） | 任务**被注入成一个回合**，`turn/end` 会自动结算 |
| | `declaredOnly: true` | 任务**只被公告**（digest），只有 `mesh_complete` 能结算 |
| 结算状态 | `pending` / `started` / `settled` / `stalled` / `cancelled` | 生命周期 |

`declaredOnly` 由 `digestDelivery: 'on'` + `mode: 'queue'` 共同决定。`mode: 'steer'` **永远不**变成
`declaredOnly`——steer 立即注入。

## 2. 「看到了」不等于「开始了」，更不等于「做完了」

四个时间戳各有各的含义，**不可互相替代**：

| 字段 | 什么时候写 | 证明了什么 | **不能**证明什么 |
|---|---|---|---|
| `notifiedAt` | digest 通知已投给会话 | 公告发出去了 | 有人看见 |
| `seenAt` | 该会话开了回合（仅 digest 任务） | 板子被读过 | 这个回合在做这单 |
| `ackedAt` | 显式 `mesh_ack` | 被签收 | 做完了（ack 只是「我看到了」） |
| `startedAt` | 注入型任务被回合认领 | 回合真的在跑这单 | — |
| `settledAt` | 结算（自动或 `mesh_complete`） | 结束 | — |

**`declaredOnly` 任务不会出现 `started` / `startedAt`。** 它只有 `pending` →（`mesh_complete`）→ 结算。
判断「这条被接单了吗」应该读 `seenAt` / `ackedAt`，而不是 `started`。

为什么这么定：曾经 `turn/start` 会给所有公告任务写 `started`。会话开一个回合，连续派进来的 N 单
就全部变成 `started`，看起来都有人管，实际最多干了一单。更糟的是 `startedAt` 当时被当作结算终态，
于是这次「看一眼」把任务从唯一的看门狗里摘了出去——而那个看门狗以为 stall 看门狗会接手，
stall 看门狗则根本不监视公告任务。两个看门狗都以为对方在看。

## 3. 监控：两种沉默，两种报告

| 情况 | 判定 | 落盘 | 通知派单方 |
|---|---|---|---|
| 窗口内 | `CLAIM_OK` | — | 否 |
| 无人碰过，超窗口 | `CLAIM_WARN`（日志 `unclaimed`） | `claimWarnedAt` | 是 |
| 无人碰过，超 2× 窗口 | `CLAIM_STALL` | `status: stalled`, `stalledReason: unclaimed` | 否 |
| **读过或签收过，仍未声明** | `CLAIM_UNFULFILLED`（日志 `unfulfilled`） | `unfulfilledAt`, `stalledReason: acknowledged-not-declared` | **是** |

最后一行是关键区分：**「没人碰过」和「读了没交」是两种不同的失败**。前者可能是投错了会话，
后者是 worker 明确接了却没交付。把后者记成前者，会让「谁该负责」失去答案。

只有 `settledAt` 或 `claimDismissedAt`（派单方显式 dismiss）能让任务离开监控；
`ackedAt` / `seenAt` / `startedAt` 都不算。

## 4. 连派多单是正常用法

往同一个会话连续派多单是设计支持的（正是 digest 降噪的用途）。它带来的唯一额外要求是：
**公告出去 N 条、只声明了其中一部分时，剩下的必须能被看见**。§3 的后两行就是为此存在。

如果一单必须自动结算（不依赖对方记得 `mesh_complete`），用 `mode: 'steer'`，
或让部署关掉 `digestDelivery`。

**digest 是排队消息，不是即时通知。** 它可能排在长回合之后很久才被读到，届时候选任务早已结算。
waker 无法撤回已进入宿主队列的消息，所以正文自带失效判据（「先核对再动作，以 `mesh_tasks` 当前
状态为准」），并且注入前会重读注册表剔除刚结算的条目。**读到 digest 后先查当前状态，不要直接签收。**

## 5. `/mesh/inject` 与 `mesh_dispatch` 同义

两个入口是同一条路，规则必须一致：

- **锁优先于 digest**：任务若因工作区锁需要等待，就进 `waiting-lock`，不进 digest；
- **返回体必须带 `digestQueued`**（`true` 时）：告诉调用方「这条只上板、不注入、只有
  `mesh_complete` 能结算」。缺这个字段时，调用方无法区分「真投递」与「只公告」。

## 6. 读状态而不是读日志

`/mesh/status.pendingTaskList` 每项含：`taskId`、`sessionId`、`status`、`createdAt`、
`declaredOnly`、`seenAt`、`ackedAt`、`notifiedAt`、`requester`、`injectedAt`、`receipt`、`baselineTurn`。

`/mesh/tasks/<id>` 另有看门狗记账字段：`claimWarnedAt`（已发过 `unclaimed` advisory）、
`unfulfilledAt`（已发过 `unfulfilled` advisory）、`stalledReason`。它们都是**一次性**的：置位后
同一条任务不会再报第二次。要判断「为什么这条现在不响了」，先看这些字段，而不是以为扫描没跑。

`status` / `createdAt` 取自 registry 行。这个视图曾经直接投影生命周期对象，导致 `status` 恒为空、
`createdAt` 缺失，「卡在哪一步」只能翻 `tasks.jsonl`——**能在状态接口里回答的问题，不应该要求人去读日志**。
