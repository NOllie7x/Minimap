# Minimap v0.3 阶段 3.4–3.5 Agent Run 生命周期与重启恢复报告

**当前结论（第四次独立复验定向返修开发自测，等待独立复验）：** 第四轮起点为 `1a6d91ebd2189f66725710c31ed943c155dd47c4`。架构师确认 V 17/17、W 15/15、X 13/13 与全量 31/31 后，补充 Y01～Y09 得到 `5/9`，将 Y04～Y07 归为同一 P1：内置 `createApiAdapter` 在超时后的终态分支重建 error 时无条件写 `stopConfirmed:true`，覆盖了解码结果中的显式停止反证。返修代码提交为 `e79ffa20b04d6777aa6682856160b6caeac2889d`，修后 V、W、X、Y 分别为 17/17、15/15、13/13、9/9，完整回归保持 31/31。前三轮 `4cae1b3`、`b2443d8`、`b125ac1` 历史保留在第十一至十三节；本结论只是实施者自测，不等同于架构师独立复验或产品验收。真实 Provider、外部 MCP、原生 Subagent、生产 Adapter/verifier 和远端 Runtime 停止均未验证。

Schema 保持 v11，没有新迁移。生产 Adapter 注册表仍为空，生产独立 verifier 仍为 `null`，本轮真实模型、真实外部 MCP、原生 Subagent 和真实人工审批调用次数为 0。所有测试只使用临时数据库、临时工作区、回环 HTTP、可控 Node 子进程、测试矩阵或确定性替身。

## 一、起点、环境与代码边界

| 项目 | 实测 |
| --- | --- |
| 工作目录 / 分支 | `D:/Minimap` / `main` |
| 起点 | `e2bfca1f462fd6a6579da093842c63c9e6ef53a3` |
| 首次开发代码提交 | `b6811ce9e8a60fd1a0062c8b72fb58c2988b0d0c` |
| 首次文档提交 / 首次独立复验基线 | `3a4f99de4c4d0c02b5b21283d187b51aadf3553a` |
| 本轮返修代码提交 | `4cae1b3b24cc5d6d0db823bd92a2d1d9172fe09c` |
| 文档提交 | 本报告提交后的最终 HEAD；按约定不在仓库内自引用文档提交哈希 |
| Schema | v11；原迁移未改写 |
| 环境 | Windows / Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1` |
| 外部调用预算 | 真实 Provider 0、真实外部 MCP 0、真实原生 Subagent 0、生产执行器 0 |
| 保护项 | `AGENTS.md`、私人讨论记录和仓库内外部指令材料均未修改、暂存或提交 |

本轮新增或调整的主要生产入口：

- [`server/run-lifecycle-policy.js`](../server/run-lifecycle-policy.js)：收窄有效策略、策略摘要、失败策略和状态/命令表。
- [`server/mission-run-lifecycle-service.js`](../server/mission-run-lifecycle-service.js)：创建、绑定、领取、等待输入、完成请求、独立验证、Retry、取消和状态查询。
- [`server/dispatch-repository.js`](../server/dispatch-repository.js)：v11 Run/Dispatch 条件更新、Lease/Generation、等待、验证、取消、重试、恢复与回执。
- [`server/mission-run-launcher.js`](../server/mission-run-launcher.js)：受控上下文、只读预检、唯一许可、受租约 Adapter 调用、输入投递和迟到身份。
- [`server/mission-run-recovery.js`](../server/mission-run-recovery.js)：启动/运行期扫描、精确探测、候选分类、诊断和显式退休。
- [`server/process-tree.js`](../server/process-tree.js)：Windows ownership token 进程树观察与停止。
- [`server/windows-job-runner.js`](../server/windows-job-runner.js) 与 [`server/runtime-adapters.js`](../server/runtime-adapters.js)：Windows CLI Job Object 完整进程边界、API 超时/取消首因结算和 Adapter 结果契约。
- [`server/git-workspace-observer.js`](../server/git-workspace-observer.js)：只读 Git/Worktree 状态观察。
- [`server/index.js`](../server/index.js)：Mission Run 和恢复的最小 HTTP 接线；不安全/未授权路径失败关闭。

## 二、实际调用链与事务边界

```text
Mission 治理服务批准 Plan
→ Mission Task（ready / waiting）与 source_plan_id
→ createExecutionRun
  → 当前 Plan/Profile/章程/能力重新验证
  → buildBoundExecutionPolicy（取 Profile 与 Workstream 交集）
  → agent_runs(pending) + run.execution_policy_bound + execution_commands
→ bindWorkspace
  → resolveContainedPath + 目录存在性（事务外）
  → agent_runs 工作区绑定 + 回执
→ enqueueExecutionRun
  → checkEligibility + run_dispatches(queued) + run.queued + 回执
→ claimExecutionRun
  → 写锁内检查并发名额 + Lease generation 递增 + claimed
→ Launcher.preflight（事务外）
  → 只读资格快速检查 → Runtime/权限/预算/Subagent/工作区/凭证绑定
  → 可信 Adapter 身份与平台/模型/版本核对
→ beginRunLaunch（短写事务）
  → 再次检查可变 DB 事实 + claimed → starting
  → 只返回一次 launchGranted:true
→ Adapter.execute（事务外）
  → started / running / waiting_input / 取消 / 失败 / 退出
→ blocked/exited
→ 独立 verifier（事务外）
→ recordRunVerification（短写事务）
  → completed/closed 或 failed/closed + Artifact/事件/回执
