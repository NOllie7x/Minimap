# ADR-0006：Agent Run 生命周期、有效执行策略与保守恢复

> 状态：已接受，作为 v0.3 阶段 3.4–3.5 的实现约束
>
> 日期：2026-12-27
>
> 起点：`e2bfca1`；首次独立复验基线 `3a4f99d`；首次返修代码 `4cae1b3`；第二次复验基线 `9798681`；第二轮返修代码 `b2443d8`；第三次复验基线 `d19b071`；第三轮返修代码 `b125ac1`；Schema v11
>
> 关联：[Run 生命周期与恢复报告](../run-lifecycle-recovery-report.md)、[完整清单](../v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) §4.4–§4.5、[ADR-0004](0004-runtime-adapter-subagent-security-boundary.md)

## 背景

阶段 3.1–3.3 已能把批准的 Plan 可靠物化为 Mission Task 和依赖，但 Task 仍没有受控的 Agent Run 生命周期。现有 v10 `agent_runs`、v11 `run_dispatches` / `execution_commands` 已提供 Attempt、Lease、派发和幂等回执，却没有覆盖等待输入、显式重试、独立验证、重启分类、人工退休和取消未确认。

本阶段同时受以下边界约束：

- 生产 Adapter 注册表保持为空，真实模型、外部 MCP 和原生 Subagent 不在授权内；
- Schema v11 已包含足够的状态、代际、租约和事件能力，不修改已发布迁移；
- 阶段 4 才实现 Worktree Manager，阶段 5 才实现自动调度与长驻 Run Supervisor；
- 本地进程树和只读 Git 探测必须能作为真实工具测试，但不能扩大到用户目录或真实业务库。

## 决策

### 1. 仍以现有 v11 表为唯一权威

一个 Task 对应 `logical_run_key = workstream:<taskId>`，每次执行尝试是新的 `agent_runs.id` 与递增 `attempt`。`run_dispatches` 仍是派发事实，`execution_commands` 仍是写命令回执，`run_events` 和 `artifacts` 仍是不可变证据。本阶段不新增第二套 Attempt、Lease、状态表或迁移。

合法路径由 `server/run-lifecycle-policy.js` 的命令表描述，并由 `server/dispatch-repository.js` 的条件更新落实：

```text
pending → queued → claimed → starting → running
running → waiting_input → running
running / waiting_input → exited(blocked) 或 failed(closed) 或 uncertain(blocked)
blocked/exited → completed/closed 或 failed/closed（独立验证）
failed/closed → 新 Attempt pending（显式 Retry）
starting/running/waiting_input → cancel_requested → cancelled/closed（仅可信停止确认）
starting/running/waiting_input → uncertain/blocked（无法确认停止）
uncertain → failed/closed（精确人工决定 + 显式 retire）
```

v11 禁止 `starting → closed`，因此 `confirmRunCancellation` 在 `starting` 直接返回 `CANCEL_CONFIRMATION_REQUIRES_RECOVERY`，不再由底层触发器抛出裸 SQLite 错误。

### 2. 有效执行策略只收窄，并固化到新 Run 事件

`buildBoundExecutionPolicy()` 从当前批准的 Plan、Task、Workstream 和不可变 Profile 快照派生新 execution Run 的有效策略：

- 工具、读写范围和四项预算只能取 Profile 与 Workstream 的交集；
- 显式 Subagent 未开启时使用默认关闭策略；
- 失败策略、验收项、产物要求、执行策略和 Runtime 要求进入策略摘要；
- 新 Run 只接受当前 `mission-plan-validator-v2.2` 的批准证据；
- 绑定固定 Plan ID/版本/hash、Task、Workstream Key、Profile ID/版本、快照摘要和 logical key。

策略以服务端不可变事件 `run.execution_policy_bound` 持久化，不改写既有 `profile_snapshot_json` 或 v10 触发器。Worker/Adapter 的保留事件集合禁止伪造该事件。旧的同步/历史夹具可以显式标记 `lifecycleManaged:false`，真实服务创建的新 execution Run 始终为 `true`；生产启动门禁只消费当前验证通过的策略，不把夹具标记作为放宽开关。

### 3. 创建、领取、启动和重放采用两层最终检查

