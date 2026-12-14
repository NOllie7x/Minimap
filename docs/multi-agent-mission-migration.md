# Minimap 多 Agent Mission 技术迁移清单

> 文档目的：逐项对照旧 Minimap 架构与新定位，形成“保留、改造、废弃、新增”的工程迁移基线。  
> 新定位依据：[`Minimap 多 Agent Mission 控制台定位.md`](../../Minimap%20多%20Agent%20Mission%20控制台定位.md)  
> 核心架构约束：[`ADR-0001：Mission 模式的四项核心决策`](./adr/0001-mission-core-decisions.md)  
> 当前阶段：架构对照与实施规划，不代表多 Agent Mission 已实现。  
> 日期：2026-12-14

## 1. 结论

Minimap 旧架构不应整体推倒重写。

可以继续复用的核心资产包括：

- SQLite 本地持久化。
- 项目和成员权限。
- API、MCP、Worker 的身份认证。
- 任务版本检查和幂等键。
- Worker 进程监督。
- 租约、心跳、超时和过期恢复。
- Context Pack。
- 活动记录、检查点和收件箱。
- 当前编辑式视觉系统。
- API、安全、OIDC、MCP 和 Worker 集成测试。

必须改造的核心部分包括：

- Task 从产品主对象降级为 Mission 内部工作单元。
- 只支持单租约的任务执行模型必须扩展到一次 Mission 中多个独立 Run。
- Worker 需要支持 Run 上下文、独立 Actor、独立 worktree 和结构化事件。
- 当前全量重写表的持久化方式需要改为增量事务写入。
- 前端需要从任务看板重构为 Mission 工作台。
- 单依赖 `blocked_by` 需要迁移到多依赖关系。

必须新增的核心部分包括：

- Mission。
- Agent Profile。
- Mission Plan。
- Agent Run。
- Run Event。
- Artifact。
- Worktree 管理。
- Mission 调度器。
- SSE 实时事件流。
- Synthesis / Merge Run。
- Mission 验收流程。

不应立即删除旧数据或旧 API。迁移应通过版本化 Schema、双读兼容、功能开关和明确的回滚路径逐步完成。

## 2. 判定口径

本文使用四种迁移状态：

| 状态 | 含义 |
| --- | --- |
| 保留 | 设计基本正确，多 Agent Mission 可以继续使用，行为不需要发生实质变化 |
| 改造 | 保留核心机制，但数据模型、接口、状态或调用方式需要调整 |
| 废弃 | 从主要产品路径退出；为兼容和数据安全，暂时不一定删除代码或表 |
| 新增 | 当前不存在，必须增加的新模块、实体或能力 |

“废弃”不等于立即删除。任何数据表、API 或旧页面都必须在迁移验证通过后再清理。

## 3. 当前架构快照

### 3.1 服务端

当前服务端是单个 Node.js 进程：

- `server/index.js` 同时承担 HTTP 路由、认证、权限、状态机和持久化。
- 内存中的 `state` 是运行时主要状态。
- SQLite 使用 WAL 模式。
- 每次写操作通过 `persist()` 全量重写主要业务表。
- 默认监听本机回环地址。

优势：

- 部署简单。
- 无外部数据库依赖。
- 适合本机单人使用。
- 事务和备份路径清晰。

限制：

- 路由、领域逻辑和持久化高度集中。
- 全量重写不适合高频 Run Event。
- 内存状态与数据库之间没有清晰的 Repository 层。
- Mission 调度、事件流和并发执行会让单文件继续膨胀。

### 3.2 数据模型

当前核心表：

- `projects`
- `tasks`
- `task_events`
- `memberships`
- `peer_asks`
- `idempotency_keys`
- `schema_migrations`

迁移脚本额外创建了：

- `task_steps`
- `task_goals`
- `task_dependencies`

必须明确记录一个实现事实：

> `task_steps`、`task_goals` 和 `task_dependencies` 虽然已建表，但当前服务启动时没有加载它们，`persist()` 也不会写入它们。它们目前是预留 Schema，不是已接入运行时的功能。

当前依赖仍以 `tasks.blocked_by` 单字段为准。

### 3.3 Worker

当前 Worker：

- 一个 `run` 进程循环领取一个 `ready` 任务。
- 一次只启动一个 Executor 子进程。
- 通过任务租约避免多个 Worker 领取同一任务。
- 每 20 秒默认发送心跳。
- 执行器退出后检查任务是否进入 `done`、`waiting` 或 `parked`。
- 失败时写入检查点、转为 `waiting` 并释放租约。
- 日志写入 `var/worker/TICKET-时间.log`。

这套进程监督机制可以保留。

限制：

- Executor 参数由整个 Worker 进程统一提供，不能按 Agent 配置。
- 没有 Mission Run 身份。
- 没有结构化进度事件。
- 没有自动创建或清理 Git worktree。
- 没有 Agent 间消息和产物登记。

### 3.4 MCP

当前 MCP 提供 9 个工具，主要围绕单个 Ticket：

- 读取上下文和任务队列。
- 开始、更新、检查点、等待、完成。
- 发起 Question / Decision / FYI。

优势：

- 工具体积小。
- 与任务版本检查兼容。
- 写操作具有幂等键。
- 适合 Executor 自行读写任务状态。

