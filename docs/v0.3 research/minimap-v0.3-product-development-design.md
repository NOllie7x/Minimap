# Minimap v0.3 产品开发设计文档

## 面向项目总负责人的混合模型多 Agent 开发控制台

> 文档版本：v0.3  
> 文档状态：权威产品方向基线  
> 日期：2026-12-14  
> 适用对象：产品、前端、后端、Worker、MCP、测试与后续参与 Minimap 开发的 Agent  
> 关联约束：[ADR-0001：Mission 模式的四项核心决策](../adr/0001-mission-core-decisions.md)
>
> 技术迁移参考：[多 Agent Mission 技术迁移清单](../multi-agent-mission-migration.md)
>
> 正式前端设计：[2026-12-26 确认的八页基线](../design/v0.3/README.md)

本文档定义 Minimap 新的产品主体、用户角色、核心问题、系统边界和实施方向。此前以普通任务看板或 Mission 为最高层对象的表述，以本文档为准。

---

## 1. 产品定义

### 1.1 一句话定位

**Minimap 是面向项目总负责人的混合模型多 Agent 开发控制台。**

用户提出项目目标，选择不同模型组成专业 Agent 团队，批准工作计划并管理执行过程。多个 Agent 在隔离的本地工作区中并行开发，Minimap 展示真实状态、协调依赖、处理人工决策，并在最终确定性集成与验证后把交付决定交还给用户。

### 1.2 用户角色

用户不是逐个操作 Agent 的“调度员”，也不是替 Agent 收发上下文的“人肉消息总线”。

用户是整个项目的总负责人，拥有：

- 项目目标和范围的定义权。
- Agent 团队与模型的配置权。
- 工具、目录、预算和并发权限。
- 关键计划与异常的决策权。
- 最终集成、验收和发布权。

### 1.3 产品结构

```text
Project：一个长期开发项目
  ├── Project Charter：目标、约束、验收与预算
  ├── Agent Team：不同模型和专业角色
  ├── Mission：项目中的阶段目标
  │     ├── Mission Plan
  │     ├── Workstream
  │     │     └── Agent Run
  │     ├── Artifact
  │     └── Human Decision
  └── Integration / Review / Release
```

Project 是最高层产品对象。Mission 是项目中的一个可执行阶段，Task / Workstream 是 Agent 团队完成 Mission 的内部工作单元。

---

## 2. 为什么要做 Minimap

### 2.1 当前 AI 开发工作流的问题

开发者已经可以用多个模型和 Agent 写代码、生成文案、设计素材或运行测试。但这些能力通常分散在：

- 多个聊天窗口。
- 多个终端。
- 多个模型 API。
- 多个 Git 目录。
- 多个会话上下文。
- 多个测试和构建窗口。

开发者需要亲自复制上下文、比较输出、协调冲突、执行测试并判断结果是否完整。

结果不是“多个 Agent 帮开发者工作”，而是开发者变成了这些 Agent 的项目经理、消息总线和最终集成器。

### 2.2 核心痛点地图

| 痛点 | 用户感受到的问题 | 直接后果 |
| --- | --- | --- |
| 单 Agent 线性工作 | 一个会话只能逐步完成有限工作，难以并行推进项目 | 总开发时间受单个上下文和单线程流程限制 |
| 多模型彼此隔离 | DeepSeek、GPT、Opus 等能力分散在不同工具中 | 用户重复输入目标、复制上下文和同步结果 |
| 现有工具不懂 Agent | Jira / Linear 只知道任务状态，不知道模型、Run、worktree、工具和产物 | 用户需要同时维护看板和真实执行现场 |
| 进度不真实 | 聊天窗口显示“正在处理”，但不知道是否修改文件或通过测试 | 用户无法判断 Agents 是否真的推进项目 |
| 并行修改风险 | 多个 Agent 修改同一目录会互相覆盖并混淆测试结果 | 并行越快，返工和 Git 冲突越严重 |
| 计划不可执行 | Agent 的长篇讨论无法直接映射为负责人、文件范围和依赖 | 用户仍要手工拆分任务 |
| 上下文交接脆弱 | 会话结束、模型切换或 Worker 重启后丢失工作背景 | Agent 重复分析、重复修改或偏离目标 |
| 集成难度被低估 | 每个 Agent 的结果单独通过，不代表合并后可以运行 | 用户承担最困难、最不可预测的最终集成 |
| 成本不可控 | Agent 循环讨论、重复执行或无限扩展任务 | Token、时间和 API 成本失去边界 |
| 权限不清晰 | 文案 Agent 可能修改工程代码，视觉 Agent 可能运行任意命令 | 项目稳定性和密钥安全受到威胁 |
| 最终责任无法转移 | 多 Agent 自动完成不代表结果可交付 | 用户仍需人工审阅、验证和承担风险 |

