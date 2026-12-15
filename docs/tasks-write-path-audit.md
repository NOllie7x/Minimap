# Tasks 写路径专项审计与第 3 步实施计划

> 状态：第 3 步已完成；持久化重构阶段六最终审计完成，待最终确认关闭
> 日期：2026-12-14
> 范围：现有 Task / Lease / Peer Ask 数据模型的增量持久化迁移，不引入 Mission、Run 或 Outbox
> 当前动作：暂停代码修改，等待下一阶段任务

## 1. Tasks 全部写路径清单

所有写操作最终都落在 `server/index.js` 的路由处理器中。Worker 和 MCP 通过 HTTP API 间接写入，没有独立的数据库写路径。

| 路径 | 位置 | 数据库操作 | 内存修改 | 事件写入 | 幂等处理 |
| --- | --- | --- | --- | --- | --- |
| 创建任务 | `POST /api/v1/tasks`（[server/index.js](server/index.js:896)） | tasks INSERT | `state.tasks.push`、`next_numbers[prefix]++` | `addEvent('add')` | `writeResult` 独立事务 |
| 任务归档 | `POST /tasks/:ticket/archive`（[server/index.js](server/index.js:903)） | tasks UPDATE | `archived_at`、`version++`、`clearLease` | `addEvent('archive')` | `writeResult` 独立事务 |
| 任务恢复 | `POST /tasks/:ticket/restore`（[server/index.js](server/index.js:918)） | tasks UPDATE | `archived_at=null`、`version++` | `addEvent('restore')` | `writeResult` 独立事务 |
| 活动记录 | `POST /tasks/:ticket/activity`（[server/index.js](server/index.js:970)） | tasks UPDATE + task_events INSERT | `current_step` / `dri`、`version++` | `addEvent(action)` | `writeResult` 独立事务 |
| 状态转换 | `POST /tasks/:ticket/transitions`（[server/index.js](server/index.js:974)） | tasks UPDATE 1..N + task_events INSERT 1..N | 状态、`blocked_by`、`dri`、`clearLease`、`version++`，完成时释放依赖任务 | `addEvent(transition)` + 依赖任务 `addEvent('dependency_resolved')` | `writeResult` 独立事务 |
| 领取租约 | `POST /api/v1/leases/claim`（[server/index.js](server/index.js:850)） | tasks UPDATE + task_events INSERT | 状态到 `in_progress`、租约字段、`version++` | `addEvent('lease_acquired')` | `writeResult` 独立事务 |
| 租约心跳 | `POST /tasks/:ticket/lease/heartbeat`（[server/index.js](server/index.js:930)） | tasks UPDATE | `lease_heartbeat_at`、`lease_expires_at` | 无 | 无（当前实现不写幂等记录） |
| 释放租约 | `POST /tasks/:ticket/lease/release`（[server/index.js](server/index.js:943)） | tasks UPDATE + task_events INSERT | 状态到 `ready`、`clearLease`、`version++` | `addEvent('lease_released')` | `writeResult` 独立事务 |
| 过期恢复 | `recoverExpiredLeases()`（[server/index.js](server/index.js:540)） | tasks UPDATE N + task_events INSERT N | 每个过期任务回到 `ready`、`clearLease`、`version++` | `addSystemEvent('lease_expired')` | 无（内部路径） |
| 创建 Peer Ask | `POST /tasks/:ticket/peer-asks`（[server/index.js](server/index.js:990)） | peer_asks INSERT + tasks UPDATE + task_events INSERT | `state.asks.push`、`version++` | `addEvent(request_type)` | `writeResult` 独立事务 |
| 回答 Peer Ask | `POST /peer-asks/:id/answer`（[server/index.js](server/index.js:995)） | peer_asks UPDATE + tasks UPDATE + task_events INSERT | `ask.answer/status/answered_at`、`version++` | `addEvent('answer')` | `writeResult` 独立事务 |

Worker 写路径：`worker/runner.mjs` 与 `worker/index.mjs` 只调用上述 HTTP 端点（claim、heartbeat、release、activity、transitions、context-pack），无独立写库逻辑。

MCP 写路径：`mcp/tools.mjs` 的 `minimap_start`、`minimap_update`、`minimap_checkpoint`、`minimap_wait`、`minimap_done`、`minimap_ask` 分别映射到 transitions、activity、peer-asks 端点，并为变更生成幂等键。

GET 隐藏写路径：仅 `GET /api/v1/leases/mine`（[server/index.js](server/index.js:888)）会调用 `recoverExpiredLeases()`，从而在只读请求中触发租约恢复写入。`POST /leases/claim` 也会先调用同一函数。其余 GET 均为纯读。

## 2. Repository 方法设计

在 `server/repository.js` 增加以下实体方法，全部使用写死 SQL，标识符不来自请求输入：

