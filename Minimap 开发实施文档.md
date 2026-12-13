# Minimap 开发实施文档

项目名称：Minimap

版本：v0.1（初步落地版）  
日期：2026-12-11  
依据：[Minimap 中文项目指南—架构、任务流转与自托管部署.md](./Minimap%20中文项目指南—架构、任务流转与自托管部署.md)

## 1. 文档定位与范围

本文是 Minimap 初步落地阶段的开发与交付依据，目标是把“人和编程代理共享一套可交接工作记录”的设计，落成一个可在单机或小团队环境运行的最小可用系统。

本文以 Minimap 当前代码、数据模型、状态流转和运维边界为依据，说明后续实施方式。示例编号和测量值仅用于说明操作；所有生产配置、身份信息和性能指标必须在实际环境中重新验证。

本阶段交付以下能力：

- 项目和工单的创建、查询、更新、转派、等待、恢复、完成与重新打开。
- 当前步骤与历史活动分离保存，支持 Checkpoint、Handoff、Question、Decision、FYI。
- DRI、项目成员、项目可见性和最小权限控制。
- 浏览器 Web 界面、CLI 和 MCP 适配器共享同一套服务端规则。
- SQLite 单机部署；保留切换 PostgreSQL 的数据访问边界。
- 健康检查、备份恢复、迁移、审计式活动查询和基础通知。

本阶段暂不把以下内容作为首个可上线版本的硬依赖：复杂的自动唤醒执行器、完整 OIDC 生产接入、Raft 第三方注册、公开 Knowledge 发布、Web Push、跨实例高可用和经过生产负载证明的 SLA。它们会保留扩展接口和后续任务。

## 2. 产品目标与成功标准

### 2.1 核心问题

跨会话或跨执行者交接时，接手人需要在一张工单上快速回答：

1. 这件事要达成什么结果？
2. 当前由谁负责，当前处于哪个状态？
3. 已经验证了什么，证据在哪里？
4. 当前阻塞谁或等待什么？
5. 下一步是什么，谁可以做决定？

系统必须把“当前应该做什么”和“过去已经知道什么”分别建模：当前步骤写入任务/交接字段，发现和证据写入活动与检查点，状态变化写入事件。

### 2.2 首个验收目标

在一次性开发环境中完成以下闭环：

```text
创建项目
  -> 创建 OPS-1 工单并给出首个步骤
  -> DRI 开始工作
  -> 写入 checkpoint（发现、证据、未决问题）
  -> 更新下一步
  -> 因依赖进入 waiting
  -> 依赖工单完成后回到 ready
  -> 重新开始并完成
  -> 在网页、CLI、API、MCP 中读到一致的结果
```

成功标准：

- 所有状态变化有 actor、时间、备注和请求回执。
- 同一用户不能读取无权项目或私有工单的内容；无权单项查询返回 404。
- 普通工单完成后，日常编辑被锁定；需要先 Reopen。
- SQLite 数据库和附件可备份，并能在空环境恢复后读回原工单与活动。
- 核心自动化测试和构建检查在干净环境通过。

## 3. 约束、假设与待确认项

### 3.1 已知约束

- Python 3.11+，服务端采用 Flask；前端采用 React、Vite 和 TypeScript/JavaScript 现有方案。
- 服务端、共享客户端、CLI、MCP 是独立可打包组件，但核心业务规则必须只保留一份。
- SQLite 是开发和小规模自托管的默认后端；数据库访问通过 Repository/Service 边界隔离，以便加入 PostgreSQL。
- 所有写操作使用服务端认证和授权，不允许前端直接改库。
- API 路径支持挂载前缀，例如 `/minimap/api/v1/...`；反向代理必须保留完整路径并校验上游令牌。

### 3.2 初始假设

- 初期部署面向单团队、单实例、低到中等并发。
- 第一阶段使用本地文件系统保存附件；附件目录与数据库必须一起备份。
- 初期身份可使用本地开发身份或预置成员映射；生产身份优先采用 OIDC，代理写入再接 Raft/签名动作。
- 任务编号按项目递增，例如 `OPS-1`；编号不因删除或迁移而复用。
- 业务时间统一存储为 UTC，展示时按用户界面时区格式化。

### 3.3 开工前必须确认

以下问题会影响生产设计，应在进入正式部署前记录决定：

