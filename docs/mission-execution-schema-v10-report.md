# Minimap v0.3 子阶段 1.3 Execution Data Model / Schema Migration v10 实施报告

## 1. Git 起始基线

| 项目 | 基线 |
|---|---|
| 分支 | `main` |
| HEAD | `57454697eebb23870596370d89f2b16a6db18b6d` |
| Commit | `feat(mission): implement planning and governance repositories` |
| 工作区 | 干净 |
| 远端关系 | `main...origin/main`，0 ahead / 0 behind |
| 起始 Schema | v9 |

本轮未执行真实业务数据库迁移，未修改默认 `var/` 数据，未执行 Git Commit/Push。

## 2. 实际实现范围

本轮完成：

- Schema v10 增量 Migration。
- `agent_runs` 逻辑 Run / Attempt 数据模型。
- `run_events` Mission 级事件流与 Runtime Subagent 事件身份。
- `artifacts` 元数据、内容身份和验证结果模型。
- `human_decisions.run_id` 低风险可选增量关联。
- 对应复合外键、唯一索引、CHECK、不可变触发器和 append-only 保护。
- Runtime 初始化路径与 `schema.sql` 路径等价性验证。
- v8/v9 到 v10 升级、历史数据保留、冲突检测和事务回滚测试。
- 备份恢复与摘要验证纳入三个新实体。

本轮未实现 Agent Run / Run Event / Artifact Repository、完整状态机、Scheduler、Run Supervisor、Provider Adapter、Worktree Manager、SSE、Mission API 或 Worker/MCP 新执行模式。

## 3. 文件变更清单

修改：

- `schema.sql`：增加 v10 表、字段、索引和 17 个 v10 触发器；为 `human_decisions` 追加 `run_id`。
- `server/migrations.js`：新增 Migration 10、结构兼容前置校验、DDL 事务、后置完整性校验和故障回滚。
- `tools/test-all.mjs`：注册 Migration 10 专项套件。
- `tools/migration-v8-test.mjs`：将完整迁移链终点精确更新到 v10，保留 Migration 8 断言。
- `tools/migration-v9-test.mjs` 保留 v9 历史兼容与回填断言及 `human_decisions` 完整 DDL 比对，更新完整链版本期望。
- `tools/persistence-step6-fingerprint-test.mjs`：更新完整迁移链版本断言至 v10。
- `tools/persistence-final-drill.mjs`：加入代表性 Agent Run、Run Event、Artifact 和 Run-linked Decision 数据，验证恢复、摘要和 v10 负向约束。
- `tools/restore-drill.mjs`：将三个 v10 实体纳入计数、表摘要和 v10 guard trigger 校验。

新增：

- `tools/migration-v10-test.mjs`
- `docs/mission-execution-schema-v10-report.md`

未修改 `server/index.js`、`server/repository.js`、`server/mission-domain.js`、Worker、MCP 或前端。

## 4. `agent_runs` 字段设计

### 4.1 身份、归属与类型

- `id`：Run 主键，非空文本。
- `project_id`、`mission_id`、`agent_profile_id`：非空文本。
- `task_id`、`plan_id`：可空文本；由 Run 类型和触发器约束组合。
- `run_type`：`planner`、`reviewer`、`execution`、`synthesis`、`integration`、`verification`。
- `attempt`：正安全整数，1 到 9007199254740991。
- `logical_run_key`：非空文本，最长 256 字符。

`integration` 依据产品文档中的独立 Integration Worktree 和 Integration Run 语义增加；其余五类来自本轮明确要求。

### 4.2 配置快照

- `provider`、`executor_type`、`model`
- `reasoning_level`
- `agent_profile_version`
- `profile_snapshot_json`

`profile_snapshot_json` 必须为 JSON Object，大小不超过 65,536 字节。插入触发器要求：

