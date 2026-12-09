---
name: spawn
triggers: [派生, 专项会话, 工作树, 单独开会讨论, 上下文, spawn]
description: 用 spawn 从一个 L1/主导会话派生一层专项会话去处理大主题（重构讨论、方案对比、独立排查、单独开会讨论、专项会），主线只留结论与报告路径，避免主线上下文被稀释；含 --worktree 工作树隔离与清理顺序、brief 写法与边界。当任务预计吃掉半个上下文、要改代码但不想动主线工作树、或用户说「派生/开个专项会话」时使用。
whenToUse: 大重构或架构讨论要连续多轮才见底；项目专项会需要独立战场；独立排查看似与主线无关；主线已开始忘记自己定的约束
whenNotToUse: 单轮就能做完的小改动；需要与主线频繁来回同步的任务（派生后回合同步成本高于收益）；目标工作区不允许新建会话
---

# spawn：派生专项会话

## 为什么

长上下文会**注意力稀释**、会**幻觉**；每次自动压缩都是不可逆的有损重写，会悄悄改变项目方向。
所以大主题不留在主线：派生一个只装这件事的会话，主线只保留「决策 + 验收 + 一句结论」。

判据（详见项目内 `.worklog/docs-internal/context-economics.md`，若存在）：
同一主题已连续 3 轮以上才见底 → 派生；主线开始忘记自己定的约束 → 先轮换，再考虑派生。

## 怎么用

```bash
node ~/.dsh/skills/spawn/scripts/spawn.mjs \
  --title "<专项标题>" \
  --brief <brief.md> \
  [--parent <sessionId>] [--cwd <仓库路径>] \
  [--role-card <角色卡路径>] [--report-dir <报告目录>] \
  [--task-prefix <前缀>] [--allow-nested] [--force] \
  [--apply] [--json]
```

- **默认 dry-run**：只打印计划（父会话、cwd、brief 字节数、在飞派生数），不建会话、不派单；
- `--apply` 才真正建会话 + 派首单；
- `--help` 零副作用。

### 参数

| 参数 | 默认 | 含义 |
|---|---|---|
| `--title` | 必填 | 新会话标题（≤60） |
| `--brief` | 必填 | 专项 brief 文件（空文件拒绝） |
| `--parent` | `$DSH_SESSION_ID` | 父会话 id，回执回到它 |
| `--cwd` | 当前目录 | 新会话工作目录。**要改代码的会话不要传仓库根**，见下节 |
| `--worktree` | 关 | 在 `<仓根>/.wt/<短名>` 建一棵 linked worktree 再派生；自动把 cwd 设为 `.wt`、并在 brief 首行写明真正的仓库根 |
| `--worktree-branch` | `chore/<短名>` | 配合 `--worktree` 的分支名 |
| `--worktree-base` | `dev` | 配合 `--worktree` 的基线 |
| `--worktree-junction` | 关 | 配合 `--worktree`：把 `.worklog` 用 junction 链到主树，建完即可读写账本 |

## 工作树隔离：要改代码就用 `--worktree`

**不给工作树的代价是有事故原型的**：worker 在主工作区 `git checkout -b fix/xxx` 会把**主树 HEAD**
挪走；父会话随后 `git add` + `commit` + `push`，于是自己那份提交和 worker **未复核**的提交一起进了主线。
「显式路径 `git add`」防的是"提交别人的文件"，**防不了"提交到别人的分支"**。

```bash
node ~/.dsh/skills/spawn/scripts/spawn.mjs \
  --title "<这件事的名字>" --brief <brief.md> \
  --worktree <短名> [--worktree-junction] --apply
```

它会做三件事，**步骤顺序不能换**：

1. `git worktree add .wt/<短名> -b chore/<短名> dev`（与本仓共用对象库，不是 clone）；
2. 把新会话的 **cwd 设为 `<仓根>/.wt`**（父目录，**不是那棵树**）——派发侧只做 cwd 精确匹配，
   传子树会给每棵树各建一个工作区 slug；
3. 在 brief 首行插入：`你的仓库根是 .wt/<短名>，先 cd 进去再干活；在 .wt 根上跑 git/测试会失败（那里不是仓库）。`

第 3 步不能省：会话的 cwd 不是仓库根，不告诉它真正的位置，它第一条 `git`/测试就会失败，
然后可能"聪明地"跑回主树——正好绕开隔离。

### 清理：顺序不能反

```bash
cmd /c rmdir .wt/<短名>\.worklog        # ① 先断 junction
git worktree remove .wt/<短名> --force  # ② 再删树
git branch -D chore/<短名>              # ③ 最后删分支
```

如果建过账本 junction，**必须先 `rmdir` 再 `worktree remove`**。反序时 `remove` 可能顺着 junction
把**主树的 `.worklog`** 一起删掉——账本不进 git，删了没有历史可恢复。

### 隔离的代价（不要试图消除）

只要 worker 的 cwd 与主线不同，它就会被登记成**独立工作区 slug**（放仓库外和放 `.wt` 里结果一样），
任务落**机器级** `local/` 层、回执写 `local/receipts.jsonl`。想让它在同一工作区，cwd 就必须是仓根——
那又回到共享 HEAD。**两者不可兼得**；但**回执不会丢**（记录查找是「工作区层 → 机器层」逐级回退的）。
| `--role-card` | 自动探测 | 追加到 brief 首行的角色卡（相对 cwd 解析） |
| `--report-dir` | 自动探测 | 期望产物目录（只写进 brief 提示，不创建） |
| `--task-prefix` | `T` | taskId 前缀（跨区可用 `XJ`） |
| `--allow-nested` | 关 | 允许从派生会话再派生（默认只允许一层） |
| `--force` | 关 | 跳过并发上限（默认 3 个在飞，2 小时窗口） |

## brief 写什么

目标（一句话）/ 范围（改哪些、不改哪些）/ 约束（分支、门禁、不许动的东西）/ 期望产出（报告路径 + 结论格式）/ 需要 owner 决策的点。

## 边界（写进派生会话的角色卡里）

- 只交报告 + 回执，**不写父会话的 todo / WORKLOG**；
- 不改主干、不部署、不碰凭据（具体按目标仓 `AGENTS.md` 的分工）；
- 默认不再派生下一层。

## 注意

- **不按标题查重**：标题只是显示，身份走 session id（本项目已收敛，title 不参与任何判断）。
  防重复靠的是「上一个派生会话**是否还活着**」——读 `/mesh/sessions` 的 `live` / `archived` / `last_active`。
  已有存活派生会话时**默认拒绝**并列出会话 id；确认后加 `--force` 才放行。
- **回执 `lost` 不能证明会话已停**：它只说明这一单的投递没闭环。曾有人据此误判旧会话已死、
  又开了一个同主题会话，实际原会话正在深度分析——两条都被 owner 手动掐掉。判断存活只看 `live` / `last_active`。
- 子会话**首回合排在父会话当前回合之后**才开跑（实测 20 秒到 5 分钟），**不是同步调用**；父会话继续干别的，回执到了再收。
- 父子关系登记在 `.worklog/dispatch/derived-sessions.jsonl`（审计用，2 小时窗口后才让出并发名额）。
- 新会话建好后要等它进 `/mesh/sessions` 索引（实测 6~10 秒）再投递，脚本已内置等待。
- 并发上限 3（2 小时窗口）是**数量**兜底，与存活判据是两件事：前者防开太多，后者防重复开。
