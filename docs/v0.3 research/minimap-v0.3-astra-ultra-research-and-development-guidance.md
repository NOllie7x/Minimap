# Minimap v0.3：以 GPT-6.3 Astra + Ultra 为主要技术研究对象的开发启示与实施建议

> 文档类型：技术研究与工程实施建议\
> 适用版本：Minimap v0.3\
> 日期：2026-12-14\
> 研究对象：GPT-6.3 Astra 在 Ultra 智能级别下的 Subagent / Multi-agent
> 协作能力，以及相关 Codex Harness、Responses API 和 Agents API
> 公开机制\
> 文档定位：Minimap v0.3 产品设计文档的技术研究补充，不替代 v0.3
> 产品方向基线

------------------------------------------------------------------------

## 0. 执行摘要

Minimap v0.3 的产品定位是：

**面向项目总负责人的混合模型多 Agent 开发控制台。**

用户定义项目目标、配置不同模型和专业角色、批准计划并处理关键决策；Minimap
负责组织 Agent 团队，让多个 Agent
在隔离的本地工作区中并行工作，持续展示真实执行状态，并在确定性集成、测试和
Review 后把最终交付决定交还给用户。

GPT-6.3 Astra + Ultra 值得成为 Minimap
当前阶段的主要技术研究对象，但研究目标不是复制 Astra
的产品界面，也不是猜测 OpenAI
未公开的内部实现，而是通过官方文档和可重复实验，理解成熟 Agent Runtime
如何处理：

1.  复杂目标的任务拆解与委派。
2.  主 Agent 与 Subagent 的上下文隔离和信息交接。
3.  并行执行、等待、追加指令和中断。
4.  工具、执行环境和权限的继承边界。
5.  子任务结果汇总与最终回答。
6.  运行事件、状态可观测性和失败处理。
7.  并行收益、Token 成本与协调开销之间的权衡。

**核心工程结论：Minimap 应当学习并复用成熟 Agent Runtime
的内部编排能力，同时保留自己的项目级控制平面。**

Minimap 不需要重新实现一个功能较弱的 Subagent 系统。它需要负责跨
Project、Mission、Workstream、Agent Profile、Provider、Executor、Git
Worktree、Artifact、Review 和 Human Decision 的协调与治理。

建议采用双层编排：

-   **项目级编排（Minimap）：** 管理长期项目、Mission、顶层
    Workstream、跨 Provider Agent
    Team、独立工作区、预算、事件、集成和验收。
-   **执行级编排（Agent Runtime）：** 在一个 Agent Run
    内进行局部任务拆解、Subagent 委派、工具调用、上下文管理和结果汇总。

MVP 阶段建议优先接入并观察原生 Subagent 能力，不要同时开发复杂的递归
Agent
树。先限制层级、并发和写入范围，再通过真实项目验证是否值得扩大自治程度。

------------------------------------------------------------------------

## 1. 名称与技术边界：GPT-6.3 Astra、Ultra、Subagent 不是同一个概念

为了避免后续架构、配置和文档混淆，必须区分以下概念。

  -------------------------------------------------------------------------------------------------------------------------------
  名称                    含义                                                     在 Minimap 研究中的位置
  ----------------------- -------------------------------------------------------- ----------------------------------------------
  GPT-6.3 Astra           模型名称；API 模型标识为 `gpt-6.3-astra`                 主要研究的模型

  Ultra                   ChatGPT / Codex 支持范围内的一种智能级别                 观察主动委派行为时使用的智能级别

  Subagent                主 Agent 委派出来执行有界子任务的 Agent                  执行级协作单元

  Multi-agent             多个 Agent 在一个协调机制下并行工作并汇总结果的工作流    需要研究的运行模式

  Codex Harness           为模型提供工具、命令执行、文件访问、会话、上下文管理和   重点研究的执行环境
                          Agent 协作能力的执行框架                                 

  Responses API           Responses API 中的 Beta 多 Agent 协作能力                可程序化接入的参考接口
  Multi-agent                                                                      

  Agents API              提供托管 Codex Harness 的 Agent API                      研究持久会话、事件、环境和恢复机制的参考实现
  -------------------------------------------------------------------------------------------------------------------------------

### 1.1 一个必须保持准确的表述

"GPT-6.3 Astra Ultra"在本文中表示：

**GPT-6.3 Astra 模型 + Ultra 智能级别下的多 Agent / Subagent
工作行为。**

Ultra 不是一个独立模型，也不是 API 模型
ID。程序化调用时，应使用实际支持的模型 ID 和对应 API 参数；不能把
`gpt-6.3-astra-ultra` 当作模型名称自行拼接。

### 1.2 不同产品与 API 表面的能力不能混为一谈

OpenAI 目前公开了几种相关但不完全相同的能力表面：

1.  **ChatGPT / Codex Subagents：** 用户可以要求 Codex 并行委派；Ultra
    在适用环境中可以主动识别适合并行的工作。Codex 客户端可展示 Subagent
    活动，并允许检查相关 Agent Thread。
2.  **Responses API Multi-agent：** 以 Root Agent 为中心创建
    Subagent，提供创建、发送消息、等待、追加任务、中断和查询 Agent
    树等协作原语。公开文档说明，这一 API 模式下 Subagent
    使用请求配置的模型和工具。
3.  **Agents API Multi-agent：** 通过托管 Codex Harness 建立持久
    Session，管理执行环境和事件流。文档说明 Coordinator 与 Subagent
    共享所配置的文件系统环境；Subagent 可继承已配置的 MCP
    工具和环境命令能力，但不支持 Function Tools。

这些能力的配置方式、事件格式、模型选择和环境语义存在差异。**Minimap
必须按具体 Adapter 和 Runtime 能力建模，不能把所有 OpenAI 多 Agent
机制视为完全相同的一套接口。**

