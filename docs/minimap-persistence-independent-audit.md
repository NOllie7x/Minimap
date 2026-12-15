# Minimap v0.3 持久化独立技术审计报告

> 审计日期：2026-12-15（Asia/Shanghai）
> 审计对象：当前工作区源码快照，不仅是 Git HEAD
> 报告性质：独立审计；本报告之外未修改项目文件

## 1. 执行摘要与最终结论

本次审计检查了 Repository/UnitOfWork 增量写入、业务事件与幂等原子性、请求指纹与权限感知回放、Task 乐观锁、Lease generation、Worker 执行保护、Migration 5–8、隔离备份恢复、自动化测试实现和 hydration 基准。

源码证据显示，运行时已不再使用旧的全表重写持久化；Repository 通过 `BEGIN IMMEDIATE` 执行显式 SQL，Task 与 Event、Peer Ask、适用的幂等记录在同一 UnitOfWork 中提交。独立的 Migration 8、Repository 多进程并发和 Schema v8 恢复演练均通过。没有发现可复现的 P0 或 P1 数据损坏、权限越权或事务一致性缺陷。

最终结论：**CONDITIONAL PASS**。

进入 Mission 数据层开发是合理的，但正式关闭持久化重构前应完成两项低风险收尾：

1. 修正文档 `docs/hydrate-benchmark-report.md` 第 95–107 行的过期 Migration 8 结论，使其与当前源码、`CHANGELOG.md` 和 Migration 8 测试一致。
2. 在具备本机回环 TCP 权限的环境重新执行一次 `npm test` 和完整 `npm run benchmark:hydrate`，保存结果；本次沙箱禁止测试进程连接 `127.0.0.1`，无法把 HTTP 集成套件判为通过。

## 2. 审计范围、Git 基线与环境

### Git 基线

- 分支：`main`
- HEAD：`2b77a232c12f963a69bab20c477db4f014b4686a`
- HEAD 提交时间：`2026-12-15T13:41:57+08:00`
- 工作区初始状态：干净，`main...origin/main [ahead 1]`；无未跟踪或未提交修改。
- 本次审计没有执行 commit、push、reset、暂存或清理操作。

### 环境

- OS：Microsoft Windows NT 10.0.26300.0
- Node.js：`v24.18.0`
- npm：`11.16.0`
- Node 内置 SQLite：`3.53.1`
- 独立 `sqlite3` 命令不存在；数据库实验均使用 Node `node:sqlite`。
- 包版本：`minimap@0.2.0`，`type=module`，无第三方运行时依赖。

### 项目结构与文件

重点阅读了 `server/index.js`、`server/repository.js`、`server/migrations.js`、`schema.sql`、`worker/runner.mjs`、`worker/index.mjs`、`mcp/client.mjs`、`mcp/tools.mjs`、`tools/test-all.mjs`、全部 persistence/lease/worker/migration/restore 测试与基准脚本，以及 README、CHANGELOG、ADR 0002、增量重构计划、写路径审计、最终验收报告和 hydration 报告。

## 3. 设计与实现一致性矩阵

| 要求 | 源码证据 | 独立判断 |
|---|---|---|
| SQLite 为事实来源、内存为读模型 | `server/index.js:455–550` 的 `loadState()`/`buildStateFromDatabase()` | 一致 |
| 增量事务写入 | `server/repository.js:24–113` 的 UnitOfWork；无 `persistLegacy`/旧 `persist` 符号 | 一致 |
| 业务、Event、幂等同事务 | `server/index.js:1080–1127` 的 `executeTransaction()`/`commitWrite()` | 一致；并发测试通过 |
| 字段级 Task/Lease 更新 | `server/repository.js:225–430` | 一致；避免 Heartbeat 覆盖业务字段 |
| 请求指纹与冲突 | `server/index.js:864–1058` | 一致；属性排序、数组顺序保留、SHA-256 |
| 权限感知回放 | `server/index.js:897–1015` | 一致；历史无指纹记录有资源权限检查 |
| Lease generation 代际保护 | `server/repository.js:339–430`、`schema.sql:32,92–103` | 一致 |
| Migration 8 历史校验和类型触发器 | `server/migrations.js:125–177` | 一致；Migration 8 测试通过 |
| 恢复失败熔断 | `server/index.js:1065–1077,1147–1170` | 一致；读写和 readyz 受保护 |
| 服务部署边界 | README、最终验收报告、`server/index.js` 身份/绑定检查 | 单实例边界明确并接受 |

## 4. 持久化架构审计

