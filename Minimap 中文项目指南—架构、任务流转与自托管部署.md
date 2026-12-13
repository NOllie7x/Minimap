# Minimap 中文项目指南

项目名称：Minimap

> 本文描述 Minimap 当前的架构、工作流转和自托管方式。示例中的编号、故障与测量结果仅用于说明。

**Minimap 是一个可自托管的工作看板，供人和编程代理共同使用。** 它解决的是工作跨会话后容易丢失上下文的问题。打开一张工单，接手者应该能知道谁负责、目标是什么、上次验证到了哪里、还缺哪个决定，以及下一步做什么。人可以在网页上回答问题；代理可以从终端或 MCP 工具读回同一张工单，再把结果写回去。项目 README

**阅读范围**　本文以 Minimap 当前实现和扩展计划为依据。下文标为“解读”的内容是对设计取舍的分析；工单编号、报表故障和测量结果均为示意数据。

## 1. 从一次交接理解它

假设一名代理正在调查“月报导出太慢”。它把目标、复现条件和第一步写入工单，用 Checkpoint 记录“慢在查询阶段，已保留测量结果”，用 Update 把当前步骤改为“用同一数据集复测索引变更”。如果还可以继续测量，就发 Question 请同事选择另一组样本；如果必须等人批准才能继续，就在原工单上发 Decision。接班的人从工单读到决定和证据，不用重看整段聊天。完成时写明验收结果；如果发现了可复用的排查方法，再整理进 Knowledge，链接原工单。使用指南 · 代理指南

**解读**　这个例子里最有价值的区分是“描述现在该做什么”和“保存过去知道了什么”。把每个发现都写成当前步骤，接手者很难找到真正的待办；只改当前步骤，后来的人又无法判断结论从何而来。Minimap 为两者提供独立操作，Reports 可以呈现当前工作，Activity 可以解释它如何走到这里。使用指南 · 历史记录

## 2. 概念与数据模型

| 概念 | 在看板中的含义 | 什么时候用 |
| --- | --- | --- |
| Board / Ledger（看板／账本） | 服务面向用户提供看板，账本持久保存任务与关联记录，可选 SQLite 或 PostgreSQL | 客户端连接运行中的服务；运营者才选择数据库、做备份与迁移。安装指南 |
| Project / Ticket（项目／工单） | 项目有前缀，工单有可读编号，如 `OPS-7`；内部任务行 ID 供事件、观察订阅、依赖引用 | 在跨项目队列、交接或 API 调用中使用完整工单号。项目负责人和每张工单的负责人可以不同。项目编号 |
| DRI / Worker（负责人／执行者） | DRI 对结果负责；委派的 build 或 review 有单独的 worker run 和执行者 | 需要并行调查时，记录执行者、运行句柄和结果；原负责人收取结果并决定下一步。代理指南 · 运行记录源码 |
| Activity / Checkpoint / Handoff | Activity 保存工作记录；Checkpoint 记发现、证据和未决问题；handoff 是当前接手说明 | 只补充证据用 `log` 或 Checkpoint；下一步发生变化时用 `update`。操作指南 · CLI 参数 |
| Question / FYI / Decision | Question 可在工作继续时回答，FYI 用来告知并确认收悉，Decision 需要指定的人作答才能继续 | 向有权决定的人提出明确选项，在原工单保留答复；由 Inbox 找到待处理请求。使用指南 |
| Goal / Recurring ticket | 有期限的目标关心某日前的可衡量结果；长期目标可按规则探索、复查；周期工单适用于已知动作按时重复 | “本月把导出压到 10 秒”用有期限目标；“每周更新基准数据集”适合周期工单。目标与周期工作 |
| Knowledge / Watch | Knowledge 保存可复用结论，可设置维护 DRI、归入知识区；Watch 可分别选择在 Summary 看更新或收到 Inbox 通知 | 把跨工单仍有效的知识单列；按需关注工单活动或目标结果。知识管理 · 关注方式 |

### 账本如何表示一张工单

