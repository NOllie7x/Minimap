# Minimap：多 Agent Mission 控制台

> 文档目的：重新定义 Minimap 的产品定位、核心工作流、MVP 边界与实施方向。  
> 文档状态：产品方向草案，适用于后续产品设计与架构拆分。  
> 日期：2026-12-14

> v0.3 前端已于 2026-12-26 确定[正式设计基线](design/v0.3/README.md)。本文为早期定位草案，首页、导航及交互以八页原稿和对应规范为准。

## 1. 一句话定位

**Minimap 是一个运行在本机的多 Agent Mission 控制台。开发者给出最终目标，多个 Agent 共同规划、拆分并并行执行工作，开发者在一个实时看板中掌握每个 Agent 的职责、进度、阻塞和产物，并完成最终验收。**

Minimap 不是通用任务管理工具，也不是单个 Codex 会话的额外包装层。

## 2. 为什么需要重新定位

### 2.1 单 Agent 任务模式没有足够的产品价值

如果开发者只需要一个 Codex Agent 完成一个明确任务，直接使用 Codex CLI、IDE Agent 或终端已经足够自然。把同一个任务再录入 Minimap，反而增加了：

- 重复输入目标。
- 额外的页面切换。
- 手动领取或启动 Worker 的操作。
- 任务状态与真实开发工作之间的同步成本。

因此，传统任务看板中的创建、分配、优先级和统计并不构成开发者持续打开 Minimap 的核心原因。

### 2.2 Task 不应该是产品的主对象

当前实现以 Task 为核心，一个任务对应一个负责人、一个租约和一个执行器。这适合作为底层执行原语，但不适合表达以下真实需求：

> “让 Agent A、Agent B、Agent C 一起完成这个目标。先共同拆分工作，各自完成所属部分，最后汇总成一个完整结果。”

这类需求的核心不是“把一个任务分配给某个人”，而是：

- 一个最终目标。
- 多个 Agent 的协作计划。
- 多个可并行的子工作流。
- 共享的接口、上下文与产物。
- 依赖、冲突和等待关系。
- 最终汇总与人工验收。

因此，Minimap 需要引入 Mission 层，而不应继续扩展通用任务看板。

## 3. 新定位

### 3.1 产品类别

**本机多 Agent Mission 控制台。**

### 3.2 核心用户任务

开发者需要一个能够：

1. 描述最终目标。
2. 选择多个 Agent 参与。
3. 让 Agent 制定结构化执行计划。
4. 将计划转换为可独立执行的工作流。
5. 并行启动多个 Codex Executor。
6. 实时观察每个 Agent 正在做什么。
7. 处理 Agent 之间的依赖和人工决策。
8. 汇总代码与产物。
9. 审阅最终结果并交付。

的控制台。

### 3.3 最核心的价值主张

> **单个任务去终端；多个 Agent 协同工作时打开 Minimap。**

Minimap 提供的不是“更多任务管理功能”，而是单个 Agent 会话无法提供的协作能力：

- 任务拆分。
- 角色分工。
- 并行执行。
- 工作区隔离。
- 实时可观察性。
- 依赖协调。
- 产物汇总。
- 人类决策与验收。

## 4. 目标用户与典型场景

### 4.1 目标用户

- 同时编排多个本地 Codex Agent 的个人开发者。
- 需要让多个 Agent 分工完成复杂模块的开发者。
- 希望比较多个方案或并行验证多个实现的开发者。
- 希望在 Agent 自动执行过程中保留最终控制权的人。

### 4.2 适合 Mission Mode 的场景

- 前后端接口和页面同时开发。
- 多个独立模块可以并行实现。
- 实现、测试和安全审查分为不同 Agent。
- 同一需求生成多个方案，再由 Agent 或人比较。
- 大任务需要多个工作流并行推进，但最终必须统一验收。

### 4.3 不适合的场景

- 修改一个函数。
- 修复一个明确的小 Bug。
- 单文件重构。
- 只需要一个 Codex 会话就能完成的短任务。
- 无法拆分且必须严格串行执行的微小工作。

这些任务应该直接回到终端或 IDE，而不是进入 Minimap。

## 5. 核心概念

