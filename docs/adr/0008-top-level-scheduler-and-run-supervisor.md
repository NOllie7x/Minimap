# ADR-0008：顶层调度、Run Supervisor 与 Provider 限流事实

> 状态：§6.1 已实施；R8-00～04 第八轮集中返修完成，实施者仅完成受影响专项验证，待架构师独立复验
> 日期：2027-01-01
> 起点：`c14c499306faed852fa9fe21efa20f22d9804b76`；R8 返修起点 `b83db3da593a6fa630aaa5e6890db07aa4fc0944`；Schema v12，无新增迁移
> 关联：[完整清单](../v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) §6.1、[ADR-0002](0002-incremental-persistence.md)、[ADR-0004](0004-runtime-adapter-subagent-security-boundary.md)、[ADR-0005](0005-mission-planning-command-authority.md)、[ADR-0006](0006-run-lifecycle-and-recovery.md)、[ADR-0007](0007-worktree-manager.md)

## 背景

Plan 批准后已经能生成 1～3 个 Mission Task、依赖边、批准策略和 `not_dispatched` 结果；Run 生命周期、Dispatch、Lease、不可变事件、显式 Retry、Worktree、前驱集成基线和独立验证也已经存在。阶段 5.1 要补的是让已经批准的工作自动继续，同时不把“候选可排队”“执行名额可领取”“许可可发放”和“失败后允许重试”混成同一判断。

在 `c14c499` 起点，`claimRunLease` 和 `beginRunLaunch` 只检查 Mission `concurrency_limit`。批准 Plan 的 `max_parallel` 与 `parallelizable=false` 没有在领取和发许可时落实，手动领取即可让两个应串行或超过 Plan 上限的 Run 同时进入 `claimed`。同时缺少常驻调度、Provider 冷却持久事实和本实例持有的长任务租约维护。

## 决策

### 1. Dispatch Repository 是名额与互斥的唯一最终裁决

`server/dispatch-repository.js` 的统一资格判断读取当前 Project、Mission、批准 Plan、Task、依赖、Profile、工作区和 Provider 限流事实。它区分三种使用场景：

- 排队检查不占名额，允许合法候选先写入 `queued`。
- 调度预选调用只读 `assessRunDispatchEligibility()`，结果只用于决定是否尝试领取，不授予名额。
- 手动/自动领取、Launcher 启动预检、`beginRunLaunch` 写事务和显式 Retry 都在 `BEGIN IMMEDIATE` 内重新检查占位。

占用只认 Dispatch 的 `claimed`、`starting`、`running`、`uncertain`，以及无 Dispatch 历史记录中不能证明已经结束的保守状态。`queued`、`blocked/exited`、`failed/closed` 和确认取消/退休后的 `closed` 不占执行名额。`waiting_input` 对应 `running`，仍占名额；`uncertain` 保持名额直到精确恢复决定和退休事实。

顶层 execution 同时满足：

- Mission `concurrency_limit`；
- 当前批准 Plan 的 `max_parallel`；
- MVP 上限 3（Mission 与 Plan 校验已经把它限制在 1～3）；
- 任一候选或占用项 `parallelizable=false` 时的双向独占。

拒绝返回稳定错误码：`MISSION_CONCURRENCY_LIMIT`、`PLAN_CONCURRENCY_LIMIT`、`WORKSTREAM_SERIAL_CONFLICT`、`PROJECT_ACTIVE_MISSION_CONFLICT`。失败方不增加 Run、不改变版本/代际/占位、不写成功回执或领取事件、不启动进程。

### 2. Scheduler 只协调既有受信服务

`server/mission-scheduler.js` 只处理 `running` Mission 当前批准 Plan 内的 execution Task，并按 Task 的稳定物化顺序处理。它不创建第二套 Run、Lease、Dispatch 或 Plan 状态，而是依次调用既有生命周期服务与 Launcher：

```text
createExecutionRun
  → prepareExecutionWorkspace（受信 Worktree / 前驱基线）
  → enqueueExecutionRun
  → claimExecutionRun
  → Launcher.launch
  → verifyRun（仅在 blocked/exited 且存在受信 verifier 时）
```

Scheduler 为每个 Mission 分别生成模块私有受信管理上下文与 Worker 上下文；它不接受 HTTP 请求提供的 Actor、路径、预算、时钟、generation 或通过标志。Plan 的 `max_parallel` 和 `parallelizable` 仍以当前批准 Plan 为准，排队快照不成为授权来源。

调度命令键由 action、Project、Mission、Plan/摘要、Task、Run、Attempt、generation 和适用的 pre-action 版本稳定派生。`launch` 键不包含会在 Lease 续租时递增的 Run `version`，避免已领取的长 preflight 在续租后被重复识别并再次调用 Launcher。领取键包含排队版本，因此过期回队后下一次领取使用新键和递增 generation；旧键只回放旧回执，不能产生新领取或许可。

