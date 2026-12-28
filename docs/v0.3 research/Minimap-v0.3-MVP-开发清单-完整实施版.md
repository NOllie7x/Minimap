# Minimap v0.3 MVP 开发清单（完整实施版）

> **文档类型：** MVP 工程实施与验收清单\
> **版本：** v0.3 --- Expanded Implementation Checklist\
> **日期：** 2026-12-14\
> **状态：** 建议作为 v0.3 后端实施基线；关键架构决策经 ADR 确认后冻结\
> **关联文档：** -
> 产品方向基线：`minimap-v0.3-product-development-design.md` -
> 技术研究：`minimap-v0.3-astra-ultra-research-and-development-guidance.md` -
> ADR：`adr/0001-mission-core-decisions.md` -
> 技术迁移：`multi-agent-mission-migration.md` -
> 体验设计：`Minimap 体验设计原则.md`

> 2026-12-26 确认的[正式前端设计基线](../design/v0.3/README.md)适用于阶段 10。确认设计不代表开始实施或已通过前端验收。

------------------------------------------------------------------------

## 0. 文档目的与使用规则

本清单把 Minimap v0.3 的 MVP
边界转化为可实施、可验证、可回归的工程任务。它是原《Minimap v0.3 MVP
开发清单》的扩展版本，保留原有产品方向、阶段顺序和核心架构，并补充数据一致性、Runtime
能力差异、安全、恢复、预算、端到端测试和运行维护要求。

### 0.1 优先级标记

-   **P0 --- MVP 必须：**
    缺少该项会影响核心闭环、安全性、数据一致性或交付可信度。
-   **P1 --- MVP 完成前应有：** 不一定阻塞第一条开发链路，但应在 MVP
    对外验收前完成。
-   **P2 --- 后续增强：** 明确不作为当前 MVP 的阻塞项。

### 0.2 清单执行规则

-   [ ] 每项只有在实现、测试和验收标准全部满足后才能勾选。
-   [ ] 每个阶段结束必须运行对应测试和完整回归。
-   [ ] 后端阶段验收通过后，才启动依赖该能力的前端改造。
-   [ ] 数据库迁移必须可重复执行、具备事务边界，并提供备份与恢复方案。
-   [ ] 破坏性迁移、删除旧接口或改变旧 Worker
    行为前，必须先确认兼容策略。
-   [ ] 新增状态、事件、错误码和 API 字段必须同步更新文档与测试。
-   [ ] 关键架构选择写入 ADR；尚未验证的 Runtime
    行为必须标记为假设，不得写成已确认事实。
-   [ ] 不以 Agent 自述作为系统状态、测试通过或交付完成的唯一证据。

### 0.3 MVP 核心对象与层级

统一采用以下概念：

``` text
Project
  └── Mission
        └── Workstream（优先复用现有 Task 模型）
              └── Agent Run
                    └── Runtime Subagent（可选、受限）
```

-   **Project：** 一个本地 Git 项目及其长期约束。
-   **Mission：** 围绕一个明确目标组织的一次项目级协作。
-   **Workstream：** Mission 内可分配、可验收的工作单元；若现有 Task
    模型能够承载，不重复创建另一套平行实体。
-   **Agent Profile：** 模型、Provider、角色、工具、权限、预算和 Runtime
    配置的组合。
-   **Agent Run：** 某个 Agent 对某个 Workstream 的一次实际执行尝试。
-   **Runtime Subagent：** 某个 Agent Runtime 内部创建的子
    Agent，不等同于 Minimap 顶层 Workstream。
-   **Artifact：** 可追溯的文件、报告、测试结果或其他交付产物。
-   **Human Decision：** 需要项目负责人作出决定、批准或豁免的事项。
-   **Review Pack：** 用于最终人工验收的证据集合。

### 0.4 MVP 范围冻结

本轮只验证一个闭合回路：

**一个本地 Git 项目，组织不同模型的 Agent 团队，在一个 Mission
中并行完成阶段目标，经过确定性集成、完整验证和人工验收后交付。**

必须包含：

-   [ ] 一个本地 Git 项目。
-   [ ] 最多三个顶层 Workstream / Agent Run 并行执行。
-   [ ] 至少两个不同 Provider。
-   [ ] 一个 Project 同时只运行一个 Mission。
-   [ ] Planner 提交结构化 Plan，服务端确定性校验。
-   [ ] 每个写入型 Agent Run 使用独立 Git Worktree 与 branch。
-   [ ] 真实 Run Event 与 SSE 实时看板。
-   [ ] 有界的预算、权限和执行生命周期。
-   [ ] 确定性 Synthesis、完整验证和人工 Review Pack。
-   [ ] 旧单 Agent Task、旧 API、旧 MCP 和旧 Worker 命令保持兼容。

关于 Subagent 的 MVP 边界：

-   [ ] 建立 Runtime Capability Matrix，明确各 Runtime 是否支持原生
    Subagent。
-   [ ] MVP 核心闭环不得依赖所有 Provider 都支持 Subagent。
-   [ ] 对支持原生 Subagent 的 Runtime，允许通过 Adapter
    做受控接入和技术验证。
-   [ ] 原生 Subagent
    默认关闭或仅在显式启用的测试配置中运行；启用时必须限制最大深度、并发、预算和工具权限。
-   [ ] MVP 不实现无界递归 Subagent，也不自建一套与成熟 Runtime
    重复的完整 Agent Harness。

明确不做：

-   [ ] Agent 市场、无限自治 Agent、无预算递归创建 Agent。
-   [ ] 未经验收自动合并主分支。
-   [ ] 把完整模型思维链作为产品核心内容。
-   [ ] 通用企业项目管理套件、首版多租户 SaaS。
-   [ ] 图片与音视频 Artifact（MVP 阶段暂缓）。
-   [ ] 未经验证就为所有 Provider 模拟相同的 Subagent 内部机制。
-   [ ] 将 Agent 数量、Token 消耗或动画活跃度作为产品成功指标。

------------------------------------------------------------------------

## 1. 阶段 0：冻结现有基线

### 1.1 代码与功能基线

-   [ ] 全量运行现有测试：API、MCP、Worker、前端语法检查及已有集成测试。
-   [ ] 记录当前测试结果、失败项和已知问题。
-   [ ] 记录当前 API 路由、MCP 工具、Worker 命令和配置项清单。
-   [ ] 确认旧 `/tasks`、旧 MCP 工具、旧 Worker 命令全部可用。
-   [ ] 记录当前前端页面、视图入口和全局状态依赖。
-   [ ] 确认当前 Git 仓库状态、当前分支和基线 commit。
-   [ ] 确认没有未处理的本地修改会被迁移或测试覆盖。

### 1.2 数据备份与迁移基线

-   [ ] 记录 SQLite schema 版本号。
-   [ ] 使用适合 SQLite
    的一致性备份方式备份数据库；不要在数据库写入期间简单复制活动数据库文件作为唯一备份。
-   [ ] 如启用 WAL，确认备份包含一致的数据状态。
-   [ ] 备份必要的运行数据、配置和非密钥项目元数据。
-   [ ] 验证备份文件可读取，并实际执行一次恢复演练。
-   [ ] 确认迁移框架支持增量迁移、事务、幂等执行和失败恢复。
-   [ ] 明确迁移失败时的处理方式：回滚、前向修复或从备份恢复。

### 1.3 兼容性基线

-   [ ] 为旧 API 建立回归测试。
-   [ ] 为旧 MCP 工具建立输入输出契约测试。
-   [ ] 为旧 Worker 单任务循环建立行为测试。
-   [ ] 记录现有 Task 数据字段和状态语义。
-   [ ] 记录当前 `peer_asks` 的生命周期和调用方。
-   [ ] 确认新增 Mission 模式不会强制旧 Task 数据迁移为 Mission。

**阶段验收：**
改动前功能基线全部有记录；数据库与运行数据有可验证备份；旧接口和 Worker
行为有回归测试。

------------------------------------------------------------------------

## 2. 阶段 1：数据层与领域模型

> **子阶段 1.6 的数据层验收记录**见[交付报告](../mission-data-layer-acceptance.md)。本节未勾选的 5 项含跨阶段要求。已验证的仓储能力和后续责任分别列在报告中，不能据此推断服务、执行器或界面已经交付。

### 2.1 数据模型设计

先检查现有
schema，复用已有实体和字段；不要仅为满足命名而重复建立语义相同的表。

-   [x] 明确 Project
    的持久化方式；若当前系统只有本地单项目配置，定义其后续可扩展的数据边界。
-   [x] 新增或扩展 `missions`：至少包含
    `project_id`、`goal`、`state`、`workspace_root`、`base_commit`、`lead_agent_id`、`concurrency_limit`、创建与更新时间。
-   [x] 新增或扩展 `agent_profiles`：至少包含
    `name`、`provider`、`executor_type`、`model`、`reasoning_level`、`role`、`capabilities`、`permission_scope`、预算配置和凭证引用。
