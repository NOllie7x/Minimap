# 现有数据模型增量持久化重构：审计与实施计划

> 配套 ADR：`adr/0002-incremental-persistence.md`
> 状态：正式验收通过并关闭（2026-12-15）；独立审计基准 Commit：`2b77a232c12f963a69bab20c477db4f014b4686a`
> 日期：2026-12-14
> 当前动作：项目负责人已正式批准关闭本轮持久化重构；停止本轮开发操作

## 补充约束（用户已确认）

1. **幂等性原子提交：** 业务实体变更、`task_events` 写入、幂等响应记录必须在同一个 SQLite 事务中提交；覆盖重复请求、事务失败和异常回滚测试。
2. **内存状态一致性：** SQLite 是持久化事实来源，内存 `state` 是运行时读模型。采用「先登记变更、同步提交、失败后按数据库重建内存」策略；Repository 写入路径内不得出现 `await`，以保证单线程服务器不会把未提交状态暴露给其他请求；事务失败后必须保证内存与数据库重新一致。
3. **并发写入：** 每个写请求持有独立 UnitOfWork，所有实体写入串行化到 `BEGIN IMMEDIATE` 事务内；单连接同步 `DatabaseSync` 下请求天然串行，`busy_timeout` 为未来多连接提供等待与失败策略，避免状态覆盖。
4. **隐藏写路径：** `GET /leases/mine` 中的 `recoverExpiredLeases()` 必须纳入 Repository 事务管理；第一阶段保留现有 API 行为，不扩大修改范围。
5. **悬空数据表：** 第一阶段不删除 `task_steps`、`task_goals`、`task_dependencies`，也不改变它们的数据来源；明确当前实际运行时使用的数据模型，为后续单独 ADR 留出空间。
6. **Repository 约束：** 所有业务状态修改、`addEvent()`、`clearLease()` 等写操作必须经过明确的 UnitOfWork 事务管理，不再依赖调用方自觉执行 `persist()`。

## 1. 审计结论摘要

1. `persist()` 是全量重写：先 `DELETE` 6 张表，再从内存全量 `INSERT`。
2. 一个带幂等键的写请求会落库两次：业务变更一次，`writeResult()` 的幂等键记录一次。
3. 内存状态是唯一事实源，SQLite 只作为镜像；读取全部走内存。
4. `task_steps`、`task_goals`、`task_dependencies` 三张表由迁移框架创建，但运行时既不读取也不写入，属于悬空表。
5. `recoverExpiredLeases()` 在 `GET /leases/mine` 里也会触发写操作，是隐藏写路径。
6. 所有写操作最终都调用 `persist()`；`addEvent()`、`clearLease()` 只改内存，依赖调用方随后持久化，存在未来绕过风险。

## 2. persist() 完整实现

位置：[server/index.js](server/index.js:458)。

```text
BEGIN IMMEDIATE
  DELETE FROM task_events
  DELETE FROM peer_asks
  DELETE FROM memberships
  DELETE FROM tasks
  DELETE FROM projects
  DELETE FROM idempotency_keys
  INSERT INTO projects ...
  INSERT INTO tasks ...
  INSERT INTO task_events ...
  INSERT INTO memberships ...
  INSERT INTO peer_asks ...
  INSERT INTO idempotency_keys ...
COMMIT
```

## 3. persist() 调用点

| 调用点 | 业务操作 |
| --- | --- |
| [server/index.js](server/index.js:446) | 从旧 JSON 导入后一次性持久化 |
| [server/index.js](server/index.js:532) | 过期租约恢复 |
| [server/index.js](server/index.js:771) | 创建项目 |
| [server/index.js](server/index.js:781) | 归档项目 |
| [server/index.js](server/index.js:787) | 恢复项目 |
| [server/index.js](server/index.js:792) | 新增或更新成员 |
| [server/index.js](server/index.js:829) | 领取租约 |
| [server/index.js](server/index.js:843) | 创建任务 |
| [server/index.js](server/index.js:860) | 归档任务 |
| [server/index.js](server/index.js:872) | 恢复任务 |
| [server/index.js](server/index.js:885) | 租约心跳 |
| [server/index.js](server/index.js:899) | 释放租约 |
| [server/index.js](server/index.js:917) | 任务活动（update / handoff / checkpoint） |
| [server/index.js](server/index.js:931) | 任务状态流转 |
| [server/index.js](server/index.js:937) | 创建 Peer Ask |
| [server/index.js](server/index.js:941) | 回答 Peer Ask |
| [server/index.js](server/index.js:735) | `writeResult()` 写入幂等键记录 |