Launcher 在解析凭证和调用 Adapter `preflight` 前先执行只读资格检查；`beginRunLaunch` 在 `BEGIN IMMEDIATE` 写锁内再次检查 Mission、Task、依赖、Profile、当前批准 Plan、并发名额、逻辑执行身份、权限策略和工作区绑定。两次检查使用相同的 Repository 规则，避免 Profile/Plan/Task 变化在外部检查前产生无用调用。

`launchGranted` 只在首次 `claimed → starting` 的提交结果中返回一次，不持久化为可购买的“许可凭据”。同键重放永远 `launchGranted:false`；异键并发只有一个事务赢得启动，其余得到稳定的 Lease 冲突。

所有进程创建、Adapter 调用、Git、文件系统探测和独立 verifier 都在 SQLite 事务外。数据库写入只做短事务，且状态、Dispatch、事件、Decision、Artifact 验证状态和命令回执在同一事务提交。

### 4. 完成请求、等待输入和独立验证相互分离

Worker/Adapter 可以提交带稳定 `completionId` 的完成请求，但只产生 `run.completion_requested`；相同 `completionId` 不同内容返回 `RUN_COMPLETION_CONFLICT`。完成请求、退出码 0 或无 OS 退出码都不能把 Run 写成 `completed`。

`waiting_input` 仍占用执行名额和租约，Dispatch 保持 `running`，普通 Worker 事件/产物写入被拒绝。输入 Decision 必须精确绑定 Run、Attempt、generation；只有活动会话确认投递后才恢复 `running`。同一 `requestKey` 不能在结束后重新等待，重复 `deliveryId` 不能自动重发，其他 pending Decision 或取消请求会阻止确认输入。

独立验证只能消费 `blocked/exited`：

- 服务端 verifier 是构造时注入的可信依赖，生产接线当前传 `null`；
- 调用方不能提交 `passed:true`；
- 验证证据绑定 Run、Attempt、generation、可信退出事件、当前 Attempt 的必需产物、实际摘要、工作区摘要、验收项和验证器 ID；
- 验证失败可按失败策略终止当前 Attempt 并产生人工决定，但不改变 Mission 终态。