- `insertTask(uow, task)`：`INSERT INTO tasks (...)` 全部 22 列。
- `updateTask(uow, task)`：`UPDATE tasks SET ... WHERE id = ?`，按主键更新全部可变列。
- `insertTaskEvent(uow, event)`：`INSERT INTO task_events (...)`，`context` 做 `JSON.stringify`。
- `insertAsk(uow, ask)`：`INSERT INTO peer_asks (...)`，`options` / `answer` 做 `JSON.stringify`。
- `updateAsk(uow, ask)`：`UPDATE peer_asks SET answer_json = ?, status = ?, answered_at = ? WHERE id = ?`。

说明：现有业务没有 Task 的硬删除，归档是软删除，因此不需要 `deleteTask`。

## 3. 每种业务操作的事务边界

1. Task 状态变更与对应 task_events 在同一个 UnitOfWork 中提交。**是**，这是本步的核心原则。创建、归档、恢复、活动、状态转换、租约领取、租约释放、过期恢复、Ask 创建和回答，都把 tasks 更新与 task_events 追加放进同一个事务。
2. Lease 更新与 Task 状态更新需要同一事务。**是**。领取、释放、过期恢复都同时改变状态和租约字段，放同一事务；心跳只改租约字段，单独一个 tasks UPDATE 事务。
3. Peer Ask 是否与 Task 状态原子提交。**是**。Ask 创建和回答都会递增任务版本并写事件，因此 `peer_asks` 与 `tasks`、`task_events` 放同一事务。
4. 版本检查、并发写入与失败回滚。版本检查 `checkExpected` 在内存变更前完成；从检查到 `uow.run()` 之间保持同步、不得出现 `await`，单线程事件循环保证无交错。失败时 `ROLLBACK` 并调用 `hydrateState()` 从数据库重建内存。
5. 事务失败后的内存一致性。统一沿用 `hydrateState()`：失败即按数据库全量重建 `state`，不做逐对象回放。

## 4. tasks、task_events、peer_asks 的迁移策略

- `tasks` 和 `task_events` 作为一个协调迁移单元：任何写 Task 的路径都同时登记对应事件，避免状态与事件分离提交。
- `peer_asks` 与 Task 写路径耦合（创建/回答都改 Task 并写事件），因此在同一协调单元内迁移，不单独拆步。
- 每个写路径从 `persistLegacy()` 改为 `runUow(registerOps)`，registerOps 里按需登记 `updateTask` / `insertTask` / `insertTaskEvent` / `insertAsk` / `updateAsk`。
- 幂等键仍由 `writeResult` 在业务事务之后用独立 UnitOfWork 写入，保持第 6 步再原子化的计划。
- 心跳没有事件，也当前不写幂等记录，保持现状：仅 `updateTask` 一个事务。
- 迁移完成后，`persistLegacy()` 不再有表可写，直接删除；旧 JSON 导入路径改为全实体走 Repository。

## 5. 文件修改范围

- `server/repository.js`：新增 Task / Event / Ask 实体方法。
- `server/index.js`：新增 `runUow()`；改造任务创建、归档、恢复、活动、状态转换、租约领取/心跳/释放、过期恢复、Ask 创建/回答；改造旧 JSON 导入路径；删除 `persistLegacy()`。
- `tools/persistence-step3-test.mjs`：新增专项测试。
- `tools/test-all.mjs`：把第 3 步测试纳入 `npm test`。

不修改：API 路由与响应结构、MCP 工具定义、Worker 命令、数据库 schema、迁移框架。

## 6. 专项测试计划

- [x] Task 创建、活动记录（log / update / handoff / checkpoint）、归档、恢复。
- [x] 全部 9 个合法状态转换（start、wait、resume、park、unpark、transfer、done、reopen、close）。
- [x] 非法状态转换与 `TASK_VERSION_CONFLICT`。
- [x] Lease 领取、心跳、释放、过期恢复，覆盖 `GET /leases/mine` 的隐藏写路径。
- [x] Worker 写路径（复用现有 worker 集成测试）与 MCP 六个变更工具路径。
- [x] Task 与 task_events 原子提交：注入事件写入失败，确认 Task 更新同样回滚。
- [x] 重复请求与幂等回放（创建任务带幂等键，第二次返回相同工单）。
- [x] 数据库事务回滚与内存状态恢复（HTTP 级故障注入）。
- [x] 服务重启后状态一致性。
- [x] 并发请求与版本冲突：过期版本第二个请求返回 409。

## 7. 用户补充约束（第 3 步）

