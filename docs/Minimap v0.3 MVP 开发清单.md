# Minimap v0.3 MVP 开发清单

> 本文件已被《Minimap-v0.3-MVP-开发清单-完整实施版》取代，仅保留为简版快速索引。实施与验收请以 `docs/v0.3 research/Minimap-v0.3-MVP-开发清单-完整实施版.md` 为准。

> 文档目的：把 v0.3 的 MVP 边界变成可逐项验收的开发清单，按「后端优先、前端后置」的顺序执行。
> 文档状态：实施基线清单，随 ADR 与迁移进度更新。
> 日期：2026-12-14
> 关联文档：产品方向基线《minimap-v0.3-product-development-design.md》、技术研究《minimap-v0.3-astra-ultra-research-and-development-guidance.md》、ADR《adr/0001-mission-core-decisions.md》、迁移《multi-agent-mission-migration.md》。

## 1. MVP 边界

本轮只验证一个闭合回路：**一个本地 Git 项目，组织不同模型的 Agent 团队，在一个 Mission 中并行完成阶段目标，经过确定性集成、完整验证和人工验收后交付。**

必须包含：

- 一个本地 Git 项目。
- 最多三个 Agent，各自拥有独立角色、模型、工具和权限。
- 至少两个不同 Provider。
- 一个 Mission 同时执行。
- 最多三个并行 Workstream。
- Planner 提交结构化 Plan，服务端做确定性校验。
- 每个写 Run 使用独立 Git worktree 与 branch。
- 真实 Run Event 与 SSE 实时看板。
- 确定性 Synthesis 与完整验证。
- 人工 Review Pack。

明确不做：

- Agent 市场、无限自治 Agent、无预算递归创建 Agent。
- 未经验收自动合并主分支。
- 把完整模型思维链作为产品核心内容。
- 通用企业项目管理套件、首版多租户 SaaS。
- 图片与音视频 Artifact（MVP 阶段暂缓）。

## 2. 清单使用方式

- 每项都带验收标准，完成后才能勾选。
- 后端未通过阶段验收前，不启动对应前端改造。
- 每个阶段结束都跑一次完整回归，保证旧 API、旧 MCP、旧 Worker 命令持续可用。
- 任何破坏性迁移前必须备份，迁移必须幂等且可回滚。

## 3. 阶段 0：冻结基线

- [ ] 全量跑通现有测试（API、MCP、Worker、UI 语法检查）。
- [ ] 备份当前 SQLite 数据库与运行数据。
- [ ] 记录当前 schema 版本号，作为后续迁移起点。
- [ ] 确认旧 `/tasks`、旧 MCP 工具、旧 Worker 命令全部可用。
- [ ] 确认迁移框架支持增量事务写入与幂等执行。

验收：当前功能在改动前全部绿色，且有可恢复的数据基线。

## 4. 阶段 1：数据层

- [ ] 新增 `missions`：goal、state、workspace_root、lead_agent_id、concurrency_limit。
- [ ] 新增 `agent_profiles`：name、executor_type、model、role、capabilities、permission_scope。
- [ ] 新增 `mission_plans`：plan_json、status、version、approved_by、validation_result。
- [ ] 新增 `agent_runs`：mission_id、agent_id、task_id、state、workspace、branch、base_commit。
- [ ] 新增 `run_events`：run_id、type、summary、payload、sequence，支持游标重放。
- [ ] 新增 `artifacts`：mission_id、run_id、type、path、checksum、metadata。
- [ ] 新增 `task_dependencies`，并把 `blocked_by` 回填校验。
- [ ] 扩展 `peer_asks` 支持 `mission_id` / `run_id`，保留 Task 关联。
- [ ] 旧任务允许 `mission_id = NULL`，保留为兼容与诊断能力。

验收：新表可迁移、可回滚；旧数据不丢失；新表写入为增量事务而非全量重写。

## 5. 阶段 2：服务层

### 5.1 Mission 生命周期

- [ ] 实现 draft → planning → awaiting_plan_approval → running → blocked → synthesizing → awaiting_review → completed。
- [ ] 支持终止态 failed / cancelled / rejected，状态只能由服务端管理。
- [ ] 取消 Mission 时级联终止相关进程、释放租约、保留 worktree 待清理。

### 5.2 规划与校验

- [ ] 默认单一 Planner 提交结构化 Plan Draft。
- [ ] 仅在有明确检查点（文件范围重叠、接口冲突、高风险判断）时调用有界 Reviewer。
- [ ] Planner 最多一轮修订，仍未解决则升级为人工决策。
- [ ] Plan 必须包含 goal、acceptance_criteria、assumptions、workstreams、integration_strategy、risks、open_questions。
- [ ] 每个 Workstream 必须指定 agent、可写范围、只读范围、依赖、验收测试、预期产物。
- [ ] 服务端校验：依赖图无环、无未分配 Workstream、可写范围不重叠、Agent 具备所需工具。
- [ ] 计划版本不可原地修改，修订必须产生新版本。