- **身份与描述。** `tasks` 表有内部 `id`、标题 `title`、负责人 `dri`、背景 `brief`、优先级、预计完成时间和 `record_kind`（`work` 或 `knowledge`）。建单时 `create_task_record` 解析项目、分配项目内编号，写入 `project_prefix`、`project_number` 并记录第一条 `add` 事件。旧项目 `T` 保留历史编号语义，号码可有空缺。建表与建单 · 项目兼容规则
- **当前状态与经过。** 一张工单对应多条 `events`。每条可保存 `action`、`actor`、`at`、`state`、`note`、`waiting_on`、`links` 和结构化 `context`。读取方法 `current_tasks_sql` 把任务字段与状态事件组合起来，并可另外选取最近活动。因此读“当前步骤”与取“最新活动”是两个问题。查询与事件源码
- **清单、目标、委派。** `task_steps` 用任务 ID 和步骤位置标识清单项，保存开始与完成的时间、人员和处置结果；`task_goals` 把目标属性挂到任务；`worker_runs` 和 `peer_asks` 分别记录委派执行和向同伴提出的请求。一个工作项由多个相关记录描述，worker 完成自己的 run 后，主工单仍有独立的验收动作。清单 · 目标 · 委派 · 同伴请求
- **边界。** 上述是核心关系，完整结构还包括项目权限、通知、资料、附件和版本迁移等。源码中既有日常活动的留痕，也有专门的 Activity 删除操作；不能据此把账本当作不可篡改的合规审计系统。服务路由 · Activity 管理 · 迁移指南

## 3. 架构与技术栈

```mermaid
flowchart LR
  A["浏览器 · React 看板"] --> G["HTTPS 网关"]
  B["人或代理 · tasks CLI"] --> C["minimap-client"]
  D["代理宿主"] -->|"MCP / stdio"| E["minimap-mcp"]
  E --> C
  C -->|"已认证的远程调用"| G
  G --> S["Python / Flask 服务"]
  S --> L[("SQLite 或 PostgreSQL")]
  S --> F["配置的附件存储"]
```

图表示逻辑依赖。签名动作可经注册的 Raft integration 调用，也可由浏览器批准的 CLI 连接发出；图中省略了身份提供方和令牌交换。浏览器走 HTTP 路由，CLI 和 MCP 复用 Python 客户端；判定身份、项目可见性、动作权限与工单状态的服务端位于写入账本之前。接口清单 · 连接实现 · 服务实现

| 在源码中找什么 | 目录或清单 | 职责与依赖 |
| --- | --- | --- |
| 网页 | web/package.json、请求层 | React 19、React Router 7、Vite 7 和 pnpm；依赖含 Markdown-it、Mermaid、D3 等。生产 UI 从 `web/` 构建，server wheel 可携带静态资源。 |
| 服务端 | server 清单、服务路由、任务规则 | Python ≥3.11；Flask 提供 Web 应用，依赖包括 Waitress、Pillow、SQLAlchemy 和 Alembic。PostgreSQL、OIDC、WebSocket 和 Web Push 分别有可选依赖组。 |
| 共享客户端 | client 清单、连接实现 | 处理连接及动作调用；该 Python 包的运行依赖列表为空。 |
| 终端 | CLI 清单、入口、参数定义 | 安装命令 `tasks` 依赖相同版本的 client；共享命令发往服务，显式本地管理路径需要服务端代码。仓库根的 tasks 是源码启动入口。 |
| 代理工具 | MCP 清单、工具定义 | `minimap-mcp` 依赖共享 client 和 `mcp==2.0.0`；工具以带类型的参数描述工单、项目和操作。 |
| 构建、测试与扩展 | 根清单、贡献指南、GitHub 扩展 | 根目录是 uv 开发环境，四个 Python 组件各有打包清单；`tools/` 含构建和检查程序，`tests/integration/` 放跨组件用例。GitHub 事件等扩展有独立配置。 |

## 4. 一张普通工单怎样流转

下表列出 `tasks_core.TRANSITIONS` 中的主路径；动作还受到工单类型、身份、依赖与项目策略限制。表里的英文是源码状态值，可与网页上的 Ready、In progress 等标签对照。转换定义 · 工作流权限

