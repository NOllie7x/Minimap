# Minimap v0.3 阶段 2.2–2.4 联合实施与工程自审报告

**结论：本地工程实现、接线、专项测试和联合回归通过，范围限于 Profile/Adapter 契约、Subagent 治理边界和本机安全凭证/权限门禁。** 起点为 `main` 的 `7d1059af63e36ffaa81a78efb5c3d8b1bb004f15`，Schema 保持 v11，没有修改已发布迁移，没有启动阶段 3，没有执行 Push、付费模型、真实 Provider 请求或真实原生子 Agent 实验。真实 Runtime 行为验证仍未完成，生产 Adapter 注册表有意为空并失败关闭。

代码提交：`4b89e21502faacdd8e195e272fd6e26311fc9240`。本报告中的“通过”均指下列代码提交上的本地可复现工程验收；由同一开发者完成的审查属于自审，不是独立第三方验收。最终产品验收仍由产品负责人作出。

## 一、起点、环境与基线

| 项目 | 实测 |
| --- | --- |
| 工作目录 / 仓库根 | `D:\Minimap` / `D:/Minimap` |
| 分支 / 起始 HEAD | `main` / `7d1059af63e36ffaa81a78efb5c3d8b1bb004f15` |
| 本地分支关系 | 领先 `origin/main` 4 次提交；未 Push |
| Node / npm / Git | Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1` |
| 平台 | Windows；当前用户范围 DPAPI 可用 |
| 开始时工作区 | 无已暂存或已修改的跟踪文件；仅有受保护未跟踪讨论记录 |
| 受保护讨论记录 | `docs/Minimap-产品定位与Agent平台讨论记录-2026-12-26.md` 未读取、修改、暂存或提交 |
| 基线 `npm.cmd test` | 原自审记录退出码 0，核对 `7d1059a` 测试入口共 23 组 |
| 基线 `npm.cmd run verify:persistence` | v11→v11；20 张表摘要一致；完整性 ok；外键违规 0 |
| 测试隔离 | 临时目录、临时 SQLite、随机回环端口；未读取个人密钥文件或真实环境 Key |

收尾复核更正了自审的套件计数。`7d1059a` 的 `tools/test-all.mjs` 中 Runtime capability matrix 是第 23 组。本轮保留原 23 组，新增 4 组，共 27 组。后续修复及独立复测见[阶段 2 收尾报告](stage-2-closure.md)。

## 二、实际调用顺序

### 2.1 Profile 与 Run

```text
Profile 输入
  → repository 校验 JSON/未知字段/嵌套凭据
  → 若 profile_config_version=2：补齐安全默认策略并校验严格字段
  → Runtime Matrix 服务端计算 platform/status/revision
  → agent_profiles 持久化明文策略与不透明 credential_ref
  → createAgentRun 在写事务中重查目录并固化 profile_snapshot_json
```

修改 Profile 只增加版本，不更新旧 Run 快照。新 Attempt 使用当前 Profile；旧 Attempt 若 Profile 版本已变化，启动前由派发事务以 `RUN_PROFILE_CHANGED` 拒绝。

### 2.2 统一启动与派发

```text
受信服务端上下文（Symbol 标记，Actor/Project/Mission 不来自请求体）
  → 读取 Run、Mission、Dispatch
  → 检查租约 owner、generation、到期、Project 成员授权
  → inspectSnapshot + compareRequirements（必须 reason=matched 且 matches=true）
  → 精确核对 Adapter Provider/Executor/Runtime/Version/Platform 与模型匹配规则
  → 检查 Adapter 强制能力声明、工具、网络证据、Subagent、预算与凭证绑定
  → 路径/reparse 检查工作区
  → beginRunLaunch 事务发放一次性许可（不跨外部调用）
  → 仅许可生效后短暂解析 DPAPI 凭证并执行 Adapter
  → confirmRunStarted
  → 规范事件、用量与终止状态