```

显式失败/恢复分支：

```text
failed/closed + 策略允许 → retryRun → 新 Run ID、同 logical key、attempt+1
starting/running/waiting_input + 不可信停止 → blocked/uncertain + 精确 run_recovery Decision
已批准 stop/workspacePreserved 证据 → retireUncertain → failed/closed
```

进程创建、Adapter `preflight/execute`、文件系统、Git、进程探测和 verifier 均不在 SQLite 事务内。状态、Dispatch、Artifact 验证状态、Decision、事件与命令回执在短 `BEGIN IMMEDIATE` 事务中一起提交，任何一步失败一起回滚。

## 三、命令与运行记录

下列记录均为真实施工环境执行结果，不使用用例数代替 L/H/J 清单完成数。

| 运行记录 ID | 实际命令 | 环境 / 代码版本 | 退出码、真实输出摘要 |
| --- | --- | --- | --- |
| `R35-BASE-01` | `npm.cmd test` | 起点 `e2bfca1` | `0`；既有 28/28 套件通过 |
| `R35-BASE-02` | `npm.cmd run verify:persistence` | 起点 `e2bfca1` | `0`；v11→v11，20 表摘要一致，完整性 `ok`，外键违规 `0` |
| `R35-MISSION-01` | `npm.cmd run mission:governance:test` | 起点 `e2bfca1` | `0`；22 行 `ok` |
| `R35-CAPS-01` | `node tools/runtime-capabilities-test.mjs` | `b6811ce` / Node 24.18.0 | `0`；5 行 `ok` |
| `R35-LIFE-01` | `npm.cmd run run:lifecycle:test` | `b6811ce` | `0`；8 行 `ok`，L01～L12 定向与回归 |
| `R35-REC-01` | `npm.cmd run run:recovery:test` | `b6811ce` / Windows | `0`；6 行 `ok`，含真实三层进程树与临时 Git 仓库 |
| `R35-JOINT-01` | `npm.cmd run run:joint:test` | `b6811ce` / Windows | `0`；10 行 `ok`，含真实本地 Node 进程、HTTP、故障注入和独立连接屏障 |
| `R35-TEST-01` | `npm.cmd test` | `b6811ce` / Windows | `0`；注册 31 组，31/31 实际完成 |
| `R35-PERSIST-01` | `npm.cmd run verify:persistence` | `b6811ce` / 交付前 | `0`；`source/restored_schema_version=11`、`digests_match=true`、`integrity=ok`、`foreign_key_violations=0`、20 表计数完整、负向约束 `ok` |
| `R35-MATRIX-01` | `npm.cmd run runtime:matrix -- --json` | `b6811ce` | `0`；3 条目录行 × 16 能力；Codex 两个版本仅 `mcp_config=supported`，其余能力保持 `unknown` 或接口说明 |
| `R35-MATRIX-02` | `npm.cmd run runtime:matrix` | `b6811ce` | `0`；可视化输出与 JSON 一致 |
| `R35-GIT-01` | `git diff --check` | 交付工作区 | `0`；仅有 Git LF/CRLF 提示，无 whitespace 错误 |
| `R35-GIT-02` | `git diff --check e2bfca1..b6811ce` | 代码提交区间 | `0`；24 个代码/测试文件，`8573 insertions, 34 deletions` |
| `R35-GIT-03` | `git diff --cached --check` | 文档提交前 | `0`；仅 LF/CRLF 提示，无 whitespace 错误；暂存 5 个文档文件、`412 insertions, 21 deletions` |

本轮仍执行但没有单独计为 L/H/J 的回归：`runtime:adapter:test`、`runtime:subagent:test`、`runtime:security:test`、`runtime:joint:test`、`mission:governance:test`、`dispatch-consistency-test.mjs`、`execution-repository-test.mjs`、`data-layer-acceptance-test.mjs`。安全套件明确记录：本机策略拒绝创建 Windows 文件 symlink，但 Junction 越界已实际覆盖；未降低断言或跳过套件。

## 四、L01～L12 逐项证据

| 编号 | 状态 | 入口文件与函数 | 测试文件和用例 | 前置事实 | 预期 | 实际值或错误码 | 数据库及外部副作用计数 | 命令记录 ID | 残余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L01 | 通过 | `run-lifecycle-policy.js: RUN_LIFECYCLE_COMMANDS`；`dispatch-repository.js: change/command/cancelRunLifecycle/beginRunLaunch/confirmRunStarted/recordRunExit/recordRunVerification` | `run-lifecycle-test`: command matrix、normal Attempt、illegal edges；`dispatch-consistency-test` | 已批准 Plan、真实 Mission Task、v11 Run/Dispatch | 合法边唯一提交；越级、逆转和错误配对拒绝 | `pending→completed` 等无入口；终态再取消为 `RUN_ALREADY_TERMINAL`；`starting` 不能确认取消，返回 `CANCEL_CONFIRMATION_REQUIRES_RECOVERY` | 拒绝路径 0 新 Run/Dispatch/事件/回执；合法边各一次 | `R35-LIFE-01` | 本批命令表不是数据库枚举；生产 Adapter 仍空 |
| L02 | 通过 | `mission-run-launcher.js: status`；`mission-run-lifecycle-service.js: status` | `run-lifecycle-test`: normal Attempt/post-restart query；`run-recovery-test`: startup scan | 持久化 Run/Event/Artifact/Lease | 重启且无内存 active 映射后仍从 DB 得出正确状态 | 验证前 `blocked/exited`、verification `pending`；验证后 `completed/closed`、`activeInvocation=false`、exitCode 0 | 重启不新增 Run/Dispatch；查询只读 | `R35-LIFE-01`、`R35-JOINT-01` | 前端/SSE 不在本批；状态查询本身不替代 Supervisor 长驻循环 |
| L03 | 通过 | `dispatch-repository.js: requestRunCompletion`；`adapter-contract.js`；`execution-repository.js` Worker 保留事件 | `run-lifecycle-test`: nested-forgery、completion conflict；`run-joint`: forged authority | 活动 `running` Run、有效 Lease | 完成请求可幂等重传，不能宣布成功；嵌套伪造只存为普通 worker 事件 | 同 `completionId` 异内容返回 `RUN_COMPLETION_CONFLICT`；嵌套 `passed:true/source:server` 后 Run 仍 `running`、verification `passed=false`；保留事件写入被拒 | 成功完成请求 1 事件；冲突/伪造拒绝不增 Event/Receipt；本批 Adapter 物理调用 0 | `R35-LIFE-01`、`R35-JOINT-01` | 真实 Provider 私有载荷翻译未做行为实验 |
| L04 | 通过 | `mission-run-lifecycle-service.js: verifyRun/normalizeVerifierResult`；`dispatch-repository.js: recordRunVerification` | `run-lifecycle-test`: normal、missing/tampered、API null exit；`run-joint`: production verifier、throwing verifier、old Attempt/other Task artifact | `blocked/exited`，可信 `executor.exited` 与当前 Attempt Artifact | 仅完整证据进入 `completed/closed`；缺证据失败关闭 | 零退出仍 `blocked`；缺/篡改/旧 Attempt/其他 Task 产物为 failed 或不通过；调用方 `passed:true` 无效；生产返回 `RUN_VERIFIER_UNAVAILABLE`(503) | 成功验证 1 Run 终态、1 verified 事件、1 verify 回执；拒绝 0 成功事件/回执 | `R35-LIFE-01`、`R35-JOINT-01` | 生产无独立 verifier；真实 Runtime 验收证据未接 |
| L05 | 通过 | `dispatch-repository.js: beginRunInputWait/beginRunInputDelivery/confirmRunInputDelivery`；`mission-run-launcher.js: requestInput/deliverInput/acknowledgeInput` | `run-lifecycle-test`: waiting_input、other blocker、foreign decision、replay；`run-joint`: restart waiting/session unavailable | 运行中 Lease 有效；绑定 Run/Attempt/generation 的 clarification | 等待保留名额；仅已批准、归属匹配的输入在原会话确认一次后恢复 | 普通事件返回 `RUN_NOT_ACTIVE`；错误/外国 Decision 返回 `RUN_INPUT_SESSION_UNAVAILABLE`；未解阻塞返回 `RUN_INPUT_BLOCKED`；重复投递键失败，重复 requestKey 返回 `RUN_INPUT_REQUEST_REPLAYED` | 1 输入 Decision、1 delivery-request、1 delivered；回答原文在 Event/Receipt 中出现 0 次；重启实例投递 0 次 | `R35-LIFE-01`、`R35-JOINT-01` | 只支持可暂停 Adapter 协议；真实 Runtime 输入通道未接 |
| L06 | 通过 | `mission-run-lifecycle-service.js: retryRun`；`dispatch-repository.js: createPreparedExecutionRun/retryFailedRun` | `run-lifecycle-test`: retry bounded Attempt；`run-joint`: concurrent retry、old artifact isolation | 上一 Attempt `failed/closed`；当前批准 Plan/Profile 与 retry 策略 | 新 Attempt 仅一个，旧日志/Artifact 保留且不复用 | 第 1 次 Retry 得 Attempt 2；同键重放返原回执；异键并发一方成功、一方 `RUN_RETRY_ALREADY_CREATED`；普通创建二次 Attempt 为 `RUN_RETRY_REQUIRED` | 物理执行 1 次；成功后恰有 1 个新 Run/策略事件/Retry 回执；并发保存者 1 | `R35-LIFE-01`、`R35-JOINT-01` | 自动调度未启用；Retry 需管理者显式命令 |
| L07 | 通过 | `dispatch-repository.js: bindRunRuntimeIdentity/confirmRunStarted/bindRunLogReference`；`mission-run-launcher.js: onStarted/status` | `run-lifecycle-test`: late identity、API null exit、restart；`runtime-adapter-test`: CLI/API | `starting` 或 `running` Attempt、代际一致 | PID/Session 可后到但不能覆盖冲突身份；无 PID/退出码保持 null | 先绑定 Session/PID 后确认启动仍保留；异 Session 为 `RUN_SESSION_IDENTITY_CONFLICT`；API 无退出码保持 null；重启读出原 PID/Session/LogRef | 冲突无更新；正常身份各 1 事件和回执 | `R35-LIFE-01`、`R35-CAPS-01` | OS PID 不能单独证明进程实例；恢复另用探测身份 |
| L08 | 通过 | `dispatch-repository.js: claimRunLease/renewRunLease/releaseRunLease/recoverExpiredRunLeases`；Launcher preflight/begin 双重资格检查 | `run-lifecycle-test`: stale Profile、lease boundary、exact now；`run-recovery-test`: claim active/expired；`run-joint`: concurrent claim | 已入队、generation、严格 UTC 到期时间 | `now >= expiresAt` 失效；旧 generation 不能续租/启动；无许可过期只可回队 | 过期精确时刻扫描回队；同人再领 generation 2/3；旧 generation 启动为 `RUN_LEASE_NOT_HELD`；Profile 变化在 Adapter preflight 前为 `RUN_PROFILE_CHANGED` | 过期回队 0 新 Attempt/0 外部调用；并发最后一名额只产生 1 claimed | `R35-LIFE-01`、`R35-REC-01`、`R35-JOINT-01` | 长运行 Worker 必须主动续租；长驻 Supervisor 属阶段 5 |
| L09 | 通过 | `run-lifecycle-policy.js: assessFailurePolicy`；`dispatch-repository.js: recordFailurePolicy/retryFailedRun` | `run-lifecycle-test`: failure strategy matrix、retry limit；`run-joint`: retryable race | 已固化执行策略、失败分类、用量、预算与副作用模式 | 按策略给出 retry/人工处理；不自动终止 Mission | `retry_then_block` 可 Retry；`fail_fast`/`block_on_failure`/副作用未知/预算耗尽/上限均阻止自动重试并建 clarification；Mission 保持 `running` | 超限不再调用外部；1 个失败策略事件；人工决定至多 1 个 | `R35-LIFE-01`、`R35-JOINT-01` | Mission 全局预算编排与自动替换 Agent 属后续阶段 |
| L10 | 通过 | `mission-run-lifecycle-service.js: cancelRun`；`dispatch-repository.js: cancelRunLifecycle/requestRunCancellation/confirmRunCancellation`；Launcher signal | `run-lifecycle-test`: pending/queued/claimed/running/waiting/starting/unconfirmed/double cancel；`runtime-adapter-test` CLI cancel；`run-recovery-test` H07 | 对应状态、版本、generation、Lease owner | 先请求、后发信号、再据真实停止确认；未确认不伪造 cancelled | pending/queued/claimed 原子关闭；running/waiting 只有确认才 cancelled；`starting` 取消进入 recovery；忽略中断为 `blocked/uncertain` | 拒绝取消 0 信号/0 新 Run；一次取消 1 signal、1 cancel.requested、最多 1 confirmed；无外部重复 | `R35-LIFE-01`、`R35-REC-01` | Windows 三层树使用测试进程；真实生产 Adapter 未接 |
| L11 | 通过 | `dispatch-repository.js` 取消/失败/退休不清工作区；`mission-run-recovery.js` 观测、`git-workspace-observer.js` | `run-lifecycle-test`: retained file；`run-recovery-test` H08: retry/cancel/uncertain/restart | 临时工作区与真实 dirty/untracked Git 文件 | 保留工作区路径、branch、文件内容与脱敏引用 | 取消前后文件文本/SHA-256 相同；Git dirty/untracked 在 Retry、取消、uncertain 与重启后摘要一致 | 文件删除/reset/checkout/clean/stash 次数 0；日志引用保留 | `R35-LIFE-01`、`R35-REC-01` | 阶段 4 才实现 Worktree 清理策略 |
| L12 | 通过 | `dispatch-repository.js: cancelRunLifecycle/confirmRunCancellation/markUncertainRow`；Launcher `signalCancellation` | `run-lifecycle-test`: cancel-unconfirmed、double cancel；`run-joint`: exact expiry + late worker | 可忽略中断 Adapter / 会话失联 | 持久 cancel_requested，未确认则 uncertain；重放不重复信号 | 忽略中断结果 `blocked/uncertain`、`cancellation.requested=true/confirmed=false`；manager 清理迟到结果后仍 uncertain；同 generation 第二取消 `reused=true, signalSent=false` | 外部执行 1 次；1 cancel.requested；确认事件 0；迟到事件不能改终态 | `R35-LIFE-01`、`R35-JOINT-01` | 真实 Runtime 是否支持中断当前为 unknown，不自动恢复 |

## 五、H01～H08 逐项证据

| 编号 | 状态 | 入口文件与函数 | 测试文件和用例 | 前置事实 | 预期 | 实际值或错误码 | 数据库及外部副作用计数 | 命令记录 ID | 残余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| H01 | 通过 | `mission-run-recovery.js: baseClassification/recoverOnStartup/scanPages`；`dispatch-repository.js: recoverDispatchesOnStartup/listRunRecoveryRecords` | `run-recovery-test`: classificationAndStartupScanCase | 文件库中预置各合法非终态/终态记录 | 启动扫描全部关键类别；不 spawn；有效租约不抢占 | pending/unmanaged、queued、claimed active/expired、starting active/expired、running、waiting、uncertain、exited、closed 均分类；过期无许可 claimed 才回队 | 启动 `startedProcesses=0`；仅安全回队/uncertain 产生状态变化；有效 Lease 无变化 | `R35-REC-01` | 扫描是页式遍历，不是生产常驻 Supervisor |
| H02 | 通过 | `mission-run-recovery.js: inspectProbe/resumeCapabilityAllowed/observe` | `run-recovery-test`: exact candidate、wrong identity、capability unknown、workspace accepted false | 持久 Run、Session、runtime matrix、精确 probe | 只给“可恢复候选”，不自动重连/启动；unknown 能力拒绝 | 精确匹配且 `supports_resume=supported` 才是 `recoverable_session_candidate`；unknown 为 `RESUME_CAPABILITY_UNKNOWN`；候选后 Run 仍 `running` | 候选 0 状态写入、0 新 Attempt、0 spawn；只写 1 观察事件 | `R35-REC-01` | 真实 Session 重新附着协议尚未实现 |
| H03 | 通过 | `mission-run-recovery.js: scanMission/recoverOnStartup`；`dispatch-repository.js: recoverExpiredRunLeases` | `run-recovery-test`: independent-connection concurrent case；`run-joint`: launch/retry race | 独立 SQLite 连接全部 ready 后统一放行 | 启动/扫描/恢复不重复许可、决定或执行 | 两连接扫描仅 1 次 mutation；1 uncertain、1 run_recovery Decision、1 recovery event、仍 1 Run；启动总是 0 spawn | 外部启动 0；新 Attempt 0；恢复 Decision/event 各 1 | `R35-REC-01`、`R35-JOINT-01` | 不宣称支持多服务端实例共享 SQLite |
| H04 | 通过 | `mission-run-recovery.js: normalizeProbe/inspectProbe/observe/inspectWorkspace`；`security-policy.js: resolveContainedPath` | `run-recovery-test`: wrong host/run/session、missing instance、stale、no-resume、PID/instance drift、workspace digest/accepted drift | 持久 host/session/attempt/generation/workspace | PID 复用、缺实例、错 Session、陈旧或工作区漂移均不接管 | 缺 `instanceId`/错误身份为 `PROBE_IDENTITY_MISMATCH`；漂移为 `PROBE_INSTANCE_DRIFT`；工作区不接受为 `WORKSPACE_NOT_REPOSITORY_ROOT` 或 `WORKSPACE_SNAPSHOT_DRIFT` | 所有拒绝 0 状态变化/0 spawn；只留脱敏摘要 | `R35-REC-01` | 真实进程探测提供者需后续实现并证明实例身份 |
| H05 | 通过 | `mission-run-recovery.js: diagnose`；`git-workspace-observer.js: inspect` | `run-recovery-test`: diagnosticsCase，含 managed root、孤儿目录、孤儿进程、缺失/不可读根 | 仅服务端显式 `managedRoots` 与 Mission 包含路径 | 生成可复查诊断并去重，不自动处理 | 输出 manual/workspace_missing/orphan_workspace/process/orphan_lease 等类别、confidence、recommendedAction、autoHandlingAllowed=false；二次扫描数量不增 | 自动删除/清理 0；诊断事件幂等；扫描 limit 有界 | `R35-REC-01` | 诊断根为空时不扫描用户目录；生产需显式配置 |
| H06 | 通过 | `mission-run-recovery.js: retireUncertain`；`dispatch-repository.js: markUncertainRow/retireUncertainRun` | `run-recovery-test`: recovery-retire；`run-joint`: decision insert rollback | uncertain + 绑定 Run/generation 的 pending `run_recovery` Decision | 未核实、过期、错 Run、普通 Decision 不解冻；精确批准和显式 retire 才关闭 | 未批准 `RECOVERY_NOT_CONFIRMED`；Decision 写失败回滚为原 `starting`；批准 stop/workspacePreserved 后 retire 为 `failed/closed`，重放原回执 | 未批准 0 状态变化；批准后 1 closed、1 retired event/回执；重放 0 新增 | `R35-REC-01`、`R35-JOINT-01` | 人工证据质量仍由受权人员负责；没有自动清理 |
| H07 | 通过 | `process-tree.js: inspectOwnedProcesses/terminateOwnedProcesses/sameProcessIdentity`；fixture `run-process-tree-fixture.mjs` | `run-recovery-test`: windowsProcessTreeCase；本机 Windows 实际执行 | 独立父/子/孙 Node 进程、随机 ownership token、无关三层进程 | 确认整树停止；只影响匹配实例，不影响无关进程 | 观察 3 个进程；停止后 `confirmed=true`、`remaining=0`；无关 3 个进程仍全存活；PID/CreationDate 身份比较正确 | 终止匹配树 3/3；无关终止 0；二次确认使用再次枚举而非退出码 | `R35-REC-01` | 生产 Adapter 为空，该工具尚未绑定真实 Provider 进程；必须继续使用实例证据 |
| H08 | 通过 | `git-workspace-observer.js: createGitWorkspaceObserver/inspect` | `run-recovery-test`: gitWorkspaceCase；临时真实 Git 仓库 | 临时 repo/worktree、clean/dirty/untracked、branch/HEAD/base drift、删除路径、非 Git 目录 | 区分状态；保留 dirty/untracked；不执行写命令 | clean/dirty/untracked/分支漂移/HEAD 漂移/缺 base/路径不存在/非仓库均按稳定 reason；Retry/取消/uncertain/重启后文件内容与 snapshotDigest 一致 | Git reset/checkout/clean/stash/hook 调用 0；文件删除 0 | `R35-REC-01` | 只读观察不是阶段 4 Worktree Manager；真实仓库的 Git 配置隔离仍需架构复核 |

## 六、J01～J10 联合检查

| 编号 | 状态 | 实际链路/注入点 | 关键实测 | 命令记录 ID | 剩余条件 |
| --- | --- | --- | --- | --- | --- |
| J01 | 通过 | 正式 3.3 批准 A→B；A ready/B waiting；真实本地 Node 子进程写 Artifact；退出后重开数据库验证 | 批准时 0 Run；A 物理启动恰好 1 次；零退出仍 `blocked/exited`；验证前 `pending`；独立验证后才该 Run `completed/closed`；B 无 Run/许可；Mission 仍 `running` | `R35-JOINT-01` | 使用本地 Node 测试 Adapter，不是生产 Runtime |
| J02 | 通过 | Worker 伪造创建、跨 Mission 上下文、Profile 变化、其他 Worker 取消、空生产注册表、HTTP 畸形字段、旧 Mission Task 租约、历史治理/Adapter 套件 | 均为稳定领域错误，执行/Adapter/preflight 计数 0；空注册表 `ADAPTER_UNAVAILABLE`；旧 Task 路由 `MISSION_RUN_REQUIRED`；计划/目录/依赖漂移由 `mission:governance:test`、`runtime:joint:test` 与 `run:joint:test` 合并证明 | `R35-JOINT-01`、`R35-TEST-01` | 生产无真实 Adapter；目录真实行为证据继续保持 unknown |
| J03 | 通过 | 独立 worker_threads 连接全部 ready 后统一放行：最后 1 个名额、同 Run 两启动键、同失败 Run 两 Retry 键；两连接恢复扫描 | 最后一次名额 1 胜 1 `MISSION_CONCURRENCY_LIMIT`；启动 1 胜 1 `RUN_LEASE_NOT_HELD`、外部调用文件 1 行；Retry 1 胜 1 `RUN_RETRY_ALREADY_CREATED`、只有 1 个 Attempt 2；恢复 Decision/event 各 1 | `R35-JOINT-01`、`R35-REC-01` | 是单 SQLite 多连接并发，不宣称多实例生产部署 |
| J04 | 通过 | 等待中输入先审批但新实例无活动会话；输入投递后加入另一 pending Decision；取消、逾期等待、精确到期、迟到 Abort；外国 Decision 回答 | 新实例投递 0 次并 `RUN_INPUT_SESSION_UNAVAILABLE`；其他 pending 阻止确认 `RUN_INPUT_BLOCKED`，解除后恰确认一次；取消只生成 1 confirmed；等待 Lease 精确到期为 uncertain；迟到结果保持 unknown，不改成成功 | `R35-LIFE-01`、`R35-JOINT-01` | 真实 Runtime 输入协议与会话重新附着未验证 |
| J05 | 通过 | 缺产物、篡改摘要、调用方 `passed:true`、verifier 抛错、生产无 verifier、API 无 PID/exitCode、旧 Attempt 或其他 Task 产物 | 所有缺证/错证保持 blocked 或明确 failed；成功仅有 1 verified 事件/回执；旧 Attempt 与其他 Task Artifact 都不满足当前验证；重启查询一致 | `R35-LIFE-01`、`R35-JOINT-01` | 生产独立 verifier 当前不可用，属有意的失败关闭 |
| J06 | 通过 | enqueue 事件注入；preflight 前拒绝；许可事务前/内重检；同键重放；启动后异常与 uncertain；真实本地 Node 退出后关闭/重开数据库；验证写故障 | enqueue 失败全回滚，同键重试 1 次提交；Profile 变化 preflight/execute 0 次；同 launch 键重放 `launchGranted=false`；进程退出后重开仍 blocked/exited；许可后无证据不重发、不重开 | `R35-JOINT-01`、`R35-TEST-01` | 真实网络响应丢失/真实 Provider 启动时序仍待真实实验 |
| J07 | 通过 | 排队/领取/运行/等待/starting 取消；取消不同键重复；自然退出；忽略中断；超时/不可观测；Windows 三层树与无关进程 | pending/queued/claimed 安全关闭；starting 不可直关；running/waiting 未确认进入 uncertain；重复取消 1 请求/1 信号；三层树停止确认且无关 3 进程存活；文件保留 | `R35-LIFE-01`、`R35-REC-01` | 真实 Provider 的内部子 Agent 级联暂无行为证据 |
| J08 | 通过 | 可控时钟到期前/恰好/到期后；重复扫描/重启；无派发、active/expired、orphan、PID/instance 漂移；dirty Git | 到期前不处置，`now == expiresAt` 即过期；安全回队不建 Attempt；uncertain 仅 1 决定；启动 0 spawn；诊断去重；dirty/untracked 摘要保持 | `R35-REC-01`、`R35-JOINT-01` | 真实同 Session 恢复仍为候选，不自动执行 |
| J09 | 通过 | 分别注入 agent state、run event、Artifact 验证、run_recovery Decision、execution_command receipt 和 Deferred FK COMMIT 失败 | 每次失败后状态、事件、Artifact、Decision、回执快照与失败前完全一致；去掉故障后同一 key 重试恰成功一次；Commit 失败由真实 deferred FK 触发 | `R35-JOINT-01` | verifier 是只读检查；若未来接入有副作用的外部验证器仍需持久任务设计 |
| J10 | 通过 | 全部原套件、v11 持久化、Runtime 矩阵、错误分类、旧 Task/MCP/安全与兼容回归 | `npm.cmd test` 实际注册 31/31；原 28 组保留；v11 摘要、完整性、外键通过；矩阵 3×16；生产注册表为空 | `R35-TEST-01`、`R35-PERSIST-01`、`R35-MATRIX-01` | 真实 Runtime、Worktree Manager、Scheduler、SSE/前端不在本批 |

## 七、故障注入、Windows 与 Git 实测

1. **事务故障：** `run-lifecycle-joint-test.mjs` 在临时库创建一次性触发器，分别让 `agent_runs` 终态更新、`run.verified` 事件、Artifact 验证、`run_recovery` Decision 插入和 `execution_commands` 回执失败，并用 deferred foreign key 让 `COMMIT` 失败。每一点后核对完整业务快照不变，再删除故障重试；最终只有一组终态、事件、Artifact 验证和回执。
2. **真实本地进程：** 测试用 `child_process.spawn(process.execPath, ...)` 启动无 shell、固定工作目录、最小环境的 Node 子进程，实际写文件、报告 PID、退出 0、登记 Artifact；关闭数据库并重开后验证仍须人工/可信 verifier。物理启动调用计数保持 1。
3. **Windows 进程树：** 本机 Windows 真实运行父、子、孙三层 Node 夹具及另一组无关三层夹具。停止后再次枚举 ownership token 集合；匹配树 0 剩余、无关树 3 个仍存活，没有按进程名或裸 PID 批杀。
4. **Git：** 临时仓库分别验证 clean、tracked 修改、untracked、branch/HEAD/base drift、不可用路径和非 Git 目录。重启、Retry、取消和 uncertain 后 dirty 与 untracked 字节摘要未变；观察器不执行 reset/checkout/clean/stash 或 hook。
5. **凭证脱敏：** 复用并执行 `runtime-security-test`，DPAPI 引用、嵌套伪字段、错误、子进程环境、DB/Event/Workspace/日志均用唯一假密钥标记检查，失败不打印密钥原文。

## 八、工程自审与问题修复

本节是同一实施者自审，不是独立第三方验收。

| 严重度 | 发现 / 复现证据 | 修复结果 | 回归 |
| --- | --- | --- | --- |
| P0 | `{...trustedMissionContext, role:'owner'}` 可复制原来可枚举的私有 Symbol，保留受信标记同时改角色。两个受信上下文构造器都有相同模式。 | `createTrustedMissionRunContext` 与 `createTrustedMissionContext` 改为不可枚举、不可写、不可配置 Symbol；对象展开后 `PERMISSION_DENIED`。 | `spread-context-forgery`、`forged-context-create` |
| P1 | Worker 角色可根据已知 generation 取消其他 Worker 持有的 claimed/running Run，并可能向本进程 active invocation 发 Abort。 | 取消命令新增 lease-owner 约束；Worker 只能取消自己的活动 Lease，manager/admin 保留管理取消；`signalCancellation` 二次核对 holder。 | `other-worker-cancel`；`wrong Worker cancel` 0 事件/0 状态变化 |
| P1 | 恢复候选只检查 probe 的 Run/Attempt/generation/Session，未要求非空 instanceId，也未要求工作区 `accepted=true`；PID 复用或无根仓库可能被建议为可附着。 | probe 必须带实例 ID；工作区必须 available 且 accepted；Git 检查仓库根并验证 base commit 存在；工作区在观察前经 Mission 根 `resolveContainedPath`。 | `missing-instance`、`WORKSPACE_NOT_REPOSITORY_ROOT`、`BASE_COMMIT_MISSING`、H04/H08 |
| P1 | `confirmRunStarted` 直接用 null 覆盖先前绑定 PID/Session；确认输入只检查目标 Decision，没有再次检查其他 pending 阻塞。 | 启动确认只补空身份并拒绝冲突；输入确认重读 Decision 上下文并再次检查同 Run pending，否则 `RUN_INPUT_BLOCKED`。 | `late-identity-start`、`other-run-blocker` |
| P1 | 新生命周期错误码未进入统一 taxonomy，HTTP 畸形命令从 500 泄漏；生产 verifier 缺失状态不固定。 | 新增稳定 category/retryable/status；非法命令 400、输入/状态冲突 409、verifier 不可用 503；所有错误详情继续脱敏。 | `lifecycle error taxonomy`、HTTP forged request 400 |
| P1 | Profile 在 claim 后、Adapter preflight 前变化时，旧实现会先调用可信 Adapter preflight 再到事务内拒绝，产生不必要外部边界调用。 | Launcher 增加事务外只读资格快速检查，`beginRunLaunch` 写锁内再次验证同一规则。 | `RUN_PROFILE_CHANGED`，preflight/execute 均为 0 |
| P2 | 同一取消不同幂等键会新增重复 `run.cancel.requested`，且第二次 signal 返回值可能声称已发送。 | 已请求的同 generation 取消返回 `reused=true`；只有首次真实 Abort 返回 `signalSent=true`。 | `duplicate-cancel-2`、1 请求/1 信号 |
| P2 | 相同 completionId 异内容会落到通用 `EVENT_ID_CONFLICT`；历史输入投递事件损坏会抛原始 JSON 错误；进程树输出缓冲每次按块截断但无总上限。 | 完成冲突映射 `RUN_COMPLETION_CONFLICT`；损坏输入/恢复证据映射稳定领域错误；进程树 stdout/stderr 设总字节上限。 | 完成冲突、输入等待、恢复回归 |

### 额外组合反例（未由指令逐字列出）

1. **受信对象展开提升角色：** 通过 `{...trusted, role:'owner'}` 验证私有标记不会随枚举复制；修复前为 P0，修复后 `PERMISSION_DENIED`。证据：`run-lifecycle-joint-test`、`mission-governance-test`。
2. **不同幂等键重复取消：** 慢 Adapter 阻止立即退出，首次取消返回 `signalSent=true`，第二键返回 `reused=true/signalSent=false`，只留 1 个 cancel.requested，Abort 次数 1。证据：`run-lifecycle-test`。
3. **普通事件嵌套伪造服务端结果：** 在 `run.progress.payload` 放入 `source:'server'`、`runState:'completed'` 和 `verification.passed:true`；持久事件存在，但生命周期查询仍为 `running`、verification 未通过。证据：`run-lifecycle-test`。
4. **绑定到其他 Run/无 Run 的已批准回答：** 批准一个不属于当前 Run 的 Decision 并尝试投递；当前会话不能匹配 waiter，返回 `RUN_INPUT_SESSION_UNAVAILABLE`，delivery/Event/状态变化均为 0。证据：`run-lifecycle-test`。
5. **Git base commit 不存在：** 分支/HEAD/文件都有效但 `baseCommit` 不在仓库；观察器返回 `BASE_COMMIT_MISSING`、`accepted=false`，不把“有仓库”误报为“基线完整”。证据：`run-recovery-test`。

## 九、兼容、恢复与未验证边界

### 已保留兼容

- 旧 Profile v2、v10 `agent_runs/artifacts/human_decisions`、v11 `run_dispatches/execution_commands` 与旧单 Task/Worker 路径继续通过原有套件；
- 旧计划审批、Mission 治理、Runtime Adapter/Subagent/安全与 MCP 回归全部保留，没有删除、跳过或弱化旧断言；
- 同步历史夹具用 `lifecycleManaged:false` 表达非新服务绑定，真实服务只写 `lifecycleManaged:true` 并拒绝 v2.1 历史证据启动新 execution Run；
- `verify:persistence` 保持 v11→v11；未新增或改写迁移，也没有关闭约束或触发器。

### 仍需真实实验或后续阶段

- 真实 Provider 的认证、限流、模型不可用、价格、Token 和墙钟预算执行；建议在单独批准后使用最小模型、单任务、短超时、硬上限、停止条件和临时库清理，当前调用额度为 0；
- 真实 Runtime Session 关闭/重开后的同实例身份探测与安全重新附着；须证明稳定实例 ID、resume 协议、workspace/base commit、无重复 spawn 和人工停止证据；
- 真实原生 Subagent 的上下文隔离、共享文件系统、事件归属、父子取消、预算回收和迟到结果；在能力矩阵仍为 unknown 前不得生产开启；
- 真实外部 MCP 的 Mission Run 授权全链路与工具输出敏感信息；当前只验证了本地 MCP/HTTP 门禁和隔离测试服务；
- 阶段 4：Git Worktree Manager、分支创建/清理和完整隔离；阶段 5：自动 Scheduler、长驻 Run Supervisor、全局预算编排；阶段 8：真实 Worker 接线。本轮均未越过边界。

## 十、交接与复验入口

复验者可直接按以下顺序运行：

```powershell
node tools/runtime-capabilities-test.mjs
npm.cmd run run:lifecycle:test
npm.cmd run run:recovery:test
npm.cmd run run:joint:test
npm.cmd run mission:governance:test
npm.cmd test
npm.cmd run verify:persistence
npm.cmd run runtime:matrix -- --json
git diff --check e2bfca1..b6811ce
```

关键复核点：`server/mission-run-lifecycle-service.js` 的任务/策略重验、`server/dispatch-repository.js` 的状态与事务、`mission-run-launcher.js` 的一次许可与事务外边界、`mission-run-recovery.js` 的候选/退休分类、`run-lifecycle-joint-test.mjs` 的同步屏障和故障注入。独立复核应优先尝试测试未覆盖的入口绕过、真实 Runtime 身份歧义和故障后的重复副作用，而不是只复查本轮自测通过数。

## 十一、首次独立复验与 A～E 定向返修

本节保留上一节的首次开发自测历史，并单独记录首席架构师首次独立复验发现与本轮返修自测；不能把两者合并为独立验收。

### 11.1 基线与外部定向脚本

- 独立复验区间：`e2bfca1..3a4f99d`，首次开发代码 `b6811ce`。
- 返修起点：`3a4f99de4c4d0c02b5b21283d187b51aadf353a`。
- 返修代码提交：`4cae1b3b24cc5d6d0db823bd92a2d1d9172fe09c`。
- 外部脚本：`C:\Users\olive\.codex\visualizations\2026\12\27\01a2b56f-8980-78b3-9a45-bd29a931790e\R35-independent-v1.mjs`，SHA-256 `74E178E230F16151EAFEA10B9D21EE28AEC0ADB5BED219C9825060568B368FB5`，与指令一致；脚本在仓库外且未修改。
- 修前：`node <audit>` 退出码 1，`{cases:17, failed:12}`。
- 修后：同一命令退出码 0，`{cases:17, failed:0}`。

### 11.2 A～E 结论

| 分组 | 状态 | 根因修复 | 仓内证据 | 残余 |
| --- | --- | --- | --- | --- |
| A 受信上下文身份 | 通过（返修自测） | 两个上下文工厂改为模块私有 `WeakSet`；`requireTrusted` 在字段读取前验证精确对象身份 | `run-lifecycle-joint`: forged spread/inherited/descriptor/Proxy、wrong action、normal manager、HTTP 映射；`mission-governance-test` 同步覆盖 | 进程内对象契约，不声称 HTTP 能传对象原型 |
| B 取消权限与截止 | 通过（返修自测） | pending Worker 拒绝、manager 允许；claimed Worker 必须 holder 且 `now < expiresAt`；旧 `cancelClaimedRun` 同 fence；HTTP 拒绝审计 | `run-lifecycle-joint`: pending HTTP writer/manager、before/equal/after、wrong holder、reclaim generation、scan/cancel race、manager expired、replay；`run-lifecycle-test`: 重复取消 | 管理角色保留其既有取消流程；恢复仍以持久租约与决定为准 |
| C 产物登记与验证 | 通过（返修自测） | Adapter/HTTP/MCP 使用 Workstream 有效策略；`create_artifact` + 写范围 + Mission root 真实包含 + `relative_path`；仓储事务二次核对；路径型产物只按规范 `storageRef` 唯一匹配；验收唯一、无矛盾 | `run-lifecycle-joint`: V01～V06、display alias、outside、no tool、no write、opaque ref、workspace Junction replacement、logical compatibility、case/slash、两个候选、改名/重复/相反 failureReason、修复后同键重试、审计失败不放行；HTTP narrowed policy；`runtime-security-test` MCP | OS “检查后替换”仍非 OS 沙箱；Stage 4 Worktree Manager 后补物理隔离 |
| D API 超时/取消 | 通过（返修自测） | 首次 timeout/cancel 原因锁定；通知窗口只判 unknown，不推断远端停止；迟到普通成功/拒绝不改变结算；显式 trusted terminal decoder 才能 failed 收口 | `runtime-adapter-test`: 忽略信号、迟到成功、迟到拒绝、迟到 cancelled 洗白、cancel/timeout 两顺序、可信截断失败、及时成功、onStarted 间隙、重启查询 | 真实 Provider 的远端停止/取消协议尚未接线 |
| E Windows 实际停止 | 通过（返修自测） | `createCliAdapter` 用 suspended→Job Object→resume 建立完整边界；`TerminateJobObject` 后查询 ActiveProcesses=0；区分 `stopped-confirmed`/`exited-confirmed`；helper 丢失无证据走 unknown | `run-recovery-test`: 真实 Launcher→CLI→三层 Node→SQLite 取消、已确认超时、启动确认失败、Job helper 句柄丢失、自然退出、无关进程存活、心跳停止、重启；`runtime-adapter-test`: 输出超限 | 真实 Provider 外部进程/子 Agent 级联仍需真实 Adapter 行为实验；Job Object 的 OS 兜底不等同停止证据 |

### 11.3 V01～V17 修前 / 修后逐项结果

| 编号 | `3a4f99d` 修前 | `4cae1b3` 修后 | 入口与仓内回归 | 数据库 / 外部副作用与残余 |
| --- | --- | --- | --- | --- |
| V01 | 通过：completed，Artifact 1 | 通过：completed，Artifact 1 | `createWorkerArtifact` 有效策略 + `recordRunVerification` 规范路径；`artifactAuthorizationAndVerificationCase` | Run 1、Artifact 1、verified 事件 1；正常正例保留 |
| V02 | 通过：篡改后 failed | 通过：篡改后 failed | `deterministicVerifier` 实际摘要 + 仓储 Evidence 绑定 | 无 run.verified；无成功回执 |
| V03 | 失败：实际 `src/a/other.txt`、显示名冒充 `src/a/output.txt` 仍 completed，Artifact 1 | 通过：failed，Artifact 1 仍指向真实 other path，不满足 path requirement | `resolveRequiredArtifact` 路径型只读 `storageRef`；`artifactAuthorizationAndVerificationCase` alias 场景 | 0 成功事件；显示名不再替代路径 |
| V04 | 失败：范围外路径 Artifact 1 且 completed | 通过：`PERMISSION_DENIED`，Artifact 0、Run failed | Launcher/HTTP/MCP 以收窄 write scope；仓储事务复核；C junction 反例 | 0 artifact.created、1 独立拒绝审计、0 物理外部调用 |
| V05 | 失败：同测试同时 passed/failed 仍 completed | 通过：`RUN_ACCEPTANCE_EVIDENCE_CONFLICT`，Run blocked、Artifact 1 | `acceptanceEvidenceProblem` 在归一化与仓储双检；duplicate/renamed/contradiction 用例 | 0 run.verified、0 success verify receipt、0 部分 Artifact verified |
| V06 | 失败：workstream 无 `create_artifact` 仍登记 Artifact 1/completed | 通过：`PERMISSION_DENIED`，Artifact 0、Run failed | 有效策略 tools 交集；launcher context 与 `workerWrite` 双检；C noTool 用例 | 0 artifact.created、1 拒绝审计、0 Adapter `createArtifact` 写入 |
| V07 | 通过：manager 取消 pending | 通过：cancelled/closed | `cancelRunLifecycle` manager 分支；HTTP pending manager 正例 | 1 cancel event、1 receipt；Run 1 |
| V08 | 失败：worker 取消 pending 成功 | 通过：`PERMISSION_DENIED`，Run 仍 pending，0 Dispatch/Receipt/信号 | pendingManagerOnly + HTTP writer 拒绝；B 仓内用例 | 状态/版本/Dispatch/事件/回执均不变；只有独立审计 |
| V09 | 通过：普通展开被拒，0 Run | 通过：`PERMISSION_DENIED`，0 Run | WeakSet；`forged-context` spread | 0 Run、0 receipt、0 Adapter |
| V10 | 失败：原型继承/覆盖字段创建 1 Run | 通过：`PERMISSION_DENIED`，0 Run | WeakSet；`forged-context` `Object.create` | 0 Run、0 receipt、0 Adapter |
| V11 | 失败：Properties/descriptor 复制创建 1 Run | 通过：`PERMISSION_DENIED`，0 Run | WeakSet；属性描述符克隆 | 0 Run、0 receipt、0 Adapter |
| V12 | 失败：1s 到点即 failed/closed，传输未结束 | 通过：blocked/uncertain，`RUN_TIMEOUT`，名额保留，recovery Decision 1 | `createApiAdapter` 原因锁定 + Launcher uncertain；API 忽略/晚结果用例 | 外部调用 1，ExecutionCommand launch 1，Run 1；迟到结果不改状态 |
| V13 | 失败：超时 25ms 后普通成功被当 blocked/exited | 通过：blocked/uncertain、`RUN_TIMEOUT`，非正常待验收 | 同 V12；输入结果明确不可信为停止证据 | 无 executor.exited，无成功回执；Decision 1 |
| V14 | 通过：15ms 正常返回 blocked/exited | 通过：同上 | API timely success 仓内回归 | 外部调用 1；不误判 timeout |
| V15 | 失败：claimed 在 `now == expiresAt` 被取消 | 通过：`RUN_LEASE_NOT_HELD`，仍 dispatching/claimed，不释放名额 | 取消 Worker strict `now <`；`run-lifecycle-test`、joint 三时点/旧低层 fence | Run/Dispatch/版本/事件/回执/信号均不变 |
| V16 | 失败：cancel 返回 cancelled/closed，confirmed true，根退出后孙进程仍写心跳 | 通过：cancel 请求后 Job 终止全部三层，cancelled/closed、confirmed true、心跳停止、无关进程存活 | `createCliAdapter` Job Object + `run-recovery-test` 真实 Launcher→CLI→Node 树 | 外部调用 1；心跳长度前后稳定；工作区保留；`stopped-confirmed` |
| V17 | 失败：timeout 后 failed/closed，但孙进程继续心跳 | 通过：Job 边界确认整树停止后 failed/closed、`RUN_TIMEOUT`、confirmed=false（无取消确认），心跳停止 | 同上 + 重启数据库查询 | timeout 只产生 1 failure-policy clarification；0 run_recovery，0 重复 launch |

### 11.4 返修命令记录

| 运行记录 ID | 实际命令 | 代码 / 环境 | 退出码与真实输出摘要 |
| --- | --- | --- | --- |
| `R35-R1-AUDIT-BEFORE` | `node R35-independent-v1.mjs` | `3a4f99d` / Windows / Node 24.18.0 | `1`；外部脚本 `cases:17, failed:12` |
| `R35-R1-AUDIT-AFTER` | 同一外部脚本（未修改） | `4cae1b3` / Windows | `0`；`cases:17, failed:0` |
| `R35-R1-LIFE` | `npm.cmd run run:lifecycle:test` | `4cae1b3` | `0`；8 行 `ok` |
| `R35-R1-ADAPTER` | `npm.cmd run runtime:adapter:test` | `4cae1b3` | `0`；5 行 `ok`（CLI Job Object、API timeout/cancel/late、失败关闭） |
| `R35-R1-REC` | `npm.cmd run run:recovery:test` | `4cae1b3` / Windows | `0`；7 行 `ok`（H07 独立 token 树 + Launcher→CLI Job 端到端） |
| `R35-R1-JOINT` | `npm.cmd run run:joint:test` | `4cae1b3` | `0`；14 行 `ok`（V07-V11/V15、V01-V06、HTTP narrowed policy、额外交叉反例） |
| `R35-R1-SEC` | `npm.cmd run runtime:security:test` | `4cae1b3` | `0`；6 行 `ok` + 宿主文件 symlink 限制声明；Junction 已覆盖 |
| `R35-R1-GOV` | `npm.cmd run mission:governance:test` | `4cae1b3` | `0`；22 行 `ok` |
| `R35-R1-TEST` | `npm.cmd test` | `4cae1b3` / 代码冻结后 | `0`；31/31 注册套件实际完成 |
| `R35-R1-PERSIST` | `npm.cmd run verify:persistence` | `4cae1b3` | `0`；v11→v11，20 表摘要一致，`integrity=ok`，外键违规 0，`digests_match=true` |
| `R35-R1-MATRIX` | `npm.cmd run runtime:matrix -- --json` | `4cae1b3` | `0`；3×16；两个 Codex 版本均只有 `mcp_config=supported` |
| `R35-R1-CAPS` | `node tools/runtime-capabilities-test.mjs` | `4cae1b3` | `0`；5 行 `ok` |
| `R35-R1-GIT-CODE` | `git diff --check 3a4f99d..4cae1b3` | 返修代码区间 | `0`；16 文件，`2793 insertions, 213 deletions` |

### 11.5 返修仓内回归与额外反例

新增或扩展的仓内用例：

- `tools/run-lifecycle-joint-test.mjs`：V09～V11 的身份副本/Proxy、pending manager-only/claimed 严格截止/重入代际/扫描竞态、V01～V06 产物路径与策略、opaque_ref、workspace Junction replacement、display-name 与规范路径、两个候选、验收重排/改名/重复/相反理由、修复后同键重试、审计记录失败仍拒绝、HTTP 读到的有效策略与拒绝审计。
- `tools/runtime-adapter-test.mjs`：API 忽略中断、超时后成功、超时后拒绝、超时后自称 cancelled、取消/超时先后两顺序、确认失败与普通成功、`onStarted` 间隙 abort、超时未知后重启查询、CLI 输出超限。
- `tools/run-recovery-test.mjs`：真实 `Launcher → createCliAdapter → Windows Job Object → 三层 Node → SQLite` 取消/超时/启动确认失败/helper 丢句柄/自然退出/无关进程/重启。
- `tools/run-lifecycle-test.mjs`：等待输入期间产物写入拒绝和现有状态转换回归。

额外跨模块反例（不在指令逐字列举）：

1. **审计写入失败不能变成放行：** 在 `security.permission_denied` 插入处注入失败，越权产物仍返回 `PERMISSION_DENIED`、Artifact=0、无 `artifact.created`，拒绝不被审计失败吞掉。
2. **角色降级后的旧取消键不能复用：** manager 成功取消 pending 后，同 actor 降为 worker 用同 key 重放得到 `IDEMPOTENCY_KEY_CONFLICT`，事件/回执/状态不增。
3. **超时后的传输自称 cancelled：** API timeout 先发生，迟到 decode 返回 `processStatus=cancelled` 仍保留 `RUN_TIMEOUT` + uncertain，`cancellation.confirmed=false`，不能洗成用户取消。
4. **等待中的产物写入：** `waiting_input` 期间 Adapter 先写真实文件再登记 Artifact 被 `PERMISSION_DENIED`，不产生 Artifact；恢复后普通产物登记仍需有效租约。
5. **workspace root 被 Junction 替换：** 产物真实路径在 Mission 根之外时，即使相对路径在 Workstream 写范围内，也返回 `PATH_OUTSIDE_WORKSPACE` 且 Artifact=0。

### 11.6 返修自审问题与修复

| 严重度 | 发现 | 修复 / 证据 |
| --- | --- | --- |
| P0 | 初版 WeakSet 改动不完整时，Symbol 虽不可枚举仍可沿原型链/描述符复制；Proxy 可伪装受信对象 | 两个上下文工厂统一为私有 `WeakSet`，所有字段读取前精确身份检查；联合测试覆盖 spread/inherited/descriptors/Proxy |
| P1 | 取消等待前的 pending Worker 可越权；claimed 在精确到期仍可被 Worker 取消 | manager-only pending 与租约 holder/截止双条件；HTTP 与旧低层 fence 同步；拒绝路径无状态/事件/回执变化 |
| P1 | 产物只检查代码路径存在，未复用最终有效策略；显示 `name` 能冒充路径；同一验收重复结果可被 `.some()` 放过；`opaque_ref` 可绕过路径范围 | 有效策略 + 工具/写范围/真实根包含 + 仓储二次检查；路径型必需产物按规范 `storageRef` 唯一匹配；验收唯一性/相反 `failureReason` 双检；契约拒绝 opaque_ref |
| P1 | API timeout 后晚到成功被当正常退出，超时未知却落 failed；取消与超时无唯一首因 | 首因锁定；未确认结果 unknown/uncertain；显式 terminal decoder 才 failed；取消/超时两顺序与迟到结果回归 |
| P1 | Windows `taskkill /T` 让脱离父链的孙进程逃逸，根退出被误报整树停止 | 在目标运行前建立非 breakaway Job Object；Job 活跃数归零才确认；丢 helper/结果缺失保持 unknown；自然退出区分 `exited-confirmed` |
| P2 | 审计失败路径可能抛异常覆盖原拒绝；Job helper 输出/临时目录清理不足 | 拒绝优先保留原错误、审计异常吞掉且不放行；helper stdout/stderr 结果文件限界、临时编译目录清理；测试覆盖 |

### 11.7 返修后未解决条件

- 外部脚本 17/17 只证明已知反例回归，不等于 Runtime 真实行为验证；
- 生产 Adapter 仍为空、生产独立 verifier 仍为 `null`；
- 真实 Windows provider 进程树、真实 Session 重连、真实外部 MCP、真实原生 Subagent 均未在本轮调用；
- 普通文件 symlink 因宿主策略不可创建，安全套件以 Junction 覆盖；两者验收边界继续分开；
- 阶段 4 Worktree Manager、阶段 5 Scheduler/Run Supervisor、阶段 8 真实 Worker/Provider 接线仍从本报告之后开始。

## 十二、第二次独立复验与 F、G 定向返修

### 12.1 基线、边界与外部证据

- 第二次复验基线：`979868134630af2ffb040fb0d01c95907b2675ff`；本章代码提交：`b2443d8b6837a69fb50a43150b7f9bfe008de7fa`；文档提交为本报告提交后的最终 HEAD，不在文档内自引用。
- 环境：Windows / Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1`。
- Schema 保持 v11，没有新迁移；生产 Adapter 注册表仍为空，生产 verifier 仍为 `null`，真实 Provider、外部 MCP、原生 Subagent 和真实执行器调用均为 0。
- `R35-independent-v1.mjs` SHA-256 `74E178E230F16151EAFEA10B9D21EE28AEC0ADB5BED219C9825060568B368FB5`，修前 `17/17`，修后 `17/17`，未修改脚本。
- `R35-independent-v2.mjs` SHA-256 `D97392CD20CE703A0DF2F116AB29CBFFC39F815717D8C1D3DFE6328976E68738`，修前 `6/15`（9 项失败，退出码 1），修后 `15/15`（失败 0，退出码 0），未修改脚本。
- 本章将 F、G 分成两段：F 只统一 Adapter 最终结果、退出事实和恢复链；G 只补验证前工作区/产物归属、回调后复核及最终事务证据基线。没有重做 A～E，没有进入阶段 4。