------------------------------------------------------------------------

## 2. 为什么 Astra + Ultra 值得作为主要研究对象

Astra + Ultra 的价值不只是"可以同时启动多个
Agent"，而是它展示了模型主导的委派与执行级协作方式。

官方文档指出，Subagent 工作流能够：

-   将独立工作并行执行。
-   为每个 Subagent 提供独立上下文，减少无关信息相互干扰。
-   让 Root Agent 发送补充信息、等待结果并汇总输出。
-   将代码库探索、文档分析、独立组件实现、测试编写和故障排查拆分为多个有界任务。

这与 Minimap v0.3 中的 Planner、Workstream、Agent Run、Run
Event、Context Pack 和 Synthesis 等设计存在直接联系。

### 2.1 任务拆解不是简单地把长任务切成几段

需要观察：

-   Astra 如何从最终目标识别独立工作流？
-   它如何判断并行边界和执行依赖？
-   它如何为每个 Subagent 指定职责、输入和输出？
-   它如何避免重复工作？
-   它如何处理任务范围不清或拆解后仍然耦合的情况？

**对 Minimap 的启示：Planner
的产物必须是可执行的结构化计划，而不是一段"建议几个 Agent
分工"的自然语言描述。**

### 2.2 独立上下文有助于降低 Context Pollution

Subagent
的独立上下文可以把大量探索笔记、日志、堆栈和中间结果留在子线程中，让主
Agent 保持对目标、约束和最终决策的关注。

对 Minimap 而言，Context Pack
不应该是整个项目聊天记录的复制品，而应该是面向某个 Workstream
的最小充分上下文：

-   项目目标与相关约束。
-   当前 Mission 的目标和验收条件。
-   该 Workstream 的职责与边界。
-   依赖的接口契约和共享决策。
-   需要读取的文件或 Artifact。
-   允许修改的路径和禁止触碰的范围。
-   需要返回的结果格式。

### 2.3 主 Agent 的职责不只是创建子 Agent

Root Agent 需要在委派后继续协调：

-   发送初始任务。
-   根据发现补充信息。
-   等待子 Agent 结果。
-   对结果进行比较和去重。
-   发现遗漏时追加有界任务。
-   在必要时中断执行。
-   形成最终汇总。

对 Minimap 的启示是：**Agent Run
不应只有"启动"和"完成"两个状态；它需要可观测的子任务树、事件和生命周期。**

### 2.4 多 Agent 不是默认更快、更便宜

官方文档明确提醒，多 Agent 会增加 Token
消耗；如果任务依赖单一顺序链、多个 Agent
频繁写同一份共享状态，或瓶颈来自一个缓慢的外部操作，并行收益可能很低。

因此 Minimap 不应该把"Agent 数量"当作产品成功指标。应该比较：

-   单 Agent 与多 Agent 的最终质量。
-   墙钟时间（Wall-clock Time）。
-   总 Token 和 API 成本。
-   人工协调次数。
-   返工次数。
-   文件冲突和集成失败。
-   任务完成后的可验证程度。

------------------------------------------------------------------------

## 3. Astra 研究范围：需要观察和验证的技术细节

建议把研究拆成九个主题。每个主题都要形成"观察记录---工程抽象---Minimap
设计决策"，避免只看演示、不形成可落地的工程结论。

### 3.1 Task Decomposition：任务拆解

研究问题：

-   Astra 如何从一个最终目标识别独立工作流？
-   它如何判断并行边界？
-   它是否先识别依赖，再创建 Subagent？
-   它如何为每个 Subagent 指定职责、输入和输出？
-   它如何避免多个 Agent 做重复工作？
-   它如何处理任务范围不清或拆解后仍然耦合的情况？

对 Minimap 的建议：

1.  Planner 默认只生成一份结构化 Mission Plan。
2.  每个 Workstream 必须有目标、输入、输出、依赖和验收条件。
3.  计划必须标注只读、写入和共享契约范围。
4.  服务端对依赖图进行无环校验。
5.  检查未分配 Workstream、重叠写入范围和不具备所需工具的 Agent。
6.  计划经过人工批准后才启动写操作。

### 3.2 Delegation Policy：委派决策

研究问题：

-   Astra 在什么情况下主动委派？
-   它如何判断任务规模是否值得创建 Subagent？
-   它是否优先把只读探索交给子 Agent？
-   它如何处理子 Agent 数量和执行深度？
-   哪些任务仍然留在 Root Agent？

对 Minimap 的建议：

-   不要把每个 Workstream 都机械地拆成 Subagent。
-   允许 Agent Profile 声明是否支持原生 Subagent。
-   给每个 Mission 设置顶层并发预算。
-   给每个 Agent Run 设置内部 Subagent 并发预算。
-   MVP 默认只允许有限层级，避免递归扩张。
-   小任务直接使用单 Agent，不经过完整 Mission 编排。

### 3.3 Context Management：上下文管理

研究问题：

-   子 Agent 获得哪些父级信息？
-   子 Agent 的上下文如何与主线程隔离？
-   主 Agent 如何接收摘要而不是全部中间输出？
-   后续任务如何继续使用此前发现？
-   哪些信息需要持久化为项目级 Artifact？

对 Minimap 的建议：

设计三种不同粒度的上下文：

  --------------------------------------------------------------------------------
  上下文                  内容                             作用
  ----------------------- -------------------------------- -----------------------
  Project Context         Project                          跨 Mission 复用
                          Charter、技术约束、长期决策      

  Mission Context         Mission                          约束本阶段协作
                          目标、计划、依赖和验收条件       

  Workstream Context Pack 局部文件、接口、任务边界和相关   提供给具体 Agent Run
                          Artifact                         
  --------------------------------------------------------------------------------