限制：

- 没有 Mission / Run 作用域。
- Executor 不知道自己是哪个 Agent Run。
- 没有提交计划、登记产物、发送协作消息和上报结构化进度的工具。

### 3.5 前端

当前前端是单页静态应用：

- `web/index.html` 保留旧视图和业务逻辑。
- `web/editorial.js` 后续覆盖首页、导航和视觉组件。
- `web/styles.css` 提供统一视觉系统。

优势：

- 无第三方框架依赖。
- 已具备首次访问和回访驾驶舱。
- 视觉表达与响应式布局已经验证。

限制：

- 同时存在旧 `renderReports` 和外部脚本重新赋值，属于过渡架构。
- 页面状态依赖全局变量和 `innerHTML` 模板。
- 没有 Mission 路由、数据模型和事件流。
- 当前 Agent 卡片部分仍是产品示意，不是真实 Run。

## 4. 总体迁移原则

1. **保留执行基础设施，重构产品领域层。**
2. **Mission 是主对象，Task 是内部工作单元。**
3. **先实现一个 Mission 的可靠闭环，再增加复杂自治。**
4. **保留旧 API 和旧数据的可读性，避免破坏现有测试和用户数据。**
5. **所有新迁移必须版本化、事务化并可重复执行。**
6. **不直接 DROP 旧列或旧表；先停止写入，再观察，再清理。**
7. **正式启用 Mission 前必须完成备份与恢复演练。**
8. **高频事件与低频领域状态分开存储。**
9. **每个 Agent Run 使用独立 Actor 和独立工作区。**
10. **人工验收是首版 Mission 的必经节点。**

### 4.1 四项不可妥协的核心决策

以下决策是迁移的硬约束，实施细节见 [ADR-0001](./adr/0001-mission-core-decisions.md)。

1. **规划不是自由讨论。** 默认由单个 Planner 提交结构化 Plan，只有存在明确审查点时才调用有界 Reviewer。没有任务、证据和终止条件的 Agent 对话不产生执行价值。
2. **Git Worktree 是核心基础设施。** 具有写权限的 Agent Run 必须使用独立 worktree 和 branch；不提供“共享目录并发写”的降级模式。
3. **实时状态必须可验证。** 心跳、Run Event、Git 状态和进程状态来自真实系统。UI 不得根据心跳或动画猜测 Agent 当前动作。
4. **Synthesis 分层。** 确定性 Coordinator 负责集成、冲突分类和验证；有限范围的 Synthesis Agent 只处理明确标记的语义冲突。Git merge 不等于完成汇总。

## 5. 保留清单

| ID | 当前资产 | 保留原因 | 迁移要求 |
| --- | --- | --- | --- |
| K-01 | SQLite + WAL | 本机单人场景足够可靠，部署成本低 | 继续使用；新增表通过迁移管理 |
| K-02 | `projects` 与 `memberships` | 可作为 Mission 的权限边界 | Mission 继承项目可见性和写权限 |
| K-03 | Actor 身份模型 | API、MCP、Worker 已统一 | Agent Run 使用独立 Actor，不发明第二套认证 |
| K-04 | HMAC / OIDC / 本地身份 | 已有完整测试 | 不改认证协议；只增加 Mission 权限检查 |
| K-05 | 请求 ID、幂等键 | 防止 Agent 重试造成重复写入 | Mission、Plan、Run 和控制操作必须继续使用 |
| K-06 | 任务版本号 | 支持乐观并发控制 | Run 写回仍需 expected version |
| K-07 | 活动记录 `task_events` | 提供可审计领域历史 | 继续保存低频任务领域事件 |
| K-08 | Worker 租约 | 防止同一任务重复执行 | 用于 Task / Workstream 层，不强行用于整个 Mission |
| K-09 | Worker 心跳 | 区分运行与失联 | 扩展到 Agent Run 展示 |
| K-10 | 过期租约恢复 | 避免 Worker 崩溃永久锁死任务 | 保留，并补充 Run 失败与重试策略 |
| K-11 | Worker 超时与子进程树清理 | 已有实际价值 | 新 Run 继续复用 |
| K-12 | 执行器日志 | 可追溯完整标准输出 | 增加结构化摘要，日志仍落文件 |
| K-13 | Context Pack v2 | 可恢复交接的核心资产 | 增加 Mission / Run 作用域和产物摘要 |
| K-14 | Peer Ask / 收件箱 | 人机决策闭环 | 归集到 Mission 人工决策队列 |
| K-15 | 本地回环默认绑定 | 符合本机产品定位 | 公网模式继续保持显式配置 |
| K-16 | 现有安全头、限流、Origin 检查 | 已有集成测试 | Mission / SSE 路由必须继承 |
| K-17 | 备份、恢复与恢复演练脚本 | 本地数据安全基础 | 新表纳入备份和恢复演练 |
| K-18 | API / MCP / Security / OIDC / Worker 集成测试 | 已有可靠回归基线 | 迁移过程中持续运行 |
| K-19 | 奶油黄与深绿色 Design Tokens | 已形成产品识别度 | Mission UI 延续，不重做视觉体系 |
| K-20 | 首次访问 / 回访分流 | 产品导览与日常入口已分开 | 回访首页改为 Mission 控制台 |

