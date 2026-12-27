# Minimap MCP

该 stdio 服务把 Minimap HTTP API 封装为 MCP 工具。

读取工具：

- `minimap_context`：当前主体、能力和可见项目。
- `minimap_queue`：读取任务队列，默认只返回 `ready` 任务。
- `minimap_ticket`：读取单张任务及 context-pack，默认使用 v2。
- `minimap_run_context`：读取 Mission Run 身份、当前租约代际和最小权限摘要。

写入工具：

- `minimap_start`：以当前版本开始任务。
- `minimap_update`：更新当前下一步。
- `minimap_checkpoint`：写入检查点和验证证据。
- `minimap_wait`：进入等待，可指定阻塞任务。
- `minimap_done`：写入完成结果。
- `minimap_ask`：发起 Question、Decision 或 FYI 请求。
- `minimap_run_event`：在 Mission Run 的有效租约、阶段与 `mcp_tool` 权限内追加规范事件；稳定事件 ID 支持重复回执，sequence 必须严格递增。
- `minimap_run_artifact`：校验 Run 身份、租约、工具、相对路径、大小和 checksum 后登记 Artifact 元数据。

适配器不直接访问 SQLite。普通 Task 写操作要求 `expected_version` 并使用确定性幂等键；Mission Run 写操作要求当前 `expected_generation`，Actor 只取自已认证 HTTP 主体，不能通过参数伪造。Run 工具不能仅凭 Ticket/Run ID 获得跨 Project、Mission 或当前 Worker 的权限；越权与敏感拒绝写入独立审计。

## 启动

先启动 Minimap HTTP 服务：

```powershell
npm start
```

可以使用 Codex MCP 管理命令注册：

```powershell
codex mcp add minimap `
  --env MINIMAP_URL=http://127.0.0.1:8765 `
  --env MINIMAP_ACTOR=codex-mcp `
  --env MINIMAP_TIMEOUT_MS=10000 `
  -- "C:\Program Files\nodejs\node.exe" `
  "D:\Minimap\mcp\server.mjs"
```

也可以直接使用 stdio 命令：

```text
node D:\Minimap\mcp\server.mjs
```

可用环境变量：

```text
MINIMAP_URL=http://127.0.0.1:8765
MINIMAP_ACTOR=codex-mcp
MINIMAP_TIMEOUT_MS=10000
MINIMAP_CLIENT_AUTH_MODE=local
```

`MINIMAP_ACTOR` 决定可见项目和任务范围，也决定能够执行哪些写操作。当前本地身份机制不提供可信认证，不要将 Minimap 直接暴露到公网。

若 Minimap 使用 `trusted-header` 模式，MCP 客户端也要切换认证方式：

```text
MINIMAP_CLIENT_AUTH_MODE=trusted-header
MINIMAP_TRUSTED_HEADER_SECRET=<与服务端一致的至少 32 字节随机值>
```

适配器会为每个请求生成新的时间戳、nonce 和 HMAC 签名。该密钥具有以 `MINIMAP_ACTOR` 身份访问 Minimap 的能力，只能提供给受信任的本机服务，不能写入 Git 或传给不可信执行器。

当 Minimap 使用 OIDC 模式时，可通过短期 Bearer token 认证：

```text
MINIMAP_CLIENT_AUTH_MODE=oidc
MINIMAP_OIDC_TOKEN_FILE=C:\secure\minimap-token
```

也可以直接设置 `MINIMAP_OIDC_TOKEN`，但令牌文件更适合由外部进程刷新。OIDC 身份由服务端验证的 JWT `sub` claim 决定。

写入前需要由项目负责人或管理员把 MCP 主体加入项目：

```http
POST /api/v1/projects/{项目前缀}/members
x-minimap-actor: {项目负责人或管理员}

{
  "subject_id": "codex-mcp",
  "role": "writer"
}
```

## 验证

```powershell
npm run mcp:test
```

服务日志必须写入标准错误；标准输出仅用于 JSON-RPC 消息。