每个 Run 应返回结构化结果，而不是要求 Minimap 保存和转发全部对话：

-   完成情况。
-   修改文件与变更摘要。
-   关键技术发现。
-   产生的 Artifact。
-   测试命令和结果。
-   未解决问题。
-   需要其他 Agent 或项目负责人处理的事项。

### 3.4 Agent Communication：通信与交接

研究问题：

-   主 Agent 如何向子 Agent 追加任务？
-   子 Agent 是否可以向主 Agent 请求澄清？
-   消息是排队发送还是立即执行？
-   主 Agent 如何等待结果或中断执行？
-   如何识别已经过期的任务信息？

对 Minimap 的建议：

-   统一消息必须绑定 Project、Mission、Workstream 和 Run。
-   消息应区分任务指令、状态事件、人工决策请求和结果交付。
-   追加任务必须有版本或因果关系，避免旧指令覆盖新约束。
-   重要接口契约和决策应保存为 Artifact，而不只存在于聊天消息中。
-   对无法自动解决的冲突，创建 Human Decision。

### 3.5 Parallel Execution：并行执行

研究问题：

-   并行 Agent 如何启动、等待和结束？
-   最大并发数如何约束？
-   子任务失败是否会影响其他子任务？
-   主 Agent 是否可以在部分结果到达后继续工作？
-   取消任务是否能真正停止相关执行？

对 Minimap 的建议：

采用分层并发预算：

``` text
Project Concurrency Budget
  └── Mission Concurrency Budget
        └── Workstream / Agent Run
              └── Runtime Subagent Budget
```

顶层 Scheduler 控制跨 Provider 的 Workstream 并发；Runtime 内部的
Subagent Scheduler 控制单个 Run 的子 Agent 并发。

不能只限制顶层 Agent 数量，却允许每个 Agent 无限创建子
Agent。所有层级必须共享可计算的总预算。

### 3.6 Tool and Environment Semantics：工具与环境语义

研究问题：

-   子 Agent 继承哪些工具？
-   子 Agent 是否共享父 Agent 的文件系统？
-   MCP 工具和 Function Tools 是否都可用？
-   工具权限是否可以进一步收窄？
-   文件读写和命令执行如何被审计？

对 Minimap 的建议：

Provider Adapter 不能只声明"支持工具调用"，还要声明具体工具和环境语义：

-   工具是否继承。
-   MCP 是否可用。
-   Function Tools 是否可用。
-   文件系统是否共享。
-   子 Agent 是否能独立指定模型。
-   是否支持取消、恢复和事件流。
-   是否能识别子 Agent 身份和归属。

权限应由 Minimap 的 Agent Profile 和 Run Policy 约束。不能因为某个
Runtime 支持子 Agent，就默认给所有子 Agent 完整项目权限。

### 3.7 Event and Observability：事件与可观测性

研究问题：

-   创建 Subagent 时会产生什么事件？
-   如何关联 Root Agent 与 Subagent？
-   如何识别等待、完成、中断和失败？
-   如何知道哪个 Agent 执行了某个工具调用？
-   事件是否支持断线恢复和历史查询？

对 Minimap 的建议：

统一 Run Event Schema，至少包含：

-   `event_id`
-   `project_id`
-   `mission_id`
-   `workstream_id`
-   `run_id`
-   `parent_run_id` 或 `parent_agent_id`
-   `agent_id`
-   `provider`
-   `model`
-   `event_type`
-   `sequence`
-   `timestamp`
-   `payload`
-   `source_runtime`

建议的内部事件类型包括：

-   `run.started`
-   `subagent.created`
-   `subagent.message`
-   `subagent.waiting`
-   `subagent.completed`
-   `subagent.failed`
-   `subagent.interrupted`
-   `tool.started`
-   `tool.completed`
-   `artifact.created`
-   `run.heartbeat`
-   `run.completed`
-   `run.failed`
-   `run.cancelled`

这些是 Minimap 的规范化事件命名建议，不代表 OpenAI API
的原始事件名称。Adapter 负责把各 Runtime 的原始事件映射为 Minimap 事件。

**看板只能展示事件、进程、Git
和测试能够支持的事实。心跳不等于正在写代码，Agent
的自述也不等于测试通过。**

### 3.8 Result Synthesis：结果汇总

研究问题：

-   Root Agent 如何收集多个子 Agent 的结果？
-   如何处理重复发现？
-   如何处理互相矛盾的建议？
-   如何确认所有必要结果都已经到达？
-   如何区分"文本汇总完成"和"代码交付成功"？

对 Minimap 的建议：

继续坚持 v0.3 的分层 Synthesis：

1.  **确定性 Coordinator：** 收集 Artifact、检查 Git
    状态、按依赖顺序集成、执行构建和测试。
2.  **有限范围 Synthesis Agent：**
    仅处理明确的语义冲突、接口解释或需要模型判断的问题。
3.  **Review Pack：** 汇总最终
    diff、测试、构建、冲突、风险和未完成事项。
4.  **人工验收：** 用户决定接受、拒绝或返工。

模型说"所有工作已经完成"不能作为 Mission 完成的充分证据。Git merge
成功也不等于最终结果可用。

### 3.9 Failure Recovery：失败与恢复

研究问题：

-   子 Agent 超时后如何处理？
-   中断后能否恢复已有上下文？
-   子 Agent 失败是否会导致父 Agent 失败？
-   重试会不会重复执行已经完成的副作用？
-   如何清理进程、租约和工作区？

对 Minimap 的建议：

-   Run 与子任务树必须持久化。
-   重试应使用幂等键或明确的 Attempt ID。
-   取消 Mission 时级联中断相关 Run 和进程。
-   Worker 重启后扫描孤儿 Run、过期租约和遗留 Worktree。
-   对外部副作用（推送、发布、删除、部署）设置单独审批。
-   保留失败日志和未验收 Worktree，不自动删除证据。