-   [x] 新增 `mission_plans`：包含
    `mission_id`、`plan_json`、`schema_version`、`status`、`version`、`plan_hash`、`approved_by`、`approved_at`、`validation_result`、创建时间。
-   [x] 新增或扩展 `agent_runs`：包含
    `mission_id`、`workstream/task_id`、`agent_profile_id`、`attempt`、`state`、`provider`、`model_snapshot`、`executor_session_id`、`workspace`、`branch`、`base_commit`、`head_commit`、`lease_expires_at`、开始和结束时间。
-   [x] 新增或扩展 `run_events`：包含
    `event_id`、`mission_id`、`run_id`、`parent_run_id` 或 Runtime
    Subagent
    ID、`type`、`summary`、`payload`、`sequence`、`source_runtime`、`timestamp`。
-   [x] 新增或扩展 `artifacts`：包含
    `mission_id`、`run_id`、`type`、`path`
    或存储引用、`checksum`、`size`、`mime_type`、`commit_id`、`metadata`、验证状态。
-   [x] 新增 `task_dependencies`
    或扩展现有依赖关系；确保依赖关系可以映射到 Workstream。
-   [x] 扩展 `peer_asks` 或建立
    `human_decisions`，明确人工决策的类型、请求状态、决策结果、关联
    Mission / Run、请求和解决时间。
-   [x] 保留旧 Task 的 `mission_id = NULL` 兼容路径。
-   [x] 明确 Workstream 是否直接复用现有
    Task；如复用，禁止建立第二套无法同步的 Workstream 状态。
-   [x] 明确 Project、Mission、Task、Agent Profile、Run、Event、Artifact
    之间的外键关系。

### 2.2 数据约束与索引

-   [x] 启用并验证 SQLite 外键约束。
-   [x] 为所有关键关系设置适当的外键和删除策略。
-   [x] 为
    `missions.state`、`agent_runs.mission_id/state`、`run_events.mission_id/sequence`、`artifacts.mission_id/run_id`
    建立必要索引。
-   [x] 为 Run Attempt 建立唯一性约束，避免同一执行尝试重复创建。
-   [x] 为事件 ID 和 Mission 事件序列建立唯一性约束。
-   [x] 为同一 Mission 下的 Plan Version 建立唯一性约束。
-   [ ] 对 JSON 字段执行 schema 校验，不把任意 JSON 当作可信业务对象。
-   [ ] 定义时间统一使用 UTC 存储，前端按本地时区展示。
-   [x] 明确关键记录的保留、归档和删除策略。

### 2.3 快照、幂等与事务

-   [x] Agent Run 创建时保存 Agent Profile
    的不可变配置快照，避免后续修改 Profile 改变历史 Run 的解释。
-   [x] 快照包含 Provider、Model、Reasoning
    Level、Executor、工具、权限、预算和 Runtime 能力版本；不包含明文 API
    Key。
-   [ ] Mission Start、Run Dispatch、Synthesis、Human Decision
    等写操作支持幂等请求。
-   [x] 定义 `idempotency_key` 的作用域、过期策略和重复请求响应。
-   [x] 数据库状态变更与待执行 Dispatch
    记录采用可靠事务边界；避免数据库显示已派发但进程没有启动，或进程启动却没有对应
    Run 记录。
-   [x] 关键状态变更和对应事件在同一事务中落库，或采用可靠 Outbox 机制。
-   [x] 不允许通过全量重写旧表的方式迁移新字段。

### 2.4 迁移与回滚

-   [x] 新表和新字段采用增量迁移。
-   [x] 每个迁移有明确版本号、前置条件和后置校验。
-   [x] 迁移脚本可重复执行或明确检测重复执行。
-   [x] 迁移失败不会留下半完成的数据状态。
-   [x] 提供旧数据回填和一致性校验脚本。
-   [x] 对无法安全反向迁移的操作，提供明确的前向修复方案。
-   [x] 在备份副本上完成迁移和恢复演练。

**阶段验收：**
新旧数据关系明确；迁移可重复执行；旧数据不丢失；外键、索引、唯一约束和幂等性测试通过。

------------------------------------------------------------------------

## 3. 阶段 2：Runtime 能力模型、Provider Adapter 与安全边界

> [阶段 2 收尾复核（2026-12-27）](../stage-2-closure.md)确认本地工程范围通过，合计 50/54 项已勾选。其余 4 项保留原状态，覆盖 UI 展示、两项真实 Subagent 行为研究和部署级脱敏。后续可开展离线规划与审批，真实执行仍关闭。

### 3.1 Runtime Capability Matrix

> **子阶段 2.1 验收记录（2026-12-26）：** 见[Runtime 能力矩阵验收报告](../runtime-capability-matrix-report.md)与 [ADR-0003](../adr/0003-runtime-capability-evidence.md)。后端已实现 16 项能力声明、三态证据门槛、Profile/Run 不可变绑定、Codex 离线探测和 Runtime Matrix 命令。本节 17 项已验收；最后一项前端未知/聚合展示保留至阶段 10，不提前勾选。

> **子阶段 2.2–2.4 本地工程验收（2026-12-27）：** 见[Adapter、Subagent 与安全边界报告](../runtime-adapter-subagent-security-report.md)和 [ADR-0004](../adr/0004-runtime-adapter-subagent-security-boundary.md)。§3.2 的 11 项后端契约全部通过；§3.3 的 10 项中 8 项通过，真实 Astra/Codex Subagent 行为研究仍为部分完成；§3.4 的 15 项中 14 项通过，部署级诊断包脱敏留待阶段 11。模拟 Adapter、测试矩阵和 DPAPI 测试凭证均未进入生产目录或用户业务数据。

不同 Provider、CLI 和 API Runtime
的能力不应被假设为完全一致。建立统一能力声明，至少覆盖：

-   [x] Native Subagents：是否支持原生子 Agent。

-   [x] Subagent Model Override：是否允许子 Agent 使用不同模型。

-   [x] Context Isolation：是否提供独立上下文。

-   [x] Filesystem Semantics：子 Agent 是否共享父 Agent 文件系统。

-   [x] MCP：是否支持 MCP 工具。

-   [x] Function Tools：是否支持自定义函数工具。

-   [x] Event Stream：是否提供结构化事件或子 Agent 事件。

-   [x] Interrupt：是否支持中断。

-   [x] Resume：是否支持恢复会话。

-   [x] Usage Reporting：是否提供 Token / 费用数据。

-   [x] Streaming：是否支持流式输出。

-   [x] Sandbox / Permission：是否提供可配置执行权限。

-   [x] Rate Limit：是否有 Provider 并发或速率限制。

-   [x] 能力值至少区分
    `supported`、`unsupported`、`unknown`，不得把未知当作支持。

-   [x] 能力声明绑定 Provider、Executor 类型和版本，必要时绑定模型。

-   [x] 通过官方文档与实际探测验证关键能力。

-   [x] 不根据模型名称推断 Subagent、工具或执行环境能力。

-   [ ] 对能力不可观测的 Runtime，在 UI 中显示未知或聚合状态，不伪造内部
    Agent 树。

### 3.2 Agent Profile 与 Adapter 契约

沿用领域原则：

``` text
Agent = Model + Role + Tools + Workspace + Permissions + Budget + Runtime
```

-   [x] Agent Profile 独立配置 Provider、Model 和 Reasoning Level。
-   [x] Model ID 与智能级别 / Reasoning Effort 分开存储。
-   [x] 每个 Profile 声明 Executor 类型和能力要求。
-   [x] 每个 Profile 声明可用工具、可读路径、可写路径和禁止操作。
-   [x] 每个 Profile 声明 Token、费用、时间和轮次预算。
-   [x] 每个 Profile 声明超时、重试和取消策略。
-   [x] Adapter 启动前验证所需能力是否可用。
-   [x] Adapter 统一返回 Run ID、Runtime Session
    ID、进程状态、退出码和可用事件。
-   [x] Adapter 不把某一 Provider 的私有事件格式泄漏到业务层。
-   [x] CLI Executor 与 API Agent Executor 通过明确接口隔离。
-   [x] Adapter 对模型不可用、认证失败、限流、超时和 Runtime
    崩溃返回可分类错误。

建议能力声明示例：

``` json
{
  "native_subagents": "supported",
  "subagent_model_override": "unsupported",
  "subagent_event_stream": "supported",
  "shared_filesystem": "supported",
  "supports_interrupt": "supported",
  "supports_resume": "unknown",
  "supports_mcp": "supported",
  "supports_function_tools": "unsupported"
}
```

以上仅为数据结构示例，实际能力值必须逐个 Runtime 验证。

### 3.3 Astra / Codex 原生 Subagent 接入边界

-   [ ] 以 GPT-6.3 Astra + Ultra 的可观察 Subagent
    行为作为主要技术研究基准之一。**（部分完成：已整理证据分级和实验矩阵，尚未执行真实 Subagent 行为实验。）**
-   [x] 区分模型、智能级别、Agent Runtime、Subagent 和 API
    能力，不将它们混为一个模型标识。