`UnitOfWork.run()` 在 `repository.js:75–113` 中先 `BEGIN IMMEDIATE`，执行 guards 和注册 SQL，成功后 `COMMIT`；异常路径只在事务已开始时回滚，并保留原始错误。guard 返回已有幂等记录时回滚并返回 `committed:false`，调用方随后从已提交记录回放。没有看到重复提交或事务泄漏路径。

Repository 的业务 SQL 是显式的 INSERT、条件 UPDATE、精准 DELETE；`rg` 未发现运行时 `persistLegacy()`、旧 `persist()` 或六张业务表全表 DELETE + INSERT。旧 JSON 只在空库初始化时通过一个 UnitOfWork 导入，符合设计边界。

Task 业务更新采用字段级 SQL；`updateTaskActivity()`、`updateTaskTransition()`、`renewLease()` 等不会把内存旧快照的 Lease 字段写回数据库。Repository 仍保留 `updateTask()` 全行更新供明确的版本化调用和测试使用，当前路由未把它作为普通 Heartbeat 路径。

`hydrateState()` 先完整构建 `nextState`，构建成功后才替换 `state`。`hydrateStateOrThrow()` 在失败时把 `stateRecoveryHealthy` 置为 false；`/readyz` 和状态相关读写随后返回 `503 STATE_RECOVERY_FAILED`。这一点满足失败后不继续使用不可信读模型的要求。

## 5. 事务、幂等与请求 ID

`commitWrite()` 在 `server/index.js:1094–1127` 中将业务 SQL、Event 和幂等 INSERT 放到同一 UnitOfWork；成功 COMMIT 后才调用 `send()`。注册、执行、回滚失败会恢复内存状态；数据库唯一约束是竞争的最终裁决。成功 no-op 也可由 `respondCommittedResult()` 进入幂等记录路径。

`requestFingerprint()` 对 method、路径、按 key 排序的查询参数和递归规范化 JSON body 计算 SHA-256。对象属性顺序不影响指纹，数组顺序保留；请求体超过约 2,000,000 个 JS 字符时返回 413。actor 与 key 组成数据库主键作用域，重复 key 的不同 fingerprint 返回 `409 IDEMPOTENCY_KEY_CONFLICT`。

普通幂等回放先要求当前认证、CSRF/Origin 检查和资源访问授权；Heartbeat 明确通过 `isLeaseHeartbeatPath()` 排除普通回放。历史没有 `request_hash` 的记录不能验证原始请求，但 `authorizeLegacyResponseRecord()` 会检查保存响应引用的 Project、Task 和 Ask 当前访问权。这是接受的兼容限制。

Event 使用真实 HTTP `request_id`；系统自动过期恢复使用触发 HTTP request ID，非 HTTP 触发使用独立 `sys_*`，历史空值在 hydration 时使用 `legacy_<event_id>` 确定性回退。幂等回放响应中的当前请求 ID 与原业务记录的 request ID 有明确区别。

精确的“COMMIT 成功、HTTP 响应发送前进程崩溃”窗口没有可靠自动化测试；现有测试只覆盖客户端未收到响应后的重试回放。该边界在现有文档中已明确，属于 P2 覆盖限制。

## 6. 并发控制与 Lease generation

独立进程 Repository 测试验证了 Task 乐观锁、`busy_timeout`、交叉连接回滚、Lease claim/heartbeat/recovery/reclaim 和 Peer Ask 双回答。条件 UPDATE 的影响行数必须为 1；竞争失败不会写入对应 Event 或 Task 版本。

Heartbeat 以 generation、owner、状态和未过期条件为主要 fence；带 `expected_version` 时额外检查版本；数据库使用 `CASE` 保留较晚到期时间，因此迟到的短 TTL 不会缩短已续期租约。Release、Expire、归档和恢复不重置 generation；Claim 在安全整数上限前原子递增。

Migration 7 将有 owner 的历史 Lease 初始化为 1，其余为 0；Migration 8 在迁移事务内校验历史值，并建立 INSERT/UPDATE `typeof(NEW.lease_generation) = 'integer'` 触发器。独立测试覆盖 0、整数、安全上限、负数、小数、NULL、溢出、重复迁移和非法历史回滚。

旧客户端省略 `expected_lease_generation` 仍兼容，但无法获得完整的同 owner 跨代际隔离；这是文档已接受的限制。Lease generation 只保护 Lease 控制面，不能代替未来 Agent Run 的执行身份。

## 7. Worker 与安全性审计

