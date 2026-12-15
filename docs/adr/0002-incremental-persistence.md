# ADR-0002：现有数据模型的增量持久化重构

> 状态：已接受；阶段一至阶段六、独立审计补充验收及项目负责人最终验收全部通过，正式关闭（2026-12-15）
> 日期：2026-12-14
> 更新：2026-12-15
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
8. 幂等键由 `actor + idempotency-key` 标识。服务端保存完整请求指纹；相同幂等键对应不同 HTTP method、路径参数、查询参数或规范化请求体时，返回 `409 IDEMPOTENCY_KEY_CONFLICT`。这是经明确批准的 API 语义变更。
9. SQLite 唯一约束是幂等键并发竞争的最终防线。幂等写入发生唯一约束冲突时，必须整体回滚本次业务事务，再读取已提交的幂等记录，根据请求指纹决定回放原响应或返回 `409 IDEMPOTENCY_KEY_CONFLICT`；不得依赖内存查询代替数据库约束。
10. 迁移 6 为 `idempotency_keys` 增加 `request_hash` 与 `request_id`。历史记录允许两者为空并保持可回放，但明确标注无法校验请求内容；首次重放不得补写未经证实的原始请求指纹。
11. 由 HTTP 请求触发的 `lease_expired` 事件关联该真实 HTTP `request_id`；非 HTTP 触发的系统事件保留独立、可追踪的系统请求标识。
12. Heartbeat 默认保持原有非幂等续期语义。若后续为携带幂等键的 Heartbeat 增加回放，必须先明确 key 生命周期以及旧 Heartbeat 回放不代表再次续期的语义。

> 阶段二实现说明：请求指纹、权限感知回放、migration 6、数据库唯一约束冲突兜底和历史记录兼容策略已落地；Heartbeat 显式跳过幂等回放。
>
> 阶段三实现说明：HTTP 触发的 `lease_expired` 事件关联真实 HTTP `request_id`；非 HTTP 系统事件使用独立 `sys_` 标识；空历史 `request_id` 使用基于 `event.id` 的确定性 `legacy_<event_id>` 回退，不写回也不覆盖有效值。阶段二验收补充了历史记录响应资源授权和状态恢复失败后的读写/就绪阻断。
>
> 阶段四实现说明：Task 写路径改用字段级条件更新，Lease claim/renew/release/recover 与 Peer Ask 回答均具备数据库前置条件；独立进程测试验证 Repository 层并发安全。完整服务仍限定为单实例部署。
>
> 阶段 4.1 实现说明：Migration 7 为 `tasks` 增加非负安全整数 `lease_generation`；Claim/Reclaim 原子递增，Heartbeat、Release、Expire 和普通 Task 操作不重置。Claim、`/leases/mine` 与 Heartbeat 在 `lease` 对象中返回 generation，Heartbeat/Release 接受可选 `expected_lease_generation`。Heartbeat 由数据库选择当前与提议到期时间的最大值。内置 Worker Runner 保存领取/接管时的不可变 generation，拒绝启动基于过期或缺失 generation 的历史幂等 Claim，并在 `LEASE_NOT_HELD`/`LEASE_EXPIRED` 后停止 Executor、心跳、失败回写和释放尝试。不携带 generation 的旧客户端仍兼容，但不具备完整同 owner 跨代际保护；普通 MCP/HTTP 业务写端点的执行身份保护仍留给未来 Agent Run 架构。
>
> 阶段五实现说明：新增独立 hydration 基准脚本与原始结果。5,000 Task × 50,000 Event 的重复重建中位约 226.6 ms、完整启动约 342.4 ms；1,000 Task × 100,000 Event 重复重建中位约 578.2 ms、完整启动约 623.5 ms。当前数据量下保留全量重建机制，不实施局部恢复。另确认 Migration 7 的范围 CHECK 不拒绝 SQLite REAL `1.5`，应用层已拒绝；最小修复建议为 Migration 8 增加 integer 类型触发器，本轮未实施。
>
> 阶段六实现说明：Migration 8 在事务内检查历史 `lease_generation` 的类型和范围，发现非法值时中止迁移且不改写数据；为 INSERT/UPDATE 创建 integer 类型触发器，不重建 tasks 表、不新增字段。最终架构审计确认无运行时全量重写，原第 4/5/7 步验收条件逐项满足。Schema v8 备份、恢复、摘要校验与完整回归通过。最终报告见 `docs/persistence-refactor-final-report.md`。
>
> 最终关闭记录：独立审计基准 Commit 为 `2b77a232c12f963a69bab20c477db4f014b4686a`。原生 GPT 独立审计原始结论为 `CONDITIONAL PASS`，未发现 P0/P1 缺陷，报告正文与原始结论保留于 `docs/minimap-persistence-independent-audit.md`。DeepSeek 已完成两项 P2 的补充验收：修正 hydration 报告中的过期 Migration 8 描述，并在具备本机回环 TCP 权限的环境中完成完整 `npm test`（16/16 套件通过，退出码 0，总耗时 48,812 ms）。补充复测数据保存于 `docs/hydrate-benchmark-followup-results.json`，Schema v8 备份恢复与 `verify:persistence` 通过；详见 `docs/persistence-audit-followup-report.md`。项目负责人已正式批准关闭本轮 Minimap v0.3 持久化增量重构；已知架构限制与未来性能复查条件继续保留。

## 理由

- 全量重写与 Mission 阶段的高频写入模型不兼容，且无法做可靠的事件 Outbox。
- 现有业务没有硬删除语义（归档是软删除），因此显式 `DELETE` 只服务于真实的实体移除与未来清理，不需要 `INSERT OR REPLACE`。
- 当前 `writeResult()` 在业务事务之后单独提交幂等键，存在「业务已提交、幂等键未提交」的窗口；必须在同一事务中消除该窗口。
- 单进程、单连接、同步 `DatabaseSync` 的现状使请求级事务实现简单且可回归。
- 明确拒绝同一幂等键的请求内容冲突，避免错误复用到其他接口或不同业务意图的响应。

## 后果

正面：

- 每次写操作只触碰变更的实体，复杂度从 O(全表) 降到 O(变更集)。
- 幂等键与业务变更原子化，重启后不会重复执行已成功但未记录的操作。
- 为 `run_events` 高频追加与 Outbox 提供正确的基础。

代价与约束：

- 需要新增 Repository 层并改造全部写路径调用点。
- 读取仍依赖内存状态，阶段内不引入双写或多读源。
- 事务冲突与回滚策略必须显式定义，并用故障测试验证。
- 同一 `actor + idempotency-key` 只能对应一个请求内容；违反者将得到 `409 IDEMPOTENCY_KEY_CONFLICT`，调用方需要使用新的幂等键。
- 完整 HTTP 服务仍维持单实例运行约束。Repository 层的数据库约束与乐观锁不等同于多实例服务的读模型一致性。