------------------------------------------------------------------------

## 4. Astra 与 Minimap 的层级关系

两者不是替代关系，而是不同层级的系统。

  -------------------------------------------------------------------------------------------------
  维度                    GPT-6.3 Astra + Ultra / Agent        Minimap v0.3
                          Runtime                              
  ----------------------- ------------------------------------ ------------------------------------
  主要对象                一次 Agent Session / 执行任务        长期 Project

  核心职责                局部拆解、委派、工具执行、结果汇总   项目级组织、跨模型调度、治理和交付

  Agent 组织              Root Agent 与 Subagent               Agent Team、Mission、Workstream、Run

  上下文                  当前 Agent / Subagent 的上下文       Project、Mission、Workstream 多层
                                                               Context Pack

  并发                    单个 Runtime 内部的 Subagent 并发    跨 Provider、跨 Runtime
                                                               的顶层并发与预算

  工作区                  由对应 Runtime / Environment 提供    Minimap 统一管理本地仓库与 Git
                                                               Worktree

  可观测性                提供该 Runtime 可见的 Agent          汇总不同 Runtime
                          事件和线程                           的事件、进程、Git、测试和 Artifact

  集成                    Root Agent 汇总其子 Agent 结果       确定性集成、测试、Review Pack
                                                               和人工验收

  持续性                  Session / Thread / Runtime 范围      跨 Mission 的项目生命周期
  -------------------------------------------------------------------------------------------------

### 4.1 推荐的双层架构

``` text
                         Developer
                             │
                             ▼
                  ┌─────────────────────┐
                  │       Minimap       │
                  │ Project Control     │
                  │                     │
                  │ Project / Charter   │
                  │ Agent Team          │
                  │ Mission / Plan      │
                  │ Workstream Scheduler│
                  │ Budget / Policy     │
                  │ Worktree Manager    │
                  │ Event / Review      │
                  └──────────┬──────────┘
                             │
                    顶层 Agent Run 分配
                             │
          ┌──────────────────┼──────────────────┐
          │                  │                  │
          ▼                  ▼                  ▼
    GPT / Codex Run     DeepSeek Run       Claude Run
          │                  │                  │
          ▼                  ▼                  ▼
    Native Subagents   Minimap Runtime     Native Subagents
          │                  │                  │
          ▼                  ▼                  ▼
    Local synthesis    Tool / API loop     Local synthesis
          │                  │                  │
          └──────────────────┼──────────────────┘
                             │
                             ▼
                  ┌─────────────────────┐
                  │ Minimap Synthesis   │
                  │                     │
                  │ Artifact Collection │
                  │ Integration         │
                  │ Build / Test        │
                  │ Review Pack         │
                  └──────────┬──────────┘
                             │
                             ▼
                       Human Acceptance
```

### 4.2 关键原则

-   Astra 的 Subagent 是某个 Agent Run 内部的执行单元，不等于 Minimap
    顶层 Workstream。
-   Minimap 的顶层 Scheduler 管理项目级工作流；底层 Runtime 管理自己的
    Subagent。
-   Minimap 不应要求每个 Runtime 都采用相同的内部实现。
-   一个 Runtime 不支持原生 Subagent 时，可以先以单 Agent
    模式执行；以后再评估由 Minimap 托管的子 Run。
-   原生 Subagent 的能力应通过 Adapter 暴露，而不是散落在业务代码中。

------------------------------------------------------------------------

## 5. 对 Minimap v0.3 核心模块的具体启示

### 5.1 Project 与 Project Charter：建立长期约束来源

Project Charter 应成为所有 Mission 的稳定约束来源，包括：

-   项目目标和范围。
-   技术栈与架构约束。
-   代码规范。
-   安全要求。
-   预算和时间限制。
-   验收标准。

Planner 可以使用 Astra + Ultra 辅助分析，但最终 Project Charter
必须由用户确认。不能让每次 Mission 的 Planner 自行重写长期项目目标。

### 5.2 Agent Profile：模型不是 Agent 的全部

沿用 v0.3 定义：

``` text
Agent = Model + Role + Tools + Workspace + Permissions + Budget + Runtime
```

建议增加或明确以下字段：

-   `provider`
-   `model`
-   `reasoning_level`
-   `executor_type`
-   `supports_native_subagents`
-   `max_concurrent_subagents`
-   `max_subagent_depth`
-   `allowed_tools`
-   `workspace_policy`
-   `permission_policy`
-   `token_budget`
-   `cost_budget`
-   `timeout_policy`
-   `event_capabilities`

其中能力字段应由 Adapter 探测或配置，并在启动 Run
时校验。不要只根据模型名称推断 Runtime 能力。

### 5.3 Provider / Executor Adapter：把能力差异放在适配层

建议将 Adapter 设计成两类：

**CLI Executor Adapter** - 启动本地 Codex CLI 或其他 CLI Agent。 - 注入
Run ID、Mission ID 和 Worktree 路径。 -
管理进程、stdout、stderr、退出码和超时。 - 获取可用的结构化事件。 - 在
Runtime 支持时观察和控制 Subagent。

**API Agent Adapter** - 调用模型或托管 Agent API。 - 管理
Session、流式事件和工具调用。 - 对 API Agent Runtime 提供受限工具。 -
将输出转换成统一 Run Event。 - 记录 Token、费用和调用错误。

建议定义能力声明，而不是假设所有 Adapter 完全等价：

``` json
{
  "native_subagents": true,
  "subagent_model_override": false,
  "subagent_event_stream": true,
  "shared_filesystem": true,
  "supports_interrupt": true,
  "supports_resume": true,
  "supports_mcp": true,
  "supports_function_tools": false
}
```

