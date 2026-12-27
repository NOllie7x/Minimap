# ADR-0004：Profile、Adapter、Subagent 与凭证的统一失败关闭边界

> 状态：已接受，作为 v0.3 阶段 2.2–2.4 的实现约束
>
> 日期：2026-12-27
>
> 起点：`7d1059af63e36ffaa81a78efb5c3d8b1bb004f15`；Schema v11
>
> 关联：[Adapter、Subagent 与安全边界报告](../runtime-adapter-subagent-security-report.md)、[ADR-0003](0003-runtime-capability-evidence.md)

## 背景

阶段 2.1 已建立三态能力矩阵、证据门槛和不可变 Profile/Run 绑定，但没有真正被调用的 Adapter 启动边界。继续之前必须解决四个问题：

1. Profile 的新控制字段如何在不破坏旧数据时版本化。
2. 谁有权限把 Runtime 快照、身份、租约、工作区、预算、凭证和 Adapter 组合成一次启动。
3. 原生 Subagent 能力和分层资源限制由谁解释，哪些只能留给后续调度器。
4. 凭证如何不在 SQLite、Profile、日志、事件或错误中出现，同时让启动门禁真正检查绑定。

## 决策

### 1. 新 Profile 使用显式 v2 契约，旧数据只读兼容

`capabilities.profile_config_version=2` 开启严格校验。v2 同时声明：

- `requirements`：只能为 `supported` 或 `unsupported` 的能力要求；
- `subagent_policy`：默认关闭，显式开启时必须有深度、并发、总数、工具和四项子预算；
- `execution_policy`：超时秒数、最大重试、退避秒数和取消方式；
- `permissionScope.schema_version=2`：工具、读写路径、禁止操作、网络和外部副作用；
- `budget.schema_version=2`：`tokens`、`cost_micros`、`wall_time_seconds`、`turns`。

预算字段缺失非法；零值表示没有该资源额度，而不是“无限”。`cost_micros` 是货币单位的百万分之一。旧 Profile 和旧 Run 快照仍可读取，但没有 v2 契约时不能由新 Adapter 启动。

### 2. 统一启动入口只信任服务端上下文

`createMissionRunLauncher()` 接收服务端生成的带私有 Symbol 的受信上下文。调用参数不能覆盖 Project、Mission、Actor 或 Adapter。启动顺序固定为：

```text
读取 Run/Mission/Dispatch
→ 验证租约和执行身份
→ inspectSnapshot + compareRequirements
→ 验证 Adapter 身份与能力指纹
→ 验证权限、网络、Subagent、预算、凭证绑定、工作区与 Adapter 强制能力
→ beginRunLaunch 事务发放唯一许可
→ 仅在许可生效时解析凭证并启动外部边界
→ confirmRunStarted
→ 规范事件与用量
→ 退出、失败、取消确认或 uncertain
```

预判拒绝必须在发放许可前发生。许可重放永不再次启动。数据库写事务不跨外部进程或网络调用。

生产注册表 `server/runtime-adapter-registry.js` 当前为空。Codex 0.180.0、真实 API Provider 和模拟 Adapter 都不自动进入生产注册表；生产 HTTP 入口在能力、权限等前置条件通过后仍以 `ADAPTER_UNAVAILABLE` 拒绝。测试矩阵和模拟 Adapter 仅存在于 `tools/`。

### 3. Adapter 必须明确声明可强制边界

Adapter 是受信代码，但“声明支持”不等于“能强制执行”。启动前要求其可信注册信息明确具备：

- 工作区包含检查；
- 环境白名单；
- 输出上限；
- 可靠取消；
- 网络工具限制；
- 预算强制或完整用量核算。

缺少任一项即返回 `RUNTIME_CAPABILITY_UNMET`，不启动。CLI 和 API 工厂默认不授予这些能力；只有经过审查的具体 Adapter 注册可以显式提供。

外部返回用量超过 Run 或 Mission 预算时，不得按成功退出处理；用量事件先落库，Run 以 `BUDGET_EXHAUSTED` 失败。Adapter 自报的“验证通过”永远改写为独立验证待定，退出码 0 只进入 `blocked/exited`。

### 4. 原生 Subagent 默认关闭且不能静默降级

没有 Subagent 要求时，单 Agent 路径不依赖 `native_subagents`。任务或 Profile 明确要求 Subagent 时：