验收：无 Plan 不得启动物理执行；计划可追溯到目标与验收条件；拒绝无证据的自由群聊式规划。

### 5.3 Worktree Manager

- [x] Mission 启动前执行 Git preflight：验证仓库、Git 版本、主工作区路径、base commit。
- [x] 每个写 Run 绑定唯一 worktree 与 branch。
- [x] 推荐命名 `<worktree-root>/<mission-id>/<run-id>/`、`minimap/<mission-short-id>/<agent>/<workstream>`。
- [x] Executor 的 `cwd` 必须是该 Run 的 worktree。
- [x] Run 结束时记录 HEAD、changed files、diff stat、untracked files、dirty 状态、日志与产物。
- [x] 未验收的 worktree 不自动删除；Synthesis 使用独立 integration worktree。
- [x] 处理异常：Git 不可用、仓库冲突、worktree 路径已存在、branch 已存在、base commit 失效、进程退出但 worktree 有未提交文件、Windows 路径与长路径。

验收：三个写 Agent 不可能共享同一工作目录；每个 Run 的修改可独立查看、测试和追溯。

### 5.4 Run Supervisor

- [ ] 实现 Run 状态 pending → dispatching → running → waiting_input → completed，异常态 blocked / failed / cancelled。
- [ ] 分层预算：Project → Mission → Workstream / Run → Runtime Subagent。
- [ ] 单 Run 失败不直接终止 Mission，由策略决定重试、替换 Agent 或等待人工。
- [ ] 孤儿进程与过期租约可扫描并回收。

验收：单 Run 失败不污染其他 Run；所有层级共享可计算的总额算。

## 6. 阶段 3：API 与事件

- [ ] 新增 Mission API：创建、列表、详情、提交计划、批准计划、启动、取消、查询 Runs、查询 Run、上报事件、SSE 订阅、触发合成、接受结果。
- [ ] 新增 `/missions/{id}/events/stream`，使用 SSE，支持 monotonic sequence、断线游标重连与事件重放。
- [ ] `/context` 能力清单增加 mission、multi_run、sse、artifact、worktree、synthesis。
- [ ] 增加 Mission / Plan / Run / Artifact 的明确错误码：冲突、非法计划、依赖未完成、Run 已结束等。
- [ ] 高频细节日志不进入 SSE 与 SQLite，只持久化摘要、状态变化、错误、阻塞与测试结果。

验收：客户端可从能力清单判断是否进入 Mission 模式；断线重连不丢关键状态；能力未开启时 UI 回退兼容模式。

## 7. 阶段 4：Worker 与 MCP

- [ ] Worker 新增 `--run-id` / `--mission-run` 模式，保留旧单任务循环。
- [ ] 每个 Agent Profile 独立解析 Executor、参数与环境。
- [ ] Prompt 注入 Mission 目标、角色边界、共享产物与汇总约束。
- [ ] 新增 MCP 工具：`minimap_run_context`、`minimap_run_event`、`minimap_artifact`、`minimap_collaborate`、`minimap_run_complete`、`minimap_run_block`。
- [ ] MCP 工具必须绑定 Run 身份，不能仅凭 Ticket 获得跨 Mission 权限。
- [ ] 每个 Run 有最大轮次、Token、费用与时间限制。

验收：同一 Mission 可启动不同 Executor 配置；Run 进度通过结构化事件上报，而不是解析自由日志。

## 8. 阶段 5：确定性 Synthesis 与 Review

- [ ] 仅当所有必需 Workstream 处于终止态、每个 Run 已提交确定 commit 后才允许合成。
- [ ] 从 Mission base commit 创建 integration worktree，按拓扑顺序集成 Run commit。
- [ ] 记录 commit mapping 与 provenance。
- [ ] 每次集成后做最低限度检查：merge conflict、forbidden file changes、interface contract、fast tests。
- [ ] 全部集成后运行完整测试、构建、lint 与项目要求的验证。
- [ ] 仅确定性层无法处理时才启动有限范围 Synthesis Run，并限制在 integration worktree 与授权冲突范围。
- [ ] 生成 Review Pack：Plan 与结果对照、各 Run 贡献、冲突与解法、完整测试结果、范围违规、未解决风险、最终 diff。
- [ ] 使用独立错误分类：`MISSING_ARTIFACT`、`INCOMPLETE_RUN`、`DIRTY_WORKTREE`、`SCOPE_VIOLATION`、`MERGE_CONFLICT`、`CONTRACT_MISMATCH`、`DUPLICATE_IMPLEMENTATION`、`VERIFICATION_FAILED`、`SYNTHESIS_LIMIT_EXCEEDED`。
- [ ] 未经人工接受不得合并主分支；Git merge 成功不等于 Mission 完成。