```

预判拒绝先于许可；重放由持久化 `execution_commands` 返回 `launchGranted=false`，不再调用 Adapter。退出码 0 只进入 `blocked/exited`，独立验证保持 `pending`。API 无 PID/退出码时明确返回 `null` 与 `availability=false`。

### 2.3 生产入口与旧兼容边界

- 生产 HTTP 入口：`/api/v1/projects/{prefix}/missions/{missionId}/runs/{runId}/adapter/{launch|cancel|status}`。它创建受信上下文并调用统一启动器。
- 生产 Adapter 注册表为空；没有经行为验证的生产 Runtime Adapter。因此合法请求在当前生产实现中以 `503 ADAPTER_UNAVAILABLE` 失败关闭，且不发放许可。
- MCP 沿现有 HTTP 路径新增 `minimap_run_context`、`minimap_run_event`、`minimap_run_artifact`，身份取自已认证主体，不信任参数里的 Actor。
- 旧 `/tasks`、普通 Task 租约、旧 Worker CLI 和 Runner 保持原路径；旧 Worker 只处理 `mission_id IS NULL` 的 Task，不能写入 Mission Task。
- 原生 Subagent 始终挂在一个顶层 Run 下；不伪造成 Workstream。

## 三、代码与文档变更清单

### 3.1 新增实现

| 文件 | 职责 |
| --- | --- |
| `server/runtime-definitions.js` | 单一能力词汇、严格工具/操作/副作用枚举 |
| `server/runtime-errors.js` | 稳定错误分类、可重试性、状态码与脱敏 |
| `server/adapter-contract.js` | 规范事件白名单、顺序/去重/大小/归属和统一 Adapter 返回校验 |
| `server/runtime-adapters.js` | 隔离 CLI 进程与可注入 API 两类 Adapter 边界 |
| `server/mission-run-launcher.js` | 受信统一启动、取消、状态、许可和恢复入口 |
| `server/subagent-policy.js` | 默认关闭策略、能力门禁、分层预算控制器与聚合状态 |
| `server/security-policy.js` | 路径规范化、Junction/reparse 包含检查、命令和独立高风险授权 |
| `server/credential-store.js` | `keychain:` 不透明引用、Windows DPAPI 当前用户加密文件信封 |
| `server/mission-run-access.js` | 真实 HTTP/MCP 入口共用的 Run 身份、租约、阶段、工具和资源授权 |
| `server/runtime-adapter-registry.js` | 经审查生产 Adapter 注册表；当前为空 |

### 3.2 接线与修改

| 文件 | 变更 |
| --- | --- |
| `server/runtime-capabilities.js` | 保留原能力指纹；识别伪造状态；绑定 v2 策略字段 |
| `server/runtime-catalog.js` | 追加正式版 Codex `0.180.0` win32 行；旧 alpha 行及指纹原样保留 |
| `server/mission-domain.js` | v2 策略、权限、预算、Subagent、执行策略规范化与校验 |
| `server/repository.js` | Profile 创建/更新走 v2 规范化；允许服务端注入受信矩阵用于隔离测试 |
| `server/execution-repository.js` | Run 事件顺序查询、用量汇总、安全拒绝审计、Artifact 大小/路径限制 |
| `server/dispatch-repository.js` | 取消请求/确认、失败终止、启动失败保守 uncertain、重放与读回 |
| `server/index.js` | 生产 Adapter 入口、Mission Run 授权路由、统一错误详情 |
| `mcp/tools.mjs` | 三个 Mission Run 工具与严格参数校验 |
| `mcp-integration.mjs` | 既有回归扩展到 12 个工具，原普通 Task 路径保持不变 |
| `tools/test-all.mjs` | 23 组原覆盖 + 4 组新覆盖 = 27 组 |
| `package.json` | 4 个专项测试脚本；无新增依赖 |

### 3.3 测试与文档

- `tools/runtime-integration-fixture.mjs`：仅测试环境使用可信矩阵、临时 DB 和最小外部边界。
- `tools/mission-cli-fixture.mjs`：无网络、无模型的确定性本地 CLI 子进程。
- `tools/runtime-adapter-test.mjs`、`runtime-subagent-test.mjs`、`runtime-security-test.mjs`、`runtime-joint-acceptance-test.mjs`。
- [ADR-0004](adr/0004-runtime-adapter-subagent-security-boundary.md)、本报告、完整清单、README、MCP README 和 CHANGELOG。

没有新增数据库表、列或迁移。凭证引用使用既有的 `keychain:` 前缀并由 Windows DPAPI 后端实现，避免改写已发布 v10/v11 快照保护触发器。

## 四、证据依据与 Astra/Codex 可观察行为分级

### 4.1 本轮读取的设计与验收依据

- 完整清单 §0、§2 遗留项、§3.1–§3.4 及后续阶段交界；
- ADR-0001、ADR-0002、ADR-0003，尤其 ADR-0003 末节接口约定；
- Runtime 能力矩阵报告第八至十节、数据层验收、执行一致性报告；
- `minimap-personal-workspace.md` 的交接/失联语义；
- 产品设计与 Astra/Ultra 研究中 Adapter、Subagent、上下文、事件、预算、权限和工作区章节；
- `docs/design/v0.3/interactions.md` 第 04、07、08 页。

### 4.2 Codex 正式版版本适配

| 对象 | 核实结果 | 处理 |
| --- | --- | --- |
| npm 包装入口 | `@openai/codex 0.180.0`，`bin/codex.js` 为 Node 包装脚本 | 不当作原生可执行文件 |
| npm 原生程序 | `@openai/codex-win32-x64/.../bin/codex.exe`；`--version` 返回 `codex-cli 0.180.0` | 作为唯一探测输入 |
| 桌面内置程序 | `Codex-DeepSeek/bin/bin/codex.exe`，版本 `0.177.4` | 不登记、不替代 npm 正式版 |
| 项目隔离探测 | 正式版 5 项均 `observed`；`catalogRevision` 原为 null、差异为空、退出码 1 | 判定为目录未匹配，不是探测失败 |
| 目录更新 | 仅代码追加 `0.180.0` 行，旧 `0.180.0-alpha.5.1` 行未改 | 旧指纹保持 `rc1-b93b3426...` |

JSONL、resume、subagent、sandbox 参数探测仍仅为 `interface`；MCP 配置回环仅证明 `mcp_config`。它们不等于真实模型执行、恢复、Subagent、OS 沙箱或 MCP 工具调用。

### 4.3 Astra + Ultra / Codex 可观察行为证据表

| 主题 | 官方声明 | 本机已验证 | 本轮模拟数据/测试 | 待验证假设 | 后续验证方法 |
| --- | --- | --- | --- | --- | --- |
| 任务拆解与委派 | 公开资料描述 Codex/Ultra 可拆解并委派；具体决策策略未证明 | 无从本机官方 CLI 日志确认 | 测试控制器验证最大深度、并发、总数 | Ultra 何时主动委派、如何避免重复 | 固定只读任务重复运行，控制单 Agent 对照；只收工具/事件/输出 |
| 上下文隔离 | 公开资料声明子 Agent 独立上下文 | Codex `context_isolation` 仍 unknown | 可信测试矩阵正例；未知即拒绝开启 | 实际子线程是否共享隐藏上下文 | 放置可识别标记，比较子/父输出与持久化文件 |
| 文件系统语义 | 公开文档说明共享 Environment 时共享文件系统 | 未做真实实验 | `shared_filesystem` 单独三态；共享/未知禁止写入 | 不同 CLI 版本实际写入边界 | 在隔离仓库尝试父/子写入并审计 OS 拒绝 |
| 事件与可观测性 | 有顶层 JSONL/subagent 事件文档 | 只有 JSONL/subagent 接口观测 | 规范事件白名单纯本地进程测试；不可观测仅聚合 | 真实事件 ID、顺序、断点、子 Agent 归属 | 本地无网络实验捕获 JSONL，审查映射，不保存思维链 |
| 等待、中断、汇总 | 产品文档描述协作原语 | 中断仅接口未验证 | 取消竞争、父取消级联、迟到事件测试 | 是否真正停止进程树、如何汇总部分结果 | 启动可等待而无副作用任务，取消后核对进程树与退出证据 |
| 模型覆盖 | Runtime/API 文档可配置模型 | Codex 未验证 | 缺少 override 能力时拒绝开启 | 子模型覆盖是否影响能力与计费 | 父/子固定模型标识，对照用量和事件 |
| 禁止隐藏思维链 | 不属于可靠公开产品契约 | 本轮只设计可观察数据模型 | 事件 schema 拒绝任意私有字段、嵌套凭据 | 模型是否输出额外私有字段 | Adapter 丢弃未审查字段；仅记录事件、工具和结果 |

本报告没有把模拟控制器、`mcp_config` 回环或参数解析写成真实 Subagent/执行行为。

## 五、接口与数据契约

### 5.1 Profile v2 与权限示例

```json
{
  "profile_config_version": 2,
  "runtime_name": "codex",
  "runtime_version": "0.180.0",
  "requirements": {
    "supports_mcp": "supported",
    "native_subagents": "unsupported"
  },
  "subagent_policy": {
    "schema_version": 2,
    "enabled": false,
    "required": false,
    "max_depth": 0,
    "max_concurrent": 0,
    "max_total": 0,
    "allow_writes": false,
    "allow_parallel_writes": false,
    "model_override": null,
    "event_visibility": "aggregate",
    "tools": [],
    "budget": {
      "tokens": 0,
      "cost_micros": 0,
      "wall_time_seconds": 0,
      "turns": 0
    }
  },
  "execution_policy": {
    "schema_version": 2,
    "timeout_seconds": 300,
    "max_retries": 0,
    "retry_backoff_seconds": 0,
    "cancellation": "graceful"
  }
}
```

`permissionScope` 严格字段为 `tools`、`read`、`write`、`deny`、`network`、`external_side_effects`。缺省为无工具、无路径、高风险操作禁止、网络禁止、外部副作用禁止。`budget` 四项必须显式声明；零值表示额度已耗尽的硬零，不是无限；缺失非法。

### 5.2 凭证绑定

Profile、Run 和 SQLite 只保存形如 `keychain:test/run-secret` 的引用。安全存储写入时绑定：

```text
Project + Provider + Executor + Model + Profile + Role + PermissionScope 摘要
+ Worker + Mission
```

Windows 后端名为 `windows-dpapi-current-user`。启动前只读信封元数据核对绑定；许可提交后才调用 DPAPI 解密。解密结果只交给 Adapter 内存边界，CLI 通过单一 `MINIMAP_RUN_CREDENTIAL` 环境变量传入，不进 argv。其他平台/缺失后端返回 `CREDENTIAL_BACKEND_UNAVAILABLE`，不回退明文。

### 5.3 Adapter 返回与稳定错误

统一返回至少包含：

```json
{
  "runId": "run_...",
  "runtimeSessionId": "session-or-null",
  "processId": 1234,
  "processStatus": "exited",
  "exitCode": 0,
  "availability": { "processId": true, "exitCode": true },
  "events": [],
  "usage": null,
  "error": null,
  "verification": { "status": "pending", "passed": false, "independent": false }
}
```

API 没有进程 ID 或退出码时两者为 `null`，对应 `availability` 为 false。Adapter 自报 passed 不采信。稳定分类包括：

| 错误码 | 分类 | 可重试 | 典型来源 |
| --- | --- | --- | --- |
| `MODEL_UNAVAILABLE` | model_unavailable | 是 | 模型不可用 |
| `AUTH_FAILED` | authentication | 否 | Provider/预检认证失败 |
| `RATE_LIMITED` | rate_limit | 是 | Provider 限流 |
| `RUN_TIMEOUT` | timeout | 否，需新 Attempt 决策 | 执行超时 |
| `RUNTIME_CRASHED` | crash | 否 | 异常退出/崩溃 |
| `RUNTIME_CAPABILITY_UNMET` | capability_unmet | 否 | 能力或强制边界不满足，details 含 capability/expected/actual/reason |
| `RUNTIME_BINDING_INVALID` | binding_invalid | 否 | 未绑定、过期、平台、模型、畸形/伪造快照 |
| `PERMISSION_DENIED` | permission_denied | 否 | 工具、路径、阶段、身份或权限拒绝 |
| `BUDGET_EXHAUSTED` | budget_exhausted | 否 | 预算不足或实际超限 |
| `CANCEL_REQUESTED` / `CANCEL_NOT_CONFIRMED` | cancel_requested / cancel_unconfirmed | 否 / 是 | 取消请求与未确认停止 |
| `RUN_CANCELLED` | cancelled | 否 | 已确认停止 |
| `CREDENTIAL_UNAVAILABLE` / `CREDENTIAL_SCOPE_MISMATCH` | credential | 否 | 引用失效或绑定不符 |
| `EXECUTION_UNCERTAIN` | uncertain | 否 | 已发许可后失联，等待核实 |

原 `INVALID_RUNTIME_CAPABILITY`、`RUNTIME_BINDING_REQUIRED`、`RUN_LEASE_NOT_HELD` 等代码保留并纳入分类。

## 六、安全数据流与拒绝位置

| 数据流 | 不可信输入 | 服务端权威来源 | 拒绝位置 | 残余风险/后续 |
| --- | --- | --- | --- | --- |
| Profile → Run | 请求 JSON、工具/路径、预算、嵌套对象 | 认证主体、目录、版本/指纹 | Repository 严格白名单与嵌套凭据扫描 | 任意文本伪装成普通字符串无法内容识别 |
| Run → 启动 | 模型建议、计划文本、调用方自报 actor/state | DB 不可变快照、受信上下文、租约、成员关系 | 许可前统一启动器 | 本地 `x-minimap-actor` 仍不是生产可信认证 |
| 凭证 → 执行 | 引用、伪造绑定、环境 Key | DPAPI 信封、服务端绑定元数据 | 启动前绑定检查；许可后解密 | JS 内存字符串不能保证可清零 |
| 工具/事件 → DB | Provider 私有格式、模型输出、超长/嵌套载荷 | 白名单事件、稳定 ID、顺序/去重 | Adapter 合同、Repository、MCP 路由 | 部署日志文件与诊断包留待阶段 11 |
| 工具/产物 → 文件 | `..`、盘符、UNC、大小写、Junction、丢链目标 | `realpath` 根+现有祖先检查、权限摘要 | `security-policy` 与 MCP/启动器 | 检查与最终 open 之间仍应使用锚定句柄；无通用 OS 沙箱 |
| 命令/高风险动作 | 模型参数、任意命令、Profile 自述允许 | 受信命令注册表、独立 Decision grant | `authorizeRegisteredCommand` / `authorizeHighRiskAction` | 当前无通用任意命令桥；生产 Adapter 为空 |
| MCP → Mission Run | Ticket/Run ID、Actor、generation、路径、事件类型 | 已认证 HTTP 主体、成员关系、Run 租约、阶段、Profile 权限 | `mission-run-access`，拒绝后独立审计 | 审计失败保持拒绝，但不保证审计必落库 |

CLI 子进程使用绝对可执行路径、`shell:false`、固定工作目录、标准输出/错误上限、超时和进程树终止；环境不继承 `process.env`，显式覆盖 `PATH`、Home、用户目录和通用身份。测试用父进程 canary 验证无关变量不会进入子进程。Windows Node 运行时会保留必要系统根变量，该平台最小集合已纳入白名单与测试断言。

## 七、兼容、恢复与状态边界

- Schema 仍为 v11；没有新增迁移或改写旧迁移。
- 旧 Profile、未绑定 Profile、旧 Run 快照仍可读；新启动器要求 v2 策略并要求 `inspectSnapshot` 与 `compareRequirements` 同时匹配，空要求不能绕过未绑定快照。
- 修改 Profile 或目录升级不改旧快照；新 Run/Attempt 重新绑定。
- 同一启动键并发提交只产生一次许可和一次外部调用；不同键不能再次启动同一已派发 Run。
- 取消请求先持久化事件，Adapter 仅在确认停止后写 `run.cancel.confirmed`；无法确认则保留租约/恢复语义。
- 已发许可但 Adapter 报告启动失败或失联时，v11 允许 `starting → uncertain`，不允许 `starting → closed`。系统记录 `run.launch_failed`/`run.recovery_required`，保留名额并要求人工确认停止与工作区，不自动重试。
- 正常退出码 0 不写完成；Run 为 `blocked/exited`，验证为 `pending`。迟到事件被租约栅栏拒绝。
- 旧 Task 租约、Worker 和 MCP 回归全部保持通过。

## 八、测试复现与最终实测

以下命令在 Windows、Node.js v24.18.0、临时数据库/目录/隔离端口执行。每个专项脚本退出码均为 0。

```powershell
node tools/runtime-capabilities-test.mjs
npm.cmd run runtime:adapter:test
npm.cmd run runtime:subagent:test
npm.cmd run runtime:security:test
npm.cmd run runtime:joint:test
npm.cmd test
npm.cmd run verify:persistence
npm.cmd run runtime:matrix
npm.cmd run runtime:matrix -- --json
npm.cmd run runtime:matrix -- --probe-codex "C:\Users\olive\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe"
git diff --check
git diff --cached --check
```

| 命令 | 最终结果 |
| --- | --- |
| `node tools/runtime-capabilities-test.mjs` | 退出码 0；5 组证据/绑定测试，512 组能力真值表；旧 alpha 指纹一致，正式版行可匹配 |
| `npm.cmd run runtime:adapter:test` | 退出码 0；Profile、能力门禁、真实本地 CLI、可注入 API 全部通过 |
| `npm.cmd run runtime:subagent:test` | 退出码 0；默认关闭、显式开启、隔离、上限、竞争、取消、迟到重复全部通过 |
| `npm.cmd run runtime:security:test` | 退出码 0；DPAPI、路径、命令、高风险、环境白名单、泄漏、MCP 授权与审计全部通过 |
| `npm.cmd run runtime:joint:test` | 退出码 0；跨模块正例、并发、许可前拒绝、Profile 演进、恢复和生产失败关闭全部通过 |
| `npm.cmd test` | 退出码 0，27/27 套件，原 23 组全部保留 |
| `npm.cmd run verify:persistence` | 退出码 0；Schema v11；20 张表摘要一致；完整性 ok；外键 0 |
| `npm.cmd run runtime:matrix` / `--json` | 退出码 0；3 个已审查 Runtime 目录行，16 项能力 |
| 正式版 `--probe-codex` | 退出码 0；Codex `0.180.0`，5 项 observed，`differences=[]`，指纹非空 |
| `git diff --check` / `--cached --check` | 退出码 0；无空白错误，仅保留仓库既有 Windows 换行提示 |

当前受限沙箱的 `npm.cmd` 子进程令牌创建 Junction 返回 `EPERM`；同一代码直接通过 Node 隔离运行时可真实创建 Junction 并通过逃逸断言。随后在具备 Junction 创建权限的本地环境复跑 `npm.cmd test` 与安全专项，均为退出码 0，输出确认 `Junction escape was exercised`。普通文件 symlink 创建仍被宿主策略拒绝，测试明确输出该限制，不伪报文件链接通过；代码在允许 symlink 的平台上使用同一 `realpath` 祖先检查路径。

### 8.1 联合验收正例

真实项目代码完成的链路：

```text
createAgentProfile(v2)
→ createMissionPlan / validate / approve（测试夹具直接准备 Mission 状态）
→ createAgentRun（冻结快照）
→ bindRunWorkspace + enqueue + claim
→ createMissionRunLauncher.launch
→ compareRequirements / Adapter 身份 / 权限 / 预算 / 凭证 / 路径
→ beginRunLaunch 唯一许可
→ 本地 CLI 子进程写入临时 worktree、产生规范事件
→ confirmRunStarted → executor.exited(0)
→ Run=blocked、Dispatch=exited、Verification=pending
```

只有外部 Provider/进程边界与阶段 3 的完整 Mission 状态机由测试夹具准备或测试 Adapter 注入。

### 8.2 联合反例与修复证据

- Profile 修改或目录升级：旧快照不变，旧版本启动被拒绝，新 Attempt 使用新快照。
- 未绑定+空要求、过期、未知 Runtime、平台/模型错误、畸形/伪造状态、Adapter 身份伪造和空要求均不能绕过。
- 权限不足、凭证引用错误、预算不足、过期租约和开放许可重放：外部执行计数为 0 或保持 1，不增加业务事件与工作区副作用。
- 同一命令并发：一个许可、一次调用、一条 `run.launch_requested` 和 `run.started`。
- 预检失败零许可；已发许可后的失败/失联进入 uncertain，保留恢复决策，重放不重启。
- 超时、取消竞争、重复事件、畸形事件、私有载荷和迟到事件不误报成功、不重复执行。
- 越权、跨 Project/Mission/Run、旧代际、过期租约、错误阶段、伪造 Actor、保留生命周期事件和路径逃逸均在实际 HTTP+MCP 入口拒绝；必要拒绝写入独立审计，审计故障不转为放行。
- 假密钥标记未出现在 Profile/Run/SQLite、事件、错误、子进程可见的非授权环境、工作区、密文文件或测试结果；失败用例不打印密钥原文。

## 九、完整清单 36 项逐项验收

状态定义严格采用：已通过 33 项、部分完成 3 项、未完成 0、受阻 0、不适用 0。只有实现、测试和当前阶段验收条件同时满足才为“已通过”。

| # | 清单编号 / 原文摘要 | 状态 | 实现位置 | 测试或实测证据 | 剩余条件 |
| --- | --- | --- | --- | --- | --- |
| 1 | §3.2 Agent Profile 独立配置 Provider、Model、Reasoning Level | 已通过 | `server/mission-domain.js`、`repository.js` | `runtime-adapter-test` 快照与更新；旧仓库回归 | 无 |
| 2 | §3.2 Model ID 与 Reasoning Level 分开 | 已通过 | `mission-domain.js`、`repository.js` | Profile/Run/Audit 字段测试 | 无 |
| 3 | §3.2 Profile 声明 Executor 类型和能力要求 | 已通过 | `runtime-definitions.js`、`mission-domain.js` | 未知要求值/未知能力键拒绝；Capability 测试 | 无 |
| 4 | §3.2 工具、读写路径、禁止操作 | 已通过 | `mission-domain.js`、`security-policy.js` | 严格权限、越权与路径测试 | 无 |
| 5 | §3.2 Token、费用、时间、轮次预算 | 已通过 | `mission-domain.js`、`mission-run-launcher.js` | 缺失/负值拒绝、耗尽与超限回归 | 无 |
| 6 | §3.2 超时、重试、取消策略 | 已通过 | `mission-domain.js`、`runtime-adapters.js`、`dispatch-repository.js` | CLI 超时、取消竞争、API 确认取消 | 自动重试未启用，默认 0 |
| 7 | §3.2 Adapter 启动前验证能力 | 已通过 | `mission-run-launcher.js` | `reason=matched && matches=true` 全反例 | 无 |
| 8 | §3.2 统一返回 Run/Session/状态/退出码/事件 | 已通过 | `adapter-contract.js`、`mission-run-launcher.js` | CLI/API 成功、无 PID/退出码、失败与状态读回 | 无 |
| 9 | §3.2 私有事件格式不泄漏业务层 | 已通过 | `adapter-contract.js`、`runtime-adapters.js` | 私有字段/畸形载荷拒绝，数据库无私有内容 | 真实 Provider 映射实验待授权 |
| 10 | §3.2 CLI 与 API Executor 接口隔离 | 已通过 | `runtime-adapters.js` | 纯本地 CLI 进程与可注入 API 双实现 | 无 |
| 11 | §3.2 模型不可用/认证/限流/超时/崩溃分类 | 已通过 | `runtime-errors.js`、`runtime-adapters.js` | 稳定错误表、认证/超时/崩溃/输出限制回归 | 真实限流只能受控实验 |
| 12 | §3.3 以 Astra+Ultra 可观察行为为主要研究基准 | 部分完成 | 本报告第四节；研究文档 | 已做证据分级、对照矩阵和验证方法 | 需产品负责人授权真实无网络/受控实验 |
| 13 | §3.3 区分模型、智能级别、Runtime、Subagent、API | 已通过 | `runtime-definitions.js`、ADR-0003/0004、本报告 | 精确身份/模型覆盖与版本测试 | 无 |
| 14 | §3.3 记录拆解、委派、隔离、事件、等待、中断、汇总 | 部分完成 | 本报告第四节；`subagent-policy.js` | 本地控制器/事件合同通过；真实 Astra 在线行为未观察 | 真实行为实验与证据复核 |
| 15 | §3.3 不研究/存储隐藏思维链 | 已通过 | `adapter-contract.js`、本报告 | 事件字段白名单；只存可观察摘要/事件 | 不适用隐藏思维链 |
| 16 | §3.3 原生 Subagent 经 Adapter，不硬编码 OpenAI | 已通过 | `subagent-policy.js`、`runtime-adapter-registry.js` | 测试矩阵通用 Provider；生产目录无 fixture | 真实 Provider Adapter 另行审查 |
| 17 | §3.3 最大深度、并发、预算、工具由 Minimap 限制 | 已通过 | `subagent-policy.js` | 深度/并发/总数/预算竞争/工具越权测试 | 跨重启调度器留阶段 3+ |
| 18 | §3.3 MVP 禁止无界递归 | 已通过 | `mission-domain.js`、`subagent-policy.js` | 默认关闭、最大深度 3、无父预算不得预留 | 无 |
| 19 | §3.3 共享文件系统优先只读 | 已通过 | `subagent-policy.js` | shared/unknown 写开启被拒；仅 isolated 允许写 | 真实 OS 隔离实验待授权 |
| 20 | §3.3 无子 Agent 事件时只展示顶层/聚合 | 已通过 | `subagent-policy.js`、`adapter-contract.js` | 不可观测事件流时 aggregate，隐藏 child ID | 无 |
| 21 | §3.3 单 Agent 始终可用 | 已通过 | `subagent-policy.js`、`mission-run-launcher.js` | native unknown/unsupported 单 Agent 成功 | 无 |
| 22 | §3.4 API Key 使用 OS 安全存储 | 已通过 | `credential-store.js` | Windows DPAPI 当前用户真实加密/解密 | 其他平台只用 fail-closed 后端；需后续实现 |
| 23 | §3.4 SQLite/前端/配置/日志不保存明文 Key | 已通过 | `credential-store.js`、`mission-run-launcher.js` | 假密钥全库/密文/工作区/结果扫描 | 部署日志文件与诊断包留阶段 11 |
| 24 | §3.4 凭证只通过引用绑定 Profile/Run | 已通过 | `mission-domain.js`、`credential-store.js` | 引用格式、错误绑定、解密失败测试 | 无 |
| 25 | §3.4 日志、错误、事件、诊断包脱敏 | 部分完成 | `runtime-errors.js`、`adapter-contract.js` | 错误/事件/子进程输出/异常分支已测；无泄漏 | 阶段 11 部署日志、轮转和诊断包 |
| 26 | §3.4 子进程最小环境、可信路径、固定工作目录 | 已通过 | `runtime-adapters.js`、`security-policy.js` | canary、PATH/Home/身份覆盖、绝对路径、shell=false | 通用 OS 沙箱需真实 Adapter 证据 |
| 27 | §3.4 Run 最小工具和文件范围 | 已通过 | `mission-domain.js`、`mission-run-access.js`、`security-policy.js` | 权限子集、路径范围、共享 FS 写拒绝 | 真实 Runtime 工具行为待授权 |
| 28 | §3.4 MCP 验证 Run 身份授权而非 Ticket | 已通过 | `mission-run-access.js`、`server/index.js`、`mcp/tools.mjs` | 12 工具回归；MCP 跨 Project/Mission/Run/Actor 拒绝 | 无 |
| 29 | §3.4 MCP 校验参数、路径、资源归属、调用状态 | 已通过 | `mcp/tools.mjs`、`server/index.js`、`security-policy.js` | 参数白名单、逃逸、过期代际、错误阶段、错误 dispatch | 无 |
| 30 | §3.4 防穿越、symlink/Junction、Windows 规范化 | 已通过 | `security-policy.js` | Junction、丢链目标、改链 TOCTOU、UNC/跨盘/大小写 | 宿主禁止创建文件 symlink；需在允许环境补测 |
| 31 | §3.4 命令执行允许/受控策略 | 已通过 | `security-policy.js`、`runtime-adapters.js` | 绝对路径注册、无 shell、参数校验；CLI 固定 argv | 不提供通用任意命令桥 |
| 32 | §3.4 网络按 Runtime/Run 配置限制 | 已通过 | `mission-domain.js`、`mission-run-launcher.js` | 默认禁止、白名单、permission_config 证据、Adapter 强制声明 | 真实网络隔离行为实验待授权 |
| 33 | §3.4 删除/发布/部署/受保护分支独立授权 | 已通过 | `security-policy.js` | 默认禁止、Profile 不能自授权、独立 Decision 结构 | 当前不开放这些工具 |
| 34 | §3.4 外部文档/Issue/注释/Agent 内容不增权 | 已通过 | `mission-run-launcher.js`、`runtime-contract` | 受信上下文 Symbol；请求体伪造 Actor/状态拒绝 | 模型提示注入需真实实验补证 |
| 35 | §3.4 工具输出和 Artifact 大小/类型/路径校验 | 已通过 | `adapter-contract.js`、`execution-repository.js` | 输出 128 KiB、载荷 32 KiB、Artifact 1 GiB、checksum/type/path | 无 |
| 36 | §3.4 权限拒绝/越权/敏感操作审计 | 已通过 | `execution-repository.js`、`mission-run-access.js` | 实际 HTTP+MCP 拒绝落 `security.permission_denied`；审计失败仍拒绝 | 审计存储故障不保证恢复后补记 |

## 十、工程自审问题与修复

本轮由同一开发者完成，按 P0、P1、P2 自审；不是独立第三方验收。

### 已修复 P0 / P1

1. **P0 生产启动器缺少真实调用方。** 已将统一启动器接入生产 HTTP Adapter 入口并实例化凭据后端；生产 Adapter 注册表保持空，合法启动以 `ADAPTER_UNAVAILABLE` 零许可失败。回归：`runtime-joint-acceptance-test` 生产入口失败关闭用例。
2. **P0 Adapter 默认自报强制能力过宽。** CLI/API 工厂不再默认声称工作区、命令、网络、预算或 Subagent 强制；只有受信注册显式声明且全部满足才启动。回归：Adapter/API 缺少预算强制能力、网络强制失败。
3. **P0 凭证引用前缀与已发布 v11 触发器不一致。** `dpapi:` 快照会被数据库保护拒绝；改为既有 `keychain:` 不透明引用，由 Windows DPAPI 后端实现，不新增迁移。回归：真实 Run 创建、DPAPI 往返与错误绑定。
4. **P0 Adapter 报告用量超限仍可能按退出 0 成功。** 现在用量事件先写，再比较 Run/Mission 预算，超限以 `BUDGET_EXHAUSTED` 失败且不通过验证。回归：联合预算超限用例。
5. **P0 网络白名单只检查 Adapter 声明，不检查能力证据。** 现在同时要求矩阵 `permission_config=supported`；未知/不支持在许可前拒绝。回归：`runtime-security-test` 未知能力零调用。
6. **P1 已发许可后的启动失败尝试错误关闭 `starting`。** v11 禁止该转移；改为 `run.launch_failed → uncertain`、保留名额和恢复决策。可预测预检失败仍零许可。回归：许可前失败与许可后失败区分。

### 已修复 P2

1. 嵌套错误详情未对传入 secrets 递归脱敏；已修复并测试嵌套/超长/异常分支。
2. String 形式的高风险 grant 可被误当独立授权；已只接受带 `decisionId`、`approved:true` 的结构化 Decision。
3. Adapter 事件缺少稳定 ID 时曾生成进程内随机序列；现强制稳定 ID，避免重放重复。
4. MCP Run 事件未校验跨请求 sequence 单调；现查询该 Run 最后 `adapter_sequence`，重复 ID 允许幂等核对，新事件倒退拒绝。
5. CLI 子进程虽不复制 `process.env`，Windows Node 仍会补入用户 PATH/Home/身份；现显式覆盖空 PATH、临时 Home/AppData 和通用身份，并断言。
6. `npm.cmd` 进程树中的 Windows timeout 子进程在 `taskkill /T` 后仍可能残留；现 `taskkill` 有 1.5 秒上限，失败/超时后直接终止子进程并等待退出，CLI 超时回归在 npm 进程树下稳定通过。

### 保留风险

- 当前宿主策略拒绝普通文件 symlink 创建；Junction 已真实覆盖。允许 symlink 的平台应在 CI 复测。
- 已发许可后的启动失败需人工确认，占用名额直到恢复决策完成，这是 v11 安全状态机的刻意取舍。
- 本地模式 `x-minimap-actor` 仍是开发身份，不是生产强认证；共享部署继续使用 OIDC/可信网关。
- 生产无真实 Adapter，因此没有真实模型、Subagent、联网隔离或 MCP 工具调用通过本交付被宣称可用。
- 部署日志文件、轮转和诊断包属于阶段 11；当前只覆盖应用错误、事件、DB、工作区、子进程输出和密文信封。
- JavaScript 内存无法可靠擦除已解析的凭证字符串；最小生命周期与不落盘是当前可保证边界。

## 十一、真实 Runtime 实验方案（均待授权）

本轮没有运行下列实验，也没有读取任何真实 Key。默认最大调用为 0；建议总量只为后续审批提供上限，不构成已发生费用。

| 实验 | 前提 | 范围 / 最大调用与费用建议 | 停止条件 | 预期证据 | 清理 |
| --- | --- | --- | --- | --- | --- |
| Codex JSONL 行为 | 产品负责人批准；隔离仓库；官方 0.180.0 原生 exe；最小测试配置 | 1 次短无工具模型调用；费用上限由负责人设定 | 超时、输出上限、出现未批准网络/工具或成本触顶 | 命令、退出码、结构化事件、脱敏 stdout 摘要 | 杀进程树、删除临时 CODEX_HOME/仓库、保留脱敏证据 |
| Codex Resume | 上项成功；固定可识别 Session | 最多 2 次调用（创建+恢复），低区间成本 | Session 不符、无法确认停止、费用触顶 | 两次 Session ID、恢复前后产物与退出码 | 核实停止后删除临时会话 |
| Codex Native Subagent | Resume/事件基线；测试能力目录行；只读工作区 | 最多 1 个父 Run、深度 1、并发 1、总数 1；低模型费用上限 | 无事件归属、越界写、无法取消、深度/并发超限 | 子事件或聚合、等待/完成/中断、预算、进程树 | 核实全部子进程停止，保留脱敏临时工作区快照后删除 |
| Codex Sandbox/权限 | 隔离临时目录与不会外泄的哨兵文件 | 每个正向/负向 ≤1 次，总计 ≤4 次；模型费用最小 | 授权外读写/网络成功、无法审计或清理 | OS 拒绝证据、事件、进程/文件状态 | 删除临时目录；确认无残留进程 |
| Codex MCP 实际调用 | 本地确定性 MCP Server；无外部副作用工具 | ≤2 次握手/列工具/一次调用；本地费用按上项 | 无授权工具、握手失败、输出超限、超时 | MCP 请求/响应摘要、事件、退出码 | 停止 Server，删除配置与临时目录 |
| DeepSeek Tools/Stream/Usage/Rate | 独立无价值测试 Key；本机 DPAPI；预算与限额 | 每项 ≤1 个最小请求，合计费用设硬上限；限流不压测 | 401/429、费用达上限、输出/字段异常 | 脱敏响应结构、用量字段、事件与错误分类 | 吊销测试 Key，删除 DPAPI 测试引用，清临时数据 |
| 中断与失联 | 可等待且无副作用的 Run | 每场景 ≤2 次（正常/故障） | 停止无法确认、进程树残留、重复启动 | 取消请求/确认时序、Lease/名额、人工恢复决策 | 核实进程树和会话，清理临时 DB/工作区 |

所有实验必须保留单 Agent 对照，不要求或记录隐藏思维链，不自动更新生产目录；观察结果经人工审查后才可在独立代码提交中追加能力证据。

## 十二、交接与下一步

1. 阶段 2 后端工程范围可交接给阶段 3/7/10/11，但不得据此宣称阶段 2 全部完成，因为 §3.3 两项真实行为研究、阶段 10 的未知/聚合展示、§3.4 部署级诊断脱敏仍保留。
2. 阶段 3 服务层继续使用现有 Run/Dispatch/Lease，不在本轮提前实现完整 Mission 生命周期。
3. 真正接入 Codex/DeepSeek Adapter 前，先执行上述受控实验、实现对应生产 Adapter、明确网络/命令/文件强制手段，再把身份加入 `runtime-adapter-registry.js`。
4. 若后续要求“已发许可启动失败可直接关闭”，必须新增前向迁移并完成升级、重复运行、回滚、备份恢复和摘要演练。
5. 阶段 11 增加结构化日志/诊断导出时，应直接复用 `redactSecrets`、`safeDetails` 和 DPAPI 凭证边界，不能另建宽松日志路径。

## 十三、可用于后端求职复盘的实际问题

1. **为什么“能力匹配通过”必须同时检查 `reason` 和 `matches`？**
   形态上空的 unmet 列表可能来自畸形或未绑定快照；只看 `matches` 会把“没有可比较证据”误判为通过。证据：`runtime-capabilities-test` 与 `runtime-adapter-test` 的 unbound+空要求反例。
2. **如何让数据库唯一许可与外部进程之间没有“伪原子”？**
   SQLite 只在短事务发放一次 `launchGranted`，不跨进程调用；确认、事件、退出分别用命令回执与租约栅栏。证据：并发同一命令仅一次 `run.started`；重放第二次 `launchGranted=false`。
3. **为什么允许 Job 发布，不允许 Profile 自己授权删除？**
   Profile 是配置，不是针对某次不可逆动作的独立决定。高风险操作必须同时满足 Profile 允许、受信上下文与带 `decisionId` 的批准结构；默认 Profile 禁止全部高风险项。证据：`authorizeHighRiskAction` 回归。
4. **为什么已发启动许可后失败要进入 uncertain，而不是删除失败记录？**
   许可发出后，服务端无法仅凭数据库证明外部进程不存在。v11 只允许 `starting→uncertain`，保留名额和人工核实，避免自动重试造成双执行；代价是恢复较慢。证据：联合失败/失联与恢复决策测试。
5. **如何证明“没有把密钥写进日志或数据库”而不是只声称脱敏？**
   使用随机无价值假密钥贯穿 DPAPI、子进程 env、故意泄露输出、异常退出、事件、错误和工作区，逐字节扫描非授权记录；同时审计子进程环境 canary。证据：`runtime-security-test` DPAPI 与泄漏回归。
