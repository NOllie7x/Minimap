# Minimap 接入 Codex：MCP 与 Worker 实施计划

## 1. 目标

Minimap 负责保存任务、上下文、状态和协作记录；Codex 负责在代码仓库中实际执行工作。接入层要让 Codex 能够安全地领取任务、读取完整上下文、修改代码、运行验证，并把结果持续写回 Minimap。

目标工作流：

```text
用户在 Minimap 创建任务
        ↓
Codex 读取队列并领取任务
        ↓
Codex 读取 context-pack，修改代码并运行测试
        ↓
Codex 写入检查点、下一步和验证结果
        ↓
完成任务，或等待人工决定/外部依赖
```

## 2. 当前基础与缺口

当前项目已经具备：

- SQLite 任务和活动数据模型。
- HTTP API：项目、任务、状态流转、活动、协作请求和收件箱。
- `GET /api/v1/tasks/{ticket}/context-pack` 上下文摘要接口。
- Node CLI：`tools/tasks.mjs`。
- 任务版本号、幂等键和权限相关逻辑。

仍需实现：

- 面向 Codex 的 MCP `stdio` 服务。
- MCP 工具到现有 HTTP API 的参数和错误映射。
- 任务领取的并发保护和执行租约。
- worker 的执行生命周期和结果回写约定。
- Codex 的启动配置、身份配置和仓库工作目录绑定。
- 面向真实部署的身份认证和审计策略。

## 3. 总体架构

```text
┌──────────────┐       MCP / stdio        ┌──────────────┐
│ Codex        │ ◄──────────────────────► │ MCP adapter  │
│ 执行代码与测试 │                          │ 工具与鉴权     │
└──────┬───────┘                          └──────┬───────┘
       │                                         │ HTTP API
       │ 仓库、终端、测试                          ▼
       │                                  ┌──────────────┐
       └─────────────────────────────────►│ Minimap      │
                                          │ 状态与记录    │
                                          └──────────────┘
```

MCP adapter 不直接操作 SQLite，而是调用 Minimap 现有 API。这样 Web、CLI 和 Codex 共用同一套状态规则。

## 4. MCP 工具设计

第一版工具应保持小而完整：

| 工具 | 输入 | 行为 |
| --- | --- | --- |
| `minimap_context` | 可选项目 | 返回主体、能力和可见项目 |
| `minimap_queue` | 项目、状态、数量 | 返回可领取任务摘要 |
| `minimap_ticket` | `ticket`、上下文版本 | 返回任务和 context-pack |
| `minimap_start` | `ticket`、当前版本、工作目录 | 原子领取并转为进行中 |
| `minimap_update` | `ticket`、下一步、版本 | 更新当前下一步 |
| `minimap_checkpoint` | `ticket`、说明、版本 | 写入检查点和验证证据 |
| `minimap_wait` | `ticket`、原因、依赖、版本 | 转为等待并记录阻塞 |
| `minimap_done` | `ticket`、结果、验证、版本 | 写完成记录并转为完成 |
| `minimap_ask` | `ticket`、对象、问题、选项 | 发起问题或决策请求 |

所有写工具都应返回：`request_id`、`ticket`、最新 `version`、当前 `state`、`receipt` 和 `next_step`（若存在）。

## 5. Worker 生命周期

worker 可以先由 Codex 主动调用 MCP 工具实现，之后再增加后台自动领取。两种模式共用相同协议。

### 5.1 领取前

1. 调用 `minimap_context` 确认主体和能力。
2. 调用 `minimap_queue` 获取 `ready` 任务。
3. 选择有明确目标、项目和当前下一步的任务。
4. 确认本地仓库和工作目录与任务绑定。

### 5.2 执行中

1. 调用 `minimap_start`，提交任务版本和执行者。
2. 调用 `minimap_ticket` 获取最新 context-pack。
3. 在仓库中修改代码、运行相关检查。
4. 每完成一个可交接阶段，调用 `minimap_checkpoint`。
5. 长任务应调用 `minimap_update` 写入下一步。

### 5.3 结束时

- 验证通过：调用 `minimap_done`，写明变更、测试和剩余风险。
- 需要人工决定：调用 `minimap_ask`，随后调用 `minimap_wait`。
- 外部依赖未满足：调用 `minimap_wait`，填写依赖任务或阻塞原因。
- 验证失败但仍可继续：写 checkpoint，保留 `in_progress`，更新下一步。

## 6. 并发、幂等和恢复

任务领取必须避免两个 Codex 同时执行同一任务。第一版可复用现有任务版本号：写操作携带 `expected_version`，版本不匹配时返回冲突，Codex 重新读取任务后再决定是否继续。

如果引入后台 worker，再增加执行租约字段或独立 lease 表：

- `lease_owner`
- `lease_expires_at`
- `lease_heartbeat_at`

worker 重启后应通过 context-pack 恢复，而不是依赖内存状态。所有重复提交都要支持幂等键，避免重复活动、重复完成或重复协作请求。