- `snapshot_schema_version` 为正安全整数。
- `profile_id`、`profile_version` 与 Run 列一致。
- `name`、`role` 为非空字符串。
- `provider`、`executor_type`、`model`、`reasoning_level` 与 Run 列一致。
- `capabilities`、`permission_scope`、`budget` 为 Object。
- `credential_ref` 仅允许 null、`env:`、`keychain:`、`secret:`、`vault:` 引用。
- 快照与插入时 `agent_profiles` 行的版本和配置一致。

Profile 后续更新、禁用或归档不会修改历史 Run。快照不可变，不存储明文 Key、Token 或密码。

### 4.3 生命周期与并发

- `state`：`pending`、`dispatching`、`running`、`waiting_input`、`blocked`、`completed`、`failed`、`cancelled`
- `version`：正安全整数，供后续乐观并发更新。
- `created_at`、`updated_at`
- `started_at`、`ended_at`、`last_heartbeat_at`
- `exit_code`：null 或有符号安全整数。
- `failure_code`、`failure_summary`

基础一致性：

- `pending` 不得已有 `started_at`。
- `running`、`waiting_input`、`completed` 必须有 `started_at`。
- `completed`、`failed`、`cancelled` 必须有 `ended_at`，非终态不得有 `ended_at`。
- 终态不得保留 Run Lease。
- `failed` 必须有 `failure_code`。
- `completed` 不得保留 failure 字段。
- 非终态不得记录 `exit_code`。

DB 只保证上述基础一致性；合法状态迁移由后续 Run Supervisor 实现。

### 4.4 Runtime、进程与独立 Run Lease

- `executor_session_id`
- `process_id`：null 或正安全整数。
- `worker_id`
- `lease_owner`、`lease_expires_at`
- `lease_generation`：非负安全整数。

Run Lease 与 Task Lease 是独立层级。两者表、字段和条件更新互不复用，本轮没有让旧 Worker 读取或更新 `agent_runs` 的代码路径。

### 4.5 工作区与结果身份

- `workspace_mode`：`read_only`、`write`、`integration`
- `worktree_path`
- `branch`
- `base_commit`
- `head_commit`
- `workspace_summary_json`：JSON Object，最大 65,536 字节。
- `execution_log_ref`

`worktree_path` 和 `branch` 可为 NULL，允许 pending 阶段尚未分配 Worktree。已分配的 worktree path 与 branch 分别由部分唯一索引保证唯一；非空 workspace identity 一旦写入后不可更改。`head_commit` 允许从 NULL 一次性赋值，此后不可改写。

## 5. `run_events` 字段设计

- `id`：全局唯一事件 ID / 主键。
- `project_id`、`mission_id`：非空归属。
- `run_id`：可空；NULL 表示 Mission 级事件。
- `runtime_agent_id`：可空 Runtime 原生 Subagent 身份；非空时必须有父 `run_id`。
- `type`：非空、最长 128 字符，不设枚举，以便增加普通事件类型无需 Migration。
- `sequence`：Mission 内正安全整数。
- `source`：非空来源名称，例如 server、worker、executor、runtime_subagent、git、test_runner。
- `source_runtime`：可空 Runtime 名称。
- `summary`：非空文本，UTF-8 长度不超过 4,096 字节。
- `payload_json`：JSON Object，最大 65,536 字节，不用于保存完整思维链、高频原始日志或二进制大文件。
- `created_at`
- `request_id`：可空来源请求身份。

数据库保证：

- 主键 `id` 唯一。
- `UNIQUE(mission_id, sequence)`。
- `(project_id, mission_id, run_id)` 复合外键保证 Run Event 与 Run 的 Project/Mission 一致。
- Mission 级事件的 `run_id`、`runtime_agent_id` 可为 NULL。
- Runtime Subagent 事件不得缺少父 Run。
- UPDATE、DELETE、`INSERT OR REPLACE` 均被阻止，事件为 append-only。

事件类型不设封闭枚举，当前支持 Mission、Run、Subagent、Worktree、Executor、Test、Artifact 和未来扩展事件。

## 6. `artifacts` 字段设计

