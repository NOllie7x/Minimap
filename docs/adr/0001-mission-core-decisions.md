# ADR-0001：Mission 模式的四项核心决策

> 状态：已接受，作为多 Agent Mission 的实施约束  
> 日期：2026-12-14  
> 关联文档：[技术迁移清单](../multi-agent-mission-migration.md)

## 决策摘要

1. 多 Agent 规划默认采用“单个 Planner 提案 + 有界审查”，禁止无目标、无预算、无产物的循环讨论。
2. Git Worktree 是并行执行的核心基础设施，不是可选优化；每个写操作 Agent Run 必须拥有独立 worktree。
3. 实时看板只展示服务端、Worker、Git 和 Executor 可验证的真实状态，不以心跳猜测“Agent 正在做什么”。
4. Synthesis 拆为确定性的集成协调器和有限范围的冲突调解 Run；Git merge 不等于结果汇总。

---

## 决策一：规划必须有边界、有产物、有终止条件

### 问题

让多个 Agent 自由讨论看似符合“团队协作”，实际容易产生：

- 重复复述目标。
- 相互赞同但没有新增信息。
- 在没有代码证据时做大量假设。
- 上下文膨胀和 Token 成本快速上升。
- 讨论结论无法转换成可执行任务。
- Agent 之间循环提问，没有明确终止点。

### 决策

规划阶段只接受结构化产物，不接受开放式聊天作为完成标准。

默认流程：

```text
Mission Brief
  → 单个 Planner Run 生成 Plan Draft
  → 服务端确定性校验
  → 仅在存在明确审查点时调用最多 2 个 Reviewer
  → Planner 吸收有依据的意见并生成 Plan vN
  → 人批准或自动通过
  → 创建 Workstream
```

### 规划规则

- 默认只有一个 Planner 负责提出计划。
- Reviewer 不是必须的“圆桌成员”；只有在以下情况才调用：
  - 文件范围重叠。
  - 接口契约存在冲突。
  - 任务需要高风险安全判断。
  - Planner 主动标记了不确定点。
- 每位 Reviewer 必须提交结构化意见，不能只输出自然语言评价。
- Planner 最多进行一轮修订；仍无法解决则升级为人工决策。
- 所有 Agent 讨论必须绑定 Mission、Run 和 Event，不能存在孤立的 Agent 对话。
- 每个 Agent 都只能使用自己的证据、工具结果和共享 Artifact。
- 不允许通过 Agent 相互投票决定实现方案。

### Plan 必须包含

```json
{
  "goal": "最终目标",
  "acceptance_criteria": [],
  "assumptions": [],
  "workstreams": [
    {
      "key": "backend-auth",
      "title": "实现认证接口",
      "agent": "agent-a",
      "scope": ["src/auth/**", "tests/auth/**"],
      "read_only_scope": [],
      "depends_on": [],
      "acceptance_tests": [],
      "artifacts": ["interface-contract", "implementation", "test-report"]
    }
  ],
  "integration_strategy": "topological_merge_then_synthesize",
  "risks": [],
  "open_questions": []
}
```

### 服务端必须确定性校验

- 依赖图必须无环。
- Agent 不得同时拥有同一批可写文件。
- Workstream 必须有独立验收条件。
- 每个 Workstream 必须指定允许写入和只读范围。
- 没有负责人的工作流不能被批准。
- 规划不能直接修改代码或启动 Executor。
- 计划版本不可原地修改；修订必须产生新版本。

### 明确禁止

- Agent A、B、C 在无证据情况下轮流发表意见。
- 以“已经达成共识”作为计划完成的唯一证据。
- Agent 自由递归创建更多 Agent 或讨论线程。
- 将完整对话作为执行上下文无限传给所有 Agent。
- 将计划正文作为最终唯一数据源；执行只使用已校验的 Plan。

### 验收标准

- 同一 Mission 在相同输入下可以生成结构等价的 Plan。
- 无 Plan 时无法启动物理执行。
- 计划审查有明确预算、轮次上限和终止状态。
- 每个 Workstream 都能追溯到目标和验收条件。