首次独立复验后进一步收紧：`expected_artifacts` 含 `/` 或 `\` 时按路径要求处理，只允许以规范 `storageRef` 唯一匹配当前 Attempt 的 `relative_path` 产物，不能用显示 `name` 冒充路径；裸逻辑名继续按显示名兼容。同一必需路径出现多个候选直接拒绝。每个验收测试必须恰有一条一致结果，重复同名、必需项缺失、整体通过但必需项失败或同时携带 `failureReason` 均在事务写入前拒绝。

### 5. Retry 必须显式创建新 Attempt

普通 `createExecutionRun` 在 Task 已有任何历史 Attempt 后返回 `RUN_RETRY_REQUIRED`。只有显式 `retryRun` 能在同一写锁中：

1. 核实上一 Attempt 是 `failed/closed`，无后续 Attempt、无未确认副作用且预算允许；
2. 重新验证当前批准 Plan、Task、Profile 和能力；
3. 检查 `max_retries`、失败类型、最早退避时间和 Mission 并发；
4. 创建新 Run ID、相同 logical key 和 `attempt + 1`；
5. 写入新策略绑定、重试事件和命令回执。

取消、成功、待验证和 uncertain 的 Attempt 都不能被普通 Retry 覆盖。失败策略 `fail_fast`、`block_on_failure`、`retry_then_block` 均只产生结构化评估和必要人工决定，不由单 Run 直接结束 Mission。

### 6. 取消、未确认和文件保留分开记录

取消先写 `run.cancel.requested`，再向本进程中匹配 Run 与 generation 的调用发送 AbortSignal。只有 Adapter 返回可信停止事实并完成 `run.cancel.confirmed`，Run 才进入 `cancelled/closed`。

若执行器忽略中断、结果未知或中断处理无法证明进程树已停止，状态进入 `blocked/uncertain`，保留名额、工作区、日志引用和精确 `run_recovery` Decision。不同幂等键的重复在线取消复用已有请求事实，不重复写事件或发信号。无派发 `pending` 只允许 manager/admin 按版本取消；queued 保持既有角色规则；claimed 的 Worker 必须是当前 holder 且严格满足 `now < expiresAt`，等于或晚于截止时间留给恢复路径。未发许可的 claimed 可由恢复安全回队；已发许可的 `starting` 必须走恢复协议。

任何取消、失败、重试和恢复路径都不执行 `reset`、`checkout`、`clean`、`stash`、删除 Worktree 或删除日志。工作区摘要和 dirty/untracked 内容在服务重启后仍可核对。

### 7. 恢复分类是建议，不是自动重启

`server/mission-run-recovery.js` 按持久状态、Lease 与观测把 Run 分为：

- `pending/queued/claimed/starting/running/waiting_input/exited/uncertain/closed` 对应事实类别；
- 过期 `claimed` 且从未发许可/绑定身份时才可安全回队，不创建新 Attempt；
- 收到过启动许可但结果不明、过期运行或失联租约进入 `uncertain` 与人工核实；
- 只有同时匹配 host、Run、Attempt、generation、Session、新鲜观测、可恢复协议和当前目录 `supports_resume=supported` 的探测，才成为 `recoverable_session_candidate`，仍不自动重连或 spawn；
- 已结束待验证只进入验证，不重跑；
- 人工退休需要绑定该 Run/generation 的已批准 `run_recovery` Decision，明确包含“已停止”和“工作区保留”及证据。

恢复扫描从数据库重建分类，不依赖旧内存 active 映射。启动扫描 `startedProcesses:0`；重复扫描与并发扫描只产生一笔恢复 Decision。持久的 `run.recovery_observed` 与 `run.recovery.diagnostic` 事件按幂等键去重，并只保存路径/实例摘要。

### 8. 受管根、进程树和 Git 观察使用显式身份

受管目录只能来自服务端配置的 `managedRoots`；Run 工作区先按 Mission `workspaceRoot` 做 `resolveContainedPath` 再观察。诊断只生成建议，不自动清理。

Windows 进程树工具以随机 ownership token 识别本次创建的父/子/孙进程，并复核 PID、CreationDate 与命令行实例身份；停止后再次枚举，只有剩余匹配进程为 0 才报告确认。它不按进程名、裸 PID 或 `taskkill` 返回码判断成功。

Git 观察器只接受服务端配置的绝对 Git 可执行文件，清理环境、禁用系统/全局配置、fsmonitor、untracked cache 和可选锁，只运行只读命令。它区分仓库根、分支、HEAD、base commit、tracked 修改、untracked 文件、截断和路径不可用；不修改仓库，也不把检查失败当作干净。

### 9. 受信上下文绑定模块私有对象身份

Mission 与 Mission Run 的受信上下文在构造时登记到各自模块私有的 `WeakSet`，不在对象上保留任何可读、可复制或沿原型链查找的授权标记。`requireTrusted` 在读取 `role`、`actions` 等字段前先用对象身份查询 `WeakSet`；普通展开、`Object.create`、属性描述符复制、修改字段和 Proxy 包装都不是原对象。工厂只用于服务端可信身份映射，不能由请求体提供角色或 grants。HTTP 身份仍只来自认证主体与项目成员关系，请求体中的 Actor、角色、generation、工作区根和验证结论全部拒绝。

### 10. 生产执行继续失败关闭

生产 Adapter 注册表继续为空，生产独立 verifier 为 `null`，因此真实启动得到 `ADAPTER_UNAVAILABLE`，生产验证得到 `RUN_VERIFIER_UNAVAILABLE`。测试矩阵、本地 Node 进程 Adapter、确定性 verifier、fake Adapter 和临时 Git 仓库只在显式测试依赖中启用，不通过 HTTP、环境变量片段或默认值进入生产目录。

### 11. 首次独立复验后的产物、超时与取消补强

1. 受信上下文改用 `WeakSet` 后，代理、继承和描述符克隆均由对象身份直接拒绝。
2. Artifact 授权统一消费 Workstream 收窄后的有效执行策略：必须在当前有效工具集合中拥有 `create_artifact`、不命中 deny、工作区非只读，且 `relative_path` 位于有效写范围；`opaque_ref` 不能替代无法证明的路径范围。Launcher/HTTP/MCP 先校验 Mission 根与当前 raw worktree 的真实包含，仓储事务内再次核对 Lease holder、generation、阶段、工具与规范路径。审计写入失败不改变拒绝结果。
3. 独立验证按 canonical path 唯一解析要求，拒绝显示名冒充、重复候选和矛盾验收；证据绑定 Run、Attempt、generation、退出事件、Artifact 摘要、工作区和 verifier。
4. API Adapter 把取消/超时首次原因锁定；AbortSignal、传输结束和是否存在可信结束状态分别进入结果/错误详情。等待窗口耗尽只说明没有停止证据，不推断远端停止；超时后迟到的普通成功不能形成正常退出，只有解码器显式给出 `timed_out`/失败终止状态才可按失败关闭并保留 `RUN_TIMEOUT`。
5. Worker claimed 取消严格在截止前；无派发 pending 仅管理角色；旧低层 `cancelClaimedRun` 也复核 holder 与到期时间，不能作为绕过入口。

### 12. Windows CLI 使用完整 Job Object 边界

Windows `createCliAdapter` 不再通过 `taskkill /T` 或根进程 `exitCode` 推断整树停止。受信 helper 在目标恢复运行前调用 Win32 Job Object API，以 `CREATE_SUSPENDED` 创建目标、先 `AssignProcessToJobObject` 再 `ResumeThread`，并设置 `KILL_ON_JOB_CLOSE`、不授予 breakaway。所有后代自动属于同一 Job，包括 detached 孙进程。

取消、超时和输出超限时，helper 调用 `TerminateJobObject` 并查询 `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses`；只有归零才写入 `stopped-confirmed`。目标自然退出时也确认 Job 为空并写入 `exited-confirmed`，从而区分自然退出与强制终止。helper 丢失或结果文件缺失时客户端返回 unknown，由 Launcher 进入 uncertain，而不是声称已停止；helper 退出时在 `finally` 关闭 Job 句柄仍由 OS 兜底，但不能替代确认证据。

helper 由系统内置 .NET `csc.exe` 从仓库常量源码编译到独立临时目录，不使用 shell、外部依赖或用户配置。独立 `process-tree.js` ownership-token 工具保留为测试观察器；不以“扫描到空”替代 Job 边界确认。

### 13. 第二次独立复验后的结果判定与验证归属

1. 所有 Adapter 返回结果统一经过 `classifyAdapterOutcome()`。`started`、`running` 和 `unknown` 不是停止证据；调用函数已经返回也不能自动满足终态契约。没有持久接管协议时进入 `blocked/uncertain`，保留 Session、PID、用量、日志和恢复决定，不产生 `executor.exited`，不释放名额。
2. `crashed`、`timed_out` 和 API 的失败别名没有 error 时，仍按已确认启动和明确终止状态结算；未确认启动时保持 uncertain。`failed_to_start` 与已确认启动冲突时同样保守核实。只有明确退出、无信号并符合执行器契约的结果才能进入 `blocked/exited`；API 可保留 `exitCode:null`，CLI 缺整数退出码保持 uncertain。明确非零退出按既有失败策略关闭，不自动重试。
3. 统一错误重建保留 Adapter 已给出的可信详情，例如 `stopConfirmed:true`，不能用统一兜底值覆盖更早停止证据。非终态结果即使带预算错误或其他 error，也不能被直接关闭为失败终态。
4. 独立验证前从数据库重建当前 Mission、Task、Workstream、Run/Attempt/generation、退出事件、Artifact 和 Workstream 收窄后的有效执行策略。Mission 根与 Run 工作区必须存在、为目录且词法路径等于当前真实路径；Run 工作区不能直接复用 Mission 根。产物 `relative_path` 必须先通过规范路径与写范围，再证明真实目标等于规范词法目标；父目录 Junction、失效链接、目录替代、越界和兄弟目录重定向全部拒绝。
5. 验证前建立文件基线，流式读取 64 KiB 分块并分别计算身份和 SHA-256；单文件与合计预算有上限，超过上限只能失败关闭。回调期间工作区换名/替换、文件内容改变、同路径目录重建或路径重定向时，服务端负面事实优先于 verifier 自报的 `available/accepted/passed`。
6. 只有拟返回 `passed` 的结果需要在回调后再次核对根、父目录、文件身份和摘要；明确 verifier `failed` 仍按原策略关闭。任何文件读取和外部 verifier 调用都发生在 SQLite 写事务外。
7. 最终 `recordRunVerification` 写事务接收服务端生成的 `verificationBaseline`，在更新 Artifact 前重新比对 Run 版本/状态、Attempt、generation、Dispatch、退出事件和持久 Artifact 集合摘要。回调期间 Artifact 集合或验证状态漂移、或者已有非 pending Artifact，拒绝整个事务；状态、Artifact 验证、事件和回执继续原子提交/回滚。
8. 文件系统到数据库提交之间的跨系统 TOCTOU 无法由 SQLite 消除；本阶段不宣称跨系统原子或 OS 沙箱，阶段 4 Worktree Manager 才负责更强的工作区身份创建与隔离绑定。

### 14. 第三次独立复验后的结算一致性与启动前工作区根

1. `stopConfirmed` 只按显式输入解释，不再在统一错误中默认合成 false。`timed_out/crashed/exited` 携带显式 `stopConfirmed:false` 或非 true 值时保持 uncertain；字段缺省的 X04/W05 已确认终止正例保持失败关闭。`exited` 必须有服务端启动确认，没有 `onStarted` 的 X03 进入 uncertain 并保留恢复决定，不调用需要 running 的终态命令，不伪造 `started:true`。
2. Adapter 正常返回与抛出异常共用同一结果分类。错误优先保留显式停止反证、身份、用量、日志与首因；不确认启动时只走 `recordRunLaunchFailure`/uncertain，不伪造退出事件。
3. 用量事件始终按原幂等键完整入账一次并按 Run/Mission 预算计算。预算超限作为 `budgetExceeded` 结构化详情附加；仅当不存在更强首因时才生成 `BUDGET_EXHAUSTED` 失败结论。超时、取消、已有错误或确认取消不能被迟到用量覆盖，未来启动仍受累计用量门禁约束。
4. `recordRunExit` 的非零退出由同一数据库事务结算为 `failed/closed/EXECUTOR_EXIT`；Launcher 响应依据实际结算结果返回相同 `runState`、`dispatchStatus`、退出码、`failureCode`、失败策略和稳定错误。`EXECUTOR_EXIT` 进入 Runtime 错误 taxonomy。重放仍复用许可回执，不创建新执行。
5. 终态/uncertain 数据库写入失败时不得描述为已持久化。能转 uncertain 则转；若 uncertain 也失败，响应返回 `stateRecorded:false` 并读取真实当前 Run/Dispatch 状态，保留原始写入失败作为响应错误。
6. `inspectRunWorkspaceRoot()` 成为绑定、Launcher preflight 和独立验证共用的根规则：Mission 根/工作区必须真实存在、为目录、绑定词法路径等于真实路径；可写 Run 不能使用 Mission 根；任何根 Junction/链接重定向在调用 Adapter 前拒绝。只读 Run 继续允许 Mission 根。
7. 绑定阶段对可写 execution Run 使用共享根规则并映射为 `PATH_OUTSIDE_WORKSPACE`。Launcher 在访问凭证和调用 Adapter preflight 前执行首次检查；异步 preflight 结束后、发放 `launchGranted` 前再次检查并比较根目录 `dev/ino/mode/birthtimeNs`，因此 X11 在 preflight 前零调用拒绝，preflight 内同路径换目录允许 preflight 调用一次但许可/启动/execute 均为 0。
8. preflight 后复核到 `beginRunLaunch`/物理启动仍有最后 TOCTOU 窗口，跨重启的同路径目录持久身份留给阶段 4/5；本轮不以提示词、时间等待或关闭 Adapter 代替结构性检查。
9. `createApiAdapter()` 在超时后重建规范错误前检查 `decoded.error.details` 是否自有 `stopConfirmed`，只有严格布尔 `true` 才算确证停止。显式 `false/null/0/"true"` 等非 true 值统一走超时未确认路径：`processStatus:"unknown"`、首因 `RUN_TIMEOUT`、`abortSent/transportSettled:true`、`stopConfirmed:false`，同时通过原结果数据流保留 Session、规范事件、用量和 `budgetExceeded`。缺少该字段的明确失败终态、计时器前返回、取消和正常路径保持原语义。

## 被拒绝的方案

- **把任务写入权限直接传给 Run**：Profile 的全部权限可能远大于单个 Workstream；拒绝。执行策略必须取交集。
- **用新表保存“有效策略”或“取消请求”**：v11 的不可变服务端事件与现有字段已能精确重建；不为同义事实新增迁移。
- **启动失败自动重试或自动释放 uncertain 名额**：丢失停止证据时旧进程可能仍在运行；拒绝。必须显式核实与退休。
- **以零退出码或 Adapter 自报 `passed` 判定完成**：拒绝。必须是可信退出加独立验证。
- **以 PID、进程名、根进程消失或 `taskkill` 返回码判断整树停止**：拒绝。必须核对实例身份并在停止后复测剩余集合。
- **用 `opaque_ref`、显示名或受信对象副本替代路径/身份证明**：拒绝。路径必须绑定 `storageRef`，产物要求必须唯一，上下文必须通过 `WeakSet` 对象身份。
- **超时后收到普通成功便转为待验收退出**：拒绝；等待窗口与迟到结果都不能证明远端停止。
- **把根进程自然退出当成取消成功**：拒绝。Job 结果必须区分 `exited-confirmed` 与 `stopped-confirmed`。
- **重启扫描发现 queued/claimed 就自动启动**：阶段 5 之前没有常驻调度与预算编排；拒绝。扫描只分类和建议。
- **允许历史 v2.1 或夹具 `lifecycleManaged:false` 启动新 execution Run**：拒绝。历史保持可读，新授权必须来自当前 v2.2 事实。
- **把 `started/running/unknown` 或 Adapter 函数返回当作进程结束**：拒绝。没有停止证据就进入 uncertain，保留名额与恢复路径。
- **相信 verifier 自报通过即可越过当前目录和文件身份**：拒绝。拟通过结果必须重新证明根、父目录、文件和摘要未变。
- **在 SQLite 写事务里读取大文件或等待外部 verifier**：拒绝。文件基线消费在事务外，事务内只复核可序列化的数据库身份与摘要基线。
- **将显式 `stopConfirmed:false` 当作最终停止，或把缺省字段默认成 false**：拒绝。显式反证保持 uncertain，缺省按既定终态契约单独判断。
- **用迟到用量或预算超限覆盖已锁定的超时、取消或错误首因**：拒绝。用量完整入账并另列超限，不制造第二次结算或绕过累计预算。
- **仅在验收阶段拒绝 Mission 根或重绑定工作区**：拒绝。绑定、凭证/Adapter preflight 前和发许可前共享同一根规则与目录身份检查。
- **在 API 超时归一化时无条件写 `stopConfirmed:true`，或用 truthy/空值合并解释反证**：拒绝。只接受自有字段严格布尔 true；其余显式值保留未确认语义。

## 后果

正面：

- 3.3 的批准 Plan/Task 可以经真实服务走到可核对的 Attempt、派发、等待、退出、取消、验证和恢复。
- Schema 保持 v11；状态、租约、事件、回执和文件保留均可通过故障注入验证。
- 未确认结果不会误报成功，不会自动重发许可，也不会自动删除 dirty 工作区。
- HTTP、Launcher、仓储和旧 Task 之间的权限边界有一致的拒绝语义。
- Windows 本地 CLI 的取消、超时和输出超限可以通过完整 Job 边界留下可验证停止证据，不再被 detached 后代欺骗。

代价与未完成条件：

- 没有真实生产 Adapter，无法宣称已验证真实模型调用、真实 Runtime Session 重新附着或真实进程树取消；
- 没有阶段 5 的常驻调度器、自动调度循环和全局预算编排，启动扫描不会执行任何 Run；
- 没有阶段 4 的 Worktree Manager，Git 观察器只提供只读事实，不创建、切换、清理分支或 Worktree；
- 多服务端实例共享一个 SQLite 仍不受支持；本阶段的并发证明是独立 SQLite 连接，不等于生产多实例部署；
- 恢复中的“同会话重新附着”只有合同和精确候选分类，真实 Runtime 能力当前保持 `unknown`；
- Job Object 覆盖本地 Windows 受管进程；真实 Provider 的外部远端任务是否停止仍需 Runtime 适配器/阶段 8 的真实结束协议，不能由本地 Job 证明。
