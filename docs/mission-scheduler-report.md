# §6.1 顶层调度实施与验证报告

> 状态：§6.1 R1 第一轮返修完成，CLI 最终自测通过，待架构师独立复验；不代表产品验收
> 日期：2026-12-30
> 仓库：`D:\Minimap`
> 起点：`c14c499306faed852fa9fe21efa20f22d9804b76`（`main`，阶段 4 受验版 `2cc6da7`）
> 环境：Windows、Node v24.18.0、npm 11.16.0、SQLite `node:sqlite`、临时真实 Git 仓库
> 架构决定：[ADR-0008](adr/0008-top-level-scheduler-and-run-supervisor.md)

## 1. 范围、边界与装配

本批覆盖清单 §6.1 八项，止于 D01～D05，不恢复 §6.0/T07，不跑性能对照，不进入 §6.2～§6.3，不开放新的 HTTP 控制面，不调用真实 Provider、外部 MCP 或用户项目，不触碰 `frontend/a`。

实现入口：

- 统一资格、名额、互斥与 Provider 限流守卫：[dispatch-repository.js](../server/dispatch-repository.js)
- Scheduler 单次扫描与生命周期接续：[mission-scheduler.js](../server/mission-scheduler.js)
- Run Supervisor 恢复屏障、循环、唤醒、停止与排空：[run-supervisor.js](../server/run-supervisor.js)
- Launcher 预检后复核与零许可回队：[mission-run-launcher.js](../server/mission-run-launcher.js)
- 生产服务装配：[index.js](../server/index.js)
- 统一专项：[mission-scheduler-test.mjs](../tools/mission-scheduler-test.mjs)，注册为 S46（默认串行，900 s）

新专项使用真实临时 Git + 独立 SQLite 文件 + 本地受控 Adapter/verifier 替身；S46 的 Adapter 替身在隔离 Worktree 中执行真实 `git add/commit`。真实本地 Node 子进程与 Windows CLI Job Object 仍由 S30/S31 既有专项覆盖，和替身结果在 §7 分列。

无 Schema 变更，未新增迁移；新持久事实复用不可变 `run_events` 和既有 `human_decisions`。

## 2. D01 现状审计与起点反例

### 2.1 起点代码事实

- `startMissionPlanning`、批准物化和 `ACTIVE_MISSION_STATES` 已保证同一 Project 活动 Mission 互斥，Plan 校验已保证 `max_parallel` 为 1～3 且不超过 Mission 上限，但批准后保持 `not_dispatched`。
- `claimRunLease`、`beginRunLaunch`、显式 Retry 的计数只消费 Mission `concurrency_limit`，没有消费当前批准 Plan 的 `max_parallel` 或双向 `parallelizable=false`。
- `validateRunDispatchEligibility` 当时传 `checkEligibility(run,false)`，启动预检跳过占位判断。
- Run 恢复、Lease generation、不可变回执、独立验证、显式 Retry、Worktree 与前驱集成证明已经存在；缺少自动扫描、Provider 冷却持久事实和本实例租约维护。

### 2.2 修前首败

仓内 S46 先固化架构师给出的 D01-A 四种配置：`max_parallel=2` 正常对照、`max_parallel=1`、仅 A 串行、仅 B 串行（A 先/B 先双向）。

```powershell
npm.cmd test -- --suite=S46
```

- 退出码：`1`
- 实测：正常对照后，`max_parallel=1` 的第二项未拒绝，断言 `Missing expected rejection`
- 原始日志：`C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D01-before-20261230T031228013Z\s46-before.log`
- 结构化结果：`C:\Users\olive\AppData\Local\Temp\minimap-test-runner\run-20261230031229184-33372-38b9fd73\summary.json`

该首败保留。最终版本 S46 复核见 §6。

## 3. D02 统一并发判断

### 3.1 实现

`dispatch-repository.js` 的共同资格判断现在区分：

- 排队：检查当前 Project/Mission/Plan/Task/依赖/Profile/工作区与逻辑 Run 重复，但不占名额。
- 领取/启动预检/发许可/Retry：在 `BEGIN IMMEDIATE` 中重读并检查占位。
- Scheduler 只读预选：`assessRunDispatchEligibility()` 不授予名额；真正领取仍由同一事务重新检查。

最终执行上限取 Mission `concurrency_limit`、批准 Plan `max_parallel` 和 3 的最严值。`claimed`、`starting`、`running`、`waiting_input`（Dispatch `running`）、`uncertain` 与保守无 Dispatch 历史记录占位；`queued` 与确认结束后的 `closed` 不占位。任一候选/活动顶层 execution 的 `parallelizable=false` 均触发双向独占。

拒绝错误码与不变式：