## 7. 错误处理约定

MCP 层应把 HTTP 错误转换成稳定的机器可读错误码：

- `TASK_NOT_FOUND`：任务不存在或不可见。
- `VERSION_CONFLICT`：任务已被其他主体更新。
- `INVALID_TRANSITION`：当前状态不允许该操作。
- `DEPENDENCY_NOT_FOUND`：依赖任务不存在。
- `AUTH_REQUIRED`：主体身份缺失或无效。
- `MINIMAP_UNAVAILABLE`：服务不可访问。

错误响应应包含 `request_id` 和可执行的恢复建议。Codex 遇到版本冲突时必须先重新读取任务，不能盲目重试写操作。

## 8. 身份与安全

本地开发可使用现有 actor 机制；共享或远程部署前必须切换到可信身份：

- MCP adapter 使用固定服务主体或每个 Codex 实例的独立主体。
- Minimap 通过 OIDC 或可信网关验证主体。
- MCP 工具按项目和角色限制读取、领取和写入权限。
- 不把数据库文件直接暴露给 Codex。
- 保留所有写操作的 actor、时间、request id 和任务版本。
- 远程连接使用 HTTPS，并配置 CSRF、速率限制和超时。

## 9. 推荐目录结构

```text
minimap/
├─ mcp/
│  ├─ server.mjs          # MCP stdio 入口
│  ├─ client.mjs          # Minimap HTTP client
│  ├─ tools.mjs           # 工具定义和参数校验
│  └─ errors.mjs          # 错误映射
├─ worker/
│  ├─ policy.mjs          # 领取和结束策略
│  └─ workspace.mjs       # 仓库/工作目录绑定
└─ docs/
   └─ codex-mcp-worker-实施计划.md
```

如果优先复用现有 Node 项目，MCP server 和 HTTP client 可以先使用 JavaScript；不需要为了接入而重写 `server/index.js`。

## 10. 分阶段交付

### 阶段一：只读 MCP

- [x] 实现 `minimap_context`、`minimap_queue`、`minimap_ticket`。
- 配置 Codex 连接并验证可以读取任务和 context-pack。
- 增加工具参数和响应 schema 测试。

完成标准：Codex 能根据任务上下文准确说明目标、当前步骤、阻塞和最近活动。

### 阶段二：写入 MCP

- [x] 实现 start、update、checkpoint、wait、done、ask。
- [x] 统一版本校验、幂等键、错误码和回执。
- [x] 增加任务生命周期 MCP 集成测试。

完成标准：Codex 可以独立完成一项测试任务，并在看板中看到完整活动记录。

### 阶段三：Worker 模式

- [x] 增加任务领取策略、租约和心跳。
- [x] 绑定仓库路径和分支。
- [x] 增加租约超时恢复和 worker 重启后的租约查询。
- [x] 提供 `worker/index.mjs` 的领取、状态、心跳和释放命令。
- [x] 增加自动执行器、失败回写策略和执行日志。

完成标准：worker 重启后能从 context-pack 恢复，且不会重复执行已被其他主体领取的任务。

### 阶段四：共享部署

- [x] 接入可信网关签名身份并防止 nonce 重放。
- [x] 配置静态 Origin 校验、速率限制和安全响应头。
- [x] 提供 HTTPS 网关部署与网络边界说明。
- [x] 增加内置 OIDC JWT/JWKS 令牌校验。
- [x] 增加浏览器 OIDC Authorization Code + PKCE 和签名会话。
- [ ] 增加多实例共享限流和 nonce 存储。
- [ ] 完成正式备份和恢复演练。

完成标准：多个 Codex 实例和用户可以安全协作，越权读取和写入会被拒绝并留下审计记录。

## 11. 验收清单

- [x] MCP server 可以通过 stdio 启动并完成握手。
- [x] Codex 可以读取任务队列和 v2 context-pack。
- [ ] 领取任务具有版本保护或租约保护。
- [ ] 每个写操作都返回 receipt、request id 和最新版本。
- [ ] checkpoint、等待、完成和协作请求在 Web 页面可见。
- [x] 版本冲突、权限错误和服务不可用都有稳定错误码。
- [ ] worker 中断后可以恢复，不会重复写入结果。
- [x] 有 API、MCP 和完整生命周期集成测试。
- [ ] 远程部署已启用可信身份、HTTPS 和审计。

## 12. 第一项实际开发任务

先实现阶段一：在 `mcp/` 下增加 Node MCP stdio server，封装三个只读工具，并用临时 Minimap 服务验证：

1. 启动 MCP server。
2. 完成 MCP 握手和工具发现。
3. 调用 `minimap_context`。
4. 调用 `minimap_queue`。
5. 调用 `minimap_ticket` 并校验 context-pack v2 结构。

只读链路稳定后，再实现写入工具和 worker，避免在执行协议、状态流转和认证都未确定时同时引入自动化副作用。
