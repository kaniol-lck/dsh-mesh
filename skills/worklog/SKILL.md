---
name: worklog
triggers: [轮换, rotate-session, 交接, tool-doctor, check-team, 缺陷回流, 待办, 路线图]
description: 给多会话/多 agent 项目用的轻量台账工具链：`todo/<角色>.md` 记待办与验收、`WORKLOG.md` 记叙事与决策、`roadmap.mjs` 生成路线图与阶段性关口、`defects.mjs` 做缺陷回流统计；也管会话轮换（`rotate-session`：交接件、轮换反馈、安全点）、登记表对账（`check-team`）、写待办（`add-todo`）与工作区工具自检（`tool-doctor`）。当需要跨会话分工、机械判定「哪些做完=能力闭环」、把会话交接给新会话，或要轮换/自检工作区工具时使用。
whenToUse: 多个 agent 会话并行做一个项目；需要可审计的任务台账；需要把路线图/里程碑自动生成；需要统计反复出现的同类问题以决定何时立规；用户说「轮换 / 交接会话」或 `[轮换提醒]` 已到；怀疑工作区工具是过期副本
---

# worklog：agent 项目的台账与总览

## 1. 为什么 agent 项目需要台账

多个会话并行时，「谁在做什么、什么做完了、什么卡住了」不能靠记忆：
会话会重启、上下文会丢、协作方只能看到文件。台账把状态落成**文件**，
让任何会话（或人）随时能读、能派活、能验收。

## 2. 三层结构

```
<worklog-dir>/
  todo/<role>.md     ← 最小可派活单位：一条一行，可被脚本解析
  WORKLOG.md         ← 叙事与决策：为什么这么做、事故、发布记录
  gates.json         ← 可选：阶段性验收定义
  checks.json        ← 生成物：门禁检查缓存（供看板读取）
  roadmap.html       ← 生成物：本地看板（`--no-html` 可关闭）
<out>                ← 生成物：ROADMAP.md 的自动段（放在仓库根或上级目录）
```

- `todo/<role>.md`：每个角色/会话一个文件，避免同文件并发写；
- `WORKLOG.md`：只写「发生了什么、为什么」；任务状态不放这里；
- `ROADMAP.md`：由脚本生成，**不要手改**自动段；
- `roadmap.html`：默认生成的本地看板。宿主若自带看板生成器（例如本仓的 `board.html`），用 `--no-html` 关掉它，避免两份 HTML 各自漂移。

## 3. 条目格式