---

## 决策二：Git Worktree 是核心基础设施

### 问题

多个 Agent 并发修改同一个工作目录会造成：

- 文件写入互相覆盖。
- 测试结果归属不清。
- Git 暂存区竞争。
- 无法判断某次 Run 实际修改了什么。
- 失败后无法干净回滚。
- Synthesis 缺少稳定、可追踪的输入。

### 决策

任何具有写权限的 Agent Run 都必须使用独立 Git worktree 和独立 branch。

```text
Repository
  ├── Primary Worktree（不供 Agent 直接写入）
  ├── Mission A / Agent A → worktree + branch
  ├── Mission A / Agent B → worktree + branch
  └── Mission A / Agent C → worktree + branch
```

### Worktree 生命周期

1. Mission 启动前执行 Git preflight。
2. 验证仓库、Git 版本、主工作区路径和基础 commit。
3. 为 Mission 创建管理目录和元数据。
4. 为每个写 Run 创建独立 worktree 与 branch。
5. Executor 的 `cwd` 必须是该 Run 的 worktree。
6. Run 结束时记录：
   - HEAD commit。
   - changed files。
   - diff stat。
   - untracked files。
   - dirty 状态。
   - 日志和产物。
7. Run 未验收前不自动删除 worktree。
8. Mission 完成或取消后，按明确清理策略回收。

### 路径与命名

建议：

```text
<worktree-root>/<mission-id>/<run-id>/
branch: minimap/<mission-short-id>/<agent>/<workstream>
```

默认 worktree root 放在 Minimap 数据目录下，并通过环境变量配置。不得假定主仓库一定位于默认目录。

### 隔离规则

- 一个 Task 只能对应一个有效写租约。
- 一个写 Run 只能绑定一个 worktree。
- 两个并行 Run 不得写入相同可写文件范围。
- 只读 Agent 可以使用独立 detached worktree，避免污染主工作区。
- Synthesis 在独立 integration worktree 中执行。
- 主分支和用户当前工作区不得作为 Agent 的默认写目标。

### 前序任务依赖

如果 Workstream B 依赖 Workstream A：

- B 不得在 A 完成前启动写操作。
- B 的 worktree 基线由调度器明确选择：
  - A 的已提交 branch；或
  - 集成分支上的已合入 commit。
- 该基线必须写入 Run 记录，不能依赖“当前磁盘恰好是什么”。

### 必测异常

- Git 不可用。
- 仓库有冲突或失败操作。
- worktree 路径已存在。
- branch 已存在。
- 基础 commit 已失效。
- Run 进程退出但 worktree 仍有未提交文件。
- Mission 取消后进程和 worktree 的收敛。
- Windows 路径、空格路径和长路径。

### 验收标准

- Mission 中三个写 Agent 不可能共享同一个工作目录。
- 每个 Run 的修改可独立查看、测试和追溯。
- 中断后可判断哪些 worktree 可以恢复、保留或清理。
- Synthesis 的所有输入都来自确定 commit，而不是浮动工作目录。

---

## 决策三：实时看板必须展示真实执行状态

### 问题

当前最小实现只有租约和心跳。心跳只能说明 Worker 进程最近还活着，不能证明：

- 正在修改哪个文件。
- 正在运行哪个测试。
- 是否陷入等待。
- 最近是否产生了有效产物。
- 显示的“当前动作”是否已经过期。

如果 UI 根据固定动画或猜测显示 Agent 行为，看板就会失去可信度。

### 决策

建立分层事实模型。UI 的每个状态必须有明确来源。

| 事实类型 | 权威来源 |
| --- | --- |
| Mission 状态 | Mission Service |
| Task 状态 | Task Service |
| Run 状态 | Run Supervisor |
| 进程是否存活 | Worker / Executor 进程 |
| 租约与心跳 | Server |
| 分支与 commit | Git / Worktree Manager |
| 当前语义动作 | Executor 提交的 Run Event |
| 文件变化 | Git status / diff |
| 测试结果 | Executor 工具结果或测试运行器 |
| Artifact | Artifact Store |

