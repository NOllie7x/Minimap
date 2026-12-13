# Minimap Worker

Worker CLI 负责任务租约，不负责执行代码。实际 Codex 或其他执行器领取任务后，通过 MCP 读取 context-pack、修改代码并写回检查点。

`run` 命令会领取或恢复任务、启动执行器、在运行期间维持心跳，并监督成功、失败、超时和中断。

## 命令

查询当前主体持有的租约：

```powershell
node worker/index.mjs status
```

领取一个可写项目中的 `ready` 任务：

```powershell
node worker/index.mjs claim --project MCPLIVE --workspace C:\work\repo --ttl 300
```

也可以指定任务：

```powershell
node worker/index.mjs claim --ticket MCPLIVE-2 --workspace C:\work\repo --ttl 300
```

延长租约：

```powershell
node worker/index.mjs heartbeat MCPLIVE-2 <expected-version> --ttl 300
```

主动释放并让任务回到 `ready`：

```powershell
node worker/index.mjs release MCPLIVE-2 <expected-version>
```

## 自动执行

使用 Codex 作为执行器：

```powershell
node worker/index.mjs run `
  --project MCPLIVE `
  --workspace C:\work\repo `
  --executor "C:\path\to\codex.exe" `
  --executor-arg=exec `
  --executor-arg=--ephemeral `
  --executor-arg=--json `
  --executor-arg=- `
  --once `
  --ttl 300 `
  --heartbeat-seconds 20 `
  --task-timeout 1800
```

省略 `--once` 时会持续轮询。其他参数：

- `--ticket TICKET`：只领取指定任务。
- `--poll-seconds 2`：没有任务时的轮询间隔。
- `--max-tasks 1`：本次进程最多处理多少任务。
- `--log-dir PATH`：执行器日志目录，默认 `var/worker/`。
- `MINIMAP_WORKER_EXECUTOR`：默认执行器路径。
- `MINIMAP_WORKER_EXECUTOR_ARGS`：JSON 字符串数组形式的默认参数。

执行器通过标准输入收到任务提示，并获得以下环境变量：

```text
MINIMAP_URL
MINIMAP_ACTOR
MINIMAP_WORKER_TICKET
MINIMAP_WORKER_WORKSPACE
MINIMAP_WORKER_BRANCH
MINIMAP_WORKER_TASK_VERSION
```

执行器非零退出、输出后仍未把任务推进到 `done`/`waiting`/`parked`，或者运行超时，Worker 会：

1. 写入失败检查点。
2. 把任务转为 `waiting`。
3. 清除租约并记录失败原因。

执行器日志和执行状态写入 `var/worker/TICKET-时间.log`。

## 恢复规则

- 领取操作原子地把任务从 `ready` 转为 `in_progress`，并记录租约持有人、工作目录、分支、心跳和到期时间。
- 同一任务已有有效租约时，其他 worker 无法再次领取。
- 同一 worker 重试指定任务领取时，会拿回自己仍然有效的租约。
- worker 重启后先执行 `status`，可以恢复自己尚未过期的任务。
- 租约过期后，下一次领取会先把任务恢复为 `ready`，增加任务版本，并写入 `lease_expired` 活动。
- `done`、`wait`、`park`、`transfer` 等结束进行中状态的操作会清理租约。
- 持续运行时，执行器退出但任务仍为 `in_progress` 会被视为失败，而不是留给下一个 worker 盲目重试。
- `SIGINT`/`SIGTERM` 会终止执行器并释放仍由当前 worker 持有的租约。

## 身份

`MINIMAP_ACTOR` 或 `MINIMAP_WORKER_ACTOR` 指定 worker 身份。该主体必须是目标项目的 writer、manager 或 admin。

共享部署中还需设置：

```text
MINIMAP_CLIENT_AUTH_MODE=trusted-header
MINIMAP_TRUSTED_HEADER_SECRET=<与服务端一致的至少 32 字节随机值>
```

Worker 和执行器会继承该环境。HMAC 密钥只能提供给受信任的 worker 进程；不可信代理不应获得可任意选择身份的签名密钥。