### 2.3 单 Agent 工具为什么不够

对于单文件修改、明确 Bug 或短小功能，Codex CLI、IDE Agent 或直接调用模型已经足够。

Minimap 不应该把这些任务再包装一层。一个只负责单 Agent 任务录入、状态更新和统计的产品，无法提供足够的持续使用价值。

Minimap 只在以下情况成立：

- 项目需要多种专业能力。
- 工作可以拆成多个有意义的并行 Workstream。
- 不同模型有明确优势。
- 代码或素材必须进入真实本地仓库。
- 用户需要持续可见性、异常处理和最终控制。

### 2.4 模型原生多 Agent 为什么仍然不一定足够

某些模型或平台可能原生支持多 Agent 协作。它们通常解决的是 Provider 内部的推理、分工和综合。

Minimap 解决的是另一个层级的问题：

- 跨 Provider 组织不同模型。
- 把 Agent 绑定到本地仓库、worktree 和工具。
- 持久化项目、计划、Run、事件和产物。
- 用真实 Git、进程和测试结果校准执行状态。
- 将最终决定权保留给人类。

如果 Provider 同时覆盖所有这些能力，Minimap 应接入它，而不是重新实现一个更弱的内部 Agent 调度器。

### 2.5 现有项目管理工具为什么不够

传统项目管理工具的核心对象是人、任务、状态和优先级。

Minimap 的核心对象还包括：

- 使用哪个模型和 Provider。
- Agent 拥有什么工具和权限。
- 当前 Agent Run。
- worktree、branch 和 commit。
- 实时结构化事件。
- 内容、图片、代码和构建等不同 Artifact。
- 确定性 Synthesis 和人工验收。

Minimap 不是把普通任务增加几个“AI”字段，而是管理 AI 开发团队的实际生产条件。

---

## 3. 目标用户

### 3.1 核心用户

- 个人开发者或小型技术负责人。
- 同时使用多个模型或 Agent 的开发者。
- 需要让多个专业 Agent 并行完成项目的用户。
- 希望保持本地数据、Git、密钥和最终决定权的用户。
- 游戏、软件或数字产品原型开发者。

### 3.2 用户目标

用户希望：

1. 用项目目标组织 Agent，而不是维护大量提示词会话。
2. 让不同模型承担真正适合的角色。
3. 同时推进多个工作流，但不需要人工隔离目录和合并上下文。
4. 在十秒内知道项目是否正常推进。
5. 只处理需要负责人决定的异常。
6. 相信看板展示的是真实执行状态。
7. 收到可验证、可审查、可追溯的最终结果。

### 3.3 非目标用户

- 需要复杂企业审批和跨组织治理的团队。
- 只需要单 Agent 代码补全的用户。
- 希望通过无限自治完全替代项目负责人的用户。
- 希望 Minimap 自动替用户承担发布风险的用户。

---

## 4. 典型场景

### 4.1 游戏垂直切片

项目负责人配置：

| Agent | 模型 | 职责 | 主要产物 |
| --- | --- | --- | --- |
| Narrative | DeepSeek API | 世界观、任务、对话与内容结构 | 内容 JSON、剧情文档 |
| Visual | GPT 视觉模型 | 美术规范、场景概念与素材 | 图片、素材清单、风格指南 |
| Gameplay | Opus | 玩法系统、关卡逻辑和游戏代码 | 代码、配置、测试 |
| Integration | 指定模型或确定性流程 | 契约检查、集成与验证 | 构建、测试报告、Review Pack |

任务流程：

1. Planner 定义游戏目标、内容 Schema、素材命名和玩法契约。
2. Narrative、Visual、Gameplay 在明确范围内并行工作。
3. 用户处理角色命名、艺术风格或玩法取舍等关键决策。
4. Synthesis 检查内容 ID、素材引用、代码加载和构建结果。
5. 用户试玩 Review Build 并决定是否接受。