### 12.2 F：统一可信执行结果与退出事实

实现入口：

- `server/run-lifecycle-policy.js: exitEvidenceConforms/classifyAdapterOutcome`：所有内置、可注入和计数 Adapter 的结果统一经过一个服务端 disposition。`started/running/unknown` 只能是中间事实，调用返回但缺少停止证据时进入 `uncertain`；`crashed/timed_out/failed` 的别名只有在启动已确认且失败终止证据明确时才进入 `failed`；`failed_to_start` 与已确认启动冲突时保守核实；`exited` 必须无信号并符合执行器契约，API 保留 `exitCode:null`，CLI 缺整数退出码时保守核实。
- `server/mission-run-launcher.js: markUncertain/launch`：只有 `record_exit` disposition 才写 `recordRunExit`；非终态、退出证据缺失、启动证据冲突或取消未确认走 `markRunUncertain`，保留 Runtime Session、PID、事件、用量和日志引用，不产生 `executor.exited`，不自动重试，不释放 `uncertain` 名额。
- 已明确失败终止的 `crashed/timed_out` 和带错误结论的 `exited` 走 `recordFailedRun`；明确非零退出依据既有策略关闭为 `failed/closed`；取消继续经过可信停止确认。首因和已有错误详情不被后到状态覆盖，`stopConfirmed:true` 等证据保持。
- 现有错误码保持稳定：非终态/冲突为 `EXECUTION_UNCERTAIN`，崩溃 `RUNTIME_CRASHED`，超时 `RUN_TIMEOUT`，非零进程退出由仓储记录 `EXECUTOR_EXIT`，认证等已有分类原样保留。

