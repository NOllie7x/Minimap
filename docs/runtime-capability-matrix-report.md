# Minimap v0.3 子阶段 2.1 Runtime 能力矩阵验收报告

**工程结论为通过，范围限于 Runtime 能力声明、Profile/Run 绑定、证据门禁与离线 CLI 诊断。** 起点为 `main` 的 `5ee05d6`，阶段 2.1 代码与测试提交为 `ab7ee0ea8a013fb20f755dc0db81efc439caeefe`。Schema 仍为 v11，没有新增迁移，没有执行 Git Push，也没有改动真实业务数据库。产品负责人尚未做最终产品验收。

## 一、阶段交付目标

本阶段落实[完整实施清单](v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) §3.1：

1. 为 Provider、CLI 和 API Runtime 建立统一能力声明，覆盖清单要求的 13 类能力。
2. 所有能力值严格区分 `supported`、`unsupported`、`unknown`，不把未知当作支持。
3. 将官方文档声明与当前环境探测证据分开，并区分接口探测与行为探测。
4. 把能力绑定到 Provider、Executor、Runtime、版本、平台和必要时的模型。
5. 为能力声明生成版本指纹，在创建 Run 时固化不可变快照。
6. 防止未知能力、过期版本、错误身份和 Profile 伪造状态进入受信结果。
7. 提供 Codex CLI 隔离离线探测，以及 Runtime Matrix 的文本与 JSON 输出。
8. 保持旧 Profile、旧 API、Worker、MCP 和 v11 持久化机制兼容。

本阶段不交付真实 Provider Adapter、模型执行、MCP 工具调用、Subagent 治理或前端展示。这些边界保留给后续子阶段和阶段 10。

## 二、验收标准与实际完成情况

§3.1 共 18 个复选框：17 项后端与证据契约已通过，最后 1 项是“前端展示未知或聚合状态”，按要求保留至阶段 10，不提前勾选。

| 验收点 | 实际结果 | 可复核证据 |
| --- | --- | --- |
| 覆盖 13 类要求能力 | 统一声明 16 项能力，拆分出 `subagent_event_stream`、`cost_reporting`、`mcp_config` | [能力定义](../server/runtime-capabilities.js:5)、[目录](../server/runtime-catalog.js:14) |
| 三态判定 | 支持、不支持、未知；没有证据时结果为 `unknown` | [判定函数](../server/runtime-capabilities.js:59)、512 组真值表测试 |
| 证据可信度 | 缺文档、缺探测、冲突、仅接口均不能形成支持或不支持结论；只有文档与行为探测一致才标记 `verified` | [证据评估](../server/runtime-capabilities.js:39) |
| 身份范围 | 精确匹配 Provider、Executor、Runtime、版本、平台和可选模型；未匹配身份全部未知且无版本指纹 | [身份解析](../server/runtime-capabilities.js:31)、[解析逻辑](../server/runtime-capabilities.js:98) |
| 模型覆盖规则 | 精确模型声明优先；没有时回退 `model: null` 通用行；不回退混合字段 | 专项测试 `model precedence` |
| 版本指纹与漂移 | 规范 JSON 的 SHA-256 指纹 `rc1-...`；目录变化使旧绑定 stale；新 Run 在写事务内拒绝过期绑定 | [指纹生成](../server/runtime-capabilities.js:78)、[Run 快照](../server/runtime-catalog.js:43)、[冻结快照](../server/execution-repository.js:180) |
| Profile 防绕过 | Profile 只能提交 Runtime 名称/版本，服务端重算平台、状态和指纹；伪造状态、额外能力键、错误版本和部分身份被拒绝 | [绑定校验](../server/runtime-capabilities.js:106)、[Profile 创建](../server/repository.js:944)、[Profile 更新](../server/repository.js:1077) |
| 旧 Profile 兼容 | 未绑定旧 Profile 保留原元数据，但 `inspectSnapshot` 返回 `unbound`，`compareRequirements` 对任何要求都以 `actual: unknown` 拒绝 | [旧路径](../server/runtime-capabilities.js:132)、专项测试 `legacy-forged` |
| 官方文档与实测分离 | 每项声明独立保存 `documentation` 与 `probe`，输出中保留原因码和证据时间 | [目录声明](../server/runtime-catalog.js:14)、[CLI JSON 输出](../tools/runtime-matrix.mjs:18) |
| Codex 隔离探测 | 临时目录和最小环境变量、绝对路径、无 shell、超时、输出上限、原始输出不回传、自动清理 | [探测脚本](../tools/probe-codex.mjs:8) |
| Runtime Matrix CLI | 文本、JSON 和 `--probe-codex` 三种模式，探测差异非零退出 | [CLI](../tools/runtime-matrix.mjs:5) |
| 旧 API / Worker / MCP / 持久化 | 未修改 Route、Worker、MCP 和 Schema；完整 23 组回归与 v11 恢复演练通过 | 自动化结果见第七节 |
| UI 未知/聚合展示 | 后端已给出未知原因，前端尚未实施 | 保留 §3.1 最后一项，阶段 10 验收 |