## 4. 内存状态与数据库表对应关系

| 内存字段 | 数据库表 | 说明 |
| --- | --- | --- |
| `state.projects` | `projects` | 全量镜像 |
| `state.tasks` | `tasks` | 全量镜像，加载时补充 `ticket` |
| `state.events` | `task_events` | 全量镜像，JSON 字段在边界转换 |
| `state.memberships` | `memberships` | 全量镜像 |
| `state.asks` | `peer_asks` | 全量镜像，JSON 字段在边界转换 |
| `state.idempotency` | `idempotency_keys` | 键为 `actor:key`，持久化为两列 |
| `state.next_numbers` | 无表 | 加载时从 `tasks` 推导 |
| `state.schema_version` | 无表 | 当前恒为 2，与数据库迁移版本无关 |

悬空表：

- `task_steps`、`task_goals` 由迁移 v2 创建，运行时无读写。
- `task_dependencies` 由迁移 v3 创建，只在迁移时从 `blocked_by` 回填一次，之后新建的 `blocked_by` 不再同步。

第一阶段不处理悬空表，只记录为已知问题；Mission 数据层阶段再决定复用或废弃。

## 5. 业务操作与数据库实体映射

| 操作 | projects | tasks | task_events | memberships | peer_asks | idempotency |
| --- | --- | --- | --- | --- | --- | --- |
| 创建项目 | +1 | - | - | +1 | - | +1 |
| 归档/恢复项目 | U1 | - | - | - | - | +1 |
| 成员新增/更新 | - | - | - | +1/U1 | - | +1 |
| 领取租约 | - | U1 | +1 | - | - | +1 |
| 过期恢复（可能多个） | - | UN | +N | - | - | - |
| 创建任务 | - | +1 | +1 | - | - | +1 |
| 归档/恢复任务 | - | U1 | +1 | - | - | +1 |
| 心跳 | - | U1 | - | - | - | +1 |
| 释放租约 | - | U1 | +1 | - | - | +1 |
| 活动记录 | - | U1 | +1 | - | - | +1 |
| 状态流转（含依赖释放） | - | U1..N | +1..N | - | - | +1 |
| 创建 Ask | - | U1 | +1 | - | +1 | +1 |
| 回答 Ask | - | U1 | +1 | - | U1 | +1 |

说明：`+` 插入、`U` 更新、`N` 为动态数量；幂等键仅在请求带 `Idempotency-Key` 时写入。

## 6. 增量写入设计

### 6.1 Repository + 请求级 Unit of Work

新增 `server/repository.js`，提供显式实体写入函数，并统一管理当前请求的事务：

- `createProject(project, membership)`
- `updateProject(project)`
- `upsertMembership(member)`
- `createTask(task, event)`
- `updateTask(task)`
- `appendEvent(event)`
- `createAsk(ask, task, event)`
- `updateAsk(ask, task, event)`
- `saveIdempotency(actor, key, record)`

每个函数内部：

1. 同步更新内存 `state`（保持读路径不变）。
2. 在 Unit of Work 中登记确切的 SQL 语句与参数。

### 6.2 事务与提交

- 每个写请求打开一个事务；`writeResult()` 不再单独提交幂等键。
- `BEGIN IMMEDIATE` 包裹本次请求登记的全部 `INSERT` / `UPDATE` / `DELETE`。
- 提交成功后向调用方返回响应。
- 失败时 `ROLLBACK`，并重新加载内存状态，确保内存与数据库一致。

### 6.3 删除语义

- 现有业务没有硬删除，只有软归档；显式 `DELETE` 目前只服务于真实实体移除与幂等键清理。
- 由于启用了外键，删除 `projects` 时若存在关联 `tasks`，数据库会拒绝；这正是期望行为，并纳入测试。
- `idempotency_keys` 未来增加 TTL 清理时，走显式 `DELETE`，不复用全表重写。

### 6.4 并发与回滚