`worker/runner.mjs` 在 claim/adoption 时保存不可变 generation，并在 Heartbeat/Release 中回传；幂等 Claim replay 会通过 `/leases/mine` 验证当前有效 Lease，验证失败不会启动执行器。收到 `LEASE_NOT_HELD` 或 `LEASE_EXPIRED` 后会清除 heartbeat、终止执行器、停止 failure writeback 和 release 尝试。

Windows 使用 `taskkill /T /F` 终止子进程树，Unix 使用进程组信号。该实现能终止普通子进程树，但不能保证第三方程序创建的脱离控制台进程；这属于执行器平台边界，不构成本轮阻塞缺陷。

身份、CSRF/Origin、OIDC、trusted-header 和本地绑定检查位于 `server/index.js`，MCP 通过 HTTP API，不直接访问数据库。未发现幂等回放绕过当前身份或资源权限的路径。完整 Agent Run 来源写入身份隔离尚未实现，符合当前架构声明。

## 8. 数据库迁移、完整性与恢复

Migration 5–8 都在事务中修改 Schema/版本记录；Migration 8 发现非法历史值时回滚版本记录和触发器创建，原非法值保留，避免静默取整或清除。Fresh schema 与 v7 升级最终均到 v8，并具备相同的 CHECK 和两个类型触发器。

`npm run verify:persistence` 独立通过，输出：source/restored schema version 均为 8；`integrity_check=ok`；foreign key violations=0；六张业务表行数一致（projects 1、tasks 3、events 4、memberships 1、peer_asks 1、idempotency 1）；Lease generation 0/7/3 保持；两个 Migration 8 触发器存在；全表摘要一致。备份工具先执行 WAL checkpoint，再复制和校验数据库，恢复工具保留恢复前副本。

没有访问工作区中的真实项目数据库；所有实验使用 Node `DatabaseSync` 的独立临时文件或内存数据库。

## 9. 自动化测试质量分析

测试脚本直接导入生产 Repository、Migration、Worker 和 server 代码，未发现把关键事务路径完全 mock 掉的情况。Repository 并发测试使用独立 Node 进程和 IPC 屏障，不依赖随机 sleep 来决定胜负；它验证了数据库、Event 和错误码。

`tools/test-all.mjs:22–34` 逐个启动子测试，首个非零结果即 `break`，不汇总剩余套件。该 fail-fast 行为便于定位，但在环境问题或单个回归出现时会隐藏后续套件结果，属于测试可观测性不足（P2）。

本次执行记录：

| 命令 | 结果 |
|---|---|
| `npm test` | 退出码 1；Web syntax 通过后，Persistence step 2 等待 `/healthz` 失败 |
| `node tools/persistence-step2-test.mjs` | 同样失败；子服务打印监听地址，但沙箱连接回环 TCP 返回 Windows Socket 10013 |
| `node tools/migration-v8-test.mjs` | 通过，全部断言通过 |
| `node tools/persistence-concurrency-test.mjs` | 通过，独立连接、锁、回滚、Lease、Peer Ask、幂等竞争全部通过 |
| `npm run verify:persistence` | 通过 |
| `node tools/web-syntax.mjs` | 通过 |

因此不能诚实地报告“本次环境下完整 npm test 通过”；HTTP/MCP/Security/OIDC/Worker 集成套件需要在允许本机 TCP 的环境复核。

## 10. 独立性能复测

原始基准脚本确实调用生产导出的 `buildStateFromDatabase()`，把数据生成、重复 hydration、独立启动、查询、JSON 解析和状态构建分开计时，并使用 `--expose-gc`。原始 JSON 与报告中的中位数一致：3.688 ms、44.497 ms、226.562 ms、578.236 ms。

本次无法完整执行 `npm run benchmark:hydrate` 的服务启动阶段，原因同样是沙箱禁止回环 TCP；脚本已生成真实 hydration profile 后在 readiness fetch 处失败。为避免把限制误报成产品问题，另以独立临时内存数据库、生产 `buildStateFromDatabase()` 和相同 Node/SQLite 版本进行了 warm hydration 复测（5 次取中位，简化 workload，结果不覆盖原始报告）：

| Task | Event | 本次独立 warm 中位 |
|---:|---:|---:|
| 100 | 1,000 | 2.850 ms |
| 1,000 | 10,000 | 28.265 ms |
| 5,000 | 50,000 | 159.259 ms |

结果与原始报告同阶，支持当前全量 hydration 作为 MVP 单实例读模型；没有证据要求立即引入增量加载。原始报告中 1,000×100 Event 的 578.236 ms 仍应在可用网络环境重测确认。

## 11. 问题清单

### P0：0

未发现可复现的数据损坏、严重权限漏洞或不可恢复事务问题。

