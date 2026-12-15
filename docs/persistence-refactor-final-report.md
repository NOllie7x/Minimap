# Minimap 持久化重构最终验收报告

> 日期：2026-12-15
> 状态：正式验收通过并由项目负责人批准关闭（2026-12-15）
> 范围：现有数据模型增量持久化重构、Task 写路径、幂等、并发安全、Lease 代际和性能基线

## 1. 结论摘要

原全量重写式持久化已替换为 Repository + UnitOfWork 增量事务架构。

- 运行时不存在 `persistLegacy()`、`persist()` 或业务表全表 DELETE + INSERT 重写。
- 业务实体、关联 Task Event 和适用的幂等记录统一在单个 SQLite 事务中提交。
- 请求指纹、权限感知幂等回放、数据库唯一约束竞争兜底和历史兼容策略已完成。
- Task 乐观锁、Peer Ask 状态条件更新、Lease 全生命周期字段级条件更新和 `lease_generation` 代际保护均已落地。
- `request_id` 全链路追踪、历史确定性回退和 Lease 恢复事件关联已完成。
- `hydrateState()` 失败时安全熔断，读写和就绪检查不会继续使用未经确认的状态。
- Migration 8 已补齐 `lease_generation` 的数据库整数类型约束。
- 完整回归、Schema v8 备份与恢复演练均通过。
- 原生 GPT 独立审计基准 Commit 为 `2b77a232c12f963a69bab20c477db4f014b4686a`，原始结论为 `CONDITIONAL PASS`，未发现 P0/P1 缺陷；DeepSeek 已完成两项 P2 补充验收，项目负责人已正式批准关闭本轮重构。

## 2. 重构前后架构对比

| 维度 | 重构前 | 重构后 |
| --- | --- | --- |
| 事实来源 | 内存 `state` 为主，SQLite 为镜像 | SQLite 为持久化事实来源，内存 `state` 为运行时读模型 |
| 持久化方式 | `persist()` 先 DELETE 6 张表，再全量 INSERT | Repository 实体级 INSERT / UPDATE / 精准 DELETE |
| 写入边界 | 路由直接改内存，再触发全量重写 | UnitOfWork + Repository 统一登记和执行 |
| Task 与 Event | 由调用方约定先后持久化 | 同一事务提交或回滚 |
| 幂等记录 | 业务事务后独立提交 | 与业务实体、Event 同事务提交 |
| 幂等语义 | 仅按 actor + key 回放，不校验请求内容 | 规范化 SHA-256 指纹；冲突返回 409；权限感知回放 |
| Task 并发 | 内存版本判断，整行快照更新 | 数据库 version 条件更新与字段级更新 |
| Lease 并发 | owner/expiry 判断，缺少代际 | 字段级条件更新 + 单调续期 + `lease_generation` |
| request_id | 部分事件随机或缺失 | 真实 HTTP 追踪，历史事件确定性回退 |
| 状态恢复 | 全量读取后直接替换，失败后可能继续服务 | 完整新状态构建成功后替换，失败后熔断 |
| Schema 演进 | 迁移与运行时约束不完整 | Migration 1–8，含类型/范围约束和幂等 metadata |
| 验证体系 | 以 HTTP 集成和单进程测试为主 | API、MCP、Worker、独立进程 SQLite、迁移、备份恢复、性能基线 |

## 3. 实施阶段与验收结果

| 阶段 | 范围 | 最终结果 |
| --- | --- | --- |
| 第 3 步 | Tasks、Task Events、Peer Asks、Lease、旧 JSON 导入迁移；删除 `persistLegacy()` | 完成并验收 |
| 第 6 步阶段一 | 统一原子提交入口；业务、Event、幂等记录同事务 | 完成并验收 |
| 第 6 步阶段二 | 请求指纹、权限感知回放、migration 6、数据库唯一约束兜底、状态熔断 | 完成并验收 |
| 第 6 步阶段二安全补充 | 历史无指纹记录关联资源权限校验；hydrate 失败后阻断状态相关读取/权限/就绪检查 | 完成并验收 |
| 第 6 步阶段三 | `request_id` 全链路、HTTP ↔ Event ↔ 幂等重放、历史确定性回退 | 完成并验收 |
| 第 6 步阶段四 | 字段级 Repository 更新、Lease/Peer Ask 并发保护、独立进程 IPC 竞争测试、单实例边界 | 完成并验收 |
| 第 6 步阶段 4.1 | `lease_generation`、Migration 7、单调 Heartbeat、Worker 不可变 generation、幂等 Claim 安全验证 | 完成并验收 |
| 第 6 步阶段五 | `hydrateState()` 性能基线、原始数据与未来优化触发条件 | 完成并验收 |
| 第 6 步阶段六 | Migration 8、最终架构审计、v8 备份恢复演练、独立审计补充验收、文档关闭 | 完成、验收通过并正式关闭 |

