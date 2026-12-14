# Minimap v0.3 现状审计报告（第一轮）

> 审计对象：对照《Minimap-v0.3-MVP-开发清单-完整实施版》逐项检查当前仓库实现。
> 审计原则：只读检查，不做破坏性迁移；每个判断附文件与代码位置证据。
> 日期：2026-12-14
> 结论：当前系统是成熟的单 Agent Task 工作台，具备良好的安全、迁移与测试基础；但 Mission 数据层、Run 生命周期、Worktree、SSE、确定性 Synthesis 和后端能力标志均未实现，属于从「任务看板」向「Mission 控制台」的实质性扩展，而非小改。

## 0. 状态标记约定

- ✅ 已具备且可复用
- 🟡 部分具备，需改造
- ❌ 缺失
- ⚠️ 与目标架构冲突，必须重构

## 1. 当前架构概览

### 1.1 服务端

- 单文件 Node HTTP 服务：[server/index.js](server/index.js)，直接路由 + 内存状态 + SQLite 持久化。
- SQLite 使用 `node:sqlite`，已启用 WAL 与外键：`PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON`（[server/index.js](server/index.js:426)）。
- 已有版本化迁移框架 [server/migrations.js](server/migrations.js)，当前到版本 5，具备事务边界与幂等检测。
- 已具备鉴权（local / trusted-header / oidc）、限流、CSRF 校验、安全响应头、幂等键。

### 1.2 数据模型

现有表：`projects`、`tasks`、`task_events`、`memberships`、`peer_asks`、`idempotency_keys`、`task_steps`、`task_goals`、`task_dependencies`、`schema_migrations`。

### 1.3 Worker 与 MCP

- Worker：`worker/index.mjs`（CLI）+ `worker/runner.mjs`（单任务循环），支持 claim / heartbeat / release / run。
- MCP：9 个工具，全部以 Ticket 为边界，见 [mcp/tools.mjs](mcp/tools.mjs)。

### 1.4 前端

- `web/index.html` 内嵌旧深色主题，并链接暖色主题 [web/styles.css](web/styles.css)。
- `web/editorial.js` 通过后加载覆盖 `renderReports` / `setView` 实现首页与驾驶舱。

## 2. 逐阶段对照

### 阶段 0 基线证据（已执行）

- ✅ `npm test` 全部通过：Web 语法、API 集成、MCP 集成（9 工具）、安全集成、OIDC 集成、Worker 集成。
- ✅ `npm run backup` 生成并验证备份：`backups/minimap-2026-12-14T13-15-25-589Z.sqlite`。
- ✅ `npm run restore:drill` 通过：schema_version 5，integrity ok，演练未替换生产库；计数 projects=3、tasks=6、task_events=27、memberships=3、peer_asks=0、idempotency_keys=10。
- 结论：当前基线干净，可进入持久化重构。

### 阶段 0：冻结基线

- 🟡 测试脚本已存在：`npm test`、`integration`、`mcp:test`、`worker:test`、`oidc:test`、`security:test`、`smoke`、`web-syntax`（见 [package.json](package.json)）。
- ✅ 备份与恢复脚本已存在：`backup.mjs`、`restore.mjs`、`restore-drill.mjs`。
- 🟡 本轮尚未执行全量基线测试与恢复演练，需在动工前完成。

### 阶段 1：数据层与领域模型

- ❌ `missions`、`agent_profiles`、`mission_plans`、`agent_runs`、`run_events`、`artifacts` 均不存在。
- 🟡 `task_dependencies` 已存在（迁移 v3），可映射为 Workstream 依赖，但缺 `condition` 之外的更多语义与图遍历能力。
- 🟡 `peer_asks` 已存在，但只有 `task_id`，无 `mission_id` / `run_id`。
- ✅ `idempotency_keys` 已存在，但当前作用域为 `actor + key`，需要与 Mission / Run 写操作重新对齐。
- ⚠️ 持久化是全表删除重写式：`DELETE FROM ...` 后全量重新插入（[server/index.js](server/index.js:461)）。这与清单「不允许通过全量重写旧表的方式迁移新字段」「增量事务写入」直接冲突，是 Mission 数据层的首要重构点。

### 阶段 2：Runtime 能力模型、Provider Adapter 与安全边界

- ❌ 无 Runtime Capability Matrix。
- ❌ 无 Provider Adapter 抽象；当前只有 CLI Executor（Worker spawn 外部命令）。
- 🟡 已有 OIDC、trusted-header、HMAC、限流、密钥不进前端等安全基础。
- ❌ 无 API Agent Executor，无 `executor_session_id`、Provider 事件映射、费用与 Token 计量。
- ❌ 无 Agent Profile 概念，当前「Agent」只是 `tasks.dri` / `lease_owner` 字符串。

### 阶段 3：Mission / Plan / Run 生命周期与服务层

- ✅ Task 状态机已实现（ready / in_progress / waiting / parked / done / closed + 9 个 transition）。
- ❌ Mission、Plan、Agent Run 状态机均不存在。
- ❌ 无 Planner、Plan Validator、Scheduler、Run Supervisor。
- 🟡 Lease 与心跳已实现，可复用为 Run 租约的底层机制。
- 🟡 Worker 失败回写已有雏形（checkpoint + wait），但语义是 Task 级，不是 Run 级。