### 4.2 软件功能并行开发

- Agent A 完成服务端接口。
- Agent B 完成前端交互。
- Agent C 完成测试和安全审查。

Planner 先定义接口契约，A 与 B 在独立 worktree 中开发，C 根据契约准备测试。用户查看真实进展并在最终 Review 中验收。

### 4.3 多方案比较

- Agent A 使用一种技术方案实现。
- Agent B 使用另一种方案实现。
- Agent C 运行统一基准和代码审查。

用户得到两个可运行方案、测试结果和对比报告，而不是一段无法执行的 Agent 讨论。

### 4.4 不适合的任务

- 单文件 Bug。
- 文案微调。
- 一个明确命令。
- 无法拆分的小任务。
- 协调成本高于开发成本的工作。

这些任务应直接回到 IDE、终端或单 Agent 工具。

---

## 5. 产品原则

1. **用户是项目总负责人。** Agent 可以建议，但不能代替用户接受风险。
2. **Project 是产品主对象。** 首页首先呈现项目健康度，而不是 Agent 聊天。
3. **Agent 是角色，不只是模型。** 模型、工具、权限、工作区和预算共同组成 Agent。
4. **跨模型是基础能力。** Provider Adapter 不应把产品锁死在单一模型。
5. **计划先于执行。** 没有结构化计划、文件范围和验收条件，不启动写操作。
6. **规划不做自由群聊。** 默认单个 Planner 提案，仅有证据和明确冲突时调用有界 Reviewer。
7. **Worktree 是核心基础设施。** 每个写 Run 使用独立工作区和 branch。
8. **看板只展示可验证事实。** 没有真实事件时，不猜测 Agent 当前动作。
9. **先确定性 Synthesis，再做语义调解。** Git merge 和模型自述都不能代表结果可用。
10. **本地优先。** 项目数据、Git、密钥和日志默认保存在本机。
11. **异常驱动管理。** 用户只处理计划审批、人工决策、失败和最终验收。
12. **不为每个任务增加新层级。** Project → Mission → Workstream → Run 的层级保持简单。

---

## 6. 核心概念

| 概念 | 定义 |
| --- | --- |
| Project | 本地长期开发项目，拥有目标、仓库、Agent 团队和交付标准 |
| Project Charter | 项目目标、范围、约束、预算和验收规则 |
| Agent Profile | 模型、Provider、角色、工具、权限、预算和 Executor 配置 |
| Mission | 项目中的一个阶段目标，例如“完成第一关垂直切片” |
| Mission Plan | 可版本化的结构化执行计划 |
| Workstream | Plan 中的可分配工作单元，沿用 Task 作为持久化载体 |
| Agent Run | 某 Agent 对某 Workstream 的一次实际执行 |
| Run Event | 可持久化、可流式推送的真实执行事件 |
| Artifact | 代码 commit、文档、内容、图片、音频、测试和构建 |
| Human Decision | 需要项目负责人确认的计划、范围、风险或结果 |
| Synthesis | 收集多个 Run 结果，集成、验证并生成 Review Pack |
| Review Pack | 最终 diff、产物、测试、冲突、风险和验收证据 |

### 6.1 模型与 Agent 的区别

```text
Model = 推理和生成能力
Agent = Model + Role + Tools + Workspace + Permissions + Budget + Runtime
```

仅仅调用 DeepSeek API 不会自动形成“文案 Agent”。它必须具备：

- 角色和任务边界。
- 内容文件读写工具。
- Schema 和引用验证。
- 独立工作区。
- Token 与时间预算。
- 结构化事件上报。

---

## 7. 使用流程

### 7.1 创建或打开项目

用户选择本地仓库并填写：

- 项目目标。
- 当前里程碑。
- 工作区和 Git 根目录。
- 验收条件。
- 时间与费用预算。
- 默认模型或 Executor。

### 7.2 组建 Agent 团队

用户为每个 Agent 配置：

- 名称和角色。
- Provider / Model。
- API 凭证引用。
- 工具权限。
- 可写与只读路径。
- 允许执行的命令。
- Token、时间和费用预算。
- 是否允许生成图片或其他媒体。
- 是否需要人工批准敏感操作。