一个执行的长 Launcher Promise 不阻塞同一扫描继续处理其他就绪 Task，但同一 Run/generation 的 launch 在内存中只保留一个在途入口。扫描、唤醒和重启都不会根据“扫描到活动行”猜测或重发许可。

### 3. Run Supervisor 负责恢复屏障、循环和本实例租约

`server/run-supervisor.js` 在第一次调度前强制按 Worktree → Integration → Run 顺序执行恢复；调用方不能通过 `runOnce({recover:false})` 绕过。恢复入口仍不启动进程。后续扫描可调用既有启动扫描处理新的过期租约，但不会代替人工确认停止。

Supervisor 提供单次 `runOnce()`、可停止定时循环、去重 `wake()`、`stop()`、`status()` 和 `drain()`：

- 恢复、扫描或排空期间调用多次 `wake()` 只排队一次后续扫描。
- `stop()` 立即失效当前扫描代际和本 Scheduler 已发出的 Launcher 控制身份，清除扫描/心跳定时器；之后即使再次 `resumeDispatch()`，旧等待返回也不能因全局开关重新变为有效。
- 停止循环不声明进程或远端会话已经停止；`processStopConfirmed=false`，`inFlight` 和 `drain()` 如实保留在途工作。
- `drain()` 等待当前恢复、扫描、Lease 维护、启动与心跳调用，或返回其仍未结束的明确标记，不把仍在准备或扫描的状态报告为空闲。
- 只有本 Supervisor 在内存中记录、且数据库仍匹配本实例 Actor 与 generation 的 Lease 才调用 `renewRunLease()`。扫描到其他实例的 claimed/starting/running 只跟踪，不续租、不抢占。
- 续租失败、所有权变化或过期后立即停止续租；恢复沿既有 uncertain/manual retirement 路径处理，旧代际不能复活。

生产装配默认不启动循环。只有服务端配置显式请求、已注册经审查 Adapter、并且存在独立 verifier 时才允许启动；当前 `productionAdapters=[]` 且生产 verifier 为 `null`，因此即使打开服务端请求配置也保持失败关闭，不自动接管 Mission 或生成执行效果。

### 4. Provider 限流使用不可变事件和既有 Human Decision

Adapter preflight 在领取后、发许可前抛出 `RATE_LIMITED` 时，Launcher 不释放 Lease 后再补状态；它在同一 Dispatch 写事务内完成：

1. 核对当前 holder、generation、Lease 有效性和未取消状态；
2. 计算 Provider 级下一次允许时间；
3. 将 Dispatch 回队并清空执行 Lease；
4. 追加 `scheduler.provider_rate_limit` 不可变事件，保存 revision、次数、上限、下次时间、Run/generation；
5. 达到上限时原子创建 `clarification` Human Decision，并在事件中绑定该决定。

Provider 是受信 Run 身份中的不可变字段。限流状态以 Provider 为范围跨 Mission 有效，不同 Provider 互不阻塞。状态不新增表：每次状态变化以递增 `revision` 追加到现有 `run_events`，读取时取该 Provider 最大 revision，写锁内完成下一 revision 计算，因此重启、重放和独立连接不会清零或倒退限制。

冷却以 `now < blockedUntil` 为准，恰好到期允许下一次领取。达到次数或时间上限后状态变为 `exhausted`。自动调度、手动领取、Launcher 预检与 `beginRunLaunch` 共用同一 Provider 守卫。

耗尽后没有自动无限重试。人工操作复用现有 Mission `resolve-decision` 授权入口，使用该事件绑定的 Decision，以 `outcome=approved` 和 `resolution.action="retry"` 显式授权一个有界新周期。只有 Project、Mission、Plan、Task、Run、generation、Provider 与事件上下文完全匹配的已批准 Decision 才可清限；无权、过期、取消、拒绝或不匹配的决定只读回放原拒绝。拒绝或取消原决定本身不放行 Provider；有权管理者仍可从当前受限 Provider 下仍有 queued/claimed Run 的 Mission，经同一 `create-decision` 入口创建绑定“当前 Provider + 当前限流 revision”的新 recovery clarification，再经 `resolve-decision` 批准新的有界周期。该 fresh Decision 不继承原 Run 的处置权，旧 revision 的批准在清限或再次耗尽后自动失效。一次有效批准只追加一次 `cleared` 状态转换，后续领取按新的周期计数。

同一 Provider 当前 revision 只允许一个 pending 或未消费的已批准处置事实。并发 late preflight 返回若属于已存在的冷却/耗尽事件，只能把自身 claimed 回队并引用现有处置，不再递增次数或创建第二个决定；新预检在调用 Adapter 前也会被同一守卫挡住。

预检发起时同时固化 Provider 周期版本；活跃限流事件保存该版本，clear 后以 clear revision 开始下一周期。写事务若发现迟到结果属于旧周期，只按当前 Lease 回队对账，不重新扣次、创建决定或改写新周期。新发起且真实触发限流的请求仍按当前周期计次。

发许可后的 `RATE_LIMITED` 仍按现有失败、显式 Retry 或 uncertain 契约关闭当前 Attempt，不回收许可，也不由 Scheduler 自动创建新 Attempt。