```markdown
<!-- session: backend · updated: 2026-10-30 -->
- [P1] 用户表迁移 —— 增加 profile 字段并回填；验收：空库与已有库都能跑通；状态：进行中；归属：backend；进展：2026-10-30；功能：后端
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `[P0|P1|P2]` | 是 | 优先级 |
| 标题 —— 说明 | 是 | `——` 分隔；说明写「为什么/影响面」 |
| `验收：` | 是 | 必须可被命令或肉眼逐条核对 |
| `状态：` | 是 | `未开始` / `进行中` / `已完成` |
| `归属：` | 建议 | 负责的角色/会话；缺省用文件名 |
| `进展：` | 进行中必填 | `YYYY-MM-DD`，14 天内有效 |
| `功能：` | 可选 | 聚合用的标签（自由取值，缺省 `未分类`） |

分类优先级：**显式 `功能：` > 标题关键词 > `未分类`**。显式字段永远优先——关键词规则只用于没写标签的条目，不能覆盖人的判断。

校验口径：默认 `--check` 对缺 `功能：` 只 WARN；`--check --strict` 把「缺 `功能：`」与
「未分类」都判 error（存量条目多时别一刀切，先对新目录/新条目开）。任何解析错误都会打印
`file:line: …` 并以「✗ … 未写入（产物保持旧版本）」结尾——看到它就说明 ROADMAP/HTML 没更新。
要本地强制，跑 `node ~/.dsh/skills/worklog/scripts/install-hooks.mjs --apply` 装 pre-commit hook（默认 dry-run，
`--force` 覆盖他人 hook 前先备份，`--uninstall` 卸载；每个 worktree 各装一次，不联网）。

## 4. 三条硬规则（都来自真实事故）

1. **`进行中` 必须带 `归属` + 14 天内的 `进展`**：否则按待办处理并在 `--check` 里 WARN。
   没有新鲜进展的「进行中」= 僵尸项，看板会长期显示却无人推进。
2. **做完即改账**：完成某条工作**同一轮**把状态改成 `已完成`，并在正文补一行验收证据
   （commit / 测试通过数 / 验证命令）。不要留给协调者事后补——产物完成而台账还写「未开始」，
   是协作里最常见的假象。
3. **回执/状态是线索，产物才是证据**：验收看 commit、测试数、接口行为，不看自我声明；
   自动化回执只说明「那一轮结束了」。

## 5. 关口：哪些做完 = 能力闭环

`gates.json` 用声明式规则回答「完成哪几项就可以发布/算某个能力闭环」：

```json
{
  "gates": [
    { "id": "G1", "name": "接入闭环", "question": "外部客户端能完成一次鉴权读写？",
      "requires": [ { "match": "接入 API" }, { "feature": "接入" } ] }
  ]
}
```

- `{ "match": "标题子串" }`：标题包含该子串的条目**全部完成**才算满足；
- `{ "feature": "标签" }`：该功能下全部条目完成才算满足；
- 脚本机械判定，输出 `✅ 达成` 或 `⏳ m/n` 与「还差什么」；
- 匹配不到任何条目时 `--check` 会 WARN（标题改过？），记得同步改 gates.json。
- **`check` 判据（常驻约束）**：`{ "check": { "label": "配置键覆盖", "command": "node scripts/check-config-docs.mjs" } }` 每次求值都真跑命令，exit 0 才算满足；`--check`/`--json` 默认跑、`--write` 不跑（显示「未运行」），`--no-checks` 跳过，`--fail-on-check` 让失败影响退出码，`optional: true` 只 WARN；`timeoutMs` 默认 60s。适合「文档与代码一致」「配置键都有文档」这类**永远为真才算合格**的约束。
- **只用 `match` 胶囊清单**：每个胶囊指向**具体待办标题子串**，不要用 `feature`/功能标签——同功能新增条目（哪怕只是后续跟进项）会让已绿关口回退；`--check` 对 feature 判据输出 WARN。
- 未达成的关口会在 ROADMAP 的「**待办聚合**」里展开成胶囊表格（未完成在前），后面跟「**下一步 Top**」：未完成 P1 按归属聚合（每组 ≤3、总 ≤12；无 P1 时退化为 P2）。人读视图与 `--json` 的 `gates[].capsules` / `nextUp` 来自同一份计算。

## 6. 缺陷回流

`defects.mjs` 统计反复出现的问题，**脚本不会自动改约定**：

- 确定源：`WORKLOG.md` 里的 `DEFECT: <签名> · <域> · <证据> · <blocking:yes|no>` 行；
- 推断源：命中「修复/漂移/坑/失败/超时/不一致」的行（只计数，不决定 READY）；
- 同类达到 `--threshold`（默认 3）才标 `READY FOR PATCH`，这时才起草约定补丁。

## 7. 用法

```bash
# 生成/检查（默认 ./.worklog、../ROADMAP.md、<worklog-dir>/gates.json）
node ~/.dsh/skills/worklog/scripts/roadmap.mjs --write
node ~/.dsh/skills/worklog/scripts/roadmap.mjs --check   # 0 一致 / 1 漂移 / 2 配置问题

# 自定义路径
node ~/.dsh/skills/worklog/scripts/roadmap.mjs --write \
  --worklog-dir ./.worklog --out ../ROADMAP.md --gates ./.worklog/gates.json

# 可选：版本一致性（源码常量 vs package.json）
node ~/.dsh/skills/worklog/scripts/roadmap.mjs --check \
  --version-file src/version.ts --version-key APP_VERSION --version-package package.json

# 缺陷台账
node ~/.dsh/skills/worklog/scripts/defects.mjs --scan --worklog-dir ./.worklog
```

本节命令一律写**安装后的入口**（`~/.dsh/skills/worklog/scripts/`）：它在任何目录都成立，
不依赖当前工作区里有没有壳。工作区的 `.worklog/bin/<tool>.mjs` 是可选转发壳，见 §9「入口在哪」。

`--write` 对并发安全（临时文件 + rename，`<worklog-dir>/.roadmap.lock` 互斥；拿不到锁只 WARN 并退出 0）。

`--json` 的关键字段（稳定契约，改字段要同步本文档）：

| 字段 | 形态 | 说明 |
|---|---|---|
| `counts` | 对象 | `total / P0 / P1 / P2 / done / inProgress` |
| `features` | 数组 | `[{name, total, open, done, topPriority, owners}]` |
| `gates` | 数组 | `[{id, name, question, met, total, satisfied, blocking, capsules}]`；`capsules` 为 `[{title, status, owner, feature}]`，未完成在前 |
| `nextUp` | 数组 | 下一步建议 `[{priority, title, owner, feature}]`：未完成 P1 按归属聚合（每组 ≤3、总 ≤12），无 P1 时退化为 P2 |
| `gatesPath` | 字符串 | 关口定义文件路径 |
| `unclassified` / `entries` | 数组 | 未分类标题；每条含 `liveInProgress` / `demoteReason` |

## 8. 示例

`examples/` 是一个最小可跑项目：

```bash
node scripts/roadmap.mjs --worklog-dir examples --out examples/ROADMAP.md \
  --gates examples/gates.example.json --write
