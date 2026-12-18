# Changelog

本项目从 0.1.0 开始记录。格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 SemVer。

> 最新发布：`0.4.6`。

## [未发布]

暂无变更。

## [0.4.6] - 2026-12-18

### Added

- `scripts/check-skill-triggers.mjs`：技能触发键门禁——每个 `skills/*/SKILL.md` 的 frontmatter 必须声明 `triggers`（流式 `[a, b]` 或块式 `- a` 都读，不引入 YAML 依赖），**每个词都要出现在 `description` 里**（大小写不敏感，中文按子串匹配），`name` 还要等于目录名；另支持 `--json` / `--root`，与 `check-changelog` 同一套退出码。**为什么需要（根因）**：技能**只有 description 命中时才会被加载**，而 description 是「能力概述」写法、从不随正文新增章节更新——`worklog` 的 §9/§10/§13 写着 `rotate-session` / `check-team` / `tool-doctor`，description 里却只有「台账 / 路线图 / 缺陷统计」，于是被告知「轮换」的会话根本不知道轮换脚本存在；`mesh` §19 的轮换看门狗同样没有对应词。补那几处描述只是止血，**治本 = 触发键变成显式声明 + 机械校验**：以后新增章节不回填触发键就判红，不用等下一次「能力在、触发词不在」。已挂进 CI 的 `plugin check` 同一条 job，并在 `skills/README.md` 与 `CONTRIBUTING.md` 登记命令。
- 四个技能（`mesh` / `handoff` / `worklog` / `spawn`）的 frontmatter 增加 `triggers`（各 6–8 个），description 按「何时用 + 能做什么」改写并把全部触发词写进去：`worklog` 补「轮换 / rotate-session / 交接 / tool-doctor / check-team / 缺陷回流 / 待办 / 路线图」，`mesh` 补「收件箱 / 黑板 / 发消息 / 多会话分工 / 角色投影 / 轮换看门狗」。
- `test/skill-triggers.test.mjs`（9 例）：本仓四个技能全过；触发词不在 description 时退 1 且消息含该词；缺 `triggers` / 空数组 / `name` 与目录不一致分别判红；块式列表与大小写不敏感可用；`--json` 结构可解析；`skills/` 不存在时退 2 而不是假通过。
- `mesh` 技能 §17 补「默认层级是 L1」：工作区新建会话除非被显式分配（进 `workers[]` / brief 明写 / `coordinators[]` approved）一律按 L1 工作；按单派生的专项会话 = **专项 L1**（身份行与 `mesh_sessions` 标 `derived`），不是 L3；`worker` 一词只指注册表 `workers[]`。**为什么**：机制此前只认 primary / 注册 worker / member，`.wt/*` 专项会话永远落 `member`，兄弟 L1 据此把它当执行者叫成 worker。

### Fixed