- `id`：Artifact 主键。
- `project_id`、`mission_id`
- `run_id`：可空；NULL 表示 Mission 级产物。
- `artifact_type`：非空扩展文本，支持 implementation、patch、diff_summary、test_report、verification_report、interface_contract、execution_log、synthesis_report、review_pack 及未来类型。
- `name`
- `storage_kind`：`relative_path` 或 `opaque_ref`。
- `storage_ref`
- `checksum_algorithm`：MVP 固定为 `sha256`。
- `checksum`：64 位小写十六进制。
- `size_bytes`：非负安全整数。
- `mime_type`
- `commit_id`
- `metadata_json`：JSON Object，最大 65,536 字节。
- `verification_status`：`pending`、`verified`、`failed`。
- `verification_result_json`：可空 JSON Object，最大 65,536 字节。
- `verified_at`
- `created_by`
- `created_at`

内容身份与验证结果分离：

- 内容字段、归属、storage ref、checksum、size、commit、metadata、创建人和创建时间插入后不可修改。
- 验证状态、验证结果和验证时间可以更新。
- `pending` 不得已有验证结果；`verified` / `failed` 必须同时具有结果与时间。
- Artifact 不得 DELETE 或被 `INSERT OR REPLACE` 覆盖。

相对路径触发器拒绝 POSIX/Windows 绝对路径、盘符路径、UNC 路径、`..` 与包含 `..` 路径段。`opaque_ref` 由未来 Artifact Store 负责解析和隔离。符号链接、Junction、项目存储根目录和跨项目读取仍需 Artifact Store 在实际访问时验证。

## 7. 实体关系和外键设计

```text
projects
  └── missions
        ├── mission_plans
        ├── agent_profiles
        ├── tasks (Workstream)
        └── agent_runs
              ├── run_events
              ├── artifacts
              └── human_decisions.run_id (optional)

agent_runs ── run_events ── Mission 级 run_id = NULL
agent_runs ── artifacts  ── Mission 级 run_id = NULL
```

主要复合外键：

- `agent_runs(project_id, mission_id)` → `missions(project_id, id)`
- `agent_runs(project_id, agent_profile_id)` → `agent_profiles(project_id, id)`
- `agent_runs(project_id, mission_id, task_id)` → `tasks(project_id, mission_id, id)`
- `agent_runs(project_id, mission_id, plan_id)` → `mission_plans(project_id, mission_id, id)`
- `run_events(project_id, mission_id, run_id)` → `agent_runs(project_id, mission_id, id)`
- `artifacts(project_id, mission_id, run_id)` → `agent_runs(project_id, mission_id, id)`
- `human_decisions.run_id` → `agent_runs(id)`，并由触发器验证 Project/Mission。

`agent_runs` 显式声明 `UNIQUE(project_id, mission_id, id)`，为事件和产物复合外键提供可解析父键。所有关系使用 `ON DELETE RESTRICT`，且 Run、Event、Artifact 另有硬删除保护。

## 8. Attempt 逻辑身份与唯一性

不新增 `agent_run_attempts` 子表。每次真实执行尝试就是一条独立 `agent_runs` 行，通过以下字段保留历史：

- `attempt`
- `logical_run_key`
- `agent_profile_id`
- `agent_profile_version`
- `profile_snapshot_json`

唯一约束：

```sql
UNIQUE (mission_id, logical_run_key, attempt)
```

执行型 Run：

```text
logical_run_key = "workstream:" || task_id
```

该值由触发器强制，不能因 Agent Profile 更换或调用方传参而改变。重复 attempt、更改逻辑键绕过重复限制、缺少 Task/Plan 的 Execution Run 均被拒绝。

非执行 Run 的 `logical_run_key` 必须使用 `<run_type>:` 前缀和稳定后缀，例如：

```text
planner:initial
reviewer:security
synthesis:main
integration:main
verification:main
```

同一 Mission 可以有多个 Reviewer、Synthesis、Integration、Verification 逻辑单元；每个逻辑单元内 attempt 唯一。

