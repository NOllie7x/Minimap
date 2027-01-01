# §6.1 顶层调度实施与验证报告

> 状态：§6.1 R8-00～04 第八轮集中返修完成；实施者受影响专项与持久化演练通过，未跑全量，待架构师独立复验，不代表产品验收
> 日期：2027-01-01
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

## 11. 第二次独立复验后的 R2 第二轮返修

### 11.1 起点、范围与提交

- 返修起点及架构师受验 HEAD：`a9e01eef5a8aa07db18bc802f2e96d2092f73736`。本批只处理 R2-01、R2-02、R2-03，止于 §6.1；未恢复 §6.0/T07，未进入 §6.2/§6.3，未触碰 `frontend/a`。
- 运行代码、测试与测试夹具提交：`8dec179ef3a39a4578b893c5fd37b1b87033a95c`（本地提交时间 18:01:26）。两次最终专项分别于本地 17:51:19 和 18:00:01 开始，早于该提交；因此只能确认受测内容与提交一致，不能表述为提交后在干净版本实跑。专项结束后仅更新本报告和 ADR-0008，没有改动运行或测试代码。
- 两次 summary 均以 `a9e01ee` 加未提交差异记录，`dirty_file_count=54`、`untracked_code_file_count=0`，`tracked_diff_sha256=a44ce219a4006aab4d181fcfe5946b35c46fb8850d8c86cdeca6513777835f4b`；该摘要包含既有清单编辑，但受测运行/测试内容与提交 `8dec179` 一致。既有开发清单及未跟踪文档未被暂存、改写或提交。
- 环境为 Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。

### 11.2 修前复现与修后探针

在 `%TEMP%\minimap-r2-repro-20261230-cli` 的 `a9e01ee` 干净副本重放架构师三份探针。原始日志、首败 `.status` 和修后 `postfix-*` 日志均保留；修前均退出 1：

| 任务 | 修前证据 | 修前实测 | 修后证据与实测 |
| --- | --- | --- | --- |
| R2-01 | `budget.log`、`budget.status`，34,025.60 ms | 999 tokens 时正常创建 Attempt 2；1,000 tokens 时策略为 `BUDGET_EXHAUSTED`，人工仅批准 retry 后仍创建 Attempt 2 并执行 1 次 | `postfix-budget.log/.status`，26,397.27 ms，退出 0；999 tokens 仍执行 1 次；1,000 tokens 的批准后重试返回 `RUN_RETRY_NOT_ALLOWED`，Attempt 2、许可和执行均为 0 |
| R2-02 | `late.log`、`late.status`，30,444.33 ms | `before-clear` 正常；`after-clear` 中旧 B 将 cleared revision 2 推进到 exhausted revision 3，新增 1 个 pending 决定，A 的 generation 2 资格变为 `RATE_LIMIT_EXHAUSTED` | `postfix-late.log/.status`，29,776.58 ms，退出 0；两个顺序均保持 revision 2 cleared、pending 0，A 检查为 `allowed`，真实许可与执行均 0 |
| R2-03 | `reauth.log`、`reauth.status`，28,190.65 ms | `cancel-before-approval` 仍批准并清限；`cancel-after-approval` 也在取消后由 A 领取并清限 | `postfix-reauth.log/.status`，28,089.59 ms，退出 0；正常批准清限；批准前取消返回 `RATE_LIMIT_DECISION_STALE`，批准后取消仍保留历史批准记录但 A 领取返回 `RATE_LIMIT_EXHAUSTED`，Provider 维持 exhausted |

### 11.3 逐项修复与不变式

| 任务 | 状态 | 实现位置 | 修复与拒绝后保持不变的事实 |
| --- | --- | --- | --- |
| R2-01 | 完成 | `server/run-lifecycle-policy.js`、`server/dispatch-repository.js` | `assessFailurePolicy` 始终独立计算逻辑/Mission 剩余预算和副作用是否被证明为 `deny`；`retryFailedRun` 在写事务内复核最新累计用量、当前批准 Plan/策略、精确人工决定、并发和有效执行策略。人工 `retry` 仍可解除有额度时的 `AUTH_FAILED` 等人工原因，但不能覆盖预算耗尽或未知外部副作用。普通重试决定不增加预算；拒绝不新增 Attempt、策略绑定、重试事件、成功回执、许可或执行，原失败事实不变。 |
| R2-02 | 完成 | `server/provider-rate-limit-state.js`、`server/dispatch-repository.js`、`server/mission-run-launcher.js` | Launcher 在 Adapter 预检发起前取得受信 `rateLimitCycleRevision`；活跃事件固化所属周期。`deferRateLimitedRun` 在 `BEGIN IMMEDIATE` 中比较调用周期与当前周期，跨周期迟到结果只在当前租约匹配时回队并记录对账事件，不扣次、不建决定、不改写新周期。同周期并发返回仍去重；cleared 后新发起且真实限流的请求会建立下一周期，重开、同键历史回放和异代际新键均保守处理。 |
| R2-03 | 完成 | `server/provider-rate-limit-state.js`、`server/dispatch-repository.js`、`server/repository.js` | 申请、批准和消费共用 `providerRateLimitRecoveryRunIsWaiting`，同时核对 Project、Mission、Plan、Task、Run、Provider、attempt/generation、限流 revision，以及 Mission/Project 可运行状态和 queued/有效 claimed 等待状态。失效 pending/approved 不再阻塞新申请；过期的未消费批准不授权。历史同键回放仍返回原批准，但取消绑定 Run 后不会把尚未消费的授权转给其他 Run 或项目；仍符合条件时可由新的明确申请获得新周期。拒绝后 Provider 限制不变，其他 Run 的代际、领取、许可、启动与执行无增量。 |

### 11.4 R2 跨入口自审

| 共同规则 | 入口与最终检查位置 | 正常与拒绝证据 |
| --- | --- | --- |
| Retry 的硬边界不能被普通人工决定扩张 | `assessFailurePolicy` 独立计算；`dispatch-repository.retryFailedRun` 与 Launcher/`checkEligibility` 共用当前预算、并发、限权和策略事实 | S46 `R2-01`：999 正常 Retry、同键回放、新键竞争与自动执行；1,000/1,001 在决定批准前后均拒绝；Mission 预算在批准后被其他 Run 消耗仍拒绝；外部副作用未知时即使 AUTH 已获批也拒绝；R1-02 的额度内授权 AUTH 正向及 S29 的正常退避继续通过。 |
| Provider 周期只由预检发起时的受信事实归属 | `validateRunLaunchCurrent` 读取周期；Launcher 固化；`deferRateLimitedRun` 写事务裁决；`claimRunLease`/`confirmRunStarted` 写 cleared | S46 `R2-02`：before/after clear 两顺序、同时间戳、重开读取、旧键历史回放、新持有人异代际冲突、cleared 后真实新请求计次均通过；S46 D04 原有冷却、成功清限和提交失败回归继续通过。 |
| 恢复授权的新效果必须再次满足当前绑定资格 | Provider 决策匹配由治理创建、`resolveHumanDecision`、guard、claim、Launcher 与列表查询共同使用；命令/决定幂等层只负责历史回放 | S46 `R2-03`：正常批准、批准前取消、批准后取消再消费、approved 过期后重新申请、同 Mission 另一 Run、跨 Project 竞争、独立连接重开、历史回放均命中预期；S46 R1-03 与 S28 的 Decision 隔离继续通过。 |
| 拒绝与事务失败不留下部分事实 | 状态、Dispatch、Lease、限流事件、人工决定和命令回执在同一事务；外部等待不持有事务 | S46 `R2-02` 分别用 `BEFORE INSERT` 触发语句回滚和 deferred FK 触发真实 COMMIT 失败，状态、事件、决定、回执均保持原样；故障解除后同键提交一次。R2-01/R2-03 拒绝前后快照逐项一致。 |

### 11.5 最终专项结果

按产品负责人要求，本轮**不启动或排队全量回归，也不拆批跑遍全部套件**。测试运行器均显式限定套件，所有记录 `complete_registry_run=false`：

1. `npm.cmd test -- --suite=S46`，退出 0。`selected/passed/failed/skipped/not_run=1/1/0/0/0`，注册表 `46` 中 `out_of_scope=45`；S46 实际输出 21 条，包含原 D/R1 18 条与新增 R2-01～03。运行器墙钟 `515,418.721 ms`，套件 `515,040.366 ms`。日志 `%TEMP%\minimap-r2-final-20261230\s46.log`；结构化记录 `%TEMP%\minimap-test-runner\run-20261230095119173-33948-ad90fe05\summary.json`。
2. `npm.cmd test -- --suite=S27,S28,S29,S31`，退出 0。`selected/passed/failed/skipped/not_run=4/4/0/0/0`，注册表 `46` 中 `out_of_scope=42`；4 套共 57 条输出。墙钟 `60,160.474 ms`，套件合计 `59,594.276 ms`。日志 `%TEMP%\minimap-r2-final-20261230\related-s27-s28-s29-s31.log`；结构化记录 `%TEMP%\minimap-test-runner\run-20261230100001271-18240-9c483337\summary.json`。
3. 上述结果均在最终运行/测试内容上得到；S46 直接包含每个 R2 修复的拒绝与正常对照，S27/S28/S29/S31 用于生命周期、治理、Runtime 与跨模块组合复核。没有引用 R1 的 46/46 作为 R2 结果。
4. **全量回归未执行（按产品负责人要求）。** 阶段最终验收仍需架构师在固定新版本独立完成全量；本报告不宣称阶段验收通过。

### 11.6 剩余限制与交付状态

- 生产 Adapter 与独立 verifier 仍为空，真实 Provider、外部 MCP、原生 Subagent、Windows 之外平台和跨主机恢复仍未验证；本批未进入 §6.2/§6.3。
- R2-01～R2-03 均完成实现、回归、自审、补测、受影响专项和跨模块验证。交付状态：**R2 第二轮返修完成，等待架构师独立复验；未推送、未合并。**

## 12. 第三次独立复验后的 R3 第三轮返修

### 12.1 起点、范围与提交

- 起点及架构师受验 HEAD：`09c34904296e008078717a5d772f1a7bf35c5a0d`。本批只处理 R3-01～R3-04，依赖链为 01→02、03→04，止于 §6.1；未恢复 §6.0/T07，未进入 §6.2/§6.3，未触碰 `frontend/a`。
- 实现、夹具和回归提交：`59cab930a4015fd912367629b5f693fa5b902735`（6 个文件：4 个运行时代码、S46、共享夹具）。提交后运行/测试文件无后续差异；文档另提交。
- 环境为 Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。仓外隔离副本从 `09c3490` 本地克隆并只带入本批 6 个差异；S46 与关联专项 summary 均记录 `commit=09c3490`、`dirty_file_count=6`、`untracked_code_file_count=0`、同一 `tracked_diff_sha256=f07ee22d9c0bb78897b02945ce4595398d7915ecbd24c4fd2cf794624ba1c2f3`，受测内容与提交 `59cab93` 一致。
- 既有 CI、README、开发清单、AGENTS、开发指令及其他在途/未跟踪文件未被暂存、改写或提交。未启动全量回归、远端 CI、真实 Provider 或其他模型。

### 12.2 修前复现与修后探针

修前证据根目录：`%LOCALAPPDATA%\MinimapReviews\6.1-09c3490-r3-cli-20261230-181949`；修后证据根目录：`%LOCALAPPDATA%\MinimapReviews\6.1-09c3490-r3-postfix-20261230-182444`。两组均保留原始 `.log`、`.status` 和隔离 `src`。

| 任务 | 修前首败（均退出 1） | 修后实测 |
| --- | --- | --- |
| R3-01 | `r3-before-cap.log` 创建 Attempt 3 并执行 1 次；`r3-before-zero.log` 在 `max_retries=0` 下经批准仍创建 Attempt 2 | `r3-after-cap.log`、`r3-after-zero.log` 均退出 0；批准后仍返回 `RUN_RETRY_NOT_ALLOWED`，新建 Attempt、许可和执行均 0 |
| R3-02 | `r3-before-during.log`、`r3-before-auto-pre-permit.log`、`r3-before-auto-post-permit.log` 在等待中入账后仍新增执行和子进程 | `r3-after-during.log`、`r3-after-auto-pre-adapter.log`、`r3-after-auto-pre-permit.log`、`r3-after-auto-post-permit.log` 均退出 0；预许可保持无许可，许可后无执行并转 `uncertain`；`early`、`normal`、`auto control` 退出 0 |
| R3-03 | `r3-before-expired.log`、`r3-before-pending.log`、`r3-before-fresh.log` 在 B 同代际回队后恢复旧批准或产生两份有效批准；`r3-before-cross.log` 启动恢复后 A 领取并清限 | 前三个修后探针均退出 0：旧批准不再出现在有效集合，迟到批准返回 `RATE_LIMIT_DECISION_STALE`，新批准至多一份并可消费。`r3-after-cross.log` 中 A 已被 `RATE_LIMIT_EXHAUSTED` 拒绝；进程仍因已登记的读模型提示偏差 `canRequestRecovery=true` 退出 1 |
| R3-04 | `r3-before-launch-self.log`、`r3-before-auto-success.log` 先发许可却转 `uncertain`；`r3-before-launch-limited.log`、`r3-before-original-limited.log`、`r3-before-auto-limited.log` 的新限流未进入新周期 | 五个修后探针均退出 0：已有 claimed 在首次外部动作前消费一次；成功路径只执行一次；真实限流进入 revision 3 的新耗尽周期，旧批准不可再次清限；`launch-claim` 仍通过 |