-   [ ] 记录任务拆解、委派、上下文隔离、事件、等待、中断和结果汇总行为。**（部分完成：已验证控制器和事件契约，真实 Astra/Codex 行为仅列验证方案。）**
-   [x]
    不研究或存储隐藏思维链；只记录可观察的事件、工具行为、输入输出和结果。
-   [x] 原生 Subagent 通过 Adapter 能力接入，不在业务层硬编码 OpenAI
    专属逻辑。
-   [x] Subagent 的最大深度、并发数、预算和工具范围由 Minimap 配置限制。
-   [x] MVP 默认不允许无界递归 Subagent。
-   [x] 若 Runtime Subagent
    共享文件系统，优先用于只读探索、分析、测试设计和 Review。
-   [x] 若 Runtime 无法暴露子 Agent 事件，只展示顶层 Run
    和可获得的聚合信息。
-   [x] 单 Agent 模式必须始终可用，不能因某个 Provider 不支持 Subagent
    而阻塞 Mission。

### 3.4 安全与凭证管理（P0）

-   [x] API Key 使用操作系统密钥库或安全凭证存储。
-   [x] SQLite、前端状态、普通配置文件和日志不保存明文 API Key。
-   [x] 凭证仅通过引用 ID 绑定 Agent Profile / Run。
-   [ ] 日志、错误堆栈、事件 payload 和诊断包中执行密钥脱敏。**（部分完成：错误、事件、子进程输出、数据库和工作区已验证；部署级日志文件与诊断包留待阶段 11。）**
-   [x] 子进程只获得执行所需的环境变量，避免无关凭证继承。
-   [x] Run 使用最小权限的工具集合和文件访问范围。
-   [x] MCP 工具必须验证 Run 身份和授权范围，不能仅凭 Ticket ID 获取跨
    Mission 权限。
-   [x] MCP 调用校验参数、路径、资源归属和调用状态。
-   [x] 防止路径穿越、符号链接 / Junction 绕过和 Windows
    路径规范化绕过。
-   [x] 对命令执行建立允许策略或受控执行策略。
-   [x] 网络访问能力可按 Runtime / Run 配置限制。
-   [x] 删除、发布、部署、推送到受保护分支等外部副作用需要单独授权。
-   [x] 外部文档、Issue、代码注释和 Agent
    生成内容均视为不可信输入，不自动提升为系统指令。
-   [x] 对工具输出和 Artifact 做必要的大小、类型和路径校验。
-   [x] 记录权限拒绝、越权尝试和敏感操作审计事件。

**重要边界：** Git Worktree
是版本控制层面的工作区隔离，不等同于操作系统级安全沙箱。不能仅凭每个 Run
使用独立 Worktree，就宣称 Agent 已被 OS 权限隔离。

**阶段验收：** 不同 Runtime
的能力可被准确描述；未知能力不会被误判；凭证不泄漏；Run 权限和 MCP
身份验证可通过负向测试。

------------------------------------------------------------------------

## 4. 阶段 3：Mission / Plan / Run 生命周期与服务层

> **子阶段 3.1–3.3 开发自测与两轮定向返修（2026-12-27）：** 首轮 `d81b1d1` 与第一次返修 `e9d10a3` 历史保留在[Mission 规划与治理报告](../mission-planning-governance-report.md)。第二轮独立复验确认原 R1～R7/J02 脚本全部通过，并提出 C2、C3、C6、C8、C11、C13 定向返修；本轮工程自测现为第二份脚本 15/15、专项 22 行 `ok`、完整回归 28/28，仍等待架构师复验。路径校验对齐运行时的 UTF-16 码元与递归最少段数，Planner/Worker 自身硬要求、显式/工具隐含要求冲突显式拒绝，`mission-plan-validator-v2.2` 使旧 v2.1 证据需重新校验。§4.1（10）、§4.2（18）、§4.3（7）共 35 项仍为 34 项通过、M06 部分完成；联合检查 J01～J04 保持 4/4 开发自测。Schema 仍为 v11，确定性 Planner/Reviewer 替身不冒充真实模型。后续编号固定为：3.4 = §4.4 Agent Run 生命周期，3.5 = §4.5 Worker / 服务重启恢复；Worktree Manager 属阶段 4，Scheduler / Run Supervisor 属阶段 5。本轮停在 3.3，不开始 3.4/3.5。

### 4.1 Mission 生命周期

保留原有状态集合：

``` text
draft
  → planning
  → awaiting_plan_approval
  → running
  → blocked
  → synthesizing
  → awaiting_review
  → completed

终止态：failed / cancelled / rejected
```

-   [x] 实现合法状态转换表。
-   [x] 所有状态转换由服务端管理，Agent 不得直接修改 Mission 状态。
-   [x] `blocked`
    表示等待人工决策、外部依赖或可恢复条件；解除阻塞必须记录原因。
-   [x] `failed` 表示系统判定 Mission 无法按当前策略继续。
-   [x] `cancelled` 表示用户或授权操作主动取消。
-   [ ] `rejected` 表示用户决定不接受当前 Mission 结果并终止该 Mission。**（部分完成：领域语义、最终拒绝证据门槛与错误态安全拒绝已实现；正向 awaiting_review 依赖阶段 8 独立验证。）**
-   [x] 若用户要求修改后继续，明确创建新 Plan Version /
    新执行阶段，不能悄悄覆盖已批准计划。
-   [x] 每次状态转换记录 actor、reason、timestamp 和关联事件。
-   [x] 非法状态转换返回明确错误码。
-   [x] 重复请求不产生重复副作用。

### 4.2 Plan 结构与版本

-   [x] 默认由单一 Planner 生成结构化 Plan Draft。
-   [x] 仅在明确检查点（文件范围重叠、接口冲突、高风险判断）调用有界
    Reviewer。
-   [x] Planner 最多一轮自动修订；仍未解决则升级为人工决策。
-   [x] Plan 必须包含
    `goal`、`acceptance_criteria`、`assumptions`、`workstreams`、`integration_strategy`、`risks`、`open_questions`。
-   [x] Plan 增加 `schema_version`、`required_workstreams`
    或等价的必需性标记。
-   [x] 每个 Workstream 必须包含目标、Agent
    Profile、输入、依赖、只读范围、可写范围、验收测试、预期产物、预算和失败策略。
-   [x] Plan 明确接口契约、共享文件和集成顺序。
-   [x] Plan 标明哪些任务可以并行，哪些必须顺序执行。
-   [x] Plan 标明 Runtime 能力要求，例如是否需要原生 Subagent、MCP
    或特定工具。
-   [x] 服务端校验依赖图无环。
-   [x] 服务端校验无未分配 Workstream。
-   [x] 服务端校验写入范围无未解决重叠。
-   [x] 服务端校验 Agent 具备所需工具和 Runtime 能力。
-   [x] 服务端校验并发、Token、费用和时间预算。
-   [x] 服务端校验 Workstream 数量不超过 MVP 上限。
-   [x] 计划版本不可原地修改；每次修订产生新版本和新 hash。
-   [x] 用户批准绑定具体 Plan Version / Hash。
-   [x] 已批准计划发生实质变化时必须重新批准。

### 4.3 Human Decision 生命周期

-   [x] 定义人工决策类型：Plan Approval、Clarification、Scope
    Conflict、Budget Override、Permission Approval、Run
    Recovery、Synthesis Exception、Final Acceptance。
-   [x] 每个决策请求关联 Project、Mission、Workstream 和 Run（适用时）。
-   [x] 决策请求包含问题、上下文、可选行动、风险和超时策略。
-   [x] 决策状态至少区分
    pending、approved、rejected、expired、cancelled。
-   [x] 用户响应、决策人和解决时间必须持久化。
-   [x] 决策完成后只恢复受影响的 Run / Mission，不重复启动其他已完成
    Run。
-   [x] 对高风险操作，默认超时不等于批准。

### 4.4 Agent Run 生命周期

保留原有状态并明确语义：

``` text
pending
  → dispatching
  → running
  → waiting_input
  → completed

异常 / 终止态：blocked / failed / cancelled
```

-   [x] 实现合法 Run 状态转换表。
-   [x] Run 状态由 Supervisor 根据进程、Runtime
    结果、事件和验证条件判定。
-   [x] Agent 可以提交完成请求，但不能自行宣布服务端 Run 成功。
-   [x] `completed` 必须满足进程结束、必要产物提交、工作区状态合格和 Run
    验收条件。
-   [x] `waiting_input` 关联明确的 Human Decision 或外部输入请求。
-   [x] 每次重试创建新的 Attempt，保留前一次 Attempt 的日志和结果。
-   [x] Run 记录进程 ID / Runtime Session
    ID、启动时间、结束时间、退出码和最后心跳。
-   [x] Run 使用租约（Lease）和过期时间，防止 Worker
    崩溃后永久占用资源。
-   [x] 单 Run 失败不直接终止 Mission，由策略决定重试、替换
    Agent、豁免或等待人工。
-   [x] 取消 Run 时终止相关进程树和可中断 Runtime 子 Agent。
-   [x] 取消后保留 Worktree 和日志，等待清理策略处理。
-   [x] 对无法中断的 Runtime 明确标记取消请求状态，不伪造已停止。