### 证据判定真值表

| 官方文档 | 实际探测 | 探测级别 | 最终状态 | 原因 |
| --- | --- | --- | --- | --- |
| 无 | 无 | — | `unknown` | `no_evidence` |
| 无或 `unknown` | 任意 | 任意 | `unknown` | `unconfirmed_reference` |
| 已知 | 无或 `unknown` | 任意 | `unknown` | `unverified` |
| 已知 | 已知但与文档不同 | 任意 | `unknown` | `conflict` |
| 相同 | 相同 | `interface` | `unknown` | `interface_only` |
| 相同 | 相同 | `behavior` | 文档/探测的状态 | `verified` |

因此，文档写“支持”不会直接得到 `supported`；CLI 参数解析成功也不会得到 `supported`。`unsupported` 同样需要行为证据，不能根据缺少某个参数反推。

## 三、文件变更清单

| 文件 | 变更 | 职责 |
| --- | --- | --- |
| `server/runtime-capabilities.js` | 新增 | 16 项能力、证据评估、身份解析、模型覆盖、指纹、Profile 绑定、快照检查和要求匹配 |
| `server/runtime-catalog.js` | 新增 | 经审查的 Codex 与 DeepSeek 目录；Run 创建前重查绑定 |
| `server/repository.js` | 修改 | Agent Profile 创建/更新时生成或重验绑定；快照入口统一走 Runtime 门禁 |
| `server/execution-repository.js` | 修改 | 创建 Run 时在事务内写入经复核的不可变 Profile 快照 |
| `tools/probe-codex.mjs` | 新增 | Codex CLI 隔离、离线、脱敏探测 |
| `tools/runtime-matrix.mjs` | 新增 | Runtime Matrix 文本、JSON 与探测对比命令行 |
| `tools/runtime-capabilities-test.mjs` | 新增 | 证据真值表、身份/模型、防伪造、兼容性、探测隔离和 CLI 回归 |
| `tools/test-all.mjs` | 修改 | 将 Runtime 能力矩阵专项测试纳入完整回归，总套件为 23 组 |
| `package.json` | 修改 | 新增 `runtime:matrix` 脚本 |
| `docs/runtime-capability-matrix-report.md` | 新增 | 本验收报告 |
| `docs/adr/0003-runtime-capability-evidence.md` | 新增 | 记录证据门槛、不可变绑定和兼容边界决策 |
| `docs/v0.3 research/Minimap-v0.3-MVP-开发清单-完整实施版.md` | 修改 | 勾选 §3.1 已验收的 17 项，保留前端展示项 |
| `README.md` | 修改 | 补充 Runtime Matrix 命令、验证方式和当前边界 |

本次代码变更集中在 9 个文件，共 552 行新增、12 行删除；没有新增数据库表、列、触发器或迁移。产品负责人原有的未跟踪讨论记录未改动、未暂存、未提交。

## 四、Runtime 能力矩阵及证据来源

### 当前目录结果

能力名对清单分类的覆盖关系及 2026-12-26 的目录结果如下。`unknown/reason` 中的原因保留在 JSON 输出和界面契约中。