## 6. 改造清单

### 6.1 持久化与服务端组织

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-01 | `persist()` 删除并重写全部主要表 | 改为按实体增量写入，并在一个事务内提交相关状态 | Run Event 数量会远高于任务事件，全量重写成本不可接受 | 单次 heartbeat / event 不再扫描和重写全部业务数据 |
| M-02 | `server/index.js` 单体路由 | 拆分 mission、run、task、auth、stream、persistence 模块 | 新领域会使主文件继续膨胀 | 每个模块可独立测试，HTTP 行为保持兼容 |
| M-03 | 内存 `state` 为全局单例 | 引入 Repository / Service 边界 | 调度、计划、Run 事件需要清晰的状态所有权 | 路由不直接修改任意内存数组 |
| M-04 | 服务端状态与 DB 写入之间无显式仓储层 | 领域写入先验证，再由事务仓储提交 | 多表 Mission / Run 更新必须原子化 | Plan、Task 和 Run 创建失败时整体回滚 |
| M-05 | 单进程内无事件分发机制 | 增加进程内 Event Bus + SSE 发布 | 看板需要低延迟进度，不依赖手动刷新 | 领域事件提交后可推送到订阅者 |
| M-06 | `publicTask()` 附带全部事件和请求 | 区分列表摘要与详情响应 | Mission 视图会频繁加载多任务，完整事件体过重 | 列表默认不返回全量事件 |
| M-07 | 路由内同时做 HTTP、权限、状态转换和持久化 | 抽出 Mission / Run 状态机服务 | 新状态机复杂，内联实现难以验证 | 非法状态转换有独立测试 |
| M-08 | 所有日志默认进入同一 `var/worker` 目录 | 按 Mission / Run / Agent / 时间分层 | 多 Agent 后完整日志难以定位 | 日志路径可从 Run 详情直接打开或下载 |

### 6.2 数据模型

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-10 | `tasks` 是顶层业务对象 | 增加可空或第一阶段可空 `mission_id`，Task 成为 Workstream | 保留现有任务数据并渐进迁移 | 旧任务仍可查询；Mission 任务可归组 |
| M-11 | `tasks.dri` 是自由字符串 | 继续兼容，但 Mission Task 必须关联 Agent Profile / Actor | UI 和权限都需要稳定 Agent 身份 | Run 能解析出真实 Agent 名称与 Executor 配置 |
| M-12 | `tasks.blocked_by` 是唯一依赖来源 | 以 `task_dependencies` 为主，`blocked_by` 进入兼容只读期 | 多 Agent 需要多个前置依赖和 fan-in | 多依赖完成判断、循环检测和 Context Pack 一致 |
| M-13 | `task_dependencies` 未接入运行时 | 加载、写入并持续维护依赖表 | 现有预留表不能视为已实现 | 重启后依赖完整恢复，归档和完成解析正确 |
| M-14 | `task_steps` 未接入 | 不用于 Mission Plan；标记为预留或后续移除候选 | Mission Plan 需要版本化计划，不应复用含义模糊的步骤表 | 新计划只使用 `mission_plans`，不形成双写 |
| M-15 | `task_goals` 未接入 | 短期不纳入 Mission MVP | 当前无使用者，避免扩大范围 | 文档明确非当前依赖；迁移不清空用户数据 |
| M-16 | `task_events` 承载所有任务活动 | 保留领域事件；高频实时进度写入 `run_events` | 领域审计和短周期 UI 流不能混在一起 | 两类事件可关联 Run 和 Task，查询职责清晰 |
| M-17 | 任务表直接保存 Leases 字段 | 首版保留以降低迁移成本；同时由 Agent Run 引用当前执行 | 现有租约机制可复用，但一个 Run 需要更完整生命周期 | Run 与 Task 当前租约状态一致 |
| M-18 | `peer_asks` 只关联 Task | 增加可空 `mission_id` / `run_id`，保留 Task 关联 | 人工请求需要出现在 Mission 决策队列 | 旧收件箱继续工作，新请求可按 Mission 聚合 |

### 6.3 API 与状态机

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-20 | `/tasks` 是主要 API | 保留为内部与兼容 API，新增 `/missions` 为主要入口 | 不破坏现有 MCP、Worker 和测试 | 旧 API 集成测试继续通过 |
| M-21 | 任务状态机为 6 个状态 | 保留 Task 状态；新增 Mission 状态机和 Agent Run 状态机 | Mission 与 Run 生命周期不同 | 三个状态机边界明确，不共享非法状态 |
| M-22 | `/reports` 以任务数量为核心 | 增加 Mission 汇总字段，最终改为 Mission 主报表 | 回访首页不再展示普通任务 KPI | 能返回进行中、阻塞、待决策、汇总中的 Mission |
| M-23 | `/context` capabilities 静态列表 | 增加 mission、multi_run、sse、artifact、worktree、synthesis 能力标识 | 客户端和 MCP 需要能力协商 | 能力未开启时 UI 自动回退到兼容模式 |
| M-24 | `/leases/claim` 只选择 Task | 增加 Run 领取和 Run 作用域 | Worker 必须知道自己执行的是哪个 Mission Run | 领取结果同时包含 Mission、Task、Agent、Run 和 workspace |
| M-25 | `/leases/mine` 返回任务租约 | 增加 Run 元数据和恢复上下文 | Worker 重启后需要恢复具体 Agent Run | 同一 Actor 可安全恢复自己的 Run |
| M-26 | 请求错误主要为同步 JSON | 增加 Mission、Plan、Run、Artifact 的错误码 | Agent 和 UI 需要稳定处理失败 | 冲突、非法计划、依赖未完成、Run 已结束均有明确错误码 |