### 12.3 G：验证前归属、回调后复核与事务基线

实现入口：

- 新增 `server/run-verification-evidence.js`。验证前从数据库重建当前 Mission、Task、Workstream、Run/Attempt/generation、受信退出事件、当前 Artifact 和有效执行策略；复用 `repository.getRunExecutionPolicy()` 的 Workstream 收窄权限，不用 Profile 全量权限。
- `observeBoundRoot` 要求 Mission 根与 Run 工作区存在、是目录、词法路径与当前 `realpath` 一致，且不得被根链接/Junction 替换；可写 Run 不能直接复用 Mission 根。Mission 根经 `resolveContainedPath` 仍必须位于原绑定边界。
- `observeArtifact/inspectParents` 只接受当前 Attempt 的受管 `relative_path`：先验证规范路径和收窄写范围，再核对解析真实路径等于规范词法目标；拒绝父目录 Junction、失效链接、越界目标、目录/非普通文件替代、兄弟目录重定向。缺失文件不被先读成合法内容，拟通过时仍必须重新证明存在且摘要匹配。旧 `opaque_ref` 不按文件路径读取，保持历史可读。
- `captureVerificationFiles/digestFile` 读取前建立根目录、父目录、文件 `dev/ino/mode/size/mtime/ctime` 和流式 SHA-256 基线；64 KiB 分块，逐文件/合计读取预算各 1 GiB，超过预算只能失败关闭，不整文件读入内存，也不无限读取。
- `reconfirmPassedVerificationWorkspace` 只对拟返回 `passed` 的结果执行：再次重建根和全部产物，比较根身份、父目录身份、文件身份和实际摘要；工作区换名/替换、回调期间文件改写或同路径新目录均以 `RUN_VERIFICATION_WORKSPACE_INVALID` 或 `RUN_VERIFICATION_ARTIFACT_MISMATCH` 拒绝，Run 保持 `blocked/exited` 可重试。
- `server/mission-run-lifecycle-service.js: verifyRun` 在调用 verifier 前拒绝非 `pending` Artifact、策略失效和归属不明路径；验证后只有拟通过结果才复核文件；最终交给原 `recordRunVerification` 事务，而不是先写成功再检查。
- `server/dispatch-repository.js: recordRunVerification` 新增服务端 `verificationBaseline`，在同一个 `BEGIN IMMEDIATE` 事务内比对 Run ID/版本/状态、Attempt、generation、Dispatch、退出事件及持久 Artifact 集合摘要；回调期间新增 Artifact、验证状态变化或退出基线漂移返回 `RUN_VERIFICATION_EVIDENCE_INVALID`。Artifact 条件更新、状态、事件与回执仍一起提交或一起回滚。
- 已验证的稳定错误码仍沿用现有 taxonomy：`RUN_VERIFICATION_WORKSPACE_INVALID`、`RUN_VERIFICATION_ARTIFACT_MISMATCH`、`RUN_VERIFICATION_EVIDENCE_INVALID`；没有把拒绝伪装为成功或底层 SQLite 错误。