以上 JSON 只是能力声明示例，具体值必须由对应 Runtime
的官方文档和实际测试确认。

### 5.4 Planner：学习委派质量，不复制主动委派的表象

建议 Planner 的职责为：

1.  读取 Project Charter 和相关项目 Artifact。
2.  分析 Mission 目标、依赖和风险。
3.  识别可以并行的 Workstream。
4.  定义接口契约和文件责任范围。
5.  选择具备相应能力的 Agent Profile。
6.  为每个 Workstream 设置验收条件和预算。
7.  生成结构化 Plan。
8.  等待用户批准。

Astra + Ultra 可以作为 Planner 研究基准，但 Minimap
的计划必须通过服务端确定性校验。

不要把"主动创建更多 Agent"当作 Planner
的优秀表现。高质量规划可能只需要一个 Agent，也可能需要多个 Agent。

### 5.5 Scheduler：实现分层并发预算

建议将并发分成：

-   Project 级总预算。
-   Mission 级总预算。
-   顶层 Workstream 并发数。
-   单个 Agent Run 的 Subagent 并发数。
-   Provider 速率限制和费用预算。

MVP 建议的保守起点：

-   同一 Project 同时只运行一个 Mission。
-   一个 Mission 最多三个顶层 Workstream。
-   单个 Run 默认不主动递归创建第二层 Subagent。
-   原生 Subagent 先用于只读探索、测试分析和审查。
-   写操作必须受到 Worktree 和文件范围约束。
-   总预算耗尽时暂停或请求人工决策。

这些是 Minimap 的建议性治理上限，不是 Astra 或 OpenAI API 的产品限制。

### 5.6 Context Manager：建立可交接的最小充分上下文

建议采用：

``` text
Project Context
      │
      ▼
Mission Context
      │
      ▼
Workstream Context Pack
      │
      ▼
Agent Run / Native Subagent
      │
      ▼
Structured Result + Artifact
      │
      ▼
Project / Mission Memory
```

Context Pack
应包含必要的事实、约束、接口和文件引用，而不是复制全部对话。子 Agent
的中间日志尽量留在其自己的线程或 Runtime 记录中，主 Agent
只接收有用摘要和可验证产物。

### 5.7 Worktree Manager：不要把上下文隔离误认为文件隔离

这是必须特别注意的工程细节。

**独立上下文不代表独立文件系统。**

OpenAI Agents API 的公开文档说明，使用同一个 Environment 时，Coordinator
与 Subagent 共享文件系统；创建 Subagent 不会自动创建另一个 Environment。

因此：

-   每个 Minimap 顶层写入型 Agent Run 仍然必须拥有独立 Git Worktree 和
    branch。
-   同一个 Runtime 内部的 Subagent
    如果共享文件系统，优先执行只读探索、分析和测试设计。
-   如果多个 Subagent
    必须写入，应划分互不重叠的文件范围，并进行契约审查。
-   只有 Runtime 明确支持独立环境时，才能把它作为独立工作区使用。
-   Synthesis 必须在独立 integration worktree 中完成。
-   未验收的 Worktree 不自动删除。

不能因为 Astra 能并行运行 Subagent，就默认这些 Subagent
可以安全地同时修改同一份代码。

### 5.8 Run Supervisor 与 Event Bus：记录真实执行树

建议顶层 Agent Run 保持 v0.3 的实体身份，同时允许其下方存在 Runtime
Subagent 节点。

``` text
Mission
  └── Workstream
        └── Agent Run
              ├── Runtime Subagent A
              ├── Runtime Subagent B
              └── Runtime Subagent C
```

每个子节点至少应能关联：

-   父 Agent / 父 Run。
-   Runtime 提供的子 Agent ID。
-   任务摘要。
-   创建和结束时间。
-   状态。
-   使用的模型（如果可得）。
-   事件来源。
-   结果摘要。
-   Token / 成本（如果可得）。

对于 Runtime
无法暴露的细节，应显示"不可观测"或聚合状态，不能编造一个看似完整的 Agent
运行树。

### 5.9 Synthesis Coordinator：区分模型汇总与工程交付

Astra 的 Root Agent 可以汇总子 Agent 的回答，但 Minimap
的最终交付必须增加工程验证：

1.  收集每个 Run 的 Artifact 和变更。
2.  检查 Workstream 的完成条件。
3.  检查文件范围与 Git 状态。
4.  按依赖顺序集成。
5.  运行构建和测试。
6.  检查跨模块接口和引用。
7.  生成 Review Pack。
8.  等待用户接受或要求返工。

Agent 汇总结果只能作为输入，不能代替确定性验证。

------------------------------------------------------------------------

## 6. Minimap MVP 的推荐实现策略

不建议在 v0.3 首版同时实现"跨 Provider 顶层编排 + 完整原生 Subagent
观测 + 自建递归 Agent Runtime + 自动集成"。这会让系统复杂度过早失控。

建议采用以下策略。

### 6.1 MVP 的范围

  能力                             MVP 建议
  -------------------------------- ------------------------------
  Project / Project Charter        实现
  Agent Profile                    实现
  至少两个 Provider                实现
  一个 Planner                     实现
  结构化 Mission Plan              实现
  最多三个顶层 Workstream          实现
  每个写 Run 独立 Worktree         强制
  真实 Run Event / SSE             实现
  原生 Subagent                    通过 Adapter 可选接入
  子 Agent 详细可视化              先支持可获得的事件与聚合状态
  递归 Subagent                    MVP 禁止或严格限制
  确定性 Synthesis                 实现
  Review Pack / Human Acceptance   实现

### 6.2 推荐的执行策略

**第一步：Planner**