### 7.3 创建 Mission

用户描述阶段目标，选择参与的 Agent。

系统创建 Planning Run，Planner 提交结构化 Plan。

### 7.4 计划和契约审查

用户看到：

- Workstream 分工。
- Agent 与模型映射。
- 文件/产物范围。
- 依赖关系。
- 并行边界。
- 验收标准。
- 集成策略。

服务端确定性校验：

- 依赖图无环。
- 无未分配 Workstream。
- 写文件范围不重叠。
- 每个 Workstream 有验收条件。
- Agent 具备所需工具能力。

### 7.5 并行执行

- 调度器分配 Agent Run。
- Worktree Manager 创建隔离工作区。
- Provider Adapter 启动 API Agent 或 CLI Executor。
- Worker 维持租约和心跳。
- Run 通过 MCP/内部事件接口上报真实进度。
- UI 通过 SSE 接收规范化事件。

### 7.6 人工介入

只有以下事件打断用户：

- 计划需要批准。
- Agent 请求超出范围。
- 关键接口或其他 Agent 产物冲突。
- 运行失败或心跳丢失。
- 预算阈值。
- Synthesis 需要人工取舍。
- 最终验收。

### 7.7 汇总与验收

- Synthesis Coordinator 检查产物完整性。
- 在 integration worktree 中按依赖集成。
- 运行构建、测试和跨产物引用检查。
- 必要时启动有限范围 Synthesis Run。
- 生成 Review Pack。
- 用户接受、拒绝或要求返工。

---

## 8. 控制台信息架构

以下各节列出需要提供的信息。v0.3 的界面以[逐页布局与交互](../design/v0.3/interactions.md)为准。项目首页使用“今天”，按待核实、待决定、待验收、执行进展与新目标安排首屏。团队放在“我的团队”，目标详情分为讨论、计划、任务板和成果。单次执行从任务详情展开，验收从“成果”进入。无需把所有指标并列在首页。

### 8.1 项目首页：Project Command Center

首屏必须回答：

1. 项目当前目标是什么？
2. 项目是否在向可交付状态收敛？
3. 哪些 Agent 正在工作？
4. 哪里出现阻塞或异常？
5. 用户现在需要决定什么？
6. 当前产物、构建和测试是否完整？

建议模块：

- Project Header：目标、里程碑、状态、预算和距交付条件。
- Owner Queue：需要用户处理的决策与风险。
- Agent Team：模型、角色、当前 Run、心跳和最近事件。
- Mission / Workstream Graph：并行、依赖和完成情况。
- Build & Artifact Health：代码、内容、素材、测试和构建。
- Recent Integration：最近合并、失败和等待验收结果。

### 8.2 Agent Team

展示：

- Agent 名称与角色。
- Provider / Model。
- 当前 Mission 和 Workstream。
- 当前动作。
- worktree / branch。
- 心跳与事件新鲜度。
- Token、费用和用时。
- 最近 Artifact。

不展示：

- 虚构在线状态。
- 无事件依据的“正在写代码”。
- 完整思维链。

### 8.3 Mission Detail

展示：

- Mission 目标。
- Plan 版本和批准人。
- Workstream 依赖图。
- Agent Swimlanes。
- 实时事件。
- 决策与阻塞。
- 产物和验证。

### 8.4 Run Detail

展示：

- Agent 配置与权限。
- Provider / Model。
- worktree、branch、base commit 和 HEAD。
- 当前动作和结构化事件。
- 文件变更。
- 日志摘要与完整日志入口。
- 测试结果。
- Artifact。
- 错误和重试记录。

### 8.5 Review Center

展示：

- Plan 与最终结果对照。
- 每个 Run 的贡献。
- Synthesis commit 记录。
- 冲突和解决方式。
- 完整测试、构建和引用检查。
- 文件范围违规。
- 未解决风险。
- 接受、拒绝和返工操作。

---

## 9. 功能范围

### 9.1 P0：首个可用闭环