| 概念 | 定义 | 是否面向用户 |
| --- | --- | --- |
| Mission | 一个需要多个 Agent 协作完成的最终目标 | 是，核心对象 |
| Mission Plan | Agent 提交并由系统校验的结构化计划 | 是 |
| Workstream / Task | Mission 中可独立分配、执行和验收的工作单元 | 是，但属于 Mission 内部 |
| Agent Profile | Agent 的名称、Executor、模型、能力和权限配置 | 是 |
| Agent Run | 某个 Agent 对某个工作单元的一次实际执行实例 | 是 |
| Run Event | 可观察的结构化执行事件 | 是，用于实时看板 |
| Artifact | 计划、补丁、接口约定、测试报告、交接摘要等产物 | 是 |
| Human Decision | Agent 无法继续时请求人工确认的事项 | 是 |
| Lease | Worker 对执行权的临时占用 | 否，属于底层机制 |
| Context Pack | 面向接手者或执行器的可恢复上下文 | 是，可通过摘要展示 |

### 5.1 产品主对象

```text
Mission
  ├── Mission Plan
  ├── Agent A Run
  │     ├── Task / Workstream
  │     ├── Run Events
  │     └── Artifacts
  ├── Agent B Run
  ├── Agent C Run
  ├── Human Decisions
  └── Synthesis Run
        ├── Merged Changes
        ├── Test Results
        └── Final Review
```

Task 仍然存在，但它不再是用户首先看到或首先创建的对象。

## 6. Mission 工作流

### 6.1 创建 Mission

开发者输入最终目标，选择参与的 Agent。

示例：

> “实现安全的用户登录流程。Agent A 负责后端认证，Agent B 负责前端页面，Agent C 负责测试和安全审查。完成后统一汇总并运行全部测试。”

系统需要将自然语言转换为一组明确的 Mission 参数：

- 最终目标。
- 验收条件。
- 参与 Agent。
- 目标仓库或工作区。
- 允许修改的文件范围。
- 是否允许创建 Git worktree。
- 是否需要计划审批。
- 超时、成本和并发上限。

### 6.2 共同规划

Agent 首先进行分析和分工，形成结构化 Mission Plan。

计划至少应包含：

- 子任务列表。
- 每个子任务的 Agent 负责人。
- 子任务依赖关系。
- 预期修改的文件或模块。
- 接口和共享约定。
- 验收条件。
- 并行与串行边界。
- 汇总和测试方案。

不建议只保存一段自然语言计划。计划应是可校验的数据结构，由服务端验证后创建实际工作流。

### 6.3 计划确认

根据 Mission 配置，可以：

- 自动执行。
- 等待人工批准计划。
- 只等待高风险子任务批准。

计划页面需要让开发者快速看到：

- 谁做什么。
- 哪些工作可以并行。
- 哪些文件可能冲突。
- 最终如何合并。

### 6.4 并行执行

系统为每个 Agent Run 启动独立 Codex Executor。

推荐执行方式：

```text
Mission
  ├── Agent A → worktree A / branch A → Codex Executor A
  ├── Agent B → worktree B / branch B → Codex Executor B
  └── Agent C → worktree C / branch C → Codex Executor C
```

每个 Agent Run 需要独立保存：

- Agent 身份。
- Executor 类型。
- 工作区。
- Git branch / worktree。
- 当前子任务。
- 租约与心跳。
- 标准输出摘要。
- 结构化执行事件。
- 代码与文档产物。
- 测试结果。

### 6.5 Agent 协作

Agent 之间的协作应以可追踪产物为主，而不是只依赖不可观察的长对话。

共享内容可以包括：

- 接口约定。
- 数据结构。
- 文件所有权。
- 检查点。
- 阻塞问题。
- 需要人工决策的请求。
- 已完成工作的交接摘要。

Agent 不应在未经控制的情况下无限创建新 Agent 或新进程。Mission 的并发度、权限和生命周期由控制平面管理。

### 6.6 汇总

所有必要工作流完成后，进入 Synthesis Run：

1. 收集各 Agent 的补丁与产物。
2. 检查文件冲突和接口不一致。
3. 合并到统一候选结果。
4. 运行完整测试。
5. 生成最终摘要。
6. 请求人工审阅。