| 问题 | 默认决定 | 影响 |
| --- | --- | --- |
| 首个身份方式 | 开发环境本地身份；生产环境 OIDC | 决定登录、成员准入和撤权实现 |
| 代理是否需要无人值守写入 | MVP 暂不依赖，先支持签名动作接口 | 决定 Raft 注册和密钥管理范围 |
| 附件容量及保留期 | 单文件 50 MB，默认永久保留 | 影响限流、备份和对象存储迁移 |
| 目标规模 | 单实例 1～20 人、10 万工单以内作为初测假设 | 影响 SQLite/ PostgreSQL 切换时机 |
| 恢复指标 | 开发环境 RPO 24h、RTO 4h；生产需重新确认 | 影响备份频率和演练 |
| 是否公开 Knowledge | MVP 关闭 | 影响匿名访问路径和内容审查 |

## 4. 总体架构

```mermaid
flowchart LR
  UI[React Web] --> GW[HTTPS 反向代理]
  CLI[tasks CLI] --> Client[共享客户端]
  MCP[minimap-mcp] --> Client
  Client --> GW
  GW --> API[Flask API]
  API --> Auth[身份与授权]
  API --> Core[任务核心与状态机]
  Core --> Repo[Repository]
  Repo --> DB[(SQLite / PostgreSQL)]
  API --> Files[附件存储]
  API --> Jobs[可选调度与通知]
```

### 4.1 分层职责

| 层 | 责任 | 禁止事项 |
| --- | --- | --- |
| Web | 展示队列、工单、活动、收件箱；提交用户操作 | 不在浏览器实现权限判定或直接写库 |
| CLI/MCP | 把人或代理的操作转换为统一请求；显示回执和错误 | 不复制状态迁移规则 |
| HTTP API | 认证、输入校验、调用应用服务、统一错误格式 | 不把 SQL 和业务状态散落在路由中 |
| 应用服务 | 编排任务、活动、通知、权限和事务 | 不依赖具体 Flask 请求上下文 |
| 核心域 | 状态机、编号、权限决策、幂等语义、事件生成 | 不直接处理 HTML 或外部身份协议 |
| Repository | 数据库读写、事务、迁移适配 | 不决定用户是否有权执行动作 |
| Worker/Jobs | 定时提醒、依赖解除、通知投递、清理 | 不绕过应用服务写业务表 |

### 4.2 建议目录

```text
minimap/
  apps/
    server/
      minimap_server/
        api/                 # HTTP 路由与序列化
        domain/              # 状态机、实体、权限策略
        services/            # 用例编排
        repositories/        # SQLite/PostgreSQL 实现
        auth/                # 本地、OIDC、签名主体
        storage/             # 附件与备份边界
        migrations/
      tests/
    client/
    cli/
    mcp/
  web/
  docs/
  tools/
  docker/
```

## 5. 领域模型与数据设计

### 5.1 核心实体

| 实体 | 关键字段 | 说明 |
| --- | --- | --- |
| `projects` | `id`, `prefix`, `title`, `visibility`, `owner_id`, `created_at` | 项目命名空间与可见性边界 |
| `tasks` | `id`, `project_id`, `project_number`, `record_kind`, `title`, `brief`, `dri_id`, `state`, `priority`, `due_at`, `current_step`, `version` | 工单当前快照；对外编号由 `prefix-number` 生成 |
| `task_events` | `id`, `task_id`, `action`, `actor_id`, `at`, `from_state`, `to_state`, `note`, `waiting_on`, `context_json`, `request_id` | 状态变化及业务活动；用于历史读取和排障 |
| `task_steps` | `id`, `task_id`, `position`, `text`, `status`, `started_at`, `completed_at`, `completed_by`, `result` | 可选检查清单 |
| `task_goals` | `task_id`, `metric`, `target_value`, `target_at`, `status` | 可衡量目标 |
| `task_dependencies` | `task_id`, `blocked_by_task_id`, `condition`, `resolved_at` | 阻塞关系；禁止自依赖和环 |
| `peer_asks` | `id`, `task_id`, `request_type`, `recipient_id`, `question`, `options_json`, `answer_json`, `status` | Question/FYI/Decision |
| `worker_runs` | `id`, `task_id`, `worker_type`, `worker_handle`, `actor_id`, `status`, `result_json` | 委派执行，不替代主工单验收 |
| `memberships` | `project_id`, `subject_id`, `role`, `status` | 项目角色与准入 |
| `attachments` | `id`, `task_id`, `event_id`, `storage_key`, `sha256`, `size`, `content_type` | 内容与元数据分离 |
| `notifications` | `id`, `recipient_id`, `kind`, `task_id`, `peer_ask_id`, `read_at` | Inbox 与通知投递 |