- Project 创建、选择和本地仓库绑定。
- Agent Profile 与 Provider / Model 配置。
- 一个 Project 支持至少两个 Provider。
- Mission 创建和单个 Planner。
- 结构化 Plan 与确定性校验。
- 最多三个并行 Workstream。
- 每个写 Run 使用独立 worktree。
- Worker Run 模式与真实心跳。
- 结构化 Run Event 与 SSE。
- Human Decision Inbox。
- 确定性 Synthesis Coordinator。
- 完整测试、构建和 Review Pack。
- 人工接受或拒绝。

### 9.2 P1：多模态与团队管理

- 图片生成与素材 Artifact。
- 音频和视频 Artifact。
- 跨产物引用验证。
- Agent 模板与项目级团队预设。
- 多 Mission 并行。
- 多方案比较视图。
- 预算预警和自动暂停。
- Provider 能力矩阵与自动降级策略。

### 9.3 P2：高级编排

- 有限范围 Synthesis Agent。
- Mission 模板。
- 项目级知识 Artifact。
- 多 project 组合视图。
- 高级成本、质量和吞吐分析。
- 插件化工具与验证器。

### 9.4 明确不做

- 无限自主 Agent 群。
- 无预算的递归 Agent 创建。
- Agent 自由投票决定项目方向。
- 未人工验收自动合并主分支。
- 把完整模型思维链作为产品核心。
- 通用企业项目管理套件。
- 首版多租户 SaaS。
- Agent 市场。

---

## 10. 四项硬约束

### 10.1 规划必须有边界

- 默认单 Planner。
- 只在明确审查点调用 Reviewer。
- 最多一轮修订。
- 输出结构化 Plan。
- 禁止无证据的轮流讨论。
- 超过预算或仍有分歧时请求人工决策。

### 10.2 Worktree 是核心基础设施

- 每个写 Run 独立 worktree 与 branch。
- 主工作区不是 Agent 默认写入目标。
- Run 必须记录 base commit、HEAD、diff 和 dirty 状态。
- Synthesis 使用独立 integration worktree。
- 未验收 worktree 不自动删除。

### 10.3 看板状态必须真实

- 心跳、进程、Git、测试和 Event 分别具有明确来源。
- 心跳不能推断具体动作。
- 每个“当前动作”必须关联真实 Run Event。
- SSE 支持 sequence、断线重连和事件重放。
- 无数据时显示未知或空闲，不填假数据。

### 10.4 Synthesis 分层

- Coordinator 做确定性集成与验证。
- Agent 只处理明确语义冲突。
- Git merge 成功不等于 Mission 完成。
- 完整测试和人工验收是必要条件。
- 失败必须分类并定位到负责 Workstream。

---

## 11. 技术架构

```text
Web Control Plane
  ├── Project Center
  ├── Mission Board
  ├── Agent Team
  ├── Decision Inbox
  ├── Event Stream
  └── Review Center
          │
          ▼
Minimap API / Mission Control Plane
  ├── Auth & Project Permissions
  ├── Project / Agent / Mission Services
  ├── Plan Validator
  ├── Scheduler
  ├── Run Supervisor
  ├── Worktree Manager
  ├── Artifact Store
  ├── Event Bus / SSE
  └── Synthesis Coordinator
          │
          ├── CLI Executor Adapter
          └── API Agent Adapter
                ├── OpenAI-compatible
                ├── Anthropic
                ├── DeepSeek-compatible
                └── Local Model
          │
          ▼
SQLite + local files + Git worktrees + logs
```

### 11.1 Provider Adapter

统一能力：

- 创建 Run。
- 流式输出。
- Tool calling。
- 结构化输出。
- 取消与超时。
- Token 与费用统计。
- 速率限制和重试。
- 规范化 Run Event。
- 能力声明。

Provider Adapter 不直接决定项目计划、权限或最终合并。

### 11.2 API Agent Adapter

对于 DeepSeek、Opus 等 API：

- Minimap 提供 Agent Runtime。
- Runtime 执行模型调用、工具调用和停止条件。
- 工具权限由 Agent Profile 固定。
- 输出和工具调用转换为统一事件。
- 每次 Run 有最大轮次、Token、费用和时间限制。

### 11.3 CLI Executor Adapter

对于 Codex CLI 或其他本地执行器：

- Worker 启动进程。
- 注入 Run、Mission 和工作区环境。
- 保留租约、心跳、超时和进程树清理。
- stdout / stderr 写入日志文件。
- 语义进度通过 MCP 或事件接口上报。

### 11.4 安全