残余限制：文件系统检查在 SQLite 写事务外，最终数据库基线复核在事务内，两者之间仍存在跨文件系统与数据库提交的 TOCTOU 窗口；本实现通过回调后即时复核和事务内 DB 重检缩小窗口，但不宣称跨系统原子或 OS 沙箱。阶段 4 Worktree Manager 仍需在创建绑定时固化更强的目录/分支身份。Mission/Worktree 根或任意路径链接当前严格拒绝，未证明归属时不自动放行。

### 12.4 W01～W15 修前 / 修后逐项结果

| 编号 | `9798681` 修前 | `b2443d8` 修后 | 入口与仓内回归 | 数据库 / 副作用 / 残余 |
| --- | --- | --- | --- | --- |
| W01 | 通过：API `exited`、无 OS 码仍 `blocked/exited`，1 条退出事件 | 通过；API `exitCode:null` 保留 | `classifyAdapterOutcome`；`run-lifecycle-joint: F`、`run-lifecycle-test: api-null-exit` | Run 1、退出事件 1、验证回执 0；无物理启动 |
| W02 | 失败：`started` 被当正常待验收退出 | `blocked/uncertain`，`EXECUTION_UNCERTAIN`，0 条退出事件，1 个恢复决定，名额保留 | `markUncertain` + `classifyAdapterOutcome`；F 表驱动 | Adapter 调用 1、启动许可 1；重放/重启不增加调用 |
| W03 | 失败：`running` 被当正常待验收退出 | 同 W02 | 同上；F 表驱动 | 0 `executor.exited`、0 `run.verified`、0 verify 回执 |
| W04 | 失败：`crashed` 归一化后无 error，仍进待验收 | `failed/closed`，`RUNTIME_CRASHED`，存在失败退出事件 | 同一统一判定；F 表驱动 | Adapter 调用 1；不进入恢复或自动重试 |
| W05 | 失败：`timed_out` 无 error 被当正常退出 | `failed/closed`，`RUN_TIMEOUT` | 同一统一判定；F 表驱动、`runtime-adapter-test` | 超时首因保留，已确认失败终止才关闭 |
| W06 | 失败：API `failed`→`crashed` 后仍被当正常退出 | `failed/closed`，`RUNTIME_CRASHED` | 同一统一判定；F 表驱动 | 调用 1、成功事件 0 |
| W07 | 通过：`unknown→blocked/uncertain` | 保持，0 条退出事件，恢复决定 1 | 同一统一判定；F 表驱动 | 不释放名额，不自动启动 |
| W08 | 失败：`running` 后 `verifyRun` 仍生成 `run.verified` 并完成 1 Artifact | `verifyRun` 报 `RUN_NOT_AWAITING_VERIFICATION`，verifier 调用 0，Artifact 保持 pending，Run `blocked/uncertain` | Launcher 状态分支 + `verifyRun` 前置状态；F W08 用例 | verified 事件 0、verify 回执 0、任务无提前完成 |
| W09 | 通过：正常 API 退出、Artifact 摘要匹配、完成一次 | 保持：`completed/closed`，verifier 1 次、`run.verified` 1 | G 正常链和成功重放用例 | 1 Artifact verified；成功后再改目录，同键重放仍返回原回执且 verifier 不再调用 |
| W10 | 失败：产物目录被 Junction 指向 Worktree 外兄弟目录后仍 `completed` | `RUN_VERIFICATION_ARTIFACT_MISMATCH`，verifier 调用 0，Run `blocked/exited`，Artifact pending | `observeArtifact` 的真实路径/写范围检查；G W10 常规 verifier 用例 | Junction 只删链接自身，兄弟目标不沿链接清理；verified 0、verify 回执 0 |
| W11 | 失败：整工作区改名后故障注入 verifier 仍完成 | `RUN_VERIFICATION_WORKSPACE_INVALID`，verifier 调用 0，Run 保持 `blocked/exited` | `observeBoundRoot`；G W11 故障注入 verifier 用例 | 服务端负面事实优先，verified 事件 0、Artifact verified 0 |
| W12 | 通过：登记前目录转 Junction，登记返回 `PATH_OUTSIDE_WORKSPACE`，Artifact 0 | 保持；后续验证因必需产物缺失不完成 | `mission-run-access` + G W12 注册前重定向用例 | Artifact 0；不新增成功事件或启动许可 |
| W13 | 失败：verifier 读完文件后工作区被改名，旧结果仍 `completed` | `RUN_VERIFICATION_WORKSPACE_INVALID`，verifier 调用 1 后失败关闭，Run `blocked/exited`，Artifact pending | `reconfirmPassedVerificationWorkspace`；G W13 回调改名用例 | 0 `run.verified`、0 verify 回执、0 部分 Artifact verified |
| W14 | 通过：Windows CLI 参数逐字符一致，退出 0 | 保持：`blocked/exited`、exit 0、无模型调用 | `createCliAdapter` + `run-process` 既有/外部脚本 | 本地 Node 测试进程，参数含中文/空格/引号/尾反斜杠 |
| W15 | 通过：CLI 退出 23，`failed/closed` | 保持：exit 23，`failed/closed`、`RUNTIME_CRASHED` | 同上 | 非零退出不作为验收通过，不自动重试 |