### 6.4 Worker 与 Executor

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-30 | `worker run` 一个进程顺序处理任务 | 保留单任务循环；增加 `--run-id` 或 `--mission-run` 模式 | 可渐进复用现有监督器 | 旧 Worker 测试不变，新 Run 模式可独立启动 |
| M-31 | 一个 Worker 使用一个统一 Executor 命令 | 每个 Agent Profile 独立解析 Executor、参数和环境 | 三个 Agent 可能使用不同模型或参数 | 同一 Mission 可以启动不同 Executor 配置 |
| M-32 | Prompt 只描述单个 Ticket | Prompt 增加 Mission 目标、角色边界、共享产物和汇总约束 | Agent 需要理解协作上下文 | Prompt 全链路可追踪，不依赖隐式全局记忆 |
| M-33 | 输出只写完整日志 | 增加结构化 Run Event，日志保留完整 stdout / stderr | 看板不能解析自由日志来判断进度 | 计划、文件修改、测试、阻塞、产物事件可实时显示 |
| M-34 | Worker 外部提供 workspace，不负责隔离 | 增加 Worktree Manager，按 Run 创建和清理 worktree | 三个 Agent 不能共享同一个并发工作目录 | 每个并行 Run 的 workspace 唯一且可回收 |
| M-35 | 分支由调用参数或当前分支决定 | 分支由 Mission 调度器生成并绑定 Run | 方便合并、冲突处理和审计 | Run 记录包含 branch、base commit、worktree 和状态 |
| M-36 | 失败统一转为任务 `waiting` | Run 标记失败；由 Mission 策略决定重试、替换 Agent 或等待人工 | 一次 Agent 失败不一定等于整个 Mission 失败 | Mission 不因单个 Run 异常直接静默终止 |
| M-37 | 一个任务只能有一个租约 | 保留 Task 级互斥；并行 Run 必须对应不同 Task / Workstream | 避免一个代码范围被两个 Agent 同时修改 | 调度器禁止两个 Run 领取同一 Task |
| M-38 | 任务结束判定依赖 `done/waiting/parked` | Run 增加 `completed/failed/cancelled` 等状态并映射 Task 状态 | Mission 需要更细的执行语义 | Task 和 Run 状态映射有单一转换表 |

### 6.5 MCP

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-40 | MCP 工具围绕单一 Ticket | 保留旧 9 个工具，并增加 Mission / Run 工具 | 旧 Executor 仍可工作 | 旧 MCP 集成测试通过 |
| M-41 | `minimap_ticket` 返回 Task Context Pack | 增加 Mission、自身 Agent Run、依赖 Run 和共享 Artifact 摘要 | Agent 需要协作上下文 | `minimap_run_context` 可恢复完整角色边界 |
| M-42 | `minimap_update` / `checkpoint` 写 Task | 增加 Run Event 与 Artifact 关联 | 实时看板需要结构化数据 | Task 更新与 Run 事件在同一逻辑事务中一致 |
| M-43 | `minimap_ask` 只形成 Task Peer Ask | 可关联 Mission 和 Run，并进入统一决策队列 | 人工需要知道哪个 Agent 在问什么 | 答复能返回对应 Run 的 Context |

### 6.6 前端

| ID | 当前实现 | 改造目标 | 原因 | 验收条件 |
| --- | --- | --- | --- | --- |
| M-50 | 首页是任务驾驶舱 | 回访首页改为 Mission 驾驶舱 | Mission 是新主对象 | 首屏展示进行中 Mission、Run、待决策和阻塞 |
| M-51 | `editorial.js` 重新赋值旧渲染函数 | 迁移到明确的视图注册或模块边界 | 覆盖式架构会成为 Mission UI 负担 | 不再依赖后加载脚本覆盖函数 |
| M-52 | 任务列表为主要工作区 | Task 列表降级为 Mission 内部 Workstream 视图 | 降低通用任务管理感 | 从 Mission 可进入工作单元，导航不抢占主入口 |
| M-53 | 静态和真实数据混合的 Agent 卡片 | 全部绑定真实 Agent Run | 产品必须诚实展示运行状态 | 无 Run 时明确显示空状态，不伪装在线 Agent |
| M-54 | 收件箱是独立全局页面 | 增加 Mission 级决策区，保留全局收件箱 | 用户需要知道问题属于哪个 Mission | Mission 页面可直接回复并恢复对应 Run |
| M-55 | 手动刷新获取状态 | SSE 流式更新 Mission / Run 事件 | “实时看板”不能依赖刷新 | 新事件在约定延迟内显示，断线可重连 |
| M-56 | 知识库以 Task 模拟 | 移出主产品路径，Mission 产物取代主要知识沉淀 | 当前实现语义弱，容易分散核心体验 | MVP 导航不突出知识库；旧数据可访问 |
| M-57 | 统计页按普通任务计算 | 增加 Mission 完成率、并行度、失败和人工介入指标 | 后续优化多 Agent 需要产品指标 | 统计以 Mission 和 Run 为维度 |