使用一个 Planner 分析 Mission，生成结构化 Plan。必要时可以使用 Astra +
Ultra 内部的只读 Subagent 辅助探索，但不让内部 Agent
直接改动项目主工作区。

**第二步：Plan Validator**

Minimap 服务端检查： - 依赖图无环。 - 所有 Workstream 都有负责人。 -
写入范围不冲突。 - 所有任务有验收条件。 - Agent 具备需要的工具和权限。 -
总预算未超限。

**第三步：Top-level Agent Runs**

Scheduler 为每个 Workstream 分配 Agent Profile，创建独立
Worktree，启动对应 CLI 或 API Runtime。

**第四步：Runtime 内部委派**

如果某个 Runtime 支持原生
Subagent，允许它在自己的预算内处理适合并行的局部工作。默认优先只读探索、日志分析、测试设计和
Review。

**第五步：Synthesis**

Minimap 收集顶层 Run
的最终产物，执行确定性集成和验证。需要语义判断时才启动有限范围 Synthesis
Agent。

**第六步：Human Acceptance**

用户查看 Review
Pack，决定接受、拒绝或要求返工。未经授权，不自动合并主分支或发布。

### 6.3 不支持原生 Subagent 的 Runtime 如何处理

不要为了统一界面而强迫所有 Provider 模拟相同功能。

可以采用三种模式：

1.  `native`：Runtime 原生支持 Subagent，由 Runtime 自己管理内部委派。
2.  `single_agent`：Runtime 不支持或当前任务不需要 Subagent，单 Agent
    完成 Workstream。
3.  `managed_children`：未来由 Minimap 创建多个独立子 Run
    来模拟局部委派，必须拥有明确预算、上下文和工作区隔离。

MVP
优先实现前两种。第三种在真实需求出现后再开发，避免过早建立两套重复的内部编排机制。

------------------------------------------------------------------------

## 7. 技术研究与验证计划

研究必须采用可重复实验，而不是仅凭一次演示判断 Astra 的内部机制。

### 7.1 实验原则

-   使用测试仓库或可恢复的独立分支。
-   每次实验记录模型、智能级别、Runtime、工具和环境配置。
-   记录输入任务、预期结果和实际产物。
-   只记录可观察的事件、工具调用和结果，不推测隐藏思维链。
-   对照单 Agent 与 Multi-agent 的表现。
-   相同任务至少重复数次，避免单次结果偶然性。
-   对 API Beta 能力记录文档版本和实验日期。

### 7.2 推荐实验矩阵

  -----------------------------------------------------------------------------------------
  实验              任务类型               主要观察点                     对 Minimap 的影响
  ----------------- ---------------------- ------------------------------ -----------------
  E1                大型代码库只读探索     任务拆解、并行搜索、结果汇总   Planner / Context
                                                                          Pack

  E2                多份文档并行分析       上下文隔离、摘要质量           Context Manager

  E3                前后端独立实现         接口契约、文件冲突、并行边界   Workstream /
                                                                          Worktree

  E4                多 Agent 编写测试      测试覆盖、重复工作、结果归并   Review /
                                                                          Synthesis

  E5                子 Agent 发现相互矛盾  Root 协调、追加任务、冲突处理  Agent
                                                                          Communication

  E6                子 Agent 失败或超时    等待、中断、重试和恢复         Run Supervisor

  E7                大量日志和工具输出     主上下文是否保持聚焦           Context Manager

  E8                不同模型承担不同角色   模型选择和跨 Provider 交接     Agent Profile /
                                                                          Adapter

  E9                任务过小或强依赖       多 Agent 是否反而增加成本      Planner /
                                                                          Scheduler
  -----------------------------------------------------------------------------------------

### 7.3 必须建立单 Agent 对照组

每个典型任务至少比较：

-   A 组：一个 Agent 完成全部工作。
-   B 组：GPT-6.3 Astra + Ultra 使用原生 Subagent。
-   C 组：Minimap 组织多个顶层 Agent Run。
-   D 组（可选）：Minimap 顶层 Agent Run 内再使用原生 Subagent。

记录指标：

  指标                  说明
  --------------------- ---------------------------------------
  Final Quality         最终结果是否满足验收条件
  Wall-clock Time       从开始到可验收结果的总时间
  Total Tokens          所有主 Agent 和子 Agent 的 Token 总量
  API Cost              所有模型与工具的实际费用
  Human Interventions   人工需要介入的次数
  Retry Count           失败和重试次数
  Conflict Count        文件、接口和集成冲突数量
  Test Pass Rate        构建和测试通过情况
  Trace Completeness    执行过程能否被可靠追溯
  Recovery Success      中断、重启后能否正确恢复

最终判断标准不是"多 Agent
是否运行成功"，而是它是否在质量、时间或人工负担上创造了足以抵消额外成本的收益。

### 7.4 推荐实验提示词

可在 GPT-6.3 Astra + Ultra 的 Codex 环境中执行：

``` text
请对当前代码库执行一次可观察的多 Agent 协作实验。

目标：评估你如何拆解任务、选择并行工作、隔离上下文、委派 Subagent、汇总结果和处理失败。

约束：
1. 第一阶段只读，不修改任何文件。
2. 先识别可以独立完成的子任务及其依赖。
3. 仅对确实能并行的部分创建 Subagent。
4. 每个 Subagent 必须有明确的问题、输入范围和预期输出。
5. 等待必要结果，合并重复发现，并指出冲突。
6. 不输出或要求隐藏思维链，只汇报可观察的任务分工、事件、工具行为和结果。
7. 最后提供结构化报告：任务拆解、Agent 职责、上下文交接方式、可观察事件、结果汇总、失败处理、成本与局限。
8. 不要将推测的内部实现描述成已确认事实。
```