- API Key 使用系统密钥库或安全环境变量。
- 前端不接收明文密钥。
- 数据库只保存凭证引用。
- Agent Actor 遵循项目最小权限。
- 路径权限在工具调用层验证。
- 外网、命令执行和文件写入可分别授权。
- Mission 取消必须终止相关进程并释放租约。

---

## 12. 数据模型

### 12.1 主要实体

- `projects`
- `project_charters`
- `agent_profiles`
- `projects_agents`
- `missions`
- `mission_plans`
- `tasks`，作为 Workstream
- `task_dependencies`
- `agent_runs`
- `run_events`
- `artifacts`
- `human_decisions`
- `memberships`
- `idempotency_keys`

### 12.2 状态机

Project：

```text
draft → active → paused → completed
                    ↘ archived
```

Mission：

```text
draft
  → planning
  → awaiting_plan_approval
  → running
  → blocked
  → synthesizing
  → awaiting_review
  → completed
```

终止状态：

```text
failed / cancelled / rejected
```

Agent Run：

```text
pending
  → dispatching
  → running
  → waiting_input
  → completed

异常：blocked / failed / cancelled
```

### 12.3 兼容策略

- 现有 `projects` 继续使用。
- 现有 `tasks` 在兼容期继续可读。
- 新 Mission 下的 Task 作为 Workstream。
- 旧单 Agent Task 允许 `mission_id = NULL`。
- 旧 API、MCP 工具和 Worker 命令在迁移期保留。
- 不直接删除旧表或旧字段。

---

## 13. API 与 MCP

### 13.1 核心 API

- `POST /api/v1/projects/{prefix}/missions`
- `GET /api/v1/projects/{prefix}/missions`
- `GET /api/v1/missions/{id}`
- `POST /api/v1/missions/{id}/plan`
- `POST /api/v1/missions/{id}/approve-plan`
- `POST /api/v1/missions/{id}/start`
- `POST /api/v1/missions/{id}/cancel`
- `GET /api/v1/missions/{id}/runs`
- `GET /api/v1/runs/{id}`
- `POST /api/v1/runs/{id}/events`
- `GET /api/v1/missions/{id}/events/stream`
- `POST /api/v1/missions/{id}/synthesize`
- `POST /api/v1/missions/{id}/accept`

### 13.2 MCP

保留现有任务工具，新增：

- `minimap_run_context`
- `minimap_run_event`
- `minimap_artifact`
- `minimap_collaborate`
- `minimap_run_complete`
- `minimap_run_block`

工具必须绑定 Run 身份，不能只凭 Ticket 获得跨 Mission 权限。

---

## 14. MVP 定义

### 14.1 MVP 目标

证明不同模型的 Agent 团队可以在一个真实本地项目中并行完成阶段目标，并经过可追踪的集成和人工验收。

### 14.2 MVP 范围

- 一个本地 Git 项目。
- 最多三个 Agent。
- 至少两个不同 Provider。
- 一个 Mission 同时执行。
- 最多三个并行 Workstream。
- Planner + 确定性 Plan Validator。
- 每个 Agent 独立角色、模型、工具和工作区。
- 代码与文本 Artifact。
- 真实 Run Event 和 SSE 看板。
- 确定性 Synthesis 和完整验证。
- 人工 Review Pack。

### 14.3 MVP 推荐验收任务

在一个小型 Web 游戏或应用中完成：

- Agent A：DeepSeek 类文本模型负责内容和数据。
- Agent B：代码模型负责核心逻辑。
- Agent C：另一个模型负责测试与审查。

三个 Agent 分别使用独立 worktree 或 Artifact 工作区。最终系统执行内容 Schema、代码构建和完整测试，并生成 Review Pack。

### 14.4 MVP 不包含

- 任意模型自动生成图片后直接进入最终构建。
- 无限 Mission 链。
- 自动递归创建 Agent。
- 自动合并主分支。
- 多用户协作。
- 云端同步。
- Agent 市场。
- 完全自治发布。

---

## 15. 成功指标

### 15.1 产品指标

- 用户在十秒内判断项目状态的成功率。
- 需要用户手工复制上下文的次数。
- 需要用户手工合并代码的次数。
- 用户只处理异常而不是持续盯盘的时间比例。
- 用户主动再次创建 Mission 的比例。