- `worklog` 技能：轮换投递正文不再把「轮换反馈」叫成「交接件」。**合同变更**：正文由「1) 交接件与老会话尾巴：`<feedback>`」改为「1) **交接件（必读）**：`<handoff>` / 2) **老会话尾巴（不是交接件）**：`<feedback>`（N 项）」；`rotation-feedback-<日期>.md` 首行也自曝「不是交接件」。**根因**：`buildRotationHandoffText()` 只收到 `feedbackRelPath`（尾巴清单），而真交接件 `<slug|role>-<日期>.md`（六节正文）从未进入正文；`feedbackTotal=0` 时新协调读到 0 项清单就宣布「交接件为空」，真交接件 §二第一条被漏读（2026-12-14 实测）。交接件路径为空/不存在时正文改为明说「交接件缺失（这是异常，不要开始干活，先报告）」，绝不退化成只给尾巴。测试 `test/rotation-handoff.test.mjs` 新增「两个路径各归各」「缺交接件明说异常」「顺序＝交接件→尾巴→归档」三例。
- `worklog/scripts/rotate-session.mjs` 的安全点预检能看见**子工作树**了，且「查不到」不再等于「不属于本区」。**根因两处**：①干净度只跑主树的 `git status`，而 `.wt/<短名>` 是同一仓的 linked worktree（共用对象库与分支集合）——实测主树 `dirty=0`、`.wt/rotation-config-ui` `dirty=7`，预检仍显示「工作区干净 ✓」并放行；②在飞任务按会话 cwd 归属，而 `/mesh/sessions` 是异步落盘的（派单后 6–10s、会话已归档、跑在别的机器上都查不到），查不到时 cwd 为空串 → 不匹配 → 该任务被当成「别的区」静默丢掉。**做法**：用 `git worktree list --porcelain` 枚举全部工作树并逐棵取脏文件，协调模式**任一树脏即失败**（逐个报路径 + 脏文件数），`--role` 只要求主树 + 该角色自己的树（目录名/分支名等于 `<role>` 或以 `<role>-` 开头）干净、别人树脏进 notes；已合进主树 HEAD 且干净的陈旧树只提示清理（§6.5 用完即删）。在飞任务默认 **fail-closed**：会话索引里查不到的计入本区并点名 `taskId`/`sessionId`，新增 `--allow-unknown-sessions` 才放行且逐条记 notes。顺带：dry-run 也打印 notes（此前只有 `--apply` 才看得见「别的树在改文件」这类提示），工作区归属改按路径边界比较（`public2` 不再算 `public` 的子目录）。测试 `test/rotation-precheck.test.mjs`（5 例，真 `mkdtemp` + `git init` + 真 linked worktree + 假 waker）。
- `worklog/scripts/roadmap.mjs` 的 `--check` 不再因为「相对天数」每过一天自己判红。**根因**：比对是「ROADMAP 的 AUTO:TODO 段 ↔ 当场渲染的段」逐行精确相等，而渲染里带 `进展已过期 <N> 天`——今天 19、明天 20，没人改任何文件门禁自己变红（实测同一工作区有 19 条过期条目在漂移，最久 26 天）。**做法**：比对前对两边都跑导出的纯函数 `normalizeRelativeTime()`，只把 `过期 N 天` 抹成 `过期 <N> 天`；`--write` 落盘仍是真实天数，真漂移（条目增减、标题/状态/日期变化）照旧报红，报错输出展示**原始**两边。相对量清单集中在 `RELATIVE_TIME_PATTERNS`，将来渲染器新增时钟依赖片段只改那一处。**为什么只抹这一条**：把「任意数字 + 天」都抹平，会把标题里的真实改动一起吃掉——归一化漏掉真漂移比误报更难发现。
- 同一文件的 CLI 入口改为「仅直接执行时跑 `main()`」（`invokedDirectly`），使测试可以直接 `import` 纯函数而不触发整脚本执行；`node roadmap.mjs …` 的行为与退出码不变。

### Added

- `bin/install.mjs` 新增 `--workspace <dir>`（可重复）：给工作区补 `.worklog/bin/` 转发壳（`rotate-session` / `roadmap` / `check-team` / `add-todo` / `defects`）。**为什么需要**：轮换「找不到入口」的根因不是实现缺失（实现一直都在技能包里），而是**各工作区的壳状态不一致**——实测 `saros` / `home-intelligence` 有 `rotate-session.mjs` 壳，`util4freesub` 只有 3 个薄壳，`xiajiang` 连 `.worklog/bin/` 都没有；于是同一条能力在不同工作区的可执行性不同。**行为**：默认**只补缺失的**，已存在的一律跳过并报告（工作区里可能有本地定制壳，覆盖它等于改别人工作区的行为），`--force` 才覆盖，`--dry-run` 只打印计划；只建 `bin/`，不建 `todo/` 等其它目录——安装器不是项目脚手架（那是 `scripts/init-project.mjs`）。壳正文抽到 `worklog/scripts/lib/tool-shell.mjs`，与 `tool-doctor.mjs --apply` 共用同一份模板，避免两处生成器各自漂移后连标记行都不一致。

### Changed

- `worklog/SKILL.md` 的入口统一收敛到**安装后的绝对路径**：§7 用法、§9 轮换、§3 的 `install-hooks` 全部改写成 `node ~/.dsh/skills/worklog/scripts/<tool>.mjs …`，§9 新增「入口在哪」——规范入口 / 可选别名（`.worklog/bin/<tool>.mjs`，带 `// MESH-TOOL-SHELL` 标记）/ 一条自检命令（`ls ~/.dsh/skills/worklog/scripts/rotate-session.mjs`）/ 「装技能 ≠ 补壳」。**为什么**：文档和 waker 的提醒都在教 `node .worklog/bin/rotate-session.mjs`，而这句话只在"恰好有壳"的工作区成立——owner 直说「轮换」时会话找不到入口，正是这条不一致造成的。`.worklog/bin/<tool>.mjs` 因此降级为**可选别名**，不是前提。