### 5. 阻塞退出仍需受信验证

Scheduler 只在 Run 为 `blocked`、Dispatch 为 `exited` 时继续独立验证。没有 verifier 时保留 `blocked/exited` 并报告 `RUN_VERIFIER_UNAVAILABLE`；不得因为退出码为 0、旧快照、手动修改 Task 或存在 Run 记录就解锁后继。验证通过由既有事务更新 Task/dependency，下一次扫描才为后继准备 Worktree。后继基线由 Integration Manager 从已验证前驱冻结点计算，并由 Worktree Manager/Launcher 在准备、领取、预检和发许可前复核。

## 被拒绝的方案

- **只在 Scheduler 里过滤名额**：手动领取、Launcher 和 Retry 仍可绕过；拒绝。
- **用 `updated_at` 当乐观锁或把 Run `version` 放进已领取启动键**：续租会改变版本，造成假的新请求；拒绝。
- **用数据库删除/抢占旧 Lease 来回收名额**：无法证明旧进程/远端会话已停止；拒绝。
- **停止循环时自动终止所有活动执行**：会把调度循环停止误写成进程停止证明；拒绝。
- **为每次退避修改 Run/Profile 字段或新建调度表**：已有不可变事件、revision 和 Human Decision 能承载同样的持久事实，且不扩大 Schema v12；拒绝。
- **Provider 限流只影响单个 Run**：同 Provider 的其他自动调度仍会持续撞击限流；拒绝。
- **耗尽后自动 Retry 或允许任意已批准 Decision 清限**：会无限重试或绕过人工授权范围；拒绝。
- **让普通 Retry 决定覆盖预算或无副作用证明**：决定不增加预算，也不证明外部效果已经停止；拒绝。
- **生产 Adapter/Verifier 为空时启动调度循环**：Scheduler 会创建无执行能力的占位 Run 或伪造完成；拒绝。

## 后果

正面：

- 手动、自动、Launcher 预检、发许可和 Retry 共享同一名额与互斥规则。
- 已经批准的可执行工作可以自动推进；依赖后继只消费当前受信集成基线。
- 长任务由实际持有人续租；重启、失去所有权和停止循环都不会猜测停止或重复发许可。
- Provider 冷却跨进程/重启持久，次数和等待时间有上限，耗尽后可经现有授权入口人工恢复。
- 没有新增 HTTP 控制面、身份开关、Schema 迁移或外部 Provider 调用。

限制：

- 生产 Adapter 仍为空，独立 verifier 仍为 `null`，因此生产自动调度保持关闭；真实 Provider、外部 MCP、Subagent 和阶段 7～8 接线仍未验证。
- 多个服务端实例共享同一 SQLite 仍不在支持范围内；“本实例”以唯一 Supervisor Actor 和数据库 Lease 事实识别。
- Git、文件系统与 SQLite 提交之间仍存在宿主机 TOCTOU 窗口；现有 Worktree/Integration 证明和发许可前复核仍是最终边界。
- 已耗尽且被人工拒绝或随 Mission 取消的 Provider 状态保持保守阻止，直到有权管理者从当前仍有排队 Run 的 Mission 提交并批准绑定当前 revision 的新 recovery Decision；不存在自动恢复或跨 Project 继承旧批准。
- recovery Decision 的申请、批准和消费均复核原 Project、Mission、Plan、Task、Run、Provider、attempt/generation、限流 revision 与当前有效等待状态。绑定 Run 取消或租约失效后，历史回放仍可读取，但尚未消费的批准不能再产生清限效果，也不会自动转给同项目另一 Run 或其他 Project；它不阻塞符合条件的新申请。

## R1 首次独立复验后的返修

首次独立复验确认四类阻断：异步等待后的旧调用仍可发许可或起进程、挂起/确定失败的 Adapter preflight 无界续租或换代际重试、Provider 耗尽决定误绑定一次性 Run 且并发返回重复建决定、S46 继承环境筛选变量后可能空跑却报告 PASS。R1 采用以下边界：

- Launcher 区分 `pre-permit`、`post-permit`、`executing`。每次外部等待结束、接触凭证、Adapter preflight、发许可和实际调用前都复核本次受信调用身份、当前 lease/取消/资格、Profile/Plan/Task 与工作区/前驱证明；发许可后失效只进入 uncertain，不新起进程，也不伪造停止。
- Scheduler 每次 Launcher 调用携带由当前扫描代际生成、可撤销的控制身份；`stop()` 撤销该代际，`resumeDispatch()` 建立新代际。Token preflight、工作区核验和 Provider preflight 都有默认 60 秒可信时钟上限，超限停止续租；Adapter preflight 的确定失败原子关闭当前 Attempt 并记录失败策略/人工决定，人工 `retry` 决定可授权显式新 Attempt，不能靠换代际无限重放。
- Provider 限流读取运行事件最新 revision；一个 revision 至多一个有效处置事实，拒绝/取消/过期不会自动放行，也不会覆盖当前事实。恢复必须由受信管理角色在仍有同 Provider 排队 Run 的 Mission 中重新申请并批准当前 revision。
- S46 正式注册入口始终执行全部用例；已退休的 `MINIMAP_SCHEDULER_TEST_CASE` 会使运行失败。开发者单例必须直接调用 `node tools/mission-scheduler-test.mjs --case=<name>`，未知名称直接失败。