| 起点 | 动作 | 结果与含义 |
| --- | --- | --- |
| 新建 | `add` | 普通工单初始为 `ready`，创建时给出第一步。 |
| `ready` | `start` | 进入 `in_progress`，记录正在做的事。 |
| `in_progress` | `update` | 保持进行中，更新交接说明；只想记发现可另发 Checkpoint。 |
| `in_progress` 或 `waiting` | `wait` | 进入或保持 `waiting`，保存阻塞方或解除条件；`resume` 将等待中的工单转回进行中。 |
| `in_progress` | `assign-human` | 进入 `human_review`；指定人答复（`decide`）或依法撤回请求（`withdraw-decision`）后回到 Ready，等待重新开始。 |
| Ready、进行中或已搁置 | `park` | 进入 `parked`。普通工单需给出提醒或依赖复查条件；`unpark` 回到 Ready。精确定时提醒依赖调度器运行。 |
| Ready 或进行中 | `transfer` | 同一张工单移交给新负责人并回到 Ready，已有活动保留。 |
| `in_progress` | `done` | 记录已验证的结果，进入 `done`。另有关闭未完成工作和重新打开的操作；完成或关闭后，普通编辑需先 Reopen，默认保留负责人。 |

**阻塞有两条恢复路径。** 手动 `resume` 表示负责人已有可以继续执行的步骤；若通过 `--blocked-by OPS-8` 建立工单依赖，当对应阻塞工单完成时，服务可把匹配的等待工单送回 Ready，并保留原负责人。后者意味着“可重新领取”，尚未表示有人已开始执行。非阻塞 Question 则不需要这个状态往返。代理指南 · 使用指南

## 5. 三种程序接口与一个完整例子

### 5.1 从终端建立可交接的工作记录

前提是已连接允许签名动作的看板，示例项目 `OPS` 已存在，当前身份能在其中工作。以下使用源码目录的 POSIX shell 写法。先检查 `context` 输出中的看板与身份，再创建工单。示例故意分两段，避免在真实系统误改示例编号。连接指南 · CLI 参数 · 工作记录用法

```sh
./tasks context
./tasks list --project OPS
./tasks add "验证月报导出耗时" --project OPS \
  --brief "在固定样本上比较修改前后耗时，确认导出行数一致。" \
  --step "记录样本规模、基线耗时与行数。"
```

将下一段的 `OPS-7` 改为上一步实际返回的 ID。测量数据仅示范如何写交接；在真实工单中应填写自己的结果、证据链接和验收条件。CLI 参数 · 工作流程

```sh
ticket=OPS-7
./tasks show "$ticket"
./tasks start "$ticket" "用固定样本运行基线测试。"
./tasks log "$ticket" "瓶颈位于数据库查询阶段。" --checkpoint \
  --details "样本为 1 万行，三次运行的中位数为 18 秒。"
./tasks update "$ticket" "在相同样本上验证修改，并逐行比对输出。"
./tasks done "$ticket" "同一样本中位耗时降至 8 秒，导出的 1 万行比对一致。"
./tasks show "$ticket"
```

如果工作要等另一张票，则在进行中用 `./tasks wait "$ticket" "等待样本脱敏完成。" --blocked-by OPS-8` 替换后续完成步骤。若必须由人决定，则在工单上指定 Decision 接收者并给出选项；接收者从 Inbox 答复后，负责人读回原工单、重新开始并按决定执行。若项目启用了独立完成验证，还需先取得该工单所要求的验证回执。阻塞与决策 · 独立验收配置

### 5.2 HTTP API 怎样对应这些操作

以下路径均相对于已配置的看板挂载点。例如看板地址为 `https://minimap.example.org/minimap` 时，浏览器 API 的项目路径为 `/minimap/api/v1/projects`。部署需要的认证方式由看板配置决定。挂载与网关 · 接口对照

| 调用 | 用途 | 依据 |
| --- | --- | --- |
| `GET /api/v1/projects`、`GET /api/v1/tasks/OPS-7` | 从浏览器 API 读取可见项目、工单详情 | 接口清单 · 路由 |
| `POST /api/v1/tasks/OPS-7/activity/checkpoint` | 浏览器侧在该工单记录检查点 | 路由 |
| `GET /api/v1/raft/context`、`GET /api/v1/raft/task?id=OPS-7` | 在已签名的动作接口核对主体、读工单 | 动作注册表 |
| `POST /api/v1/raft/create-task` | 必填 `title` 与 `step`；可附 `brief`、`project` 等 | 动作参数 |
| `POST /api/v1/raft/advance-task` | 传 `id`、`transition`、`note`；按动作另附依赖或验收资料 | 动作参数 |
| `GET /api/v1/notifications/inbox`、`GET /api/v1/reports` | 从浏览器接口读取收件箱和报告视图 | 路由 |