| 错误码 | 触发 | 拒绝后必须不变 |
| --- | --- | --- |
| `MISSION_CONCURRENCY_LIMIT` | Mission 名额满 | 失败 Run 版本/代际/Lease；成功回执/领取事件/许可/进程 |
| `PLAN_CONCURRENCY_LIMIT` | 当前批准 Plan 名额满 | 同上 |
| `WORKSTREAM_SERIAL_CONFLICT` | 候选或活动项不可并行 | 同上 |
| `PROJECT_ACTIVE_MISSION_CONFLICT` | 同 Project 仍有其他活动 Mission | Run/Dispatch/事件/许可 |
| `DISPATCH_CONFLICT` | 同逻辑 Run/同写 Task 已有未结束 Attempt | 不新建 Run/Dispatch/许可 |

`validateRunDispatchEligibility` 已改为占位检查；Launcher preflight 和 `beginRunLaunch` 均消费同一规则。显式 Retry 在事务内创建待定 Attempt 后立即重读并检查名额，失败整体回滚；成功创建 `pending` 本身不占名额，后续准备、入队、领取和启动仍分别检查。

### 3.2 专项与结果

`npm.cmd test -- --suite=S46` 中 D01/D02 输出：

- 正常对照 `max_parallel=2`：两项均 `claimed`，generation 均为 1，回执和领取事件各 2；另一 Project 仍可领取，证明不跨 Project 误占。
- `max_parallel=1`：第二项拒绝 `PLAN_CONCURRENCY_LIMIT`，失败方版本/代际/Lease 不变，回执和事件仍为 1；第一项释放后第二项可领取。
- `max_parallel=3`：三项可领取，回执/事件各 3。
- A 串行、B 串行且 A 先/B 先两个方向均拒绝 `WORKSTREAM_SERIAL_CONFLICT`。
- `waiting_input`（Dispatch `running`）与 `uncertain` 期间第二项均拒绝占位；精确恢复决定并退休后名额释放，第二项只领取一次。
- 独立 SQLite Worker 连接在共享屏障后竞争最后一个 Plan 名额：一胜一负，最终只有 A 加一个胜者 `claimed`，余下一项 `queued`，无许可/执行。
- 显式 Retry 在唯一名额被 B 占用时拒绝 `PLAN_CONCURRENCY_LIMIT`，无 Attempt 2；释放后 Retry 创建 `pending` Attempt 2，但没有 Dispatch，不占名额。

代表性通过日志：

- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D01-finalplus-20261230T033618939Z\d01.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D02-state-20261230T033245456Z\d02-state.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D02-race-20261230T033257845Z\d02-race.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D02-retry-20261230T034338371Z\retry.log`，退出码 0

同一 Project 两个 Mission 的独立连接互斥沿用 S28 的 `race-active-mission`：一胜、一得 `MISSION_ACTIVE_CONFLICT`，仅一个进入 `planning`、仅一条事件、零 Task。最终版本 `11f6551` 的完整回归中 S28 再次通过。

## 4. D03 自动推进与依赖

### 4.1 实现

Scheduler 只扫描受信范围内 `running` Mission 的当前批准 Plan，调用既有生命周期与 Launcher，不直接改 Run/Dispatch/Task：

```text
createExecutionRun → prepareExecutionWorkspace → enqueueExecutionRun
  → claimExecutionRun → Launcher.launch → verifyRun（仅 blocked/exited）
```

受信管理上下文与 Worker 上下文由服务端按 Mission 分别生成，不接受 HTTP 传入 Actor、路径、预算、时钟、generation 或通过标志。调度命令键绑定 Project、Mission、Plan/摘要、Task、Run、Attempt、generation 和操作；启动键不包含续租会改变的 Run `version`，因此在途预检跨续租仍去重。

Supervisor 首次运行强制按 Worktree → Integration → Run 完成恢复，`runOnce({recover:false})` 不能绕过。长 Launcher Promise 不阻塞其他就绪项，同一 Run/generation 只保留一个在途启动。停止会暂停后续调度并为扫描中的已领取项执行安全回队。

### 4.2 正常与反例结果

- A、B 独立且 C 依赖二者，真实隔离 Git/SQLite/Adapter 证明：
  - A、B 实际重叠并各有独立 Worktree；
  - A 已验证、B 尚在验证回调时，C 仍 `waiting`、无 Run、无进程；
  - B 验证通过后 C 才变 `ready`，其 Worktree 基线为同时包含 A、B 的 `dependency_integration`，base commit 等于该集成 binding 当前提交；
  - C 仅领取/启动/验证一次；重复扫描不增 Run、许可或 Adapter 调用。
- 单支失败：A 失败后 Mission 仍 running，B 正常完成；A 的 Task/Attempt 保留，不经 Scheduler 自动创建 Attempt 2；重复扫描无增量许可/调用。
- 取消、权限撤销、Mission 暂停均停止新派发；已完成的独立分支保持合法效果。
- 在工作区准备等待中停止：已准备 Run 保持 `pending`，不继续入队/领取/启动；恢复调度后才继续。
- 在 Adapter preflight 等待中撤销 Profile 权限：在发许可前被 `RUN_PROFILE_CHANGED` 拒绝，无许可、无执行。
- 在 Adapter preflight 等待中取消：Run/Dispatch 关闭，preflight 返回后无许可、无执行。
- 后继 C preflight 等待中使前驱 A 工作区变脏：post-preflight 前驱基线复核拒绝 `WORKTREE_NOT_CLEAN`，C 无许可/执行。
- 启动恢复严格顺序为 Worktree → Integration → Run → Lease 维护 → Scan，第二次扫描不重复恢复。
- 启动/恢复期间多次 `wake()` 收敛为一个后续扫描；停止清除扫描和心跳定时器且不声明进程已停止。
- 当前生产 Adapter 为空且 verifier 为 `null`，激活评估返回 `reviewed_adapter_unavailable`、`independent_verifier_unavailable`；默认装配不启动循环、不建 Run/Worktree/Dispatch。

代表性日志：

- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D03-fix1-20261230T032256834Z\d03.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D03-controls-retry2-20261230T032831634Z\controls.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D03-async-20261230T033313946Z\d03-async.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D03-pred-preflight-20261230T035551025Z\pred-preflight.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D03-wake-retry-20261230T033436109Z\d03-wake.log`，退出码 0