验收：三个无文件冲突的 Run 可确定性地集成；任何 merge conflict 都被明确分类；最终测试在 integration worktree 中执行。

## 9. 阶段 6：前端（后端验收后启动）

按完整实施版阶段 10 执行，采用[正式前端设计基线](design/v0.3/README.md)和[还原验收清单](design/v0.3/acceptance.md)。

### 9.1 架构改造

- [ ] 停止 `editorial.js` 后加载覆盖旧函数的做法，引入显式视图注册与模块边界。
- [ ] Mission UI 使用独立模块（如 `missions.js`），不直接依赖内部全局 `state` 对象。
- [ ] 旧视图保留兼容入口，Mission API 不可用时回退到当前任务驾驶舱。

### 9.2 页面改造

- [ ] 回访首页为“今天”，展示当前目标、待决策、阻塞、执行记录与可验收成果。
- [ ] 无当前工作时可直接描述目标并请求拟计划；有当前工作时突出下一步。
- [ ] 任务列表降级为 Mission 内部 Workstream 视图。
- [ ] 收件箱保留全局入口，并增加 Mission 级决策区，可回复并恢复对应 Run。
- [ ] 统计改为以 Mission 和 Run 为维度：完成率、并行度、失败、人工介入。
- [ ] 知识库退出主导航，旧数据保持可访问。
- [ ] Agent 卡片全部绑定真实 Run，无 Run 时显示空态，不伪装在线。
- [ ] 新增 Mission 详情、Run 详情、Review Center 视图。
- [ ] 实时状态通过 SSE 更新，不再依赖手动刷新。

### 9.3 视觉约束

- [ ] 逐页对照暖色工作台原稿，核对配色、字形、插画、实体卡片和交互状态。
- [ ] 空态、错误态、加载态保持温馨且有可执行下一步的文案。
- [ ] 动效克制，尊重 `prefers-reduced-motion`。

验收：每个实时状态都能追溯到 Server、Worker、Git 或 Run Event；页面不得用固定动画或模拟数据表示运行中的 Agent。

## 10. 完成定义

以下条件全部满足才算 MVP 完成：

- [ ] 用户能从一个目标创建 Mission。
- [ ] Agent 能提交结构化计划，计划受轮次、证据与终止条件约束。
- [ ] 计划能生成 1 到 3 个真实 Workstream。
- [ ] 每个 Workstream 有独立 Agent Run 与租约。
- [ ] 每个写 Run 使用独立 Git worktree 与 branch。
- [ ] 开发者能实时看到计划、动作、阻塞、测试与产物。
- [ ] 每个实时状态都能追溯到 Server、Worker、Git 或 Run Event。
- [ ] 单 Run 失败不破坏其他 Run。
- [ ] 系统先执行确定性汇总，再按需启动有限范围 Synthesis Run。
- [ ] 汇总结果经过完整测试与人工验收。
- [ ] 旧数据、旧 API 与备份恢复仍然可用。
- [ ] 单 Agent Task 保留为兼容或诊断能力，而非产品主路径。

## 11. 风险清单

- 产品范围过大：用本清单锁 MVP，图片与音视频后置。
- 规划质量不稳定：结构化 Plan、确定性校验、人工批准、修订上限。
- Worktree 与进程泄漏：Run 强绑定 worktree，取消级联终止，启动扫描孤儿。
- 看板失去可信度：状态来源分层，心跳与动作分离，无数据显示未知或空闲。
- Synthesis 不可控：确定性 Coordinator 优先，冲突分类，有限范围 Agent，人工 Review。
- API Key 与权限风险：系统密钥库，明文不进前端、SQLite 与日志，Agent 最小权限。

## 12. 参考来源

- [产品方向基线](v0.3 research/minimap-v0.3-product-development-design.md)：第 5 节产品原则、第 9 节功能范围、第 14 节 MVP 定义。
- [技术研究与实施建议](v0.3 research/minimap-v0.3-astra-ultra-research-and-development-guidance.md)：第 3 节研究范围、第 8 节分阶段路线。
- [ADR-0001](adr/0001-mission-core-decisions.md)：规划边界、Worktree、真实看板、分层 Synthesis 四项核心决策。
- [技术迁移清单](multi-agent-mission-migration.md)：保留 / 改造 / 新增 / 废弃清单、阶段顺序与完成定义。
- [体验设计原则](Minimap 体验设计原则.md)：视觉与文案的长期约束。