------------------------------------------------------------------------

## 8. 分阶段开发路线

### Phase 0：技术研究与能力审计

目标：先理解 Runtime 能做什么，再决定 Minimap 自己需要实现什么。

工作： - 阅读官方 Subagents、Responses Multi-agent 和 Agents API
文档。 - 在 Codex 中运行只读和有限写入实验。 - 记录可见的 Subagent
事件、线程、工具和环境行为。 - 审计当前 Minimap Provider
Adapter、Worker、MCP、Run Event 和 Worktree 能力。 - 形成 Runtime
Capability Matrix。

交付： - Astra / Codex Subagent 研究报告。 - Adapter 能力矩阵。 - 现有
Minimap 模块保留、改造、新增清单。 - 关键架构决策记录（ADR）。

### Phase 1：单 Runtime Subagent 接入

目标：证明 Minimap 能启动一个顶层 Agent Run，并正确观测其内部 Subagent。

工作： - 选择一个最容易验证的 OpenAI / Codex Runtime 接入方式。 - 统一
Run ID 和 Runtime Session ID。 - 处理 Subagent
创建、消息、等待、完成和失败事件。 - 在 UI 中展示可观测的子 Agent
活动。 - 记录总 Token、费用和耗时（仅在 Runtime 能提供时）。

交付： - 一个可运行的 Agent Run。 - 可追踪的 Subagent 事件。 - 不虚构的
Agent 状态展示。

### Phase 2：项目级多 Workstream

目标：在 Minimap 层面并行管理多个顶层 Agent Run。

工作： - Planner 输出结构化 Mission Plan。 - Plan Validator
检查依赖和写入范围。 - Scheduler 分配 Agent Profile。 - Worktree Manager
为每个写 Run 创建独立工作区。 - 每个 Run 有独立预算、日志和生命周期。

交付： - 一个 Mission。 - 最多三个顶层 Workstream。 - 至少两个
Provider。 - 真实并行执行。

### Phase 3：分层预算与上下文交接

目标：防止顶层 Agent 和内部 Subagent 叠加后失控。

工作： - Project / Mission / Run / Subagent 分层预算。 - Subagent
最大并发数和深度限制。 - Context Pack 生成与版本化。 - 结构化 Result
Handoff。 - 取消、超时、重试和孤儿进程清理。

交付： - 可解释的资源使用情况。 - 可恢复的 Run 状态。 - 有界的 Agent
树。

### Phase 4：Synthesis、Review 与真实项目验证

目标：证明 Minimap 能把多个 Runtime 的工作转化为可验收交付。

工作： - Artifact Collection。 - Integration Worktree。 -
确定性合并与冲突检测。 - 构建、测试和引用检查。 - Review Pack。 -
人工接受、拒绝和返工。

交付： - 一次真实项目 Mission 的完整交付闭环。 - 与单 Agent
的对照评估。 - 关键失败场景的恢复记录。

------------------------------------------------------------------------

## 9. 风险与需要避免的设计错误

### 9.1 不要把 Ultra 的主动委派等同于项目级管理

Ultra 能够主动判断适合并行的任务，不代表它自动拥有 Minimap 的 Project
Charter、跨 Mission 状态、跨 Provider 预算、Git Worktree、Review
和最终验收能力。

### 9.2 不要重复实现成熟 Runtime 已有的内部能力

如果 Codex Runtime 已经负责 Subagent 创建、线程、消息和局部汇总，Minimap
应优先接入这些能力。只有在跨 Provider 统一管理确实需要时，才实现托管子
Run。

### 9.3 不要把 Subagent 的独立上下文误认为独立工作区

上下文隔离解决信息污染；Worktree
隔离解决文件写入冲突。两者是不同问题，必须分别设计。

### 9.4 不要让 Agent 数量无限增长

递归委派可能迅速放大
Token、费用、进程和协调成本。必须设置总预算、最大并发、最大深度和停止条件。

### 9.5 不要把模型汇总当作最终交付

Agent 汇总不是测试，Git 合并不是验收，Agent
自述不是证据。最终交付必须经过真实构建、测试、Review 和人工确认。

### 9.6 不要把不可见的内部机制当作已知事实

OpenAI
公开文档描述的是可用能力、接口和部分行为，不等于公开了全部模型内部调度算法。Minimap
的技术研究必须标记： - 官方确认。 - 实验观察。 - 工程推断。 - 尚未验证。

### 9.7 不要让研究范围拖垮 Coin Circle 与求职计划

Minimap v0.3
的方向已经确定，但研究和实现可以分阶段。先验证一个真实闭环，再扩大并发、模型和多模态能力。不要因为
Astra 展示了更多能力，就无限扩大 Minimap 的 MVP。

------------------------------------------------------------------------

## 10. 建议形成的架构原则

建议将以下原则加入 Minimap 的后续 ADR 和 Agent 开发指令：

1.  **Runtime-aware, Provider-agnostic：** Minimap 了解不同 Runtime
    的能力差异，但不锁定单一 Provider。
2.  **Project-level Control：** Minimap
    负责项目级目标、计划、预算、权限、工作区和交付治理。
3.  **Native-first Delegation：** Runtime 有成熟 Subagent
    能力时优先复用；没有时先退化为单 Agent。
4.  **Bounded Orchestration：** 所有层级的 Agent
    数量、并发、深度、时间和成本都必须有边界。
5.  **Context Isolation ≠ Workspace Isolation：**
    上下文与文件系统隔离必须分别处理。
6.  **Observable by Evidence：**
    运行状态必须来自真实事件、进程、Git、测试或 Artifact。
7.  **Deterministic before Agentic：**
    能用确定性代码完成的校验、状态转换和集成，不交给模型自由决定。
8.  **Human owns the final decision：**
    计划、越权、重大冲突和最终交付由项目负责人决策。