前驱证据变更与 Worktree/Integration 边界另有 S36 J02、S37 R4-H04、S38 K03 覆盖；真实 Git/集成关联组通过记录见 §6。

## 5. D04 限流、失败隔离与中断恢复

### 5.1 Provider 限流与人工处置

`RATE_LIMITED` 发生在 claim 后、许可前时，不发许可、不改 `starting`；事务内原子完成“校验 holder/generation/Lease → 回队 → 清 Lease → 追加 Provider 状态 → 必要时创建人工决定”。事件类型为 `scheduler.provider_rate_limit`，已有 Worker 事件白名单禁止伪造。

状态按受信且不可变的 Run `provider` 归属，跨 Mission 生效、不同 Provider 互不阻塞。当前实现参数：

- `baseDelaySeconds=30`、`maxDelaySeconds=300`、`maxAttempts=3`；测试使用受控 10 s/15 s/3 次。
- 次数逐次加一，间隔 `min(maxDelay, baseDelay × 2^(n-1))`。
- `now < blockedUntil` 阻止，恰好到期允许；耗尽后 `blockedUntil=null` 且始终阻止自动尝试。
- 人工入口复用 Mission `resolve-decision`：匹配绑定 Decision 的 manager/owner 处理 `outcome=approved` 与 `resolution.action="retry"` 后，下一领取事务清限一次并开始新周期。

拒绝与不变式：冷却/耗尽时手动领取、自动领取、预检和发许可均不得绕过；拒绝不增加许可/执行、不改版本/占位；同一启动键的限流回队回执只回放；旧限流回执不授权新启动。

### 5.2 测试结果

- 可控时钟从 T+0 连续限流三次：
  - T+10 s−1 ms 仍拒绝，无新 claim/preflight；
  - 恰好 T+10 s 再次领取，失败数 2，15 s 时间上限把下次时间封顶到 T+25 s；
  - 重启出的新 Scheduler 在 T+25 s−1 ms 仍拒绝，恰好到期再次领取，失败数 3 后耗尽；
  - 耗尽后推进 60 s、直接领取仍 `RATE_LIMIT_EXHAUSTED`；无预检/执行增量。
- 同一 Provider 的另一 Mission 在耗尽时同样受阻；不同 Provider 仍可领取。有效批准后，同一 Provider 的另一 Mission 可领取且只追加一次 `cleared`，随后原 Mission 可继续。
- 耗尽决定：member 无权解决；无关批准、无关过期决定均不能解限；正确 bound Decision 仅产生一次 clear；同限流启动键回放不重复预检。
- 并发 preflight：A 先持久化 Provider 冷却，B 的 preflight 随后返回；B 在 `beginRunLaunch` 发许可前重查并原子回队，两项均无许可/执行。
- 注入 `scheduler.provider_rate_limit` 事件插入失败：整个回队回滚，Run 保持 claimed、无冷却状态；Lease 恰好到期后恢复回队，保持 Attempt 1、领取 generation 2；旧 claim 键回放只返回 generation 1 旧回执，当前 generation 仍为 2。
- 长任务首次 Lease TTL 为 10 s：T+6 s 续租成功，跨过原到期时间仍保持占位；所有权被替换后续租失败并停止，T+22 s 过期后只产生一次 uncertain 与恢复决定，无新 claim/许可/进程。
- 已领取 preflight 期间续租导致 Run `version` 增加，重复扫描仍只有一个在途 preflight、一次 claim、一次许可和一次执行。
- 停止循环后定时器清零，`drain()` 返回在途结果；停止本身不伪报进程停止。

代表性日志：

- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D04-crossmission-retry2-20261230T033744834Z\d04.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D04-lease-retry2-20261230T032719448Z\d04-lease.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D04-race-20261230T033352347Z\d04-race.log`，退出码 0
- `C:\Users\olive\AppData\Local\Temp\Minimap-6.1-D04-preflight-dedupe-20261230T033526414Z\preflight-dedupe.log`，退出码 0

### 5.3 真实进程与替身分列

- 替身：S46 使用本地受控 Adapter/verifier 替身在真实 Git/SQLite 上验证调度、并发、限流、回滚、续租和停止边界；它不代表真实 Provider 行为。
- 真实本地进程/Win32 Job：
  - S30 H07 用真实 Node 父子孙进程验证取消/超时、Job Object 完整边界与失去句柄反证；
  - S31 J01 用真实本地 Node 子进程验证退出待验证、数据库重开、恢复后只验证一次、不重复启动；
  - S31 J09 验证状态/事件/Artifact/Decision/回执/COMMIT 故障回滚与同键重试。
  这些组在最终版本的分组结果见 §6。

## 6. D02～D04 跨入口自审

| 共同规则及入口 | 调用方、最终检查位置 | 拒绝后保持不变的事实 | 正常/反例证据与结果 |
| --- | --- | --- | --- |
| D02 名额与独占 | Scheduler `assess` → `claimExecutionRun`；手动领取；`validateRunDispatchEligibility`；`beginRunLaunch` 锁内；Retry 锁内；恢复后重新领取 | 失败方 Run 版本/代际/Lease、Dispatch、成功回执、事件、后继解锁、进程 | S46 D01-A（1/2/3、串行双向）、D02 状态占位/退休、独立连接手动-自动竞争、Retry 限制均通过；S31 J03 独立连接 launch/retry 一次通过 |
| D02/D03 指令回放 | create/prepare/enqueue/claim/launch/verify 稳定键；Launcher prior receipt；恢复扫描；显式 Retry | 旧键不能重领旧 generation；同键异义冲突；旧回执不发许可 | D03 多轮扫描零增量；D04 限流同键回放；COMMIT 失败后旧 claim 键回放不改变 gen 2；S31 J01/J06/J09 回滚、重开和重放通过 |
| D03 依赖与权限 | Scheduler 只处理 ready/当前 Plan；Lifecycle 准备/入队/领取；Launcher pre-adapter 与 pre-permit 授权/基线；Worktree/Integration 证明 | 无新 Run/许可/进程；失败 Attempt 保留；后继保持 waiting/ready 而不解锁 | S46 A/B/C 正常与缺 B 验证；单支失败；preflight 中撤权、取消、前驱变脏；S36 J02、S37 R4-H04、S38 K03 的前驱/集成证明拒绝路径；S31 J02 伪造权限/空注册表通过 |
| D03/D04 启停与租约 | Supervisor 恢复屏障、循环、wake/stop/status/drain；Scheduler 仅维护自己 map 内 Lease；`renewRunLease` holder/gen/expiry | stop 不发新效果；非本实例不续租；过期不复活；不把 stop 写成停止证明 | S46 恢复顺序、wake 去重、扫描中 stop、续租/所有权丢失/排空；S44 T−1/T/T+1；S30 H07 真实进程；S31 J04/J08 丢失会话、精确过期、迟到回调用例通过 |
| D04 限流与人工处置 | Provider guard 在 assess/claim/preflight/begin permit 重查；`deferRateLimitedRun`、`requeueProviderBlockedClaim`、`confirmRunStarted` 原子写；bound Human Decision | 冷却/耗尽无许可/执行；失败方占位与回执不变；非绑定/无权/过期决定不解限；有效决定只清一次 | S46 D04 主路径（时间上限、重启、耗尽、无关/过期决定、跨 Mission/Provider）、并发 preflight、COMMIT 回滚、续租版本不变重复预检均通过；S29/S30/S31 既有失败/取消/超时/重放回归通过 |

实际入口检查摘要：

- 名额最终裁决：`dispatch-repository.js` 的 `checkEligibility`，领取/发许可/Retry 都在现有事务内。
- 依赖与工作区最终裁决：Lifecycle 在准备/入队/领取调用 Worktree/Integration；Launcher 在 Adapter preflight 前后与 pre-permit 复核；`beginRunLaunch` 再检查当前 Mission/Plan/Task/Profile/名额。
- 租约最终裁决：数据库条件更新核对 holder/generation/`now < expiresAt`；Supervisor 不扫描代续。
- Provider 最终裁决：事件最大 revision + 绑定决定；claim/preflight/permit 共用 `providerRateLimitGuard`。
- 队列只是候选；Scheduler 的评估结果不授予名额。

## 7. 失败记录与返修

关键首次失败均保留，未用最终通过结果覆盖：

| 步骤 | 失败与定位 | 日志/退出码 | 处理与复核 |
| --- | --- | --- | --- |
| D01 | `max_parallel=1` 第二项仍领取 | `...\Minimap-6.1-D01-before-20261230T031228013Z\s46-before.log`，1 | 统一资格判断；D02 专项通过 |
| D02 | 资格错误细节未穿过 Executor Repo | `...\Minimap-6.1-D02-after-20261230T031316019Z\s46-d02.log`，1 | `fail()` 保留 `details`；复跑通过 |
| D03 | Scheduler 未等待异步 claim，扫描仍见 `queued` | `...\Minimap-6.1-D03-20261230T031942229Z\s46-d03.log`，13；`...\Minimap-6.1-D03-debug-20261230T032043757Z\s46-d03.log`，1 | `await claimExecutionRun`；`D03-fix1` 通过 |
| D03 控制边界 | Task 失败态预期误写成任务态/排序列名 | `...\D03-controls-20261230T032753874Z`、`...-retry-...032813735Z`，均 1 | 断言改为“Run failed、Task 保持 ready”；`controls-retry2` 通过 |
| D04 Lease | 续租边界期望值与第二次维护续租混淆 | `...\D04-lease-20261230T032654210Z`、`...-retry-...032707017Z`，均 1 | 修正受控时间与期望；`lease-retry2` 通过 |
| D03/D04 | 跨入口自审发现续租改 version 会使 launch 键漂移 | 缺陷由静态审查与新增专项复现 | launch 键改稳定绑定 Run/Attempt/generation；`preflight-dedupe` 通过 |
| D04 跨 Mission | 测试读取原 Mission 局部事件/同步 claim 断言方式错误 | `...\D04-crossmission-20261230T033714334Z`、`...-retry-...033729609Z`，均 1 | Provider 状态读取改为全局最大 revision；测试异步包装；`retry2` 通过 |
| D05 关联 | Retry 新 Attempt 返回驼峰对象误入数据库行资格检查 | `...\Minimap-6.1-D05-core-20261230T034246480Z\S28-S31.log`，1 | 同事务重读数据库行；随后因 pending 尚未绑工作区失败 |
| D05 关联 | Retry 创建 pending 时尚无工作区 | `...\Minimap-6.1-S29-retryfix-20261230T034318133Z\S29.log`，1 | Retry 创建阶段允许未绑工作区但严格检查名额；`S29-retryfix2` 退出码 0，S29/S30/S31 组通过 |
| D05 最终全量首跑 | Schema v1 历史夹具缺 v2 Plan 并发字段，被误判为损坏批准 Plan | `...\Minimap-6.1-D05-full-20261230T040216481Z\npm-test-full.log`，1 | 仅 v1 遗留 Plan 用保守单并发/不可并行默认，v2 仍严格要求；S21 专项与最终 46 套全量通过 |

## 8. 关联回归与最终交付

已完成的分组验证：

| 命令 | 结果 | 耗时 | 日志 |
| --- | --- | --- | --- |
| `npm.cmd test -- --suite=S46`（阶段版本） | PASS，1/1 | 226,952 ms | `...\Minimap-6.1-S46-full-20261230T033759056Z\s46-full.log`，退出码 0 |
| `npm.cmd test -- --suite=S29,S30,S31`（修复后） | PASS，3/3 | 55,225 ms | `...\Minimap-6.1-D05-core2-20261230T034350221Z\S29-S31.log`，退出码 0 |
| `npm.cmd test -- --suite=S35,S36,S44` | PASS，3/3 | 637,939 ms | `...\Minimap-6.1-D05-worktree-20261230T034448776Z\S35-S36-S44.log`，退出码 0 |
| `npm.cmd test -- --suite=S21`（历史兼容修复后） | PASS，1/1 | 3,977 ms | `...\Minimap-6.1-S21-v1compat-20261230T040327694Z\S21.log`，退出码 0 |
| `npm.cmd test`（最终固定版本） | PASS，46/46；跳过 0、漏跑 0、超时 0 | 4,350,182 ms | `...\Minimap-6.1-D05-full2-20261230T040340265Z\npm-test-full.log`，退出码 0 |
| `npm.cmd run verify:persistence` | PASS，v11 恢复与 v11→v12 持久化演练 | 2,230 ms | `...\Minimap-6.1-D05-persistence-20261230T053019414Z\verify-persistence.log`，退出码 0 |

阶段 S46 全通过后新增的 Retry 限制、前驱 preflight 失效、跨 Mission 限流等用例已纳入最终固定版本。最终全量逐项统计：

- 注册/选择/完成/通过：`46/46/46/46`
- 失败/跳过/漏跑/超时：`0/0/0/0`
- 串行模式，并发峰值 1；各套耗时之和 4,346,947 ms，运行器额外开销 3,235 ms
- 最慢套件：S39，1,114,389 ms
- 最终 S46：退出码 0，303,406 ms，14 个输出节点全部通过
- 结构化结果：`C:\Users\olive\AppData\Local\Temp\minimap-test-runner\run-20261230040341072-56436-a3b26b6a\summary.json`
- 受测代码固定提交：`11f6551`（实现 `5f1aa8a`、测试 `213738c`、历史兼容修复 `11f6551`）

最终全量与持久化演练期间，工作区中的本批代码、测试和注册均与 `11f6551` 一致；未提交内容仅为本报告、ADR-0008 及入口中已有的用户/架构文件，不影响运行或测试。实施与测试已分别提交，文档单独提交，不包含工作区中其他既有修改或未跟踪文件。

## 9. 未验证与明确排除

- 真实 Provider、外部 MCP、原生 Subagent、真实远端会话重新附着与 Windows 之外平台未验证；本批仅本地受控进程/替身。
- 生产 Adapter 仍为空、生产 verifier 仍为 `null`，自动调度保持关闭。
- §6.2 分层预算、§6.3 Subagent 治理、阶段 6 新 API、阶段 7～8 接线、UI 均未实施。
- 多服务端实例共享同一 SQLite 不在支持范围内。
- 限流耗尽后被人工拒绝或随 Mission 取消的 Provider 状态保守保留，不自动恢复；有权管理者须从当前仍有同 Provider 排队 Run 的 Mission，通过既有治理入口重新申请并批准当前 revision。本条原“无恢复入口”的限制已由 R1-03 修正。

## 10. 首次独立复验后的 R1 第一轮返修

### 10.1 起点、提交与交付边界

- 返修起点及架构师受验 HEAD：`aeed219772238094e36db3b3c2d08dbd6e1206dd`。
- 返修代码提交：`1413199500f2c21e825be35a2e011f265fb24ed5`；最终回归前补齐 T−1/T/T+1、超时重启与手动 Launcher 证据的测试提交：`cc8165e76136f99cfaf967ff7cd4c96f83b6eb80`、`c7074b8a681c5bbbf029a48d10e9f1dd1622e5bb`。
- 最终受测 HEAD：`c7074b8a681c5bbbf029a48d10e9f1dd1622e5bb`；相对 `1413199` 只有 `tools/mission-scheduler-test.mjs` 的测试补强，运行时代码未变化。
- 范围只含 R1-01～R1-04；不恢复 §6.0/T07，不做性能对照，不进入 §6.2～§6.3，不接真实 Provider、外部 MCP、生产 Adapter 或用户项目。
- Schema 仍为 v12，无新增迁移；新增 `server/dispatch-control.js` 与 `server/provider-rate-limit-state.js`，均复用既有 Run、Dispatch、Lease、不可变事件与 Human Decision。
- 最终全量时，受测代码和测试与 `c7074b8` 一致，`untracked_code_file_count=0`；工作区中的清单修改、`AGENTS.md`、开发指令、既有讨论材料和当时未提交的报告/ADR 均为非运行/测试文件，未暂存或改写。

### 10.2 修前复现

在仓外新目录 `%TEMP%\minimap-r1-repro-20261230-140958` 导出 `aeed219` 为 `src`，复制架构师只读探针后重放。首次误用不含 `src` 的留存脚本目录只得到 `ERR_MODULE_NOT_FOUND`，退出码不能作为产品证据，未计入下表；补齐同一提交后得到以下真实复现：

| 编号 | 探针与证据 | 修前结果 |
| --- | --- | --- |
| R1-01 | `valid-guard.log`、`valid-child.log` | `guard`、`child` 探针完成但复现停止后许可、预检前取消/到期、许可后取消/到期/撤权仍调用 Adapter 或启动子进程 |
| R1-02 | `valid-retry.log`、`valid-slot.log`、`valid-stop.log` | `AUTH_FAILED` 6 次换代际领取仍未关闭；A 持续失败饿住 B；挂起预检模拟 1 小时仍持续续租；准备中 `drain()` 提前返回 |
| R1-03 | `valid-exhaust.log`、`valid-dual.log` | 首次决定拒绝/取消后仍无恢复入口；双并发路径产生 2 条状态/2 个决定或继续调用第二个预检 |
| R1-04 | `valid-select-d03-startup.log`、`valid-select-arch-unknown.log` | 遗留环境变量使正式 `npm.cmd test -- --suite=S46` 仅执行 1 或 0 个节点却退出 0 并报 PASS |

### 10.3 逐项返修与证据

| 任务 | 状态 | 实现位置 | 主要修复与拒绝后不变式 | 回归与实测 |
| --- | --- | --- | --- | --- |
| R1-01 | 完成 | `dispatch-control.js`、`mission-scheduler.js`、`mission-run-launcher.js`、`dispatch-repository.js` 的 `validateRunLaunchCurrent` | Scheduler 按扫描代际发放可撤销控制身份，`stop()` 后旧回调即使遇到 resume 也保持失效。Launcher 区分 pre-permit/post-permit/executing，在每个外部等待后、凭证/预检/许可/执行前重读当前 lease、generation、期限、取消、Mission/Plan/Task/Profile、限流和工作区/前驱证明。未许可只回队或保留 lease；已许可但未执行进入 uncertain，不新起进程，不伪造停止。 | S46 `R1-01` 覆盖 stop 后代际、pre-adapter cancel/expire/profile、post-permit cancel/expire/profile/stop，以及不经过 Scheduler 的手动 Launcher post-permit 撤权；仓外 `final-guard/child.log` 索引 7 项全 PASS，post-permit 三例与 stop 的实际子进程均 0，正常对照为 1。 |
| R1-02 | 完成 | `dispatch-control.js`、`mission-run-launcher.js`、`mission-scheduler.js`、`run-supervisor.js`、`dispatch-repository.js` 的 `recordPreflightFailure` | 受信时钟默认 60 秒启动前上限；超限撤销本次身份、停止续租并关闭未许可 Attempt。Adapter preflight 确定失败记录 `run.preflight_failed` 与失败策略；非可重试或耗尽决定可经既有 `resolve-decision` 显式 `retry` 授权一个可追溯新 Attempt。`Supervisor.drain()` 等待或报告恢复、扫描、心跳与启动在途项。 | S46 `R1-02`：30 秒上限时 T−1 仍续租且保持在途，T 恰好在到期不放行、关闭并写失败，T+1 独立夹具同样不续租/不放行；迟到返回无许可/进程，停止旧实例并以新 Supervisor 重开后不重领；A 的 AUTH 失败后 B 完成且 A 不换代际；准备中 `drain()` 在放行前保持未完成。仓外 `final-retry/slot/stop.log`：AUTH 仅 1 次领取后 failed/closed，B 仅执行一次；1 小时模拟中续租 3 次而非 240，执行 0。 |
| R1-03 | 完成 | `provider-rate-limit-state.js`、`dispatch-repository.js`、`repository.js`、`mission-governance-service.js` | Provider 状态按不可变事件最高 revision 读取；同一 revision 只允许一个 pending 或未消费的批准。reject/cancel/expire/重启/普通批准不自动清限；管理者可从仍有同 Provider queued/claimed Run 的 Mission，通过 `create-decision` 的 `provider_rate_limit_reauthorization` context 申请当前 revision，再经 `resolve-decision` 以 `retry` 批准。并发迟到返回复用现有状态，不重复扣次或建决定。 | S46 `R1-03` 跨 Project 验证 reject→新申请→无权/错作用域→过期→审批→COMMIT 失败回滚→重开连接→领取清限→再次耗尽→再次恢复；双并发两路径均为 1 条状态、1 个 pending。仓外 `final-dual.log` 两项均 `pending=1`、`limits.length=1`，批准后另一 Mission 领取 generation 2。 |
| R1-04 | 完成 | `tools/mission-scheduler-test.mjs` | 正式注册入口无参数时固定执行全部 S46；遗留 `MINIMAP_SCHEDULER_TEST_CASE` 直接失败。保留独立开发单例 `--case=<name>`，未知/空值或额外参数显式失败。 | `%TEMP%\minimap-r1-final-r1-04`：遗留环境经 `npm.cmd test -- --suite=S46` 退出 1；未知 `--case=arch-unknown` 退出 1；合法 `--case=d03-startup` 退出 0 且仅 1 条输出。最终全量 S46 完整输出 18 条。 |

补充兼容调整：`tools/runtime-joint-acceptance-test.mjs` 原将 Adapter preflight `AUTH_FAILED` 后的状态固定为 `claimed`；R1-02 要求确定失败持久关闭，因此改为断言 `failed/closed`、无 lease、无许可，并保留 `run.preflight_failed` 唯一事件。其他 pre-grant 装配/资格拒绝仍保留原 lease，不扩为无限换代际失败。

### 10.4 R1 跨入口自审

| 共同规则 | 入口与最终检查位置 | 正常与拒绝证据；拒绝后保持 |
| --- | --- | --- |
| 异步后不得复用旧调用身份 | Scheduler `scanOnce/processTask/startLaunch/pauseDispatch/resumeDispatch`；Launcher 每个 `awaitControlled`；`stop()` 撤销控制对象 | `R1-01` stop→release→resume 不恢复旧扫描；pre/post 取消、到期、撤权与 stop、手动 Launcher 均无额外许可/子进程。已由旧扫描完成的合法外部效果不回滚。 |
| 许可前与执行前最终资格 | Dispatch `validateRunLaunchCurrent` 复用 `assertLease/checkEligibility/cancellationRequested`；Launcher preflight、pre-permit、post-permit、pre-execute；`beginRunLaunch` 事务仍为许可裁决 | `R1-01` 4 个 post-permit 反例均保持已验证 permit 1、执行 0，转为 uncertain；正常对照 permit 1、执行 1；旧回调无新效果。 |
| 启动前等待有界且确定失败不换代际重放 | Scheduler `maintainLeases`；Launcher 控制 deadline；Dispatch `recordPreflightFailure`；失败策略与 `retryFailedRun` | `R1-02` 直接覆盖 T−1/T/T+1、停止后迟到、重开和正常对照；30 秒超限、Adapter AUTH、COMMIT 回滚与人工 retry 均验证。拒绝/失败不增许可或进程；失败保持 `failed/closed`，新 Attempt 仅由显式授权创建。 |
| Provider 处置事实唯一且可恢复 | `provider-rate-limit-state.js` 的统一 revision/决定匹配；`providerRateLimitGuard`、claim、preflight、begin permit、`deferRateLimitedRun`、`requeueProviderBlockedClaim`；Governance 申请/批准 | `R1-03`、`D04`、`final-dual.log` 覆盖两条并发路径、拒绝/过期/取消/错项目、普通决定、重开、两轮耗尽和 COMMIT 失败。过期/迟到/已消费决定不覆盖当前事实；无重复扣次/决定；无关决定不放行。 |
| 排空与注册可信度 | Supervisor `drain/status` 等待或报告 cycle/recovery/scan/heartbeat/launch；S46 正式入口不继承筛选 | `R1-02` 准备中 drain；`R1-04` 遗留环境失败、未知失败、合法单例成功；最终全量 46 套逐项对账。 |

### 10.5 最终验证与首次失败保留

1. **首次全量失败保留。** 候选代码提交 `1413199` 的首跑 `npm.cmd test` 在 S05 异常退出 1：`ENOTEMPTY` 删除临时目录 `minimap-migration6-4bqbUC`，S01～S04 通过、S06～S46 未运行。仓外原始日志位于 `%TEMP%\minimap-61-r1-full-20261230-144341\npm-test-full.log`，结构化记录为 `...\minimap-test-runner\run-20261230064342213-71368-a962354b\summary.json`。失败后目录已存在且为空；改在隔离进程中重复运行 S05 **4 次全部通过**，确认是 Windows `rm(recursive)` 清理竞态而非业务断言或本批代码失败。未为此扩大范围修改 S05 清理实现。
2. **最终完整回归。** 在最终 HEAD `c7074b8` 上执行 `npm.cmd test`，退出码 0。日志 `%TEMP%\minimap-61-r1-full-20261230-160953\npm-test-full.log`；结构化结果 `...\minimap-test-runner\run-20261230080954425-55920-087c984f\summary.json`。环境为 Windows 10.0.26300、PowerShell 7.7、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。
3. **最终计数。** 注册/选择/完成/通过 `46/46/46/46`；失败/跳过/漏跑/超时 `0/0/0/0`；串行并发峰值 1；总墙钟 `4,685,396 ms`（约 78 分 05 秒），各套耗时和 `4,681,800 ms`，运行器额外开销 `3,596 ms`；最慢 S39 `1,054,960 ms`。受测代码/测试无未提交差异，`untracked_code_file_count=0`。
4. **S46。** 18 条输出全部通过，退出码 0，`422,117 ms`；包含原 14 条与新增 R1-01～R1-04 固化，以及随后补交的 T−1/T/T+1、超时重启和手动 Launcher 反例。
5. **持久化。** 在最终 HEAD 执行 `npm.cmd run verify:persistence`，退出码 0，耗时约 1.8 秒；日志 `%TEMP%\minimap-r1-verify-persistence-final.log`，v11 恢复、重复迁移、v11→v12 升级与摘要一致均通过。
6. **仓外定向证据。** `%TEMP%\minimap-r1-working-20261230-141948` 的 `final-*.log` 在代码提交 `1413199` 上重跑；最终 HEAD 相对该提交仅追加测试，运行时源码相同：`guard/child/retry/slot/stop/dual/exhaust` 全部完成（退出码 0）；行为索引 12/12 通过，实际覆盖 stop 前许可、pre/post 失效、排空、有界预检、独立分支和双并发放置唯一。最终 HEAD 的完整 S46 另由上述 46/46 记录覆盖。

### 10.6 剩余限制与交接

- 本节只记录 CLI 实施者自测，不改变首次独立复验“有阻断缺陷，退回 R1”的历史，不代替架构师独立复验或产品验收。
- 正常真实执行仍要求 Adapter 与独立 verifier；生产装配仍为空并 fail closed。真实远程 Provider、外部 MCP、原生 Subagent、Windows 之外平台和跨主机恢复未验证。
- S05 的 Windows 临时目录清理竞态保留为环境首败；本批未扩大范围修订该既有套件。后续若再次出现，应作为测试基础设施改进单独评估，不影响本轮以完整 46/46 成功记录和 4 次 S05 重复结果为交付证据。
- 交付状态：**R1 第一轮返修已完成并集中交付，等待架构师在固定新提交独立复验。**