### 12.5 新增仓内回归与额外跨模块反例

1. `tools/run-lifecycle-joint-test.mjs: adapterOutcomeAndExitEvidenceCase`：用同一套真实 Launcher、仓储和 SQLite 表驱动 15 组结果；覆盖 W01～W09、`running+exitCode:0`、非终态带 `AUTH_FAILED`、`exited+error`、明确非零退出、CLI 缺退出码、`failed_to_start` 与已启动冲突、并发上限为 1 时 `uncertain` 仍占用最后名额、同键重放和重启后零额外调用。
2. `tools/run-lifecycle-joint-test.mjs: verificationWorkspaceEvidenceCase`：覆盖 W10/W11/W13/W09；新增验证前产物内容篡改/缺失/被目录替代且 verifier 伪造通过、整根替换到同路径新目录、同路径重建同名目录、回调期间文件内容改变、路径改指 Worktree 内但超出本 Workstream 写范围的目录、回调期间直接插入新 Artifact 触发事务基线拒绝、成功提交后改名重放同一回执。
3. 跨模块负向组合：正常/故障 verifier 均不能覆盖服务端目录缺失；回调期间文件系统变化不能产生 `completed` 或部分 verified；目录移动只清理测试创建的 Junction 链接。正向 W09 和既有 J01 保持真实服务命令链，未直接设置 Mission 状态、预插目标任务或注入 `valid`。

### 12.6 第二次返修命令记录

| 运行记录 ID | 实际命令 | 代码 / 环境 | 退出码与真实输出摘要 |
| --- | --- | --- | --- |
| `R35-R2-AUDIT-V1` | `node R35-independent-v1.mjs` | `b2443d8` / Windows / Node 24.18.0 | `0`；`{cases:17, failed:0}` |
| `R35-R2-AUDIT-V2` | `node R35-independent-v2.mjs` | `b2443d8` / Windows | `0`；`{cases:15, failed:0}`（修前同脚本 `1`，`{cases:15, failed:9}`） |
| `R35-R2-LIFE` | `npm.cmd run run:lifecycle:test` | `b2443d8` | `0`；8 行 `ok` |
| `R35-R2-ADAPTER` | `npm.cmd run runtime:adapter:test` | `b2443d8` | `0`；5 行 `ok` |
| `R35-R2-REC` | `npm.cmd run run:recovery:test` | `b2443d8` / Windows | `0`；7 行 `ok` |
| `R35-R2-JOINT` | `npm.cmd run run:joint:test` | `b2443d8` | `0`；16 行 `ok`（新增 F/G 两行） |
| `R35-R2-SEC` | `npm.cmd run runtime:security:test` | `b2443d8` | `0`；6 行 `ok`；宿主策略拒绝文件 symlink，Junction 已覆盖 |
| `R35-R2-GOV` | `npm.cmd run mission:governance:test` | `b2443d8` | `0`；22 行 `ok` |
| `R35-R2-TEST` | `npm.cmd test` | `b2443d8` / 代码冻结后 | `0`；注册 31 组，31/31 实际完成 |
| `R35-R2-PERSIST` | `npm.cmd run verify:persistence` | `b2443d8` | `0`；v11→v11、20 表摘要一致、`integrity=ok`、外键违规 0 |
| `R35-R2-MATRIX` | `npm.cmd run runtime:matrix -- --json` | `b2443d8` | `0`；3 条目录行 × 16 能力，未扩大真实能力结论 |
| `R35-R2-CAPS` | `node tools/runtime-capabilities-test.mjs` | `b2443d8` | `0`；5 行 `ok` |
| `R35-R2-GIT-CODE` | `git diff --check 9798681..b2443d8` | 交付代码区间 | `0`；8 文件，`1530 insertions, 42 deletions`，无空白错误 |
| `R35-R2-GIT-DIFF` | `git diff --check` | 文档提交前工作区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |
| `R35-R2-GIT-CACHED` | `git diff --cached --check` | 文档暂存区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |

### 12.7 实施者技术自审

| 严重度 | 发现 | 结论 / 修复 |
| --- | --- | --- |
| P0 | 未发现可绕过的执行或成功提交路径 | 本次自审结论为实施者自审，不替代独立复验 |
| P1 | 所有 Adapter 返回值落入默认 `recordRunExit`，非终态、无 error 的 `crashed/timed_out/failed` 被误报为待验收 | 统一 `classifyAdapterOutcome` disposition；`started/running/unknown`、冲突和退出证据不完整均保持 uncertain，只有明确退出/失败才写终态 |
| P1 | 验证器可读到被 Junction 重定向的产物，或在工作区改名/文件变化后提交旧成功证据 | 验证前严格重建根、父目录、文件和写范围；回调后对拟通过结果重新计算身份/摘要；失败保持 blocked/exited |
| P1 | 工作区检查与数据库写事务之间可能被并发改写 Artifact/Run | 把 Run 版本、Attempt、generation、退出事件、Artifact 集合摘要作为最终事务基线；不把外部 verifier 或文件 I/O 放入 SQLite 写事务 |
| P2 | 统一错误重建时一度覆盖了 Adapter 已报告的 `stopConfirmed:true` | 调整为保留已有可信详情，现有输出超限/Job 超时回归通过 |
| P2 | 旧 API 无退出码正例夹具仍使用 CLI 身份，统一契约后暴露夹具身份不一致 | 将 `api-null-exit` 改为 API 身份；CLI 缺退出码新增保守拒绝回归，旧断言未削弱 |
| P2 | Mission/Worktree 根以上的可重定向链接没有可持久化基线，Mac 系统父目录链接与 Windows 可重定向父链接无法区分 | 选择失败关闭：词法路径必须等于当前真实路径；后续 Worktree Manager 固化更强根身份后再按显式规则扩展 |

### 12.8 交接收敛条件与未验证项

- 当前只完成 3.4＋3.5 第二次独立复验的 F、G 返修与本地工程自测，停在 3.5，等待首席架构师复验；不宣称独立验收或产品验收通过。
- 生产 Adapter 继续为空、生产 verifier 继续不可用，真实 Provider 认证/限流/超时/预算、真实外部 MCP、真实原生 Subagent、真实远端取消/停止、真实 Session 重连均未执行。
- 文件系统校验与数据库提交之间仍有剩余 TOCTOU 窗口；后续如需跨系统强一致，必须由阶段 4/5 的工作区身份和 Supervisor 设计明确持久绑定、锁和恢复语义。
- Windows 文件 symlink 仍受宿主策略限制；Junction、根改名、目录替换和回调竞态均已实际覆盖。Stage 4 Worktree Manager、Stage 5 Scheduler/Run Supervisor、Stage 8 真实 Worker 接线不因本轮自测自动启用。

## 十三、第三次独立复验与 H、I 定向返修

### 13.1 基线与外部脚本