- `native_subagents` 必须达到行为级 `supported`；
- `context_isolation` 必须独立达到 `supported`；
- 指定子模型还要求 `subagent_model_override=supported`；
- 详细事件要求 `subagent_event_stream=supported`，否则只返回可信聚合；
- 共享或未知文件系统不允许子 Agent 写入；只有明确隔离才允许；
- Adapter 必须保证深度、并发、速率、预算和取消约束，否则拒绝开启。

阶段内由 `createSubagentBudgetController()` 在单个可信 Adapter 调用中强制最大深度、并发、总数、父级剩余预算、幂等预留/结算及父取消级联。跨重启持久调度仍属于后续 Scheduler，不得据此声称已实现持久调度器。

### 5. 凭证使用不透明安全引用，当前 Windows 后端为 DPAPI

数据库与 Run 快照只保存 `keychain:` 等既有允许前缀的不透明引用，不保存明文。Windows 使用当前用户范围 DPAPI 加密文件信封；其他平台或后端不可用时直接拒绝，不回退明文。外层只保存非秘密绑定元数据，内层密文再次绑定同一元数据，启动前先检查绑定，仅在许可生效后的执行边界短暂解密。

凭证绑定包含 Project、Provider、Executor、Model、Profile、Role、权限摘要、当前 Worker 和 Mission。`env:` 旧引用保留数据可读性，但安全存储 Adapter 不解析真实环境变量凭据。

### 6. 生产路径与测试路径分离

- MCP 新增 `minimap_run_context`、`minimap_run_event`、`minimap_run_artifact`，身份来自已认证 HTTP 主体，绑定 Project、Mission、Run、Worker、租约代际、阶段、工具和资源。
- 越权、过期代际、错误阶段、路径逃逸和伪造生命周期事件在业务写入前拒绝；必要拒绝以独立事务写入 `security.permission_denied`。
- 审计写入失败也不能把拒绝改成放行。
- 生产 Launch/Cancel/Status 入口调用同一启动器，但当前空注册表保持失败关闭。
- 旧 Task 租约、旧 Worker 和旧 MCP 工具保留；旧入口仍不能更新 Mission Task。

### 7. v11 下已发许可的启动失败保守进入不确定状态

Migration 11 的派发状态机不允许 `starting → closed`。因此 Adapter 在已经获得启动许可后报告失败时，不能伪装成“从未许可”，也不能删除许可历史。系统记录 `run.launch_failed`、清空执行租约、进入 `uncertain` 并创建恢复决策，保留名额直到人工确认旧进程与会话均已停止。

可在许可前完成的 Adapter 预检失败仍直接拒绝，不产生许可或外部调用。若要允许 `starting → closed`，必须新增前向迁移并重做 v11→v12、回滚、恢复与摘要演练；本轮不修改已发布迁移。

## 备选方案及拒绝原因

- **让请求直接传 Actor、Adapter 或能力状态**：会把模型/客户端自述变成授权来源，拒绝。
- **在 Profile 中直接存 Key 或从环境变量读取真实 Key**：扩大泄漏面并使历史快照不可安全归档，拒绝。
- **把测试能力行加入生产目录**：会用测试证据伪装真实 Runtime 能力，拒绝。
- **默认相信 Adapter 自报布尔值**：无法区分已实现与仅声明，拒绝；改为显式受信注册和启动门禁。
- **共享文件系统时允许并行写**：上下文隔离不能替代文件系统隔离，拒绝。
- **为 `starting → closed` 直接改写 Migration 11**：破坏已发布迁移，拒绝。

## 后果

正面：

- 生产路径不会启动任何尚未通过行为与控制审查的 Runtime。
- Profile 演进、Run 历史、派发许可和恢复语义分离。
- 敏感凭证不进入数据库、事件、错误或诊断可见记录。
- 权限、预算和 Subagent 越权均有稳定拒绝与回归证据。

代价与剩余工作：

- 真实 Codex/DeepSeek 执行在完成受控实验并实现对应 Adapter 前保持不可用。
- 阶段内 Subagent 预算控制器为进程内边界，跨重启持久 scheduler 尚未实现。
- 已发许可后的启动失败需要人工核实，可能比立即关闭占用名额更久。
- 部署级日志文件和诊断包到阶段 11 再接入统一脱敏。