仓外补充事务探针 `r3-transactions.mjs` 退出 0：清限事件触发延迟 FK、真实 COMMIT 失败时旧批准和 claimed 状态不变，故障解除后只清一次；新 SQLite 连接抢先领取 A 消费批准后，已 claimed 的 B 在 cleared revision 2 周期正常启动一次。正常对照 `late`、`cool`、`budget`、`reauth`、`held unapproved` 均退出 0，历史“晚到旧周期不重复计次”和“无批准不预检”保持不变。

### 12.3 逐项修复与不变式

| 任务 | 状态 | 实现位置 | 修复与拒绝后保持不变的事实 |
| --- | --- | --- | --- |
| R3-01 | 完成 | `run-lifecycle-policy.js`、`dispatch-repository.js` | `assessFailurePolicy` 独立返回 `attemptAvailable`、次数上限、预算、副作用和最早重试时间；`retryFailedRun` 在人工批准后仍先复核次数上限，再复核退避、预算和副作用。普通批准不能扩张 `max_retries`；即使 `AUTH_FAILED` 先命中不可重试原因，达到上限仍拒绝。拒绝不新增 Attempt、策略绑定、重试事件、回执、许可或执行，原失败和历史批准保留。 |
| R3-02 | 完成 | `dispatch-repository.js`、`mission-run-launcher.js` | Dispatch 以“每个 Run 取最后 `run.usage`、再汇总 Mission”的口径复核四项预算，并纳入 `validateRunLaunchCurrent`、`beginRunLaunch` 和已有租约的周期消费事务。预许可拒绝不发许可；许可后拒绝不执行，保留原许可并按既有 `uncertain` 处理；回执和已发生用量不丢失。另一个 `turns` 维度同样在最后边界生效。 |
| R3-03 | 完成 | `provider-rate-limit-state.js`、`dispatch-repository.js` | 恢复申请固化当前等待转换事件（claim、release、expire、rate-limit requeue）的序号和 ID；续租不产生该事件。审批、查询、guard 和消费共用同一绑定，claimed→queued 同代际回队后旧批准永久不再匹配，历史仍可读取；原耗尽决定也必须由仍在等待的绑定 Run 支持。新申请可重新取得唯一有效批准。 |
| R3-04 | 完成 | `dispatch-repository.js`、`mission-run-launcher.js` | queued Run 继续由 claim 原子消费；已 claimed 的 Run 在接触凭证/Adapter preflight 前执行原子复核与一次清限，`beginRunLaunch` 内再次保证不可绕过。并发只有一个事务写入 `cleared`，输家重读当前事实。旧批准消费后新周期首次真实限流按 `maxAttempts=1` 再次耗尽。 |

### 12.4 R3 跨入口自审

| 共同规则 | 入口与最终检查位置 | 正常与拒绝证据；拒绝后保持 |
| --- | --- | --- |
| Retry 硬条件不能被普通批准扩张 | `assessFailurePolicy` 独立计算；`retryFailedRun` 锁内复核当前 Plan、次数、退避、预算、副作用和精确决定；`retryRun` 只做受信上下文与命令封装 | `r3-01`：`max_retries=0/1`、额度内 AUTH、满额 AUTH、5 秒退避 T−1/T、同键回放与异键竞争；S29 原断言继续通过。拒绝时 Run、Attempt、回执和执行计数不变。 |
| 预算最终检查覆盖手动、自动和直接入口 | Launcher 预检、每个异步等待后和 `execute` 前调用 `validateRunLaunchCurrent`；`beginRunLaunch` 发许可在同一事务复核；Scheduler 只走 Launcher | `r3-02`：手动 early/normal/during、自动 pre-adapter/pre-permit/post-permit/control、直接 `beginRunLaunch` 和 Mission `turns` 维度。等待期间用量提交后无新增许可或子进程；许可已存在时不伪造停止。 |
| Provider 批准绑定可识别的等待状态 | 申请写入等待事件标识；`resolveHumanDecision`、列表/guard、claim、`consumeProviderRateLimitRecoveryForLaunch`、`beginRunLaunch` 共用匹配；普通读取不消费 | `r3-03` 与仓外 expired/pending/fresh/live/cross：续租保持批准；回队、释放、取消和代际变化使旧批准失效；事务失败回滚后再恢复只写一次；跨项目不能继承旧批准。 |
| 新周期只消费一次且旧回调只对账 | queued 入口为 `claimRunLease`；已有 claimed 入口为 Launcher 首次外部动作与 `beginRunLaunch`；写锁内追加 clean revision，`deferRateLimitedRun` 按固化周期判定迟到结果 | `r3-04` 与 `r3-transactions`：两种批准来源、手动/自动、另一连接抢先领取、直接 begin、COMMIT 失败和重开。成功仅清一次并执行一次；新限流进入 revision 3 新周期；旧批准不再可清限。 |

上述共享规则分别落在生命周期策略、Dispatch 写事务、Provider 事实读取和 Launcher 外部边界；没有把异步等待放入 SQLite 写事务。R3-01 与 R3-02 共用同一批准 Plan/累计用量事实；R3-03 与 R3-04 共用 Provider revision、等待状态标识和有效决定读取。

### 12.5 最终专项结果

按产品负责人要求，只执行受影响专项和跨模块组合；以下均是不含全量的限定运行，全部记录 `complete_registry_run=false`：

1. 仓内单例：`r3-01` 18.3 s、`r3-02` 134.8 s、`r3-03` 56.3 s、`r3-04` 94.4 s，均退出 0；对应 `r3-01.log`、`r3-02-final2.log`、`r3-03-final.log`、`r3-04-final2.log`。保留首轮用例夹具错误 `r3-02.log/.status`（Plan 预算未随 Workstream 收窄）和 `r3-02-retry.log/.status`（turns 逻辑额度不允许 Test Retry）、`r3-03.log/.status`（null-prototype 断言）等测试修正记录，不计产品通过。
2. 历史失败点：`r1-01` 79.2 s、`r1-02` 45.3 s、`r1-03` 40.1 s、`r1-04` 0.5 s、`r2-01` 52.7 s、`r2-02` 40.9 s、`r2-03` 32.0 s，全部退出 0；日志为同名 `*-final.log`。
3. `npm.cmd test -- --suite=S46`（退出 0）：选择/通过/失败/跳过/漏跑/超时 `1/1/0/0/0/0`，注册 46 中 45 套不在范围；实际 25 条输出全部通过，S46 用时 763,604.085 ms，运行器墙钟 763,860.306 ms。日志：`...\6.1-09c3490-r3-postfix-20261230-182444\s46-final.log`；summary：`%TEMP%\minimap-test-runner\run-20261230104230465-24104-22758644\summary.json`。
4. `npm.cmd test -- --suite=S27,S28,S29,S31`（退出 0）：`selected/passed=4/4`，失败、跳过、漏跑、超时均 0；实际输出 S27/S28/S29/S31 为 8/22/8/19 条，运行器墙钟 59,776.152 ms，套件合计 59,275.474 ms。日志：`...\related-s27-s28-s29-s31.log`；summary：`%TEMP%\minimap-test-runner\run-20261230104121948-45032-60dca99b\summary.json`。
5. `npm.cmd run verify:persistence`（退出 0，1.59 s）：v11 恢复、完整性/外键、v11→v12 升级、重复迁移与摘要一致均通过；日志：`...\verify-persistence.log`。
6. **全量回归未执行（产品负责人明确要求 R3 只跑专项，禁止启动、排队、委托或拆批覆盖全部套件）。** 不得引用 R1 46/46 或 R2 非全量记录抵扣 R3；阶段最终验收仍需架构师在固定 `59cab93` 独立完成全量。

### 12.6 未验证项、可延期项与交付状态

- 可延期改进保持原登记：列表 `canRequestRecovery` 对“已过期但尚未回队”的 claimed 提示仍可能为 true，写入端实际正确返回 `PROVIDER_RATE_LIMIT_RUN_NOT_WAITING`；`cross` 修后退出 1 仅由该提示导致，核心 R3-03 的领取/清限已被阻止。由调度读模型维护方接入该列表前复查。S05 Windows 临时目录清理偶发项继续跟踪，均不纳入 R3 必修。
- 真实 Provider、外部 MCP、原生 Subagent、Windows 之外平台和跨主机恢复未验证；生产 Adapter 仍为空、verifier 仍为 null，自动调度生产装配保持关闭。
- 交付状态：**R3-01～R3-04 已完成实现、仓内回归、自审、受影响专项和跨模块验证，等待架构师在固定 `59cab93` 独立复验；未推送、未合并，不代勾验收，不进入下一阶段。**

## 13. 第四次独立复验后的 R4 第四轮返修

### 13.1 起点、范围与在途差异

- 起点是架构师受验 HEAD `c79f1358074edd78a1e3368a0deb76885957cf4f`。本轮只处理 §6.1 的 R4-00～R4-03，未恢复 §6.0/T07，未进入 §6.2/§6.3，未触碰 `frontend/a`，未接真实 Provider、外部 MCP 或其他模型，未合并、推送或代勾验收。
- 实现与回归改动位于 `server/dispatch-repository.js`、`server/mission-run-launcher.js`、`tools/mission-scheduler-test.mjs`、`tools/run-lifecycle-fixture.mjs`；ADR 与本报告独立更新。Schema 保持 v12，无迁移。
- 相对 `c79f135` 的本批代码/测试二进制差异 SHA-256 为 `2f68d8799ca770419b6bcad3302a0baf813e6e0e00490bb2426aa9c8ed9f356c`（四个代码/测试文件，66,974 bytes）。主工作区原有 CI、README、开发清单及未跟踪文档未被改写；运行器记录 `dirty_file_count=54`、`untracked_code_file_count=0`。
- 验证环境为 Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。生产 Adapter 仍为空、verifier 仍为 `null`，生产自动调度保持关闭。

### 13.2 修前复现、正常对照与证据差异

在固定 `c79f135` 干净副本 `%LOCALAPPDATA%\MinimapReviews\6.1-c79f135-review` 中重跑指定首败，结果与第四次独立复验一致，均为实施者自测、不是独立复验：

| 任务 | 修前命令与实测 | 正常对照 |
| --- | --- | --- |
| R4-01 | `node .\key.mjs original original-limited` 退出 1；B 的原领取回执仍在，但第一次冲突已把 Provider revision 1 exhausted 改为 2 cleared，有效批准 1→0，B preflight 累计 0→1→2，许可/执行/子进程仍为 0。`key.log` 与 CLI 首跑一致 | 合法新启动键可在清限后进入新周期；同键历史启动/回放不新增效果；不同 Run 占同键在效果前拒绝 |
| R4-02 凭证 | `node .\mid.mjs cred cred-block cred-early` 退出 1；`cred-block` 在批准缺席时仍调用 B 预检，`cred` 在批准出现后仍以 revision 1 完成旧周期回队/清限，未先到 revision 2 | `cred-early` 在动作前清除旧周期到 revision 2，B 的真实限流进入 revision 3 新周期 |
| R4-02 许可后 | `node .\mid.mjs post post-block post-early` 退出 1；`post-block` 保留许可却仍执行并新增 1 个子进程，`post` 在批准后仍以 revision 1 执行，直到 A 再次领取才补清限 | `post-early` 在许可前已清限到 revision 2，只执行一次，A 再领取不追加清限 |

仓外脚本使用隔离 Git/SQLite、受控时钟、Adapter 替身和实际本地 Node 子进程，不访问真实 Provider。首次测得的 `original`、`original-limited`、`cred`、`cred-block`、`post`、`post-block` 均保留为修前首败，随后用于仓内长期回归的失败预期与正常对照。

### 13.3 R4-01/R4-02 修复与不变式

| 规则 | 入口和最终检查 | 拒绝或竞争后保持的事实 |
| --- | --- | --- |
| 命令身份与回放 | `dispatch-repository.js` 的 `commandIdentity`/`storedExecutionCommand` 统一计算命令哈希；`assertRunLaunchCommandAvailable` 在 Launcher 初始入口和每个动作前只读复核 | 不相容旧回执在清限、凭证、Adapter 前返回 `IDEMPOTENCY_KEY_CONFLICT`；旧回执、批准、Provider revision、计次、lease、许可和外部调用不变。匹配 `launch`、同 Run/代际的 `rate-limit-defer`/`rate-limit-requeue` 仍只回放 |
| 新批准的动作前消费 | `inspectRunLaunchAction` 在只读检查中统一核对当前 lease/代际/期限、取消、Mission/Plan/Task/Profile、并发、硬预算和 Provider 守卫；只有存在可消费批准时才进入 `BEGIN IMMEDIATE`，锁内重读并追加一次 `cleared` | 并发输家重读当前事实，不复用旧批准；清限 COMMIT 失败完整回滚；没有待消费批准时普通检查不写事务。迟到旧预检仍按固化周期只对账 |
| 实际外部动作边界 | Launcher 在凭证 `inspectBinding` 前、Adapter `preflight` 前、许可后凭证 `resolve` 前后和 `execute` 前复用同一裁决；`beginRunLaunch` 在同一事务内放入最终资格检查与一次许可 | 预许可拒绝不发许可/不执行；许可后因新限流、取消、预算或资格失效停止新增进程并沿用既有 `uncertain`；不伪造停止、不再次许可，已发生效果和回执保留 |
| 已有 claimed/starting Run | 手动 Launcher 与 Supervisor 共用 `provider-recovery-consume` 路径；`validateRunLaunchCurrent` 复用单次 Provider 状态读取；普通读取、候选评估、历史回放不消费 | 只有实际持有原 lease、原代际和原许可的调用可继续。另一连接先领取/清限时，输家读取 cleared 新周期或按当前资格拒绝；直接 `beginRunLaunch` 仍原子清限并只发一次许可 |