## 9. 无 Task Run 处理

- Planner Run 允许 `task_id = NULL`、`plan_id = NULL`，可在批准 Plan 尚不存在时创建。
- Reviewer、Synthesis、Integration、Verification 允许无 Task。
- 非执行 Run 如果显式绑定 Task，则必须同时提供该 Task 的 `source_plan_id`。
- Execution Run 必须同时绑定 Task 与 Plan。
- Execution Run 创建时 Plan 必须为 approved，且必须等于 Task 的 `source_plan_id`。
- 已存在历史 Run 在 Plan 后续 superseded 后保持不变；新的 Execution Run 不能继续使用已 superseded Plan。

## 10. Agent Profile 不可变快照

Run 创建时快照来自 v1.2 `buildAgentProfileSnapshot` 契约，保存：

- Agent Profile ID、Name、Role、Version
- Provider、Executor Type、Model、Reasoning Level
- Capabilities、Permission Scope、Budget
- 非秘密 Credential Reference

Run 后续只读该快照。`agent_runs` trigger 在插入时验证快照与当前 Profile 版本及配置一致；快照和直接配置列之后不可更新。Profile 修改不会回写任何历史 Run。

## 11. Mission 级事件序列与后续原子分配

`run_events` 使用 Mission 级共享序列：

```sql
UNIQUE (mission_id, sequence)
```

顺序游标查询：

```sql
SELECT *
FROM run_events
WHERE mission_id = ?
  AND sequence > ?
ORDER BY sequence;
```

数据库唯一约束只防止重复和覆盖，不负责生成 sequence。后续 Repository 应在同一个 `BEGIN IMMEDIATE` 写事务中：

1. 读取 Mission 当前最大 sequence，或读取 Mission sequence counter。
2. 计算 `current + 1`。
3. 写入事件。
4. 同一事务提交业务状态变化和事件。

MVP 可先用事务内 `COALESCE(MAX(sequence), 0) + 1`，并把唯一约束作为最终防线；并发失败必须整体回滚并由事务级幂等机制重试或返回冲突。不得在独立事务、内存数组或每个 Run 内分配 Mission sequence。

本轮不实现 sequence 分配、Outbox 或 SSE。

## 12. Artifact 内容身份与验证结果

内容身份由以下不可变字段构成：

```text
project_id
mission_id
run_id
artifact_type
name
storage_kind
storage_ref
checksum_algorithm
checksum
size_bytes
mime_type
commit_id
metadata_json
created_by
created_at
```

验证结果字段可更新，但必须满足状态组合约束。当前仅保存最新验证结果，不建立独立验证历史表；后续正式验证服务若需要保留多次验证审计，应新增独立验证记录，而不是覆盖内容身份。

## 13. 数据库约束与应用层职责边界

数据库直接保证：

- 外键存在与 Composite Project/Mission/Plan/Task 归属。
- Execution Run 的 Task/Plan 来源一致和 Plan 创建时 approved。
- Profile 快照结构、秘密引用前缀及与当前 Profile 版本一致。
- Attempt、Task Lease Generation、Run Lease Generation、序列、时间字段和数值边界。
- Event 全局 ID、Mission sequence 唯一和 append-only。
- Artifact checksum、size、JSON、验证状态一致性和内容身份不可变。
- Run / Event / Artifact 硬删除保护以及 `INSERT OR REPLACE` 防护。

后续应用层负责：

- Run 状态机与合作式取消。
- Run Lease Claim / Heartbeat / Release / Recover 的 generation 条件更新。
- Mission sequence 原子分配与事件业务幂等。
- Agent Profile 当前状态是否允许新调度。
- Artifact Store 路径根目录、符号链接/Junction、跨项目读取、文件存在性和 SHA-256 内容复算。
- Worktree Manager 的绝对路径根、Git worktree/branch 创建与冲突处理。
- 调用者认证、授权、Request ID、幂等回放和审计。

## 14. Migration v10 升级与失败回滚