### 4.5 Worker / 服务重启后的恢复

-   [x] 服务启动时扫描过期 Lease、未完成 Run 和遗留进程记录。
-   [x] 区分可恢复 Runtime Session、可安全重试 Run 和必须人工处理的
    Run。
-   [x] 避免服务重启后对同一 Run 自动重复 Dispatch。
-   [x] 恢复前核对进程、Session、Worktree 和数据库状态。
-   [x] 对孤儿进程、孤儿 Worktree 和孤儿 Lease 生成诊断记录。
-   [x] 恢复失败时将 Run 标记为 blocked / failed，并提供原因。
-   [x] 取消操作应尽可能级联终止子进程；Windows
    环境下验证进程树终止行为。
-   [x] 进程结束但 Worktree 有未提交文件时，不自动丢弃修改。

**阶段验收：** Mission / Plan / Run
状态转换合法；服务端拥有状态权威；Attempt、Lease、恢复和取消机制可通过故障注入测试。

> **子阶段 3.4–3.5 开发自测（2026-12-27）：** 上述 20 项已由 `server/mission-run-lifecycle-service.js`、`server/dispatch-repository.js`、`server/mission-run-recovery.js`、`server/process-tree.js` 与 `server/git-workspace-observer.js` 实现，并纳入 `run:lifecycle:test`、`run:recovery:test`、`run:joint:test`。开发自测覆盖真实本地 Node 子进程、独立连接同步屏障、故障回滚/COMMIT、精确 Lease 到期、Windows 三层进程树和临时真实 Git 仓库。生产 Adapter 仍为空、独立 verifier 未接线、真实 Runtime Session 重新附着与真实原生 Subagent 均未做行为实验；本段结论是本地工程自测，等待首席架构师独立复验。阶段 4 的 Worktree Manager、阶段 5 的 Scheduler / Run Supervisor、阶段 8 的真实 Worker 接线仍未开始。
>
> **首次独立复验与定向返修（2026-12-27）：** 架构师在 `3a4f99d` 上确认外部定向场景 5/17，通过 12 项失败定位到 A 受信上下文身份、B pending/claimed 取消权限与截止、C 产物策略/路径/验收唯一性、D API 超时后迟到结果和 E Windows 进程树实际停止五组问题。返修代码 `4cae1b3` 改用私有 `WeakSet` 身份、严格取消与租约截止、Workstream 有效策略产物授权、规范 `storageRef` 唯一产物/唯一验收、API 首因结算以及 Windows Job Object 完整边界；外部脚本修后 17/17，`npm.cmd test` 保持 31/31。上述 20 项现为本轮定向返修自测通过，仍等待首席架构师复验；真实 Provider、外部 MCP、原生 Subagent 与远端任务停止没有行为实验，生产 Adapter/verifier 继续关闭。
>
> **第二次独立复验与 F、G 定向返修（2026-12-27）：** 架构师在 `9798681` 复跑原 V01～V17 为 17/17，并新增 W01～W15 得到 6/15，失败集中在 F（非终态、无 error 的失败状态和退出证据被误写成正常待验收）与 G（验证前后工作区/产物归属失效）。代码提交 `b2443d8` 增加统一 Adapter disposition、仅明确退出进入待验收、uncertain 保留名额；新增验证前根/父目录/文件身份与流式摘要基线、拟通过回调后复核，以及 `recordRunVerification` 写事务内的 Run/退出/Artifact 集合基线。修后原外部脚本 V01～V17 为 17/17、W01～W15 为 15/15；专项 `run:joint:test` 为 16 行 `ok`、完整回归保持 31/31。§4.4（12）与 §4.5（8）仍只记实施者自测通过，等待架构师独立复验；生产 Adapter、verifier、真实 Provider/MCP/Subagent 与远端停止继续关闭或未验证，阶段 4 不启动。
>
> **第三次独立复验与 H、I 定向返修（2026-12-27）：** 架构师在 `d19b071` 确认 V 17/17、W 15/15、全量 31/31 后，新增 X01～X13 得到 7/13，定位到 H（显式停止反证、无启动确认、迟到预算覆盖首因、非零退出响应及数据库写失败语义）和 I（绑定/启动前未复用验证工作区根规则）。代码提交 `b125ac1` 统一返回与抛出异常的结果分类、保留显式停止反证与首因/用量、按真实结算返回 `EXECUTOR_EXIT`、修正 `stateRecorded:false` 库态，并把独立可写根/真实路径检查前移到绑定、凭证与 Adapter preflight 之前及 preflight 后发许可前。修后 V、W、X 分别为 17/17、15/15、13/13；`run:joint:test` 为 18 行 `ok`、31/31 回归与 v11 20 表持久化演练保持通过。§4.4（12）与 §4.5（8）仍只记实施者自测通过，等待独立复验；真实 Runtime/Provider/MCP/Subagent 与物理启动最后 TOCTOU 窗口未验证，阶段 4 不启动。
>
> **第四次独立复验与 API 超时返修（2026-12-27）：** 架构师确认前三轮 V 17/17、W 15/15、X 13/13 与 31/31 后，补充 Y01～Y09 得到 5/9，确认内置 `createApiAdapter` 超时终态归一化无条件写 `stopConfirmed:true`，覆盖了 decode 结果中的显式 false/null 反证。代码提交 `e79ffa2` 只在自有字段严格为布尔 true 时确认停止，其余显式值统一保留 `RUN_TIMEOUT` 未确认路径、Session/事件/单次用量与预算附项。修后 Y 9/9，V/W/X 继续 17/17、15/15、13/13；`run:joint:test` 为 19 行 `ok`，31/31、v11 20 表演练和 3×16 矩阵保持通过。§4.4（12）与 §4.5（8）仍只记实施者自测通过，等待独立复验；真实 Provider 超时/停止行为与阶段 4/5 能力未验证也不启动。

------------------------------------------------------------------------

## 5. 阶段 4：Worktree Manager 与代码隔离

> 2026-12-27：§5.1～§5.4 共 39 项已完成本地实现与实施者自测，证据见 [阶段 4 实施报告](../../worktree-manager-report.md)。以下勾选不代表原生 Codex 独立复验或产品验收通过。

> 2026-12-28 定向返修：首次独立复验在 29 个加固场景中 5 通过、24 失败，合并为 R4-F01～F10。CLI 已补齐项目仓库独立授权、先决所有权、冻结树与交付策略、恢复/集成前置门禁、原退出快照绑定、资源租约、安全清理对账、提交恢复重证、检查完整性、诊断归属与夹具清理；新增仓内 `worktree:remediation:test`（R4-F01～F10，10/10）。§5.1～§5.4 勾选仍只表示本地工程/实施者自测，等待原生 Codex 二次独立复验与产品负责人验收；阶段 3 M06 正向仍留阶段 8。

### 5.1 Git Preflight

-   [x] Mission 启动前验证仓库存在且可访问。
-   [x] 检查 Git 版本和必要命令能力。
-   [x] 解析并规范化主工作区路径。
-   [x] 记录仓库身份、默认分支和 base commit。
-   [x] 检查主工作区是否存在未提交修改。
-   [x] 若主工作区
    dirty，默认阻止启动或要求用户明确确认基线策略；不得擅自覆盖用户修改。
-   [x] 确认 base commit 存在且可检出。
-   [x] 确认 Worktree Root 可写且有足够磁盘空间。
-   [x] 对仓库路径、Worktree 路径和 branch 名称进行安全校验。

### 5.2 Worktree 与 Branch 管理

-   [x] 每个写入型 Agent Run 绑定唯一 Worktree 和 branch。
-   [x] 推荐命名：`<worktree-root>/<mission-id>/<run-id>/`。
-   [x] 推荐 branch：`minimap/<mission-short-id>/<agent>/<workstream>`。
-   [x] Executor 的 `cwd` 必须是对应 Run 的 Worktree。
-   [x] 禁止多个顶层写 Run 使用同一个工作目录。
-   [x] 只读 Run 可以使用受控只读路径，但必须明确记录其访问范围。
-   [x] Worktree 创建、删除和恢复操作具备幂等性。
-   [x] 处理路径已存在、branch 已存在、base commit 失效、Git
    锁文件、仓库冲突等异常。
-   [x] 处理 Windows 路径长度、空格、特殊字符和权限问题。
-   [x] 对符号链接、Junction 和仓库外路径引用执行安全检查。
-   [x] 对 submodule / Git LFS 等能力明确支持范围；未支持时在 Preflight
    中阻止或警告。

### 5.3 Run 结束快照与提交要求

-   [x] Run 结束记录 HEAD、changed files、diff stat、untracked
    files、dirty 状态和日志。
-   [x] 记录 Run 的 base commit、head commit 和 branch。
-   [x] 写入型 Run 交付时必须提供可追溯的 commit 或受控快照。
-   [x] 进入 Synthesis 前检查 Worktree 是否仍有未提交修改。
-   [x] 若存在未提交或未跟踪文件，按策略要求 Agent 补交、人工处理或标记
    Run 不可合成。
