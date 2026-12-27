# ADR-0005：Mission 规划命令、Plan v2 证据与无迁移并发控制

> 状态：已接受，作为 v0.3 阶段 3.1–3.3 的实现约束
>
> 日期：2026-12-27
>
> 起点：`4cfb8b1`；Schema v11
>
> 关联：[Mission 规划与治理报告](../mission-planning-governance-report.md)、[完整清单](../v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) §4.1–§4.3

## 背景

数据层已经提供 Mission、Plan、Decision、Task、Task Dependency、Run Event、幂等回执和不可变历史约束，但尚无真正的 Mission 服务：

- 任意 Mission 状态只能由低层仓储写 SQL；
- Plan 只检查外层形状，调用方可以直接记录 `valid`；
- 批准 Plan 与生成 Mission Task 分开时会出现半批准、漏建或重复；
- `missions` 没有版本列，但时间戳不能作为可靠乐观锁；
- 不同 Profile/目录/章程变化后的旧验证可能被错误用于批准。

## 决策

### 1. 服务端命令是唯一状态入口

`server/mission-governance-service.js` 使用私有 Symbol 标记的受信上下文，HTTP 请求体不能覆盖 Actor、Project 或目标状态。状态转换使用固定命令：

```text
createMission
startPlanning / reopenPlanning
submitPlanDraft / proposePlan / reviewPlan
requestPlanApproval / resolvePlanApproval
blockMission / resumeMission
enterSynthesis / cancelMission / failMission / rejectFinalMission
```

禁止 `setState`。`draft` 只有 `startPlanning`；终态无自动重开。`awaiting_review` 和 `completed` 只定义证据门槛，独立验证尚未接入时以 `MISSION_EVIDENCE_UNAVAILABLE` 拒绝，不能伪造成功。

### 2. 不新增 Schema v12，使用写锁内状态条件和命令回执

`missions` 不新增 `version`。单实例 SQLite 的所有写命令都经 `UnitOfWork` 的 `BEGIN IMMEDIATE`，因此以下控制等价且可跨独立连接验证：

- 写锁内检查 Project 是否已有活动 Mission；
- Mission 变更 SQL 必须匹配当前状态；
- Human Decision 使用 `status='pending'` 条件更新；
- `idempotency_keys` 保存 `mission-v1-` 作用域键、规范请求指纹及完整原回执；
- Task 使用现有 `(project_prefix, project_number)` 唯一约束和事务内 MAX+1 分配；
- 每个 Plan 内 Workstream Key 由 `(source_plan_id, workstream_key)` 唯一约束兜底。

不读取 `updated_at` 作为版本号。该方案不再扩大已验收的 Schema v11，也不修改已发布迁移。多个服务端进程共享同一 SQLite 的部署仍不在当前支持范围内。

活动名额占用：`planning`、`awaiting_plan_approval`、`running`、`blocked`、`synthesizing`、`awaiting_review`。`draft` 不占名额，四个终态释放名额。`blocked` 不释放名额，避免通过阻塞/恢复绕过同 Project 单 Mission。

### 3. Plan v2 是严格业务契约，旧 Plan 保留可读

业务入口只接受 `schema_version=2`。Plan JSON 必须显式声明：

- 验收标准、假设、风险、开放问题、集成策略与确定性拓扑 `integration_order`；
- 1～3 个 Workstream，每项包含目标、Profile、角色、required、输入、并行标记、读写范围、依赖、验收、产物、完整四项预算、失败策略、工具、Runtime 要求和契约引用；
- `max_parallel`、带版本/责任人/生产消费方的接口契约、共享文件契约和 Planner revision 元数据。

旧 `schema_version=1` Plan 仍可由仓储读取和解释，不能通过新业务校验或新的审批服务。服务端 `server/mission-plan-validator.js` 计算结果；HTTP 不能提交验证结果。任何实质修订都插入新 Plan 版本并重算 Hash。