本次没有把异步 I/O 放入 SQLite 长事务；没有新增表、HTTP 控制面、权限开关或 Provider 调用。Provider 状态仍只通过既有不可变 `run_events`、revision 与既有 Human Decision 消费。

### 13.4 指定回归

按 R4 指令固化为 `S46` 内长期用例，原注册表、套件超时和既有断言未改：

- `r3-03` 增补 `fresh`（到期后先批准新请求、再回队旧 claimed）和跨项目 `recoverDispatchesOnStartup`。断言旧批准在到期即失配、回队不复活、A 在拒绝路径仍被 `RATE_LIMIT_EXHAUSTED` 阻止、零次清限；新批准只产生一次 `cleared` 并使领取 generation 2 成功。读模型 `canRequestRecovery` 提示与写入拒绝分开检查，不据提示放行。
- `r4-01` 固化 claim 键冲突的成功/限流两例，比较前后执行回执、批准集合、Provider revision、Run lease、许可、Adapter 预检及实际本地子进程计数；正常对照覆盖合法新键、同键历史回放、不同 Run 占键和等待中另一连接先提交。
- `r4-02` 固化凭证三个时序、许可后工作区三个时序、过期批准、另一连接先消费、清限 COMMIT 失败重试及 Supervisor 已持租约的自动组合；使用文件型隔离 SQLite、受控时钟、独立连接和实际本地 Node 子进程。自动组合验证了 `starting` 状态下的新批准只清限一次、不再发许可。
- 用例入口：`node tools/mission-scheduler-test.mjs --case=r3-03`、`--case=r4-01`、`--case=r4-02`；正式套件入口仍为 `npm.cmd test -- --suite=S46`。`r4-01`、`r4-02`、`r4-03` 单例在最终实现上均退出 0，耗时分别为 4.62 s、16.67 s、6.60 s（并发执行，仅记录不作性能对照）。

### 13.5 R4-03 自主探索证据

自主探索与指令指定的两例分开记录。所有组合都先用实际入口写出预期、仅改变关键条件并记录命中分支；只有干净的正常对照和拒绝侧状态变化均符合预期才计入：

| 自主假设与组合 | 依据与目标分支 | 结果及处置 |
| --- | --- | --- |
| 同一等待中同时出现命令键冲突和新批准，另一连接先用同键提交 `release` | R4-01 的命令冲突不得消费批准 + R4-02 的等待中批准必须在下一次动作前消费；目标是 `assertRunLaunchCommandAvailable` 与 `consumeProviderRateLimitRecoveryForLaunch` 的先后 | 修前 `r4-03` 已命中：B 仍进入 `B-preflight`（实际 `["A","B"]`，预期 `["A"]`）。修后在清限前返回 `IDEMPOTENCY_KEY_CONFLICT`；旧批准仍为有效 1、revision 仍 1、许可/执行/子进程为 0。该组合补入 `r4-03` 长期回归 |
| 许可后 `credentialStore.resolve` 等待期间才出现新批准 | 许可已发出但进程未启动，新批准只应消费一次并允许同一原 holder 继续，不能二次发许可；目标是 `post-permit` 凭证解析后的动作检查 | 最终 `r4-03-post-permit-credential` 通过：等待前 revision 1、有效批准 1，恢复后 revision 2 cleared、许可 1、执行 1、子进程 1；A 再领取无第二次清限 |
| 新批准出现后、恢复前另一入口合法取消 B | 取消/lease 资格必须先于清限和外部动作；目标是 `inspectRunLaunchAction` 的取消检查与 Provider 消费顺序 | `r4-03-cancel-wins-over-approval` 通过：返回 `RUN_LEASE_NOT_HELD`，B 为 closed，旧批准未被消费，预检/许可/执行/子进程均为 0 |
| 无凭证启动是否误清限，以及另一连接先消费后当前 holder 的恢复 | 普通读取不消费、`beginRunLaunch` 与 Launcher 共用资格；目标是 `checkEligibility` 返回的 `providerLimitState` 与被消费 revision 一致 | `r4-02` 的 `cred-other-consume`、`commit-retry` 与 `S46` 中 R1/R2/R3 原有正常对照全部通过；没有发现另一个独立根因。新增回归已落到同一仓内文件，未扩大 §6.1 范围 |

自主探索与本轮指定场景均走真实 `DispatchRepository → Provider 状态事件 → Launcher → 本地 Adapter` 调用链；唯一替身是 Adapter/credentialStore 的测试桩和测试时钟，子进程计数来自实际启动的本地 Node。未将测试替身等同于真实模型或真实 Provider。

### 13.6 最终验证与复现命令

1. **开发中 S46 超时保留，不计通过。** 在动作前检查仍采用每次 `BEGIN IMMEDIATE` 且新增夹具尚未收敛的迭代版本上，`npm.cmd test -- --suite=S46` 在 `run-20261230140247301-44660-0bcc5f11` 达到 900,000 ms（`timed_out=true`，`duration_ms=900051.65`）。该记录保留为非最终版本失败，不作最终通过依据。随后改用无待消费批准时只读的边界检查、只在实际消费时取写锁，并复核同环境固定 `c79f135` 的 `r3-02=189.46 s` 与当前版 `187.77 s`（旧报告 134.8 s），两者不存在本次改动导致的额外性能退化；墙钟波动不作为性能证明。
2. **最终正式 S46 通过。** 宿主负载恢复后，最终代码重新执行：
   - 命令：`npm.cmd test -- --suite=S46`
   - 结果：退出 0，`selected=1`、`passed=1`、`failed=0`、`skipped=0`、`not_run=0`，`complete_registry_run=false`（45 套不在范围内）。
   - S46 用时 `846,083.209 ms`，运行器墙钟 `846,314.926 ms`，低于原固定 `timeout_ms=900000`；stdout 共 28 条 `ok:`，无 stderr。
   - 日志：`%TEMP%\minimap-test-runner\run-20261230151611195-73740-3d76617f\S46.stdout.log`；summary：`%TEMP%\minimap-test-runner\run-20261230151611195-73740-3d76617f\summary.json`。受测记录为 `commit=c79f135`、当前工作区差异、`dirty_file_count=54`、`untracked_code_file_count=0`。summary 生成后仅续写本报告；四个受测代码/测试文件的差异 SHA-256 仍为 `2f68d8799ca770419b6bcad3302a0baf813e6e0e00490bb2426aa9c8ed9f356c`，代码、测试、注册、配置与环境未变化。
3. **受影响跨模块。** 最终代码执行 `npm.cmd test -- --suite=S27,S28,S29,S31` 退出 0：4/4 通过，S27/S28/S29/S31 分别 8/22/8/19 条，失败、跳过、漏跑、超时均 0；运行器墙钟 `85,189.971 ms`，summary：`%TEMP%\minimap-test-runner\run-20261230151226201-103092-8793c34f\summary.json`。`complete_registry_run=false`。
4. **持久化专项。** 最终代码执行 `npm.cmd run verify:persistence` 退出 0（墙钟 2.367 s）：v11 备份恢复、完整性/外键、v11→v12 升级、重复迁移幂等、摘要一致和负向约束全部通过。
5. **指定与自主仓内回归。** 最终代码上 `r3-03` 覆盖 R3 必需补证；`r4-01`、`r4-02`、`r4-03` 均退出 0，并由最终 S46 全脚本再次全部执行。开发中为避免新增夹具越过固定超时，将新增 R4/R3 场景改为文件型隔离 SQLite、受管普通目录和实际 Node 子进程；旧的真实 Git/Worktree 回归未删改。
6. **全量回归未执行。** 按产品负责人暂停/仅专项要求，本轮未启动、排队或拆批运行完整套件；不得引用任何历史全量或 S46 通过证明阶段最终验收。阶段最终验收仍需架构师在固定版本独立跑完完整注册表。

### 13.7 未验证项、可延期项与交付状态

- 既有可延期项不变：读模型 `canRequestRecovery` 对过期尚未回队的 claimed 提示仍可能与写入端实际结果不同；本轮已把提示检查与写入拒绝分开回归，写入端始终拒绝且不新增清限。S05 Windows 清理问题按原登记继续跟踪；S31 在本轮默认路径与四套组合中通过，不将历史偶发清理问题混入 R4 必修。
- 未验证真实 Provider、外部 MCP、原生 Subagent、Windows 之外平台、跨主机恢复和生产自动调度；它们仍不是本批范围。
- 交付状态：**R4-01/R4-02 已实现，R4-03 自主组合已实测，指定与自主回归已固化，最终 `S46`、`S27/S28/S29/S31`、持久化专项和受影响跨模块验证均通过；工作区既有差异保留，未提交、未推送、未合并，不代勾验收，停在 §6.1 等待架构师独立复验。全量回归未执行。**

## 14. 第五次独立复验后的 R5 第五轮返修

### 14.1 起点、实现提交与本批边界

- 起点为架构师第五次复验的固定提交 `42d72903ee2a9c381ccbf95127600ede8cc127df`。本轮实现与长期回归提交为 `3c4f9db24f1dacc872e5ad9086740646fb2e7212`，只修改 `server/dispatch-repository.js`、`server/mission-run-launcher.js` 和 `tools/mission-scheduler-test.mjs`。
- 相对起点三文件共新增 1,207 行、删除 67 行。Schema 保持 v12，无迁移、无新表、无 HTTP 权限面或真实 Provider 调用。生产自动调度和空 Adapter/`null` verifier 配置未改。
- 本批只处理 §6.1 的 R5-00～03。保留主工作区原有清单编辑与未跟踪协作文档，未改开发指令、清单、`frontend/a`、CI、README、依赖或超时；未恢复 §6.0/T07，未进入 §6.2/§6.3，未合并、推送或代勾验收。
- 最终验证环境为 Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。最终受验目录为干净 detached clone，summary 记录 `commit=3c4f9db...`、`dirty_file_count=0`、未跟踪代码 0。

### 14.2 修前首败与正常对照

架构师原证据目录 `%LOCALAPPDATA%\MinimapReviews\6.1-42d7290-review` 保持只读原样。实施者在新的隔离目录 `%LOCALAPPDATA%\MinimapReviews\6.1-R5-cli-20261231-123732` 复制探针、检出 `42d7290` 并重跑，未修改原目录：

| 任务 | 重复后的首败 | 仅作正常对照的分支 |
| --- | --- | --- |
| R5-01 | `node .\race.mjs solo same different same-limit different-limit` 退出 1；同键/异键等待输家仍消费批准并新增 B 预检。`node .\auto-race.mjs other holder` 退出 1；`node .\pending-replay.mjs defer requeue` 退出 1；见 `pre-race.log`、`pre-auto-race.log`、`pre-pending-replay.log` | `solo` 无竞方时清限并执行一次；异 actor 不抢占；两例最终均只有一次许可和一个本地子进程 |
| R5-02 | `node .\late-key.mjs independent collision`、`node .\late-success.mjs independent collision` 均退出 1；同键组 B 报冲突但保持 claimed、Provider 无事件，A 仍获新许可并启动子进程。见 `pre-late-key.log`、`pre-late-success.log` | 独立键组 B 回队并记 exhausted 1，C 的 release 回执保留，A 不再预检 |

实施者自主组合 `r5-03` 首次运行也保留失败：同键两个调用均已进入 Adapter 预检，赢家先获许可后，输家返回的限流被回放短路而漏记，`r5-03-first-failure.log` 中 Provider 状态为 `null`。这属于本批 R5-01 与 R5-02 的交集，修后纳入长期回归。

### 14.3 修复与共同不变量

| 规则 | 最终实现与检查位置 | 拒绝或竞争后保持的事实 |
| --- | --- | --- |
| 许可前只认当前 `claimed` | `dispatch-repository.js` 的 `inspectRunLaunchAction`、`consumeProviderRateLimitRecoveryForLaunch`、`validateRunLaunchCurrent` 支持 `requireClaimed`；Launcher 在凭证读取、Adapter 预检、工作区/基线复核及发许可前统一要求 `claimed` | 已有同义 `launch`/限流回执立即回放；不同请求或不同 Run/代际的键冲突在清限和外部动作前拒绝。输家不消费批准、不查新凭证、不新增预检、许可或子进程 |
| 本次实际许可与历史回执分开 | Launcher 入口先由 `replayKnownLaunchCommand` 返回匹配历史结果；等待后由 `replayMatchingLaunchCommand` 把同义回执还原为原结果。只有 `beginRunLaunch` 本次返回 `launchGranted=true` 才进入许可后推进 | 历史 `launch` 不会重新发许可；匹配 `rate-limit-defer`/`rate-limit-requeue` 直接回放。赢家许可、lease、revision 和失败证据不被输家改写 |
| 已发生限流与命令键分离结算 | `deferRateLimitedRun` 优先沿用原键；若原键已被另一操作占用，则按原 launch 命令身份和本次预检事实派生稳定内部键，仍记录 `rate-limit-defer` 回执和同一 Provider 状态 | 另一操作的 `execution_commands` 回执不被覆盖；同一次预检重试、独立连接重开和 COMMIT 失败后重试只结算一次；旧周期只对账，不重复计次或消费新批准 |
| 已发许可的赢家不被失败输家改写 | `rateLimitSettlementReceipt` 对 `starting`/`running` 当前租约只记录 Provider 限流事实，不清 lease、不改 Dispatch、不伪造停止。赢家在下一次 `execute` 前复核该限制，未起进程则转 `uncertain` | 已发生的外部预检限流不丢失；仍只有一次许可。`R5-01` 的许可、Lease、取消和失败证据保持原样，取消或超时不会关闭已发许可的赢家 |