### 状态组合规则

必须区分：

```text
运行中 + 最近心跳 + 最近结构化事件
  → 可显示具体当前动作

运行中 + 最近心跳 + 无近期事件
  → 显示“Executor 在线，等待进度上报”

运行中 + 心跳过期
  → 显示“连接异常 / 租约可能过期”

进程退出 + Task 未完成
  → 显示“执行异常，正在回写失败”
```

禁止仅因心跳存在就显示“正在写代码”或“正在运行测试”。

### Run Event 模型

建议事件类型：

- `run.started`
- `worktree.ready`
- `executor.spawned`
- `action.started`
- `files.changed`
- `test.started`
- `test.completed`
- `artifact.created`
- `run.blocked`
- `heartbeat.missed`
- `executor.exited`
- `run.completed`
- `run.failed`

事件最少包含：

```json
{
  "mission_id": "mission_123",
  "run_id": "run_a",
  "sequence": 17,
  "type": "test.completed",
  "summary": "认证接口测试通过",
  "payload": {
    "command": "npm test",
    "exit_code": 0,
    "duration_ms": 18320
  },
  "created_at": "2026-12-14T08:30:00Z"
}
```

### 实时传输

- 服务端持久化所有重要 Run Event。
- UI 通过 SSE 订阅 Mission 事件。
- 每个事件具有单调递增 sequence。
- 断线重连通过游标重放。
- 高频细节日志不进入 SSE，只显示摘要和日志链接。
- 错误、阻塞、状态变化和测试结果必须持久化。
- 纯视觉动画不能制造虚假执行状态。

### 安全与可观察性

- 不展示模型完整思维链。
- 展示工具调用摘要、当前动作、文件、测试、阻塞和产物。
- 事件内容按项目权限过滤。
- 日志和 diff 下载必须继承 Mission 权限。
- 慢消费者不能阻塞 Worker 写入。

### 验收标准

- 每个 Agent 的当前动作都可以追溯到一条真实 Run Event。
- 心跳失联后 UI 在明确阈值内显示异常。
- SSE 断线重连不会丢失关键状态。
- 没有真实 Run 时，Agent 泳道必须为空或明确显示空闲。
- 页面不得用假数据填充实时状态。

---

## 决策四：Synthesis 是最难部分，必须独立设计

### 问题

Synthesis 不是把三个 branch 简单 `git merge`。真实失败包括：

- 两个 Agent 对同一接口做了不同假设。
- 前后端字段不一致。
- 两个实现重复但都无法直接删除。
- Git 自动合并成功，语义却冲突。
- 测试分别通过，合并后整体测试失败。
- Agent 修改了计划外的共享文件。
- 某个 Agent 产物缺失或不完整。
- 合并过程又需要修改代码。

因此，Synthesis 同时包含：

- 确定性 Git 集成。
- 契约一致性检查。
- 冲突定位。
- 有限范围的代码修复。
- 完整验证。
- 人工审阅。

### 决策

Synthesis 拆成两层：

```text
Synthesis Coordinator（确定性服务）
  ├── 收集 Run 与 Artifact
  ├── 校验前置条件
  ├── 按依赖顺序集成 commit
  ├── 检测 Git / 文件范围 / 契约冲突
  ├── 运行合并后验证
  └── 生成 Review Pack

Synthesis Run（有限范围 Agent）
  ├── 只处理 Coordinator 明确标记的语义冲突
  ├── 在独立 integration worktree 中工作
  ├── 不得扩展 Mission 目标
  ├── 必须补充测试
  └── 再次提交验证结果
```

Coordinator 不应把整个仓库和所有聊天记录直接交给一个 Agent，然后要求它“自行整合一切”。

### Synthesis 前置条件

只有满足以下条件才允许开始：