路径冲突分析把大小写规范化后的每个路径段构造成通配 NFA，按与运行时不带 `u` 正则一致的 UTF-16 码元计算语言交集与包含关系，覆盖 `*`、`?` 和递归尾 `**`。模式索引、字母表、具体值和 `?` 必须使用同一单位；输入仍要求 well-formed，不能把非 BMP 字符拆成不一致的码点/码元分支。递归规则最少需要前缀段加 1 个非空后代，父级同名文件不属于 `parent/**`。不能证明范围不相交时保守拒绝；同名文件与递归目录的物理冲突可继续保守拒绝。并行写写、并行读写冲突直接拒绝；有依赖顺序的重叠范围可进入有界审查。共享文件 `coordinated_write`、接口冲突和高风险项触发 Reviewer。

### 4. 验证事实指纹绑定审批

验证结果固定保存：

- Plan ID、版本、Hash、schema 和 validator 版本；
- Project、章程版本/Hash、Mission 不可变目标与预算；
- Lead Planner 与参与 Workstream 的 Profile 版本、状态、角色/身份、权限摘要、预算摘要和 Runtime 能力绑定；
- 稳定拓扑顺序、并行批次、预算合计、错误/警告和审查触发点。

指纹不包含可变 Mission 状态，否则“申请审批”导致状态变化会错误自失效。审批申请前和批准事务内都按当前事实重算；Lead Planner 或 Worker Profile 的启用状态/版本/权限预算/能力要求、目录指纹或章程发生变化时，旧审批以 `PLAN_VALIDATION_STALE` / `PLAN_EVIDENCE_STALE` 失效，不生成 Task。当前证据版本为 `mission-plan-validator-v2.2`；旧验证记录保持可读，但 v2.1 证据因 validator version 进入指纹，必须重新校验，不能静默重绑。Planner/Worker Profile 自身硬要求、Workstream 显式声明与工具隐含要求分别保留；显式与隐含冲突先返回 `PLAN_RUNTIME_REQUIREMENT_CONFLICT`，不得覆盖。所有能力比较继续用 `compareRequirements`，必须同时满足 `reason === 'matched'` 和 `matches === true`；只在未声明要求时允许能力保持 unknown。

### 5. 有界审查在同步离线事务内完成

阶段内 Planner/Reviewer 只使用确定性测试替身，不接真实模型：

- 只有显式触发点调用 Reviewer，每个 Plan 最多 2 名；
- Reviewer 返回带证据的结构化意见，身份由服务端注册信息覆盖；
- Planner 最多自动修订 1 次，修订生成新版本；
- 未解决、Reject、无 Reviewer 或 Reviewer 异常都创建 pending Human Decision 并进入 `blocked`；
- 服务端 `runPlanReview` 同事务写 `plan.review.escalated` 事件，精确绑定 Project/Mission/Plan/version/hash/证据/Decision；只有该受信事实使人工决定具有审查语义，普通 clarification、scope_conflict、客户端 context 或伪造字段无效；
- 人工审查结果必须显式为 `allow_original`、`accept_findings` 或 `reject_plan`；接受发现必须创建新版本并重新审查，只有明确允许才能审批原版本；
- 事件持久化 Reviewer 次数、finding ID、证据摘要和完成终态；同版本同证据已完成时先恢复终态，同/异键与重启重放不再次调用 Reviewer，不新建决定或错误进入 `blocked`；
- 等待审批进入 `blocked` 时把原 Plan Approval ID、Plan version/hash 和证据指纹写入服务端 `mission.blocked` 事件。恢复只排除这一笔仍有效审批；其他 pending 继续 blocking。原审批到期、取消或证据失效时在恢复事务内收口并回到 `planning`，不保留幽灵审批。

真实异步 Planner/Reviewer 接入时必须改为持久化 planning job + lease，不得在 SQLite 事务内发起网络调用。

### 6. 批准与生成 Task 在同一事务完成

`resolvePlanApprovalAndMaterialize` 在同一 UnitOfWork 内完成：

1. 校验 pending Decision、Plan 绑定、hash、当前批准版本、过期和当前事实指纹；
2. 更新 Decision，取消其他 pending Decision；
3. 将旧批准 Plan 置为 `superseded`，将新 Plan 置为 `approved`；
4. 旧批准 Plan 的未启动 Task 置为 `closed` 并保留历史；存在活动 Lease、Run 或 Dispatch 时拒绝；
5. 按确定性拓扑顺序生成恰好 1～3 个 Mission Task；
6. 有未完成依赖的 Task 初始为 `waiting`，其余为 `ready`；
7. 插入依赖边、Mission 事件和命令回执；
8. Mission 从 `awaiting_plan_approval` 进入 `running`。