| 内部能力名 | 清单类别 | Codex CLI | DeepSeek API |
| --- | --- | --- | --- |
| `native_subagents` | Native Subagents | `unknown/interface_only` | `unknown/no_evidence` |
| `subagent_model_override` | Subagent Model Override | `unknown/no_evidence` | `unknown/no_evidence` |
| `context_isolation` | Context Isolation | `unknown/no_evidence` | `unknown/no_evidence` |
| `shared_filesystem` | Filesystem Semantics | `unknown/no_evidence` | `unknown/no_evidence` |
| `supports_mcp` | MCP | `unknown/unverified` | `unknown/no_evidence` |
| `supports_function_tools` | Function Tools | `unknown/no_evidence` | `unknown/unverified` |
| `event_stream` | Event Stream | `unknown/interface_only` | `unknown/no_evidence` |
| `subagent_event_stream` | Event Stream（子 Agent） | `unknown/no_evidence` | `unknown/no_evidence` |
| `supports_interrupt` | Interrupt | `unknown/no_evidence` | `unknown/no_evidence` |
| `supports_resume` | Resume | `unknown/interface_only` | `unknown/no_evidence` |
| `usage_reporting` | Usage Reporting | `unknown/no_evidence` | `unknown/unverified` |
| `cost_reporting` | Usage Reporting（费用） | `unknown/no_evidence` | `unknown/no_evidence` |
| `streaming` | Streaming | `unknown/no_evidence` | `unknown/unverified` |
| `permission_config` | Sandbox / Permission | `unknown/interface_only` | `unknown/no_evidence` |
| `rate_limit` | Rate Limit | `unknown/no_evidence` | `unknown/unverified` |
| `mcp_config` | MCP 配置能力（辅助项） | `supported/verified` | `unknown/no_evidence` |

当前唯一 `supported` 是 Codex 的 `mcp_config`，其行为证据仅覆盖隔离目录内 MCP 配置的添加、读取、删除和复查。它不表示 `supports_mcp` 已通过，也不表示 MCP Server 或工具已被调用。

当前目录没有已确认的 `unsupported` 行。`unsupported` 分支由 512 组证据真值表验证，而不是根据某个参数缺失推断。

### 目录身份与指纹

| Runtime | Provider / Executor / Runtime / Version / Platform / Model | 目录指纹 |
| --- | --- | --- |
| Codex CLI | `openai / cli / codex / 0.180.0-alpha.5.1 / win32 / null` | `rc1-b93b342628f13af6b2d87ab73a00a625fdb9229965821fc0dbd18e28fcf9adad` |
| DeepSeek API | `deepseek / api / chat-completions / docs-2026-12-26 / null / null` | `rc1-8f77efefafff38ac8af3fbbebf751ad153eb0480dd7c6b6eb07b060d5faf021d` |

DeepSeek 的版本是官方文档快照日期，不是 Provider 发行版本号；目录没有按模型名绑定能力，也没有从模型名推断工具、Subagent 或执行环境。

### 官方文档来源

文档证据状态表示官方资料是否描述了对应接口或产品能力；它不等于当前环境可用：

- Codex Native Subagents：<https://developers.openai.com/codex/subagents/>
- Codex 非交互执行与 JSONL/resume：<https://developers.openai.com/codex/noninteractive/>
- Codex MCP：<https://developers.openai.com/codex/mcp/>
- Codex CLI 参考：<https://developers.openai.com/codex/cli/reference/>
- DeepSeek Chat Completion（tools、stream、usage）：<https://api-docs.deepseek.com/api/create-chat-completion/>
- DeepSeek 速率限制：<https://api-docs.deepseek.com/quick_start/rate_limit/>

文档证据日期统一记录为 `2026-12-26T00:00:00.000Z`。URL 校验要求 HTTPS、无用户名密码、无查询参数，避免把凭据写进目录或输出。

## 五、官方文档与实际探测结果

### 实际 Codex 探测

独立验收在本机官方 Codex 安装的 `resources\codex.exe` 上执行了项目探测命令。工具只输出版本、平台、时间和脱敏检查结果，不输出可执行文件路径或原始 stdout/stderr。

实测版本：`codex-cli 0.180.0-alpha.5.1`；平台：`win32`；探测时间：`2026-12-26T15:04:42.008Z`；目录差异：`[]`；退出码：`0`。