1. **Peer Ask 原子性：** Peer Ask 创建和回答时，`peer_asks` 自身的 INSERT / UPDATE、`tasks` 更新、`task_events` 追加必须处于同一个 UnitOfWork，不得遗漏 Ask 记录本身。
2. **Task 乐观并发控制：** 版本检查必须受事务保护。Repository 的 Task UPDATE 使用预期 version 作为条件，并检查实际影响行数；不单靠内存判断版本冲突。
3. **Lease 恢复事务：** `GET /leases/mine` 中 `recoverExpiredLeases()` 的过期识别、Task 更新、Event 追加与内存变更必须在同一同步边界内完成，并在一个 `BEGIN IMMEDIATE` 事务中提交；不在事务外读取待恢复记录再在事务内修改。增加并发 Lease claim、Heartbeat 与过期恢复之间的竞争测试。
4. **旧 JSON 导入：** 迁移后所有旧 JSON 导入写入必须通过 Repository，单一事务提交。测试中途失败、重复执行、数据完整性和外键关系，确保不会产生无法恢复的部分导入状态。
5. **persistLegacy() 删除验收：** 第 3 步完成后删除 `persistLegacy()`，确认不存在遗留的全表 DELETE + INSERT 路径，确认 `tasks`、`task_events`、`peer_asks` 只有 Repository 写入入口；不删除或改造尚未投入运行的 `task_steps`、`task_goals`、`task_dependencies`。

## 8. 第 3 步最终验收与关闭记录（2026-12-14）

第 3 步最终验收通过，正式关闭。最终确认成果：

1. Tasks、Task Events、Peer Asks 已迁移至 Repository。
2. Task 与 Event 的事务一致性已经建立。
3. Peer Ask 创建和回答具备跨实体原子提交。
4. Task 乐观锁已进入真实 Repository。
5. Lease 生命周期和 `GET` 隐藏写路径已经迁移。
6. 旧 JSON 导入已迁移至 Repository。
7. `persistLegacy()` 已彻底删除。
8. 专项测试、完整 `npm test`、数据库完整性和恢复演练均通过。

当前动作：暂停代码修改，等待下一阶段任务。

## 9. 保留技术债（非阻塞）

以下事项不阻塞第 3 步关闭，本轮不扩大修改范围：

1. Task 业务与幂等记录仍为两阶段提交，第 6 步处理。
2. 当前尚未验证多个独立服务端进程竞争同一 SQLite 数据库。
3. `request_id` 的新行为需要继续保持回归覆盖。
4. `hydrateState()` 全量重建内存的性能问题暂时接受。

## 10. 阶段六最终复核（2026-12-15）

Task 写路径专项审计的最终复核结论：

1. **Tasks、Task Events、Peer Asks 写入边界**
   - 所有 Task 状态、Lease、Peer Ask 和 Event 写入均通过 Repository 方法登记到 UnitOfWork。
   - API 写路径统一经过 `commitWrite()` 或 `executeTransaction()`。
   - `server/index.js` 运行时不存在直接 INSERT/UPDATE/DELETE 业务表的数据库语句。

2. **Task 与 Event 事务一致性**
   - 创建、归档、恢复、活动、状态转换、依赖释放、Lease 和 Peer Ask 写路径都把 Task 更新与 Event 写入放在同一事务。
   - 条件更新或事件写入失败时整体回滚，并重新加载内存状态。

3. **`persistLegacy()` 与全表重写**
   - 运行时代码中不存在 `persistLegacy()`。
   - 不存在针对 projects、tasks、task_events、peer_asks、idempotency_keys 的全表 DELETE + INSERT 重写。
   - 旧 JSON 导入只在空库启动时通过单个 UnitOfWork 逐实体 INSERT。

4. **原第 4 步独立验收**
   - `task_events`：使用 `insertTaskEvent()` 逐条追加，不独立提交。
   - `peer_asks`：创建使用 `insertAsk()`，回答使用带 `status='open'` 条件的 `updateAsk()`。
   - API 与 MCP 集成测试覆盖事件、Ask 创建/回答及回滚。

5. **原第 5 步独立验收**
   - Lease claim、renew、release、recover 均使用字段级 Repository 条件更新。
   - `recoverExpiredLeases()` 在 `GET /leases/mine` 和 claim 路径中通过 UnitOfWork 提交，并关联触发请求的 `request_id`。
   - Worker、HTTP 和独立进程测试覆盖 claim、heartbeat、release、expire、reclaim 与 generation 竞争。

6. **原第 7 步独立验收**
   - 旧 `persist()`/`persistLegacy()` 全量重写实现已删除。
   - 所有常规数据修改使用实体级 INSERT/UPDATE；唯一显式 DELETE 是成员删除 Repository 方法，不进行全表重写。

7. **关联能力**
   - 幂等请求指纹、权限感知回放、数据库唯一约束冲突兜底、request_id 追踪、Lease generation、Peer Ask 条件更新和状态恢复熔断均有持续回归覆盖。
   - 完整证据见 `docs/persistence-refactor-final-report.md`。