此事务不创建 Agent Run、Dispatch、Lease、Worktree 或启动许可。返回 `executionEligibility.status='not_dispatched'`。正常退出、物理启动、验证和验收仍属于后续阶段。

### 7. 独立复核后的来源、恢复与并发补强

独立复核确认以下边界必须由持久事实而非调用方声明决定：

1. 审查来源使用服务端专属事件和精确绑定；Worker 事件入口拒绝 `mission.*`、`plan.*`、`human_decision.*` 保留命名空间。
2. 阻塞等待审批使用既有事件承载精确 Decision/Plan 版本绑定，不新增 Schema；恢复时只保留仍有效的一笔，其他 pending 不可被一并忽略。
3. 路径安全采用段级 NFA 交集/包含，不能把另一条通配模式当作普通文件名或只比较字符串前缀。
4. Lead Planner 与 Worker Profile 同属审批证据；Profile 自身硬要求不能由空的 Workstream 要求覆盖。
5. 并发测试先建立全部独立连接再统一放行；最终结论只来自持久化状态、唯一回执、事件、Task/依赖和 Run=0，而不是连接数或固定毫秒等待。

该修正不新增迁移，不把多个连接等同于已观察到写锁争用，也不改变 3.4/3.5 边界：3.4 是 §4.4 Agent Run 生命周期，3.5 是 §4.5 Worker/服务重启恢复；Worktree Manager 在阶段 4，Scheduler/Run Supervisor 在阶段 5。

### 8. 第二次独立复验的路径与能力统一

第二次独立复验确认运行时路径策略与计划期证明仍有四处不一致：非 BMP 字符的 UTF-16/码点混用、`parent/**` 对父级同名文件的错误包含、工具隐含能力覆盖显式声明、Lead Planner 硬要求未检查。ADR 采用以下约束：

1. 规划期路径 NFA 与 `server/security-policy.js` 的无 `u` 正则统一按 UTF-16 码元处理；不按中文或表情文件名设置例外，不放宽运行时授权。
2. `concreteMatches` 与 `scopeCovers` 都遵守递归规则的非空后代下界；`scopesOverlap` 可对文件/同名目录物理冲突作更保守的拒绝，不能为通过正例而放宽授权。
3. `mcp_tool` 隐含 `supports_mcp=supported` 是独立事实，不能覆盖显式 `unsupported`；冲突写入稳定领域错误和字段路径。
4. Lead Planner 与 Worker 共用 Profile 自身硬要求检查，不把 runtime identity matched 当能力满足。
5. 校验器语义变更提升到 v2.2，旧 Plan 可读；旧证据指纹失效必须重新校验并生成新版本证据，不自动重写历史。

## 被拒绝的方案

- **增加 Mission `version` 和 `mission_commands` 表**：v11 写锁与现有约束已经可证明本阶段控制，暂不为同一语义新增迁移。
- **调用方提交 `outcome=valid` 或 `state=running`**：绕过服务端事实，拒绝。
- **Plan 批准后另行生成 Task**：存在半批准、漏建和不同幂等键重复生成窗口，拒绝。
- **直接关闭旧 Plan 的 Task 或删除依赖**：破坏历史和来源，拒绝；仅对无活动执行的未启动 Task 标记 `closed`。
- **把 Reviewer/Planner 自述或投票当通过证据**：拒绝；仅有服务端校验和结构化决定。
- **未接验证时直接把 Mission 设为 completed**：拒绝为 `MISSION_EVIDENCE_UNAVAILABLE`。

## 后果

正面：

- 无 Schema 变更即可在独立 SQLite 连接上证明并发安全。
- 批准、Plan 切换、Task/依赖生成、事件、回执全原子。
- 旧 Plan、旧 Task、旧审批与事件只保留不覆盖。
- 与阶段 2 的能力证据和凭证/权限门禁直接衔接。

代价：

- 活动 Mission 唯一性依赖服务事务，不是数据库部分唯一索引；直接写库仍属于越权操作。
- 当前 Planner/Reviewer 为同步离线替身，真实异步运行时需新增持久 job。
- 路径模式证明偏保守，复杂合法通配方案可能要求重写为可证明模式。
- `awaiting_review/completed` 需要后续验证服务证据后才能开放。