### 最终关闭与独立审计证据

- 独立审计基准 Commit：`2b77a232c12f963a69bab20c477db4f014b4686a`。
- 原生 GPT 独立审计原始报告：`docs/minimap-persistence-independent-audit.md`；原始正文与 `CONDITIONAL PASS` 结论保持，未发现 P0 或 P1 缺陷，报告未被覆盖或删除。
- DeepSeek 补充验收报告：`docs/persistence-audit-followup-report.md`。
- `AUDIT-P2-001` 已关闭：`docs/hydrate-benchmark-report.md` 保留阶段五历史发现，并明确 Migration 8 已通过 INSERT/UPDATE 类型触发器修复数据库整数约束缺口。
- `AUDIT-P2-002` 已关闭：在具备本机回环 TCP 权限的环境中执行完整 `npm test`，16/16 套件通过，退出码 0，总耗时 48,812 ms。
- 项目负责人已正式批准关闭本轮 Minimap v0.3 持久化增量重构。

## 4. 原第 4、5、7 步独立验收

### 原第 4 步：`task_events` 与 `peer_asks`

- `task_events` 使用 `insertTaskEvent()` 逐条追加，不执行独立提交。
- `peer_asks` 创建使用 `insertAsk()`；回答使用 `updateAsk()`，数据库条件包含 `status='open'` 并校验影响行数。
- Ask 更新、Task 版本递增和 Event 追加处于同一 UnitOfWork。
- HTTP、MCP、并发回答与故障回滚测试均通过。

结论：满足，不以“合并到第 3 步”替代逐项检查。

### 原第 5 步：Lease 与 `recoverExpiredLeases`

- Create/claim、renew、release、recover 均为字段级条件更新。
- `recoverExpiredLeases()` 在 `GET /leases/mine` 和 claim 请求中同步提交。
- 续期不递增 Task version、不缩短现有到期时间，且受 generation 保护。
- Lease 过期恢复与关联事件原子提交，并关联真实触发 HTTP `request_id`。
- Worker、HTTP、独立进程 SQLite 和 generation 测试均通过。

结论：满足。

### 原第 7 步：移除旧全量持久化

- 运行时代码不存在 `persistLegacy()` 或旧 `persist()`。
- 不存在对 projects、tasks、task_events、peer_asks、idempotency_keys 的全表 DELETE + INSERT。
- 旧 JSON 导入只在空库初始化时通过单个 UnitOfWork 逐实体 INSERT。
- 常规运行时的 INSERT/UPDATE/DELETE 都通过 Repository 方法完成。

结论：满足。

## 5. Schema v5 至 v8 演进

| 版本 | 主要变更 | 兼容说明 |
| --- | --- | --- |
| v5 | projects/tasks 增加 `archived_at`，支撑软归档 | 既有数据保留 |
| v6 | `idempotency_keys` 增加可空 `request_hash`、`request_id` | 历史无指纹记录继续兼容回放；不回填未知指纹 |
| v7 | `tasks` 增加 `lease_generation INTEGER NOT NULL DEFAULT 0` 和范围 CHECK | 无旧租约 Task 为 0；仍有 owner 的有效或未恢复过期 Lease 初始化为 1，不改变旧 Lease 状态 |
| v8 | 增加 INSERT/UPDATE `typeof(lease_generation) = 'integer'` 触发器 | 不重建 tasks 表、不新增业务字段；迁移前发现非法历史值则回滚并报告 |

Migration 8 实测：

- 整数、0、安全整数上限在直接 SQL INSERT/UPDATE 中可写。
- 负数、小数、超出上限、NULL 被拒绝。
- SQLite 整数亲和性可将整数形式的文本转换为实际整数存储；HTTP API 在进入 SQL 前仍严格拒绝字符串输入。
- v7 存在非法历史值 `1.5` 时，迁移中止、版本保持 7、触发器不创建、非法值不被取整或重置。
- 全新数据库与 v7 升级数据库均具备相同的 CHECK + 触发器约束。