### 5.2 状态枚举

```text
ready -> in_progress -> done
  |          |
  |          +-> waiting -> in_progress
  |          +-> human_review -> ready
  +-> parked -> ready
ready/in_progress/parked -> transferred -> ready
done/closed -> reopened -> ready
```

实现时使用显式迁移表，而不是允许任意字符串更新：

| 动作 | 允许起点 | 目标 | 必填参数 |
| --- | --- | --- | --- |
| `add` | 无 | `ready` | `title`, `step`, `project` |
| `start` | `ready` | `in_progress` | `note` |
| `update` | `in_progress` | `in_progress` | `next_step` |
| `checkpoint` | 任意未关闭状态 | 状态不变 | `note`，可选 `details`, `links` |
| `wait` | `in_progress`, `waiting` | `waiting` | `waiting_on` 或依赖 |
| `resume` | `waiting` | `in_progress` | `note` |
| `park` | `ready`, `in_progress`, `waiting` | `parked` | `reason`, `remind_at` 或解除条件 |
| `unpark` | `parked` | `ready` | `note` |
| `transfer` | `ready`, `in_progress` | `ready` | `new_dri_id` |
| `done` | `in_progress` | `done` | `result`, `evidence` |
| `reopen` | `done`, `closed` | `ready` | `reason` |

服务端必须在同一事务中完成状态变更、事件写入、版本递增和必要通知。使用乐观并发控制：客户端提交 `expected_version`，版本不匹配返回 `409 TASK_VERSION_CONFLICT`，响应包含最新摘要，避免覆盖他人更新。

### 5.3 活动与当前步骤

- `tasks.current_step` 表示接手人现在要做的事，读取工单时默认返回。
- `task_events` 保存事实和历史，`checkpoint` 记录发现、证据、风险和未决问题。
- `update` 只在下一步改变时使用；测量结果和证据应使用 `checkpoint` 或带 `context` 的活动。
- 活动默认不可物理删除；如确需删除，必须有独立权限、理由和删除事件。MVP 可只实现管理员软删除。

## 6. 权限与身份

### 6.1 三层检查

每次请求依次执行：

1. 网关检查请求是否进入站点，并验证上游令牌。
2. 服务端确认主体身份、会话状态和主体类型（人、代理、系统任务）。
3. 授权策略根据项目成员关系、工单 DRI、动作类型、工单状态和目标主体做出决定。

### 6.2 初始角色

| 角色 | 读取 | 写入自己工单 | 代他人推进 | 项目设置 | 成员管理 |
| --- | --- | --- | --- | --- | --- |
| `viewer` | 可见项目 | 否 | 否 | 否 | 否 |
| `member` | 可见项目 | 是 | 按项目策略 | 否 | 否 |
| `writer` | 可见项目 | 是 | 指定动作 | 有限 | 否 |
| `manager` | 项目全部 | 是 | 是 | 是 | 可管理 |
| `admin` | 全局 | 是 | 是 | 是 | 是 |

权限判定必须以稳定主体 ID 为准，不以邮箱、显示名或请求中的 DRI 文本为准。私有项目、其中的工单、活动、Knowledge 和 Inbox 都继承项目可见范围；对无权对象使用 404，避免泄露对象存在性。

### 6.3 身份路线

- 本地开发：固定开发主体，仅允许绑定本地开发数据库。
- 生产人类用户：OIDC Authorization Code + PKCE；启动时显式配置 issuer、client、回调和准入成员。
- 代理/CLI/MCP：签名动作或已认证 HTTPS 客户端；密钥放在运行环境的专用目录或密钥管理系统中。
- 任何模式都要提供撤权：撤销成员关系后，下一个请求立即重新检查，不依赖前端缓存过期。

## 7. API 设计

### 7.1 约定

- 基础路径：`/api/v1`，支持部署挂载前缀。
- JSON 使用 `snake_case`；时间为 ISO 8601 UTC。
- 写请求接受 `Idempotency-Key`；服务端保存请求结果至少 24 小时。
- 所有响应带 `request_id`；写响应带 `receipt`、新版本和 `next_step`（若存在）。
- 统一错误格式：