- 当前为单进程、单 `DatabaseSync` 连接；同步 API 与 `BEGIN IMMEDIATE` 足以串行化本阶段请求。
- 设置 `busy_timeout`，为未来多连接做准备。
- 回滚后内存重建依据数据库为准，不手工回放内存对象，避免不一致。

## 7. 直接修改内存但绕过持久化的路径

- `addEvent()` 与 `clearLease()` 只改内存，当前所有调用方都会随后 `persist()`，但该约束是隐式的。
- 改造后这两类辅助函数不再直接暴露；事件追加与租约清理必须通过 Repository 登记。
- `recoverExpiredLeases()` 是 GET 请求中的隐藏写路径，改造后保留行为，但明确标记为写操作并使用 Repository。

## 8. Outbox 独立设计

第一阶段不实现 Outbox，只定义边界。

### 8.1 职责

- `outbox` 是传输可靠性机制：保证「数据库已提交的事件」最终被投递到订阅方（如 SSE）。
- 它解决的是「业务提交成功，但广播失败或进程崩溃」的问题。

### 8.2 与 run_events 的边界

- `run_events` 是领域事件日志：执行事实的权威历史，append-only，可长期保留，可被查询和审计。
- `outbox` 是短生命周期投递队列：记录待广播消息与投递状态，投递成功后即可清理或归档，不是领域历史。
- `outbox` 行引用领域事件（例如 `event_id`），不复制完整事件载荷，避免双份存储。
- 阶段一先做到「状态变更 + 领域事件」同一事务落库；Mission 阶段引入 SSE 时，再加 `outbox` 表与投递器。

## 9. 实施步骤

每步完成后运行对应测试，全部完成后运行 `npm test`。

> 实施说明：原始拆分作为初始规划保留；实际推进中，第 3 步已完成 Tasks、Task Events、Peer Asks、Task 乐观锁、Lease 生命周期与 `GET` 隐藏写路径、旧 JSON 导入的 Repository 迁移，并删除了 `persistLegacy()`。

1. 新增 `server/repository.js` 骨架与 `busy_timeout` 配置，不接入业务。
2. 迁移 `projects` + `memberships` 写路径，运行 API 集成测试。
3. 迁移 `tasks` 写路径（创建、归档、恢复、活动、流转），运行 API 集成测试。
4. 迁移 `task_events` 追加与 `peer_asks` 写路径，运行 API 与 MCP 集成测试。
5. 迁移租约路径与 `recoverExpiredLeases`，运行 Worker 集成测试。
6. 把幂等键写入并入请求事务，运行安全集成测试。
7. 移除旧 `persist()` 全量重写，运行完整 `npm test`。

## 10. 验收清单

- [x] 完整 `npm test` 通过。
- [x] 数据库完整性检查通过（`PRAGMA integrity_check`）。
- [x] 外键约束生效：删除有任务的项目被拒绝。
- [x] 软删除行为不变：归档不丢失数据。
- [x] 事务回滚：人为制造写入失败后，数据库与内存状态一致。
- [x] 服务重启后数据一致：重启前后项目、任务、事件、成员、Ask、幂等键无变化。
- [x] 幂等键与业务写入原子：同一请求崩溃窗口内不会出现「业务已提交、幂等未提交」。
- [x] 备份与恢复演练通过。

## 11. 当前实施进度

### 2026-12-14

- 第 3 步最终验收通过并正式关闭。
- Tasks、Task Events、Peer Asks 已迁移至 Repository。
- Task 与 Event 的事务一致性已经建立。
- Peer Ask 创建和回答具备跨实体原子提交。
- Task 乐观锁已进入真实 Repository。
- Lease 生命周期和 `GET` 隐藏写路径已经迁移。
- 旧 JSON 导入已迁移至 Repository。
- `persistLegacy()` 已彻底删除。
- 专项测试、完整 `npm test`、数据库完整性和恢复演练均通过。

保留技术债（非阻塞，本轮不扩大修改范围）：

1. Task 业务与幂等记录仍为两阶段提交，第 6 步处理。
2. 当前尚未验证多个独立服务端进程竞争同一 SQLite 数据库。
3. `request_id` 的新行为需要继续保持回归覆盖。
4. `hydrateState()` 全量重建内存的性能问题暂时接受。