| 探测检查 | 级别 | 观察结果 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- | --- |
| `exec-json` | `interface` | `observed` | `codex exec` 接受 `--json`，帮助文本出现 JSONL | 不证明真实 Run 的事件结构、连续性或子 Agent 事件 |
| `exec-resume` | `interface` | `observed` | `codex exec resume` 帮助接口存在 | 不证明会话能恢复、上下文保留或恢复后行为正确 |
| `exec-subagents` | `interface` | `observed` | 同时接受 `--subagents` 与 `--no-subagents` 开关接口 | 不证明原生 Subagent 实际创建、隔离、预算或汇总 |
| `exec-sandbox-options` | `interface` | `observed` | `--sandbox read-only` 被接受，非法值 `invalid` 被参数解析拒绝 | 不证明 OS 级文件系统、网络或进程权限已被强制执行 |
| `mcp-stdio-roundtrip` | `behavior` | `observed` | 隔离 `CODEX_HOME` 中完成 MCP 配置的列出、添加、核对、删除和复查 | 不证明 MCP Server 启动、握手、工具发现或真实工具调用 |

探测对每个子进程设置 5 秒超时、128 KiB 输出上限和 SIGKILL 终止信号；不使用 shell，忽略 stdin。环境只提供临时 `CODEX_HOME`、Home、用户目录、临时目录，以及 Windows 必需的 `SystemRoot`，不继承 `OPENAI_API_KEY` 等凭证。

### DeepSeek 文档证据

DeepSeek 当前只有官方文档证据。`supports_function_tools`、`streaming`、`usage_reporting`、`rate_limit` 均保持 `unknown/unverified`，没有发起真实 API 请求，也没有读取或使用私人 API Key。

因此不能写成“DeepSeek 已验证支持工具调用或流式输出”。官方文档只说明产品接口，当前部署、模型、凭证状态和返回字段仍需后续受控实验确认。

## 六、独立技术审查发现和修复记录

审查先读完整清单 §3.1、两项既有 ADR、数据层与执行一致性报告、产品定位和前端基线，再逐行检查代码、目录、CLI 与测试，并重新执行探测和回归。未依赖上一轮开发者的结论。

### 分类结论

| 级别 | 数量 | 结论 |
| --- | --- | --- |
| P0 | 0 | 未发现凭证泄漏、未知能力授予、跨项目写入或历史快照静默改写 |
| P1 | 0 | 未发现旧 API、Worker、MCP、持久化或 Run 创建路径被破坏 |
| P2 | 1 项已修复，其余为明确风险/边界 | 修复不可信畸形快照可抛出底层类型错误的问题；未验证能力、兼容性和验证待办继续保留 |

### 已修复问题

**P2：畸形或恶意构造的快照在校验时会抛出底层类型错误，而不是稳定拒绝。**

- 位置：`server/runtime-capabilities.js:128` 的 `inspectSnapshot`。
- 原行为：`snapshot` 为 `null`、数组或含非法 Provider/空 Runtime 名称时，解构或身份校验会抛出异常；若未来 Adapter 只捕获业务结果，可能把异常路径变成非预期 500，而不是确定的“未知/不满足”。
- 修复：对非对象、非法身份和非法 Runtime 字段失败关闭，返回 `{ reason: "invalid_snapshot", row: null }`；`compareRequirements` 仍按 `actual: "unknown"` 报告未满足项。
- 回归：`tools/runtime-capabilities-test.mjs:72-84` 覆盖 `undefined`、`null`、数组、空 Provider 和空 Runtime 名称。

### 重点审查项及证据