汇总不能简单拼接所有 Agent 的输出。它需要处理：

- Git 冲突。
- 接口字段差异。
- 重复实现。
- 测试覆盖缺失。
- 安全或权限问题。

### 6.7 人工验收

开发者最终看到：

- Mission 目标。
- 计划与实际执行差异。
- 每个 Agent 的完成情况。
- 修改文件列表。
- 测试结果。
- 未解决风险和人工决策记录。
- 最终 diff。

开发者可以：

- 接受结果。
- 要求某个 Agent 继续修改。
- 重新拆分计划。
- 取消 Mission。
- 拒绝合并。

## 7. Mission 状态模型

建议 Mission 至少包含以下状态：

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

可能的终止状态：

- failed
- cancelled
- rejected

状态必须由服务端统一管理，Agent 只能提交事实和请求，不能绕过权限直接修改最终状态。

## 8. 实时看板设计

### 8.1 首屏需要回答的问题

打开 Mission 后，开发者应在数秒内知道：

1. Mission 是否正常推进。
2. 哪些 Agent 正在工作。
3. 每个 Agent 正在完成哪一部分。
4. 是否有 Agent 阻塞或等待人工。
5. 是否出现文件冲突或测试失败。
6. 最终结果还需要哪些步骤。

### 8.2 推荐信息架构

#### Mission 顶部

- Mission 目标。
- 当前状态。
- 参与 Agent。
- 总体进度。
- 当前耗时。
- 停止、重试、继续等控制。

#### Agent Swimlanes

每个 Agent 一条泳道：

```text
Agent A · 后端认证
状态：执行中
当前任务：实现登录与令牌刷新接口
当前动作：运行认证测试
心跳：8 秒前
工作区：worktrees/auth-api
分支：agent-a/auth-api
最近产物：auth-contract.md
```

#### 计划与依赖图

展示：

- 子任务。
- 负责人。
- 依赖关系。
- 并进行列。
- 汇总节点。

#### 实时事件流

显示结构化事件：

- 开始分析。
- 计划已提交。
- 开始修改某模块。
- 运行测试。
- 测试失败。
- 请求接口确认。
- 等待依赖。
- 检查点已保存。
- 产物已提交。

#### 人工决策队列

聚合所有 Agent 的问题、决策请求和风险提示。

#### 产物与验收

- 代码补丁。
- 文档。
- 测试报告。
- 合并结果。
- 最终 diff。

### 8.3 不要展示完整思维链

“实时看到 Agent 在做什么”应理解为可审计的工作状态，而不是暴露模型的内部推理全文。

适合展示：

- 当前动作。
- 已读取和修改的模块。
- 工具调用摘要。
- 测试结果。
- 阻塞原因。
- 结构化决策。

不适合作为产品能力展示：

- 长篇内部推理。
- 无法验证的自我解释。
- 与最终代码无关的对话噪声。

## 9. 与当前实现的关系

### 9.1 可以复用的部分

- 任务与活动记录。
- Worker 任务领取。
- 持久化租约。
- Worker 心跳。
- 超时与失败回写。
- Context Pack。
- MCP 工具接口。
- 收件箱与 Peer Ask。
- 项目权限和人工确认。
- 当前奶油黄 / 深绿色的视觉体系。

### 9.2 当前缺失的核心能力

当前系统仍然是“一个 Task 对应一个租约和一个 Executor”，尚不具备：

- Mission 实体。
- 多个 Agent Run 的父子关系。
- Agent Profile。
- 结构化 Mission Plan。
- 多个子任务的并行分派。
- 多依赖 fan-out / fan-in。
- 每个 Run 的独立 worktree。
- 实时事件流。
- Artifact 管理。
- 自动合并与冲突处理。
- 汇总 Run。

因此，新定位需要新增业务能力，而不是只修改前端页面。

## 10. 建议的系统架构