## R2 第二次独立复验后的返修

第二次独立复验确认三类组合阻断：普通 Retry 决定可越过已用尽预算、旧预检在 clear 后落入新周期重复计次、recovery 决定在绑定 Run 取消后仍可批准或消费。R2 在既有模块边界内收紧：

- Retry 始终独立复核逻辑累计与 Mission 剩余预算、外部副作用证明、当前批准 Plan/策略、精确人工决定、并发和有效执行策略。人工 `retry` 可处理有额度时的认证失败等人工原因，但不能增加预算或证明外部副作用已停止。
- Launcher 在 Adapter 预检前固化受信 Provider 周期 revision，`deferRateLimitedRun` 在写事务内区分旧周期迟到与新周期真实失败。旧返回只与当前 Lease 对账；同周期并发不重复计次，clear 后新请求会建立新周期。
- recovery Decision 的创建、批准和 provider guard/claim 消费共享当前等待资格检查；approved 过期或绑定 Run 取消后不再产生新授权，也不阻塞新的合格申请。同键历史回放仍返回原批准，但不被当作新的消费授权。

## R3 第三次独立复验后的返修

第三次独立复验确认：普通人工批准仍可越过 `max_retries`，异步等待期间提交的累计用量未进入最后启动检查，同代际回队会让旧恢复批准重新匹配，以及已有 claimed 的 Launcher 能在未切换 Provider 周期时进入 Adapter。R3 在既有模块边界内统一最终事实与写入时点：

- 生命周期策略独立返回次数、退避、预算和副作用硬条件；Dispatch 的 Retry 写事务在消费人工决定后仍逐项复核。人工批准可以解除额度内的 `AUTH_FAILED` 等非自动重试原因，但不能增加 `max_retries`、绕过退避/预算/副作用或扩张当前批准策略。拒绝时不创建 Attempt、策略绑定、回执、许可或执行。
- Dispatch 以“每个 Run 取最后 `run.usage`、再汇总 Mission”的统一口径复核四项预算。`validateRunLaunchCurrent` 在预检、异步返回、发许可前后及 `execute` 前调用；`beginRunLaunch` 在同一写事务再次复核。预许可拒绝不发许可，许可后拒绝不启动进程并沿用 `uncertain` 协议，已发生的用量和停止证据不回滚。
- recovery Decision 的申请把当前等待转换事件（claim、release、expire、rate-limit requeue）作为持久标识写入受信上下文；续租不产生该事件。批准、查询、guard、领取和消费共同比较同一标识与当前 queued/有效 claimed 状态，因此同代际回队后旧批准永久失效，历史回放仍可读取但不能产生新效果。原耗尽决定也必须由仍在等待的绑定 Run 支持。
- queued Run 仍由 `claimRunLease` 原子消费批准并清限一次。已有 claimed 的 Run 在接触凭证或 Adapter preflight 前由 Launcher 执行原子复核与消费；`beginRunLaunch` 内再次检查，防止绕过。并发只有一个事务追加 cleared，输家重读当前事实。消费后 Adapter 首次真实限流属于新周期，按当前 `maxAttempts` 重新计次；普通读取、候选评估和历史回放不消费。

R3 保持 Schema v12，无新增迁移；所有状态仍落既有不可变 `run_events`、`execution_commands` 与 `human_decisions`。CLI 自测使用本地 Adapter 替身、隔离 Git/SQLite、受控时钟、延迟外键 COMMIT 失败和独立连接；不等同于架构师独立复验或产品验收。

## R4 第四次独立复验后的返修

第四次独立复验确认两个“等待期间事实变化”的时间线：不相容命令键已占用时，旧实现仍先清限并调用 Adapter 预检，直到最终写许可才报冲突；第一次动作检查没有清限后，等待期间新出现的已批准恢复决定又不会在下一次外部调用前被消费。两者都违反派发幂等和“一次有效批准只开启一个有界周期”。R4 保持既有 Repository、Provider 状态事件与 Launcher 边界，以统一动作前裁决修正：

