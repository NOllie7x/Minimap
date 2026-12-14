# ADR-0002：现有数据模型的增量持久化重构

> 状态：提议（等待确认后实施）
> 日期：2026-12-14
> 关联：`multi-agent-mission-migration.md` D-09；`Minimap-v0.3-MVP-开发清单-完整实施版` 阶段 1/2.3

## 背景

当前 `server/index.js` 的 `persist()` 在每次写操作时对 6 张表执行 `DELETE` 后全量重新 `INSERT`（`task_events`、`peer_asks`、`memberships`、`tasks`、`projects`、`idempotency_keys`）。

这套机制在当前低频率、小数据量下可用，但无法承载 Mission 阶段的 `run_events`、心跳、Artifact 等高频写入；同时它每次重写全部行，违背「实体级增量事务写入」的要求。因此必须先在不引入 Mission 实体的前提下，把现有数据模型的持久化改成真正的增量写入。

## 决策

1. 用「请求级 Unit of Work + 实体级 Repository 写入」替换全量重写式 `persist()`。
2. 每个实体使用显式 `INSERT` / `UPDATE` / `DELETE`，禁止使用 `INSERT OR REPLACE` 代替增量写入。
3. 单个写请求内的所有实体变更（含幂等键记录）在同一个 SQLite 事务中提交。
4. 第一阶段不新增数据库表、不改变 API 契约、不引入 Mission / Run / Agent Profile 等新实体。
5. 保留现有迁移框架，不做破坏性 schema 变更。
6. 内存中的 `state` 继续作为读模型；写路径必须经过 Repository，直接修改数组而不落库的路径将被移除。
7. Outbox 与 `run_events` 推迟到 Mission 阶段；第一阶段只保证「状态变更 + 领域事件」同事务落库，为后续 Outbox 打基础。

## 理由

- 全量重写与 Mission 阶段的高频写入模型不兼容，且无法做可靠的事件 Outbox。
- 现有业务没有硬删除语义（归档是软删除），因此显式 `DELETE` 只服务于真实的实体移除与未来清理，不需要 `INSERT OR REPLACE`。
- 当前 `writeResult()` 在业务事务之后单独提交幂等键，存在「业务已提交、幂等键未提交」的窗口；必须在同一事务中消除该窗口。
- 单进程、单连接、同步 `DatabaseSync` 的现状使请求级事务实现简单且可回归。

## 后果

正面：

- 每次写操作只触碰变更的实体，复杂度从 O(全表) 降到 O(变更集)。
- 幂等键与业务变更原子化，重启后不会重复执行已成功但未记录的操作。
- 为 `run_events` 高频追加与 Outbox 提供正确的基础。

代价与约束：

- 需要新增 Repository 层并改造全部写路径调用点。
- 读取仍依赖内存状态，阶段内不引入双写或多读源。
- 事务冲突与回滚策略必须显式定义，并用故障测试验证。