## [0.4.5] - 2026-12-06

### Added

- `worklog/scripts/tool-doctor.mjs`：巡检工作区 `.worklog/bin/` 下那几个「本应是薄壳、却长成了完整副本」的脚本（`rotate-session` / `roadmap` / `check-team` / `add-todo` / `defects`），`--apply` 时替换成标准转发壳并留备份。**为什么需要**：这些壳是手工复制的——`skills/bin/install.mjs` 只把技能装进 `~/.dsh/skills/`，**从不给工作区生成壳**，也没有门禁跨工作区巡检。于是壳会静默腐化：实测两个工作区的 `rotate-session.mjs` 各 567 行、哈希完全相同（同一份旧实现的两个副本），它们 `import './lib/rotation-feedback.mjs'`，而 `.worklog/bin/lib/` 从未存在过——**两个副本一跑就崩**，报错还只是 `Cannot find module`，看不出根因，直到真要轮换时才发现。**判定**：转发壳（提到技能路径 + `spawnSync`）一律 OK，且**允许比标准壳长**——`roadmap.mjs` 在本仓有 49 行的定制壳（多了 board 重建），不该被朴素覆盖；只有「自带实现 / 完全没转发」才判红。默认只读，`--help` 零副作用。

### Changed

- 标准转发壳带一行 `// MESH-TOOL-SHELL` 标记，让巡检能把自己生成的壳与手写副本区分开。
- `mesh` 技能 §17 新增「两套机制：本回合的子智能体 vs 持久的 mesh 会话」：对照表（生命周期 / 结果怎么回来 / 能否审计 / 适合什么）、判据（跨轮 / 跨机 / 可审计 → mesh；只影响本轮且不需留痕 → subagent）、红线（subagent 的产出不能顶替 mesh 的交付物与回执；交付物必须落盘、回执必须由收单会话自己发）与两条「不要做」（派了 mesh 单后用 `wait_agent` 等它；为让「等待」成立而把交付物塞进 subagent）。**为什么**：同一会话里两套机制的返回通道相反，混用会派出单后在当轮空等，直到超时。

## [0.4.4] - 2026-12-04

### Added

- `check-team.mjs` 支持成员级 `mode: "per-task"`：这类成员**不长期持有会话**（每件活派生一个新会话，做完归档），因此 T4 由「恰好 1 个 active」改为「**恰好 0 个 active**」，T5 的注册表对齐检查跳过（没有常驻会话可比），并强制要求登记 `roleCard`——**角色卡是这类成员唯一可复用的东西**，派生会话靠它拿到边界，缺了等于边界失传。**为什么需要**：长期持有的 worker 会腐化（实测四个 worker 闲置 3 / 3 / 4 / 17 天），而「每个成员恰好一个常驻会话」这条规则把常驻模型写死进了契约，想改成按单派生就必然撞 T4；把模式做成显式声明，比放宽 T4 更不容易被误用（漏了 `mode` 就仍按常驻校验）。

## [0.4.3] - 2026-12-03

### Added

- `spawn` 技能新增工作树支持：`--worktree <短名>` 一次完成「建 linked worktree → 把会话 cwd 设为 `.wt`（父目录）→ 在 brief 首行写明真正的仓库根」三步，另有 `--worktree-branch` / `--worktree-base` / `--worktree-junction`。**为什么要有**：worker 在主工作区开分支会把主树 HEAD 挪走，父会话随后提交就会把 worker **未复核**的提交一起推上主线——「显式路径 `git add`」防的是"提交别人的文件"，防不了"提交到别人的分支"。`SKILL.md` 同时写明清理顺序（**先 `rmdir` 账本 junction 再 `worktree remove`**，反序可能连带删掉主树 `.worklog`，而账本不进 git、删了没有历史可恢复），以及隔离必然多一个工作区 slug 的代价。
- `worklog` 技能新增「用工模式：按单派生，不长期持有 worker」一节：默认一单一会话一工作树、收工即删；长期持有只留给常设职责（判据：一周没单就不是常设角色）；附四条反模式（协调者改别人目录并提交、worker 离线时顺手代做、把结果正确当过程正确、只在有机械门禁的地方守规矩）。