```json
{
  "error": {
    "code": "TASK_VERSION_CONFLICT",
    "message": "任务已被其他人更新",
    "details": {"current_version": 8}
  },
  "request_id": "req_..."
}
```

### 7.2 只读接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/context` | 当前看板、主体、能力和版本 |
| `GET` | `/projects` | 可见项目列表 |
| `GET` | `/tasks` | 队列查询，支持 `project`, `state`, `dri`, `cursor` |
| `GET` | `/tasks/{ticket}` | 工单摘要、当前步骤、最近活动、权限 |
| `GET` | `/tasks/{ticket}/events` | 分页历史活动 |
| `GET` | `/notifications/inbox` | 当前主体待处理 Question/Decision/FYI |
| `GET` | `/reports` | 当前工作、等待、逾期和完成视图 |
| `GET` | `/healthz` | 进程健康，不检查数据库完整可写性 |
| `GET` | `/readyz` | 数据库、迁移和关键依赖已就绪 |

### 7.3 写接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/projects` | 创建项目 |
| `POST` | `/tasks` | 创建工单并写入 `add` 事件 |
| `POST` | `/tasks/{ticket}/transitions` | `start`, `wait`, `resume`, `park`, `unpark`, `transfer`, `done`, `reopen` |
| `POST` | `/tasks/{ticket}/activity` | `log`, `checkpoint`, `handoff`, `update` |
| `POST` | `/tasks/{ticket}/peer-asks` | 创建 Question/FYI/Decision |
| `POST` | `/peer-asks/{id}/answer` | 指定接收者回答请求 |
| `POST` | `/tasks/{ticket}/steps` | 新增或调整清单 |
| `POST` | `/tasks/{ticket}/attachments` | 上传附件并校验哈希 |
| `POST` | `/tasks/{ticket}/watchers` | 订阅 Summary 或 Inbox 通知 |

### 7.4 分页与重试

列表接口使用稳定排序（`created_at DESC, id DESC`）和不透明 cursor。连接断开后不得盲目重放写请求：先用 `Idempotency-Key` 查询回执，或按工单状态、事件 request_id 查证。数据库写入结果未知时返回明确错误码，客户端把“已提交但未确认”与“明确拒绝”分开处理。

## 8. CLI 与 MCP

### 8.1 CLI 最小命令集

```text
tasks context
tasks project list
tasks add TITLE --project OPS --brief TEXT --step TEXT
tasks list [--project OPS] [--state ready]
tasks show OPS-1
tasks start OPS-1 NOTE
tasks log OPS-1 NOTE --checkpoint --details TEXT
tasks update OPS-1 NEXT_STEP
tasks wait OPS-1 WAITING_ON [--blocked-by OPS-2]
tasks resume OPS-1 NOTE
tasks ask OPS-1 --type decision --to SUBJECT --question TEXT
tasks done OPS-1 RESULT
tasks reopen OPS-1 REASON
tasks capabilities
```

CLI 只负责参数解析、认证连接、输出和错误翻译。所有命令都调用 HTTP/签名客户端；本地管理数据库、迁移等运营命令单独标注并限制权限。

### 8.2 MCP 工具最小集

```text
minimap_context
minimap_queue
minimap_ticket
minimap_start
minimap_update
minimap_checkpoint
minimap_wait
minimap_resume
minimap_done
minimap_ask
```

MCP 工具参数必须带类型、描述和状态前置条件。工具返回 `receipt`、`next_step`、`request_id`；宿主不得把工具调用成功等同于业务完成，必须根据回执和最新工单状态决定下一步。

## 9. Web 端功能

首版页面按工作闭环设计：

- 登录/当前身份页：显示看板 URL、主体、项目和能力。
- Queue：按项目、状态、负责人、优先级和逾期筛选；支持 cursor 翻页。
- Ticket：当前步骤置顶，状态、DRI、目标、依赖、最近活动和完整历史分区显示。
- Activity composer：`update`、`checkpoint`、`handoff`、`Question`、`Decision` 使用不同表单。
- Inbox：按待答复和仅通知分类，回答后回写原工单。
- Reports：当前工作、等待、逾期、近期完成；只呈现用户可见数据。
- Admin：项目、成员、备份状态和系统健康，仅管理员可见。

