# 持久化重构独立审计补充验收报告

> 日期：2026-12-15
> 基准 Commit：`2b77a232c12f963a69bab20c477db4f014b4686a`
> 本次执行者：DeepSeek（补充验证与收尾）
> 最终建议：满足补充验收条件，建议由项目负责人正式关闭持久化重构

## 1. 独立审计基准与原始结论

原生 GPT Codex 独立审计报告位于：

- `docs/minimap-persistence-independent-audit.md`

原始结论保持为：

- **CONDITIONAL PASS**
- P0：0
- P1：0
- P2：2
- P3：0

本补充报告不覆盖、不删除、不篡改原生 GPT 独立审计报告，也不把其原始 `CONDITIONAL PASS` 改写为独立审查者的最终批准。正式关闭仍由项目负责人决定。

当前基准确认：

- HEAD：`2b77a232c12f963a69bab20c477db4f014b4686a`
- 分支：`main`
- 持久化业务源码、数据库迁移、Schema 和自动化测试与审计基准一致。
- 本次仅修改文档并新增独立复测数据文件，没有修改业务源码、测试断言、Migration 或性能优化代码。

## 2. 两项 P2 问题处理

### AUDIT-P2-001：hydration 报告中的过期 Migration 8 描述

已修正 `docs/hydrate-benchmark-report.md` 第 7 节：

- 保留阶段五首次实验时 `1.5` 未被数据库 CHECK 拒绝的历史记录。
- 明确阶段六已通过 Migration 8 增加 INSERT/UPDATE integer 类型触发器。
- 明确当前 Schema v8 数据库能够拒绝直接 SQL 的非整数 `lease_generation`。
- 保留现有非负、安全整数范围 CHECK，且未重建 tasks 表。
- 引用 `tools/migration-v8-test.mjs`、`server/migrations.js`、`schema.sql` 与原始独立审计报告。
- 未修改 `docs/hydrate-benchmark-results.json` 中的阶段五原始实验数据。

结论：AUDIT-P2-001 已关闭。

### AUDIT-P2-002：完整回环 TCP 测试证据

在具备本机 `127.0.0.1` 回环 TCP 的环境中执行了完整：

```text
npm test
```

- 保留 `tools/test-all.mjs` 原有 Fail-fast 机制，未重构测试框架。
- 全部 16 个套件均实际执行并通过。
- 退出码：`0`
- 总耗时：`48,812 ms`（约 48.8 秒）
- 未出现环境警告、端口冲突、Socket 10013、网络超时或非预期异常。
- 输出中的故障注入报错均属于测试主动验证的回滚场景，不是环境或产品异常。

结论：独立审计时因沙箱网络权限无法完成的 HTTP/MCP/Security/OIDC/Worker 复核已经在本机回环环境补齐；AUDIT-P2-002 的证据缺口已关闭。Fail-fast 的可观测性取舍保持不变。

## 3. 完整自动化测试证据

实际执行的子命令：`npm test`

| 序号 | 测试套件 | 结果 |
| ---: | --- | --- |
| 1 | Web syntax | 通过 |
| 2 | Persistence step 2 | 通过 |
| 3 | Persistence step 3 | 通过 |
| 4 | Persistence step 6 stage 1 | 通过 |
| 5 | Persistence step 6 stage 2 | 通过 |
| 6 | Persistence step 6 stage 3 | 通过 |
| 7 | Persistence step 6 stage 4 repository concurrency | 通过 |
| 8 | Persistence step 6 stage 4 Lease and Peer Ask HTTP | 通过 |
| 9 | Persistence step 6.1 Lease generation | 通过 |
| 10 | Worker lease generation | 通过 |
| 11 | Migration 8 | 通过 |
| 12 | API integration | 通过 |
| 13 | MCP integration | 通过 |
| 14 | Security integration | 通过 |
| 15 | OIDC integration | 通过 |
| 16 | Worker integration | 通过 |

汇总：

- 套件数量：16
- 通过：16
- 失败：0
- 退出码：0
- 总耗时：48,812 ms
- 环境警告或异常：无

## 4. 完整性能复测

### 执行参数与独立输出

先确认 `tools/hydrate-benchmark.mjs` 支持：

```text
--output=<file>
```

本次实际命令：

```text
npm run benchmark:hydrate -- --output=docs/hydrate-benchmark-followup-results.json
```

因此：

- 原始数据 `docs/hydrate-benchmark-results.json` 未被覆盖或修改。
- 本次完整复测数据保存于 `docs/hydrate-benchmark-followup-results.json`。

### 实验条件对比

| 实验 | 数据源 | 工作负载 | 测量内容 |
| --- | --- | --- | --- |
| 原始阶段五基准 | 独立临时文件 SQLite | 固定种子、完整业务结构 | 1 次首次、5 次同连接重建、3 次完整服务启动 |
| GPT 独立 warm 复测 | 独立内存 SQLite | 简化 workload | 5 次 warm hydration 中位；不含服务启动；未测 1,000×100 |
| 本次完整复测 | 独立临时文件 SQLite | 与原始基准相同的确定性 workload | 1 次首次、5 次同连接重建、3 次完整服务启动 |

GPT 的内存数据库简化 workload 与文件数据库完整 workload 条件不同，不能直接等同或混为同一基线。

### 四规模结果对比

单位为毫秒。

