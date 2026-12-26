# Minimap v0.3 · 1.6 数据层整体验收

**工程结论为通过，范围限于 SQLite 数据层和已有仓储接口。** 以 `main` 的 `cacf2ba` 为起点，代码与测试提交为 `49d37e7`，沿用 Schema v11。本轮未迁移业务库，未推送远端。产品负责人尚未做最终产品验收。

## 交付目标与结果

个人工作台需要回答三个问题。一个决定点了两次会发生什么？换工具以后还能查到当时的计划和配置吗？失联时能否直接再启动一份？本次用临时库实际重试、回滚、恢复和重放来回答。

| 验收标准 | 实际结果 | 可复核证据 |
|---|---|---|
| 旧数据升级后完整、重复迁移无副作用 | v8 备份还原后连续迁移两次，逐列比对旧数据，旧任务三个新增关联列均为 NULL。迁移故障可回滚后重试 | [跨版本验收](../tools/data-layer-acceptance-test.mjs)、[v9](../tools/migration-v9-test.mjs)、[v10](../tools/migration-v10-test.mjs)、[v11](../tools/dispatch-consistency-test.mjs) |
| 新旧关系、唯一性和索引可检验 | 复用 Task，验证项目归属、Plan 版本、Attempt、事件 ID、Mission 游标和派发互斥。旧 Task 入口不能归档或恢复 Mission 任务 | [表结构](../schema.sql)、[执行仓储测试](../tools/execution-repository-test.mjs)、[HTTP 隔离测试](../tools/dispatch-consistency-test.mjs) |
| 决策可安全重试，审批不会半提交 | 两个独立进程同键创建只留一个决策和一条事件。写事件、写回执或 COMMIT 失败时回滚，冲突内容返回 409 | [治理仓储测试](../tools/mission-repository-test.mjs)、[跨版本验收](../tools/data-layer-acceptance-test.mjs) |
| 备份保留执行事实，恢复后不会重复发许可 | 恢复后重放返回原决策和审批结果。重放启动命令时 `launchGranted=false`，过期扫描只产生一次人工核实请求 | [派发仓储](../server/dispatch-repository.js)、[1.5 报告](mission-execution-consistency-report.md) |
| 备份可以实际还原 | v11 源库与还原库 20 张表行数及逐表摘要一致，完整性为 ok，外键违规 0。v8、v9、v10、v11 的保护触发器分别为 2、30、17、6 个 | [恢复演练](../tools/persistence-final-drill.mjs)、[摘要实现](../tools/persistence-snapshot.mjs) |

## 技术复核及修复

复核由本轮开发者执行，独立于既有完成报告取证。包含读代码、用旧提交建库、直接查 SQLite、模拟并发和故障注入。未取得第二位审查人的签字。

1. **重复决策。** 修复前，同一次创建请求丢失响应再重发，得到两个不同的决策 ID。原有版本检查能防止重复批准，却无法返回首次成功结果。现在普通决策和计划审批的创建、解决都可携带 `idempotencyKey`。无键调用保留原行为。
2. **审批与事件脱节。** 决策写入和 Plan 变更后，在同一 Unit of Work 追加 `human_decision.requested` 或 `human_decision.resolved`，并按需写回执。事件包含主体、决策 ID、类型、状态、计划 ID 和可用的计划哈希，不复制问题与回答正文。项目级决策没有 Mission 游标。系统失联请求沿用 `run.recovery_required`。没有为历史决策补造事件。
3. **旧入口与快照。** 旧归档、恢复入口对 Mission Task 返回 `409 MISSION_RUN_REQUIRED`。旧版本化 Task 更新在 SQL 中额外要求 `mission_id IS NULL`。Profile 新建、更新和快照构建会检查工具与路径列表、Token 预算、能力版本及常见嵌套凭证字段。某些历史配置可能需要先修正才能创建新 Run，旧快照保留原样。
4. **恢复演练漏项。** 原先两份摘要清单漏掉 `task_steps`、`task_goals` 和 `schema_migrations`。现在共享一份按主键或唯一键排序的逐行摘要规则，检查迁移版本连续性，拒绝未知版本。测试还将清单与实际表名比较，防止后续再漏表。

### 读写约定

- 项目由 `projects.id` 标识，前缀用于旧票号。项目章程按版本保存。Mission 绑定项目和章程版本，Workstream 复用 `tasks`，用 `source_plan_id`、`workstream_key` 和 `task_dependencies` 关联计划与依赖。历史 `blocked_by` 回填沿用迁移 3，旧任务继续走原兼容路径。
- Run 固化 Profile 版本和配置，按 Mission、逻辑身份及 Attempt 唯一。事件和产物可绑定 Mission 或其下的 Run。仓储时间使用 UTC ISO 8601。项目和 Task 使用软归档。计划、决策、Run、事件、产物身份、派发与命令回执随历史保留，不自动清理。产物记录只证明登记与验证结果，不能证明文件现在仍存在。
- 决策键限定在项目、Mission（项目级取 null）、主体与键内。请求主体取 `requestedBy` 或 `resolvedBy`，调用服务须从认证上下文提供。键最长 256 字符。操作与规范化参数参与指纹，跟踪用的 `requestId` 不参与。同键同内容只读原结果，同键异内容返回 `IDEMPOTENCY_KEY_CONFLICT`，失败回滚后可用原键重试。历史回执可能显示 pending，当前状态应重新查询。
- 决策回执复用 `idempotency_keys` 的复合主键，使用不含冒号的 `decision-v1-` 加作用域摘要，与旧 HTTP 的 `actor:key` 分开。旧读模型不加载这些回执。派发沿用 `execution_commands`。两类回执均无自动过期。服务仍限单实例。