前端不缓存会影响权限的事实超过短时间；切换项目、打开工单和提交写入前都由服务端重新判定。提交后依据服务端返回的新版本更新本地状态，冲突时显示差异并要求重新读取。

## 10. 自托管方案

### 10.1 开发环境

要求：Python 3.11+、uv、Node.js 20.19+ 或受支持的 22.12+、pnpm 10.x。

```sh
uv sync --frozen
pnpm --dir web install --frozen-lockfile
pnpm --dir web run build
uv run ./tasks --config ./config/dev.toml serve --db ./var/minimap.sqlite --port 8765
```

开发环境使用本地身份和临时项目；禁止把真实生产凭据写入 `.env` 或提交到仓库。

### 10.2 单机生产起步

推荐组件：HTTPS 反向代理、Waitress/等价 WSGI 服务、SQLite 文件、附件目录、定时备份任务。服务和备份运行账户分离；数据库、附件、会话目录和配置密钥放在明确的持久路径。

必须配置：

```text
MINIMAP_PUBLIC_URL=https://example.org/minimap
MINIMAP_PORTAL_UPSTREAM_TOKEN=<随机高熵值>
MINIMAP_DB_PATH=/srv/minimap/data/minimap.sqlite
MINIMAP_ATTACHMENT_DIR=/srv/minimap/data/attachments
MINIMAP_CONFIG=/srv/minimap/config/server.toml
```

网关转发完整挂载路径和 `X-Portal-Upstream-Token`；仅允许 HTTPS。外部管理端口不直接暴露 Flask 服务。

### 10.3 PostgreSQL 切换条件

出现以下任一情况时评估 PostgreSQL：多实例、并发写入明显增加、需要数据库级高可用、备份窗口超过目标、SQLite 锁等待影响用户。迁移流程为停写、完整备份、导入空目标、校验工单/事件/附件哈希、切换只读验证、恢复写入。不要让新 schema 被旧服务直接读取。

### 10.4 备份与恢复

- SQLite：执行一致性快照，备份数据库、附件目录、配置模板和版本信息。
- PostgreSQL：使用数据库原生备份，附件按对象/文件存储策略备份。
- 每次备份记录时间、版本、大小、哈希和成功状态。
- 每月至少一次在临时目录做恢复演练，验证能读取一张工单、全部事件和一个附件。
- 恢复后先只读启动并检查 `/readyz`，再开放写入。

## 11. 测试与质量门禁

### 11.1 单元测试

- 状态迁移表：合法迁移、非法迁移、终态锁定、Reopen。
- 编号分配：并发创建、空缺编号、旧前缀兼容。
- 权限：角色、DRI、指定 Decision 接收者、跨项目操作、私有项目 404。
- 幂等和乐观锁：重复 key、版本冲突、未知写入结果。
- 依赖图：自依赖、环、依赖完成后的恢复。

### 11.2 集成测试

至少覆盖：

1. API 创建工单并从 CLI 读回。
2. CLI 写入活动并从 Web API 读回。
3. MCP 工具完成 Start → Checkpoint → Done。
4. waiting + blocked-by 在依赖完成后恢复为 ready。
5. 完成后的编辑被拒绝，Reopen 后恢复。
6. OIDC/签名主体被撤权后立即失效。
7. SQLite 备份恢复后数据和附件哈希一致。

### 11.3 前端和运行检查

```sh
uv run ruff check .
pnpm --dir web run lint
uv run python -B -W error::ResourceWarning tools/test_python.py
(cd web && node --test)
```

每次发布前还要执行：数据库迁移 `check`、挂载路径健康检查、移动端/桌面端关键页面检查和一次真实身份下的最小写入回读。

## 12. 分阶段实施计划

### 阶段 0：基线和脚手架（0.5～1 天）

交付：仓库结构、开发配置、依赖锁定、健康检查、日志格式、最小 CI。  
完成条件：干净环境可启动，`/healthz` 返回 200，提交不含凭据。

### 阶段 1：核心账本（2～4 天）

交付：项目、工单、编号、活动、状态机、SQLite Repository、迁移、CLI 基础命令。  
完成条件：完成一条完整工单闭环，单元测试覆盖迁移和并发冲突。

### 阶段 2：权限和交接（2～3 天）

交付：成员角色、私有项目、DRI、Question/Decision/FYI、Inbox、依赖恢复、附件元数据。  
完成条件：权限矩阵和 404 隔离测试通过，代理可通过统一客户端读取和写入。