下面是已建立签名连接的 CLI 调用 HTTP 动作的例子。第一行是只读请求；第二条会写入，只适用于你负责、仍为 Ready 的实际工单。示例展示的是前一节 `start` 的另一种调用方式，两者选一次执行。使用 CLI 已建立的身份即可，无需在示例中手工拼装凭据。CLI 的 api 参数 · 签名动作 · 托管代理约束

```sh
./tasks api '/api/v1/raft/task?id=OPS-7'
./tasks api /api/v1/raft/advance-task --method POST --data-file - <<'JSON'
{"id":"OPS-7","transition":"start","note":"用固定样本运行基线测试。"}
JSON
```

客户端可用 `./tasks capabilities` 查可用动作。区分“服务明确拒绝”和“写入后连接中断”：前者应读错误与权限提示，后者应先读回工单或精确回执，再决定是否重试。部分列表响应给出 `next_cursor`；例如队列继续翻页要保持范围，并把返回游标作为 `before`。没有依据把某个动作的重试语义推广到整个 API。共享 CLI · 分页与回执 · 客户端错误处理

### 5.3 从 MCP 宿主接手同一张票

在已经能成功运行 `./tasks context` 的环境中，把宿主的启动命令设为 `uv`，参数依次为 `run`、`--locked`、`--script`、`/绝对路径/minimap/tasks_mcp.py`。宿主需继承可用的 PATH 和相应身份环境。Raft 服务选择用 `MINIMAP_RAFT_SERVICE`，浏览器批准的 HTTPS CLI 连接可使用 `MINIMAP_URL`。宿主经标准输入／输出和本地适配器通信，适配器再访问远端看板。MCP 配置 · 脚本入口 · 工具实现

典型调用顺序是 `minimap_context` → `minimap_queue` → `minimap_ticket` → `minimap_start` → `minimap_checkpoint` → `minimap_done`。如果接手时已在进行中，先读当前步骤与活动，再选择 `minimap_update`。宿主应读取写操作返回的 `receipt`，以及存在时的 `next_step`。网页、CLI 和 MCP 提供的操作集合有差异，选用接口前可按操作族查对照表。MCP 工作流 · 接口能力对照
## 6. 身份、授权与可见性

理解权限时可以沿一条请求问三个问题：网关是否允许访问这个站点？服务确认调用者是谁？这个人能对这张工单执行这项动作吗？三项检查解决不同问题。共享服务指南 · 权限实现

| 层次 | 已核对的行为 |
| --- | --- |
| HTTPS 网关 | 网关先判定受众，再向回环服务转发完整挂载路径并设置 `X-Portal-Upstream-Token`。服务端用 `MINIMAP_PORTAL_UPSTREAM_TOKEN` 校验，包括资源与健康探针。凭据保存在网关及服务配置中。portal-reader 模式允许获准访客只读浏览。网关配置 |
| Raft | 为人或代理的操作提供可核验身份。注册应用、回调 URL 和动作清单；服务配置包含 server ID、client ID 和 secret。可把会话保存在专用目录；未配置持久目录时，重启会丢失内存会话。身份设置 · 签名动作 |
| OIDC | 面向人类浏览器，使用授权码和 PKCE S256。运营者显式准入匹配的 issuer 与 subject；邮箱或显示名不能授予成员资格。撤销后下次请求即重新检查。该模式下不应预期 Raft 签名 CLI/MCP 路径可用。OIDC 指南 · 成员测试 · 后端覆盖 |
| 项目可见性 | 共享项目与 Ring 1 私有项目有不同受众。私有票、知识、活动和站内请求继承项目范围；对无权用户的单条查询返回 404，搜索、Reports 和 Inbox 也按可见范围过滤。加入私有项目后仍要分别满足操作权限。可见性实现 · 访问与撤权测试 |
| 对象和动作 | 负责人可推进自己的普通工单；项目写入者在确认后可代同事做指定转换。调优先级需负责人或项目管理者；回答阻塞 Decision 必须是当前请求指名的人；跨项目移动需同时管理两端项目，并满足工单和受让人规则。权限矩阵 |

还有一个刻意开放的边界：运营文档区分私有 Knowledge 原文与显式发布的公开副本，匿名读取走专门的 `/api/v1/public/knowledge` 路径。评估部署的数据可见性时，应分别检查项目成员、网关受众以及已发布副本。知识发布规则 · 发布实现

