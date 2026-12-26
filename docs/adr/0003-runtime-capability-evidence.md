# ADR-0003：Runtime 能力以证据门槛和不可变绑定解释

> 状态：已接受，作为 v0.3 阶段 2 Runtime 接入的实现约束
>
> 日期：2026-12-26
>
> 基线：`5ee05d6`；阶段 2.1 代码提交：`ab7ee0ea8a013fb20f755dc0db81efc439caeefe`
>
> 关联：[完整实施清单](../v0.3%20research/Minimap-v0.3-MVP-开发清单-完整实施版.md) §3.1、[阶段 2.1 验收报告](../runtime-capability-matrix-report.md)

## 背景

Minimap 要接入不同 Provider、CLI 和 API Runtime。它们可能共享模型品牌，却有不同的子 Agent、工具、事件、恢复和权限接口。CLI 帮助中出现一个参数，只能说明接口存在；官方文档中出现一项能力，只能说明文档声明；二者都不等于当前版本在隔离环境中已经表现出该能力。

Agent Profile 可以由用户编辑，历史 Run 又必须能在后续 Runtime 或目录升级后解释。如果把 Profile 提交值、CLI 原始输出或模型名称直接当成能力事实，会出现四类错误：

- 把模型名中的“pro”或“subagent”当成 Runtime 能力。
- 把参数解析成功写成执行行为已通过验证。
- 把官方文档声明写成当前机器可用。
- 目录更新后静默改写旧 Run 的能力含义，或把旧 Profile 自动认定为新版本支持。

## 决策

### 1. 能力描述 Runtime，不描述模型猜测、权限或活跃 Run

`server/runtime-capabilities.js` 统一声明 16 项能力，覆盖清单 §3.1 的 13 类要求，并额外拆分出：

- `subagent_event_stream`：顶层事件流不等于子 Agent 事件可观测。
- `cost_reporting`：Token 用量不等于费用数据。
- `mcp_config`：MCP 配置读写不等于 MCP 工具可实际调用。

每项能力只有 `supported`、`unsupported`、`unknown` 三态。能力状态不授予文件、网络、工具或外部副作用权限。

### 2. 官方文档与探测证据分开，只有行为级一致证据才能定论

每项声明可分别保存：

- `documentation`：不含凭据和查询参数的 HTTPS 文档地址、状态与 UTC 日期。
- `probe`：检查名、`interface` 或 `behavior` 级别、状态与 UTC 时间。

判定规则如下：

| 证据情况 | 结果 | 原因码 |
| --- | --- | --- |
| 没有文档和探测 | `unknown` | `no_evidence` |
| 缺官方文档，或文档状态为未知 | `unknown` | `unconfirmed_reference` |
| 缺探测，或探测状态为未知 | `unknown` | `unverified` |
| 文档与探测结论冲突 | `unknown` | `conflict` |
| 二者同为支持或不支持，但探测仅为 `interface` | `unknown` | `interface_only` |
| 二者同为支持或不支持，且探测为 `behavior` | 同证据状态 | `verified` |

缺失证据不能推导出 `supported`，也不能通过未知的隔离证据推导出 `unsupported`。

### 3. 能力声明绑定完整 Runtime 身份

声明身份由以下字段组成：

- `provider`
- `executorType`
- `runtime`
- `version`
- `platform`（API Runtime 可为 `null`；CLI 绑定当前操作系统平台）
- 可选 `model`

身份匹配区分大小写并逐字段精确比较。先查找精确模型声明；不存在时只回退到 `model: null` 的通用声明。精确模型声明不回退混合通用声明的其他字段，避免把局部验证扩展成整行能力。未匹配的身份全部返回 `unknown`，且没有能力版本指纹。

### 4. 目录只接受经代码审查的声明

`server/runtime-catalog.js` 是唯一的服务端目录。Agent Profile 输入、CLI 探测输出、Provider 响应和前端数据都不能自动注册目录行。

探测工具只输出脱敏诊断；更新目录必须经过代码修改、证据复核和自动化测试。这样目录升级是显式、可审查的事件，而不是用户数据驱动的自升级。

### 5. 服务端生成 Profile 绑定，Run 固化不可变快照

Profile 要绑定时只提供 Runtime 名称和版本。服务端根据目录重新计算：

- `runtime_platform`
- `runtime_capability_version`
- 完整的 `runtime_status`