```text
Developer
   │
   ▼
Minimap Web Console
   │
   ▼
Mission Control Plane
   ├── Mission Manager
   ├── Plan Validator
   ├── Scheduler / Dispatcher
   ├── Human Decision Queue
   ├── Event Stream
   └── Synthesis Coordinator
          │
          ├── Worker A → Codex Executor A → Worktree A
          ├── Worker B → Codex Executor B → Worktree B
          └── Worker C → Codex Executor C → Worktree C
                         │
                         ▼
                   MCP / Context / Artifacts
```

### 10.1 控制平面与执行平面

控制平面负责：

- Mission 状态。
- 计划和权限。
- 并发与调度。
- 依赖关系。
- 人工决策。
- 事件和产物。

执行平面负责：

- 启动 Codex Executor。
- 修改代码。
- 运行测试。
- 写检查点。
- 提交 Run Event 和 Artifact。

Agent 可以在自己的子任务范围内自主行动，但不能绕过控制平面创建无限并行任务。

## 11. 建议的数据模型

### 11.1 Mission

- id
- title
- goal
- acceptance_criteria
- state
- lead_agent_id
- workspace_root
- concurrency_limit
- created_at
- updated_at

### 11.2 Agent Profile

- id
- name
- executor_type
- executor_command
- model
- role_description
- capabilities
- permission_scope
- enabled

### 11.3 Agent Run

- id
- mission_id
- agent_id
- task_id
- state
- workspace
- branch
- lease_owner
- heartbeat_at
- started_at
- finished_at
- result_summary

### 11.4 Mission Plan

- id
- mission_id
- version
- status
- plan_json
- validation_result
- approved_by
- approved_at

### 11.5 Run Event

- id
- run_id
- event_type
- summary
- payload
- created_at

### 11.6 Artifact

- id
- mission_id
- run_id
- artifact_type
- path
- checksum
- metadata
- created_at

### 11.7 任务关系

现有单项 `blocked_by` 不足以表达“一个汇总任务等待三个子任务全部完成”。

需要增加：

- 任务到 Mission 的关联。
- 多前置依赖。
- join / fan-in 语义。
- 可选的任务分组和文件所有权。

## 12. 建议的 API 与事件

### 12.1 Mission API

- `POST /api/v1/missions`
- `GET /api/v1/missions`
- `GET /api/v1/missions/{id}`
- `POST /api/v1/missions/{id}/plan`
- `POST /api/v1/missions/{id}/approve-plan`
- `POST /api/v1/missions/{id}/start`
- `POST /api/v1/missions/{id}/cancel`
- `POST /api/v1/missions/{id}/synthesize`
- `POST /api/v1/missions/{id}/accept`

### 12.2 Run API

- `GET /api/v1/missions/{id}/runs`
- `GET /api/v1/runs/{id}`
- `POST /api/v1/runs/{id}/cancel`
- `POST /api/v1/runs/{id}/retry`
- `POST /api/v1/runs/{id}/events`
- `POST /api/v1/runs/{id}/artifacts`

### 12.3 实时事件

建议使用 SSE：

- `GET /api/v1/missions/{id}/events/stream`

首版不需要 WebSocket 的双向通信，SSE 足以满足实时看板需求。

事件示例：

```json
{
  "type": "run.progress",
  "mission_id": "mission_123",
  "run_id": "run_a",
  "agent": "agent-a",
  "summary": "正在运行认证接口测试",
  "task": "AUTH-11",
  "created_at": "2026-12-14T08:30:00Z"
}
```

## 13. MVP 建议

MVP 应验证多 Agent 协作是否真的优于单 Agent，而不是一次实现完整自治平台。

### 13.1 MVP 范围

建议只支持：

- 一个 Mission 最多 3 个 Agent。
- 固定 Executor 类型：Codex。
- 一次 Planning Run。
- 结构化计划。
- 最多 3 个并行工作流。
- 每个工作流使用独立 Git worktree 和 branch。
- 一个人工计划审批节点。
- SSE 实时事件流。
- 一次 Synthesis Run。
- 完整测试。
- 人工最终验收。

### 13.2 MVP 暂不包含

- Agent 市场。
- 自定义 Agent 人格市场。
- 无限自主循环。
- 公网多租户。
- 自动部署。
- 自动无审阅合并主分支。
- 复杂的长期 Agent 记忆。
- 不受限制的 Agent 间相互调用。
- 展示完整模型思维链。