```

生成结果见 `examples/ROADMAP.md`。

## 9. 轮换会话（`rotate-session.mjs`）

**什么时候用**：会话太长（上下文腐化）、角色要换人、或收到 `[轮换提醒]`（waker 的轮换看门狗只会**提醒**，执行靠这脚本）。轮换 = 把老会话的上下文落盘成交接件 → 新建会话 → 认领 → 归档老会话，并保证老会话的尾巴（未结任务/未签收回执/进行中待办）交到新会话。

**怎么定位工作区**（脚本不假设自己住在 `<repo>/.worklog/bin/`）：

- `--workspace <slug>` → 用 `~/.dsh/mesh-waker/workspaces.json[slug].cwd` 当仓库根；
- 不给 `--workspace` → 从**当前目录向上**找第一个含 `.worklog/` 的目录；
- 规范入口是**安装后的绝对路径** `node ~/.dsh/skills/worklog/scripts/rotate-session.mjs`；
  工作区的 `.worklog/bin/rotate-session.mjs`（历史上也叫 `rotate.mjs`）只是**可选转发壳**。

**入口在哪**（同一能力只有一份实现，入口可以有壳）：

- **规范入口**：`node ~/.dsh/skills/worklog/scripts/rotate-session.mjs …`——装好技能就存在，**跨工作区都成立**；
- **可选别名**：`<工作区>/.worklog/bin/<tool>.mjs`，正文带 `// MESH-TOOL-SHELL` 标记，把参数原样转发到上面那份实现。
  **有壳可以用，但壳不是前提**——它可能根本不存在，别把「本工作区没有壳」当成「本机没有能力」；
- **自检**（任何目录都能跑，有输出 = 已安装）：

  ```bash
  ls ~/.dsh/skills/worklog/scripts/rotate-session.mjs      # Windows PowerShell 同一条命令可用
  ```

  没装就先装技能包：`npm i dsh-mesh-skills && node node_modules/dsh-mesh-skills/bin/install.mjs`。
- **装技能 ≠ 补壳**：`install.mjs` 默认只把技能装到 `~/.dsh/skills/`；要顺手给工作区补壳，加
  `--workspace <dir>`（可重复）。默认**只补缺失的**，已存在的文件跳过并报告，`--force` 才覆盖，
  `--dry-run` 只打印计划。补壳是可选便利，**不是轮换的前置条件**。

**七步**（前两步是预检，不过就退 1、什么都不改）：

1. **安全点**：本工作区无在飞任务、工作树干净、无未推送提交、门禁绿（`--role` 时只看该 worker 的未结任务，别的会话有单不卡你）。两条容易踩的判据：**「工作树」按 `git worktree list` 取全部**——主树 + `.wt/<短名>` 都是同一仓的 linked worktree，子树上 worker 正在改的文件同样会在轮换里丢失，所以协调模式**任一树有未提交改动即失败**，`--role` 时主树与该角色自己的树（目录名/分支名等于 `<role>` 或以 `<role>-` 开头）必须干净、别人树脏只进 notes；**在飞任务按会话 cwd 归属，会话索引里查不到的默认按「本工作区在飞」处理**（fail-closed——索引异步落盘、归档会话、别的机器上的会话都查不到，查不到不等于不属于本区），要放行得显式 `--allow-unknown-sessions`，且放行的每一条都进 notes；
2. **交接件**：`.worklog/handoff/<slug|role>-<YYYY-MM-DD>.md`，六节必须齐——`当前状态 / 在飞 / 未完成 / 决策 / 下一步建议 / 轮换复盘`；
3. **新建会话**（显式 `workspacePath`，防静默落到默认工作区）；
4. **校验**：create 响应回显的 cwd 必须等于工作区根；
5. **认领**：协调走 `POST /mesh/coordinator/claim` → approve（永久项不被降级）；worker 走 `POST /mesh/workspaces/workers`；
6. **归档老会话**（archive，不是 delete；失败重试并用 `GET /mesh/sessions` 复核 `archived:true`）。**但执行者通常就是被轮换的会话自己**——DSH 对仍在回合内的会话返回 `HTTP 400`，重试没有意义。脚本用 `DSH_SESSION_ID` 识别这种情形并**移交**：跳过归档、把完整命令写进第 7 步的交接正文，由新会话在自己的回合里执行并复核。这时退出码仍是 0，但收尾以「新会话确认 `archived:true`」为准；
7. **轮换交底（交接件 + 老会话尾巴）**：投给新会话的正文必须**分别**给出两个路径——**交接件** `.worklog/handoff/<slug|role>-<日期>.md`（六节正文，第 2 步验过的那份）与**老会话尾巴** `rotation-feedback-<日期>.md`（只列未结任务/未签收回执/进行中待办）。尾巴 0 项只表示「没有欠账」，**不代表交接件为空**；交接件缺失是异常，正文必须明说、不许退化成只给尾巴清单。投递走 `POST /mesh/inject`，把「你是新协调 / 交接件在哪 / 尾巴在哪 / 归档命令（若已移交）」发给新会话；`/mesh/inject` 是 waker 自带的，不依赖工作区里有没有派发脚本；只有在旧版 waker 缺该端点时才退回 `mesh-dispatch.mjs`。**两条路都失败就退 1**——交接没送到等于轮换没完成。