Profile 若自行提供版本或结果，服务端必须与重算值完全一致；额外字段、伪造状态、部分身份或错误身份均被拒绝。能力版本是规范 JSON 的 SHA-256 指纹，格式为 `rc1-<64位十六进制>`，覆盖完整身份与全部能力证据。

创建 Run 时在写事务中再次检查 Profile 绑定，并把当时的能力配置复制进 `agent_runs.profile_snapshot_json`。目录升级使指纹过期时，新 Run 返回 `409 RUNTIME_BINDING_REQUIRED`，旧 Run 快照保持原样。

### 6. 旧 Profile 只保留兼容元数据，不获得已验证能力

历史 Profile 可以不包含 `runtime_name` / `runtime_version`。该路径保留原 `capabilities` 元数据以兼容旧数据，但矩阵检查返回 `unbound`，任何能力要求都以实际值 `unknown` 判为不满足。

未来 Adapter 不得直接读取快照中的原始能力键做放行判断，只能使用 `compareRequirements()` 的受信结果。

### 7. Codex CLI 探测只作为显式操作员命令

探测脚本要求调用方给出绝对可执行文件路径，不在服务启动、请求处理或 Profile 绑定过程中运行。每次探测：

- 创建隔离临时目录作为 `CODEX_HOME`、Home 和临时目录。
- 只传最小环境变量，不继承 API Key 等用户凭证。
- 不使用 shell，忽略 stdin，设置超时和输出上限。
- 不读取模型凭证，不发起付费模型调用。
- 不返回原始 stdout/stderr、可执行文件路径或用户配置。
- 无论成功或失败都清理临时目录。

当前探测只确认版本、JSONL/resume/subagent/sandbox 参数接口，以及临时目录内 `mcp add/list/remove` 配置回环；不证明真实模型执行、Subagent、会话恢复或 MCP 工具调用。

## 备选方案及拒绝原因

- **用布尔值声明能力**：无法区分“不支持”和“尚不知道”，会诱导调用方把未知当作不支持或可用。
- **按模型名推断能力**：模型品牌不能代表 CLI/API Runtime 的工具、子 Agent 和权限接口。
- **文档即支持**：文档描述产品和版本，不证明本地版本、平台和配置实际可用。
- **CLI 参数存在即支持**：参数解析只属于接口证据，不能证明执行行为。
- **探测输出直接更新目录**：会让不可信本地输入决定服务端信任事实，并使历史解释不可审计。
- **目录升级自动改写 Profile 或 Run**：会改变用户已批准配置和历史 Run 的语义。
- **为能力矩阵新增数据库表**：当前 Profile 与 Run 已以 JSON 存储配置快照，JSON 内的显式字段和版本指纹足够，无需扩大 Schema v11。

## 后果

正面：

- 未知能力保持未知，调用失败原因可以追溯到证据缺失、仅接口、冲突或版本漂移。
- Profile 不能伪造支持结果，Run 历史不会被目录升级静默重写。
- 官方文档、接口探测和行为探测的证明力边界清晰。
- 旧数据无需迁移，旧 API、Worker、MCP 和现有持久化路径保持不变。

代价：

- 多数能力在完成行为验证前会保持 `unknown`，Product/UI 必须接受低频可用能力。
- 每次 Runtime 版本、平台或证据变化都可能改变指纹，需要显式重新绑定 Profile。
- 行为探测需要专门实验设计；现有 `interface` / `behavior` 两级标签本身不能证明实验充分。
- 静态目录证据来自可变的官方文档 URL，必须记录时间并在关键版本变化后重查。

## 阶段 2.2 必须遵守的接口

1. Adapter 启动前必须基于 Run 不可变快照调用 `compareRequirements()`；只有 `reason === "matched"` 且 `matches === true` 才能继续。
2. 需求只能声明 `supported` 或 `unsupported`，未知要求必须被拒绝，不能自动降级为“尝试启动”。
3. `mcp_config: supported` 不能替代 `supports_mcp`，后者在真实本地 MCP 工具调用验证前保持未知。
4. `native_subagents`、`subagent_model_override`、`subagent_event_stream`、`supports_resume`、`permission_config` 等必须在行为验证后再用于自动启用。
5. 新 Runtime、平台、版本、模型覆盖或证据变化只通过目录代码和测试发布；探测输出只作为复核材料。
6. Adapter 统一事件必须映射到 Minimap 规范事件；Provider 私有格式不能进入业务层。无法观测的子 Agent 只报告顶层 Run 或聚合信息。