- `execution_commands` 的命令身份拆成单一计算入口。启动动作在读取旧回执后比较操作、Project、Mission、Actor、键、Run、代际和请求等价性；已存在的不相容回执在清限、凭证和 Adapter 前返回 `IDEMPOTENCY_KEY_CONFLICT`。同请求的 `launch` 仍回放原许可结果，匹配 Run/代际的 `rate-limit-defer` 或 `rate-limit-requeue` 仍回放原限流结果。
- `consumeProviderRateLimitRecoveryForLaunch` 成为共用动作前裁决：先以只读检查验证命令兼容性、当前 lease/代际/期限、取消、Mission/Plan/Task/Profile、并发名额、预算与 Provider 守卫。只有当前确实存在可消费的已批准恢复决定时才进入 `BEGIN IMMEDIATE`，并在同一写锁内重复全部当前事实后追加一次 `cleared`；并发输家重读后不会再次清限。无待消费批准时不产生写事务或提交。
- 手动 Launcher 与 Supervisor 共用该裁决。存在凭证时在 `inspectBinding` 与许可后 `resolve` 前后裁决；无凭证时在 Adapter 预检前裁决。`beginRunLaunch` 继续在同一事务内最终裁决资格并发放一次许可；许可后的工作区与基线检查保留只读复核，`execute` 前同步执行最终动作前裁决。等待期间出现的新批准因此在第一次需要它的新 Provider 动作前消费；已发许可不会为清限再次发许可，无法继续时沿既有回队或 `uncertain` 协议处理。
- 拒绝优先级固定为“命令冲突/当前租约与资格先于 Provider 状态变化，Provider 状态变化先于外部调用”。冲突不改变旧回执、批准、revision、计次、租约、许可或外部调用；清限 COMMIT 失败完整回滚，故障解除后只成功一次；许可后失败只记账，不伪造停止或再次许可。
- R3 要求的回队前 `fresh` 批准与跨项目独立连接启动恢复已纳入仓内长期回归：到期后旧批准立即不再有效，恢复回队不会使其复活；写入端稳定拒绝不存在的等待资格，并另列读模型 `canRequestRecovery` 提示偏差。自主探索还覆盖同一等待中“冲突回执 + 新批准 + 另一连接提交”“许可后凭证解析等待中才出现批准”以及“批准与取消竞争”的组合。

R4 保持 Schema v12，无新增迁移；不接真实 Provider、外部 MCP 或生产自动调度。新增回归使用文件型隔离 SQLite、受管普通目录、本地 Node 子进程、受控时钟和独立连接，仍走真实 Dispatch/Launcher/Provider 状态转换；同时保留 R1～R3 的真实 Worktree/Git 回归。全量回归继续暂停，阶段最终验收仍需架构师在固定版本独立全量通过。

## R5 第五次独立复验后的返修

第五次独立复验确认：等待中的调用会把另一个调用取得的同 Run/同代际许可当成自身启动阶段，且在 Adapter 预检已经发生后才出现的命令键冲突会丢掉真实限流。R5 将“读取历史结果”“取得一次许可”和“补记已发生的 Provider 效果”分开：

- `launch` 的匹配历史回执始终只回放原结果，不再提供继续清限、读取凭证、预检或发许可的资格。所有许可前边界统一要求 Dispatch 仍为 `claimed`；只有本次 `beginRunLaunch` 实际返回 `launchGranted=true` 的调用可以继续许可后路径。手动 Launcher、Supervisor 自动调用和受信仓储直接调用共用该边界。
- 启动命令仍需与调用方键一一对应；不相容回执在产生新效果前返回 `IDEMPOTENCY_KEY_CONFLICT`。已经合法开始的 Adapter 预检返回限流时，结算使用独立于用户命令键的稳定内部身份；原键若已被另一操作占用，原回执保持不变，同一次预检重试或重开仍只落一次 Provider 周期事实。
- 如果预检运行期间另一个调用已经取得该 Run 的唯一许可，补记限流不重写赢家的 Dispatch、Lease、版本或许可。Provider 限制仍进入全局周期事件；赢家在进程启动前再次复核并转 `uncertain`，不得新增进程。同键输家返回赢家的历史回执，异键输家只报告已发生的限流事实，不产生第二个许可。
- 同周期并发、旧周期迟到、有效批准后的恢复和真实 COMMIT 失败继续沿用 R2/R3 的 Provider revision 与人工决定规则。冲突结算不会重复计次、覆盖其他回执、消费新批准或伪造停止；拒绝与回滚保持原有事实。

R5 保持 Schema v12，没有新增迁移、表或公共权限入口。长期回归位于 S46 的 `r5-01`、`r5-01-auto`、`r5-02`、`r5-03`；它们使用隔离 SQLite、受控时钟、本地 Node 和 Adapter 替身。全量继续暂停，阶段最终验收仍需架构师在固定版本独立全量通过。

## R6 第六轮独立复验后的返修

第六次独立复验确认：预检结果仍会因等待停止、超时、租约释放或换代而丢失；同时，冷却前启动的进程只要稍后送来 `onStarted`，就会按通知到达时的最新限制清掉新冷却。两者都把“外部动作实际发生”错误绑定到“回调到达时谁仍持有等待权”。R6 将实际调用证据、历史结算、真实回队、执行准入和成功清限分开：