- 第三次复验基线：`d19b07115de0a3154e4c91803b7125f2311c23a8`；代码提交：`b125ac1d9bf1985a6097363248c9310766abffa0`；文档提交为本报告提交后的最终 HEAD。
- 环境：Windows / Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1`；Schema 保持 v11，无新迁移。
- `R35-independent-v1.mjs` SHA-256 `74E178E230F16151EAFEA10B9D21EE28AEC0ADB5BED219C9825060568B368FB5`：修后 `17/17`，退出码 0。
- `R35-independent-v2.mjs` SHA-256 `D97392CD20CE703A0DF2F116AB29CBFFC39F815717D8C1D3DFE6328976E68738`：修后 `15/15`，退出码 0。
- `R35-independent-v3.mjs` SHA-256 `B72A20050AC980CDEF4C653A83ABD3C0C39D579B4FAF22064D8EC07AF7AE48F6`：修前 `7/13`（6 项失败，退出码 1），修后 `13/13`（失败 0，退出码 0）。
- H、I 仅是返修分组名，不改变原 L01～L12/H01～H08/J01～J10 清单计数；生产 Adapter 仍为空、生产 verifier 仍为 `null`，未启动阶段 4。

### 13.2 H：统一执行证据、持久化与响应

实现入口：

- `server/run-lifecycle-policy.js: classifyAdapterOutcome`：显式 `stopConfirmed:false` 现在优先于 `timed_out/crashed/exited` 的表面终态；缺省 `stopConfirmed` 不再被合成为 false，W05 的无反证失败保持可用，X04 的已确认停止和 X05 的未确认停止分别结算。`exited` 还必须有服务端启动确认，否则保持 uncertain。
- `server/mission-run-launcher.js`：Adapter 返回对象与抛出异常两条路径共用同一结果分类；错误详情不再覆盖显式停止反证。未启动、启动确认缺失、确认写失败、已启动后自报 `failed_to_start` 均按真实启动证据处理，响应 `started` 不再把 X03 写成已确认启动。
- 用量事件继续按原幂等键写入一次并按 Run/Mission 预算计算；超限改为附加 `budgetExceeded` 结构化详情，不覆盖已锁定的 `RUN_TIMEOUT`/`RUN_CANCELLED` 等首因。仅超限仍进入 `BUDGET_EXHAUSTED` 失败，X06 的持久化与响应首因均保持 `RUN_TIMEOUT`。
- 非零退出由 `recordRunExit` 按实际事务结果返回 `failed/closed`；新增稳定 `EXECUTOR_EXIT` taxonomy，响应同时返回退出码、`failureCode`、失败策略与一致状态，不再固定写 `blocked`。
- 终态数据库写入失败时转保守 uncertain；若 uncertain 写入也失败，`stateRecorded:false` 并读取当前已持久化 Run/Dispatch 作为响应状态，不把未提交结果描述为已持久化。重放继续复用原许可回执，不重复执行或新增事件。

### 13.3 I：启动前共享工作区根规则

实现入口：

- `server/run-verification-evidence.js: inspectRunWorkspaceRoot/sameRunWorkspaceRoot` 从验证专用检查抽取为纯根规则：Mission 根和 Run 工作区必须存在、为目录、词法路径等于当前真实路径；可写 Run 不得等于 Mission 根；Worktree 及其父路径不得经 Junction/链接指向其他目录。
- `server/mission-run-lifecycle-service.js: bindWorkspace` 在绑定前读取当前 Run 和 Mission，对可写 execution Run 拒绝共享 Mission 根，映射为稳定 `PATH_OUTSIDE_WORKSPACE`（详情含 `RUN_ROOT_SHARED`），不产生派发、许可或 Adapter 调用。
- `server/mission-run-launcher.js: preflight/launch` 在访问凭证和调用 Adapter `preflight` 前执行第一次根检查；异步 preflight 返回后、`beginRunLaunch` 写启动许可前再次检查，并比较目录 `dev/ino/mode/birthtimeNs` 身份。X11 的领取后 Junction 重绑定在 Adapter preflight 前拒绝；preflight 回调内同路径换新目录时允许 preflight 已调用 1 次，但许可、启动事件和 execute 均为 0。
- `run-verification-evidence` 的验证和 Artifact 归属继续复用同一根规则；只读验证 Run 允许 Mission 根正例。未把文件 I/O 放入 SQLite 事务，也未宣称消除 preflight 后到物理启动之间的最后竞态。

### 13.4 X01～X13 修前 / 修后逐项结果

| 编号 | `d19b071` 修前 | `b125ac1` 修后 | 入口与仓内回归 | 数据库 / 外部动作 / 残余 |
| --- | --- | --- | --- | --- |
| X01 | 通过：正常 API 无退出码，`blocked/exited` | 保持；API `exitCode:null` 仍待验收 | `classifyAdapterOutcome`；H-X01 | Adapter 调用 1、退出事件 1、恢复决定 0 |
| X02 | 失败：DB 已 `failed/closed/EXECUTOR_EXIT`，launch 返回 `blocked` | 响应和状态均 `failed/closed`，保留退出码 13、`EXECUTOR_EXIT` 和失败策略 | `recordRunExit` 结算结果 + `clientResult`；H-X02 | 1 Adapter、1 失败退出事件、0 恢复决定、0 验证 |
| X03 | 失败：漏 `onStarted` 后抛 `RUN_LEASE_NOT_HELD`，DB 留 `starting` | `blocked/uncertain`，响应 `started:false`，`EXECUTION_UNCERTAIN`，恢复决定 1，退出事件 0 | `classifyAdapterOutcome` 启动确认要求 + `markUncertain`；H-X03 | 不伪造启动或退出码，租约/名额保留 |
| X04 | 通过：超时且 `stopConfirmed:true`，`failed/closed RUN_TIMEOUT` | 保持 | 统一结果分类 + H-X04 | 退出事件 1、恢复决定 0 |
| X05 | 失败：`stopConfirmed:false` 仍被写成失败关闭 | `blocked/uncertain RUN_TIMEOUT`，详情保留 `stopConfirmed:false`，退出事件 0，恢复决定 1 | 显式停止反证优先；H-X05 | 保留名额；重放/重启不重复调用 |
| X06 | 失败：超时首因被后报预算覆盖成 `BUDGET_EXHAUSTED` | uncertain，持久化与响应首因均 `RUN_TIMEOUT`，usage 事件 1，`budgetExceeded` 另列 tokens 超限 | 使用量先入账、首因不覆盖；H-X06 内置 `createApiAdapter` | 1 次调用、1 用量事件、1 恢复决定，未绕过预算 |
| X07 | 通过：单独超限 `failed/closed BUDGET_EXHAUSTED` | 保持；usage 事件 1、退出事件 1 | 预算结论仅在无更强首因时生成；H-X07 | Adapter 调用 1，不重复用量或结算 |
| X08 | 通过：CLI 无退出码 `blocked/uncertain` | 保持 `EXECUTION_UNCERTAIN`、恢复决定 1 | CLI 退出契约；H-X08 | 退出事件 0，名额保留 |
| X09 | 通过：独立目录完整启动并验证完成 | 保持：preflight 1、许可 1、调用 1、验证 1、`completed/closed` | 共享根检查 + Launcher + verifier；I-normal | Artifact 1、`run.verified` 1 |
| X10 | 失败：可写 Run 绑定 Mission 根并执行，actual `.` | 绑定即 `PATH_OUTSIDE_WORKSPACE`；preflight、许可、启动事件和调用均 0 | `bindWorkspace` + 历史绑定 preflight 双检；I-shared 两组 | Run pending、无 Dispatch、无恢复决定 |
| X11 | 失败：领取后用 Junction 指向同 Mission 兄弟目录，仍 preflight/许可/调用 1 | preflight 前拒绝 `PATH_OUTSIDE_WORKSPACE`，preflight、许可、启动事件、调用均 0 | 共享根检查；I-rebound + I-preflight-swap | 继续 `dispatching/claimed`，不释放或伪造恢复；Junction 仅删链接自身 |
| X12 | 通过：登记 `sizeBytes` 不符，verify 报 `RUN_VERIFICATION_ARTIFACT_MISMATCH` | 保持，无成功验证 | 既有 G 产物规则 + verifier | 0 `run.verified`、0 verify 回执 |
| X13 | 通过：回调期间等字节替换，verify 拒绝 | 保持 `RUN_VERIFICATION_ARTIFACT_MISMATCH` | 回调后文件身份/摘要复核 | Artifact 保持 pending，无部分成功 |

### 13.5 新增仓内回归与额外组合

1. `tools/run-lifecycle-joint-test.mjs: adapterSettlementAndUsageConsistencyCase` 输出 H 专项。除 X01～X08 主路径外，矩阵覆盖启动确认有/无、`exited/timed_out/cancelled`、`stopConfirmed:true/false/缺省`、是否超限、正常返回与抛出异常；另覆盖确认取消叠加超限、确认/未确认超时叠加超限、内置 API 超时后迟到普通成功与超限。
2. H 数据库故障回归分别阻断 `executor.exited`、同时阻断 `run.recovery_required` 和阻断 `recordFailedRun`：验证 transaction 回滚、uncertain 转结算、`stateRecorded:false` 时响应返回真实当前库态，不把未提交状态写成已持久化。
3. `tools/run-lifecycle-joint-test.mjs: launchWorkspaceRootBoundaryCase` 输出 I 专项：可写 Run 绑定共享 Mission 根、历史绕过绑定进入 Launcher、领取后 Junction 重绑定、preflight 内同路径换新目录、正常独立目录完整验证、只读验证 Run 使用 Mission 根正例。每个拒绝均核对 preflight/调用/许可/启动事件/恢复决定计数和数据库状态。

### 13.6 第三次返修命令记录

| 运行记录 ID | 实际命令 | 代码 / 环境 | 退出码与真实输出摘要 |
| --- | --- | --- | --- |
| `R35-R3-AUDIT-V3-BEFORE` | `node R35-independent-v3.mjs` | `d19b071` / Windows / Node 24.18.0 | `1`；`{cases:13, failed:6}` |
| `R35-R3-AUDIT-V1` | `node R35-independent-v1.mjs` | `b125ac1` / Windows | `0`；`{cases:17, failed:0}` |
| `R35-R3-AUDIT-V2` | `node R35-independent-v2.mjs` | `b125ac1` / Windows | `0`；`{cases:15, failed:0}` |
| `R35-R3-AUDIT-V3` | `node R35-independent-v3.mjs` | `b125ac1` / Windows | `0`；`{cases:13, failed:0}` |
| `R35-R3-LIFE` | `npm.cmd run run:lifecycle:test` | `b125ac1` | `0`；8 行 `ok` |
| `R35-R3-ADAPTER` | `npm.cmd run runtime:adapter:test` | `b125ac1` | `0`；5 行 `ok` |
| `R35-R3-REC` | `npm.cmd run run:recovery:test` | `b125ac1` / Windows | `0`；7 行 `ok` |
| `R35-R3-JOINT` | `npm.cmd run run:joint:test` | `b125ac1` | `0`；18 行 `ok`（新增 H、I 两行） |
| `R35-R3-SEC` | `npm.cmd run runtime:security:test` | `b125ac1` | `0`；6 行 `ok`；宿主策略拒绝文件 symlink，Junction 已覆盖 |
| `R35-R3-GOV` | `npm.cmd run mission:governance:test` | `b125ac1` | `0`；22 行 `ok` |
| `R35-R3-TEST` | `npm.cmd test` | `b125ac1` / 代码冻结后 | `0`；注册 31 组，31/31 实际完成 |
| `R35-R3-PERSIST` | `npm.cmd run verify:persistence` | `b125ac1` | `0`；v11→v11、20 表摘要一致、`integrity=ok`、外键违规 0 |
| `R35-R3-MATRIX` | `npm.cmd run runtime:matrix -- --json` | `b125ac1` | `0`；3 条目录行 × 16 能力，未扩大真实能力结论 |
| `R35-R3-GIT-CODE` | `git diff --check d19b071..b125ac1` | 交付代码区间 | `0`；6 文件，`943 insertions, 108 deletions`，无空白错误 |
| `R35-R3-GIT-DIFF` | `git diff --check` | 文档提交前工作区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |
| `R35-R3-GIT-CACHED` | `git diff --cached --check` | 文档暂存区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |

### 13.7 实施者自审

| 严重度 | 发现 | 结论 / 修复 |
| --- | --- | --- |
| P0 | 未发现可绕过的执行或成功提交路径 | 实施者自审，不替代独立复验 |
| P1 | 非零退出数据库已失败，响应仍 `blocked`；未确认启动却调用只允许 running 的终态命令 | 响应按实际 `recordRunExit` 结算；`exited` 必须已有服务器启动确认，否则 uncertain |
| P1 | 显式 `stopConfirmed:false` 被终态名称覆盖，缺省值与 false 混淆 | 仅尊重显式字段；false/非 true 优先 uncertain，缺省不合成，W05 正例保留 |
| P1 | 迟到用量超限覆盖更早的 `RUN_TIMEOUT`；取消/超时与超限并发可能错误改判 | 用量只计一次，预算超限作为独立结构化依据；已有 error/超时/确认取消保持首因 |
| P1 | 绑定和 Launcher 只校验“Mission 内”，可运行在 Mission 根或被 Junction 指向兄弟目录 | 绑定、preflight 前、preflight 后、最终验证共用根规则和目录身份比较；证书访问和 Adapter preflight 位于首次检查之后 |
| P2 | 数据库终态/uncertain 写失败时，响应容易把未提交结果说成已持久化 | 返回 `stateRecorded:false` 并读取真实当前库态；若已由其他路径落库则如实反映，否则保留 running/starting |
| P2 | 新增 `EXECUTOR_EXIT` 缺少生命周期错误 taxonomy | 增加稳定类别/可重试性/HTTP 状态并在回归中校验 |

### 13.8 保留限制与收敛

- H、I 已完成本地工程自测，停在 3.5 等待首席架构师复验；不宣称独立验收或产品验收通过。
- 生产 Adapter 仍为空、生产 verifier 仍为 `null`；真实 Provider、真实外部 MCP、原生 Subagent、真实凭证、真实远端停止和 Session 重连均未执行。
- preflight 后目录身份复核与 `beginRunLaunch`/物理启动之间仍有最后 TOCTOU 窗口；跨重启的同路径新目录持久身份、完整工作区创建与隔离仍属阶段 4/5，不在本轮伪造为已解决。
- Windows 文件 symlink 仍受宿主策略限制；真实 Windows Junction、领取后重绑定、preflight 内同路径替换均已覆盖。测试只清理创建的链接自身，未沿链接删除目标。
- 本轮不启动阶段 4，不修改已发布迁移，不接入真实执行器或 Push。

## 十四、第四次独立复验与 API 超时停止证据返修（H1a～H1c）

### 14.1 基线与外部脚本

- 第四次复验基线：`1a6d91ebd2189f66725710c31ed943c155dd47c4`；代码提交：`e79ffa20b04d6777aa6682856160b6caeac2889d`；文档提交为本报告提交后的最终 HEAD。
- 环境：Windows / Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1`；Schema 保持 v11，无新迁移，I 未重做。
- `R35-independent-v4.mjs` SHA-256 `7E71F6E109C018430FB05E019D9F32FA33216F39C22340B452E64E4DE00F4EA7`：修前 `5/9`（Y04～Y07 失败，退出码 1），修后 `9/9`（失败 0，退出码 0）。
- `R35-independent-v3.mjs` SHA-256 `B72A20050AC980CDEF4C653A83ABD3C0C39D579B4FAF22064D8EC07AF7AE48F6`：修后 `13/13`，退出码 0。
- `R35-independent-v1.mjs` 与 `R35-independent-v2.mjs` 保持原摘要；修后分别 `17/17`、`15/15`，退出码 0。