## [0.4.2] - 2026-11-30

### Fixed

- `worklog` 技能：`rotate-session.mjs` 不再把「归档自己」判成失败。轮换按政策由**被轮换的会话自己**执行，而 DSH 对仍在回合内的会话返回 HTTP 400，重试三次也没用（2026-11-30 NAS xiajiang 实测：一次成功轮换被报成「未完成」并退 1）。现在通过 `DSH_SESSION_ID` 判断「老会话就是本会话」，把归档**移交**给新会话：交接正文里带上完整命令，由新会话在自己的回合里执行并复核 `archived:true`。
- `worklog` 技能：`rotate-session.mjs` 的交接件投递改走 `POST /mesh/inject`（waker 自带，任何装了插件的机器都有）。此前依赖工作区里的 `scripts/mesh-dispatch.mjs`，而建好的工作区可能既没有 `scripts/` 也没有 `.worklog/bin/`——四个候选全不存在时只记一条 note 就「成功」退出，新会话永远不知道有交接件（同一次 NAS 轮换的真实结果）。`mesh-dispatch` 现降为 `/mesh/inject` 缺失（旧版 waker）时的退路；两条路都失败时**退 1**，因为交接没送到等于轮换没完成。

### Added

- `worklog` 技能：新增 `check-team.mjs`（登记表对账器，七项 T1–T7）。0.4.1 已经把写入侧 `lib/team-registry.mjs` 发出去，却把核对侧留在私有 `.worklog/bin/` —— 只发 writer 不发 verifier，等于让用户相信一份没人校验的登记表。现在 `--repo` / `--workspace` 定位目标工作区，`--help` 零副作用，默认只读；退出码 0（可含 WARN）/1（有 FAIL）/2（表读不到）。
- `worklog` 技能：新增 `add-todo.mjs`（写待办前归一化并校验）。解析器只认「`；`段首」的字段，把 `验收：` 写在句号后会被静默并入正文、只报一句「missing 验收：」；实测同一会话半天犯了 4 次。该脚本把句号/逗号紧跟字段名归一成段首，再按同构规则校验必填字段，不合法不落盘。
- `worklog` 技能：新增 `lib/rotation-handoff.mjs`，把「谁在轮换」「交接正文包含什么」抽成纯函数并有测试覆盖（`test/rotation-handoff.test.mjs`）。

### Changed

- `lib/team-registry.mjs` 的注释改为指向已发布的 `scripts/check-team.mjs`，不再把私有路径当作配套。

## [0.4.1] - 2026-11-30

### Added

- `worklog` 技能：新增 `rotate-session.mjs`（会话轮换执行器，七步：安全点预检 → 交接件六节 → 新建并校验会话 → 认领 → 归档 → 轮换反馈），此前它只存在于本仓 `.worklog/bin/`（被 gitignore 挡在库外），于是别的项目收到 `[轮换提醒]` 却**没有执行器可跑**。脚本不再假设自己住在 `<repo>/.worklog/bin/`：`--workspace` 从 `workspaces.json[slug].cwd` 取仓库根，缺省从 cwd 向上找 `.worklog/`；`team.json` / 交接件目录缺失时降级为 note，不阻断轮换。`SKILL.md` 新增 §9 讲轮换、交接件与 `--role` worker 模式。
- `worklog` 技能：`roadmap.mjs` 新增 `--no-html`，宿主要有自己的看板生成器时可以关掉 `roadmap.html`，避免两份 HTML 各自漂移。

## [0.4.0] - 2026-11-29

### Added

- `mesh` 技能 §18「角色投影」：`POST /mesh/roles` 推「角色 → 当前会话」、`GET /mesh/roles?workspace=<slug>` 读回；
  写清三态 `live` / `idle` / `unresolved` 的区别（**闲置不是死亡**，判错会让按角色投递对常驻会话全部失效）、
  `deliverRole` 让入站对话跟着角色接力、解析不到就 park 而不回落收件箱，以及 `sourceUpdatedAt` 必须当
  不透明字符串存（数值化会让投影永远判过期）。验收看 `/mesh/status` 的 `roleProjection` / `roleHandoffs` /
  `lastRoleHandoff`。