### 13.3 MVP 成功标准

在 3 到 5 个真实、可拆分的开发任务上比较：

```text
单 Codex Agent
vs
Minimap 三 Agent Mission
```

重点观察：

- 最终结果质量。
- 完整测试通过率。
- 总耗时。
- 人工介入次数。
- Git 冲突数量。
- Token 与执行成本。
- 结果返工次数。
- 开发者是否愿意再次使用 Mission Mode。

如果三 Agent Mission 不能在质量、并行效率或过程可控性上明显胜出，就不应继续增加复杂功能。

## 14. 风险与设计约束

### 14.1 并发修改冲突

多个 Agent 不能直接在同一个工作目录并发修改。首版应强制每个 Run 使用独立 worktree。

### 14.2 汇总复杂度

最终汇总本身可能需要一个独立 Agent Run，并且必须有完整测试和人工审阅。

### 14.3 成本与收益不匹配

多 Agent 会比单 Agent 消耗更多时间、Token 和协调成本。只对可拆分、可并行、结果验收清晰的 Mission 开放。

### 14.4 过度自治

Agent 可以提出计划，但不能无限制创建新 Mission、Agent 或子进程。控制平面必须限制：

- 并发数。
- 总运行时间。
- 预算。
- 文件权限。
- 允许执行的命令。
- 是否允许合并。

### 14.5 可观察性不等于思维链

实时面板应展示工作事实和结构化进度，不应把长篇内部推理作为核心产品内容。

### 14.6 身份与权限

每个 Agent Run 使用独立 Actor 身份，并继承最小必要权限。不能因为多个 Agent 属于同一个 Mission，就默认它们拥有整个仓库的无限制写权限。

## 15. 对当前界面的影响

### 15.1 首次访问

首次访问应解释：

- Minimap 为什么存在。
- 单 Agent 为什么不需要 Minimap。
- 多 Agent Mission 如何协作。
- 一个 Mission 从目标到交付的完整过程。

不再把“通用任务看板”作为第一卖点。

### 15.2 回访首页

回访首页应优先显示：

- 进行中的 Mission。
- 各 Mission 当前的 Agent Run。
- 需要人工决策的事项。
- 阻塞和冲突。
- 正在汇总或等待验收的 Mission。

不再优先显示通用任务数量、优先级和项目统计。

### 15.3 任务页面

Task 页面降级为 Mission 内部工作单元视图，主要用于：

- 查看拆分结果。
- 检查负责人。
- 查看依赖。
- 查看 Context Pack。
- 定位失败和阻塞。

### 15.4 Agent 卡片

当前页面中的 Agent 卡片后续应绑定真实 Agent Run：

- 真实名称。
- 真实角色。
- 当前子任务。
- 当前动作。
- 心跳。
- 工作区与分支。
- 最近产物。

没有真实 Run 时，应明确标记为示意，而不是伪装成实时 Agent。

## 16. 产品原则

1. **Mission 是产品主对象。**
2. **Task 是 Mission 的内部执行单元。**
3. **单个任务回到终端，多 Agent 协作再打开 Minimap。**
4. **Agent 需要真实身份、运行实例和可追溯产物。**
5. **协作依赖结构化计划和共享产物，不只依赖聊天。**
6. **每个并行 Agent 使用隔离工作区。**
7. **控制平面负责权限、并发、状态和恢复。**
8. **实时看板展示可验证的工作进展，不展示不可验证的思维链。**
9. **人类保留计划、风险和最终合并的决定权。**
10. **先用真实任务证明多 Agent 比单 Agent 更有价值。**

## 17. 最终产品叙事

Minimap 不应该被描述为：

> 一个带 AI Agent 的任务看板。

更准确的产品叙事是：

> **给一个目标，Minimap 组织多个 Agent 共同完成。它们先计划、再分工、并行执行，把进展和问题实时呈现在一张控制台上，最后由你验收完整结果。**

Minimap 的核心价值不是“管理一个 Agent”，而是：

> **让多个 Agent 的协作过程可见、可控、可恢复，并能汇聚成一个真正可交付的结果。**