## 7. 废弃清单

本节中的“废弃”表示退出主产品路径，不表示立即删除代码或数据。

| ID | 对象 | 处置 | 替代方案 | 删除前置条件 |
| --- | --- | --- | --- | --- |
| D-01 | “新建任务”作为首页主 CTA | 废弃主入口 | “新建 Mission” | Mission 创建闭环通过验收 |
| D-02 | 单 Agent 快速开始叙事 | 废弃产品叙事 | Mission 团队规划与执行 | 首次访问和文档全部更新 |
| D-03 | 通用任务优先级 / 数量作为首页核心指标 | 废弃主看板指标 | 进行中 Mission、Run、阻塞和待决策 | Mission 回访驾驶舱可用 |
| D-04 | 静态营销型三 Agent 卡片 | 废弃 | 真实 Agent Run 泳道 | 当前已部分改造，需完成真实数据绑定 |
| D-05 | `blocked_by` 作为长期唯一依赖字段 | 逐步废弃 | `task_dependencies` 多依赖 | 双读验证、迁移完成、Context Pack 改造完成 |
| D-06 | `task_steps` 作为 Mission Plan 容器 | 废弃该技术方向 | 版本化 `mission_plans` | 明确没有运行时消费者 |
| D-07 | `task_goals` 作为 Mission MVP 依赖 | 暂不纳入 | Mission acceptance criteria | 避免清理历史数据，只停止扩展 |
| D-08 | 任务记录模拟知识库 | 退出主导航 | Artifact / 交付文档 | 旧数据保持可访问 |
| D-09 | 全量表删除重写式 `persist()` | 废弃 | 实体级增量事务持久化 | 新 Repository 路径完整测试通过 |
| D-10 | 一个 Worker 统一处理全部 Agent 配置 | 废弃作为 Mission 主路径 | Agent Profile + Run 级配置 | Scheduler 和 Worker Run 模式可用 |
| D-11 | 单 Agent Task 作为产品核心定位 | 废弃 | 可保留为诊断和兼容能力 | Mission Mode 稳定且用户可完成真实工作 |

## 8. 新增清单

### 8.1 数据实体

| ID | 新增对象 | 核心职责 | 关键字段 | 依赖 |
| --- | --- | --- | --- | --- |
| N-01 | `missions` | 保存最终目标、状态和调度配置 | goal、state、workspace_root、lead_agent_id | projects、auth |
| N-02 | `agent_profiles` | 保存 Agent 配置和能力边界 | name、executor_type、model、role、permission_scope | auth、config |
| N-03 | `mission_plans` | 保存版本化结构与审批状态 | plan_json、status、approved_by、version | missions |
| N-04 | `agent_runs` | 保存每个 Agent 的一次执行 | mission_id、agent_id、task_id、state、workspace、branch | missions、tasks、agents |
| N-05 | `run_events` | 保存高频结构化进度 | run_id、type、summary、payload、sequence | agent_runs |
| N-06 | `artifacts` | 保存计划、补丁、测试与交接产物 | mission_id、run_id、type、path、checksum | runs、missions |
| N-07 | `mission_decisions` 或扩展 `peer_asks` | Mission 级人工决策队列 | mission_id、run_id、question、answer、status | missions、runs |
| N-08 | `run_worktrees` 或 Run 字段 | 管理 worktree、base commit 和清理状态 | path、branch、base_commit、created_at | runs、git |

### 8.2 服务组件

| ID | 新增组件 | 职责 | 不负责 |
| --- | --- | --- | --- |
| N-10 | Mission Service | Mission 生命周期、权限、验收状态 | 不启动 Executor |
| N-11 | Plan Validator | 校验结构、文件范围、依赖、并发和循环 | 不替 Agent 生成计划 |
| N-12 | Scheduler / Dispatcher | 选择可执行 Workstream、分配 Agent Run、控制并发 | 不修改代码 |
| N-13 | Run Supervisor | 复用 Worker 监督 Executor 和心跳 | 不理解 Mission 业务结果 |
| N-14 | Worktree Manager | 创建、记录、检查和清理独立工作区 | 不自动解决代码语义冲突 |
| N-15 | Artifact Store | 记录产物元数据并关联 Run | 首版不做复杂全文检索 |
| N-16 | Event Stream | 持久化并推送 Run Event | 不暴露模型完整思维链 |
| N-17 | Synthesis Coordinator | 等待全部 Run、创建汇总 Run、运行完整测试 | 不跳过人工验收 |
| N-18 | Mission Review Service | 最终 diff、风险、测试与接受/拒绝 | 不直接合并主分支 |

### 8.3 API