### P1：0

未发现需要阻塞关闭的关键功能错误或实际可触发的并发缺陷。

### P2：2

**AUDIT-P2-001 — hydration 报告保留已过期的 Migration 8 结论**
涉及：`docs/hydrate-benchmark-report.md:95–107`。该段仍写着 `1.5` 可直接写入、类型触发器“未在本轮实施”，但 `server/migrations.js:125–177`、`schema.sql:92–103` 和 `tools/migration-v8-test.mjs` 均证明当前实现已经拒绝该值并完成 Migration 8。触发条件是读者把 benchmark 报告作为当前契约依据。影响是验收材料之间自相矛盾，可能导致错误的风险判断。最小修复是将该段改为 Migration 8 已实施，并链接独立 Migration 8 测试。关闭阻塞：否，但应在正式关闭前处理。

**AUDIT-P2-002 — 默认测试入口首错即停且无法在当前审计沙箱完成 HTTP 复核**
涉及：`tools/test-all.mjs:22–34` 以及本次执行环境。脚本首个非零状态即退出，不输出剩余套件结果；本次 step 2 在 `/healthz` 连接阶段因沙箱 Socket 10013 失败，导致后续 HTTP/MCP/Security/OIDC/Worker 套件未执行。最小修复/验证是保留 fail-fast 或增加结果汇总均可，但应在有回环网络权限的 CI/开发机运行完整命令并保存每套件状态。关闭阻塞：否；它是审计证据边界和测试可观测性问题，不是已证实的生产故障。

### P3：0

未记录仅命名、风格或可选优化问题。

## 12. 原始四项技术债评价

| 技术债 | 独立结论 | 依据 |
|---|---|---|
| Task 业务与幂等记录两阶段提交 | 已解决 | `commitWrite()` 同一 UnitOfWork；并发/回滚测试通过 |
| 多进程 SQLite 竞争尚未验证 | 已验证并接受单服务实例边界 | 独立进程测试、busy_timeout、锁超时、回滚和字段级条件更新通过；多服务实例共享读模型仍不支持 |
| request_id 持续回归覆盖 | 已解决，但本次 HTTP 套件需环境复核 | 源码和专项测试覆盖 Event、幂等、Lease、重启稳定性；完整 npm test 本次未走到这些套件 |
| hydrateState() 全量重建性能 | 已建立基线并接受 | 原始基准可追溯；本次 warm 复测同阶；保留阈值和未来优化条件 |

## 13. 已知架构限制与证据边界

以下属于明确接受的设计边界，不自动构成阻塞缺陷：

- 完整服务按单实例部署；多个服务进程共享同一 SQLite 不受支持。
- 旧客户端不带 generation 时无法得到完整跨代际 Lease 保护。
- Lease generation 不承担 Agent Run 来源业务写入的执行身份隔离。
- 历史无 `request_hash` 的幂等记录无法验证原始请求内容，但回放前检查当前资源权限。
- 精确进程崩溃窗口尚无可靠自动化覆盖。
- 性能结果依赖当前硬件、Node、SQLite、页缓存和 GC 条件。
- 当前沙箱禁止回环 TCP；HTTP 集成和完整启动基准不是本次环境的可通过证据。

## 14. 可供 Mission 数据层复用的能力

可直接复用 Repository + UnitOfWork 事务边界、版本化迁移、请求指纹与唯一约束、权限感知回放、Task 乐观锁和字段级更新、Lease generation fence、request_id 追踪、状态恢复熔断、独立进程 SQLite 测试框架、WAL 备份恢复与摘要校验、可重复 hydration benchmark。

Mission/Agent Run 仍需另行设计其执行身份、来源写入授权和多实例部署模型；本轮没有提前实现这些业务能力。

## 15. 进入下一轮前的事项

1. 更新过期的 hydration 报告 Migration 8 段落。
2. 在允许 `127.0.0.1` TCP 的 Windows/CI 环境执行 `npm test`，记录 16 个套件的实际状态和总耗时。
3. 在同一环境执行 `npm run benchmark:hydrate -- --output=<独立临时文件>`，不要覆盖原始 JSON；比较四个规模的重复 hydration 和 startup 中位数。
4. 在 Mission 数据层设计中明确 Agent Run 写入身份与 Lease generation 的边界。

## 16. 最终 Git 工作区状态与本次新增文件

报告写入前后的工作区基线均为：`main...origin/main [ahead 1]`，除本报告外无源码、测试或既有文档改动。审计新增文件：

- `docs/minimap-persistence-independent-audit.md`

本报告没有执行 Git Commit 或 Git Push。