上述结算只在 Launcher 从真实 Adapter 返回 `RATE_LIMITED` 且已固化 `preflightStartedAt`、Provider 周期 revision 后进入。异步 I/O 不持有 SQLite 写锁，没有把历史回执当作新授权，也没有跨世代或跨 Mission 借键。

### 14.4 指定回归与入口覆盖

长期回归落在既有 `tools/mission-scheduler-test.mjs`，未改注册数 46、断言或 900 秒超时：

- `r5-01` 覆盖 solo 正常路径、同键/异键等待竞方、`same-limit`/`different-limit` 等效分支、同义胜负回放、不同 Run 占键拒绝、等待期间的 `rate-limit-defer`/`rate-limit-requeue` 历史回放，以及直接 `beginRunLaunch` 与等待中 Launcher 的同键/异键组合。直接调用确认受信仓储 API 组合可达；当前搜索到的生产调用点仍只有 Launcher，未新增 HTTP 旁路。
- `r5-01-auto` 覆盖共用同一 Launcher 的 Supervisor 自动路径和手动路径：自动 actor 是当前持有人时，手动同 Run 调用不能清限或预检；自动 actor 非持有人时不获许可，原 holder 的合法手动启动仍能完成。
- `r5-02` 覆盖独立键正常结算、同键 release 冲突、同周期另一 Run 耗尽、真实延迟外键 COMMIT 失败、故障解除后重试、独立 SQLite 连接重开、历史原键回放/冲突保留、A 被 Provider 守卫阻止及有效批准后的恢复执行。冲突回退通过 `replay=true` 的第二次结算和前后状态快照验证幂等。
- `r5-03` 覆盖两个调用均在 Adapter 预检内、同键/异键赢家先获许可的交叉时序：已发生的 exhausted revision 1 被记一次；赢家在 `execute` 前看到该限制并转 `uncertain`，本地子进程为 0；同键输家仍返回赢家历史回执，异键输家返回“已限流但 Dispatch 仍为 `starting`”。该场景证明了回放与补记已发生效果可以同时成立。

所有 R5 用例都使用文件型隔离 SQLite、受管普通目录、受控时钟、本地 Node 子进程和 Adapter/凭证替身；未连接真实 Provider、外部 MCP 或其他模型。`S46` 中每例都核对许可、运行器调用、本地子进程和关键数据库事实。

### 14.5 自主探索与处置

| 自主假设与组合 | 命中分支、实质差异与处置 |
| --- | --- |
| 两个同 Run/同代际调用都先开始预检，后到的赢家先发许可，先发起的预检稍后才返回限流 | 这是指令未列出的“已发生外部效果 + 同义回放”组合。修前 `r5-03` 命中漏记；修后先按独立身份写入 exhausted，再返回赢家的历史回执。`r5-03` 是修前失败、修后通过并永久保留的组合用例 |
| 等待中的 Launcher 与直接 `beginRunLaunch` 同键/异键相遇 | 同键由直接调用先取得许可后，等待输家回放原结果；异键保持 `RUN_LEASE_NOT_HELD`。两例均无额外预检、许可或子进程。直接入口只在受信仓储层可达，没有扩大公共授权 |
| 同周期内另一 Run 已经耗尽，同时 B 的原键被 release 占用且 B 的已开始预检随后返回限流 | 修后保持 release 回执，B 只回队并按现有活动事件去重，Provider 仍为 revision 1 / failureCount 1，不产生第二个决定或额外清限 |
| 同键结算 COMMIT 失败后由独立连接重开并重放 | 故障时 `execution_commands`、Provider 状态、Run 与 C 回执均无部分写入；删除故障后一次提交，重开连接以同一预检事实调用得到 `replayed=true`，revision 仍为 1 |

自主探索没有发现第二个需要扩大 §6.1 产品范围的根因。R5 的交付范围仍止于既有不可变 `run_events`、`execution_commands` 和 `human_decisions`。

### 14.6 最终受测提交上的专项证据

以下均在干净提交 `3c4f9db24f1dacc872e5ad9086740646fb2e7212` 的隔离副本执行；它们是专门要求的实施者专项，不是架构师独立复验：

1. **S46。** `npm.cmd test -- --suite=S46` 退出 0；`selected=1`、`passed=1`、`failed=0`、`skipped=0`、`not_run=0`，`complete_registry_run=false`，45 套明确不在范围。S46 `duration_ms=865733.548`，运行器墙钟 `866018.212 ms`，低于未改动的 `timeout_ms=900000`；stdout 有 32 条 `ok:`，stderr 0 行，无超时。summary：`%TEMP%\minimap-test-runner\run-20261231045000312-85380-53dede3f\summary.json`；仓外总日志：`%LOCALAPPDATA%\MinimapReviews\6.1-R5-cli-3c4f9db-final\final-s46.log`。
2. **受影响跨模块。** `npm.cmd test -- --suite=S27,S28,S29,S31` 退出 0；4/4 通过，S27/S28/S29/S31 各 8/22/8/19 条，失败、跳过、漏跑、超时均 0；墙钟 `60865.136 ms`，`selected=4`、42 套不在范围。summary：`%TEMP%\minimap-test-runner\run-20261231050430880-37228-c3042f37\summary.json`；仓外日志：`...\final-related.log`。
3. **持久化演练。** `npm.cmd run verify:persistence` 退出 0，墙钟 `1.6006648 s`：v11 备份恢复完整、摘要一致、外键/负向约束通过；v11→v12 升级、重复迁移幂等、27 表恢复及 v12 负向守卫通过。日志：`...\final-persistence.log`。
4. **指定与自主仓外组合。** `race.mjs solo same different same-limit different-limit`、`auto-race.mjs other holder`、`pending-replay.mjs defer requeue`、`late-key.mjs independent collision`、`late-success.mjs independent collision` 在最终提交上均退出 0；日志为证据根下 `final-race.log`、`final-auto-race.log`、`final-pending-replay.log`、`final-late-key.log`、`final-late-success.log`。它们使用本地 Adapter 替身和真实本地 Node 子进程，不等同真实模型/Provider。
5. **全量未执行。** 按产品负责人“只跑专项、禁止启动/排队/委托/拆批覆盖全部”的明确要求，本轮未运行完整注册表，未触发远端 CI，也未把历史全量或 `S46` 通过充当阶段最终验收。阶段最终验收和正式发布所需架构师固定版本独立全量门槛保持不变。

### 14.7 未验证项、可延期项与交付状态

- 未验证真实 Provider、外部 MCP、原生 Subagent、Windows 之外平台、跨主机恢复和生产自动调度。远端 CI #12 的 Windows S24 仍由架构师在隔离副本独立跟进；按指令未在本批处理 S24。
- 原可延期项不变：过期 claimed 的 `canRequestRecovery` 读模型提示与写入拒绝分开，写入端继续稳定拒绝；S05/S31 的 Windows 临时目录偶发清理问题由测试维护方在原登记时点复查，本轮不混入 R5 必修。
- 交付状态：**R5-01/R5-02 已修复，R5-03 自主探索发现的组合已修复并补长期回归；最终代码、`S46`、`S27/S28/S29/S31`、持久化演练及指定/自主仓外探针均通过。更改已本地提交 `3c4f9db`，未推送、未合并、未代勾验收；停在 §6.1 等待架构师独立复验。全量回归未执行。**

## 15. 第六次独立复验后的 R6 第六轮返修

### 15.1 起点、范围与受验版本