| ID | API | 方法 | 目的 | 验收 |
| --- | --- | --- | --- | --- |
| N-20 | `/api/v1/missions` | POST / GET | 创建和列出 Mission | 权限、幂等和分页通过 |
| N-21 | `/api/v1/missions/{id}` | GET | Mission 详情与摘要 | 旧任务不可见时 Mission 也不可见 |
| N-22 | `/api/v1/missions/{id}/plan` | POST | 提交结构化计划 | 非法计划拒绝并返回字段错误 |
| N-23 | `/api/v1/missions/{id}/approve-plan` | POST | 人工批准计划 | 版本冲突可检测 |
| N-24 | `/api/v1/missions/{id}/start` | POST | 创建 Task / Run 并调度 | 重复启动幂等 |
| N-25 | `/api/v1/missions/{id}/cancel` | POST | 取消 Mission 和 Run | 子进程、租约和状态可收敛 |
| N-26 | `/api/v1/missions/{id}/runs` | GET | 获取 Agent 泳道数据 | 返回 Agent、Task、Run、lease 和产物摘要 |
| N-27 | `/api/v1/runs/{id}` | GET | 单 Run 详情 | Context、日志、事件和状态完整 |
| N-28 | `/api/v1/runs/{id}/events` | POST / GET | 写入与读取结构化事件 | 顺序稳定、可限流、不可越权 |
| N-29 | `/api/v1/missions/{id}/events/stream` | GET SSE | 实时 Mission 看板 | 支持重连和事件游标 |
| N-30 | `/api/v1/missions/{id}/synthesize` | POST | 启动汇总 | 只在依赖完成后允许 |
| N-31 | `/api/v1/missions/{id}/accept` | POST | 人工接受最终结果 | 记录审查人、结果和版本 |

### 8.4 MCP 工具

| ID | 工具 | 用途 |
| --- | --- | --- |
| N-40 | `minimap_run_context` | 读取当前 Run、Mission、角色边界、依赖和共享产物 |
| N-41 | `minimap_run_event` | 上报结构化状态、动作、测试和风险摘要 |
| N-42 | `minimap_artifact` | 登记计划、补丁、测试报告和交接文档 |
| N-43 | `minimap_collaborate` | 向指定 Agent / Mission 发送结构化协作请求 |
| N-44 | `minimap_run_complete` | 完成 Run 并提交结果和证据 |
| N-45 | `minimap_run_block` | 标记 Run 阻塞并请求人工或 Agent 输入 |

旧 MCP 工具在兼容期内继续保留。

### 8.5 前端视图

| ID | 视图 | 内容 |
| --- | --- | --- |
| N-50 | Mission Inbox / Home | 进行中、阻塞、待审批和待验收的 Mission |
| N-51 | Mission Detail | 目标、状态、计划、Agent 泳道和实时事件 |
| N-52 | Mission Plan | 计划版本、分工、依赖、文件范围和批准 |
| N-53 | Run Detail | Agent 配置、当前动作、心跳、日志、产物和 Context |
| N-54 | Mission Review | 汇总结果、diff、测试、风险和接受/拒绝 |
| N-55 | Mission Stream | SSE 实时事件和断线状态 |

## 9. 必须优先修复的技术债

### P0-01：预留表未接入运行时

`task_steps`、`task_goals`、`task_dependencies` 由迁移创建，但未加载、未持久化、未被 API 使用。

处理决定：

- `task_dependencies`：改造并正式接入。
- `task_steps`：不用于 Mission Plan，停止扩展。
- `task_goals`：不进入 MVP，停止扩展。
- 不在未验证前删除表或历史数据。

### P0-02：全量重写持久化

高频 Run Event、heartbeat 和 SSE 会让全量重写快速成为瓶颈。

处理决定：

- 领域写操作使用增量 SQL。
- 多表状态修改使用单事务。
- Run Event 采用 append-only 写入。
- 只有备份、恢复或显式重建工具可以全量导出。

### P0-03：单依赖限制

三个并行 Workstream 汇总时，单 `blocked_by` 不足。

处理决定：

- 正式启用 `task_dependencies`。
- 保留 `blocked_by` 一版本作为兼容读字段。
- 新写操作逐步双写到依赖表。
- Context Pack 依赖查询切换为多依赖。

### P0-04：无实时事件链路

当前页面主要依赖加载和手动刷新，不能支持“实时看到 Agent 正在做什么”。

处理决定：

- 新增 `run_events`。
- 新增 SSE。
- 事件 payload 限制大小，避免把完整日志写进数据库。
- 完整 stdout / stderr 仍保存在本地日志文件。

### P0-05：前端覆盖式架构

`web/editorial.js` 通过重新赋值覆盖旧渲染函数，迁移 Mission UI 时会形成更多隐式依赖。

处理决定：

- 引入显式视图注册。
- Mission 使用独立 `web/missions.js` 或等价模块。
- 旧视图保留兼容入口。
- 新 Mission 页面不得继续通过后加载覆盖旧函数。

## 10. 实施阶段

### Phase 0：基线与安全网

目标：在新增领域前固定现有行为。

任务：

- 记录当前测试基线。
- 增加数据库迁移前自动备份。
- 为 Mission 迁移建立独立临时数据库测试。
- 建立性能基线：任务数量、事件数量、持久化耗时。
- 明确全局功能开关。

验收：