1. **能力矩阵覆盖：** 16 个内部能力包含清单全部 13 类，并保留子 Agent 事件、费用和 MCP 配置三个独立维度，避免把近似概念混成一个 `supported`。
2. **三态与证据：** `evaluate()` 不让文档或接口单独授予状态；512 组组合覆盖文档缺失/未知/支持/不支持、探测同四态和两种探测级别。
3. **模型覆盖：** 精确模型行不混入通用行；通用行保持 `model: null`；仅凭模型名称不产生支持结果。
4. **身份匹配：** Provider、Executor、Runtime、版本、平台逐字段匹配；CLI 使用当前平台，非匹配平台整体未知。专项测试在本机确认 Codex `win32` 绑定；其他平台预期为未知。
5. **指纹漂移：** 变更证据、状态或身份会改变指纹；创建 Run 时目录重算，旧绑定返回 `409 RUNTIME_BINDING_REQUIRED`，创建失败时不会留下 Run 或事件。
6. **Profile 绕过：** Profile 不能写入 `native_subagents: supported` 等混合键，也不能自行声明 `runtime_status`；老 Profile 即使原元数据写了 `supported`，受信要求匹配仍返回 `actual: unknown`。
7. **更新原子性：** Provider 或 Executor 身份变化但未重新绑定时，更新失败且 Profile 版本保持不变。
8. **只读与隔离：** 探测不继承用户凭证，不返回原始输出；临时目录统一清理。OS 用户权限仍属于探测边界，见第九节。
9. **旧机制兼容：** 代码只改 Profile 创建/更新和 Run 快照入口，未改 Route、Worker、MCP、Schema 或迁移；完整回归与恢复演练均通过。
10. **复杂度：** 实现停留在纯函数矩阵、静态目录、两个 CLI 工具和现有 JSON 快照内，没有新增服务、依赖、表或迁移；复杂度与 §3.1 的范围相称。

### 刻意保留的兼容行为

- `model: null` 的通用目录行是跨模型声明。Profile 更改模型但仍命中同一通用行时，能力指纹不变；一旦命中模型专属行，指纹和快照会按专属身份检查。
- 历史未绑定 Profile 仍可创建旧式 Run，以保持数据层兼容；它不能在受信要求匹配中满足任何能力。阶段 2.2 必须把 Adapter 启动门禁绑定到 `compareRequirements()`，不能直接读取原始 `capabilities`。

## 七、自动化测试结果

环境：Windows、Node.js v24.18.0，全部使用隔离端口、内存库或临时目录。

| 命令 / 检查 | 实际结果 |
| --- | --- |
| `node tools/runtime-capabilities-test.mjs` | 通过，退出码 0；5 组输出；512 组能力与证据组合；含绑定、漂移、伪造、旧 Profile、探测隔离和 CLI |
| `npm test` | 通过，退出码 0；23/23 套件；总输出包含 API、MCP、安全、OIDC、Worker、Mission/Execution/Dispatch 仓储、数据层验收和 Runtime 矩阵 |
| `npm run verify:persistence` | 通过，退出码 0；v11 → v11；20 张表计数摘要一致；`integrity_check=ok`；外键违规 0；v9/v10/v11 保护触发器 30/17/6；负向约束通过 |
| `npm run runtime:matrix` | 通过，退出码 0；文本矩阵显示 Codex `mcp_config=supported`，其余能力均为未知或未知及原因 |
| `npm run runtime:matrix -- --json` | 通过，退出码 0；返回 2 个 Runtime、16 项能力、独立文档/探测证据和目录指纹 |
| `npm run runtime:matrix -- --probe-codex <官方 codex.exe 绝对路径>` | 通过，退出码 0；Codex `0.180.0-alpha.5.1`；5 项检查全部 `observed`；`differences=[]` |
| `git diff --check` / 暂存区检查 | 通过，无空白错误；仅有 Windows LF/CRLF 转换提示 |

Windows Worker SIGINT 相关用例在本轮完整回归中正常通过，没有删除或弱化任何测试，也没有使用真实业务库。

## 八、未验证能力与后续验证方案