### 阶段 4：Worktree Manager 与代码隔离

- ❌ 无 Git Preflight。
- ❌ 无 Worktree Manager；`workspace` / `branch` 目前由调用方传参决定，无创建、校验、清理、provenance。
- ❌ 无 integration worktree、无 commit mapping。

### 阶段 5：Scheduler、Run Supervisor 与预算

- ❌ 无分层预算（Project / Mission / Run / Subagent）。
- ❌ 无 Subagent 治理。
- 🟡 Worker 已具备心跳、超时、进程树终止（Windows `taskkill /T /F`），可复用。

### 阶段 6：API、事件模型与 SSE

- ❌ 无 `/missions` 系列 API。
- ❌ 无 `run_events`，无 SSE，无事件游标与重放。
- 🟡 `/api/v1/context` 已有能力清单，但只包含 Task transition、context_pack、lease 相关能力（[server/index.js](server/index.js:765)），缺 `mission`、`multi_run`、`sse`、`artifact`、`worktree`、`synthesis`。
- ✅ 已有稳定错误码与幂等回放机制。

### 阶段 7：Worker 与 MCP

- ❌ 无 `--run-id` / `--mission-run` 模式。
- ❌ MCP 缺 `minimap_run_context`、`minimap_run_event`、`minimap_artifact`、`minimap_collaborate`、`minimap_run_complete`、`minimap_run_block`。
- ❌ MCP 无 Run 身份绑定，现有工具只校验 Ticket。
- ✅ 现有 9 个 MCP 工具的 schema、幂等键、只读标注较规范，可作新工具的模板。

### 阶段 8：确定性 Synthesis、验证与 Review

- ❌ 全部缺失：无 Synthesis 准入、无确定性集成、无 Review Pack、无 Accept / Reject / Revision。

### 阶段 9：测试体系与端到端验收

- 🟡 已有分层测试脚本与集成测试，但无 Mission E2E、无故障注入、无 SSE 测试。
- ✅ 已有 web-syntax、security、oidc、mcp、worker 等专项测试。

### 阶段 10：前端

- ⚠️ `editorial.js` 覆盖式架构仍在，与清单「停止后加载覆盖旧函数」冲突。
- ❌ 无 Mission 驾驶舱、Run 详情、Review Center、Agent Team 配置页。
- ❌ 实时依赖手动刷新，无 SSE。
- ✅ 暖色 Design Tokens 与空态文案基础已具备，可直接沿用。

### 阶段 11 与 12：可观测性、发布准备

- 🟡 已有结构化日志雏形与诊断脚本，但无 Run 级追踪字段。
- 🟡 已有备份恢复工具与发布脚本，但需覆盖 Mission 新表。

## 3. 关键风险与架构冲突

1. **全量重写式 persist 是最大技术债。** 任何 Mission 级高频写入（Run Event、心跳、Artifact）都不能建立在每次全表 DELETE + INSERT 上，必须先改为增量事务写入或 Outbox。
2. **Workstream 复用 Task 的边界未定。** 现有 `tasks` 有 `record_kind`、`blocked_by`、租约字段，具备复用基础，但 Plan 的 `plan_json` 与 `task_steps` / `task_goals` 关系需要 ADR 明确，避免两套计划来源。
3. **「Agent」概念需要实体化。** 现在 Agent 是自由字符串，Mission 需要 Agent Profile 与不可变快照，否则 Run 归属和权限不可审计。
4. **Worker 与 Executor 的职责需要分层。** 现有 runner 直接 spawn 命令并解析进程状态，Mission 需要 Adapter 契约、Runtime Session ID、结构化事件和恢复语义。
5. **前端事实来源必须切换。** 目前只有轮询与本地状态，Mission 看板需要 SSE + 服务端权威状态。

## 4. 按依赖排序的实施任务清单

1. 冻结基线：跑通全部现有测试、完成备份与恢复演练、记录 schema 版本。
2. 重构持久化：把全表重写改为实体级增量事务写入，并引入 Outbox 支持关键状态与事件同事务落库。
3. 数据层：新增 `missions`、`agent_profiles`、`mission_plans`、`agent_runs`、`run_events`、`artifacts`，扩展 `peer_asks` 与 `task_dependencies`。
4. Agent Profile 与 Provider Adapter：先 CLI Executor，再 API Agent Executor；建立 Runtime Capability Matrix。
5. Mission / Plan / Run 状态机与 Plan Validator（确定性优先）。
6. Worktree Manager 与 Git Preflight。
7. Scheduler 与分层预算。
8. API、事件模型与 SSE（含 `/context` 能力标志与错误码）。
9. Worker `--run-id` 模式与 MCP Run 工具。
10. 确定性 Synthesis、Review Pack 与人工验收。
11. E2E 与故障注入测试。
12. 前端架构改造与 Mission 驾驶舱 / Run 详情 / Review Center。
13. 发布准备：迁移演练、备份恢复、兼容回归、文档更新。

## 5. 后续行动

本报告为第一轮审计结论，只读未改。下一步建议先补两份基线证据：执行 `npm test` 与备份恢复演练；然后进入第 4 节任务 1 和任务 2，优先解除全量重写式持久化这一阻塞项。