- 起点为架构师第六次复验固定的 `f3844699c300c8c5400de52012b16779ec89b4c0`。本批只实施 R6-00～04，即清单 §6.1 的 Provider 有界退避和启动幂等，不进入 §6.2/§6.3，不恢复 §6.0/T07，不改 `frontend/a`、CI、README、依赖、900 秒超时或产品验收勾选。
- 保留主工作区产品负责人修订的清单与未跟踪协作文档、指令目录；这些文件不属于本批实现提交。Schema 保持 v12，无迁移、无新表、无 HTTP 权限面、无真实 Provider/外部 MCP 调用。
- 实现入口为 [dispatch-repository.js](../server/dispatch-repository.js)、[mission-run-launcher.js](../server/mission-run-launcher.js)、[provider-rate-limit-state.js](../server/provider-rate-limit-state.js)、[provider-rate-limit-observation.js](../server/provider-rate-limit-observation.js)、[execution-repository.js](../server/execution-repository.js)、[runtime-errors.js](../server/runtime-errors.js) 和 [mission-scheduler-test.mjs](../tools/mission-scheduler-test.mjs)。架构语义同步更新至 [ADR-0008](adr/0008-top-level-scheduler-and-run-supervisor.md#r6-第六轮独立复验后的返修)。
- 实现环境为 Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。测试替身只模拟 Provider Adapter/凭证/verifier；隔离 SQLite、受控时钟、独立连接、真实本地 Node 子进程和持久化约束仍按实际行为执行。

### 15.2 R6-00 修前复现与正常对照

架构师原始 E/Q 目录保持只读。实施者在全新隔离目录 `%LOCALAPPDATA%\MinimapReviews\6.1-R6-cli-20261231-173328` 从固定提交重建 `src`，仅复制 E 探针与 Q 新探针，先运行 22 个基线与对照命令；原始日志为同名 `.log`，实际退出码为 `.status`：

| 组 | 失败复现 | 只改变关键条件的正常对照 |
| --- | --- | --- |
| R6-01 租约、释放、换代与完成顺序 | `expiry.mjs exact` 退出 1；`release-b.mjs independent/collision` 均退出 1；`generation.mjs independent/collision` 均退出 1；`FIRST=exit exit-probe.mjs` 退出 1。共同命中点是原 `claimed` 失去推进资格后未写 Provider 事件 | `expiry.mjs before`、`release-b.mjs control`、`generation.mjs control`、`FIRST=starting exit-probe.mjs` 均退出 0；许可、赢家回执和实际已发生的启动次数保持不变 |
| R6-01 等待先结束 | `end.mjs stop`、`timeout` 均退出 1；`profile.mjs profile` 退出 1。Adapter 均已真实进入并在随后返回 `RATE_LIMITED`，最终 Provider 无事件 | `end.mjs normal`、`end.mjs ok-stop`、`profile.mjs normal` 均退出 0；正常限流只有 1 次结算，停止后的成功返回没有伪造限流 |
| R6-02 迟到确认 | `ack.mjs after`、`ack2.mjs after` 均退出 1；冷却前已启动的 A 在 C 的真实失败后确认，错误写入 cleared revision 2，使 B 获得第 2 次许可和本地进程 | `ack.mjs before`、`ack.mjs last`、`ack2.mjs fresh` 均退出 0；到期前确认不清限，到期后新发起的成功执行仍清限，最终持续失败为 exhausted 2 |
| 事务观察分支 | `end.mjs commit` 退出 1，但该脚本统一断言首次即 exhausted，架构师已明确它只作观察：延迟外键使 COMMIT 失败时 B 仍 claimed、Provider 无事件，原结果没有被报告为提交成功 | 故障解除后第二连接重试可以产生新调用；R6 另用真实调用方持有的原观察结果验证“原结算重试不重调 Adapter”，不把该旧统一断言改绿 |

复现结论：问题不是单一“缺一条事件”。Launcher 把真实 Adapter Promise 的可观察结果绑定到 `Promise.race` 的胜者；Scheduler 只跟踪启动等待并随停止结束；Dispatch 又把结算绑定到当前租约和资格；成功清限则把 `onStarted` 的到达时间当成执行发生时间。因此 R6 用 00 的同一事实模型同时覆盖失败计次和成功清限，而不只放宽 `assertLease`。

### 15.3 R6-00 共同事实、身份与 Provider 写入口

四个时点的业务边界：

| 时点 | 允许改变 | 必须保持不变 |
| --- | --- | --- |
| 尚未进入 Adapter | 允许完成既有授权、凭证、工作区和当前资格检查 | 不产生调用证据、Provider revision/计次/决定、等待事件、许可或进程；停止/超时/取消照原路径拒绝 |
| 已进入 Adapter，返回前失去推进资格 | 受信 Adapter 实际返回 `RATE_LIMITED` 后允许写一次 Provider 事实并追加非等待观察事件 | 不改已排队、过期、换代、已许可、失败、取消或其他持有人的 Dispatch/Lease/版本；不新增等待事件、许可、进程，不消费批准，不改写其他命令回执 |
| Adapter 已返回，结算提交前 | 允许在单个事务内计算 Provider 状态、适用的真实回队、耗尽决定和结算回执 | 语句失败或延迟外键 COMMIT 失败时四类事实全部回滚；未提交不报告成功；调用方仍持有原观察时可沿同一身份重试，不重调 Adapter |
| 结算已提交后重试或独立连接重开 | 同一真实调用或公开命令只返回原回执 | 不新增 Provider 事件/revision/计次/清限/决定，不再次读取凭证、调用 Adapter、发许可或起进程 |

身份不能合并使用：

- **用户启动键**属于公开命令和回执，可被其他操作占用；同键占用时保留旧回执，不能拿它代替一次已发生调用的结算身份。
- **一次实际调用**由 Launcher 在真正调用 `adapter.preflight` 前创建的进程内不可伪造证据表示，含 UUID、作用域、actor、Run/Attempt/原 generation、用户键、Provider、开始时间、周期和策略。它不授予许可，进程中断后不承诺恢复尚未返回的内存结果。
- **同一限流事件**仍由 Provider 周期中的活动 cooldown/exhausted 事件去重；同一实际调用只结算一次，多个真实并发调用命中现有事件时不重复计次。
- **Provider 周期**是预检发起时观察到的 `cycleRevision`；clear 后新发起是下一周期。跨周期的旧结果只对账，不重写当前限制或决定。
- **等待转换**只认服务端 `lease_claimed/released/expired/rate_limited`。`run.provider_rate_limit_observed` 是只读观察审计，不参与等待资格，也不能让旧决定复活。
- **执行准入**绑定当前真实启动许可及最终 `execute` 前观察到的 Provider 状态 revision/`blockedUntil`。它只证明这次成功执行发生在哪个已观察限制之后，不重新授权启动。

所有改变 Provider 状态的入口及原子边界：

| 入口 | 证据来源与保存 | 写入内容 | 拒绝或失效边界 |
| --- | --- | --- | --- |
| `claimRunLease`（手动/自动领取） | 当前 queued Run、有效等待绑定和当前 exhausted 决定；单事务读取 | 领取、清空回收并消费一次批准、发 `run.lease_claimed`，必要时追加清除状态 | 决定过期、等待转换改变、权限/名额/预算失效时不领取、不清限；并发只有一个事务清除 |
| `consumeProviderRateLimitRecoveryForLaunch`（已 claimed 的凭证、预检、许可、执行前边界） | 当前 lease、原 Run/代际、当前资格、有效决定和等待绑定 | 有批准时在同一写事务消费一次并追加 cleared；无批准只读 | 命令冲突或资格先于 Provider 变化；普通读取、历史回放和输家不消费 |
| `beginRunLaunch`（直接入口与 Launcher 最终发许可） | 当前 `claimed`、名额/预算/Profile/Provider 资格；持久 launch 回执 | 原子发唯一许可、转 `starting`、写 `run.launch_requested`，必要时消费批准并 cleared | 不兼容命令、过期或已换代不发许可；任意一步失败整体回滚 |
| `deferRateLimitedRun`（真实 Adapter 预检回调，手动与 Supervisor 共用） | Launcher 在 Adapter 入口前创建的进程内调用证据；Repository 再次核对它和实际 Run；结果保存为稳定内部命令身份 | 同事务写 Provider revision、适用的真实回队/`run.rate_limited`、耗尽决定、结算回执；无真实回队时只写 Provider 与观察事件 | 伪造、错作用域、错调用、错策略、非 `RATE_LIMITED`、重复冲突均拒绝；租约/换代/权限/预算失效不改变 Run 或等待；COMMIT 失败全部回滚 |
| `confirmRunStarted`（Launcher `onStarted` 与直接确认） | 当前 lease + 进程内执行准入 + 持久 launch 许可；核对执行准入时的状态 revision、状态和 `blockedUntil` | 启动事实与 `run.started`；只有提交时仍是同一到期 cooldown 才同事务追加 cleared | 无执行准入或旧进程准入不因通知晚到清除新冷却；重复确认先命中 `started` 回执，无新效果 |
| `requeueProviderBlockedClaim`（Launcher 在 Adapter 前被 Provider guard 阻止） | 当前 claimed 与当前阻止状态；不产生新的 Provider 事实 | 将未发许可的领取真实回队并写 `run.rate_limited` | 不调用 Adapter、不增计次、不改其他回执；状态已解除时不回队 |
| `createProviderRateLimitRecoveryDecision` / `resolveHumanDecision`（治理） | 当前 exhausted revision、Run 当前等待转换及现有决定；持久 Human Decision | 创建或批准一次有界恢复授权 | 无合格等待者、等待已改变、决定过期/已消费/权限不足或作用域不匹配时拒绝，不改变限制、许可或进程 |

共享写仍由 `appendProviderRateLimitState` 在一个事务内追加不可变 `run_events`，最高 revision 是当前 Provider 状态；写入不接受 Worker/Adapter。异步工作区、凭证、Adapter 和人工操作都不持有 SQLite 写锁。

### 15.4 R6 实现、自审与处置

**R6-01　结算与等待分离。** `provider-rate-limit-observation.js` 用私有 `WeakMap` 保存真实调用证据，Repository 只从认证路径接受它。Launcher 在进入 Adapter 前创建证据；Adapter Promise 自身捕获真实 `RATE_LIMITED` 并执行幂等结算，启动调用只等待可观察结果。等待因 `stop`/超时先结束时，原 Promise 仍完成那次结算，但不再续租、不会被 Scheduler `drain()` 等待，也不会产生未处理拒绝。结算先核对当前 Run 是否仍由同一 actor 持有有效 `claimed` 且其余资格仍成立：只有真实回队才写 `run.rate_limited`；其余只写 Provider 事实和非等待的 `run.provider_rate_limit_observed`。原用户键空闲时保存公开结算回执；键已被占用时保留旧回执并写入 UUID 内部回执。

**R6-02　统一成功清限依据。** `admitRunExecution` 在最终同步执行栅栏里核对当前 `starting`、真实持久 launch 许可与资格；若发现并发出现的新批准，在同一准入边界消费后再重读状态。它记录当时 Provider 状态 revision、状态与 `blockedUntil`，把不可伪造的执行准入保存在 Dispatch 模块私有 `WeakMap`；Adapter 看不到也不能替换，同一进程内的独立连接可验证同一证据。`confirmRunStarted` 只有同时核对当前 lease、执行准入、launch 许可和当前 cooldown revision/到期时间后才清限；无准入或较早进程的准入不会清除新冷却。重复确认由已有 `started` 回执回放，不追加第二次 cleared。服务端同时拒绝 Worker 写入 `run.rate_limited`/`run.provider_rate_limit_observed`，Provider 状态读取限定 `source='server'`。

**R6-03　事务、恢复与授权组合。** 结算、决定、真实回队和回执在同一事务；回队资格检查排除本次正在记录的 Provider 限制，但仍核对当前租约、权限、名额与硬预算。新耗尽决定只在本次确实把当前领取回队时创建，并在上下文保存这条 `run.rate_limited` 的 sequence、event id 和类型；原决定与 fresh 决定共用同一等待绑定校验。事务提交失败时，错误对象携带原观察证据和最多三次总尝试的 `retrySettlement()`，重试不重调 Adapter；持久故障显式失败。未持久化在途占位，租约到期恢复仍可换代，不永久阻塞。提交后返回丢失的重试和独立连接读取都只回放已有回执。

**R6-04　首轮实现期自审处置。** 以下两项在首轮提交前修复并补入现有 R6 回归；架构师复验前继续独立自审发现的组合见 §15.8：

1. `admitRunExecution` 初版字段白名单遗漏合法 `requestId`，会让真实带请求标识的启动在最终栅栏被误拒。已在 `r6-01` 的手动停止/超时/权限/换代调用中带 `requestId` 实测，合法启动仍进入预检，权限、租约和其他既有事实不变。
2. 新观察事件若不封禁，Worker 可写入同名服务端审计；Provider 状态读取若不过滤 source，也会把非服务端同名行纳入。两处都在最终代码前收紧，并在 `r6-02` 验证伪造写入被拒、真实冷却保持不变。

这两项是本批实现中的自审缺陷，不是架构师派单外的新产品要求；没有扩大 §6.1 权限或修改产品语义。另核对了“提交已成功但返回丢失后再次结算”“同一真实调用重复使用同一观察结果”“两个 Run 在有效批准消费前后以不同顺序恢复/领取”“旧周期回调与恢复后的新周期并存”，结果均保持一次清除、一个决定和原有调用计数。

### 15.5 固化回归与入口覆盖

`mission-scheduler-test.mjs` 的 S46 注册表新增四项、未改套件超时和已有断言；总输出由 32 条变为 36 条：

- `r6-01`：覆盖手动与 Supervisor 的 `stop`/`timeout`/Profile 权限变化/换代，以及周期读取与 Adapter 真正进入之间的微任务边界；核验 Provider 只写一次、无等待事件伪造、无许可/进程、原键保留、正常对照仍可执行，并检查 `drain()` 在迟到返回前已结束且无本实例续租。
- `r6-02`：覆盖冷却到期后的真实本地执行仍能清限、冷却前进程的 before/after/last 迟到确认不能清限、同一时间戳、直接确认带/不带执行准入、伪造对象与错 Run 准入、同一证据的跨连接确认与重复确认、Worker 伪造事件拒绝、占用键下的独立连接结算回放及请求字段兼容。实际本地 Node 子进程计数用于证明 A 已发生外部启动，B/C 没有新增进程。
- `r6-03`：覆盖过期领取的迟到耗尽不创建失效原决定、无合格等待者后由新 queued Run 申请恢复、旧周期回调在批准未消费前保持有效授权并在 clear 后只做真实回队、旧 Run 恢复与新授权消费两种顺序、原/ fresh 决定及等待身份读取、Profile 失效后的旧决定淘汰、最终消费与执行准入之间出现新批准、以及不同入口共享当前计划/Task/Profile/工作区事实。
- `r5-02` 扩展提交后返回丢失分支：实际事务已提交但返回值丢失，调用方持原错误重试得到 `replayed=true`，Adapter 调用数不变；故障时未提交分支继续使用延迟外键 COMMIT 回滚验证。R1～R5 的旧原失败点、状态/决定锁和同键回放断言全部保留。
- `r6-auto-retry`：覆盖 Supervisor 在仍持有原观察结果时消费同一 `retrySettlement()` 的有界剩余次数；一次恢复、两次后恢复、提交后响应丢失、持久故障耗尽均核对 Adapter 仅调用一次、无新许可/进程，成功结果中的 `retryAt` 与数据库一致，持久失败进入 `failedLaunches` 与扫描错误。

原 E/Q 分支先用修前探针保留失败，再用同一命令验证修后；架构师复验前自审新增的自动恢复、微任务和最终栅栏组合按 §15.8 记录其修前暴露与修后回归。仓内长期回归与仓外探针分开记录。S46 使用真实文件 SQLite、独立连接、受控时钟和本地 Node；Adapter 行为仍是本地替身，不等同真实 Provider、外部 MCP 或模型评测。

### 15.6 首轮 R6 受验提交与专项证据

1. **首轮固定版本与无效中间记录。** 首轮运行时和测试提交为 `2d38a2fe163651bec30ad29640011690e34a43d9`。提交前后对 7 个受测文件逐一计算 SHA-256，结果一致，记录在 `%LOCALAPPDATA%\MinimapReviews\6.1-R6-cli-20261231-173328\implementation-files.sha256`。开发中 `final-s46.log`、`valid-final-s46.log`、`final-s46-2.log`、`final-s46-3.log` 均在完成前因后续发现明确代码/测试差异而主动中止，保留为无效中间记录，不计通过或失败；`final-s46-4.log` 是首轮提交的 S46 结果，不是满足架构师复验前自审后的最终记录。
2. **S46。** 在最终冻结内容上执行 `npm.cmd test -- --suite=S46`，退出码 0。运行器统计 `registered=46/selected=1/out_of_scope=45`、`passed=1/failed=0/skipped=0/not_run=0/completed=1`、`timeout=0`、`fully_successful=false`（因明确只选 S46，45 套不在范围）；S46 实际输出 35 条 `ok:`、stderr 0。S46 `duration_ms=867867.175`，运行器墙钟 `868223.395 ms`，npm 命令墙钟 `868919.256 ms`，低于未改动的 `timeout_ms=900000`。日志：`%LOCALAPPDATA%\MinimapReviews\6.1-R6-cli-20261231-173328\final-s46-4.log`；summary：`%TEMP%\minimap-test-runner\run-20261231100118198-67372-b2438722\summary.json`。summary 记录受测起点 `f384469...` 加本批未提交差异；随后提交的 7 个文件与受测内容 SHA-256 完全一致，提交动作没有改内容。
3. **受影响跨模块。** 在运行代码提交 `2d38a2f` 上执行 `npm.cmd test -- --suite=S27,S28,S29,S31`，退出码 0，4/4 通过；失败、跳过、漏跑、超时均 0。S27/S28/S29/S31 分别 8/22/8/19 条，套件耗时合计 62,979.6 ms，运行器墙钟 63,522.657 ms，命令墙钟 64,424.626 ms。summary：`%TEMP%\minimap-test-runner\run-20261231101554636-39200-27930fae\summary.json`；日志：`%LOCALAPPDATA%\MinimapReviews\6.1-R6-cli-20261231-173328\final-related.log`。
4. **持久化演练。** 在运行代码提交 `2d38a2f` 上执行 `npm.cmd run verify:persistence`，退出码 0，耗时 1,838.278 ms。v11 备份/恢复完整、外键 0 违规、摘要一致、负向约束通过；v11→v12 升级、重复迁移幂等、27 表恢复、18 个 v12 guard 和负向守卫通过。日志：`...\final-persistence.log`。
5. **首轮仓外 E/Q 原表。** 从固定提交建立新隔离副本，仅叠加首轮提交中的 6 个运行时文件，在 `after-2` 执行原 E/Q 22 条命令。21 条正常/失败点探针均退出 0；`final2-end-commit.log` 仍按架构师预设退出 1，并实际记录 `Provider 限流结算提交失败（第 1/3 次）：FOREIGN KEY constraint failed`、B 仍 claimed/version 4、Provider 无事件、许可/子进程 0，没有把未提交报告为成功。其余日志包括 `final2-expiry-exact.log`（exhausted 1、A 无新预检）、`final2-release-independent/collision.log`（回执保留、A 无新调用）、`final2-generation-independent/collision.log`（第 2 代仍 claimed、无额外许可）、`final2-gen-starting/exit.log`、`final2-end-stop/timeout.log`、`final2-profile-profile.log`、`final2-ack-before/after/last.log`、`final2-ack2-fresh/after.log`。这些探针使用 A/E/Q 的本地 Adapter/受控时钟夹具，未连接真实 Provider；原 E/Q 目录保持只读。
6. **全量未执行。** 按产品负责人“只跑专项、禁止启动、排队、委托或拆批覆盖全部套件”的要求，本批未运行完整 46 套注册表，未触发远端 CI；`S46`、4 套跨模块和持久化演练通过不能充当阶段最终验收或发布全量通过。阶段最终验收与正式发布的全量门槛保持不变。

### 15.7 未验证项、遗留项与交付状态

- 未验证真实 Provider、外部 MCP、原生 Subagent、Windows 之外平台、跨主机恢复和生产自动调度；生产 Adapter/verifier 的空 fail-closed 装配未改。R6 测试的 Provider 限制来自受控 Adapter 替身，真实 Provider 的错误分类、限流响应和凭据行为仍需在后续接入时单独验收。
- 原可延期项“过期 `claimed` 的 `canRequestRecovery` 读模型提示与实际写入拒绝不一致”已由复验前自审统一为同一资格判断（§15.8）；S05/S31 的 Windows 临时目录清理偶发问题继续由测试维护方在阶段全量前复查，未混入 R6 必修。
- 本批未接入真实 Provider、未开放新的 HTTP 控制面、未修改权限模型、未新增迁移、未合并或推送。工作区中用户既有的清单修改、未跟踪协作文档和新出现的 `docs/v0.3 research/Multica-Raft-Minimap-架构对照与取舍-2026-12-31.md` 均原样保留，不属于实现提交。
- 首轮交付状态：R6-00～04 已完成；实际调用证据、历史结算与非等待观察分离，成功清限绑定执行准入和冷却 revision，事务重试/重放及等待绑定回归已落地。随后按产品负责人要求在架构师复验前追加自审，最终状态见 §15.8。

### 15.8 架构师复验前的独立自审加固

产品负责人要求在复验前主动扮演“挑错架构师”。因此本轮不重跑既有答案，而是从所有实际入口重新构造未在 S46 中出现的顺序、故障与并发组合。下列问题均在最终提交前修复并固化为长期回归；这些记录属于实施者自审，不等同架构师独立复验。

| 自审挑战 | 预期与修前暴露 | 最终实现与回归 |
| --- | --- | --- |
| Supervisor 自动启动已经观察到限流，但结算提交暂时失败 | 真实调用方仍是 `launchPromise` 的 catch，应持有原 Adapter 结果；原 `issue(error)` 把它转成普通对象时会丢失 `retrySettlement`，`r6-auto-retry` 首败实际显示结算仅尝试 1 次（期望 2） | Scheduler 在序列化前消费同一原结算句柄，按总上限三次尝试；成功后结果规范化 `retryAt`，耗尽仍进入 `failedLaunches` 和扫描错误。恢复一次、前两次失败、提交后响应丢失与持久失败四种路径均固化 |
| 自动路径结算晚于 `stop()` 才返回 | 等待已结束，没有 Scheduler catch 可承接重试；单次 COMMIT 失败会丢掉已观察结果 | `control.active=false` 的迟到结果由观察 Promise 自行沿同一证据完成剩余有界尝试，不重调 Adapter、不重新续租、不拖住已结束的 `drain()`；新增 detached 组合 |
| 原结算在第 2 次尝试已经提交后，调用方继续调用同一重试句柄 | 连续调用会继续消耗次数，最终在已成功提交后误报上限 | 首次成功后缓存结果；后续调用只返回 `replayed=true`，不再访问数据库或消耗预算。`r5-02` 连续重放证明 |
| 周期读取与真正进入 Adapter 之间存在可运行的微任务 | 旧顺序先读 Provider 周期，再进入 `awaitControlled()` 的微任务；同进程另一完成回调可在这之间 clear，实际进入 Adapter 时却携带旧周期 | 最终 `consumeProviderRateLimitRecoveryForLaunch`、周期读取、时间与调用证据创建全部移入 Adapter 入口的同一同步段；`r6-01` 用可控微任务证实事件次序必须是 `adapter → clear` |
| 同一进程换用独立 SQLite 连接，但调用方仍持有可信执行准入证据 | 把准入证据绑到 Repository 实例会拒绝合法换连接；同一证据刚被用于不可伪造性保护，实例身份并不是业务事实 | 执行准入改为 Dispatch 模块私有 `WeakMap`；新连接在当前 lease/permit/revision 都匹配时可完成一次确认，错 Run、伪造对象仍拒绝，提交后重放仍由命令回执处理 |
| 新批准恰好出现在最终消费与执行准入之间 | 先前消费已返回“无批准”，执行准入再看到批准时拒绝并转 `uncertain`，虽未越权，但合法批准未在第一次需要它的动作前消费 | `admitRunExecution` 发现待消费批准时在同一最终边界调用原消费事务并重读资格；`r6-03-final-fence-approval` 让另一并发调用在窗口内耗尽、批准并验证 B 只消费一次后执行，C 只回队且无许可 |
| 旧决定绑定 Run 的 Profile 已更新，或 Task/Plan/工作区已失效 | 原等待事件和 Dispatch 仍存在，旧 pending/approved 决定继续被当作当前决定，阻塞另一 Project 中合法 Run 申请恢复；列表也只按 queued/claimed 粗略提示 | Profile、当前唯一批准 Plan、Task 归属/状态/依赖与工作区绑定现进入同一 `providerRateLimitRecoveryRunIsWaiting`；申请、批准、消费、guard 与 `canRequestRecovery` 共用它。跨 Project 对照验证旧决定不阻止新申请且旧批准返回 stale |
| 最终许可后的同步消费/准入可能跨过控制截止点 | 同步数据库工作也可能耗过 trusted clock 截止；未再次检查控制会让后续同步段按旧判断推进 | Adapter 最终恢复消费后、执行准入后以及 `setPhase('executing')` 失败时都重查/拒绝；不新增定时器或异步续租 |

另外做了三项兼容与幂等加固：内部结算身份不再包含可变的 `failureSummary`，占用键下同一调用以不同审计措辞重试仍只回放；成功结算结果补全当前 `runState`，迟到重试不下判为仍 dispatching；Scheduler/自动与手动重试都返回一致的 rate-limit 结果形状。没有发现需要新增表、持久化“在途占位”、扩大 HTTP 权限或调用真实 Provider 的根因。

自审加固运行代码提交为 `5d676e57bf4ee4351b1221ce9dff9cc738369e03`，修改 5 个文件、新增 839 行、删除 53 行；修改前后 SHA-256 记录在 `...\self-review-files.sha256`。最终证据：

1. **S46。** `npm.cmd test -- --suite=S46` 退出 0；`registered=46/selected=1/out_of_scope=45`、`passed=1/failed=0/skipped=0/not_run=0/completed=1`、`timeout=0`、`fully_successful=false`（45 套不在范围）。实际 36 条 `ok:`，stderr 0；S46 `duration_ms=843829.743`，运行器墙钟 `844334.683 ms`，npm 命令墙钟 `845416.3 ms`，低于未改动的 900000 ms。日志：`...\self-review-s46.log`；summary：`%TEMP%\minimap-test-runner\run-20261231141013291-54908-e3c95b7a\summary.json`。summary 记录起点 `05b1265` 加 5 个文件的工作区差异；随后提交内容与自审受测文件 SHA-256 完全一致。
2. **受影响跨模块。** 在提交 `5d676e5` 上执行 `npm.cmd test -- --suite=S27,S28,S29,S31` 退出 0，4/4、无失败/跳过/漏跑/超时；S27/S28/S29/S31 为 8/22/8/19 条，运行器墙钟 62,612.29 ms，命令墙钟 63,540.22 ms。summary：`%TEMP%\minimap-test-runner\run-20261231142424934-35696-a4ff52e8\summary.json`；日志：`...\self-review-related.log`。
3. **持久化演练。** 在提交 `5d676e5` 上 `npm.cmd run verify:persistence` 退出 0，1,726.525 ms；v11 恢复/完整性/外键/摘要/负向约束、v11→v12、重复迁移幂等、27 表与 v12 守卫全部通过。日志：`...\self-review-persistence.log`。
4. **最终仓外探针。** `after-3` 在首轮基线上叠加最终提交的 7 个运行时文件，重跑 E/Q 原表 22 条命令：21 条均退出 0，`final3-end-commit.log` 按架构师预设退出 1，仍正确保留未提交事实且未报告成功。其他关键日志为 `final3-expiry-exact`、`final3-release-independent/collision`、`final3-generation-independent/collision`、`final3-gen-starting/exit`、`final3-end-stop/timeout`、`final3-profile-profile`、`final3-ack-before/after/last`、`final3-ack2-fresh/after`。
5. **全量仍未执行。** 本轮只运行 S46、S27/S28/S29/S31、持久化与仓外专项，没有启动完整注册表、远端 CI 或拆批全量。阶段最终验收和正式发布所需独立全量门槛保持不变。

最终交付状态：**R6-00～04 及复验前自审加固完成；最终运行代码提交 `5d676e5` 上的 S46（36 条）、S27/S28/S29/S31、持久化演练和仓外探针全部通过。实施者自测、架构师独立复验与产品验收分开记录；停在 §6.1 等待架构师，不代勾验收，不推送、不合并，全量未执行。**

## 16. 第七次独立复验后的 R7 第七轮集中返修

### 16.1 起点、范围、受验版本与授权变化

- 起点为 R6 文档提交 `31908a0`，上一运行代码为 `5d676e5`。本批只实施 R7-00～06 以及开工前复审补充的 H 组反例，仍停在 §6.1；不恢复 §6.0/T07，不跑性能对照，不进入 §6.2/§6.3 或阶段 6，不接真实 Provider、外部 MCP、真实凭证或用户项目，不改 `frontend/a`、CI、依赖、900 秒 S46 超时或产品验收勾选。
- R7 先修正跨模块共同事实，再固化入口回归；实现范围为 [dispatch-repository.js](../server/dispatch-repository.js)、[mission-run-launcher.js](../server/mission-run-launcher.js)、[provider-rate-limit-state.js](../server/provider-rate-limit-state.js)、[repository.js](../server/repository.js)、[runtime-errors.js](../server/runtime-errors.js) 和受影响测试。Schema 保持 v12，无新表、迁移、HTTP 权限面或持久“在途占位”。
- 实现提交为 `2307fb5fb1d206bedfd1fc2fe0da9dbb4c913c6a`。首次最终全量在旧 S40-K02 断言处暴露契约冲突：受生命周期管理的缺前驱准备失败已正确关闭为 `failed/closed`，测试仍要求 `claimed` 并继续原代启动。将该用例改为同时验证关闭、失败事件、人工决定、无 Adapter 副作用和禁止原代重启后，提交 `dc6aaa799038c69cecff0f644b7b8c201daff58b` 只改动 [worktree-fourth-remediation-test.mjs](../tools/worktree-fourth-remediation-test.mjs)，没有改运行代码，作为最终全量固定版本。
- 产品负责人最初要求本批禁止全量；随后明确追加“在原有任务上再加上全量回归测试”，并主动承担运行时间。该指示覆盖本批原来的全量限制，因此本轮在最终固定版本上实际完整执行了 `npm.cmd test`，没有用专项拼成全量，也没有触发远端 CI。它仍是实施者自测，不是架构师固定版本独立复验或产品验收。

### 16.2 修前复现、正常对照与 H 组反例

仓外复审材料在 `%LOCALAPPDATA%\MinimapReviews\6.1-31908a0-review`、`6.1-31908a0-R7-design` 和 `6.1-31908a0-R7-recheck`，在修前提交上原样重跑并保留日志。脚本“观察完成”的退出 0 不等于通过；日志记录了实际失效分支。用只改变关键条件的正常操作对照，确认问题来自边界模型而不是测试环境：

| 组 | 修前实际失效 | 正常对照与不变量 |
| --- | --- | --- |
| R7-01 预算与名额 | 零额度 A 仍连续领取 5 个代际，合法的 B 被阻断；Provider-only 回队越过已耗尽硬预算 | 有额度时同一 Mission/Plan/互斥仍只允许合法 B 完成；耗尽发生在领取后时，未进入 Adapter 的执行不启动 |
| R7-02 Provider 处置 | 暂停后恢复、替换或回滚后出现多个有效批准，或已失效/temporarily blocked 的待办永久阻塞；旧筛选集合为空时旧批准会重新匹配 | 同一 revision 链只有一个当前处置；新申请、显式拒绝/取消、消费和真正的普通 clarification/Plan Approval 仍可区分完成 |
| R7-03 身份与错误摘要 | 停止、换代或首次结算 COMMIT 失败后，原观察无人继续结算；空白、1024/1025/4096 字符、冻结 Error、共享 Error 对象使限流漏账或身份碰撞 | 同一真实观察最多总计三次原结算，不重调 Adapter；不同真实调用即使共享 Error 也各有 UUID，普通失败不被猜成限流 |
| R7-04 结算责任 | 手动首次失败后交由自动/迟到路径时次数丢失或双计；换代、并发重试和停止后失败不可见 | 正常首次成功、一次恢复、并发共享重试、成功后缓存回放均只计一次并保持回执 |
| R7-05 动作入口 | 限流结算提交后仍进入凭证或 Adapter；不同微任务位置、凭证等待和最终执行准入之间可插入批准/失效 | 合法批准在第一次需要它的动作前只消费一次并允许动作完成；已进入 Adapter 后的限流只结算原周期 |
| R7-06 跨入口组合 | 一个项目恢复与另一项目申请同时耗尽最后预算；回复丢失后旧批准被独立连接重放；原代迟到回滚与换代批准相撞；`run_recovery` 缺停止证据被跳过 | 当前预算、当前处置、请求代际、观察代际和人工/自动入口共同成立时，合法工作仍完成；缺失停止证据继续阻止 |

H 组覆盖了错误代际回放、预算与 Provider 守卫优先级、批准/回队竞争、普通失败重复换代、准备服务不可用重复换代、许可后普通错误未写 uncertain、旧开发数据缺可信顺序等反例。它们与 R7-01～06 在同一边界模型中修复，没有新增测试专用旁路。

### 16.3 架构层面的共同修正

**硬预算先于名额与效果。** `checkEligibility` 在占名额前执行同一 Mission 累计预算判断；预选、手动/自动领取、动作前复核、最终许可与 Provider-only 回队共用该硬条件。Provider 守卫误拒不代表预算失效：回队事务重新核对当前持有、取消、并发、最新 Provider 状态和预算；若批准已生效、限制已解除或预算耗尽，返回重新裁决，不消费批准，也不写失真的回队。

**Provider 决定由不可变前驱链确定唯一当前处置。** 每个 exhausted revision 在既有 `human_decisions.context_json` 保存不可变 `predecessorDecisionId`；拒绝、取消、过期或暂时失去当前资格的历史项仍留在链中。`providerRateLimitDecisions` 只判断链尾，区分为当前 `pending`、链尾合法 `effective` 和仅因 Mission blocked 暂不适用的 `blocking`。显式 `cancelled` 是治理关闭，可解除 pending 阻塞但不授予重试权、不清限；自动 stale/resume 不伪造这种关闭事实。缺失可信前驱顺序的旧开发数据保守返回冲突并带 `audit_provider_rate_limit_decisions`，不任取赢家。`resumeMission` 只忽略已被共同 Provider 判断为无当前等待资格的 pending，普通 clarification、Plan Approval、`run_recovery` 与坏上下文继续阻止。

**一次真实观察只有一名结算责任持有人。** 每次进入 Adapter 前建立的进程内调用身份决定结算身份；公共命令键只负责公开回放。首次失败后，手动调用方持有原 Error 及 `retrySettlement()`；自动或等待已结束的迟到路径由原观察继续剩余有界尝试，总计最多三次，不重新读凭证或调用 Adapter。并发重试共享进行中的 Promise，成功结果缓存后只回放；持续失败以 `invocationId + sequence` 保存在有界诊断集合，`rateLimitSettlementFailures` 可读到停止、换代或到上限后的结果。公共回放另分“原请求代际”和“结算时现场代际”，因此第 1 代结果在第 2 代落库后可回放第 1 代请求，却不能让第 2 代同键冒充同一请求。

**错误输出不能改变业务身份。** `auditFailureSummary` 先按已知秘密脱敏，再按 1024 字符限长，空白回退错误码，截断后执行 `toWellFormed()`；不会因先截断后脱敏而漏密，也不会留下半个 Unicode 代理项。真实 Adapter/已分类 Error 保留受信分类；外部抛值没有 Adapter 来源时不靠消息猜成限流。结算回执放在模块私有 `WeakMap`，不向冻结 Error 或其他外部对象写属性；共享 Error 上的两个真实调用仍各有独立 UUID。

**真正动作入口同步复裁。** 控制、持有、预算和 Provider 在凭证 `inspectBinding`、Adapter preflight、凭证 `resolve`、最终执行准入与 `execute` 的实际同步入口中复核。Provider 守卫误拒绝后，对尚未执行且仍合法的动作重新读取裁决；若出现有效批准，消费一次后继续。动作已经进入 Adapter 后返回的限流只按原周期结算，不借此发新许可。`awaitControlled` 不再在操作前额外插入微任务，并以“谁实际收到交付结果”决定等待/停止责任归属。

**确定性准备失败关闭受管 Attempt。** 对受生命周期管理的 execution Attempt，缺失依赖证明、服务/凭证不可用等确定且不可重试的许可前准备失败，由 `recordPreflightFailure` 原子写成 `failed/closed`，追加 `run.preflight_failed`、失败策略评估和需要时的人工 clarification；不靠到期换代无限重试，也不再次进入 Adapter。未声明生命周期管理的旧夹具保持原 `claimed` 语义。S40-K02 因而更新旧断言；合法无依赖对照仍正常启动。

### 16.4 R7-00～06 实施与回归

| 任务 | 实现与固化证据 |
| --- | --- |
| R7-00 共同根因 | 先以预算硬条件、Provider 当前处置、真实观察责任和同步动作入口重建共享边界；修前 V/H 组日志与正常对照保留，不用局部字面值或消息猜测代替业务事实 |
| R7-01 硬预算 | 名额前预算、领取后启动前预算、Provider 回队/批准/耗尽优先级和合法 B 完成；`r7-01-budget`，并更新 S27 `budget` 及原 S46 `r3-02` 的过时零额度先占位断言，保留轻量“合法领取后、启动前耗尽”路径 |
| R7-02 唯一处置 | 跨项目链、拒绝/取消/过期/回滚/暂停恢复、旧批准消费、同键重试、新一代申请和缺顺序旧数据冲突；`r7-02-disposition` |
| R7-03 身份与失败 | 0/空白/1024/1025/4096 字符、冻结/Unicode/脱敏、共享 Error 两调用、原请求代际回放、同键异代冲突、普通 Adapter 失败、服务不可用与恢复；`r7-03-audit`，并更新 S31 的受管关闭终态断言 |
| R7-04 结算责任 | 手动首次失败交接、停止竞争、重叠观察、换代后失败可见、三次持续失败、一次恢复、成功缓存和并发重试合并；`r7-04-owner` |
| R7-05 同步入口 | 多个微任务位置的检查、Adapter 后限流、凭证等待与最终准入竞态、守卫期间批准、有效批准消费、执行/回队顺序；`r7-05-guards` |
| R7-06 跨入口组合 | 跨项目恢复/申请耗尽预算、回复丢失后旧批准重放、原代迟到结果与换代批准、`run_recovery` 缺停止证据；`r7-06-cross` |

`mission-scheduler-test.mjs` 的 S46 注册表由 36 条增加到 42 条，没有提高 900 秒超时；S27、S31、原 S46 `r3-02` 和 S40-K02 只按已接受的新业务契约调整，没有弱化拒绝后的保持事实。仓内长期回归保留旧历史失败点和新组合；仓外修前探针仍与原日志并存，不能把脚本退出 0 等同于业务通过。

### 16.5 指定回归、自主探索与层次边界

- **指定回归**是 R7-01～06 和 H 组，先复现原失败，再跑只改变关键条件的正常对照和受影响专项。修后均检查原根因在其他手动、自动、迟到、重试、恢复和跨项目入口是否共用同一判断，不以新增用例数判定完成。
- **自主探索**继续挑战“Provider guard 报错就一定不应回队”“有批准就可越过预算”“等待结束就无人对已发生效果负责”“公共幂等键就是一次真实调用”“generation 只有一个含义”“受管准备失败可以靠换代再试”等隐含前提；分别落到 `r7-01-budget`～`r7-06-cross` 和既有入口回归。没有发现需要扩大 §6.1 产品范围的第二个根因。
- **实施收口自审**从全量再次检查跨模块旧断言，确认 S40-K02 的冲突来自测试仍要求受管 Attempt 留在 `claimed`，不是 R7-03 回归；修后专项与最终全量都命中新状态、人工决定、原代禁止启动和无外部调用。首次全量 S04 的 `ENOTEMPTY` 发生在全部业务断言后，原样重跑与最终全量通过，归入测试维护事项。
- **真实行为与测试替身分列。** 使用真实隔离 SQLite/文件型 SQLite、独立连接、真实本地 Node 子进程、受控时钟和真实临时 Git/Worktree；Provider、凭证、verifier 的远程结果仍由本地替身产生。S40 等 Worktree 用例确实执行 Git 与文件效果；S46 的 Provider 限流、失败分类、迟到返回、停止和 COMMIT 故障是受控替身/故障注入，不等同真实模型或 Provider 响应。

### 16.6 专项、失败记录与用户追加的完整全量

受测运行代码提交为 `2307fb5`；测试修正后的固定运行/测试提交为 `dc6aaa7`。实现文件修前基线、提交文件 SHA-256 和仓外证据均保存在 `%LOCALAPPDATA%\MinimapReviews\6.1-R7-cli-20270101`，没有把后续文档收口当成运行代码改动。

1. **最终注册 S46（实现提交 `2307fb5`）。** `npm.cmd test -- --suite=S46` 退出 0，42/42 条 `ok:`；S46 `duration_ms=779272.332`，运行器墙钟 `779516.655 ms`，命令墙钟 `780177.610 ms`，未改 `timeout_ms=900000`。日志：证据根下 `final-s46-2307fb5.log`；summary：`%TEMP%\minimap-test-runner\run-20261231221321730-36764-92b65362\summary.json`。
2. **受影响跨模块与持久化（实现提交 `2307fb5`）。** `S19,S21,S27,S28,S29,S31` 退出 0，6/6，墙钟 `66179.219 ms`（`final-related-2307fb5.log`，summary `run-20261231221209309-58688-ba9079e9`）；`S24,S26,S30` 退出 0，3/3，墙钟 `46227.683 ms`（`final-shared-2307fb5.log`，summary `run-20261231221209302-50044-cc5c72cd`）。`npm.cmd run verify:persistence` 退出 0，`1695.333 ms`，v11 恢复/完整性/外键/摘要、v11→v12、重复迁移、27 表与 v12 guard 均通过（`final-persistence-2307fb5.log`）。
3. **S40 契约修正。** 首次最终全量 `full-regression-2307fb5.log` 为 `passed=39 failed=1 skipped=0 not_run=6`，首败 S40 K02 实测 `closed`、旧断言期望 `claimed`。保留该日志后，将仍要求原代继续启动的测试改为验证目标关闭事实；`fix2-s40-k02.log` 单例通过，`fix-s40-2307fb5.log` 为 S40 5/5、退出 0，summary `run-20261231232000689-18336-27b290c4`。S40 实际 5 项耗时 `503886.212 ms`，墙钟 `504142.093 ms`。
4. **最终固定版本的第一次完整尝试保留。** `dc6aaa7` 上第一次 `npm.cmd test` 的 `full-regression-dc6aaa7.log` 在 S04 全部业务断言后因 Windows 临时目录 `ENOTEMPTY` 退出 1；统计 `passed=3 failed=1 skipped=0 not_run=42`。`retry-s04-dc6aaa7.log` 原样重跑 S04 退出 0；没有把首次失败删去或改记为通过。
5. **最终完整全量通过（固定提交 `dc6aaa7`）。** 同一连续进程执行 `npm.cmd test`，日志为证据根下 `full-regression-dc6aaa7-final.log`，退出码 0。运行器：Windows x64 10.0.26300、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1，serial/jobs=1/peak=1；`registered=46 selected=46 out_of_scope=0 passed=46 failed=0 skipped=0 not_run=0 completed=46`，`complete_registry_run=true fully_successful=true`、`errors=none`。墙钟 `4562988.801 ms`，套件合计 `4559871.313 ms`，最慢 S39 `985985.077 ms`，S46 `782293.218 ms` 且低于未改的 900000 ms；无超时或进程中断。summary：`%TEMP%\minimap-test-runner\run-20261231232903448-33424-1570712d\summary.json`，`registry_sha256=cc621519320ba3c1d5037c10418df8c06c007a49359e69925eab36f896f875c7`（含 42 条 S46）。受测代码与测试在 `dc6aaa7` 上无未提交差异；运行器记录的脏项来自产品负责人既有清单、协作文档和指令目录，`untracked_code_file_count=0`。之后只补本实施报告与 ADR，不改运行或测试注册，不使该全量记录失效。

### 16.7 未验证项、低风险余项与交付状态

- 仍未验证真实 Provider、外部 MCP、原生 Subagent、真实凭证、Windows 之外平台、跨主机恢复和生产自动调度；生产 Adapter/verifier 的 fail-closed 装配不变。R7 的限流和故障返回由本地受控 Adapter/凭证替身产生。
- 低风险可延期项：Windows 临时目录清理偶发 `ENOTEMPTY` 在本轮 S04 再次出现，责任方为测试维护方，应在重复全量或阶段最终验收前复查 Windows 句柄/删除重试，并保留原始失败；它不是本次请求最终全量的通过替代，最终固定版本已另有完整成功记录。既有 `canRequestRecovery` 提示偏差已在 R6 统一；其余 R1～R6 可延期项不扩大为 R7 范围。
- 本批只改 R7 契约与测试修正、实施报告和 ADR；用户既有清单修改、`AGENTS.md`、未跟踪协作文档及 `docs/开发指令/` 原样保留，不属于实现或文档提交。未推送、未合并、不代勾产品验收。
- 交付状态：**R7-00～06 与 H 组已完成，运行代码 `2307fb5`、测试修正 `dc6aaa7`；实施者专项和 `dc6aaa7` 最终完整 46/46 全量均通过。实施者自测、架构师独立复验和产品验收分开记录；停在 §6.1 等待架构师在固定版本独立复验，阶段最终验收不因该自测通过而自动成立。**

## 17. 第八次独立复验后的 R8 第八轮集中返修

### 17.1 固定起点、范围与实现版本

- 本轮起点为产品负责人指定的 `b83db3da593a6fa630aaa5e6890db07aa4fc0944`。只实施 §6.1 的 R8-00～04，处理 W1 受管准备失败重复占位、W2 限流失败记录互相覆盖和 W3 同键首次/重试回放不一致；不进入 §6.2、§6.3 或阶段 6，不恢复 §6.0/T07，不跑性能对照，不触及 `frontend/a`、开发清单、AGENTS.md、协作文档或指令目录。
- 运行代码与长期回归提交为 `b5243ff199d549f70b21f2bb4ad28085f5681511`，只含 [dispatch-repository.js](../server/dispatch-repository.js)、[mission-run-launcher.js](../server/mission-run-launcher.js)、[mission-scheduler.js](../server/mission-scheduler.js) 和 [mission-scheduler-test.mjs](../tools/mission-scheduler-test.mjs)。Schema 保持 v12，无新增迁移、表、HTTP 权限面、持久在途占位或真实 Provider 调用。
- 受测内容就是后来提交到 `b5243ff` 的四文件内容；运行器在提交前启动，所以 summary 的 `commit` 字段记录起点 `b83db3d`，并以工作区差异标识受测实现。`untracked_code_file_count=0`，既有用户文档差异原样保留；提交后 `git diff b5243ff -- <四个受测文件>` 为空。实施者自测、架构师独立复验与产品验收继续分列。

### 17.2 R8-00 修前复现、正常对照与原始证据

本轮证据根为 `%LOCALAPPDATA%\Temp\Minimap-6.1-b83db3d-R8`，`before` 与 `after` 分开保存；架构师原始脚本仍保留在 `%LOCALAPPDATA%\Temp\Minimap-6.1-b83db3d-review`。以下仓外探针退出 0 只表示观察完成；通过与否按输出中的实际分支、状态和调用计数判定。

| 反例 | 起点 b83db3d 的修前命中 | 修后同一探针与正常对照 |
| --- | --- | --- |
| W1 `narrow-git` / `workspace` | A 缺 `run_tests` 时在 0、31、62、93 秒连续持有第 1～4 代 `claimed`，B 一直 queued/generation 0，失败事件与策略均为 0、Adapter 调用 0；正常工具配置 A/B 各执行一次 | A 只持第 1 代后原子关闭为 `failed/closed`，`run.preflight_failed` 与策略各 1，B 完成且 Adapter 仅执行一次。脏工作区对照仍在领取前以 `WORKTREE_NOT_CLEAN` 拒绝，A generation 保持 0、B 完成 |
| W2 `isolation` / `detached-peer` | 冻结观察外层读不到 `invocationId`，状态中的标识为 `null`；B 成功会清空 A，B 失败会覆盖 A，同 Run 同代两笔也只留一条；A 停止换代后当前视图为空且历史丢失 | 每笔真实调用三次重试复用同一 UUID，其他调用 UUID 不同；A/B 同失败保留两条各 attempts=3/terminal=true，B 成功只清 B；换代后旧代 UUID、generation=1、attempts=3 仍在历史集合，当前 `rateLimitSettlementFailure=null`，不被新代冒充 |
| W3 `winner` / `winner-solo` | 首次 COMMIT 回滚后，原句柄重试返回 `rate_limited/replayed=false`，再送同键却回放 `starting`；两个自动调度实例的结果分别为 `launch_settled` 与 `launch_rate_limited` | 原句柄重试、后续同键、并发集合和自动扫描都回放公共 `launch` 赢家：`starting`/`launch_settled`/`replayed=true`；本笔仍保留独立内部 `rate-limit-defer`，Provider 只进入一个周期事实，实际执行仍只有一次 |

修前证据位于 `before/narrow-git.log`、`before/workspace.log`、`before/isolation.log`、`before/detached-peer.log`、`before/winner.log` 和 `before/winner-solo.log`。`after/*-probe.log` 为最终提交上的同输入复测，分别用时：narrow-git 26.816 s、workspace 32.959 s、isolation 0.622 s、detached-peer 0.568 s、winner 0.471 s、winner-solo 0.470 s，退出均为 0；`after/isolation-probe.log` 中 B 同败两笔为 `4015b783-bb00-48d7-8f02-ae22463d14d4` 与 `df094a4d-e889-4058-8d99-7c18fc6df9e2`，换代 detached 为 `a24bf87b-8c4b-4cc1-a686-f18d350d7ea3`，均分别保留三次尝试。

### 17.3 R8-01～03 实现与入口归属

**R8-01　按受信来源关闭当前受管 Attempt。** [mission-run-launcher.js](../server/mission-run-launcher.js) 在每次 `launch` 调用内持有独立分类状态，只在 Launcher 自己确认不可变执行配置、凭证绑定、Adapter 能力或 Adapter 真实失败等可信边界时标记；不从错误码、消息、外部 Error 字段或调用方标志反推。缺失 `adapter.requiredTools` 与 `authorize` 拒绝都可以是 `PERMISSION_DENIED`，前者属于受管不可执行配置，后者不关闭 Attempt；非标准 Adapter 抛值由本次调用的可信边界分类，不受对象是否冻结或是否被其他调用复用影响。Dispatch 的 `recordPreflightFailure` 在写事务内重验当前 actor、claimed、generation、有效租约和未取消事实，再原子写 `failed/closed`、失败事件与策略评估；许可、取消、实际授权拒绝、控制撤销、脏工作区、暂时服务和预算不足均不覆盖当前事实。Launcher 对瞬时关闭写入最多三次复用同一命令键，提交后回复丢失只回放原结果。未受管兼容路径、许可后 `uncertain` 和原有历史用例保持不变；Scheduler 不再采信外部附带的失败来源字段。

**R8-02　失败记录按真实调用 UUID 独立保存。** Launcher 用 [provider-rate-limit-observation.js](../server/provider-rate-limit-observation.js) 的受信读取函数从私有 WeakMap 取 `invocationId`，不读取冻结外层对象属性。`detachedRateLimitSettlementFailures` 以 UUID 为键，同一原句柄与并发重试更新同一项，其他调用各自一项；成功只删除本次 UUID。三次上限后仍保留原 Run 的 UUID、generation、attempts 和 terminal 历史，`status` 的当前失败只匹配当前 generation，历史数组保留旧代；容量仍为 256，公开请求不能自报标识。

**R8-03　首次与重试成功共用公共结果选择。** Repository 提交成功后返回公开命令与内部结算事实；Launcher 的 `publicSettlementResult` 对首次成功和 `retrySettlement` 成功共用同一转换。原 Project、Mission、actor、键、Run、请求 generation 决定匹配：自己的 `rate-limit-defer` 返回本次结果，同义 `launch` 赢家回放赢家结果，异义占键保留原命令并返回本笔内部限流结果，后续同键继续拒绝。`rateLimitSettlementResults` 只传本次调用结果，不把真实观察、错误对象或公共回执混成一个判断；自动 Scheduler 消费同一结果，因此两实例竞争也归类为 `launch_settled`。

### 17.4 R8-04 跨周期组合、长期回归与自主探索

**跨周期组合。** `r8-04-cross` 让原 A/generation 1 预检在 Adapter 内等待；期间撤销控制、以原公共键完成 A 释放，重领 generation 2 并形成异义占键。随后 B 的真实限流建立 revision 1，人工批准并使 B 重新领取完成 cleared revision 2；A/generation 2 在新周期耗尽 revision 3 并获批准。最后令旧观察首次 COMMIT 回滚再恢复，旧观察只写 generation 1 的 `run.provider_rate_limit_observed`，A 仍为 generation 2/queued、版本不变，新周期 revision 3 与其有效批准保持不变，无新许可、无执行；独立连接重开只回放 UUID 内部回执。同周期对照则不释放原代、观察后正常回队并建立一次 Provider 事实。

**固化回归。** S46 新增 `r8-01-preparation`、`r8-02-isolation`、`r8-03-replay`、`r8-04-cross`，内部实际执行项由 42 增至 46；未改 900000 ms 超时、注册入口或旧断言。`r8-01` 保留真实临时 Git/Worktree 的 Plan 单名额、跨 0/2/31/62/93 秒与重建，并另测 Mission 单名额、同码不同来源、许可/取消/换代竞争、控制撤销、合法 B 完成、提交后回复丢失；`r8-02` 覆盖同 Run 同代、不同 Run、交替成功/失败、换代 detached；`r8-03` 覆盖无故障、首次 COMMIT 回滚、提交成功但回复丢失、自动双实例与同键限流 peer；`r8-04` 覆盖异义占键、跨周期完整组合与未换周期对照。

**自主探索。** 除指令反例外，本轮另挑战了三个前提：其一，同一 `Error` 对象先由 Adapter 抛出、再被 `authorize` 抛出，不应携带上次来源；最终以每次调用分类和 `r8-01-reused-error-source` 验证，Adapter 失败关闭、authorize 复用同一对象不关闭，非标准原始抛值仍按 Adapter 来源关闭。其二，同一公共键下两笔真实预检都返回限流时，先成功者为公开赢家，后一笔失败重试应回放赢家但仍保留独立内部结算；`r8-03` 的 same-key 对照核验一条 `run.rate_limited`、一条非等待观察、两个不同 UUID 和 Provider revision 1。其三，关闭 COMMIT 已成功但响应丢失时应按原键回放；`r8-01-close-reply-lost` 核验事件、策略和执行命令各一次。三者均未发现第二个需要扩大范围的产品根因。

### 17.5 最终受影响专项与证据

环境：Windows NT 10.0.26300、x64、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1、SQLite `node:sqlite`。未提高超时、未跳过或削弱断言；S46 仍为 900000 ms。

| 命令 | 退出 | 结果、耗时与日志 |
| --- | --- | --- |
| `npm.cmd test -- --suite=S46` | 0 | 运行器 `registered=46 selected=1 out_of_scope=45 passed=1 failed=0 skipped=0 not_run=0 completed=1`；S46 内部 46 条 `ok:` 全部实际执行，含 4 条 R8。S46 `duration_ms=886832.405`，运行器墙钟 887098.460 ms，npm 命令墙钟 887910.878 ms，低于未改的 900000 ms；无超时、首败或错误。`after/S46.log`；summary `%TEMP%\minimap-test-runner\run-20270101062043924-48192-0e4b0cdb\summary.json` |
| `npm.cmd test -- --suite=S21,S27,S29,S31` | 0 | 4/4、失败/跳过/漏跑/超时均 0；S21/S27/S29/S31 分别 4262.690/3102.679/2153.929/36763.542 ms，套件合计 46282.840 ms，运行器墙钟 46915.878 ms，命令墙钟 47834.220 ms。`after/related.log`；summary `%TEMP%\minimap-test-runner\run-20270101061950474-9764-a9d2b443\summary.json` |
| `node tools/worktree-fourth-remediation-test.mjs K02` | 0 | K02 1/1、failed=0、36.405 s；保留缺前驱证明服务阻断依赖写的行为。`after/K02.log` |
| `npm.cmd run verify:persistence` | 0 | 2.159 s；v11 备份恢复完整性、外键 0 违规、摘要和负向约束通过，v11→v12、重复迁移幂等、27 表、18 个 v12 guard 和 3 项负向守卫通过。`after/persistence.log` |

测试编写期 `r8-01` 的初版夹具曾因 `PLAN_CONCURRENCY_EXCEEDED`、`INVALID_MISSION`（concurrencyLimit=4）与 `PLAN_WORKSTREAM_COUNT`（4 个 workstream）退出 1；这些是夹具形状不满足既有输入约束，修正为合法 1～3 范围后才进行最终验证，不作为通过记录或产品首败。产品修前首败保存在 §17.2 的 `before` 日志；最终定向和注册专项无失败、跳过、漏跑或超时。

**未执行项：** 本轮按产品负责人明确要求只跑受影响专项，未启动、排队、委托或拆批跑完整 46 套注册表，未触发远端 CI；`S46`、四套跨模块、K02 与持久化通过不构成阶段最终验收或发布全量通过。

### 17.6 未验证面、剩余风险与交付状态

- 真实 Provider、外部 MCP、生产凭证、真实 verifier、Windows 之外平台、跨主机恢复和生产自动调度仍未验证；R8 的限流、凭证与故障结果来自本地受控替身/故障注入。真实临时 Git/Worktree、文件 SQLite、独立连接、本地 Node 子进程和事务回滚是实际行为。
- S46 最终仍低于 900 秒但余量为 13.168 秒；本轮未为测试效率修改超时或性能路径，独立复验须在固定版本上保留原限时运行。既有 Windows 临时目录清理偶发问题与 §6.0 暂停事项不纳入 R8。
- 工作区既有清单修改、`AGENTS.md`、未跟踪协作文档和 `docs/开发指令/` 均原样保留，不属于本轮提交。未推送、未合并、未代勾验收，不进入下一阶段。

交付状态：**R8-00～04 已完成；W1、W2 阻断解除，W3 回放统一，跨周期回滚与新批准隔离、自选组合、S46、S21/S27/S29/S31、K02 和持久化演练均通过。运行代码与测试提交为 `b5243ff`；全量未执行。实施者自测与架构师独立复验、产品验收分列；停在 §6.1 等待架构师独立复验。**