- `mesh` 技能 §19「轮换看门狗」：会话日志超过阈值时 waker 会提醒该工作区的协调者；`/mesh/status` 的
  `rotationOverdue`（当前超阈值的行）与 `rotationWatchdog`（`enabled`/`checkedAt`/`fired`/`suppressed`/`lastError`）
  怎么读——**空数组不等于看门狗在跑**。收到提醒后的动作是「评估安全点 → 征求 owner 批准 → 执行轮换脚本」，
  批准是唯一的人工环节。附配置键 `rotationWatchdogMs` / `rotationWatchdogMB` / `rotationWatchdogCooldownMs` /
  `rotationWatchdogAdvice`。

## [0.3.0] - 2026-11-28

### Fixed

- **本包此前从未真正发布过**：`0.2.0`/`0.2.1`/`0.2.2` 都只写了 CHANGELOG，`npm view dsh-mesh-skills` 一直是 **404**。
  所以「发版后同步技能到各机器」这条约定**在源头就是空转的**——没有发布物可同步。这次是 npm 上的第一个版本。
  （发现于 owner 2026-11-28 问「协作技能同步给 nas dsh 了吗」，顺带查出本机 `~/.dsh/skills/mesh` 也停在 11-18。）

- registry 上除 `0.3.0` 外还有一个 **`0.0.0-stage`**：那是 npm 在发布过程中自动创建的占位版本
  （`description: "Temporary package placeholder for staged publishing"`），不是本包的内容，`latest` 指向 `0.3.0`。
  别被 `npm view dsh-mesh-skills versions` 里的两个版本号误导。
  （我自己就误判过：发布后 25 秒查 registry 读到陈旧缓存，以为「被 staged 暂存」；**查 registry 必须带 cache-buster**。）

### Added

- `skills/mesh/SKILL.md` §16「steer 的三个入口」：同一个「插队进当前回合」概念在三个入口参数名不同——
  `mesh_dispatch` 是 `mode`、`mesh_send` 是 `delivery`、`POST /mesh/inject` 是 `mode`。**写错参数名等于没生效**，
  且只有 `mesh_send.delivery` 还接受 `branch`。参数以 `docs/tools-reference.md` 为准，不要凭记忆写。

### Changed

- `mesh` 技能：跨机发消息的边界措辞改为「不要发给自己」（原「`to` 只填机器级 agent 名」），
  与工具契约守卫的用词一致；修正三处 `branch` / `backfill` 的转义残缺。

## [0.2.2] - 2026-11-17

### Changed

- `spawn` 在创建前校验标题：拒绝 `<工作区> · <角色>` 形式与「协调 / coordinator」等已废弃角色词
  （owner 2026-11-17：标题只做显示，身份走 session id）。拒绝时退出码 2 并给出可执行的替代写法。

## [0.2.1] - 2026-11-17

### Fixed

- `spawn` 增加**存活判据**：派生前读 `/mesh/sessions` 的 `live` / `archived` / `last_active`，已有存活派生会话时
  默认拒绝并列出会话 id，`--force` 才放行。**不按标题查重**（标题只做显示，身份走 session id）。
  起因：有会话把「回执 `lost` + 目录 17 分钟无写入」当成会话已死的证据，又开了一个同主题会话，
  实际原会话正在深度分析，两个都被 owner 手动掐掉。

## [0.2.0] - 2026-11-17

### Added

- 新增 `spawn` 技能：派生一层专项会话（重构讨论 / 方案对比 / 独立排查），主线只留结论与报告路径。
  `scripts/spawn.mjs` 默认 dry-run，`--apply` 才建会话并派首单；角色卡与报告目录按目标仓自动探测
  （`.worklog/roles/{special,l1-special,l1}.md`、`.worklog/{specs,reports}`），可用 `--role-card` /
  `--report-dir` 覆盖；默认只允许一层、在飞上限 3（2 小时窗口）。

### Changed

- `install` 现在安装四个技能（`mesh`、`handoff`、`worklog`、`spawn`）。

## [0.1.0] - 2026-11-13

### Added

- 首次发布：把 `mesh`、`handoff`、`worklog` 三个技能打包为 `dsh-mesh-skills`，附带零依赖安装器
  `dsh-mesh-skills install [--dest <dir>] [--force] [--dry-run]`。
