# 现有数据模型增量持久化重构：审计与实施计划

> 配套 ADR：`adr/0002-incremental-persistence.md`
> 状态：实施中；第 3 步已完成并正式关闭（2026-12-14）
> 日期：2026-12-14
> 当前动作：暂停代码修改，等待下一阶段任务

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
| `state.schema_version` | 无表 | 当前恒为 2，与迁移版本 5 无关 |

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

- [ ] 完整 `npm test` 通过。
- [ ] 数据库完整性检查通过（`PRAGMA integrity_check`）。
- [ ] 外键约束生效：删除有任务的项目被拒绝。
- [ ] 软删除行为不变：归档不丢失数据。
- [ ] 事务回滚：人为制造写入失败后，数据库与内存状态一致。
- [ ] 服务重启后数据一致：重启前后项目、任务、事件、成员、Ask、幂等键无变化。
- [ ] 幂等键与业务写入原子：同一请求崩溃窗口内不会出现「业务已提交、幂等未提交」。
- [ ] 备份与恢复演练通过。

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