Migration 10 在 `BEGIN IMMEDIATE` 内执行：

1. 检查 Migration 9 的 `human_decisions` 存在。
2. 对所有预期同名的表、索引和触发器进行兼容结构校验。
3. 创建三张表和核心索引/触发器。
4. 若缺少 `human_decisions.run_id`，增量 `ALTER TABLE` 添加可空外键与 CHECK。
5. 创建 human decision Run 索引与触发器。
6. 执行结构后置校验、`PRAGMA integrity_check`、`PRAGMA foreign_key_check`。
7. 全部通过后写入 `schema_migrations.version = 10` 并提交。

Migration 10 不重建 `tasks`、`human_decisions` 或其他历史表。

故障注入验证：

- 同名冲突 `agent_runs` 表：迁移前中止。
- 同名冲突索引/触发器：迁移前中止。
- DDL 全部完成后，通过测试触发器拒绝写入 version 10：整个事务回滚，新表、索引、触发器、`human_decisions.run_id` 均消失，版本仍为 9，历史数据不变。
- 移除故障后重新执行成功。

## 15. Runtime Schema 与 `schema.sql` 等价性

专项测试比较：

- Runtime 基础 Schema + Migration 1–10。
- `schema.sql` + 完整 Migration 链。
- v8 -> v10。
- v9 -> v10。

比较内容包含：

- 所有表列、类型、NOT NULL、默认值、主键。
- 所有外键及删除策略。
- 所有显式/唯一/部分索引。
- 所有触发器规范化 SQL。
- v10 新表完整 DDL。

四类路径通过结构等价验证。

## 16. 旧 Task、API、MCP、Worker 兼容性

- Legacy Task `mission_id = NULL` 继续使用 `tasks.blocked_by`。
- Mission Task 与 v9 trigger 语义不变。
- v9 的 Charter、Profile、Mission、Plan、Human Decision 数据在 v10 升级后逐项保留。
- 旧 Task API、MCP、Worker、Lease Generation、OIDC、Security 和 Planning Repository 测试全部继续通过。
- 没有新增 Agent Run HTTP、MCP 或 Worker 入口，因此旧 Worker 不会自动获得 Mission Run 权限。
- `human_decisions.run_id` 为可空增量列，历史 Decision 保持 `run_id = NULL`。

## 17. 自动化测试真实结果