## 7. 接入或自托管

### 已有看板：先确认自己连接到了哪里

向运营者取得实际 URL、项目和准入方式。在允许人类 CLI 登录的部署中使用 `tasks --url "$board_url" login`，在浏览器核对并批准，再用同一 URL 运行 `context` 和 `show <实际工单号>`。在已注册的 Raft 代理环境中，按团队配置设置 `MINIMAP_RAFT_SERVICE`，运行 `raft integration login --service "$MINIMAP_RAFT_SERVICE"`，再核对 `./tasks context`。Team DRI enrollment、Local DRI 和普通人的会话分别有专门流程，不能仅凭一个显示名认定自己是指定负责人。接入说明 · 安装指南

### 新建服务：先构建，再选择账本与身份

1. **构建源码。** 安装指南指定 Python 3.11+、uv 0.13.9+，以及 Node.js 20.x 的 20.19+ 或受支持的 22.12+ 版本线。此提交锁定 `pnpm@10.34.9`。在源码根目录构建，将使用已提交的 Python 与前端锁文件。安装指南 · 前端清单

   ```sh
   uv sync --frozen
   pnpm --dir web install --frozen-lockfile
   pnpm --dir web run build
   ```

2. **为新账本确定项目。** 复制官方 TOML 样例，在 `[initial_project]` 里设 `prefix`、`title`。例如 `BUILD` 产生形如 `BUILD-1` 的工单号。服务通过 `--config` 或 `MINIMAP_SERVER_CONFIG` 读取它。升级既有服务应沿用原账本及已有项目配置。样例 TOML · 首次启动
3. **接好网关与身份。** 设置含完整挂载路径的 HTTPS `MINIMAP_PUBLIC_URL` 和与网关匹配的 `MINIMAP_PORTAL_UPSTREAM_TOKEN`。如需 Raft，设置 `MINIMAP_RAFT_SERVER_ID`、`MINIMAP_RAFT_CLIENT_ID`、`MINIMAP_RAFT_CLIENT_SECRET`，按需设置 `MINIMAP_RAFT_SESSION_DIR`。选 OIDC 时按文档安装 `oidc` extra，配置 `MINIMAP_IDENTITY_PROVIDER=oidc`、issuer、客户端凭据及独立私有会话目录，并先准入成员；OIDC 启动时省略 `--portal-reader`。网关与身份变量
4. **启动选定的后端。** 下列是两种 Minimap 配置示例，各有前提。第一条用于已设网关及初始项目配置的 SQLite 只读门户模式；第二条要求已设置 `MINIMAP_POSTGRES_DSN`、网关和所选身份配置。PostgreSQL 与 OIDC 同用时启动命令需同时包含两个 extra。也可以在构建并安装相应 wheel 后使用 `minimap-serve`。启动方式 · wheel 构建与安装

   ```sh
   # SQLite 示例：minimap_db 为运营者选定的账本路径
   uv run --frozen ./tasks --db "$minimap_db" serve --portal-reader --port 8765

   # PostgreSQL 示例：连接串通过服务环境提供
   uv run --frozen --extra postgres ./tasks --postgres serve --port 8765
   ```

5. **验收实际挂载。** 通过网关检查挂载下的 `/healthz`，使用预期身份读一张已知工单；在一次性测试看板上做一次有署名的写入，再从网页读回。对 PostgreSQL，`/readyz` 可用于区分“进程活着”和“数据库已准备好处理请求”。安装验收 · 服务就绪与恢复

### 升级、迁移与恢复