当前动作：暂停代码修改，等待下一阶段任务。

### 2026-12-15

- 第 6 步阶段一验收通过：Task/Lease/Peer Ask 业务变更、事件与幂等响应记录统一在单个 UnitOfWork 中提交或回滚。
- 第 6 步阶段二完成：新增规范化 SHA-256 请求指纹、权限感知幂等回放和 `409 IDEMPOTENCY_KEY_CONFLICT`。
- Migration 6 为 `idempotency_keys` 增加可空字段 `request_hash`、`request_id`；历史记录保持可回放且不补写未经确认的指纹。
- 数据库唯一约束作为幂等竞争最终防线；事务内增加幂等 guard，业务条件更新失败或唯一约束失败后回读已提交记录决定回放或 409。
- Heartbeat 保持非幂等续期语义，显式跳过全局幂等回放。
- UnitOfWork 明确区分事务未开始、已回滚和已提交；`hydrateState()` 失败后阻断后续写请求。
- 阶段二专项测试、阶段一专项测试及完整 `npm test` 通过。
- 阶段二验收补充修复：历史无指纹幂等记录改为校验已保存响应所关联资源的当前权限；状态恢复失败后阻断状态相关读取、权限上下文和写请求，`/readyz` 返回 503，`/healthz` 保持存活探针语义。
- 阶段三完成：`lease_expired` 关联触发恢复的真实 HTTP `request_id`；非 HTTP 系统事件使用独立 `sys_` 标识。
- 历史空 `request_id` 改为 `legacy_<event_id>` 确定性回退，不写回数据库、不覆盖有效值，重启与多次 `hydrateState()` 后保持稳定。
- 任务、活动、流转、Lease、隐藏写路径、Peer Ask 与幂等回放的 `request_id`/`event_id` 关联专项测试通过。
- 阶段四完成 Repository 层并发加固：Lease claim、renew、release、recover 改为字段级条件更新；Activity、Transition、Archive、Restore、依赖释放与 Ask 版本递增不再使用全行快照回写。
- Peer Ask 回答在请求体读取后检查状态，Repository 使用 `status = 'open'` 条件并校验影响行数；并发失败返回 `409 ASK_ALREADY_ANSWERED`，不留下 Task 版本或事件。
- 使用独立 Node.js 进程、独立 SQLite 连接和 IPC 预准备屏障验证 Task 乐观锁、Lease claim、Heartbeat/expire 双向竞争、release/reclaim、重复恢复、Peer Ask、幂等键唯一约束、busy_timeout 和跨连接回滚。
- 增加单实例 HTTP 并发集成测试，验证真实 API 下的 claim、旧 Heartbeat/release、过期 Heartbeat 和 Peer Ask 冲突契约。
- 部署边界保持不变：只支持一个服务端实例；内存读模型、成员权限状态、任务编号分配和运行时状态同步不支持多个服务端实例共享同一 SQLite 数据库。
- 阶段 4.1 完成 Lease 代际保护：Migration 7 增加 `tasks.lease_generation`；Claim/Reclaim 原子递增；Heartbeat、Release、Expire、普通业务和归档恢复均不重置。
- Lease Repository 条件均纳入 generation；Heartbeat 不强制依赖 Task version，由数据库选择当前与提议到期时间的最大值；显式 `expected_version` 继续被强制校验。
- Claim、`/leases/mine`、Heartbeat 的 `lease` 对象返回 `lease_generation`；普通 Task 响应隐藏内部字段；Heartbeat/Release 接受可选 `expected_lease_generation`。
- Worker Runner 保存领取或接管时的不可变 generation，在后续 Heartbeat/Release 回传；幂等 Claim 重放通过 `/leases/mine` 验证当前 owner/generation 后才启动 Executor；历史响应缺少 generation 时拒绝绑定。
- Worker Runner 收到 `LEASE_NOT_HELD`/`LEASE_EXPIRED` 后立即停止 Executor 与心跳，不释放新一代 Lease，也不执行失败 checkpoint/wait 回写。
- 旧客户端省略 `expected_lease_generation` 仍兼容，但明确不具备完整同 owner 跨代际保护；内置 Runner 在新服务端上不会静默退化。
- 阶段五完成 hydration 性能基线：独立脚本覆盖 100×10、1,000×10、5,000×10、1,000×100 四组确定性数据；每种规模记录首次加载、5 次同连接重建、3 次完整服务启动、阶段耗时、Heap、RSS、行数与数据库大小。
- 5,000 Task × 50,000 Event 重复重建中位 226.6 ms、最大 242.1 ms；完整启动中位 342.4 ms。1,000 Task × 100,000 Event 重复重建中位 578.2 ms、最大 657.0 ms；完整启动中位 623.5 ms。
- 当前规模下判断全量重建可接受，不实施局部恢复；已记录数据规模、2 倍退化、用户可感知停顿和内存预算等未来复查触发条件。
- 约束检查确认 `lease_generation` 现有 CHECK 拒绝负数和溢出，但 SQLite `INTEGER` 亲和性允许 `1.5`；Repository/API 已拒绝非整数。最小修复建议为 Migration 8 增加 INSERT/UPDATE integer 类型触发器，本轮未实施。
- 阶段六完成 Migration 8：迁移前在事务内检查历史 generation 的类型和安全范围；非法历史值中止迁移且不取整/重置/删除；创建 INSERT/UPDATE integer 类型触发器，不重建 tasks 表。
- Migration 8 覆盖 v7→v8、全新数据库、重复迁移和历史非法数据失败回滚；数据库约束与 HTTP API 类型校验边界已记录在测试中。
- 最终架构审计确认不存在 `persistLegacy()`、旧 `persist()` 或运行时全表重写；所有业务写入经 Repository 与 UnitOfWork；原第 4、5、7 步验收条件已独立逐项复核。
- Schema v8 独立数据库备份、恢复和恢复演练通过：完整性、外键、六表行数、全表 SHA-256 摘要、事件 request_id、幂等记录和 Lease generation 全部一致。
- 最终验收报告：`docs/persistence-refactor-final-report.md`。
- 独立审计基准 Commit 固定为 `2b77a232c12f963a69bab20c477db4f014b4686a`；原生 GPT 独立审计原始报告 `docs/minimap-persistence-independent-audit.md` 保留原结论 `CONDITIONAL PASS`（P0：0、P1：0、P2：2、P3：0）。
- DeepSeek 完成两项 P2 的补充验收：`docs/hydrate-benchmark-report.md` 已明确 Migration 8 已修复数据库整数类型约束；在具备本机回环 TCP 权限的环境中执行完整 `npm test`，16/16 套件通过、退出码 0、总耗时 48,812 ms，HTTP、MCP、Security、OIDC 和 Worker 集成均实际通过。
- 完整 hydration 复测使用独立输出 `docs/hydrate-benchmark-followup-results.json`，未覆盖 `docs/hydrate-benchmark-results.json`；Schema v8 备份恢复与 `npm run verify:persistence` 通过。
- 补充验收报告：`docs/persistence-audit-followup-report.md`。
- 项目负责人认可完整回归、性能复测、Schema v8 备份恢复及两项 P2 处理结果，正式批准关闭 Minimap v0.3 本轮持久化增量重构。

