# Minimap v0.3 子阶段 1.4 执行数据 Repository

2026-12-26，**1.4 架构验收通过**。开发从 `5745469` 和当时工作区中的 [1.3 交付](mission-execution-schema-v10-report.md) 开始。1.3 已单独提交为 `0d9b0d9`。1.4 复用修订后的 Schema v10，没有新增迁移。

## 变更范围

- [server/execution-repository.js](../server/execution-repository.js) 实现执行记录、事件和产物的读写与同步组合事务。
- [server/repository.js](../server/repository.js) 通过现有 `createRepository({ database, clock })` 暴露方法，接入 Run 关联的 Human Decision。
- [tools/execution-repository-test.mjs](../tools/execution-repository-test.mjs) 新增独立测试，在 [tools/test-all.mjs](../tools/test-all.mjs) 注册。
- [tools/mission-repository-test.mjs](../tools/mission-repository-test.mjs) 保留缺少 Run 时拒绝创建恢复决策的测试。v10 已支持该类型，预期错误改为无效输入。

## 接口和职责

所有新方法接收显式 `projectId` 和 `missionId`。代码位于数据库访问层，调用方仍须完成身份认证和权限检查。查询按需读取 SQLite，不向旧内存状态载入全量历史。

| 方法 | 契约 |
|---|---|
| `createAgentRun` | 传入 `runType`、`agentProfileId`、`expectedProfileVersion`。读取 active Profile 并在写锁内冻结快照。execution 需要 Task 和当前批准的来源计划，自动推导 `workstream:<taskId>`。其他类型由上层传入稳定的 `<runType>:<业务标识>`。只创建 pending 记录。 |
| `getAgentRun`、`listMissionRuns`、`listRunAttempts` | 按 id 读取，按 Task 或状态列出，或按 logicalRunKey 与 afterAttempt 查询历次尝试。更换 Agent 延续原尝试序号。 |
| `bindRunWorkspace` | 用 runId 和 expectedVersion 一次性绑定路径、分支和基线，版本加一。只记录身份，不接触 Git。 |
| `appendRunEvent` | 同一 Mission 统一分配正整数 sequence。调用方重试时复用 id。相同 id 和相同事实返回原事件，规范化 payload 的键顺序无关，数组顺序、requestId 和来源属于事实。内容不同返回 EVENT_ID_CONFLICT。未传 id 时每次生成新事件。 |
| `listRunEventsAfterCursor` | 按 sequence 升序，起点不包含 cursor。省略 runId 返回全 Mission，显式 null 只读 Mission 级事件。可以按 type 或具体 runId 筛选。 |
| `createArtifact`、`getArtifact`、`listMissionArtifacts`、`listRunArtifacts` | 保存不可变内容身份、相对路径或不透明引用及元数据。get 按 id 读取。文件存在性、符号链接隔离和内容复算由未来 Artifact Store 执行。 |
| `recordArtifactVerification` | 初验传 `expectedStatus: 'pending'`。复验传上一状态和 `expectedVerifiedAt`。同一时间戳或时钟回退会拒绝复验，防止过期更新。只更新验证状态、时间和结果，保留历史事件中的结论。 |
| `createHumanDecision`、`getHumanDecision`、`listHumanDecisions`、`resolveHumanDecision` | 支持 runId。run_recovery 必须关联 Run，提供的 Plan 和 Task 需与该 Run 一致。解决决策不会直接启动重试。Plan Approval 仍使用专用事务。 |

执行记录和产物列表按 `(created_at, id)` 升序，传上一页末项 id 作为 `after`。事件传末项的 `sequence` 作为 `cursor`。尝试历史传 `afterAttempt`。以上列表默认 50 条，最大 200 条。实时增量同步应使用事件游标，创建时间分页只保证静态集合的稳定排序。

## 事务和复验

`withExecutionTransaction(tx => ...)` 在现有 UnitOfWork 的 BEGIN IMMEDIATE 事务中执行同步写操作。组合调用使用 tx 提供的五个写方法。序号在同一事务内按范围取最大值加一，达到安全整数上限时整笔失败。Run 创建、工作区绑定、产物创建和验证各自与对应事件一起提交。回调内捕获写入错误也会使整个事务回滚。禁止异步回调和在事务结束后使用 tx。

| 检查 | 结果 |
|---|---|
| `npm.cmd test` | 正常本机环境退出码 0，20/20 套件通过，包含 Mission 295 项断言、Worker 中断与超时、Execution Repository。 |
| `node --unhandled-rejections=strict tools/execution-repository-test.mjs` | 通过。包括故障注入、回滚、越域访问、重复事件、错误 Run 查询、异步回调、分页、重启重放和序列溢出。 |
| 两个独立 SQLite 连接并发 | 12 次同逻辑身份的尝试得到 1–12。重复事件共享一个序号，产物初验竞争仅有一个写入成功。 |
| 提交时故障注入 | 延迟外键检查使 COMMIT 失败。工作区绑定、产物与两条事件共同回滚，原连接可复用，下一条事件序号连续。 |
| 跨项目隔离与尝试次数上限 | 其他项目的 Agent、Run 及产物分页游标均被拒绝。尝试次数达到安全整数上限时无新事件写入。 |
| `npm.cmd run verify:persistence` | v10 恢复后摘要一致，integrity_check 为 ok，外键违规为零，v10 保护触发器 17 个。 |
| 1.3 独立复核 | 11/11 通过。 |
| `git diff --check` | 通过。Git 提示工作区换行符将按 Windows 设置转换。 |

所有测试使用内存库或临时数据库。未启动使用默认业务库的服务。当前没有真实 Agent 进程、SSE、Mission API 或 Web 看板接入。尚未开始 1.5 的跨流程派发幂等、独立 Run Lease、故障恢复与重复执行防护。现有事件去重只针对同一事件 ID，不代表真实进程只能派发一次。
