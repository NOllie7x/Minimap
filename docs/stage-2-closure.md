# Minimap v0.3 阶段 2 收尾复核

2026-12-27 · Windows · Node.js v24.18.0

**本地工程范围通过，可进入阶段 3 的离线规划和人工审批开发。** 真实 Runtime 执行仍关闭。完整清单已勾选 50/54 项，剩余 4 项按原范围保留。此次工程复核不代替产品负责人验收、平台安全认证或真实厂商行为验证。

## 复核范围与证据

复核起点为 2.1 的 `7d1059a`，CLI 交付为代码 `4b89e21` 和文档 `2e0e378`。下文最终测试包含在该 HEAD 上追加的收尾修复。两次 CLI 提交本身不包含这些修复。对比确认 Schema、已发布迁移和依赖未改，package.json 仅增加 4 个测试命令。

| [实施清单](v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) | 已勾选 | 保留项与关闭条件 |
| --- | ---: | --- |
| §3.1 Runtime 能力矩阵 | 17/18 | 阶段 10 验证 UI 对未知能力与聚合事件的展示，缺乏证据时不画子 Agent 树 |
| §3.2 Profile 与 Adapter | 11/11 | 本地契约通过，生产启用另行验证 |
| §3.3 原生 Subagent | 8/10 | ① 完成指定基准的受控真实研究。② 保留可复核的任务拆解、委派、上下文隔离、事件、等待、中断和汇总记录。两项均须单独授权并按实际证据判定 |
| §3.4 安全与凭证 | 14/15 | 阶段 11 用假密钥验证部署日志、轮转文件和诊断包脱敏，保留现有错误、事件、数据库与工作区泄漏回归 |

§3.2–3.4 的 33/36 与 CLI 报告一致。测试入口另计，`git show 7d1059a:tools/test-all.mjs` 有 23 组，当前入口有 27 组。新用例并入联合套件，不另算套件数。原自审误记为 24 和 28，已同步更正。

## 本次审查与修复

| 优先级 | 发现 | 处置及验证 |
| --- | --- | --- |
| P1 | 测试矩阵中的只读 Planner 可以带着可写 Profile 通过启动门禁。增加预期拒绝用例后，修复前未得到预期错误 | [权限策略](../server/security-policy.js)由[启动器](../server/mission-run-launcher.js)及[Run 请求授权](../server/mission-run-access.js)共同调用。只读 Run 配置可写路径、write_file 或 edit_file 时返回 403 PERMISSION_DENIED。拒绝后派发保持 claimed，Adapter 调用 0 次。兼容的只读配置可启动测试替身。未观察到生产写入 |
| P2 | 不存在的 Project 使两组新路由提前返回且无响应，回归在 5 秒时超时 | [HTTP 路由](../server/index.js)统一由 checkRead 返回 404，与无读取权时一致 |
| P2 | JSON null 能绕过原对象检查。查询参数缺失或为空会被 Number 转为 0，重复值只取首项 | 写入要求 JSON 对象。context 必须带一个规范的非负十进制安全整数代际。非法请求返回 400，合法 MCP 上下文读取继续通过 |

[联合测试](../tools/runtime-joint-acceptance-test.mjs)增加了只读正反例和 9 个 HTTP 反例。前者使用临时库和可控 Adapter，另对授权函数注入运行态以单独验证权限判断。后者走本机真实 HTTP 入口，最后确认没有发放启动许可。只读检查能排除声明冲突，真实进程的写操作、命令与网络隔离仍须独立验证。

## 架构处理与启用条件

1. 本批真实实验授权额度为 0。后续须由产品负责人明确允许的 Provider、模型、版本、数据边界、请求次数与费用上限，设置超限停止条件。沿用[联合报告](runtime-adapter-subagent-security-report.md)的实验方案，保存脱敏记录和反例。不得从模型名称、CLI 帮助或测试替身提升能力状态。
2. [生产注册表](../server/runtime-adapter-registry.js)维持为空。能力检查同时要求 `reason === "matched"` 与 `matches === true`。身份和能力通过但缺少可信 Adapter 时返回 `ADAPTER_UNAVAILABLE`，无许可、无启动。绑定或能力不满足时可更早拒绝。仅在实际版本与平台的行为和隔离、预算、取消、凭证强制能力验证后，单独审查注册变更。开发用 x-minimap-actor 不可作为生产强认证依据。
3. 保留 v11。发出许可后启动结果不明确时进入 `uncertain`，保留并发名额，禁止自动重发和重复启动。恢复需先核实外部进程再记录决策。暂不为缩短等待引入 Migration 12。退出码 0 也只表示执行退出，验收仍待验证。
4. 当前仅接受 Windows 当前用户 DPAPI。其他平台在需要凭证时继续拒绝，禁止明文回退。新增后端须验证身份范围、引用绑定、错误脱敏和失败行为。Windows Junction 与普通文件符号链接分开记证，后者仍待有创建权限的环境补测。

## 最终复测

测试使用临时目录、临时 SQLite 和本机回环服务。未发起付费模型、真实 Provider API、真实外部 MCP 或真实原生子 Agent 调用。

| 检查 | 结果 |
| --- | --- |
| `npm.cmd test` | 正常 Windows 用户权限，CLI 原交付和最终修复版均为 27/27，退出码 0。包含能力矩阵、Adapter、Subagent、安全凭证和联合套件 |
| `npm.cmd run runtime:joint:test` | 退出码 0，覆盖启动去重、只读权限、许可前拒绝、恢复、取消、异常 HTTP 与空注册表 |
| `npm.cmd run verify:persistence` | 退出码 0，v11 → v11，20 张表，摘要一致，完整性 ok，外键违规 0 |
| `npm.cmd run runtime:matrix` 及 `-- --json` | 退出码 0，3 个目录条目各 16 项。两个 Codex 版本仅 mcp_config 为 supported，DeepSeek 全部 unknown |
| `node tools/runtime-matrix.mjs --probe-codex <本机 npm 原生 codex.exe 绝对路径>` | 退出码 0，正式版 0.180.0，5 项 observed，differences 为空。4 项为接口证据，只有 MCP 配置往返为行为证据 |

受限沙箱中首次全量测试在旧 Worker 的 SIGINT 退出断言失败。普通 Windows 用户环境复测通过，保留环境差异记录。不得据此宣称所有宿主的进程树退出均已验证。

## 下一阶段的证据边界

[集成夹具](../tools/runtime-integration-fixture.mjs)可直接设置 Mission 状态、插入 Task、记录预设的 valid 结果并注入受控矩阵。这能验证 Runtime 接线，不能证明阶段 3 的规划、审批或任务生成已经实现。下一轮 §4.1–4.3 联合成功路径应通过真实领域命令、服务端校验和事务生成工作。Planner 和 Reviewer 可使用确定性替身。保持执行型 Run 未物理启动。

相关依据见[能力矩阵报告](runtime-capability-matrix-report.md)、[ADR-0003](adr/0003-runtime-capability-evidence.md)和 [ADR-0004](adr/0004-runtime-adapter-subagent-security-boundary.md)。