阶段六后剩余事项（均不阻塞本轮正式关闭）：

1. Mission 数据层阶段再决定悬空表处理、Run/Outbox 和完整 Agent 执行身份隔离。
2. 继续保留下方单实例部署、旧客户端 generation 兼容、历史无指纹幂等记录、COMMIT 后响应发送前崩溃测试缺口及性能环境依赖等已知限制；性能复查触发条件出现时再评估增量恢复。

## 12. 多进程并发与部署边界（阶段四）

### 已验证的 Repository 层保障

- 独立 Node.js 进程和独立 SQLite 连接之间，`version` 条件更新和数据库唯一约束会串行化写入。
- Lease claim、renew、release、recover 使用字段级更新和明确数据库前置条件；失败事务会回滚，不留下 Task 变更或 Event。
- Peer Ask 回答以 `status = 'open'` 作为数据库条件，重复回答只能成功一次。
- `busy_timeout` 等待与超时、跨连接事务回滚、过期恢复与 Heartbeat 双向竞争已通过确定性 IPC 顺序测试。

### 当前部署限制

- Minimap 仍是一个服务端实例架构；多个 Agent 可以并发访问同一个服务端，但不支持多个服务端实例共享同一 SQLite 数据库。
- 每个服务端进程的 `state` 只在启动和失败恢复时通过 `hydrateState()` 重建，其他进程的成功提交不会自动同步到此进程的读模型。
- 成员关系与权限判断使用内存状态；其他进程撤销权限后，本进程不会自动看到，直到重新加载或重启。
- `next_numbers` 由本进程内存维护；多个实例可能分配相同工单号，只能依赖数据库唯一约束拒绝冲突，不能保证连续、无冲突的服务层分配体验。
- 当前没有跨进程事件广播、缓存失效、分布式锁或多实例调度机制；本轮不引入 Redis、PostgreSQL 或分布式锁。