- 当前 `npm test` 全通过。
- 备份文件可从空目录恢复。
- Mission 代码未开启时旧行为完全不变。

### Phase 1：数据模型与控制平面

目标：建立 Mission 领域和可验证执行基础设施，不实现自由 Agent 协作。

任务：

- 新增 Mission、Agent Profile、Plan、Run、Run Event、Artifact 表。
- Task 增加 Mission 关联。
- 正式接入多依赖。
- 实现 Mission / Plan / Run 状态机。
- 实现 Repository 与增量事务持久化。
- 增加基础 Mission CRUD 和状态 API。
- 建立 Git preflight、worktree root、branch 命名和 Run 绑定协议。
- 建立 Run Event 事实来源与 sequence 约定。

验收：

- 创建 Mission、提交计划、生成 3 个 Workstream。
- 重启后完整恢复。
- 非法计划、依赖循环和越权被拒绝。
- 每个写 Run 都有唯一 worktree 与 branch 计划。
- 事件不能脱离 Run、Agent 和 Mission。
- 旧任务 API 测试继续通过。

### Phase 2：规划与调度

目标：产生可执行的确定性计划，禁止无边界讨论。

任务：

- 增加单个 Planner Run。
- 定义并可验证 `plan_json`。
- 定义结构化 Reviewer 意见和最多一轮修订机制。
- 只在文件范围、接口或高风险点存在明确冲突时调用 Reviewer。
- 将计划映射为 Task、Dependencies 和 Agent Run。
- 增加并发上限和 Mission 级取消。
- 建立人工计划审批。
- 增加确定性 Plan Validator：循环、文件范围、负责人、验收条件和集成策略校验。

验收：

- 一个 Mission 可拆分出 1 到 3 个独立 Workstream。
- 每个 Workstream 有明确 Agent、文件范围和验收标准。
- 两个 Run 不能被调度到同一个 Task。
- 没有任何 Workstream 时不能通过计划。
- Planner 和 Reviewer 的调用轮次、Token 和终止条件可审计。

### Phase 3：并行 Executor 与 Worktree

目标：让隔离执行成为默认且唯一的并行写模式。

任务：

- Worker 增加 Mission Run 模式。
- 使用 Run 级 Agent Profile 和 Actor。
- 完成 Worktree Manager：创建、检查、记录、保留和清理。
- 建立 Git preflight、base commit 和依赖 Workstream 基线规则。
- 每个 Run 独立 workspace、branch 和日志。
- Run 失败映射到 Mission 策略。
- 防止主工作区和用户当前分支被 Agent 直接写入。

验收：

- 三个 Worker 可并行处理三个 Task。
- 三个 Codex 进程使用不同 worktree。
- 每个 Run 的 commit、diff、untracked files 和 dirty 状态可追溯。
- worktree 已存在、branch 冲突和 Git 不可用时有明确失败状态。
- 一个 Worker 崩溃不会影响其他 Run。
- 旧单 Agent Worker 模式仍通过测试。

### Phase 4：实时事件与 Mission 看板

目标：每个展示状态都来自真实系统事实。

任务：

- 增加 Run Event API 和 SSE。
- MCP 增加 Run Event、Artifact 和 Run Context 工具。
- 回访首页改为 Mission 驾驶舱。
- 增加 Mission Detail、Agent Swimlanes 和实时事件流。
- 实现断线、重连和事件游标。
- 明确 UI 事实来源：Server、Worker、Git、Executor Event。
- 对“仅心跳、无事件”“心跳过期”“进程退出但状态未更新”建立不同显示。

验收：

- Agent 执行中的关键动作可在看板实时显示。
- 关闭 SSE 后旧轮询回退仍能工作。
- 360px 到 1440px 无布局溢出。
- 不展示不可验证的模型思维链。
- 页面不得用固定动画或模拟数据表示真实运行中的 Agent。
- 每个当前动作都能追溯到一条 Run Event。

### Phase 5：汇总与人工验收

任务：

- Synthesis Coordinator：确定性收集、拓扑集成、冲突分类和验证。
- 收集 Artifacts 和 Run 结果。
- 创建独立 integration worktree。
- 按依赖顺序集成 Run commit，记录 commit provenance。
- 仅在确定性层无法解决时创建有限范围 Synthesis Run。
- 生成完整测试、构建和验证结果。
- 增加最终 diff 和风险摘要。
- 人工接受、拒绝和重新执行。
- 建立 `MISSING_ARTIFACT`、`MERGE_CONFLICT`、`CONTRACT_MISMATCH`、`VERIFICATION_FAILED` 等独立错误分类。

验收：

- 汇总只在所有必需 Run 完成后开始。
- 冲突和失败不会被静默忽略。
- 自动 Git merge 成功但整体测试失败时，Mission 不能完成。
- Synthesis Agent 只能修改授权冲突范围。
- 未经人工接受不会合并主分支。
- Mission 生命周期可完整审计。

### Phase 6：旧路径降级与清理

任务：

- 首页主 CTA 改为 Mission。
- 通用任务页面移入内部 / 高级区域。
- 知识库退出主导航。
- 移除不真实 Agent 卡片。
- 停止写入长期废弃字段。
- 清理已验证无消费者的旧代码。

验收：