**`## 轮换复盘` 是必做项**：有坑逐条列「坑 + 落点」；没坑也必须写「无坑」并附你跑过的核对命令/输出。空标题会被预检判红——骨架生成器故意不填它。

**`--role <role>`（worker 轮换）**：老会话取 `workers[role].sessionId`，交接件用 `<role>-<日期>.md`，注册表走 worker 端点。和协调轮换同样的七步，只是安全点只盯本会话，工作树也只看主树 + 该角色自己的树。

**开关**：不带 `--apply` 一律 dry-run（只打印计划 + 本次记下的 notes）；`--allow-unknown-sessions` 放行「会话索引里查不到」的在飞任务（默认 fail-closed 拦下，放行也逐条记 notes）；`--draft-handoff` 先出骨架（与 `--apply` 一起才写盘，`下一步建议`/`轮换复盘` 仍要人工补）；`--keep-old` 建新但不归档老会话；`--skip-gates` 只跳门禁；`--no-wait` / `--retry-delay <ms>` 控归档重试；`--selftest` 在临时目录建一个一次性会话验证「create → 校验 cwd → archive」，**不碰注册表**。

**失败处置**：第 3 步之后任何一步失败 → 归档刚建的新会话、注册表保持原样，老会话继续用。归档没成功**不算轮换完成**（退 1），因为侧栏会出现两个同名会话。

**政策**：执行是自动的、评估由协调会话做、**人工只批准**（owner 2026-11-29）。不要等别人来跑脚本——收到提醒的会话自己评估安全点并征求批准。

## 10. 登记表对账（`check-team.mjs`）

**什么时候用**：登记表（`.worklog/team.json`）里写了「谁负责什么、向谁汇报、现在用哪个会话」，而这些会被悄悄打破——轮换换了会话、角色被删、汇报链指向不存在的人。**轮换写入侧**是 `lib/team-registry.mjs`（`rotate-session` 调它），**读取核对侧**就是这个脚本；只有写没有核，登记表几周后就是过时文档。

```bash
node ~/.dsh/skills/worklog/scripts/check-team.mjs            # 人读摘要
node .../check-team.mjs --json                                # 机器可读
node .../check-team.mjs --md                                  # 生成 Markdown 表
node .../check-team.mjs --repo <dir> | --workspace <slug>     # 指定目标工作区
```

七项检查：T1 必填字段、T2 id 唯一且与 `roles.json` 的 owners 一致、T3 汇报链指向存在的人、T4 每人恰好一个 active 会话、T5 active 会话与 `workspaces.json` 一致、T6 active 会话未归档（waker 不可达时降级 WARN，不误判）、T7 非 active 会话必须带 `archived` 或 `until`。

**退出码**：0 全过（可含 WARN）、1 有 FAIL、2 登记表/注册表读不到。`--help` 零副作用；默认只读，不写任何文件。

## 11. 写待办（`add-todo.mjs`）

**为什么有它**：解析器只认「`；`段首」的字段，把 `验收：` 写在句号后面会**静默并入上一段正文**，`roadmap --check` 只报一句「missing 验收：」。实测同一会话半天犯了 4 次，每次多一个「写入 → 判红 → 定位 → 改 → 重跑」的来回。

```bash
node ~/.dsh/skills/worklog/scripts/add-todo.mjs --role docs --entry-file entry.txt
node .../add-todo.mjs --role docs --text '- [P2] …；验收：…；归属：docs；状态：已完成；进展：2026-11-30'
node .../add-todo.mjs --role docs --entry-file entry.txt --dry-run
```