## 6. 四项原始技术债正式结论

| 技术债 | 最终结论 | 证据 |
| --- | --- | --- |
| Task 业务与幂等记录两阶段提交 | **已解决** | `commitWrite()` 将业务、Event、幂等记录放入同一 UnitOfWork；故障回滚测试通过 |
| 多进程 SQLite 竞争 | **已验证并完成针对性加固** | 独立 Node 进程/连接、IPC 确定性屏障、字段级条件更新、generation、busy_timeout 和回滚测试通过 |
| `request_id` 持续回归覆盖 | **已解决** | Task、Lease、Peer Ask、恢复、隐藏写路径、幂等回放和重启稳定性专项测试纳入 `npm test` |
| `hydrateState()` 全量重建性能 | **已建立基线并接受现有设计** | 独立基准脚本和原始结果；保留性能复查触发条件，不做本轮优化 |

## 7. 已知架构限制

以下限制继续保留，不视为已经解决：

1. Minimap 服务端保持单实例部署；多个服务端进程不能可靠共享同一 SQLite 数据库和各自的内存读模型、权限状态、任务编号分配。
2. 旧客户端省略 `expected_lease_generation` 时仍可调用 Lease API，但不具备完整的同 owner 跨代际保护。
3. Lease generation 仅保护 Lease 控制面；Executor 的 activity、transition、peer-ask 等业务写尚未绑定 Agent Run 执行身份。完整执行身份隔离留待 Agent Run 架构。
4. 历史无 `request_hash` 的幂等记录只能保持兼容回放，无法验证原始 method/path/body；首次回放不补写未知指纹。
5. “COMMIT 成功后、HTTP 响应发送前进程异常退出”仍未可靠自动化；已覆盖响应在客户端侧丢失后的重试回放。
6. 性能基准依赖当前硬件、Node.js、SQLite 配置且未清空操作系统页缓存，不能直接作为其他环境的绝对性能承诺。

## 8. 测试与恢复证据

### 完整测试

在具备本机回环 TCP 权限的环境中执行 `npm test`：16/16 套件通过，退出码 0，总耗时 48,812 ms，无环境警告或异常；保留 `tools/test-all.mjs` 原有 Fail-fast 机制。包含：

- API MCP、Security、OIDC、Worker 集成。
- 持久化 step 2/3、阶段一至阶段六各专项。
- Lease generation、Migration 8、Repository 独立进程并发和 HTTP 并发。
- 性能基准不进入默认 `npm test`。

### Migration 8

- v7 → v8、全新数据库、重复迁移。
- INSERT/UPDATE 正常整数、0、安全整数上限、负数、小数、溢出、NULL。
- 非法历史数据中止迁移且回滚触发器/版本。

### 备份与恢复

执行 `npm run verify:persistence`，在独立临时 Schema v8 数据库上调用：

- `tools/backup.mjs`
- `tools/restore.mjs`
- `tools/restore-drill.mjs`

结果：

- 源与恢复数据库 Schema 均为 v8。
- `PRAGMA integrity_check = ok`。
- `PRAGMA foreign_key_check` 0 违规。
- 6 张业务表行数一致。
- 全表 SHA-256 摘要一致。
- Task Event 的 `request_id` 保持一致。
- 幂等记录的 `request_hash`、`request_id`、响应体保持一致。
- `lease_generation` 值 `0 / 3 / 7` 保持一致。
- Migration 8 的两个触发器存在。

### 性能基线

- 脚本：`tools/hydrate-benchmark.mjs`
- 原始数据：`docs/hydrate-benchmark-results.json`
- 完整复测数据：`docs/hydrate-benchmark-followup-results.json`
- 报告：`docs/hydrate-benchmark-report.md`
- 补充验收报告：`docs/persistence-audit-followup-report.md`
- 5,000 Task × 50,000 Event 重复重建中位约 226.6 ms，完整服务启动约 342.4 ms。
- 1,000 Task × 100,000 Event 重复重建中位约 578.2 ms，完整服务启动约 623.5 ms。
- 本次完整复测未覆盖原始结果；100×10、1,000×10、5,000×10 重复重建中位分别为 3.283 ms、43.134 ms、223.538 ms，1,000×100 为 914.731 ms。1,000×100 的同连接重复样本受瞬时环境波动影响，但独立启动阶段仍与原基线接近；本轮不据此进行优化。
- GPT 独立 warm hydration 复测使用独立内存 SQLite 和简化 workload，不能与完整文件数据库基准直接等同；不同实验条件已在补充验收报告中分别记录。