### 14.2 唯一根因与实现位置

- 根因只在 `server/runtime-adapters.js` 的 `createApiAdapter.execute()`：`cause === 'timeout'` 后解码得到 `timed_out/failed/crashed` 时，旧实现总是重建 `RUN_TIMEOUT` error 并写死 `stopConfirmed:true`。Launcher 的统一结果分类已经能识别显式非确认停止证据，但证据在到达它之前被覆盖，导致 Y04～Y07 走错为普通失败关闭。
- 新增 `explicitTimeoutStopEvidence(decoded)`：重建 error 前检查 `decoded.error.details` 是否为对象且**自有** `stopConfirmed` 字段；只有存在且值严格为布尔 `true` 才算确证停止。
- 该字段存在但为 `false`、`null`、`0`、字符串 `"true"` 或其他非 `true` 值时，复用原超时未确认路径：规范化 `processStatus:'unknown'`、首因 `RUN_TIMEOUT`、`abortSent:true`、`transportSettled:true`、`stopConfirmed:false`、仅保留脱敏 `transportStatus`，不复制 Provider 原始载荷。
- 通过原 `makeResult(decoded, overrides)` 保留 Runtime Session、事件、用量和验证占位；用量仍由 Launcher 按既有幂等键只记一次，预算超限继续作为独立 `budgetExceeded` 依据，不覆盖 `RUN_TIMEOUT`。
- 缺省 `stopConfirmed` 的既有明确失败终态 Y03、显式 `true` 的 Y02、计时器前返回的 Y01、主动取消、正常返回、未发送请求即超时、已确认失败和 Windows Job Object 路径均未改变。

### 14.3 Y01～Y09 修前 / 修后结果

| 编号 | 输入与 `1a6d91e` 修前 | `e79ffa2` 修后 | 仓内回归 | 数据库 / 外部动作 / 结论 |
| --- | --- | --- | --- | --- |
| Y01 | 计时器前 `timed_out + stopConfirmed:false`，通过 | 保持 `blocked/uncertain`，`RUN_TIMEOUT`，报告 false | `apiTimeoutStopEvidenceCase: Y01` | calls 1、recovery 1、exit 0、verified 0；与 Y04 结果一致 |
| Y02 | 触发后 `timed_out + true`，通过 | 保持 `failed/closed`，报告 true | 同一表 Y02 | failed exit 事件 1、recovery 0、verified 0 |
| Y03 | 触发后 `failed`，无 error/停止字段，通过 | 保持 `failed/closed`，按原有终态契约确认停止 | 同一表 Y03 | failed exit 事件 1、recovery 0 |
| Y04 | 失败：触发后 `timed_out + false` 被覆盖为 true，误写 `failed/closed` | `blocked/uncertain`，`RUN_TIMEOUT`，报告/库态均未确认停止 | 同一表 Y04；与 Y01 对证 | calls 1、recovery 1、exit 0、verified 0，许可 1 且重放不增 |
| Y05 | 失败：触发后 `crashed + false`，并带 301/300 tokens，仍被覆盖为 true | `blocked/uncertain`，首因 `RUN_TIMEOUT`，报告 false；usage 事件 1、`budgetExceeded` 保留 | 同一表 Y05；含 Session、事件、用量及 SQLite 重开 | calls 1、recovery 1、exit 0；重开后仍 blocked/uncertain，决定/许可/回执/用量各 1 |
| Y06 | 失败：触发后 `failed + false`，`failed` 别名覆盖反证 | `blocked/uncertain`，`RUN_TIMEOUT`，报告 false | 同一表 Y06 | calls 1、recovery 1、exit 0，不因别名关闭 |
| Y07 | 失败：触发后 `timed_out + stopConfirmed:null`，被当确认停止 | `blocked/uncertain`，`RUN_TIMEOUT`，显式 null 规范为报告 false | 同一表 Y07 | calls 1、recovery 1、exit 0；null 不等于缺省 |
| Y08 | 通过：preflight 内新建子目录 | 保持：preflight 1、许可 1、调用 1、`blocked/exited` | `apiTimeoutStopEvidenceCase` / I 回归，外部 Y08 | 正常目录规则未受本轮影响 |
| Y09 | 通过：preflight 内原目录移走并同路径重建 | 保持：preflight 1、许可 0、调用 0，`PATH_OUTSIDE_WORKSPACE`，Run 仍 claimed | 同上，外部 Y09 | I 行为保持，未发放启动许可或恢复决定 |

### 14.4 新增仓内回归

- `tools/run-lifecycle-joint-test.mjs: apiTimeoutStopEvidenceCase` 使用内置 `createApiAdapter`、真实 Launcher、临时 SQLite 和 1 秒执行策略；触发顺序由 Promise 等待真实传输入口的 `AbortSignal` 事件决定，不靠固定睡眠。
- 除 Y01～Y07 外，新增显式 `stopConfirmed:0` 和字符串 `"true"`，断言二者均不能确认停止；逐例检查原始 Adapter 结果的 `processStatus`、`abortSent`、`transportSettled`、`transportStatus`、终态、退出/恢复事件、用量、预算详情、响应与数据库一致性。
- Y01 与 Y04 明确比较同一份 `false` 反证在计时器前后得到同一业务结果。Y05 额外写入 Runtime Session、一个 `run.progress` 事件和超限用量，关闭并重开同一文件 SQLite，复核 Run/Dispatch、待处理恢复决定、`run.usage`、`run.launch_requested` 和 launch 命令回执各保持一笔；重启后用空 Adapter 注册表原键重放，不签发许可、不调用执行器。

### 14.5 第四次返修命令记录

| 运行记录 ID | 实际命令 | 代码 / 环境 | 退出码与真实输出摘要 |
| --- | --- | --- | --- |
| `R35-R4-AUDIT-Y-BEFORE` | `node R35-independent-v4.mjs` | `1a6d91e` / Windows / Node 24.18.0 | `1`；`{cases:9, failed:4}` |
| `R35-R4-AUDIT-Y` | `node R35-independent-v4.mjs` | `e79ffa2` / Windows | `0`；`{cases:9, failed:0}` |
| `R35-R4-AUDIT-X` | `node R35-independent-v3.mjs` | `e79ffa2` / Windows | `0`；`{cases:13, failed:0}` |
| `R35-R4-AUDIT-V` | `node R35-independent-v1.mjs` | `e79ffa2` / Windows | `0`；`{cases:17, failed:0}` |
| `R35-R4-AUDIT-W` | `node R35-independent-v2.mjs` | `e79ffa2` / Windows | `0`；`{cases:15, failed:0}` |
| `R35-R4-ADAPTER` | `npm.cmd run runtime:adapter:test` | `e79ffa2` | `0`；5 行 `ok` |
| `R35-R4-JOINT` | `npm.cmd run run:joint:test` | `e79ffa2` | `0`；19 行 `ok`（新增 H1/API timeout 一行） |
| `R35-R4-LIFE` | `npm.cmd run run:lifecycle:test` | `e79ffa2` | `0`；8 行 `ok` |
| `R35-R4-REC` | `npm.cmd run run:recovery:test` | `e79ffa2` | `0`；7 行 `ok` |
| `R35-R4-TEST` | `npm.cmd test` | `e79ffa2` / 最终代码冻结后 | `0`；注册 31 组，31/31 实际完成 |
| `R35-R4-PERSIST` | `npm.cmd run verify:persistence` | `e79ffa2` | `0`；v11→v11、20 表摘要一致、`integrity=ok`、外键违规 0 |
| `R35-R4-MATRIX` | `npm.cmd run runtime:matrix -- --json` | `e79ffa2` | `0`；3 条目录行 × 16 能力，未扩大真实能力结论 |
| `R35-R4-GIT-CODE` | `git diff --check 1a6d91e..e79ffa2` | 代码提交区间 | `0`；2 文件，`259 insertions, 2 deletions`，无空白错误 |
| `R35-R4-GIT-DIFF` | `git diff --check` | 文档提交前工作区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |
| `R35-R4-GIT-CACHED` | `git diff --cached --check` | 文档暂存区 | `0`；仅 Git LF/CRLF 提示，无空白错误 |

### 14.6 实施者自审与边界

- P0：未发现绕过执行、恢复或预算门禁的新路径。唯一 P1 已在内置 Adapter 的归一化分支修复，没有只在 Launcher、测试替身或响应展示层打补丁。
- 显式停止反证按“自有字段 + 严格布尔 true”判断；`false/null/0/"true"` 均规范为未确认，继承字段不计入。缺省字段与 Y03 的明确失败契约保持分离。
- 会话、事件、用量通过原 `makeResult` 数据流保留；事件仍经过 Launcher 的白名单和脱敏归一化，错误只带 `timeoutSeconds/abortSent/transportSettled/stopConfirmed/transportStatus`，不携带 Provider 原始响应。
- 本轮只证明本地假传输、内置 API Adapter、真实 Launcher 和 SQLite 的故障注入行为，不证明真实 Provider 的远端停止、迟到响应或取消协议。
- 生产 Adapter 仍为空、生产 verifier 仍为 `null`，真实模型/外部 MCP/原生 Subagent/真实凭证调用为 0；Schema 保持 v11，无新依赖或迁移。
- 前三轮已记录的跨文件系统 TOCTOU、preflight 后到物理启动竞态和阶段 4/5 工作区/Supervisor 责任未在本轮重做或扩大。当前停在 3.5，等待独立复验。