- 所有必需 Workstream 处于终止状态。
- 每个写 Run 已提交到确定 commit。
- worktree dirty 状态和 untracked 文件已记录。
- 必需 Artifact 已登记。
- 文件范围违规已暴露。
- 依赖图已完成拓扑检查。

### 确定性集成流程

1. 从 Mission 基础 commit 创建 integration worktree。
2. 按 Workstream 拓扑顺序集成 Run commit。
3. 每次集成后记录 commit mapping 和 provenance。
4. 每次集成后执行最低限度检查：
   - merge conflict。
   - forbidden file changes。
   - interface contract check。
   - fast tests。
5. 全部集成后运行完整测试、构建、lint 和项目要求的验证。
6. 生成 Review Pack。

文件范围完全不重叠、契约一致且测试通过的 Workstream 可以确定性自动集成。

### 何时需要 Synthesis Run

只有确定性层无法处理时才启动 Agent：

- Git conflict 需要语义决策。
- 接口契约不一致。
- 两个实现功能重叠。
- 编译或测试失败需要跨 Workstream 修改。
- 需要新增小型适配层。

Synthesis Run 的权限必须限定在：

- integration worktree。
- Coordinator 标记的冲突范围。
- 允许新增必要测试。
- 不允许自动扩大业务范围。
- 不允许直接修改主分支。

### Review Pack

最终人工验收至少需要看到：

- Mission 目标和验收标准。
- Plan 与最终结果对照。
- 每个 Run 的 commit、文件和产物。
- 每次集成的 commit mapping。
- 冲突列表及解决方式。
- 完整测试和构建结果。
- 文件范围违规。
- 未解决风险。
- 最终 diff。
- Synthesis Run 的修改范围。

### Synthesis 错误分类

- `MISSING_ARTIFACT`
- `INCOMPLETE_RUN`
- `DIRTY_WORKTREE`
- `SCOPE_VIOLATION`
- `MERGE_CONFLICT`
- `CONTRACT_MISMATCH`
- `DUPLICATE_IMPLEMENTATION`
- `VERIFICATION_FAILED`
- `SYNTHESIS_LIMIT_EXCEEDED`

这些错误不能统一折叠为“Mission failed”，否则人工无法定位责任。

### Synthesis 不得自动成功的情况

- 仍有冲突标记。
- 必需测试未运行。
- 范围外文件被修改且未解释。
- Artifact 缺失。
- 最终验收条件没有证据。
- Synthesis Run 超时或超出修改范围。

此时 Mission 进入 `needs_reconciliation` 或 `awaiting_review`，而不是 `completed`。

### 验收标准

- 三个无文件冲突的 Run 可以按确定顺序集成。
- 任意 merge conflict 都会被明确分类，而不是被静默覆盖。
- Synthesis Agent 只能修改授权冲突范围。
- 最终测试在 integration worktree 中执行。
- 没有人工接受时不会修改主分支。
- Review Pack 足以解释结果的来源和风险。

---

## 四项决策之间的关系

```text
结构化 Plan
   ↓
Worktree 隔离执行 + 真实事件
   ↓
确定性 Synthesis Coordinator
   ↓
必要时执行有界 Synthesis Run
   ↓
Review Pack + 人工验收
```

- 没有可靠 Plan，Workstream 和 Synthesis 无法判断完整性。
- 没有 Worktree，Run 的产物和修改归属不可信。
- 没有真实事件，看板无法解释执行情况和失败位置。
- 没有分层 Synthesis，三个成功 Run 仍可能产生不可交付结果。

## 实施优先级修正

相较于普通 Mission CRUD，以下能力应提前：

1. Worktree Manager 与 Git preflight。
2. Plan 数据契约和确定性校验。
3. Run Event 事实模型。
4. 确定性 Synthesis Coordinator。
5. 最后才是 Synthesis Agent 和复杂冲突自动处理。

任何阶段都不能通过 UI 伪造尚未实现的能力。