-   [x] 检查改动文件是否全部位于授权范围。
-   [x] 检查敏感文件、凭证文件和禁止修改路径。
-   [x] 记录 commit 与 Run、Workstream、Agent Profile 的 provenance。
-   [x] 不自动删除未验收 Worktree。
-   [x] 定义保留期限、手动清理和安全清理规则。

### 5.4 Integration Worktree

-   [x] Synthesis 使用独立 integration worktree。
-   [x] 从 Mission base commit 创建 integration branch。
-   [x] 按 Plan 依赖拓扑顺序集成 Run commit。
-   [x] 选择明确且可重复的 merge / cherry-pick 策略，并写入 ADR。
-   [x] 记录每个 Run commit 到 integration commit 的 mapping。
-   [x] 集成失败时保留现场和失败日志。
-   [x] 支持回滚 integration worktree 到最近一个成功集成点。
-   [x] 不将 Integration Worktree 的修改直接写回用户主工作区。
-   [x] 未经用户接受，不合并主分支或执行发布。

**阶段验收：** 三个写 Run 不共享工作目录；每个 Run
的修改可独立查看、测试和追溯；集成失败不会污染用户主工作区。

------------------------------------------------------------------------

## 6. 阶段 5：Scheduler、Run Supervisor 与预算

### 6.1 顶层调度

-   [ ] 实现 Mission 级并发限制。
-   [ ] 实现最多三个顶层 Workstream / Agent Run 的 MVP 限制。
-   [ ] 按 Workstream 依赖关系调度，不提前启动被阻塞任务。
-   [ ] Provider 限流时排队或有界退避，不进行无限快速重试。
-   [ ] 同一 Workstream 同一时间最多有一个有效写入 Attempt。
-   [ ] 同一 Project 同一时间最多一个运行中 Mission。
-   [ ] Run Dispatch 具备幂等保护。
-   [ ] 调度失败有明确错误、重试策略和人工处理路径。

### 6.2 分层预算

预算层级：

``` text
Project Budget
  └── Mission Budget
        └── Workstream / Agent Run Budget
              └── Runtime Subagent Budget
```

-   [ ] 定义 Project、Mission、Run 和 Subagent 的 Token 预算。
-   [ ] 定义费用预算；只有 Provider 能提供可靠数据时才记录为实际费用。
-   [ ] 定义墙钟时间预算和最大执行轮次。
-   [ ] 定义工具调用次数或其他必要资源限制。
-   [ ] 定义 Runtime Subagent 的最大并发和最大深度。
-   [ ] 顶层 Agent 与 Subagent 的资源消耗必须汇总到所属 Run 和 Mission。
-   [ ] 预算达到预警阈值时生成事件。
-   [ ] 达到硬性上限时暂停或终止相关 Run，并记录原因。
-   [ ] 对无法获取的 Token / 费用字段显示 `unknown`，不伪造精确值。
-   [ ] 记录预算初始值、已用值、剩余值和数据来源。
-   [ ] 预算变更必须记录授权人和原因。

### 6.3 Runtime Subagent 治理

-   [ ] Subagent 只能由声明支持该能力的 Runtime 创建。
-   [ ] Subagent 必须关联父 Agent Run 和所属 Mission。
-   [ ] Subagent 的预算不得超出父 Run 剩余预算。
-   [ ] 禁止无界递归；MVP 默认深度不超过一层。
-   [ ] 未经批准不得将只读 Subagent 升级为写入权限。
-   [ ] Subagent 共享文件系统时默认采用只读工作。
-   [ ] Subagent 的创建、完成、失败、中断和可观测结果写入事件流。
-   [ ] Runtime 不提供子 Agent 细节时，展示聚合状态并标注可观测性限制。

**阶段验收：** 并发、预算、限流和重试都有硬边界；单 Run 失败不污染其他
Run；Runtime Subagent 不会绕过顶层预算。

------------------------------------------------------------------------

## 7. 阶段 6：API、事件模型与 SSE

### 7.1 Mission API

-   [ ] 新增 Mission 创建、列表、详情 API。
-   [ ] 新增 Plan Draft、Plan Validation、Plan Approval API。
-   [ ] 新增 Mission Start、Cancel API。
-   [ ] 新增 Runs 列表、Run 详情和 Attempt 查询 API。
-   [ ] 新增 Run Event 上报 API。
-   [ ] 新增 Artifact 创建、列表、读取和验证 API。
-   [ ] 新增 Human Decision 请求、响应和状态查询 API。
-   [ ] 新增 Synthesis 触发、状态查询和 Review Pack API。
-   [ ] 新增最终 Accept / Reject / Request Revision API。
-   [ ] API 对重复请求返回幂等结果。
-   [ ] API 错误码和 HTTP 状态码保持稳定并有文档。

### 7.2 事件模型

-   [ ] 定义 Minimap 内部规范化事件 Schema。
-   [ ] 事件至少包含 `event_id`、`mission_id`、`run_id`、`parent_run_id`
    /
    `runtime_agent_id`、`type`、`sequence`、`timestamp`、`source_runtime`
    和 `payload`。
-   [ ] 明确 Mission 级 SSE 序列与 Run 级序列的关系。
-   [ ] Mission 事件流有可重放的单调递增游标。
-   [ ] 同一事件重复上报不会产生重复业务副作用。
-   [ ] 关键状态变更先可靠持久化，再向 SSE 广播。
-   [ ] 若使用 Outbox，确保事件落库和广播可恢复。
-   [ ] 高频原始日志不直接全部写入 SQLite 或 SSE。
-   [ ] 持久化摘要、状态变化、错误、阻塞、工具关键动作、Artifact
    和测试结果。
-   [ ] 事件 payload 设置大小限制和敏感信息脱敏。
-   [ ] 事件来源区分 Server、Worker、Executor、Runtime Subagent、Git 和
    Test Runner。

建议内部事件类型：

``` text
mission.created
mission.plan_submitted
mission.plan_approved
mission.started
mission.blocked
mission.synthesizing
mission.awaiting_review
mission.completed
mission.failed
mission.cancelled

run.created
run.dispatched
run.started
run.heartbeat
run.waiting_input
run.blocked
run.completed
run.failed
run.cancelled
run.attempt_started
run.attempt_retried

subagent.created
subagent.message
subagent.waiting
subagent.completed
subagent.failed
subagent.interrupted

tool.started
tool.completed
tool.denied
artifact.created
artifact.validated
test.started
test.completed
synthesis.started
synthesis.completed
human_decision.requested
human_decision.resolved
```

以上是 Minimap 内部事件命名，不代表任何 Provider 的原始事件名称；Adapter
负责映射。

### 7.3 SSE 与客户端恢复

-   [ ] 新增 `/missions/{id}/events/stream`。
-   [ ] SSE 支持单调递增 sequence 和断线游标重连。
-   [ ] 支持 `Last-Event-ID` 或等价 cursor。
-   [ ] 客户端断线后先获取必要状态快照，再从游标继续接收事件。
-   [ ] 客户端按 event ID 去重。
-   [ ] SSE 心跳与 Agent 真实执行心跳分开。
-   [ ] SSE 断线不影响 Worker 执行。
-   [ ] SSE 不作为唯一状态存储；断线后必须能从 API / 数据库恢复。
-   [ ] 增加 Mission / Plan / Run / Artifact
    的明确错误码：冲突、非法计划、依赖未完成、Run
    已结束、预算耗尽、权限拒绝等。
-   [ ] `/context` 能力清单增加
    `mission`、`multi_run`、`sse`、`artifact`、`worktree`、`synthesis`
    和必要的 `runtime_capabilities`。
-   [ ] 能力未开启时 UI 回退兼容模式。

**阶段验收：**
客户端断线重连不丢关键状态；重复事件不会造成重复操作；看板状态可追溯到持久化事件或系统证据。

------------------------------------------------------------------------

## 8. 阶段 7：Worker 与 MCP

### 8.1 Worker 执行模式

-   [ ] Worker 新增 `--run-id` / `--mission-run` 模式。
-   [ ] 保留旧单任务循环和旧启动命令。
-   [ ] 每个 Agent Profile 独立解析 Executor、参数和环境。
-   [ ] Worker 启动时验证 Run、Lease、Worktree、权限和预算。
-   [ ] Executor 的工作目录必须是对应 Run Worktree。
-   [ ] Prompt 注入 Mission 目标、Plan Version、Workstream
    目标、角色边界、文件范围、验收条件和预算。
-   [ ] Context Pack 只提供完成任务所需的最小充分上下文。
-   [ ] Worker 通过结构化事件上报进度，而不是依赖自由日志解析。
-   [ ] Worker
    上报最终结果时包含修改文件、commit、Artifact、测试和未解决问题。
-   [ ] Worker 不能直接将 Mission 标记为 completed。
-   [ ] Worker 退出时可靠报告退出码和结束状态。
-   [ ] Worker 崩溃或失联时由 Supervisor 检测并处理。