### Git 检查

- `git diff --check` 无空白错误，仅有 LF/CRLF 提示。
- 独立审计基准 Commit 为 `2b77a232c12f963a69bab20c477db4f014b4686a`。
- 本轮最终验收材料建立为独立本地 Git Commit；未执行 Git Push。

## 9. 可供 Mission 数据层复用的基础设施

- Repository + UnitOfWork 事务边界和显式实体写入模式。
- 版本化 Migration 框架，以及 Migration 8 的事务式历史数据校验与触发器创建模式。
- 请求指纹、幂等唯一约束、权限感知回放和冲突后数据库回读机制。
- Task 乐观锁、字段级条件更新、Lease generation 和单调续期模式。
- HTTP/Event/幂等记录统一 `request_id` 追踪模式。
- 状态恢复失败熔断和完整性恢复流程。
- 独立进程 SQLite 测试 worker、IPC 顺序屏障和 busy_timeout 测试框架。
- 备份、恢复和全表摘要校验工具。
- 可重复 hydration 性能基准。

## 10. Git 工作区状态与修改文件

独立审计基准 Commit `2b77a232c12f963a69bab20c477db4f014b4686a` 已固定持久化业务实现、Migration、Schema、自动化测试及此前验收文档。基准提交中的实现与测试变更包括：

已修改文件：

- `CHANGELOG.md`
- `README.md`
- `docs/adr/0002-incremental-persistence.md`
- `docs/persistence-incremental-refactor-plan.md`
- `docs/tasks-write-path-audit.md`
- `mcp/client.mjs`
- `package.json`
- `schema.sql`
- `server/index.js`
- `server/migrations.js`
- `server/repository.js`
- `tools/integration.mjs`
- `tools/persistence-step2-test.mjs`
- `tools/persistence-step3-test.mjs`
- `tools/restore-drill.mjs`
- `tools/security-integration.mjs`
- `tools/test-all.mjs`
- `worker/README.md`
- `worker/index.mjs`
- `worker/runner.mjs`

新增文件：

- `docs/hydrate-benchmark-report.md`
- `docs/hydrate-benchmark-results.json`
- `docs/persistence-refactor-final-report.md`
- `tools/hydrate-benchmark.mjs`
- `tools/lease-ask-concurrency-http-test.mjs`
- `tools/lease-generation-test.mjs`
- `tools/migration-v8-test.mjs`
- `tools/persistence-concurrency-test.mjs`
- `tools/persistence-concurrency-worker.mjs`
- `tools/persistence-final-drill.mjs`
- `tools/persistence-step6-fingerprint-test.mjs`
- `tools/persistence-step6-request-id-test.mjs`
- `tools/persistence-step6-test.mjs`
- `tools/worker-generation-test.mjs`

独立审计补充验收及最终关闭提交仅包含文档与性能证据，不包含业务源码、测试断言、Migration、Schema、敏感凭证、真实数据库、备份或无关文件：

- 修改：`docs/adr/0002-incremental-persistence.md`
- 修改：`docs/hydrate-benchmark-report.md`
- 修改：`docs/persistence-incremental-refactor-plan.md`
- 修改：`docs/persistence-refactor-final-report.md`
- 新增：`docs/hydrate-benchmark-followup-results.json`
- 新增：`docs/minimap-persistence-independent-audit.md`
- 新增：`docs/persistence-audit-followup-report.md`

原始独立审计报告、原始性能数据、补充性能数据和补充验收报告均完整保留。

## 11. 关闭状态

持久化重构的技术实施、测试、迁移、备份恢复、独立审计补充验收和验收材料均已完成。

项目负责人已正式验收通过并批准关闭 Minimap v0.3 本轮持久化增量重构。原始 GPT 独立审计报告的 `CONDITIONAL PASS` 结论保持原样；正式关闭决定由项目负责人作出。本文档中列出的已知架构限制与未来性能复查条件继续有效，不因本轮关闭而视为已经解决。