它做两件事：把句号/逗号紧跟字段名的情况**归一成 `；` 段首**；再用与解析器同构的规则校验（必填 `验收`/`归属`/`状态`、`进行中` 必须带合法 `进展`），不合法就拒绝、**不落盘**。`--repo` / `--workspace` 可指定目标工作区。

## 12. 用工模式：按单派生，不长期持有 worker

**为什么要写这一节**：长期持有的 worker 会话会腐化——实测出现过四个 worker 分别闲置 3 / 3 / 4 / **17 天**，
它们的内存里是十几天前的上下文，唤醒来也只能重新摸索；而协调者因为"派出去还要解释半天"，
**自己动手变成了默认动作**，越界的成本就是这样一点点累积起来的。

### 默认模式：一单一会话，收工即归档

```
派单 → 派生一个新会话（专用 cwd / 分支）→ 它做完 → 收产物 + 收尾 → 归档会话 + 删工作树
```

- **上下文干净**：它只装这一件事，不会被上一件事的判断依据污染；
- **边界由 cwd 决定**：不是靠它"记得自己不该改别的目录"，而是它**在物理上就在另一棵树里**；
- **不欠账**：没有"这个 worker 上次干到哪"这种需要记住的状态。

长期持有的固定 worker 只留给**常设职责**（例如持续接收某类巡检单的会话）。判据：如果这个角色
一周都没有单，它就不是常设角色，改成按单派生。

### 派生时的三个硬性要求

1. **要改代码 → 必须给独立工作树**，不要让它在主工作区的 HEAD 上开分支（事故原型见 `spawn` 技能的
   「工作树隔离」：worker 改了主工作区 HEAD，父会话随后把自己的提交和 worker 未复核的提交一起推上主线）；
2. **`--cwd` 传工作树的父目录**（如 `.wt`），不要传 `.wt/<短名>`——「一个 cwd 一个工作区」的模型只做
   精确匹配，传具体子树会给每棵树各建一个 slug；
3. **brief 第一行写清真正的仓库根**：「你的仓库根是 `.wt/<短名>`，先 `cd` 进去；在 `.wt` 根上跑
   `git`/测试会失败」。

### 派生不是免费

每个独立 cwd 都会在工作区注册表里多一个 slug，任务与回执会落到机器级账本而不是项目账本。
记录查找是「工作区层 → 机器层」逐级回退的，所以**回执不会丢**，多出来的只是登记噪音。
接受这个代价，换取"worker 改不到主线"。**两者不可兼得**。

### 反模式（都真实发生过）

| 反模式 | 后果 |
|---|---|
| 协调者自己改别的角色目录，并提交 | 目录归属失效，且账本会被记成"那个角色做的"，**记录掩盖了越界** |
| worker 长期不在线，协调者顺手代做 | 无人复核，也没有"就地"记录，事后无法审计 |
| 把"结果正确"当成"过程正确"的替代品 | 测试全绿不等于流程合规；两者是不同维度 |
| 只在有机械门禁的地方守规矩 | 散文约束会退化成建议——所以关键约束要写成脚本，不要写成提醒 |

## 13. 工作区工具自检（`tool-doctor.mjs`）

`.worklog/bin/` 下有几个脚本的真实实现**只在技能包里**（`rotate-session` / `roadmap` / `check-team` / `add-todo` / `defects`），工作区那份应当只是**转发壳**。壳可以用 `install.mjs --workspace <dir>` 补缺，但**存量壳大多是历史上手工复制的**，也没有门禁跨工作区巡检——所以它会静默腐化。

```bash
node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs                 # 巡检当前工作区（默认只读）
node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --repo <dir>    # 指定工作区
node ~/.dsh/skills/worklog/scripts/tool-doctor.mjs --apply         # 把判红的换成标准壳（先备份）
node node_modules/dsh-mesh-skills/bin/install.mjs --workspace <dir> # 补缺失的壳（--dry-run 先看计划）
```

**判据**：转发壳（提到技能路径 + `spawnSync`）一律 OK，**允许比标准壳长**（本地定制壳不该被覆盖）；只有「自带实现 / 完全没转发」才判红。

**典型腐化形态**：某工作区的 `rotate-session.mjs` 是几百行的完整副本，`import './lib/...'` 指向一个从未存在的目录——一跑就崩，报错却只是 `Cannot find module`，看不出根因，直到真要轮换时才发现。同类副本可能同时存在于多个工作区（实测两个工作区的副本哈希完全相同）。

**什么时候跑**：收到 `[轮换提醒]` 却跑不动轮换脚本时；接手一个陌生工作区时；怀疑某工具行为与技能文档不一致时。