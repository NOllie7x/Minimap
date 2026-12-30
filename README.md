# Minimap

[![CI](https://github.com/NOllie7x/Minimap/actions/workflows/ci.yml/badge.svg)](https://github.com/NOllie7x/Minimap/actions/workflows/ci.yml)

Minimap 是供开发者与编程代理协作的本地任务工作台。它把任务状态、负责人、当前下一步、检查点、等待依赖和决策请求保存在同一份 SQLite 数据中，并提供中文深色 Web 界面和命令行客户端。

项目定位是开发工作连续性：任务不只保存“做什么”和“做到哪一步”，还保存接手者恢复工作所需的阻塞关系、未决请求、检查点和最近活动。人或编码代理可以通过恢复摘要在上下文切换、交接或长时间等待后快速继续工作。

## v0.3 前端设计

产品负责人已确认[八页静态稿与设计规范](docs/design/v0.3/README.md)为 v0.3 正式前端设计基线。实施时对照[逐页交互](docs/design/v0.3/interactions.md)和[还原验收清单](docs/design/v0.3/acceptance.md)。这些文档描述目标界面，当前应用的运行方式不变。

## Runtime 能力矩阵

v0.3 子阶段 2.1 已建立后端 Runtime 能力矩阵。当前登记 16 项能力，每项分别保存官方文档证据与实际探测证据，并只以 `supported`、`unsupported`、`unknown` 表示结论；缺少文档、只有接口探测、证据冲突或 Runtime 版本变化都不会被当成支持。Agent Profile 不能自行提供探测结果，创建 Run 时会在事务中复核能力指纹并固化不可变快照。该功能本身没有数据库迁移；阶段 4 的最小 Worktree 持久化将生产 Schema 增至 v12，并保持 v1～v11 与旧 API、Worker 和 MCP 调用兼容。

```powershell
npm run runtime:matrix
npm run runtime:matrix -- --json
npm run runtime:matrix -- --probe-codex C:\path\to\codex.exe
```

`--probe-codex` 是操作员主动执行的隔离离线检查，不携带模型凭证、不调用付费模型，也不会自动改写服务端目录。当前只有 Codex 的 MCP 配置回环达到行为证据；JSONL、resume、subagent 开关和 sandbox 选项仅为接口证据，真实 MCP 调用、模型执行、Subagent 与恢复行为仍保持未知。详见 [Runtime 能力矩阵验收报告](docs/runtime-capability-matrix-report.md) 和 [ADR-0003](docs/adr/0003-runtime-capability-evidence.md)。

## Profile、Adapter、Subagent 与安全边界

v0.3 子阶段 2.2–2.4 已建立本地后端契约。新 Profile 可使用 `profile_config_version=2` 声明能力要求、工具、读写路径、禁止操作、四项预算、执行超时/重试/取消策略和默认关闭的 Subagent 策略；旧 Profile 和旧 Run 快照继续可读，但不能绕过新启动门禁。

统一启动器基于服务端不可变 Run 快照检查 `inspectSnapshot()`、`compareRequirements()`、Adapter 身份、权限、预算、凭证绑定、工作区与强制能力，只在一次性 `launchGranted` 后解析凭证并调用 Adapter。正常退出码 0 不表示验收通过；已发许可后的失败或失联保留恢复语义，不自动重试。

Windows CLI Adapter 在目标进程恢复执行前先将其放入禁止 breakaway 的 Job Object；取消或超时由 Job 边界整树终止并核对 Job 活动进程归零，不以根进程退出、同类进程名或 `taskkill` 返回码作为整树停止证据。API Adapter 在超时/取消首次发生时锁定原因；传输未提供可信结束状态时返回 unknown 并由 Launcher 进入 uncertain，迟到成功不能变成正常待验收退出。产物登记与 HTTP/MCP 路径统一消费本次 Workstream 收窄后的有效策略，并校验受管相对路径。

本机 Windows 凭证存储使用当前用户范围 DPAPI，数据库和 Run 只保存 `keychain:` 不透明引用；其他平台或后端不可用时安全拒绝，不回退明文。生产 Adapter 注册表当前为空，真实 Runtime 行为验证前生产启动入口会失败关闭，不会自动信任测试矩阵、包装脚本或模型名称。

```powershell
npm run runtime:adapter:test
npm run runtime:subagent:test
npm run runtime:security:test
npm run runtime:joint:test
```

详见 [Adapter、Subagent 与安全边界报告](docs/runtime-adapter-subagent-security-report.md)和 [ADR-0004](docs/adr/0004-runtime-adapter-subagent-security-boundary.md)。

## Mission 规划与人工审批

v0.3 子阶段 3.1–3.3 已建立可调用的 Mission 规划服务。项目负责人可以创建 Mission、开始单 Planner 规划、提交并校验 Plan v2、按明确触发点完成至多 2 名 Reviewer 的有界审查、申请并处理绑定具体版本的 Plan Approval Decision。批准与 1～3 个 Mission Task/依赖生成在同一个 SQLite 写事务内提交。两轮独立复核后的返修进一步限定了审查来源、阻塞恢复、路径字符语义和能力要求，当前仍为实施者自测、等待架构师复验。

Mission 状态只经服务端命令变更；不提供任意 `setState`。同一 Project 的 `planning/awaiting_plan_approval/running/blocked/synthesizing/awaiting_review` 均占用活动名额，`blocked` 不会释放名额。命令回执使用现有 `idempotency_keys` 的 `mission-v1-` 命名空间，同一键同参返回原回执，同键异参返回 `409 IDEMPOTENCY_KEY_CONFLICT`。

Plan v2 校验依赖图、与运行时不带 `u` 正则一致的 UTF-16 码元段级 Write/Read 通配冲突、递归 `/**` 的非空后代边界、Lead Planner 与 Worker Profile 的权限/Runtime 硬要求、预算、并发、接口/共享文件契约和确定性拓扑。显式 Runtime 要求与 `mcp_tool` 等工具隐含要求冲突时返回 `PLAN_RUNTIME_REQUIREMENT_CONFLICT`，不再由后者覆盖；Planner 硬要求缺证时记录 `PLAN_RUNTIME_REQUIREMENT_UNMET`。审批前与生成 Task 前都重验事实指纹；Lead Planner/Work Profile、能力要求、目录、章程或权限变化会使旧验证失效，validator v2.2 不静默重绑 v2.1 证据。审查升级只有服务端专用事件精确绑定 Decision 后才有效，普通 clarification/scope_conflict 不能替代审查；接受 findings 必须重规划，只有显式 `allow_original` 才能继续原版本。等待审批进入 blocked 时保存精确绑定，恢复只保留仍有效的那一笔，其他 pending 仍阻止恢复，到期/失效审批会在恢复事务中收口并返回 planning。批准后只生成 Mission Task 和依赖，不创建 Run、Dispatch、Lease 或启动许可。

```powershell
npm run mission:governance:test
```

详见 [Mission 规划与治理报告](docs/mission-planning-governance-report.md)和 [ADR-0005](docs/adr/0005-mission-planning-command-authority.md)。

## Agent Run 生命周期与重启恢复

v0.3 子阶段 3.4–3.5 已把批准 Plan 生成的 Mission Task 接入可调用的 execution Run 服务。新 Attempt 从 Plan、Task、Workstream 与不可变 Profile 快照派生“只收窄”的有效执行策略，以服务端事件固化策略摘要；同键重放不重复许可，异键并发由 SQLite 写锁和条件更新仲裁。

Run 覆盖 pending、queued、claimed、starting、running、waiting_input、blocked/exited、blocked/uncertain 和终态。所有 Adapter 返回值与抛出异常统一经过服务端结果判定：`started/running/unknown` 不是停止证据，缺少服务端启动确认、退出码或终止证据时进入 uncertain；显式 `stopConfirmed:false` 优先于 `timed_out/crashed/exited` 的表面终态，字段缺省则按既定终态契约判断，内置 API Adapter 的超时归一化也只在 decode 结果自有 `stopConfirmed:true` 时确认停止。API 可保留无 OS 退出码，CLI 成功必须有整数退出码，明确失败终止或非零退出按既有策略关闭，响应、状态查询与数据库结算一致。迟到用量完整入账一次并另列 `budgetExceeded`，不覆盖已锁定的超时、取消或其他首因。完成请求不等于验收；只有受信退出事实、当前 Attempt 的必需产物/摘要、工作区证据和独立 verifier 全部通过，才进入 `completed/closed`。生产独立 verifier 尚未接线，因此生产验证返回 `RUN_VERIFIER_UNAVAILABLE`。显式 Retry 创建新 Run ID 并递增 Attempt；取消请求、信号发送和停止确认分开记录，无法确认时保留名额与工作区。

绑定、启动与验证共用同一工作区根规则：可写 Run 必须使用 Mission 根下的独立目录，不得共享根或经 Junction/链接指向其他目录；绑定与 Launcher 在凭证访问和 Adapter preflight 前检查，异步 preflight 后再比较目录身份，发许可前拒绝替换。独立验证前还会按 Workstream 收窄后的策略重建工作区和产物归属，拒绝根换名、父目录 Junction、越界目标、目录替代和规范路径重定向；拟通过结果在 verifier 回调返回后再次核对根、父目录、文件身份与流式 SHA-256 基线。最终验证事务还会复核 Run 版本、Attempt、generation、退出事件和 Artifact 集合摘要，部分更新、回调期间漂移或失败都不会写成成功。preflight 后到物理启动、以及文件系统与 SQLite 提交之间的剩余窗口仍不属于原子事务，真实工作区隔离由后续 Worktree Manager 补强。

服务启动以及显式 `scan`/`inspect`/`diagnose` 会分类未完成 Run、Lease、取消、待验证和 uncertain 记录。恢复候选必须具备同一 host、Run、Attempt、generation、Session、新鲜探测、可恢复协议和 `supports_resume=supported`，且仍只是候选，不会自动重连、自动重试或创建新 Attempt。精确 `run_recovery` Decision 批准后，只有显式 retire 才释放 uncertain 名额。Windows 进程树测试同时保留随机 ownership token 核验和真实 CLI Job Object 端到端边界；Git 观察器仅在显式受信路径下执行只读命令并保留 dirty/untracked 文件。

首次独立复验在 `3a4f99d` 上得到外部定向场景 5/17；首次返修 `4cae1b3` 后外部只读脚本 17/17。第二次独立复验 W01～W15 原为 6/15，`b2443d8` 修复后为 15/15。第三次独立复验 X01～X13 原为 7/13，`b125ac1` 修复后为 13/13。第四次复验新增 Y01～Y09 原为 5/9，`e79ffa2` 修复内置 API 超时反证覆盖后为 9/9，V、W、X 继续保持 17/17、15/15、13/13，完整回归保持 31/31。该结果是实施者定向返修自测，仍等待首席架构师独立复验，不等同于产品验收。

生产 Adapter 注册表继续为空、真实模型调用预算为 0；阶段 3 不包含自动调度循环、常驻 Run Supervisor、Worktree Manager、SSE 或前端。Worktree Manager 已由下一节所述的阶段 4 单独交付。

```powershell
npm run run:lifecycle:test
npm run run:recovery:test
npm run run:joint:test
```

详见 [Agent Run 生命周期与恢复报告](docs/run-lifecycle-recovery-report.md)和 [ADR-0006](docs/adr/0006-run-lifecycle-and-recovery.md)。

## Worktree Manager、结束快照与独立 Integration

v0.3 阶段 4 已交付可调用的 Git Preflight、写 Run 独立 Worktree、结束快照、安全清理和独立 Integration Worktree。生产 Schema 以最小增量 v12 增加 `mission_git_bindings`、`worktree_operations`、`managed_worktrees`、`run_snapshots`、`integration_bindings`、`integration_commits` 和 `integration_checks`；已发布迁移不改写，旧数据库可升级，`schema.sql` 继续保留 v11 历史快照并由迁移安装 v12。

Mission 开始规划和批准转 running 前会校验主仓库顶层、真实目录/common-dir 身份、Git 版本与必要命令、精确 base commit、dirty 分类、受管根可写性与空间、外部对象来源及危险配置。主工作区 dirty 默认拒绝；受管根不得位于主仓库内或覆盖数据库、凭证等保留区。本批阻断 submodule/gitlink、Git LFS、自定义 filter 和 working-tree encoding。

写 Run 的目录、branch 和冻结基线只由服务端从批准 Plan、Task、Run/Attempt、Profile/Workstream 与 Mission Git 绑定派生。客户端不能再选择写路径、branch 或 base。创建、派发、领取、凭据读取、Adapter preflight 前后、发许可前后和回调均复用同一实际目录/Git 管理目录身份；Junction、同路径重建、Git 管理指针错配或仓库外对象库会阻止写入。SQLite 操作意图与 Git 外部效果分开提交，Git 成功后数据库失败可在重开后按完整匹配证据补记；无法证明的半成品保留待人工处理，不删除或覆盖。

确认停止后的 Run 会形成不可变快照，记录 base/HEAD/branch、逐提交改动、diff stat、索引/工作树状态、未跟踪文件、dirty、脱敏事件日志、范围和敏感路径检查及 Plan/Task/Run/Attempt/Profile/repository provenance。快照不执行 add、commit、stash 或 clean；未确认停止只写 observation，不释放 uncertain 名额。提交为空、merge/分叉、越出批准范围、含敏感路径或在快照后继续修改的工作树都不能进入 Synthesis。

依赖 Workstream 的后续 Run 使用冻结的“前驱集成点”基线。服务端从当前批准 Plan 求全部传递前驱，按批准拓扑序在独立目录准备并运行受信步级检查；前驱未齐、快照过期或检查缺失时后继保持 waiting。检查要求按 Integration 作用域计算：前驱基线只绑定步级配置，完整集成再叠加 test、build、lint 最终要求；配置补齐或变化时旧记录保留为历史，新消费创建新代次重新取证。后继建树、入队、领取、Adapter preflight、发许可前后和实际执行前均消费当前有效前驱证明；等价重验必须沿显式代次关联证明 tree、来源、父链和批准图一致，不静默改写后继的不可变 base。完整 Integration 消费时重验当前批准 Plan、hash、完整图、validator 证据和三处拓扑顺序，按批准顺序逐提交 cherry-pick 每条 Run 自身基线的线性提交，记录源→集成 commit/tree mapping。每次应用和最终检查前后都复核授权、租约、源快照、源目录、主区与 Integration 目录；结果树须等于受控父树和源增量独立计算出的期望树。完整集成要求所有已应用提交的步级检查以及最终 test、build、lint 均通过，配置变化不能复用旧检查；回滚保留原代次和逐 mapping 证明，历史树无法复用证明时在隔离目录补查。隔离补查只在原操作仍掌握租约、目录与 Git 管理身份、双向登记和预期提交树，且包含 ignored 文件在内完全干净时无 `--force` 定向移除；任何异常、新文件、替换或身份不明均保留现场。冲突、检查失败和数据库提交失败保留现场，不 reset、clean 或删除用户文件。

清理默认保留全部 Worktree，只有当前 Mission 已批准的验收或处置 Decision 才可显式清理；Decision 在批准事务中冻结每个目标当时存在的版本与唯一通过快照。实际删除前必须验证整个批准目标集合的身份、状态、目录、版本和唯一 final；已删除的同一目标只能凭原回执和同一决定复用，单次物理清理仍只作用于明确请求的目标。活动租约、恢复、Integration 引用、dirty 或 ignored 文件都会阻止清理，且不使用 `--force`。同一 Run/Attempt/代际只有一个权威 final，后续诊断只能写 observation。成功的完成、前驱、回滚和清理复用会为新的逻辑请求键持久绑定 actor、作用域、外部命令、完整指纹与原回执；同键同参可在源变脏或服务重开后无 Git 重放，异参或跨操作返回 `IDEMPOTENCY_KEY_CONFLICT`。Integration 边界会把普通部分暂存按外来变更拒绝，只把真实 unmerged 记录归为冲突，并在 Git 应用前拒绝会被覆盖的 ignored 文件。生产 Integration 检查注册当前为空，因此 Git 集成成功也只保持 `pending_verification`，不会推导产品通过，不会合并主分支、Push 或改写 Mission 验收状态。

```powershell
npm run worktree:preflight:test
npm run worktree:manager:test
npm run worktree:snapshot:test
npm run worktree:integration:test
npm run worktree:joint:test
npm run worktree:remediation:test
npm run worktree:second-remediation:test
npm run worktree:third-remediation:test
```

详见 [阶段 4 实施报告](docs/worktree-manager-report.md)和 [ADR-0007](docs/adr/0007-worktree-manager.md)。阶段 4 结果仍为实施者自测，等待下一次原生 Codex 独立复验与产品最终验收。

## 环境与启动

- Node.js 24（使用内置 `node:sqlite`，无需第三方运行依赖）
- Windows PowerShell、macOS 或 Linux

```powershell
node server/index.js
```

浏览器打开 [http://127.0.0.1:8765](http://127.0.0.1:8765)。服务默认只监听本机回环地址。要让局域网或反向代理访问时，显式设置 `HOST=0.0.0.0`，并自行配置访问控制和 HTTPS。

数据默认位于 `var/minimap.db`。首次启动会从 `var/minimap.json` 导入项目、任务与活动。可以用 `MINIMAP_DATA_DIR` 或 `MINIMAP_DB_FILE` 指定数据库位置，用 `PORT` 和 `HOST` 修改监听设置。

Worktree 使用受信绝对 Git 路径 `MINIMAP_GIT_EXECUTABLE`。受管根可用 `MINIMAP_WORKTREE_ROOT` 指定，默认是 `DATA_DIR/worktrees`；显式相对路径在解析前即被拒绝，若受管根位于目标主仓库内，Preflight 也会明确拒绝并提示改到仓库外。未配置 Git 时普通读取仍可用，但 Mission/Integration 写入路径失败关闭。

新 Git 操作还要求“项目 → 仓库”的独立服务端授权，默认拒绝。推荐通过受保护的绝对路径文件 `MINIMAP_PROJECT_REPOSITORIES_FILE` 配置：

```json
{"prj_example": ["D:\\trusted\\repository"]}
```

文件会在每次受保护操作中重新读取，移除授权即可撤销，包括已提交操作的后续重放。也可用 `MINIMAP_PROJECT_REPOSITORIES` 提供同样的 JSON 对象，但该静态配置需重启后才会生效。客户端请求中的仓库路径只能匹配授权，不能创建授权；已有 v12 绑定继续用于只读历史，但新 Git 操作和撤权后的重放仍须当前授权。

## 当前功能

- 项目和任务创建、查询、筛选，以及项目私有可见性和成员角色。
- 状态流转：开始、等待、恢复、搁置、转交、完成、关闭与重新打开。
- 检查点、更新下一步、活动时间线、依赖解除（校验悬空、自依赖和循环依赖）、请求去重和版本冲突保护。
- 向指定成员发起问题、决策或知会请求，并在收件箱回复。
- 中文 Web 工作台、JSON HTTP API、Node 命令行客户端和 MCP 服务。
- 持久化任务租约、心跳、工作目录绑定和过期恢复，避免多个 worker 同时处理同一任务。
- Worker 自动执行器支持 Codex 子进程、持续心跳、日志捕获、超时终止和失败回写。
- Agent Profile v2、统一 Run 启动门禁、规范 Adapter 事件与错误分类，以及 CLI/API 两类 Adapter 边界。
- 默认关闭的原生 Subagent 策略、深度/并发/总数/工具/预算限制、聚合可观测性与单 Agent 兼容。
- Windows DPAPI 安全凭证引用、路径/Junction 包含检查、命令与高风险操作授权、Mission Run 的 MCP/HTTP 授权及拒绝审计。
- Mission execution Run 生命周期：有效策略绑定、Lease/Generation、等待输入、显式 Retry、独立验证、保守取消和 uncertain 人工退休。
- 受信 Git Preflight、项目独立仓库授权、每个写 Run 的唯一 Worktree/branch、前驱集成基线与独立 Integration Worktree。
- Run 不可变结束快照与退出证据绑定、内容/模式/权限交集复核、commit mapping、资源租约仲裁、冲突保留、集成回滚、受信检查、验收后安全清理与断点恢复。
- Worker/服务重启分类、只读 Git 工作区观察、受管根诊断、随机 ownership token 核验，以及 Windows CLI Job Object 的父/子/孙进程树停止确认。
- API、MCP 和 Worker 支持 OIDC Bearer JWT、JWKS 缓存、issuer/audience 和过期时间校验。
- 浏览器支持 OIDC Authorization Code + PKCE 登录、签名 HttpOnly 会话和退出登录。
- 项目和任务支持安全归档与恢复；“管理”页面不会删除底层数据。
- 面向人和编码代理的恢复摘要：Web 任务详情中可生成并复制文本或 JSON，CLI 使用 `tasks brief OPS-1` 获取机器可读 JSON，追加 `--text` 可直接输出交接文本，API 使用 `GET /api/v1/tasks/{ticket}/context-pack`。
- SQLite 数据库完整性检查、在线一致性备份和带恢复前副本的恢复工具。

## 命令行

服务运行后可以直接执行 `node tools/tasks.mjs --help` 查看命令。示例：

```powershell
node tools/tasks.mjs project list
node tools/tasks.mjs add "验证月报导出" --project OPS --step "复现并记录耗时"
node tools/tasks.mjs list --state in_progress
node tools/tasks.mjs show OPS-1
node tools/tasks.mjs brief OPS-1
node tools/tasks.mjs start OPS-1 "开始检查查询计划"
node tools/tasks.mjs log OPS-1 "慢查询集中在导出阶段" --action checkpoint
```

通过 `MINIMAP_URL` 指定服务地址，通过 `MINIMAP_ACTOR` 指定开发主体。

## MCP

MCP 服务通过现有 HTTP API 读取和更新任务，不直接访问 SQLite。读取工具包括 `minimap_context`、`minimap_queue`、`minimap_ticket` 和 `minimap_run_context`；写入工具包括普通 Task 的开始、更新、检查点、等待、完成、协作请求，以及绑定租约与权限的 `minimap_run_event`、`minimap_run_artifact`。Mission Run 工具不信任参数中的 Actor，不能仅凭 Run/Ticket ID 跨 Project、Mission 或权限写入。先启动 Minimap，再让 MCP 宿主执行：

```powershell
node mcp/server.mjs
```

MCP 使用 `MINIMAP_URL`、`MINIMAP_ACTOR` 和 `MINIMAP_TIMEOUT_MS` 环境变量。详细说明见 [mcp/README.md](mcp/README.md)。

## Worker

Worker CLI 负责任务领取，不直接执行代码：

```powershell
node worker/index.mjs status
node worker/index.mjs claim --project MCPLIVE --workspace C:\work\repo --ttl 300
node worker/index.mjs heartbeat MCPLIVE-2 <expected-version> --lease-generation 1 --ttl 300
node worker/index.mjs release MCPLIVE-2 <expected-version> --lease-generation 1
node worker/index.mjs run --project MCPLIVE --workspace C:\work\repo --executor <codex.exe> --once
```

租约包含主体、工作目录、分支、心跳、到期时间和单调递增的 `lease_generation`。Claim 与 `/leases/mine` 在 `lease.lease_generation` 返回代际；Heartbeat 和 Release 可携带可选的 `expected_lease_generation`。`--lease-generation` 是可选 CLI 参数，旧调用仍兼容。有效租约阻止其他 worker 重复领取；过期租约在下次领取时恢复为 `ready`。详细说明见 [worker/README.md](worker/README.md)。

## 共享部署

共享部署使用 HTTPS 网关和带时间戳、nonce、HMAC 签名的可信身份头。服务拒绝在 `local` 模式下监听公网地址，并内置请求限流、Origin 检查和安全响应头。配置和网关签名规则见 [docs/shared-deployment.md](docs/shared-deployment.md)，环境变量模板见 [.env.example](.env.example)。

个人单机部署可使用 `tools/minimap.ps1` 管理启动、停止、状态、每日备份和恢复演练，详见 [docs/personal-deployment.md](docs/personal-deployment.md)。

## 备份与恢复

备份默认写入 `backups/`，先执行 SQLite WAL checkpoint，再生成独立数据库快照并检查完整性：

```powershell
node tools/backup.mjs
node tools/backup.mjs D:/minimap-backups/team.sqlite
```

恢复前先停止 Minimap 服务。恢复工具会验证备份、替换数据库，并把原数据库保留为 `.pre-restore-*` 文件：

```powershell
node tools/restore.mjs D:/minimap-backups/team.sqlite
node server/index.js
```

请将数据库备份复制到工作目录之外的安全位置，并定期实际演练恢复。

## API

API 前缀为 `/api/v1`。常用路由：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/v1/context` | 当前主体、能力和可见项目 |
| GET/POST | `/api/v1/projects` | 列出或创建项目 |
| GET/POST | `/api/v1/tasks` | 筛选任务或创建任务 |
| GET | `/api/v1/tasks/{ticket}` | 读取任务和活动 |
| GET | `/api/v1/tasks/{ticket}/context-pack` | 读取可供人或编码代理恢复工作的上下文摘要，包含 `schema_version`、当前步骤、阻塞、未决请求、最近活动和 `resume_summary` |
| POST | `/api/v1/tasks/{ticket}/activity` | 追加检查点或更新 |
| POST | `/api/v1/tasks/{ticket}/transitions` | 执行状态流转 |
| POST | `/api/v1/tasks/{ticket}/peer-asks` | 发起协作请求 |
| POST | `/api/v1/leases/claim` | 原子领取可写项目中的就绪任务，响应中的 `lease.lease_generation` 标识租约代际 |
| GET | `/api/v1/leases/mine` | 读取当前主体持有的有效租约及其 `lease_generation` |
| POST | `/api/v1/tasks/{ticket}/lease/heartbeat` | 按可选 `expected_lease_generation` 单调延长任务租约 |
| POST | `/api/v1/tasks/{ticket}/lease/release` | 按可选 `expected_lease_generation` 释放租约并恢复任务为就绪 |
| GET | `/api/v1/notifications/inbox` | 读取当前主体的待回复请求 |
| GET | `/api/v1/reports` | 获取任务状态汇总 |
| GET | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/adapter/status` | 读取 Mission Run 的 Adapter/派发/验证状态，不暴露凭证 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/adapter/launch` | 通过统一启动门禁尝试启动；当前无经审查生产 Adapter 时失败关闭 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/adapter/cancel` | 持久化取消请求；仅确认停止后标记已取消 |
| GET | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/context` | 经身份、租约、阶段和工具授权后读取 Mission Run 上下文 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/events` | 经 Run 身份与顺序校验后追加规范事件 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/artifacts` | 校验路径、权限、摘要和大小后登记 Artifact 元数据 |
| GET/POST | `/api/v1/projects/{prefix}/missions` | 列出或创建项目 Mission 草稿 |
| GET | `/api/v1/projects/{prefix}/missions/{missionId}` | 读取 Mission、Plan、Decision、Task 与依赖 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/commands/{command}` | 经白名单命令启动规划、提交/审查/批准 Plan、阻塞/恢复、取消或处理 Decision；不接受任意目标状态 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs` | 为当前批准 Plan 下 ready Task 创建 execution Run；拒绝历史证据、旧 Profile、未解依赖和重复 Attempt |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/commands/{prepare-workspace\|enqueue\|claim\|completion-request\|deliver-input\|verify\|retry\|cancel}` | 白名单 Run 命令；路径与 branch 由服务端派生，按角色、Lease 代际、版本、Decision 与幂等回执执行 |
| GET | `/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/lifecycle-status` | 从持久化状态、退出事件、取消、验证与失败策略重建 Run 视图 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/integration/prepare` | 复核当前批准 Plan 与全部交付证据，准备或复用独立 Integration Worktree |
| GET | `/api/v1/projects/{prefix}/missions/{missionId}/integration/{integrationId}` | 读取 Integration 状态、commit mapping 与受信检查 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/integration/{integrationId}/rollback` | 从最近成功点创建恢复 Worktree 并切换活动指针，保留原冲突现场 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/worktrees/{workspaceId}/cleanup` | 按已批准验收/处置 Decision 显式清理；拒绝活动引用、dirty 和 ignored 文件 |
| POST | `/api/v1/projects/{prefix}/missions/{missionId}/recovery/{scan\|inspect\|diagnose\|retire}` | 运行期恢复扫描、观测、诊断与精确决定后的 uncertain 显式退休；不会启动新进程 |

本地开发版用 `x-minimap-actor` 请求头区分主体，`local-dev` 是开发管理员。该身份机制不提供登录或可信身份校验；不要直接暴露到公网或共享网络。正式多人部署前必须接入 OIDC/可信网关身份、CSRF 与速率限制，并完成权限和部署审查。

Lease 的 `lease_generation` 不是认证凭证，不能代替主体身份、项目权限、owner、state 或过期检查。普通 Task 响应不暴露该内部字段。未携带 `expected_lease_generation` 的旧客户端仍可使用，但无法获得完整的新旧租约代际隔离；内置 Worker Runner 在新服务端上始终保存并回传领取或接管时的 generation。

## 验证与当前边界

日常开发、返修和独立复验按影响范围选择专项，并覆盖相关跨模块路径。只有产品负责人明确要求，或有重大风险且专项无法界定影响范围时，才启动完整回归。阶段最终验收和正式发布仍须取得相应的全量通过记录。

[GitHub Actions](.github/workflows/ci.yml) 在推送到 `main` 和提交 PR 时，自动检查 Web 语法、API、Worker、派发一致性、Runtime Profile 与 Adapter（S24）、Mission 治理、Run 生命周期、恢复和可控时钟。Windows 和 Ubuntu 均使用 Node.js 24。即使专项失败，只要 Node.js 已就绪且作业未取消，仍会执行 SQLite 备份与还原演练。可在本地复现自动检查。

```powershell
npm.cmd test -- "--suite=S01,S14,S18,S21,S24,S28,S29,S30,S44"
npm.cmd run verify:persistence
```

需要远端全量时，在 GitHub 的 **Actions → CI → Run workflow** 选择目标分支并手动运行。自动检查通过仅代表所列专项。远端两平台结果须分别核验，每个作业时限 120 分钟。

本地不加筛选的 `npm test` 仍按[注册清单](tools/test-registry.mjs)串行运行全部 46 套。以下为全量与专项命令示例，仅带 `--suite` 的示例限定了套件范围。

```powershell
npm.cmd test
npm.cmd test -- --mode=serial
npm.cmd test -- --mode=parallel --jobs=2
npm.cmd test -- --suite=S35,S42
npm.cmd test -- --report=C:\temp\minimap-regression.json
```

每套子进程独占环境和日志，终端打印开始、结束、单调时钟耗时、退出码/信号、失败原因和日志位置；结束后输出注册、选中、范围外、通过、失败、跳过、未运行、并发峰值、最慢项和墙钟/各套耗时之和。JSON 报告记录逐 ID 结果、首因、实际重叠区间与输出路径。未知 ID、空选择、非法并发度、重复/缺失注册、脚本缺失或冲突参数会在启动前非零退出；部分运行会逐项列出范围外 ID，且 `complete_registry_run=false`，不能作为完整回归记录。首败立即停止派发；Windows 使用独立 Job Object 回收受管进程树，非 Windows 使用独立进程组，超时/中断仍等待输出与进程关闭后才写汇总。未在本地实测非 Windows 回收路径。

只有同批提交、未提交差异、注册、依赖/配置和运行环境一致，且无跳过/漏跑/失败的完整成功报告才可引用。可由报告生成可核验记录：

```powershell
node tools/test-evidence-record.mjs --report=C:\temp\minimap-regression.json `
  --output=C:\temp\minimap-regression-record.json --executor=CLI `
  --command="npm.cmd test" --reason="最终同版完整回归"
```

证据工具会拒绝失败、跳过、范围外或环境已变化的报告。工作区模板默认用只读 Git/SQLite 模板完整复制出独立可写夹具；回退命令为 `$env:MINIMAP_TEST_TEMPLATE_CACHE='0'`。需要拆分夹具成本时，可用 `$env:MINIMAP_TEST_METRICS='1'` 与 `$env:MINIMAP_TEST_METRICS_FILE=<仓外JSONL路径>` 开启测试侧观测，正式计时默认关闭。实现与原始证据见 [§6.0 测试效率报告](docs/test-efficiency-report.md)。

测试使用隔离端口、临时目录、真实临时 Git 仓库和 SQLite，不连接真实模型、生产 Adapter 或外部 MCP。`node tools/smoke.mjs` 仍用于对已运行的本地服务执行基础冒烟测试。知识条目当前复用任务记录模型。完整全文知识检索、附件存储、PostgreSQL、通知推送和共享部署下的多实例并发尚未实现。服务端仍维持单实例架构，多个服务端进程共享同一 SQLite 数据库不受支持。项目指南和开发实施文档描述的是目标设计，其中的技术栈和能力不能据此视为当前实现。

[阶段 2 收尾报告](docs/stage-2-closure.md)记录了本地工程验收范围、权限修复和真实 Runtime 启用条件。

`npm run benchmark:hydrate` 使用独立临时数据库运行 `hydrateState()` 性能基线，不纳入默认 `npm test`；报告见 `docs/hydrate-benchmark-report.md`。

`node tools/data-layer-acceptance-test.mjs` 在临时目录演练 v8 备份升级、决策重试、审批回滚和派发恢复，已纳入 `npm test`。`npm run verify:persistence` 保留原 v11 样本的备份、还原、20 张表摘要与约束断言，并追加 v11→v12 升级、重复迁移、7 张新表、18 个不可变/状态守卫触发器、27 张持久化表和备份还原演练。两项均不读写默认业务库。详见 [v0.3 数据层验收报告](docs/mission-data-layer-acceptance.md) 和[已关闭的增量持久化重构](docs/adr/0002-incremental-persistence.md)。