| 未验证能力 | 当前状态 | 后续受控验证方案 | 验收证据 |
| --- | --- | --- | --- |
| Codex 顶层 JSONL 行为 | `event_stream=unknown/interface_only` | 在临时工作区以允许的最小模型调用启动短 Run，记录命令、退出码、JSONL 事件与时间顺序 | 真实事件流样本、结构化映射测试；不得只凭 `--json --help` |
| Codex 会话恢复 | `supports_resume=unknown/interface_only` | 创建可识别会话，停止后再恢复，核对 Session ID、上下文产物与最终退出码 | 两次 Run/Session 证据与恢复前后状态核对 |
| Codex 原生 Subagent | `native_subagents=unknown/interface_only` | 显式开关、受控工作区、最大深度 1/并发 1；观察创建、事件、等待、中断、汇总 | 真实子 Agent 事件或顶层聚合；不能伪造内部树 |
| Subagent 模型覆盖、上下文隔离、共享文件系统 | 均 `unknown` | 固定父/子模型与可识别上下文标记；比较持久化文件、事件和输出 | 对照实验证据后仅更新被证明的单项 |
| Codex 中断机制 | `supports_interrupt=unknown` | 启动可等待 Run，发送取消，记录进程树、退出码、残留与会话状态 | 进程/会话核实；无法中断时保留取消请求状态 |
| Codex Sandbox 强制执行 | `permission_config=unknown/interface_only` | 在隔离临时目录尝试授权外写入、读取与网络动作，核对 OS 拒绝和审计事件 | 正向 + 负向行为证据；不以参数解析成功代替 |
| Codex MCP 实际调用 | `supports_mcp=unknown/unverified` | 使用本地确定性 MCP Server，完成握手、工具发现与一次无外部副作用调用 | 工具调用事件、输入输出摘要、退出码；`mcp_config` 不能替代 |
| DeepSeek Function Tools | `unknown/unverified` | 经产品负责人批准后，用受控测试 Key 发起最小无副作用请求，核对工具定义、调用与返回 | 请求元数据、响应结构、用量；不保存明文 Key 或完整隐私内容 |
| DeepSeek Streaming | `unknown/unverified` | 小请求开启 stream，验证增量分片、结束标记与错误映射 | 流式事件样本与解析测试 |
| DeepSeek Usage / Cost | `unknown/unverified` | 核对响应中的 Token 字段；只有可靠费用字段才记为费用 | 原始字段映射；缺失时继续显示 `unknown` |
| DeepSeek Rate Limit | `unknown/unverified` | 在允许的配额内核对限流响应和重试头，禁止压测式探测 | 文档 + 受控响应证据 |
| `unsupported` 实际行 | 当前无 | 为确实不具备的能力设计负向行为实验，例如隔离上下文或文件系统共享 | 负向行为证据；不能由参数缺失推断 |
| 前端未知/聚合展示 | 未实施 | 阶段 10 按设计规范显示 `supported`、`unsupported`、`unknown` 和原因；不可观测时只展示顶层 Run | 页面与 API/矩阵一致性测试 |

真实模型、MCP 或恢复实验都可能产生费用或外部副作用，必须在后续阶段由产品负责人明确批准测试预算与范围后执行。

## 九、架构限制和风险

1. **静态证据目录不是自动事实数据库。** 目录由代码审查维护，文档 URL 可变；更新目录必须重新检查证据、时间、身份和测试，不能自动信任探测输出。
2. **`behavior` 是审查标签，不是完整证明系统。** 每个检查名对应一个窄实验。扩大结论仍需要人工审查实验设计与覆盖范围。
3. **平台和版本严格匹配。** 当前 Codex 行只覆盖 `win32` 与 `0.180.0-alpha.5.1`；升级、平台迁移或模型专属声明都会使旧绑定未知或过期。
4. **通用模型行有意跨模型。** `model: null` 表示目录对 Runtime 的通用声明；若某模型能力不同，必须新增精确模型行，不能依赖名称猜。
5. **旧 Profile 的原始能力字段不是受信结论。** 兼容数据仍然存在，但 Adapter 必须调用 `compareRequirements()`；任何直接读取原始字段放行的代码都是回归风险。
6. **本阶段没有 Adapter 启动门禁。** Run 创建已保证绑定和不可变快照，但真正启动前的“计划要求满足”和错误映射属于 2.2/3，不能据此声称已实现执行防护。
7. **CLI 探测不是 OS 沙箱。** 它只隔离配置目录和子进程环境变量，子进程仍以当前操作系统用户权限运行。调用方必须传入可信官方二进制，不能传入不可信脚本或下载的未知程序。
8. **探测证据只证明检查到的最小范围。** `mcp_config`、参数接口和配置回环均不被扩展成 MCP 工具、模型执行或安全隔离已实现。
9. **DeepSeek 当前无法支持自动启动。** 只有文档证据，所有相关能力保持未知；若 2.2 要求工具或流式能力，Adapter 应明确拒绝启动而不是降级假定支持。

## 十、对下一阶段的接口约定

子阶段 2.2 的 Agent Profile 与 Adapter 契约应直接建立在以下接口上：