- 每次真正进入 Adapter 预检前，Launcher 创建一次不可伪造且不授予权限的调用证据。它绑定唯一的本地 UUID、Project/Mission、actor、Run/Attempt/原 generation、用户启动键、Provider、实际开始时间、已观察周期和当时策略。证据只保存在进程内，不落“在途”占位；进程中断后不承诺恢复未返回或只存在于内存的观察结果。
- `deferRateLimitedRun` 只接受由真实 Adapter `RATE_LIMITED` 路径产生的上述证据，并再次核对作用域、Run、actor、代际、用户键、时间、周期与策略。一次实际调用的结算使用由调用 UUID 决定的稳定身份：原用户键空闲时保存带该调用身份的公开回执，已被另一操作占用时保持原回执并转存稳定内部键。同一个实际调用的结果重试只回放，两个实际调用即使共享用户键也各有自己的调用身份，Provider 次数仍按现有周期和活动事件去重。
- 结算事务先只读判断当前 Run 是否仍是同一 actor 持有的有效 `claimed`，且其余当前执行资格仍成立。只有这种领取才允许改为 `queued` 并追加真实等待事件 `run.rate_limited`。租约已过期、已释放、已换代、已发许可、取消、权限变化或预算/名额失效时，只记录 Provider 事实和 `run.provider_rate_limit_observed`；该观察事件不属于等待转换，不改变 Run、租约、版本、其他回执或批准。
- Adapter 预检 Promise 自己接住 `RATE_LIMITED` 并完成一次幂等结算，启动调用只等待其可观察结果。等待先因停止或超时结束不会撤销这条结算路径，也不会继续续租或拖住 `drain()`；正常等待和迟到回调共用同一结算。结算 COMMIT 失败时不报告成功，错误对象携带原观察结果与最多三次的总重试入口；重试不重新读取凭证、调用 Adapter 或生成新许可。已经提交但返回丢失时，再次使用同一调用身份只回放原回执。
- 新耗尽决定只在实际发生回队转换时创建，并绑定这次 `run.rate_limited` 等待事件的 sequence、event id 与类型。仅对账的迟到结果、没有等待转换的耗尽、等待已结束或已被另一转换替换时，不创建或复活原决定。新申请继续绑定申请当时的等待事实；原决定和 fresh 决定在治理入口、批准、查询、guard、领取和消费时读取同一个等待绑定。
- Launcher 在最终 `execute` 边界消费待处理批准后调用执行准入；该准入把本次已落库启动许可与当时观察到的 Provider 状态 revision、状态和 `blockedUntil` 关联在进程内不可伪造证据中。`confirmRunStarted` 只有同时验证当前租约、这一执行准入、对应启动许可、当前冷却 revision 与到期时间后，才把成功执行当作清限依据。较早启动但迟到通知的进程没有新冷却的准入证据，不能清限；冷却到期后新发起的真实执行仍会清限。直接确认若没有执行准入，可以保存启动事实，但不会清 Provider 冷却；重复确认继续回放原启动回执。
- 服务端拒绝 Worker/Adapter 写入 `run.rate_limited` 与 `run.provider_rate_limit_observed`，读取 Provider 限制时也只接受 `source='server'` 的 Provider 状态事件。历史观察事件与服务端真实回队事件可以同时存在，但只有后者参与等待资格。

被拒绝的做法包括：按 `onStarted` 到达时的最新状态清限；为旧进程反填其执行时未观察到的冷却；只放宽旧结算的租约断言；用持久化在途占位永久阻塞同代际重试；在原结算提交失败后重新调用 Adapter 冒充补记；以及让旧耗尽决定只按“当前仍是 claimed/queued”再次匹配，却不核对创建时的等待转换。

R6 保持 Schema v12，没有新增迁移、表或公共权限入口。长期回归位于 S46 的 `r6-01`、`r6-02`、`r6-03`、`r6-auto-retry`，并扩展 `r5-02` 的提交后返回丢失分支；测试沿用隔离 SQLite、受控时钟、本地 Node 和 Adapter 替身。全量继续暂停，阶段最终验收仍需架构师在固定版本独立全量通过。

### R6 复验前自审加固

架构师独立复验前，实施者从实际入口继续构造并发和恢复反例，在 `5d676e5` 补强以下边界：