### 8.2 MCP 工具

新增或扩展：

-   [ ] `minimap_run_context`
-   [ ] `minimap_run_event`
-   [ ] `minimap_artifact`
-   [ ] `minimap_collaborate`
-   [ ] `minimap_run_complete`
-   [ ] `minimap_run_block`

工具要求：

-   [ ] 所有 MCP 工具绑定明确 Run 身份。
-   [ ] 工具不能仅凭 Ticket ID 获得跨 Mission 权限。
-   [ ] 工具调用校验 Mission、Run、权限和状态。
-   [ ] 工具参数有严格 schema。
-   [ ] 重复调用具备幂等策略。
-   [ ] 工具返回错误使用稳定错误码。
-   [ ] 对关键工具调用记录审计事件。
-   [ ] Artifact 路径必须位于授权目录或受控存储范围。
-   [ ] `run_complete` 只提交完成请求，最终状态由服务端判定。
-   [ ] `run_block` 必须附带阻塞原因和所需人工输入。
-   [ ] 每个 Run 有最大轮次、Token、费用与时间限制。

**阶段验收：** 同一 Mission 可启动不同 Executor 配置；Run
进度通过结构化事件上报；MCP 无法跨 Run 越权；旧 Worker 模式仍可用。

------------------------------------------------------------------------

## 9. 阶段 8：确定性 Synthesis、验证与 Review

### 9.1 Synthesis 准入条件

-   [ ] 所有必需 Workstream 均为 `completed`，或已由用户明确豁免。
-   [ ] `failed`、`cancelled`、`blocked` 不得自动视为成功完成。
-   [ ] 可选 Workstream 的失败必须在 Review Pack 中披露。
-   [ ] 每个必需 Run 都有有效 commit / 受控快照。
-   [ ] 所有 Worktree 的 dirty / untracked 状态符合交付策略。
-   [ ] 所有必需 Artifact 已提交并通过基本验证。
-   [ ] 所有依赖 Workstream 已完成。
-   [ ] 预算没有处于未处理的超限状态。
-   [ ] 存在未解决 Human Decision 时不得进入正常 Synthesis。

### 9.2 确定性集成

-   [ ] 从 Mission base commit 创建 integration worktree。
-   [ ] 按 Plan 拓扑顺序集成 Run commit。
-   [ ] 记录 commit mapping、provenance 和集成顺序。
-   [ ] 每次集成后检查 merge conflict。
-   [ ] 检查 forbidden file changes 和可写范围违规。
-   [ ] 检查接口契约和共享文件变更。
-   [ ] 运行 fast tests。
-   [ ] 对重复实现、重复文件和接口不一致进行检测。
-   [ ] 集成失败时分类为
    `MERGE_CONFLICT`、`SCOPE_VIOLATION`、`CONTRACT_MISMATCH`
    等明确错误。
-   [ ] 集成失败时保留现场，并支持回滚到上一个成功集成点。
-   [ ] 不在用户主工作区直接进行集成。

### 9.3 完整验证

-   [ ] 运行项目要求的完整测试。
-   [ ] 运行构建。
-   [ ] 运行 lint / format / type check（项目适用时）。
-   [ ] 运行必要的安全或依赖检查（项目适用时）。
-   [ ] 记录每条验证命令、执行环境、commit
    hash、开始结束时间、退出码和结果。
-   [ ] 测试结果必须绑定被测 commit。
-   [ ] 超时、跳过和未执行测试必须明确标记。
-   [ ] Agent 自述的测试结果必须由 Test Runner 或可验证日志复核。
-   [ ] 验证失败不得自动进入 Mission completed。

### 9.4 有限范围 Synthesis Agent

-   [ ] 仅在确定性层无法处理语义冲突或接口解释时启动。
-   [ ] Synthesis Agent 使用独立、受限的 integration worktree。
-   [ ] Synthesis Agent 只修改明确授权的冲突范围。
-   [ ] Synthesis Agent 有独立预算、时间和最大轮次。
-   [ ] Synthesis Agent 的修改必须重新运行相关测试。
-   [ ] Synthesis Agent 不得绕过 Plan、权限和 Worktree 约束。
-   [ ] 超出授权范围时停止并请求人工决策。

### 9.5 Review Pack 与人工验收

Review Pack 至少包含：

-   [ ] Mission 目标与批准的 Plan Version。
-   [ ] Plan 与最终结果的逐项对照。
-   [ ] 每个 Workstream 的状态和贡献。
-   [ ] 每个 Agent Run 的 Profile、Provider、Model、Attempt 和 commit。
-   [ ] 文件变更清单与最终 diff。
-   [ ] commit mapping 和 provenance。
-   [ ] 构建、测试、lint 的命令、退出码和结果。
-   [ ] 冲突、解决方式和范围违规记录。
-   [ ] 未解决风险、豁免项和可选 Workstream 失败。
-   [ ] Artifact 清单和验证状态。
-   [ ] Token、费用、运行时间等可获取的资源使用数据。
-   [ ] 不可观测或未知的数据明确标记为 unknown。

人工验收：

-   [ ] 用户可以 Accept、Reject 或 Request Revision。
-   [ ] Accept 记录接受人、时间、Review Pack 版本和最终 commit hash。
-   [ ] Reject 必须记录原因。
-   [ ] Request Revision 创建新的 Plan Version
    或明确的返工任务，不覆盖旧记录。
-   [ ] 未经人工接受不得合并主分支或发布。
-   [ ] Git merge 成功不等于 Mission 完成。

建议错误分类：

``` text
MISSING_ARTIFACT
INCOMPLETE_RUN
DIRTY_WORKTREE
SCOPE_VIOLATION
MERGE_CONFLICT
CONTRACT_MISMATCH
DUPLICATE_IMPLEMENTATION
VERIFICATION_FAILED
BUDGET_EXCEEDED
RUNTIME_UNAVAILABLE
SYNTHESIS_LIMIT_EXCEEDED
```

**阶段验收：** 所有必需 Workstream
成功或经用户明确豁免后才能合成；集成过程可追溯、可回滚；最终测试在
integration worktree 中执行；人工接受绑定具体 commit。

------------------------------------------------------------------------

## 10. 阶段 9：测试体系与端到端验收

### 10.1 自动化测试层级

-   [ ] 单元测试：状态机、Plan Validator、预算计算、权限判断、事件序列。
-   [ ] 数据库测试：迁移、外键、唯一约束、事务和幂等性。
-   [ ] API 契约测试：Mission、Plan、Run、Artifact、Decision。
-   [ ] Adapter 契约测试：启动、事件、退出码、超时、取消、错误映射。
-   [ ] Worker 集成测试：Worktree、Context Pack、MCP 工具和 Run 完成。
-   [ ] Git 集成测试：Worktree 创建、commit、merge、冲突、回滚和清理。
-   [ ] SSE 测试：事件顺序、断线、游标恢复、重复事件和客户端去重。
-   [ ] Synthesis 测试：成功、失败、豁免、范围违规和验证失败。
-   [ ] 前端测试：空态、加载态、错误态、状态恢复和 Review 流程。
-   [ ] 旧功能回归测试：旧 API、旧 MCP、旧 Worker、旧 Task 页面。

### 10.2 必须执行的 MVP End-to-End Test

使用可恢复的真实 Git 测试项目：

-   [ ] 创建一个 Project 并配置本地仓库。
-   [ ] 配置三个 Agent Profile，至少使用两个 Provider。
-   [ ] 创建一个 Mission。
-   [ ] Planner 生成 1～3 个 Workstream。
-   [ ] 服务端校验 Plan，用户批准具体 Plan Version。
-   [ ] Scheduler 为写入型 Run 创建独立 Worktree 和 branch。
-   [ ] 至少两个 Run 实际并行执行。
-   [ ] Minimap 实时接收并持久化 Run Event。
-   [ ] 人为断开 SSE，再通过游标恢复事件。
-   [ ] 人为制造一个 Agent Run 失败或超时。
-   [ ] 验证其他独立 Run 不受影响。
-   [ ] 验证失败 Run 不会被误判为成功 Workstream。
-   [ ] 收集必要 Artifact 和 Run commit。
-   [ ] 执行确定性 Synthesis。
-   [ ] 执行完整测试、构建和 lint。
-   [ ] 生成 Review Pack。
-   [ ] 用户接受结果，接受记录绑定最终 commit。
-   [ ] 验证用户主工作区和主分支未被未经授权修改。

### 10.3 故障注入与恢复测试

-   [ ] Provider 认证失败。
-   [ ] Provider 限流。
-   [ ] Provider / Runtime 暂时不可用。
-   [ ] Agent Run 超时。
-   [ ] Worker 进程意外退出。
-   [ ] Minimap 服务意外退出并重启。
-   [ ] SSE 客户端断线。
-   [ ] Mission 运行中取消。
-   [ ] 预算耗尽。
-   [ ] Worktree 创建失败。
-   [ ] Worktree 出现未提交文件。
-   [ ] Git merge conflict。
-   [ ] 测试失败。
-   [ ] MCP 越权访问。
-   [ ] Agent 尝试写入授权范围之外的文件。
-   [ ] 数据库迁移中途失败。
-   [ ] 数据库从备份恢复。