### Lease 代际保护（阶段 4.1）

- 依赖 `version`、`lease_owner`、`lease_expires_at` 与请求中的 `expected_version` 可以拦截大多数旧 Heartbeat、release、reclaim 和 expire 竞争。
- Migration 7 新增 `tasks.lease_generation INTEGER NOT NULL DEFAULT 0`。旧库无租约 Task 初始化为 0；仍保留 owner 的有效 Lease 和已过期但尚未恢复的 Lease 初始化为 1；不改变旧 Lease 的 state、owner 或 expiry。
- 每个成功 Claim/Reclaim 在数据库条件中校验旧 generation 并原子 `+1`；Release、Expire、普通 Task 业务操作及归档恢复不改变 generation。
- Heartbeat 条件包含 generation、owner、state 与当前未过期；Task 普通业务 version 变化不影响合法续期，但客户端显式提供的 `expected_version` 仍作为数据库条件校验。
- 单调续期 SQL 保留数据库当前到期时间与提议到期时间的最大值，迟到 Heartbeat 不会缩短 Lease；提交后响应和内存从数据库实际值同步。
- `expected_lease_generation` 不匹配沿用 `409 LEASE_NOT_HELD`；非法、负数、非整数或超出安全整数范围返回 `400 INVALID_LEASE`；Claim 达到安全整数上限时拒绝并保持原状态。
- 旧客户端省略 `expected_lease_generation` 仍可调用 Lease API，但不具备完整的同 owner 租约代际保护；这是已记录的兼容性限制。
- Executor 通过 MCP/HTTP 进行 activity、transition、peer-ask 等普通 Task 写入仍不强制 generation；完整执行身份保护留给未来 Agent Run 架构。

### 当前技术债与限制（2026-12-15）

已解决：

- Task 业务与幂等记录的两阶段提交：已由阶段一送入同一 UnitOfWork。
- 多进程 Repository 并发未验证：已由阶段四独立进程与 IPC 测试覆盖。
- `request_id` 回归缺口：已由阶段三全链路测试覆盖。
- 同 owner 释放后重新领取的 Lease 代际混淆：已由阶段 4.1 的 `lease_generation` 与 Worker 回传机制解决。
- Peer Ask 回答状态竞争、Lease 全行字段覆盖和同 generation 短 TTL 缩短租约：已在阶段四/4.1 修复。
- `hydrateState()` 性能未知：阶段五已建立可重复基线和未来优化触发条件，当前选择保留全量重建。
- `lease_generation` 小数数据库接受缺口：Migration 8 已通过触发器补齐，无损修复完成。

仍保留：

1. 旧客户端不携带 `expected_lease_generation` 时，仍无法获得完整的同 owner 跨代际保护；当前选择保持向后兼容。
2. activity、transition、peer-ask 等 Executor 业务写入尚未强制绑定当前 Lease generation；完整执行身份保护留给未来 Agent Run 架构。
3. Minimap 仍为单服务端实例架构；内存读模型、权限缓存、任务编号分配和跨进程状态同步不支持多实例共享同一 SQLite 数据库。
4. COMMIT 成功后、HTTP 响应发送前进程异常退出仍未可靠自动化。
5. `hydrateState()` 当前已测量并暂时接受；当典型规模、2 倍退化、恢复停顿或内存预算触发条件出现时再评估增量恢复。
6. 历史无 `request_hash` 幂等记录无法验证原始请求内容，仅保留回放兼容。
7. 性能基准结果受硬件、Node.js、SQLite 配置和未清空页缓存影响。