9.  **Measure against Single-Agent Baseline：** 多 Agent
    必须证明其价值大于额外协调和成本。
10. **Do not clone the Runtime：** Minimap 应成为跨 Runtime
    的项目控制平面，而不是另一个不成熟的 Agent Harness。

------------------------------------------------------------------------

## 11. 结论

GPT-6.3 Astra + Ultra 应当成为 Minimap v0.3
当前阶段最重要的技术研究对象之一，因为它展示了成熟模型和 Agent Runtime
如何进行任务委派、上下文隔离、并行执行和结果汇总。

但 Minimap 的目标并不是制造一个更大的 Astra，也不是把 Astra 的 Subagent
界面重新包装一次。

Minimap 应当：

-   向 Astra 学习局部任务拆解和执行级协作。
-   向 Codex Harness 学习工具、会话、上下文和进程执行管理。
-   通过 Adapter 接入原生 Subagent 能力。
-   在项目级管理跨 Provider Agent
    Team、Mission、Workstream、Worktree、预算和事件。
-   通过确定性 Synthesis、构建、测试和 Review Pack 保证交付质量。
-   将最终决定权保留给开发者。

**最终原则：Minimap 管理项目级协作，Agent Runtime
管理执行级协作。Minimap 既要理解底层 Agent 如何工作，也不能依赖任何单一
Agent Runtime 来管理整个项目。**

这才是 Minimap v0.3 应该从 GPT-6.3 Astra + Ultra 的多 Agent
能力中学习，并转化为自身工程竞争力的方向。

------------------------------------------------------------------------

## 12. 官方技术参考

以下资料用于确认公开能力与 API 行为。Multi-agent / Agents API
部分功能处于 Beta，正式实现前应再次检查当前文档、SDK 版本和可用模型。

1.  **OpenAI：Subagents（ChatGPT 与 Codex）**\
    https://learn.chatgpt.com/docs/agent-configuration/subagents\
    用于研究 Ultra 主动委派、Codex Subagent
    Thread、上下文隔离、模型和推理强度配置。

2.  **OpenAI API：Responses Multi-agent**\
    https://developers.openai.com/api/docs/guides/responses-multi-agent\
    用于研究 Root / Subagent、协作原语、并发限制、事件与结果汇总。

3.  **OpenAI API：Agents API Overview**\
    https://developers.openai.com/api/docs/guides/agents-api/overview\
    用于研究托管 Codex
    Harness、Session、Environment、事件流、上下文压缩和恢复。

4.  **OpenAI API：Agents API Multi-agent**\
    https://developers.openai.com/api/docs/guides/agents-api/multi-agent\
    用于研究 Agent Session 中的
    Subagent、环境共享、工具继承、模型配置和事件观测。

5.  **OpenAI API：GPT-6.3 Astra Model**\
    https://developers.openai.com/api/docs/models/gpt-6.3-astra\
    用于核对模型标识、模型能力和 API 参数。

------------------------------------------------------------------------

## 附录 A：每次技术研究的记录模板

``` markdown
# Astra / Codex Multi-agent Research Log

- 日期：
- 模型：
- 智能级别 / reasoning effort：
- 产品表面：ChatGPT / Codex Desktop / Codex CLI / Responses API / Agents API
- Runtime / SDK 版本：
- 工具与权限：
- 工作区配置：

## 1. 实验目标

## 2. 输入任务

## 3. 观察到的 Agent 分工

## 4. 可观察的事件与生命周期

## 5. 上下文与信息交接

## 6. 工具和文件系统行为

## 7. 汇总结果与验证

## 8. 耗时、Token 与成本

## 9. 失败、重试和人工介入

## 10. 官方确认的事实

## 11. 实验观察

## 12. 工程推断（未确认）

## 13. 对 Minimap 的设计启示

## 14. 是否需要新增或修改 ADR
```

## 附录 B：交给 Minimap Codex CLI 的研究任务

``` text
请阅读以下文档：

1. minimap-v0.3-product-development-design.md
2. 本文档：Minimap v0.3 Astra Ultra 技术研究与开发建议

当前任务不是立即大规模重构或新增功能，而是进行技术研究和架构审计。

请完成：

1. 检查当前 Minimap 的 Provider Adapter、CLI Executor、API Agent Runtime、Worker、MCP、Run Event、Context Pack、Worktree Manager 和 Synthesis 实现。
2. 将现有实现与本文提出的 Agent Runtime / Project Control Plane 双层架构进行对照。
3. 识别哪些模块已经具备复用条件，哪些需要调整，哪些尚不存在。
4. 特别检查当前系统是否把顶层 Workstream 与 Runtime Subagent 混为一谈。
5. 检查是否存在上下文隔离但文件系统共享、多个 Agent 写入同一工作区、子 Agent 无预算或事件不可追踪等风险。
6. 形成“保留 / 改造 / 新增 / 暂缓”四类技术迁移清单。
7. 为关键技术决策提出 ADR 草案，并明确证据来源与未验证假设。

约束：

- 以 Minimap v0.3 产品设计文档为产品方向基线。
- 不要擅自改变 Project → Mission → Workstream → Agent Run 的核心层级。
- 不要为了模仿 Astra 而复制其内部 Runtime。
- 不要假设所有 Provider 都支持相同的 Subagent 能力。
- 不要把推测的 OpenAI 内部机制写成事实。
- 本轮只做审计、研究和方案，不执行破坏性迁移。
- 未经明确授权，不执行 Git Commit、Git Push 或删除旧模块。

最后输出：
- 当前架构审计报告。
- Runtime Capability Matrix。
- 技术迁移清单。
- 风险清单。
- 推荐实施顺序。
- 需要项目负责人决策的事项。
```