### 阶段 3：Web 和 MCP（3～5 天）

交付：Queue、Ticket、Activity、Inbox、Reports 页面；MCP 工具及回执处理。  
完成条件：同一工单从 CLI、网页、MCP 交替操作，当前步骤和历史一致。

### 阶段 4：自托管和恢复（2～3 天）

交付：生产配置样例、反向代理示例、备份脚本、恢复脚本、迁移检查、运维文档。  
完成条件：新机器部署、HTTPS 挂载、备份恢复和只读/就绪探针均通过。

### 阶段 5：身份与扩展（按需）

交付：OIDC、签名动作、PostgreSQL、通知投递、Ready watcher、公开 Knowledge。  
完成条件：每项扩展都有独立配置、权限测试、回滚方案和运行指标。

## 13. 首轮可直接执行的任务清单

```text
[ ] 建立 apps/server、apps/client、apps/cli、apps/mcp、web 的目录和包配置
[ ] 定义 Task、Project、Event、Membership 的 Python 类型和数据库迁移
[ ] 实现状态迁移表、权限决策接口、request_id 和 receipt
[ ] 实现 SQLite Repository 与 /healthz、/readyz
[ ] 实现 POST /projects、POST /tasks、GET /tasks/{ticket}
[ ] 实现 transitions、activity、cursor 分页、乐观锁
[ ] 加入 10 条核心状态/权限单元测试
[ ] 实现 tasks context/list/add/show/start/log/update/wait/done
[ ] 做出 Ticket 页面和最小 Queue 页面
[ ] 实现 5 个首批 MCP 工具并读取回执
[ ] 添加 SQLite 备份/恢复脚本和恢复验收测试
[ ] 编写 docker 或 systemd/反向代理部署样例
```

每项任务都必须在对应工单中填写：目标、当前步骤、完成证据、下一步和阻塞条件。代码合并前至少有一条自动化测试或可复现的手工验收记录。

## 14. 风险与应对

| 风险 | 早期信号 | 应对 |
| --- | --- | --- |
| CLI、Web、MCP 规则分叉 | 同一动作在不同入口结果不同 | 入口只调用共享应用服务，增加接口一致性测试 |
| SQLite 写锁影响体验 | 请求出现锁等待或 503 | 监控写延迟，限制长事务，按规模评估 PostgreSQL |
| 身份配置误授予权限 | 无成员仍可读私有项目 | 默认拒绝、主体 ID 绑定、权限集成测试 |
| 当前步骤覆盖历史证据 | 交接内容缺少上下文 | 强制区分 update/checkpoint，页面分区展示 |
| 写入断线导致重复操作 | 用户重复点击或客户端重放 | Idempotency-Key、receipt 查询、未知结果错误码 |
| 备份能生成但不能恢复 | 只检查文件存在 | 定期临时环境恢复并校验附件哈希 |
| 迁移后旧服务读坏数据 | 升级与回滚混用 | 迁移前停写、版本门禁、保留回滚备份 |

## 15. 交付物与版本规则

每个阶段结束时至少交付：

- 可运行代码和锁定依赖。
- 数据库迁移及回滚/恢复说明。
- API/CLI/MCP 的变更说明。
- 自动化测试结果和已知限制。
- 可复现的启动命令与配置样例。
- 一条从工单创建到完成的验收记录。

版本化约定：API 使用 `/api/v1`；数据库迁移单向递增；破坏性字段变更先兼容读取再切换写入；CLI 和 MCP 对服务端能力做显式探测，不凭版本号猜测动作可用性。

## 16. 第一个开发迭代的结束条件

当以下条件全部满足时，才进入下一轮功能扩展：

- 新环境能按文档启动服务并创建初始项目。
- `OPS-1` 可以完成 Ready → In progress → Waiting → Ready → Done。
- 每次动作都能在活动历史中看到 actor、时间、状态变化、备注和回执。
- 无权主体无法读取私有项目，完成工单无法被普通编辑覆盖。
- CLI 与 API 读写结果一致，MCP 至少能完成读取、开始、检查点和完成。
- SQLite 数据库和附件恢复演练通过。
- 失败请求有稳定错误码，写入断线不会导致无依据的自动重放。

达到这些条件后，下一步优先选择身份接入或 PostgreSQL 扩展之一，并为所选方向先补充运行指标、回滚步骤和验收数据，再开始实现。