均使用隔离内存数据库或临时数据库：

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node --check server/migrations.js` | 0 | PASS |
| `node tools/migration-v10-test.mjs` | 0 | PASS |
| `node tools/migration-v9-test.mjs` | 0 | PASS |
| `node tools/migration-v8-test.mjs` | 0 | PASS |
| `node tools/mission-repository-test.mjs` | 0 | PASS，295 assertions |
| `npm test` | 0 | PASS，19/19 套件 |

Migration v10 专项覆盖迁移正确性、冲突与故障回滚、Agent Run、Run Event、Artifact、Human Decision Run relation、SQLite 类型边界、append-only/REPLACE 防护及 `EXPLAIN QUERY PLAN` 索引使用。

## 18. 备份恢复与摘要一致性

`npm run verify:persistence` 退出码 `0`：

- 源 Schema：v10
- 恢复 Schema：v10
- `integrity_check`: `ok`
- `foreign_key_check`: 0 violations
- v9 guard triggers：30
- v10 guard triggers：17
- 恢复后计数包含：
  - `agent_runs`: 1
  - `run_events`: 2
  - `artifacts`: 2
  - Run-linked `human_decisions`: 1，另有历史 null-run Decision
- 所有表摘要与源数据库一致。
- 恢复后 Agent Run、Run Event、Artifact 和 Decision 的不可变/append-only 负向约束仍有效。

## 19. 已知限制、技术债务和风险

### P0

无已知 P0 缺陷。

### P1

- Mission sequence 仅由唯一约束保护，尚未提供原子分配 Repository；后续实现必须在 `BEGIN IMMEDIATE` 内分配并提交，不能只在内存或独立事务中计算。
- 旧 Task API/MCP 与 Mission Run 执行身份尚未接通；未来执行入口必须以 Run ID、Run Lease 和 generation 为身份，不能把旧 Task Lease 自动映射为 Run 执行权。

### P2

- 非执行 Run 的 `logical_run_key` 后缀由调用方提供，数据库保证 run-type 前缀和 attempt 唯一，但无法判断业务上两个不同后缀是否代表同一逻辑单元；后续 Service 必须使用确定性分配规则。
- Artifact 相对路径仅做词法防穿越；符号链接、Junction、存储根目录和跨项目隔离必须由 Artifact Store 实现。
- Artifact 当前只保存最新验证结果，没有多次验证历史；后续若需要审计所有验证尝试，应增加单独验证记录表。
- Run 状态表和基础 CHECK 不包含完整转换图，非法状态转换仍需 Run Supervisor 的条件更新与服务测试。

### P3

- `event.type`、`artifact_type` 和 `source` 采用扩展文本并由应用层维护规范命名，避免普通扩展频繁 Migration，但需要未来类型字典和测试夹具。

## 20. 留给子阶段 1.4 的 Repository 接口建议

- `createAgentRun(input)`：同一事务内读取 Profile、验证版本与状态、生成 Snapshot、解析 Execution Task/Plan、自动分配 attempt。
- `transitionAgentRun({ runId, expectedVersion, toState, ... })`：字段级条件更新，不提供任意字段通用更新。
- `claimRunLease`、`renewRunLease`、`releaseRunLease`、`recoverExpiredRunLeases`：独立 Run Lease generation。
- `appendRunEvent({ missionId, runId, runtimeAgentId, type, ... })`：与业务状态变化同事务，Mission sequence 原子分配。
- `createArtifact(input)` 与 `recordArtifactVerification({ artifactId, expectedVersion, outcome, ... })`：内容身份插入后只允许更新验证字段。
- `createHumanDecision({ ..., runId })`：保持 `run_recovery` 必须绑定 Run。
- `listMissionRuns`、`listRunEventsAfterCursor`、`listRunArtifacts`：全部接受显式 Project/Mission 作用域。
- 不将 Run Event 或 Artifact 历史全量加载到现有内存 State；按需查询 SQLite。

## 最终交付状态

子阶段 1.3 的 Schema v10、Migration、约束、专项测试、兼容性调整与备份恢复验证已完成。生产 Repository、Scheduler、Worker、MCP 和 Mission API 未越界实现。

### 1.3 独立审查后的复验

在本地未提交的 v10 草案上修复以下问题。此修订以 v9 为升级起点，不会改写已标记 v10 的数据库。未发布草案若另有试用数据库，应单独评估，不能假设重复运行会更新旧 v10。

| 编号 | 修复与验证 |
|---|---|
| A1 | 三张新表采用 WITHOUT ROWID，拒绝工作区分配冲突及旧决策的 rowid 替换。在关闭递归触发器的连接上检查原行保留。 |
| A2 | 按 SQLite 名称比较规则检查冲突，迁移后要求全部目标对象存在。验证大小写不同的错误触发器和索引能引起回滚，排除冲突后可重试。 |
| A3 | 快照拒绝重复 JSON 键。按路径、类型和值比对嵌套配置，允许对象属性重排，保留数组顺序。 |
| A4 | 恢复决策若提供 Task 或 Plan，必须与目标 Run 一致。保留可省略的引用和历史 NULL 行。 |
| A5 | 产物摘要要求 64 个小写十六进制字符和 64 字节 TEXT，排除 NUL 后缀及 BLOB。 |

独立检查由 1/11 变为 11/11，正式 v10 套件已纳入回归用例。Node 24.18.0 本机复跑 19/19 套件与备份恢复演练通过，恢复后 17 个 v10 触发器齐全。未对实际业务库运行迁移，未提交或推送。以上结果对应 1.3 工作区，不代表 1.4 验收。