1. **Adapter 身份：** 每个 Adapter 声明的 Provider、Executor 类型、Runtime、版本和平台必须能映射到矩阵身份；CLI 能力按当前平台，API Runtime 使用目录声明的跨平台身份。
2. **启动门禁：** Adapter 启动前必须从 Run 的不可变 `profile_snapshot` 调用 `inspectSnapshot()` 与 `compareRequirements()`。只有 `reason === "matched"` 且 `matches === true` 才允许继续；过期、未绑定、畸形、未知或不匹配均拒绝。
3. **稳定错误：** 已有 `INVALID_RUNTIME_CAPABILITY`（输入/绑定非法，400）和 `RUNTIME_BINDING_REQUIRED`（创建 Run 时绑定过期或缺失，409）。2.2 应新增明确的能力未满足错误，并在不泄漏原始 Runtime 输出的前提下返回不满足的能力名、期望值和实际值。
4. **Profile 责任：** 模型 ID 与 Reasoning Level 分开；Profile 声明 Executor 和要求的 Runtime 能力，但不能自行声明能力结果。Profile 修改只影响未来 Run。
5. **Run 责任：** Run 固化 Profile 版本、Model、Runtime 身份、能力版本和状态。目录升级不改写旧 Run；新 Attempt 重新按当前 Profile 绑定验证。
6. **Adapter 返回契约：** 统一返回 Run ID、Runtime Session ID、进程状态、退出码和规范化事件；Provider 私有输出不得泄漏到业务层。
7. **能力语义：**
   - `mcp_config` 只允许配置管理；启用真实 MCP 工具要求 `supports_mcp=supported`。
   - 启用原生子 Agent 要求 `native_subagents=supported`；指定不同模型还要求 `subagent_model_override=supported`。
   - 观察子 Agent 细节要求 `subagent_event_stream=supported`；否则只展示顶层聚合。
   - 依赖沙箱配置或恢复时要求对应的 `permission_config` / `supports_resume`，当前二者仍未知，不能默认启用。
8. **目录更新流程：** 运行探测或受控实验 → 人工审查证据范围 → 修改 `server/runtime-catalog.js` 与测试 → 运行专项和完整回归 → 新指纹发布。探测输出不得直接写目录。
9. **事件与错误：** 2.2 生成的 `run.started`、`tool.*`、`run.failed` 等事件必须来自真实 Adapter/Worker 事实，并明确 `auth_failed`、`rate_limited`、`timeout`、`runtime_crashed` 等分类，不把未知行为写成成功。

## 十一、后端求职与个人学习知识点

- **能力协商与保守安全：** 用 `supported / unsupported / unknown` 三态处理异构运行时，尤其解释为什么“未知”既不能当“支持”，也不能推导“不支持”。这是后端集成与平台治理面试中的典型取舍。
- **证据分级：** 区分产品文档、接口存在、行为验证和持续可用性。CLI flag 只是接口契约，真正上线能力需要行为实验和版本化证据。
- **规范 JSON 与内容指纹：** 用稳定键序序列化后计算 SHA-256，把身份、证据和结论绑定为可比较的 revision；任何语义变化都会显式造成漂移。
- **事务内重验与不可变快照：** Profile 创建/更新校验、Run 创建时在写事务内再次重验并快照，说明“配置可演进而历史不可静默变化”的实现方式。
- **防绕过设计：** 白名单字段、服务端重算、拒绝客户端伪造状态、未知失败关闭、对畸形快照不抛非受控异常，都是“不要信任客户端输入”的具体落地。
- **子进程安全基线：** 绝对路径、`shell: false`、忽略 stdin、最小环境变量、临时目录、超时、输出上限、原始日志不回传和清理，可整理为 CLI 集成安全清单。
- **兼容性与安全边界：** 旧 Profile 保留数据可用性，但不能带来自动授权；向后兼容不等于向后授予能力。面试时可举出“旧数据可读取、受信任策略仍拒绝”的案例。
- **测试设计：** 512 组证据真值表、正负要求不对称、失败注入、事务回滚、实际 CLI 探测与脱敏单测，说明如何把策略表转成可复现证据。
- **可面试的项目故事：** “如何为不同 AI Runtime 设计能力矩阵而不虚报支持”——可以讲三态、证据分级、版本漂移、Profile 防伪造、历史快照和隔离探测的完整闭环。