**阶段验收：** 核心闭环 E2E
通过；关键故障场景有预期行为；恢复后数据、事件和工作区状态一致。

------------------------------------------------------------------------

## 11. 阶段 10：前端（后端验收后启动）

先核对[八页原稿与视觉规范](../design/v0.3/README.md)、[逐页布局与交互](../design/v0.3/interactions.md)和[还原验收清单](../design/v0.3/acceptance.md)。本章定义功能范围，具体界面采用已确认的八页基线。未接入的能力按规范降级，不以示例数据补齐。

### 11.1 前端架构

-   [ ] 停止通过 `editorial.js` 后加载覆盖旧函数的方式扩展页面。
-   [ ] 引入显式视图注册和模块边界。
-   [ ] Mission UI 使用独立模块（如 `missions.js`）。
-   [ ] 新模块不直接依赖内部全局 `state` 对象。
-   [ ] API 请求、SSE 订阅、状态存储和视图渲染分层。
-   [ ] 旧视图保留兼容入口。
-   [ ] Mission API 不可用时回退到当前任务驾驶舱。
-   [ ] 前端状态以服务端为权威，不以本地动画推断 Agent 状态。

### 11.2 Project Charter 与 Agent Team 配置

-   [ ] 提供 Project 基本信息与本地 Git 仓库配置入口。
-   [ ] 提供 Project Charter 编辑入口：目标、技术栈、约束、验收标准。
-   [ ] 提供 Agent Profile 创建和编辑入口。
-   [ ] 用户可以选择 Provider、Model 和 Reasoning Level。
-   [ ] 用户可以设置 Agent 角色、工具、权限和预算。
-   [ ] 用户可以查看 Runtime Capability Matrix。
-   [ ] 不支持或未知的能力应明确展示。
-   [ ] 密钥配置使用安全凭证流程，不在页面明文回显。
-   [ ] 修改 Agent Profile 不改变已经创建的 Run 快照。

### 11.3 Mission 驾驶舱

-   [ ] 项目首页“今天”展示当前目标、真实执行、待决策、阻塞与可验收成果。
-   [ ] 无当前工作时可直接交代目标，区分“只讨论”和“拟计划”。有工作时优先处理待核实、待决定、待验收事项。
-   [ ] 新建 Mission 时展示目标、项目、Agent Team 和预算摘要。
-   [ ] 任务列表降级为 Mission 内部 Workstream 视图。
-   [ ] 展示 Plan 状态、批准版本和依赖关系。
-   [ ] 展示 Workstream 的 queued / running / blocked / completed /
    failed 等真实状态。
-   [ ] 展示每个 Run 的 Provider、Model、角色和 Worktree。
-   [ ] 成员卡使用已配置的身份。执行状态绑定真实 Run 与事件，无 Run 时不伪装执行；无连接依据时不宣称在线。
-   [ ] Agent 的"思考中""执行中"等状态必须有真实事件依据。

### 11.4 Run 详情与 Review Center

-   [ ] 新增 Mission 详情视图。
-   [ ] 新增 Run 详情视图。
-   [ ] 新增 Review Center。
-   [ ] Run 详情展示事件时间线、状态、Attempt、工具关键事件和产物。
-   [ ] 支持查看 Worktree、branch、commit、changed files 和 diff。
-   [ ] 展示 Subagent 时区分顶层 Agent Run 与 Runtime Subagent。
-   [ ] 不可观测的 Subagent 内部状态显示 unknown /
    aggregated，不伪造细节。
-   [ ] Review Center 展示 Review Pack、测试结果、风险和最终 diff。
-   [ ] 用户可以 Accept、Reject 或 Request Revision。
-   [ ] 收件箱保留全局入口，并增加 Mission 级决策区，可回复并恢复对应
    Run。
-   [ ] 统计改为以 Mission 和 Run
    为维度：完成率、并行度、失败、人工介入和验证结果。
-   [ ] 知识库退出主导航，旧数据保持可访问。
-   [ ] 实时状态通过 SSE 更新，不再依赖手动刷新。

### 11.5 视觉与交互约束

-   [ ] 按正式基线还原暖色纸面、墨绿轮廓、胶囊控件、像素成员和日夜横幅，移除出图页脚。
-   [ ] 对照原稿逐页记录截图与偏差，覆盖窄屏、失联、版本改变、切换工具和人工验收。
-   [ ] 空态、错误态、加载态保持温馨且有可执行下一步的文案。
-   [ ] 动效克制，尊重 `prefers-reduced-motion`。
-   [ ] 状态颜色和图标有明确语义，不仅靠颜色区分。
-   [ ] 对长时间运行任务提供真实的等待、阻塞和取消反馈。
-   [ ] 对未知状态和连接中断提供明确提示。
-   [ ] Review 和危险操作提供确认与结果反馈。

**阶段验收：** 每个实时状态都能追溯到 Server、Worker、Runtime、Git、Test
Runner 或 Run Event；页面不得用固定动画或模拟数据表示运行中的 Agent。

------------------------------------------------------------------------

## 12. 阶段 11：可观测性、诊断与本地运维

### 12.1 结构化日志与追踪

-   [ ] 日志使用结构化字段。
-   [ ] 关键日志包含
    `project_id`、`mission_id`、`workstream_id`、`run_id`、`attempt_id`、`provider`
    和 `executor`。
-   [ ] 区分 Server、Worker、Adapter、Runtime、Git、Test Runner
    的日志来源。
-   [ ] 记录关键状态转换和失败原因。
-   [ ] 对日志、错误堆栈和诊断包执行密钥与敏感信息脱敏。
-   [ ] 高频原始日志采用文件日志或受控日志存储，不无限膨胀 SQLite。
-   [ ] 配置日志轮转、大小限制和保留策略。
-   [ ] 提供按 Mission / Run 导出的诊断包。
-   [ ] 诊断包不包含明文凭证。

### 12.2 运行健康状态

-   [ ] 展示 Worker 是否存活。
-   [ ] 区分 Worker 心跳、Agent 事件和实际工具活动。
-   [ ] 展示 Provider / Runtime
    可用性，但不把一次探测成功等同于持续可用。
-   [ ] 展示当前并发数、队列长度和预算消耗。
-   [ ] 展示过期 Lease、孤儿进程和异常 Worktree。
-   [ ] 关键故障有可操作的诊断说明。

### 12.3 本地维护能力

-   [ ] 提供安全的数据库备份入口或明确命令。
-   [ ] 提供数据库恢复步骤。
-   [ ] 提供遗留 Worktree 列表和人工清理入口。
-   [ ] 清理前检查是否仍关联未完成 Run。
-   [ ] 提供事件、日志和 Artifact 的导出能力。
-   [ ] 提供运行状态诊断和版本信息。
-   [ ] 提供升级前备份提示。
-   [ ] 提供配置迁移和恢复说明。

**阶段验收：** 发生失败时能够定位到 Mission、Run、Attempt、Provider
和具体错误；本地数据可备份、恢复和诊断。

------------------------------------------------------------------------

## 13. 阶段 12：发布准备与兼容性验收

-   [ ] 所有 P0 项目完成。
-   [ ] 所有 P1 项目完成，或有明确的延期 ADR 和风险接受记录。
-   [ ] 完整 E2E 测试通过。
-   [ ] 故障注入测试通过。
-   [ ] 旧 API、旧 MCP 和旧 Worker 回归通过。
-   [ ] 数据迁移和恢复演练通过。
-   [ ] 检查所有密钥和敏感信息没有进入 Git。
-   [ ] 检查默认权限和默认预算是保守配置。
-   [ ] 检查取消、失败和异常退出不会删除用户代码。
-   [ ] 检查未验收 Worktree 不会被自动清理。
-   [ ] 更新 README、安装说明、配置说明和故障排查文档。
-   [ ] 更新 API / MCP 契约文档。
-   [ ] 更新 Runtime Capability Matrix。
-   [ ] 更新 ADR 与迁移记录。
-   [ ] 记录已知限制和未支持的 Provider 能力。
-   [ ] 形成 MVP 演示脚本和验收记录。

------------------------------------------------------------------------

## 14. MVP 完成定义（Definition of Done）

以下 P0 条件全部满足，且核心 E2E 通过，才算 MVP 完成。

### 产品与规划

-   [ ] 用户能从一个本地 Git 项目和目标创建 Mission。
-   [ ] Project Charter 能提供项目长期约束。
-   [ ] 用户能配置至少两个 Provider 的 Agent Profile。
-   [ ] Agent 能提交结构化 Plan。
-   [ ] Plan 经过服务端确定性校验和用户批准。
-   [ ] Plan 能生成 1～3 个真实 Workstream。
-   [ ] 每个 Workstream 有明确的依赖、范围、验收条件和负责人。

### 执行与隔离