- Adapter 最终恢复消费、Provider 周期读取、受信时间和调用证据创建进入同一同步入口段，不再隔着 `awaitControlled()` 的微任务；消费后和最终执行准入后再次核对控制截止点以及 `setPhase('executing')` 的成功。`r6-01` 的微任务顺序回归要求先进入 Adapter 再发生另一连接的 clear。
- `admitRunExecution` 在最终执行栅栏发现并发批准时，立即调用既有消费事务并在锁内重读，不再因“消费后才出现的批准”错误转 uncertain。`r6-03` 在最终消费返回后同步耗尽另一个 Run、批准决定并验证只消费一次且无新许可。
- 进程内执行准入证据改为 Dispatch 模块私有 `WeakMap`，仍不可由 Adapter 构造；同一进程的独立 SQLite Repository 可以在当前 lease、permit、generation 和 Provider revision 全部匹配时完成该次确认。提交后的确认重放仍只由 `started` 回执提供。
- Scheduler 的自动启动在仍持有 Launcher 错误时消费 `retrySettlement()` 的剩余有界次数并规范化 `retryAt`；成功前最多总计三次原结算尝试，耗尽后进入 `failedLaunches`/扫描错误。等待已停止的迟到结果由观察 Promise 自行完成有界结算，不拖住已结束的 `drain()`。
- 同一 `retrySettlement()` 首次成功后缓存结果，后续调用只回放 `replayed=true`，不再占用尝试次数。内部结算身份只由受信调用事实和策略组成，不随可变的审计 `failureSummary` 改变；迟到的快照结果携带当前 `runState`，不把已结束 Run 报告为仍 dispatching。
- `providerRateLimitRecoveryRunIsWaiting` 现同时核对当前有效的 Profile 版本、唯一批准 Plan、Task 归属/状态/未解决依赖与工作区绑定；原/ fresh 决定、`createProviderRateLimitRecoveryDecision`、`resolveHumanDecision`、guard、claim/消费和 `listMissionProviderRateLimits.canRequestRecovery` 读取同一资格。Profile 更新的旧决定不能阻塞另一 Project 的合法等待者，列表也不再对过期 `claimed` 给出相反的恢复提示。

这些改动不改变 R6 的业务边界，不新增持久占位。长期回归新增 `r6-auto-retry`，并扩展 `r6-01`、`r6-02`、`r6-03` 与 `r5-02`；它们覆盖自动/手动恢复、detached 迟到结算、跨连接准入与结算、原键占用、最终消费竞争、旧周期回调、Profile 失效和重复句柄，仍不等同架构师独立复验。

## R7 第七轮集中返修

第七轮把前六轮仍在多个入口重复判断的事实重新归位。根因不是缺少单点断言，而是 Dispatch、Launcher 与 Provider 治理分别保存了预算、当前决定、真实调用和等待资格的一部分，导致组合后出现“零额度先占名额”“旧批准从筛选尾部复活”“等待结束就无人记账”“公共幂等键代替真实调用身份”“准备失败靠换代持续重试”。R7 采用以下共同边界：

- **预算在任何新占位前裁决，并在每个实际效果前复核。** Dispatch Repository 的 `checkEligibility`/`assertRunBudgetCurrent` 是硬预算唯一最终判断；预选、手动/自动领取、动作前、最终许可和 Provider 回队共用。Provider-only 回队不降低预算优先级；守卫误拒后的回队在同一写事务核对持有、取消、并发、最新限制和预算，然后重新裁决，不消费仍可能有效的批准。
- **一个 exhausted revision 的唯一当前处置由不可变前驱链表达。** 新决定只以当前链尾为前驱，拒绝、取消、过期或暂时无资格的记录仍保留在链中；读取只认链尾。显式治理 `cancelled` 能关闭当前 pending 且不授予新效果，自动 stale 或 Mission blocked 不是取消，不能清限或伪造人工决定。旧开发数据缺少可信顺序时返回需要审计的冲突，不按列表位置或时间任取赢家。
- **真实观察拥有自己的结算责任。** 公共命令键负责公开回放；进入 Adapter 前生成的进程内身份负责一次真实调用的 Provider 记账。手动首次失败后由调用方持有原观察，自动和延迟路径继续同一观察的剩余次数，总计最多三次；并发句柄合并，成功缓存，持续失败按键与序号保留有界诊断。等待停止、租约或 generation 变化不撤销已经发生的外部效果，也不授予新的回队、许可或调用资格。
- **回放同时保留原请求代际与现场代际。** 原请求只能以发起时的 generation 匹配；旧结果即使晚于换代提交，也只回放旧代请求。新一代同键是冲突，不因数据库“现在已是新一代”而追认旧结果。
- **效果前同步检查，效果后只记账。** 凭证读取、Adapter preflight、最终执行和 `execute` 的真实同步入口复核控制、持有、预算和 Provider；有效批准在第一次需要它的动作前消费一次。动作已进入 Adapter 后返回的限制只按原周期结算，不能重新许可。错误摘要先脱敏、后限长并规范化 Unicode；外部错误不靠文本冒充受信限流，回执不写外部 Error 对象。
- **确定性准备失败关闭当前受管 Attempt。** 生命周期明确托管的 execution Run 在许可前因缺前驱证明、服务/凭证不可用等确定、不可重试原因失败时，原子进入 `failed/closed` 并保存失败事件、策略评估和必要的人工决定。显式 Retry/人工处置才能创建后续 Attempt；旧夹具若没有生命周期绑定则保持原语义。

被拒绝的做法包括：在领取或回队末尾再补查预算；把 Provider 决定只当可过滤集合并在空集时回退；以当前数据库代际解释所有历史回放；把“有人仍持有等待权”当作真实调用记账的前提；在原结算失败后重新调用 Adapter；把自动 stale 等同于用户取消；以及沿用租约换代让确定性准备失败无限尝试。这些做法各自看似局部正确，组合后仍会重复效果、吞掉已发生限制或让失效批准复活。