## 验证记录

Windows、Node.js v24.18.0。只用隔离端口、内存库和临时文件。开始时本地 `main` 与本地跟踪的 `origin/main` 同为 `cacf2ba`，已有的未跟踪产品讨论记录未纳入交付。

| 执行方式 | 实测 |
|---|---|
| 修改前 `npm.cmd test` | 沙箱中 Worker SIGINT 断言失败。正常 Windows 权限复跑 21/21 通过。保留原测试和 Worker 行为 |
| `node tools/data-layer-acceptance-test.mjs` | 通过。覆盖跨版本升级、旧 HTTP 回执隔离、事件序号上限、审批故障、快照及发出启动许可后恢复 |
| `npm.cmd test` | 最终 22/22 通过，退出码 0。含治理仓储 298 项断言、独立连接竞争、真实 HTTP、MCP、Worker、安全、OIDC 和前端语法检查 |
| `npm.cmd run verify:persistence` | 通过。实际运行 backup、restore、restore-drill，恢复后验证约束仍生效。已加入 Windows 和 Ubuntu 的 CI，未在本轮运行远端 CI |
| 历史版本交叉验证 | 分别从 Git 提取 `bdcb24a`、`5156aa7`、`38afd4d` 的 schema.sql 和迁移代码，在临时库建出 v8、v9、v10。各自恢复演练分别覆盖 10、15、18 张表，随后原样本升级至 v11 并重跑，旧 Task 字段保持一致 |
| Git 检查 | `git diff --cached --check` 通过。仅有 Windows 换行转换提示 |

**升级与恢复。** 升级前用 `npm run backup` 保存一致性备份，先在副本验证。迁移 9–11 分版本提交，遇错保留最近一次成功版本。修复不兼容对象或历史数据后重试，不手动补写版本号。已提交的结构使用前向迁移修正。回退整库前停止服务、核查外部进程与工作区、备份当前库并评估快照之后的写入损失。恢复旧快照可能丢失启动记录，确认旧执行已经停止后再恢复派发。

## 剩余边界与下一阶段

[完整清单](v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) 阶段 1 共 35 项，30 项已勾选。其余 5 项保留跟踪，避免把数据层通过写成整个产品通过。

| 未勾选项 | 当前证据 | 后续验收 |
|---|---|---|
| JSON 业务校验 | 已检查 JSON 结构、计划外层、配置关键字段和内容身份 | 阶段 2、3、6 对能力、计划语义、各类事件载荷分别做契约校验 |
| UTC 与本地展示 | 仓储生成 UTC，带时区输入归一化 | 阶段 10 检查本地时间及跨日展示 |
| 快照中的工具、能力版本和凭证 | 配置时冻结 `permission_scope.tools` 和 `capabilities.runtime_capability_version`，缺失代表未声明。拒绝常见凭证字段，无法识别伪装成任意文本的密钥 | 阶段 2 绑定经验证的 Runtime 能力版本、最小权限和凭证存储，检验日志脱敏 |
| 写命令幂等 | 已覆盖派发与决策 | 阶段 3 与 8 分别验证 Mission Start 和 Synthesis 的服务命令 |
| 关键状态与事件同事务 | 执行、派发、决策、产物已覆盖。测试直接准备 Mission 状态和 Workstream | 阶段 3 补全生命周期和计划转换，阶段 6 验证提交后的 SSE 重放 |

**下一交付为阶段 2 的 Runtime 能力矩阵（清单 §3.1）。** 以 Provider、Executor 类型、版本和必要的模型标识定位能力声明。验收时应能追溯文档与探测证据，区分支持、不支持和未知，缺少证据不能授予能力。真实执行、工作区接管与最终人工验收仍待后续阶段。按[前端基线](design/v0.3/README.md)保留第 04、06、08 页的交接、版本与失联语义。

## 后端面试复盘

- **版本号能解决响应丢失吗？** 第一次审批成功后，重试看到的版本已经变化。乐观锁能拒绝第二次修改，只有持久化回执能告诉调用方原请求的结果。可用两个进程同时提交同一问题举例，说明事务、唯一键和请求指纹各自解决什么。
- **为什么每条 SQL 都成功还要测 COMMIT？** 延迟外键直到提交才检查。本轮观察到决策、旧计划、新计划和事件各写一行后提交失败，回滚恢复了三条业务记录，也撤销了事件。
- **“只启动一次”的保证到哪里为止？** 数据库只保证相同请求不会重复获得许可。进程启动和 SQLite 提交之间可能崩溃。已发许可的失联尝试保留名额，核实停止并保留工作区之后才能关闭。这是描述系统可靠性时必须交代的边界。