### 15.2 工程指标

- Mission 首次集成验证通过率。
- Plan 无需人工重写的比例。
- Worktree 隔离和清理成功率。
- Run Event 断线恢复成功率。
- Synthesis 能正确定位问题责任 Workstream 的比例。
- 单个 Run 失败不污染其他 Run 的比例。

### 15.3 效率指标

- 相对单 Agent 的交付时间。
- 相对单 Agent 的最终质量。
- 人工介入次数。
- Token 和 API 费用。
- 重复工作和 Git 冲突数量。
- 最终返工次数。

### 15.4 去留指标

- 用户在多 Agent 场景中是否优先打开 Minimap。
- 用户是否信任看板状态。
- 用户是否依赖 Review Pack 做验收。
- 用户是否因为模型原生多 Agent 而放弃 Minimap。

---

## 16. 分阶段路线图

### Phase A：Project 与团队定义

- Project Charter。
- Agent Profile。
- Provider 配置。
- Project 控制台骨架。
- Agent 能力与权限模型。

### Phase B：Mission 与计划

- Mission 生命周期。
- 单 Planner。
- Plan 数据契约。
- 确定性校验。
- Workstream 和依赖生成。

### Phase C：隔离并行执行

- Worker Run 模式。
- API Agent Adapter。
- Git Worktree Manager。
- 独立 Actor、日志和预算。
- 三个并行 Run。

### Phase D：真实实时控制

- Run Event。
- SSE。
- Agent Swimlanes。
- Human Decision Inbox。
- 异常、心跳和预算状态。

### Phase E：集成与验收

- Artifact Store。
- Synthesis Coordinator。
- integration worktree。
- 完整构建和测试。
- Review Center。
- 人工接受与拒绝。

### Phase F：多模态和高级编排

- 图片和音频产物。
- 跨产物验证。
- 有限范围 Synthesis Agent。
- Mission 模板。
- 多 Mission 并行。

每个 Phase 都必须保持旧单 Agent 任务模式的兼容开关，直到新路径经过真实项目验证。

---

## 17. 主要风险

### 17.1 产品范围过大

风险：同时做跨模型、多 Agent、多模态、Git 集成和完整项目管理。

控制：

- MVP 锁定代码与文本。
- 最多三个 Agent。
- 只支持一个 Mission。
- 图片和音频后置。

### 17.2 Agent 规划质量不稳定

控制：

- 结构化 Plan。
- 确定性校验。
- 人工计划批准。
- 明确预算和修订上限。

### 17.3 Worktree 和进程泄漏

控制：

- Run 与 worktree 强绑定。
- Mission 取消级联终止进程。
- 启动时扫描孤儿 Run 和 worktree。
- 未验收 worktree 不自动删除。

### 17.4 看板失去可信度

控制：

- 状态来源表。
- 事件 sequence。
- 心跳和动作分离。
- 无数据时显示未知。
- 真实系统验收测试。

### 17.5 Synthesis 不可控

控制：

- 确定性 Coordinator 优先。
- 冲突分类。
- integration worktree。
- 完整验证。
- 有限范围 Synthesis Agent。
- 人工 Review。

### 17.6 API Key 和权限风险

控制：

- 系统密钥库。
- 明文不进入前端、SQLite 或日志。
- Agent 最小权限。
- 网络和命令权限分开配置。

### 17.7 模型厂商原生能力吞并产品

控制：

- Provider-agnostic。
- 坚持本地项目、Git、Artifact、Human Governance。
- 原生多 Agent 作为 Adapter 接入，而不是竞争其内部推理调度。

---

## 18. 最终产品叙事

Minimap 不应该被描述为：

- 一个带 Agent 的任务看板。
- 一个 Codex 会话管理器。
- 一个多模型聊天界面。
- 一个自动替代开发者的系统。

Minimap 的最终产品叙事是：

> **你负责目标和最终决定。Minimap 帮你组织不同模型的 Agent 团队，让它们按照明确计划在本地隔离工作区并行开发；你可以在一个可信的控制台中看到真实进度、处理关键问题，并在完整集成和验证后验收整个项目。**

核心产品承诺：

> **把多个模型的 Agent 组织成真正可管理的开发团队，而不是让用户成为它们的消息总线和合并工具。**