前驱链复用既有 `human_decisions.context_json`，调用身份与成功/失败诊断仅保存在进程内有界结构；R7 因此继续使用 Schema v12，不新增迁移、表、HTTP 权限面或持久在途占位。缺失可信顺序的旧开发数据选择保守拒绝并提示审计，代价是可能需要人工清理，而不是猜测后放行。生产 Adapter/verifier 仍为空并保持 fail closed。

长期回归位于 S46 的 `r7-01-budget`～`r7-06-cross`，注册表为 42 条；另按新契约调整 S27、S31、原 S46 `r3-02` 和 S40-K02。实施者在固定版本 `dc6aaa7` 上按产品负责人明确追加要求完整执行 `npm.cmd test`，46/46、退出 0、无失败/跳过/未运行/超时；该记录覆盖真实临时 Git/Worktree、SQLite、独立连接和本地 Node，但 Provider/凭证/verifier 远程响应仍为受控替身。它是实施者自测，不代替架构师固定版本独立复验，也不构成阶段最终验收或产品验收。

## R8 第八轮集中返修

第八轮确认 R7 仍把三种不同事实混在一起：确定性准备失败与请求者无权共用错误码；冻结观察对象上的身份只能从私有存储读取，却被当成公开属性；首次结算成功与失败重试成功走不同的对外结果转换。R8 保持既有 Dispatch、Provider 状态与 Launcher 职责，以三条共同边界修正：

- **准备失败按本次调用的受信来源与阶段分类。** Launcher 为每次 `launch` 调用持有独立的分类状态，只在 Launcher 自己判定不可变执行配置与 Adapter 要求不符、Adapter 明确失败等可信边界时写入；不接受调用方附加字段，也不从错误码或消息反推请求者无权。`PERMISSION_DENIED` 只有来自不可变工具范围与受信 Adapter 要求不符时才关闭受管 Attempt；租约持有人不符、服务端授权拒绝、控制撤销、暂时工作区问题、预算不足和许可后失败均不触发该关闭。Dispatch 的 `recordPreflightFailure` 在同一事务重验当前 actor、claimed 阶段、generation、有效租约与未取消事实，再原子写入 `failed/closed`、失败事件、策略评估和必要人工决定；许可、取消或换代先发生时不覆盖新事实。Launcher 使用同一命令键对瞬时写入失败做最多三次恢复，提交成功但回复丢失时只回放原关闭结果；未受管兼容路径与许可后的 `uncertain` 规则不变。
- **真实调用的结算失败按受信 UUID 保存。** Launcher 通过受信读取函数从私有观察存储取得 `invocationId`，不读取冻结外层对象上的属性，也不接受公开请求自报身份。失败集合以该 UUID 为键，原句柄与并发重试复用同一项，其他真实调用各自独立；成功只清除本次 UUID。达到三次上限后仍可从原 Run 的历史视图读到标识、generation、尝试数和终态，当前视图只展示匹配当前 generation 的失败，旧代不能冒充新代；容量仍为 256。
- **首次提交与重试成功共用一个对外结果选择。** Repository 在成功提交后才给出公共命令、内部结算和回放事实；Launcher 的统一结果转换按 Project、Mission、actor、键、Run、原请求 generation 和既有命令语义区分自己的回执、同义赢家与异义占键。同义 `launch` 赢家对外回放其原结果；自己的限流回执返回本次结果；异义占键保留原命令与本次内部结算，后续同键请求继续冲突。首次成功、COMMIT 回滚后重试、提交成功但回复丢失后的重试以及自动扫描都调用同一转换，不再由成功路径与重试路径各自解释 receipt。结算失败记录与公共回执分开，不用吞掉真实限流换取表面一致。
- **旧周期补记只记录历史效果。** 原观察在首次 COMMIT 回滚期间经历停止、换代、异义占键、另一笔合法清限及新周期批准后，重试只按原观察周期和当前 Run 事实对账。它不能释放新代、消费新批准、追加新周期事实或再次调用 Adapter；未换周期的正常观察仍可按当前领取回队。独立连接只回放原内部结算，不把读取或重试解释成新效果。

被拒绝的做法包括：把 `PERMISSION_DENIED` 整体加入关闭列表；把分类写回外部 Error 或信任调用方附带的来源字段；用 Run/generation 代替真实调用身份保存失败；在同一笔调用成功后清空整个失败集合；让重试成功直接返回限流结果而首次成功回放赢家；或在旧观察迟到时按“现在是谁持有”重放一次新的清限/回队。R8 继续使用 Schema v12，不新增迁移、表、HTTP 权限面、持久在途占位或真实 Provider 调用。

长期回归新增 `r8-01-preparation`、`r8-02-isolation`、`r8-03-replay`、`r8-04-cross`，S46 内部实际执行项由 42 增至 46；原 900 秒超时、注册入口和历史用例不变。实施者只运行 S46、S21/S27/S29/S31、K02 与持久化演练，未运行全量；该结果是实施者自测，不代替架构师固定版本独立复验或产品验收。