- 用户无需创建普通 Task 即可完成整个 Mission。
- 诊断模式仍可访问旧任务和旧 API。
- 无旧数据丢失。
- 文档、MCP 说明和首次访问叙事全部更新。

## 11. 迁移与回滚策略

### 11.1 Schema 迁移

- 使用新版本号从 6 开始递增。
- 每个迁移在事务中执行。
- 迁移必须幂等。
- 不直接删除旧列。
- 大表新增字段先允许 NULL，再回填，再增加约束。

### 11.2 兼容策略

- 旧 `/tasks` API 继续工作。
- 旧 MCP 工具继续工作。
- 旧 Worker 命令继续工作。
- Mission 数据通过功能开关启用。
- Mission 页面在 API 不可用时回退到当前任务驾驶舱。

### 11.3 数据回填

- 只为确定属于 Mission 的新数据回填 `mission_id`。
- 旧普通 Task 保持 `mission_id = NULL`。
- 不自动把“同名项目任务”推断为同一 Mission。
- `blocked_by` 回填到 `task_dependencies` 后，先双读校验。

### 11.4 回滚

- 关闭 Mission 功能开关即可停止创建新 Mission。
- 已存在的 Mission 表保留，不执行 DROP。
- Worker 可回到旧单 Agent 命令。
- 前端可回到当前回访驾驶舱。
- 数据恢复优先使用迁移前备份。

## 12. 测试迁移矩阵

| 测试层 | 保留 | 新增 |
| --- | --- | --- |
| API | 现有 Project / Task / Lease / Ask 测试 | Mission CRUD、Plan、Run、Artifact、取消、权限 |
| MCP | 现有 9 工具 | Run Context、Run Event、Artifact、协作、完成与阻塞 |
| Worker | 现有 lease / heartbeat / timeout / failure | 多 Worker、独立 Actor、worktree、Run 恢复 |
| 安全 | HMAC、OIDC、Origin、限流、绑定 | Mission 越权、跨 Mission Run、SSE 鉴权 |
| 数据 | 当前备份与恢复 | 新表备份、Mission 级恢复、迁移幂等、回滚 |
| 实时 | 无 | SSE 断线、游标、重复事件、限流和慢消费者 |
| UI | Web 语法、现有浏览器验收 | Mission 驾驶舱、泳道、计划图、Mobile、空态和错误态 |
| 并发 | 单 Worker | 3 个并行 Run、重复领取、汇总等待、部分失败 |

## 13. 首版不得越过的边界

- 不允许三个 Run 同时持有同一个 Task 租约。
- 不允许默认共享同一个 Git 工作目录。
- 不允许没有独立 worktree 的写 Agent 并行启动。
- 不允许 Agent 无限创建新 Agent 或子 Mission。
- 不允许把无边界 Agent 讨论作为 Planning 完成条件。
- 不允许 UI 根据心跳或动画虚构当前动作。
- 不允许未经人工验收自动合并主分支。
- 不允许把 Git merge 成功当作 Synthesis 完成。
- 不把完整 stdout 直接塞入 SSE 或 SQLite。
- 不展示不可验证的完整思维链。
- 不让 Mission UI 直接依赖内部全局 `state` 对象。
- 不把 `task_steps` 和 `mission_plans` 混成两套计划来源。
- 不在未备份时执行不可逆 Schema 变更。

## 14. 建议的下一步实施顺序

1. 冻结当前测试与数据库基线。
2. 新增 Mission 迁移，不启用 UI。
3. 接入 `task_dependencies`，完成兼容迁移。
4. 将全量持久化改为增量事务写入。
5. 实现 Mission、Plan、Run 与 Agent Profile 服务。
6. 实现 Git preflight、Worktree Manager 和 Run 工作区协议。
7. 定义结构化 Plan 和确定性 Plan Validator。
8. 实现单 Planner 与有界 Reviewer，不开放自由群聊。
9. 实现一个 Agent Run 的 Worker 新模式。
10. 扩展到三个并行 Worktree Run。
11. 增加 Run Event 事实模型、Artifact 和 SSE。
12. 完成只展示真实状态的 Mission 驾驶舱。
13. 先实现确定性 Synthesis Coordinator。
14. 再实现有限范围 Synthesis Run。
15. 完成 Review Pack 与人工验收。
16. 最后才降级和清理旧主路径。

## 15. 完成定义

当以下条件全部满足时，旧架构到新定位的迁移才算完成：

- 用户可以从一个目标创建 Mission。
- Agent 可以提交结构化计划，且规划受轮次、证据和终止条件约束。
- 计划能生成 1 到 3 个真实 Workstream。
- 每个 Workstream 有独立 Agent Run 和租约。
- 每个写 Run 使用独立 Git worktree 和 branch。
- 开发者可实时看到计划、动作、阻塞、测试和产物。
- 每个实时状态都能追溯到 Server、Worker、Git 或 Run Event。
- 单个 Run 失败不会破坏其他 Run。
- 系统先执行确定性汇总，再按需启动有限范围 Synthesis Run。
- 汇总结果经过完整测试和人工验收。
- 旧数据、旧 API 和备份恢复仍然可用。
- 单 Agent Task 保留为兼容或诊断能力，而不是产品主路径。