| 规模 | 原始重复中位 / 最大 | GPT 独立 warm 中位 | 本次重复中位 / 最大 | 本次首次 | 本次启动总耗时中位 | 本次状态加载中位 | 本次 startup hydrate 中位 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 × 10 | 3.688 / 5.105 | 2.850 | 3.283 / 3.491 | 4.434 | 76.222 | 9.616 | 5.359 |
| 1,000 × 10 | 44.497 / 46.526 | 28.265 | 43.134 / 44.958 | 46.813 | 125.467 | 56.695 | 51.455 |
| 5,000 × 10 | 226.562 / 242.132 | 159.259 | 223.538 / 398.867 | 221.168 | 332.614 | 256.542 | 251.899 |
| 1,000 × 100 | 578.236 / 657.043 | 未测 | 914.731 / 941.090 | 906.826 | 600.239 | 525.206 | 520.622 |

### 结果分析

- 100×10、1,000×10、5,000×10 的重复中位与原始基线接近：
  - 100×10：3.283 ms，对比 3.688 ms；
  - 1,000×10：43.134 ms，对比 44.497 ms；
  - 5,000×10：223.538 ms，对比 226.562 ms。
- 5,000×10 最大样本 398.867 ms 高于原始最大 242.132 ms，原始样本整体仍落在同阶范围。
- 1,000×100 的本次同连接重复样本约 902–941 ms，明显高于原始 578.236 ms；但同次独立进程启动阶段：
  - 启动总耗时中位 600.239 ms，对比原始 623.533 ms；
  - startup hydrate 中位 520.622 ms，对比原始 542.051 ms；
  - 状态加载中位 525.206 ms，对比原始 546.458 ms。
- 同次 1,000×100 数据生成的 `seeding_ms` 为 1,472.142 ms，而原始为 862.600 ms，说明该轮数据生成和同连接重复阶段受到明显瞬时环境波动影响；独立服务进程阶段仍接近原始基线。
- 代码与基准脚本在审计基准后未修改，不能把该波动认定为代码回归，也不据此进行优化。
- GPT 独立内存复测的三项结果均低于文件数据库完整基准，符合简化 workload 与内存数据库条件差异，方向上支持结果同阶。

本轮只复测，不进行性能优化。原始“未来复查触发条件”继续保留。

## 5. 数据库备份与恢复验证

执行：

```text
npm run verify:persistence
```

在独立临时 Schema v8 数据库和临时恢复副本上调用 `backup`、`restore`、`restore-drill`，结果：

- 源与恢复数据库 Schema 版本：8
- `PRAGMA integrity_check`：`ok`
- `PRAGMA foreign_key_check`：0 违规
- 六张业务表行数一致：projects 1、tasks 3、task_events 4、memberships 1、peer_asks 1、idempotency_keys 1
- Lease generation：`0 / 3 / 7` 保持
- Migration 8 类型触发器两个均存在
- 全表 SHA-256 摘要一致
- 事件 `request_id`、幂等记录及响应体一致

所有实验均使用独立临时数据库，没有操作真实项目数据库。

## 6. 原始四项技术债最终结论

| 技术债 | 结论 |
| --- | --- |
| Task 业务与幂等记录两阶段提交 | **已解决**：业务、Event、幂等记录同一 UnitOfWork；故障回滚测试通过 |
| 多进程 SQLite 竞争 | **已验证并完成针对性加固**：字段级条件更新、generation、独立进程 IPC 测试和 busy_timeout 通过；保持单服务实例边界 |
| request_id 持续回归覆盖 | **已解决**：本次完整 HTTP/MCP/Worker 回归与实际测试运行均通过 |
| hydrateState() 全量重建性能 | **已建立性能基线，接受现有设计**：保留复查条件；本次完整复测完成，不进行优化 |

## 7. 已知架构限制

继续明确保留：

1. Minimap 保持单服务端实例部署，不支持多个服务实例共享同一 SQLite 数据库。
2. 旧客户端不携带 `expected_lease_generation` 时仅获得兼容级租约保护。
3. Lease generation 不承担完整 Agent Run 执行身份隔离；该能力留待后续 Agent Run 架构。
4. 历史无 `request_hash` 的幂等记录无法验证原始请求内容，仅保留权限感知的兼容回放。
5. COMMIT 成功后、HTTP 响应发送前进程异常退出的精确测试覆盖缺口仍保留。
6. 性能结果依赖当前硬件、Node.js、SQLite、页缓存、GC 和多进程负载，不是跨环境绝对标准。

这些限制均已在验收材料中明确记录，不影响本轮补充验收结论，也不为消除全部限制而扩大重构范围。

## 8. 当前 Git 工作区状态

- HEAD 保持：`2b77a232c12f963a69bab20c477db4f014b4686a`
- 业务源码、Migration、Schema 和自动化测试与审计基准一致。
- 原始独立审计报告 `docs/minimap-persistence-independent-audit.md` 原样保留。
- 本轮补充产生：
  - 修改：`docs/hydrate-benchmark-report.md`
  - 新增：`docs/hydrate-benchmark-followup-results.json`
  - 新增：`docs/persistence-audit-followup-report.md`
  - 保留原始未跟踪审计报告：`docs/minimap-persistence-independent-audit.md`
- 未执行 Git Commit。
- 未执行 Git Push。

## 9. 最终建议

GPT 已完成独立源码审查与独立实验；本报告记录的是 DeepSeek 在白名单补充范围内完成的测试、完整性能复测、数据库恢复验证和文档收尾。

- AUDIT-P2-001 已修复。
- AUDIT-P2-002 的回环 TCP 测试证据缺口已补齐。
- 完整 `npm test`、四规模完整基准复测、Schema v8 备份恢复、`integrity_check` 与 `foreign_key_check` 均完成。
- 四项原始技术债已有最终结论，已知架构限制继续明确保留。

基于上述补充证据，**建议项目负责人正式关闭持久化重构**。最终关闭决定由项目负责人作出；本报告不替代或修改原生 GPT 独立审计报告的 `CONDITIONAL PASS` 原始结论。