- **升级 schema。** 默认启动会按顺序运行 Alembic 迁移。需要把变更窗口与服务启动分开时，可在 TOML 中设 `[schema]` 的 `startup = "validate-only"`，用目标版本的 `minimap-migrate` 对同一后端、配置及启用项先执行 `upgrade`、再执行 `check`。应保留停写后的一致备份；尤其不能让无法执行 Ring 1 隔离的前代服务直接读取已升级的私有项目账本。迁移手册 · 私有项目回退要求
- **SQLite 转 PostgreSQL。** 对已关闭的 SQLite 快照执行显式 `postgres-import`，目标必须为空。若附件在文件系统，备份应同时包含专用附件目录；导入保留元数据和附件 ID，恢复目录并用已签名下载核对原文件字节。若要把附件内容也迁移成 PostgreSQL 的 `bytea`，另需存储转换。导入与附件 · 导入实现
- **身份与历史。** 对旧账本升级时，应在首次 Raft 登录前，将需延续所有权的旧 ledger key 绑定到已验证主体。OIDC 可在准入时指定对应 key。以原负责人身份核对工单号、所有权和活动记录；保留原服务配置与独立会话目录。旧账本接管
- **故障与重试。** PostgreSQL 暂时不可用时，依赖数据库的请求可返回 503。若写时连接断开，可能收到 `POSTGRES_WRITE_OUTCOME_UNKNOWN`，服务不自动重放。恢复后先按工单、请求标识或动作回执查证。备份策略需覆盖实际使用的数据库与附件后端。运行与恢复 · PostgreSQL 运行时

## 8. 测试证据与适用边界

| 想检验的结论 | 仓库中可复核的证据 | 解读时的边界 |
| --- | --- | --- |
| 身份和访问控制随请求生效 | OIDC 用例检查准入、主体绑定、错误令牌及会话；Ring 1 用例检查可见性和撤权。OIDC 用例 · 私有项目用例 | 测试使用受控身份环境；实际网关、issuer 和成员清单仍由部署方配置。 |
| Done 后能否继续改票 | 集成测试建立工单并以多种身份验证终态限制，同时检查原请求答复和精确重试等例外。终态测试 | “锁定日常编辑”不能简单理解成所有与此工单有关的请求都被拒绝。 |
| 两个后端能否执行同样的核心流程 | CI 定义 portable 与 SQLite/PostgreSQL 两项检查；覆盖表逐项列出签名工作流、浏览器读回、迁移、通知和后端专属项。CI 定义 · 覆盖矩阵 | 矩阵明确保留 SQLite 专属的 Pi 备份／回退、本地文件 watcher 等；不能把成功部署 SQLite 的配方直接当成 PostgreSQL 的运维手册。 |
| 前端与旧客户端的兼容 | 贡献指南要求构建、lint、Node 测试、挂载测试及前后版本兼容回放；另有 Summary 的桌面、手机视觉检查。贡献指南 · 视觉工作流 | 测试文件与 CI 配置表明设计意图及检查方法，不能证明某次生产发布的结果。 |

**在一次性开发环境复核。** 构建 Web 资源之后，贡献指南给出的核心检查包括以下命令。运行 PostgreSQL 后端矩阵另需专用回环测试数据库、可创建／删除测试 schema 的账号、指定的 extras 和 `MINIMAP_TEST_POSTGRES_DSN`。完整步骤及版本见仓库，勿把生产账本当测试夹具。贡献指南 · 测试入口

```sh
uv sync --locked --extra websocket --group lint
uv run --no-sync ruff check .
pnpm --dir web run lint
uv run --no-sync python -B -W error::ResourceWarning tools/test_python.py
(cd web && node --test)
```

### 选型时仍需回答的问题

- **现有身份系统能覆盖谁？** 若主要用户是浏览器中的人，OIDC 有明确的接入与撤权路径。若必须支持无人值守的代理写入，还要选择文档支持的代理身份、运行环境和动作范围。OIDC 浏览器夹具不能证明任意 OIDC 令牌都能调用 MCP。后端与身份矩阵 · 代理配置
- **是否需要自动唤醒执行者？** 账本记录 Ready、分工和执行回执；定时器、Ready watcher、投递通道与实际执行程序各有运行条件。一个任务回到 Ready，只能说明它可被接手。需要无人值守执行时，应顺着运营手册确认从通知到签名 Start 的整条路径。Ready 信号手册 · 后端覆盖
- **目标负载与恢复指标是多少？** 仓库给出了本机临时账本和回环 HTTP 的基准工具，也描述了数据库故障行为。本次核查的材料未确立可直接套用的生产并发上限、延迟 SLA、恢复时间或允许丢失的数据时间窗。这些数字应在目标硬件、数据量和备份策略下验证。基准与检查入口 · 运行指南

**阅读源码的最短路线。** 想了解产品，先读 使用指南；想写集成，从 接口对照 找操作，再查 签名动作注册表 的字段；想追踪一次写入，从 服务分派 进入 任务核心，最后对照 集成测试目录。准备上线时回到 安装指南、共享服务指南 和 迁移手册。