-   [ ] 每个 Workstream 有独立 Agent Run 和 Attempt。
-   [ ] 每个写 Run 使用独立 Git Worktree 与 branch。
-   [ ] Executor 的实际工作目录与 Run 绑定。
-   [ ] Agent 权限、工具、预算和 Runtime 能力在启动前校验。
-   [ ] 单 Run 失败不破坏其他 Run。
-   [ ] Mission 取消能够终止或明确标记相关执行，并保留 Worktree。
-   [ ] Worker / 服务重启后能够识别异常 Run 并恢复或安全标记。

### 事件与可观测性

-   [ ] 开发者能实时看到计划、动作、阻塞、测试和产物。
-   [ ] 每个实时状态都能追溯到 Server、Worker、Runtime、Git、Test Runner
    或 Run Event。
-   [ ] SSE 断线后可通过游标恢复。
-   [ ] 事件持久化和广播不会因短暂断线而丢失关键状态。
-   [ ] 未知的 Runtime 内部状态不会被伪装成确定事实。

### 集成与交付

-   [ ] 所有必需 Workstream 成功完成或经用户明确豁免。
-   [ ] 系统先执行确定性汇总，再按需启动有限范围 Synthesis Run。
-   [ ] 集成在独立 integration worktree 中完成。
-   [ ] 完整测试和构建结果绑定最终 commit。
-   [ ] Review Pack 包含 Plan 对照、Run
    贡献、diff、测试、风险和资源信息。
-   [ ] 用户可以人工接受、拒绝或要求返工。
-   [ ] 接受记录绑定最终 commit。
-   [ ] 未经人工接受不得合并主分支或发布。

### 兼容与安全

-   [ ] 旧数据、旧 API、旧 MCP 与旧 Worker 命令仍然可用。
-   [ ] 数据库备份和恢复演练通过。
-   [ ] API Key 不进入前端、SQLite 普通字段、Git 或日志。
-   [ ] MCP 和 Run 权限校验通过负向测试。
-   [ ] 用户主工作区和主分支不会被未经授权修改。

------------------------------------------------------------------------

## 15. 风险清单与应对

  ------------------------------------------------------------------------------------
  风险                                应对
  ----------------------------------- ------------------------------------------------
  产品范围过大                        以本清单冻结 MVP；图片、音视频、多 Mission
                                      并行后置

  Planner 规划质量不稳定              结构化 Plan、确定性校验、人工批准、修订上限

  Runtime 能力差异                    Capability Matrix；native / single-agent
                                      模式分离

  Subagent 资源失控                   分层预算、最大深度、最大并发和硬性停止条件

  上下文隔离但文件系统共享            明确 Runtime 文件系统语义；写入型顶层 Run
                                      使用独立 Worktree

  Worktree 与进程泄漏                 Run 强绑定 Worktree；Lease、取消级联和孤儿扫描

  数据库与进程状态不一致              幂等 Dispatch、事务 / Outbox、启动恢复

  SSE 断线导致状态丢失                持久化事件、Mission 游标、快照恢复

  看板失去可信度                      状态来源分层；心跳与动作分离；未知状态如实展示

  Agent 越权或凭证泄漏                OS 凭证库、Run
                                      身份、最小权限、路径校验和日志脱敏

  Synthesis 不可控                    确定性 Coordinator
                                      优先；范围限制、冲突分类、测试和人工 Review

  失败 Run 被误当作成功               必需 Workstream 成功门禁；失败 /
                                      取消必须显式豁免

  测试结果不可复现                    测试绑定 commit、命令、环境和退出码

  恢复时重复执行副作用                Attempt、幂等键、外部副作用审批

  前端展示模拟状态                    所有状态绑定真实事件、进程或验证结果
  ------------------------------------------------------------------------------------

------------------------------------------------------------------------

## 16. 明确后置的能力（Post-MVP）

以下能力不应在当前 MVP 中提前实现，除非真实 E2E 验证证明其不可或缺：

-   [ ] 多 Project 同时运行多个 Mission。
-   [ ] 跨机器分布式 Worker。
-   [ ] 企业级多租户、组织和复杂 RBAC。
-   [ ] Agent 市场与公开模板生态。
-   [ ] 无界递归 Subagent。
-   [ ] 完整自研 Agent Runtime / Harness。
-   [ ] 任意 Provider 之间的自动模型路由和动态竞价。
-   [ ] 自动合并主分支、自动发布和自动部署。
-   [ ] 图片、音频、视频等多模态 Artifact 工作流。
-   [ ] 高级成本优化和自动预算竞价。
-   [ ] 跨 Mission 的长期 Agent 自治规划。

------------------------------------------------------------------------

## 17. 建议的实施顺序

原有"后端优先、前端后置"的策略继续保留。推荐按以下顺序执行：

1.  **冻结基线：** 旧功能测试、数据库备份、兼容性清单。
2.  **数据层：** Mission / Plan / Run / Event / Artifact / Decision
    关系、约束和迁移。
3.  **Runtime 与安全：** Capability Matrix、Adapter
    契约、凭证和权限边界。
4.  **服务层：** Mission / Plan / Run 状态机、Human
    Decision、Attempt、Lease、恢复。
5.  **Worktree：** Git Preflight、独立工作区、commit
    provenance、integration worktree。
6.  **Scheduler：** 顶层并发、分层预算、限流和失败隔离。
7.  **API / Event / SSE：** 持久化事件、游标恢复、错误码。
8.  **Worker / MCP：** Run 身份、Context Pack、结构化事件和工具权限。
9.  **Synthesis：** 确定性集成、完整验证、Review Pack 和人工验收。
10. **端到端测试：** 成功路径、失败路径、重启恢复和权限负向测试。
11. **前端：** Project Charter、Agent Team、Mission 驾驶舱、Run 详情和
    Review Center。
12. **发布准备：** 备份恢复、兼容回归、文档、诊断和 MVP 验收。

------------------------------------------------------------------------

## 18. 给 Codex CLI 的执行总指令

``` text
请以本文件《Minimap v0.3 MVP 开发清单（完整实施版）》作为实施检查表，并同时阅读：

1. minimap-v0.3-product-development-design.md
2. minimap-v0.3-astra-ultra-research-and-development-guidance.md
3. adr/0001-mission-core-decisions.md
4. multi-agent-mission-migration.md
5. 涉及前端时，按仓库根目录 docs/design/v0.3/README.md 查阅正式原稿、逐页交互和验收清单。

执行要求：

1. 先审计当前仓库，不要直接开始大规模重构。
2. 对照本清单逐项标记：已实现、部分实现、未实现、不适用、存在冲突。
3. 每个判断必须引用具体文件路径、代码位置、测试或运行证据。
4. 输出“现状审计报告”和“按依赖排序的实施任务清单”。
5. 识别与现有数据模型、旧 API、旧 MCP、旧 Worker 的兼容风险。
6. 对尚未确认的 Provider / Runtime 能力标记 unknown，并提出验证实验。
7. 先完成阶段 0 基线与 P0 架构决策，再开始实现。
8. 每个阶段完成后运行测试，记录实际结果，不得仅凭代码已写入就勾选。
9. 每个功能必须包含测试和验收证据。
10. 未经明确授权，不执行 Git Push、主分支合并、发布、删除用户数据或清理未验收 Worktree。

优先原则：

- 保留 Project → Mission → Workstream → Agent Run 的核心层级。
- Workstream 优先复用现有 Task 模型，避免重复领域实体。
- Minimap 负责项目级编排；底层 Agent Runtime 负责其内部执行级 Subagent。
- Runtime 原生支持的能力优先通过 Adapter 接入，不重复造轮子。
- 不支持 Subagent 的 Provider 仍必须能以单 Agent 模式参与 Mission。
- 确定性代码优先处理状态、权限、预算、Git、测试和集成。
- Agent 的自述不能代替服务端状态、Git 证据和测试结果。
- 不为了模仿 Astra 而扩大 MVP 范围。

第一轮只做架构审计、差距分析和实施计划，不执行破坏性迁移。
```

------------------------------------------------------------------------

## 19. 变更记录

  -------------------------------------------------------------------------------------------------
  版本                    日期                    变更
  ----------------------- ----------------------- -------------------------------------------------
  v0.3 原始清单           2026-12-14              定义 MVP
                                                  边界、数据层、服务层、API、Worker、Synthesis
                                                  和前端阶段

  v0.3 完整实施版         2026-12-14              补充数据关系与幂等、Runtime Capability
                                                  Matrix、安全权限、状态恢复、预算计量、Synthesis
                                                  成功门禁、端到端与故障注入测试、Project Charter /
                                                  Agent Team 配置、可观测性和发布准备

  v0.3 前端基线 1.0       2026-12-26              确认八页静态稿，补充逐页交互与还原验收方法。
                                                  阶段顺序和后端范围不变。
  -------------------------------------------------------------------------------------------------

------------------------------------------------------------------------

**最终工程原则：Minimap 管理项目级协作，Agent Runtime
管理执行级协作；Minimap 必须让不同 Agent
的工作可追踪、可隔离、可恢复、可验证、可验收。**
