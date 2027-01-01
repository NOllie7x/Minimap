# Minimap v0.3 §6.2 分层预算实施报告

2027-01-01。实施范围固定为完整清单 §6.2 与 B00～B08；本报告随实现分组更新，实施者自测、架构师独立复验和产品验收分列。

## B00 固定起点与调用图

- 起点：`458480902523861600ab118e959c35efe0870471`（`docs: 记录 R8 返修与专项证据`）。R8 运行代码为 `b5243ff199d549f70b21f2bb4ad28085f5681511`，报告见 [mission-scheduler-report.md](./mission-scheduler-report.md) §17；其证据原样保留。
- 环境：Windows x64，Node v24.18.0，SQLite `node:sqlite`。本批开始时 Git 暂存区为空；`server/`、`tools/`、`schema.sql` 和 `package.json` 无工作树差异。用户清单、`AGENTS.md`、`docs/开发指令/` 与本批设计/规划文档均视为在途文件，原样保留。
- Schema：生产路径 `server/index.js` 使用 Migration 1～12；Migration 11 保留不可变派发快照，Migration 12 为 Worktree。§6.2 将新增前向 Migration 13。旧 `runMigrations()` 的默认目标保持 11，以免改写既有 v11 迁移回归；生产启动与本批受测装配显式升级到 13。
- 测试注册：S01～S46 共 46 项；S46 独立串行、限时 900000 ms。本批只运行受影响专项、组合、持久化演练及新增预算专项，不执行全量，不触发远端 CI。

### 11 项对应入口

| 清单能力 | 真实入口与最终写入/外部动作 | 本批约束 |
| --- | --- | --- |
| Token / 费用 / 时间 / 轮次 | `mission-domain` 与 `mission-plan-validator` 声明；`run-lifecycle-policy` 生成批准策略；Launcher 在 Adapter 前发许可并在结果后写用量 | 四维显式版本化；Project、Mission、Profile、Workstream 取交集；硬限证明不足不得发外部调用 |
| 工具次数与子级限制 | Plan/Profile/Subagent policy；`subagent-policy` 与 Launcher；Adapter 事件 `tool.started` | 发出后失败仍计；重送不重计；深度、并发、总数在同一边界校验 |
| 顶层与子级汇总 | Launcher 根调用、`subagent-policy` 子调用；旧入口 `execution-repository.getMissionBudgetUsage` 与 `dispatch-repository` 汇总 | 根调用向 Project/Mission/Workstream 汇总一次；子调用只在父份额内分配，不重复计入祖先 |
| 预警与硬限 | 新预算账本短事务；Scheduler/Launcher 停止处置 | 实耗 80% 预警、100% 禁止新增；重送与同版本不重复事件；原因、版本和层级可查 |
| 未知与来源 | Adapter usage、Project/Mission/Profile/Plan 限制、受控时钟与调用区间 | `unknown` 不转成 0；真实零必须有受信来源；展示初值、现行限、已确认、在途、可用、超出、来源和时间 |
| 预算变更 | `mission-governance-service` 专用裁决与项目级审计 | 仅项目当前治理身份；批准与生效同一短事务；单版本仅一次生效，旧批准实质失效 |

### 等待点、最终写入与外部动作

| 入口 | 等待点 | 最终写入 / 外部动作 |
| --- | --- | --- |
| 排队与领取 | Worktree、依赖、并发、Provider 冷却 | `run_dispatches` 领取；排队不计费；预算不足不得占名额 |
| 预检与凭证 | Adapter preflight、凭证解析、工作区复核 | 可能计费预检须先有可证上界；普通只读预检不占额 |
| 启动许可与执行 | 许可后凭证/工作区、最终同步准入、Adapter `execute`、模型与工具 | 许可事务持久占用；最终准入后才可能实际发出；发出后失败仍结算 |
| 输入等待与恢复 | 人批准、投递、适配器确认、下一轮动作 | 无可靠停表证明时继续计时；到限仍可保存送达事实，但不能恢复新增消费 |
| 结果、失败、取消、恢复 | 计算环境返回、租约换代、进程重启 | 原调用结算独立于新代租约；只推进当前 Run 另核当前资格 |
| 独立验证 | 产物/退出/快照/验收要求、验证器调用、结果提交 | 同一证据同一验证轮次先取得唯一执行权；有成本时另核 Project/Mission 额度 |

### 记录与范围终点

每项实现须保留修前反例、只改变关键条件的正常对照、拒绝前后不变量与可重现退出码。生产 Adapter 保持空；使用文件 SQLite、独立连接、临时目录、受控时钟、本地进程和替身区分真实行为与模拟结果。最终停在 §6.2，不进入 §6.3、阶段 6、真实 Provider/MCP/Worker/UI。

## B01～B08 实施结果

固定实现由五个本地提交组成：

- `1d77c45` `feat: implement layered mission budget ledger`：Schema v13、账本、契约、治理、调度/发送/计时/子级/验证接入与长期回归。
- `fc85acd` `fix: settle adapter usage with its original ledger event`：正常执行把 Adapter 用量、占用结算和原 `run.usage` 事件放入同一事务；许可占用并入 `beginRunLaunch`，并把预检预算判断改为只读快路径，保证原 900 秒 S46 限制内完成。
- `3d55f22` `fix: enforce budget stop on trusted verification calls`：付费验证调用登记预算停止目标，Scheduler 到期可向原验证调用发送停止并确认。
- `ea3ed48` `perf: avoid empty budget maintenance transactions`：无在途调用时跳过预算维护写事务，保持原 S46 限时余量。
- `bd6bf2b` `fix: stop paid adapter preflight at budget deadline`：自主反例补修。可收费预检登记独立预算停止目标并向 Adapter 传入 `signal`；到期由 Scheduler 中止原预检，返回或报错后按原调用结算并确认停止。停止列表同时返回 `callKind`。
- `4584809..bd6bf2b` 共 28 个实现/测试文件，`+5743/-242`。代码与测试在 `bd6bf2b` 后无工作树差异；本批文档为随后的独立证据提交。

| 任务 | 状态 | 实现入口 | 专项证据 |
| --- | --- | --- | --- |
| B00 | 完成 | 起点、提交、调用图与范围已固定在本文 | R8 §17 与旧证据保持原样 |
| B01 | 完成 | [budget-contract.js](../server/budget-contract.js)、`mission-domain`、`mission-plan-validator`、`run-lifecycle-policy`、`runtime-adapters`、Launcher 能力查询 | v2 严格兼容；v3 逐资源硬限/观察、工具与子级约束；硬限证明不足零调用；未知费用保留 |
| B02 | 完成 | [budget-schema.js](../server/budget-schema.js)、[mission-budget-repository.js](../server/mission-budget-repository.js)、`execution-repository`、Worker 消耗投影 | 累计/增量/修订/父子去重、金额与未知逐项保留、分页无关权威汇总、重开重建和溢出检查 |
| B03 | 完成 | `mission-governance-service` 的预算专用申请/解决/继续命令；账本版本与项目级审计 | 两管理者同版只生效一次；旧批准、降额、过期、无权、项目审计、硬限后一次继续 |
| B04 | 完成 | Scheduler 领取前门禁；`beginRunLaunch` 同事务占用；`admitRunExecution` 最终准入；Launcher 原调用结算 | 299+1/299+2、实际剩余上限、Provider 前拒绝、固定 80/80 与 50/50、可收费预检、迟到可信结果 |
| B05 | 完成 | `budget_execution_intervals`、累计/单次独立截止、Scheduler 到期维护、唯一停止意图、Launcher 有界停止与可收费预检停止目标 | 999/1000/1001ms、可靠暂停、暂停不延长单次超时、墙钟到期与单次超时主动中止；可收费预检到期中止并确认 |
| B06 | 完成 | `subagent-policy` 接入账本、父自身/子项份额守恒、Launcher 注入父调用 | 40+40 拒绝、40+30 合法；失败重送不退款，60 拒绝而 50 仍可用；子调用可追到父调用 |
| B07 | 完成 | `budget_verification_runs`、`verifyRun` 唯一轮次、结果先存后交、独立 Project/Mission 预算 | 手动/自动并发只调用一次；不同键不重跑；成本不足不调用且保持待验；原结果可安全重交 |
| B08 | 完成 | S47 独立注册；14 组组合与中断恢复映射；ADR-0009；本报告 | 文件 SQLite 独立连接/重开、提交前、未发、可能已发、提交失败、丢响应和结算后恢复 |

### 共同不变量

1. Project 账本归属只有 `project_id`，Mission/Workstream 分配不能刷新或清零它；没有配置的维度为 `unset`，不补默认额度。
2. 一次外部动作只有在所有适用硬限的可再授权量成立、Adapter 强制能力有证据、能力版本与调用身份绑定后才取得持久占用。拒绝不新增许可、不扣额、不消费批准、不推进状态。
3. 每个调用独立保存请求上界、实际允许量、模式、能力、原 Run/Attempt/代际、父子关系和 `possible_external_action`。占用、结算、停止与 Run 终态分别识别。
4. 原调用结算不检查当前租约；迟到可信费用只归原调用并重算所属上层。租约换代不抹账，补账不取得新执行权。
5. 实际零必须有数值证据；缺失、不可观测或终态账单未返回时保留 `unknown` 与未决上界，不写成零。
6. 真实超支不截断；它保留超支和能力偏差、阻止继续扩大，同时保留停止、补账、核实与调整计划路径。
7. 80%/100% 事件以生效限额版本和未舍入实耗去重；加额不自动重跑，硬限后的继续授权在真正继续时消费一次。
8. 文件 SQLite 使用 `BEGIN IMMEDIATE`；有关预算读写均在写锁内重读。外部 I/O、Adapter 和验证器始终在事务外。

### B01～B08 关键取舍与修后对照

| 反例组 | 修前/原假设 | 本批结果、正常对照与不变量 |
| --- | --- | --- |
| A 重试授权量 | 首个 300 上限实际用 299 后，重试仍收到 300；报告 2 时累计 301。 | S47 实测两次 Adapter 上限均 `[300,1]`。报 1 时合计 300 正常 `blocked/exited`；报 2 时确认 301、记录超支 1 并拒绝成功。 |
| B/C 迟到、部分与分页 | 租约失效能吞账；部分字段把已知值变 0；首个 200 条不代表全量。 | 正常结果与 Ledger 写入在 `fc85acd` 同事务；租约失效回退原调用结算。累计 100→160、重复160、独立子项30、可信修订150 得到 180；部分报告保留已知项，非法整包拒绝且原账不变。重开文件 SQLite 后同值。 |
| D 并发可授权量 | 审批后上层余额下降，两个不可拆 80 均可能进入执行。 | S47 两个独立 SQLite 连接竞争 Project 100：固定 80/80 为一笔 `reserved`、一笔 `BUDGET_EXHAUSTED`；仅改 50/50 后两笔均成功。S46/S31 另以真实调度入口验证实际调用上限与并发名额。 |
| E/N 父子幂等 | 失败重送把余额从 50 涨到 80，随后错误批准 60。 | 账本父子测试中父已用 30 后 40+40 被拒、40+30 合法且总数守恒；失败子项 50 重送后余额仍 50，60 被拒而合法 50 可继续。未知/取消后的迟到账单只补原占用，不二次终态或退款。 |
| F/K 传输边界与迟到结果 | 取消落在启动确认和真实传输间仍可调用；400ms 返回越界后结果丢失。 | API Adapter 在真正调用传输前同步/微任务取消均为 0 次传输；进入传输后才计 1 次。400ms 迟到结果通过原调用独立结算 9 Token，Run 不越过 `blocked/uncertain`。 |
| G/J 调额竞争 | 两个治理者从同一版本各自批准“+50”，或旧批准回放重置余额。 | S47 两管理者同版本申请 100→150，仅一份生效为 v2，另一份 `stale`；100→150→100 后旧待批失效。重放原批准只回执，不再次扩额；无权、过期与项目级审计均验证。 |
| H 能力与上层约束 | 费用无可靠上界时以时间模式绕过上层费用硬限；或把未知费用显示为零。 | v3 显式 `alternative` 可在没有费用硬限时选择 Token/时间/轮次/工具；一旦 Project 增加费用硬限，下层 observe 不再能证明本次上界并零调用拒绝。有费用硬上界但无账单时实耗 `unknown`、原上界保留。 |
| I/L 时间边界 | 1 秒额度在 1000ms 仍恢复消费；可靠暂停与单次超时混用。 | 999ms 投递/确认成功；1000、1001ms 保留决定但不投递、不恢复。5000ms 后仅因可靠暂停可继续；若单次超时 1 秒，同组在暂停后仍报 `RUN_TIMEOUT`。实际墙钟与单次超时各自主动停止一次。 |
| M 硬零占位与限流交错 | 无费用额度的 A 反复领取租约，有额度 B 不启动；Provider 回队先于预算拒绝。 | S46 R7-01 与 S47 文件连接/Claim 验证：A 在 Claim/Provider 前被预算拒绝且 generation 始终 0，B 取得唯一名额并执行；Provider-only requeue 在预算耗尽时也不改变 Claim。 |
| O 并发验证 | 手动和自动入口分别进入验证器，库内只留一个通过事件。 | 同一证据的手动验证运行时自动扫描只等待，验证器进入 1 次；完成后原键回放不再调用。成本不足时验证器 0 次、Run 保持 `blocked/exited`；结果已产生但终态提交失败时重试只重交原结果。 |
| 中断与恢复 | 重启、丢响应或结算失败只能猜测调用是否执行。 | B08 文件数据库测试：未准入占用重启释放；可能已发送占用保留；结算首次触发回滚后原报告重试成功，再送只回放且总额不翻倍；已结算调用重开不重扣。 |

### 自主探索与补修

- **挑战的假设。** B04 已保证可收费预检在调用前独立占用，但“只占额、不能主动停”仍违反 B05 对范围内仍在消耗实例的到期处置。真实入口为 Launcher `preflight` 的 `adapter.preflightBilling.costly` 分支，经预算 `admitBudgetCall` 进入 Adapter，再由 Scheduler `runBudgetMaintenance` 生成停止意图并调用 `enforceBudgetStops`。
- **修前反例。** 预检契约 `wall_time_seconds=5`，Adapter 进入后等待停止信号；5 秒后 Scheduler 能生成停止意图，但 Launcher 没有该调用的停止目标，也没有向 Adapter 传出可中止信号，原预检继续运行。首次专项实测退出 1：`costly preflight must receive a budget-stop abort signal`，报告 `run-20270101111355083-33820-d8c8b26b`。
- **只改关键条件的对照。** 同一可收费预检不跨截止时照常返回用量，仅在原调用扣除一次并在 Project/Mission/Workstream 可见；跨截止组只增加受控时钟推进，预期是停止信号命中、启动执行次数保持 0、停止意图确认一次。修复后两组同时通过。
- **处置与证据。** `bd6bf2b` 在 `admitBudgetCall` 后立即登记 `AbortController` 并把它传给 `adapter.preflight`，返回或异常后先按原调用结算，再在信号已中止时确认停止并注销目标；`listBudgetStops` 暴露 `callKind` 供同一调用核对。S47 断言 `abortedObserved=true`、Adapter `execute` 0 次、停止意图 `confirmed` 且 `attempts=1`；正常对照仍只扣一次。

### 设计审查 §6 的 14 组组合映射

| 组合 | 本批对应入口与证据 |
| --- | --- |
| 同一额度竞争 | S47 独立连接固定 80/80 与 50/50；S46 名额/Provider 竞争；S31 真实调度与公开回放 |
| 清限与降额交错 | S46 R3-04/R4/R5/R6/R7/R8 的手动、自动、凭证等待和最终准入；S47 调额与继续 |
| 原结果和新请求竞争 | S31 迟到 Worker/会话恢复；S47 迟到可信 Adapter 结果；S46 R8 跨周期与异义键 |
| 提交中断 | S47 文件 SQLite 重开/结算失败重试；S31 J09 的 Runner、事件、Artifact、决定、回执和 COMMIT 注入 |
| 父子共用 | S47 父自身 30 + 子 40/40 拒绝、40/30 允许；S25 子级权限/深度/并发边界 |
| 可观测性 | S47 v2/v3、未知费用、实际零、修订下降、合法/非法报告与能力查询 |
| 时间与工具 | S47 999/1000/1001ms、可靠暂停、单次超时、流式 `tool.started` 与主动停止；S46 真实 timer/lease |
| 预警与变更 | S47 79→80→100→102、同版去重、修订与调额版本；S46 R7-01 Provider/预算顺序 |
| 替代模式与上层约束 | S47 v3 alternative、Project 追加费用硬限后 capability query 与零调用拒绝 |
| 追加与后台扫描 | S47 硬限后显式继续一次、普通容量自动重评；S46 Scheduler/Supervisor 跨扫描与重启 |
| 项目调额与旧账并发 | S47 两管理者同版竞争、项目级无 Mission 审计、旧决定 stale；S46 预算与 Provider 跨入口 |
| 预算阻塞与清限同时变化 | S46 R3-04/R5/R6/R7 的 Claim/Provider 顺序；S47 硬零与固定额度连接竞争 |
| 多层同时到限与迟到停止 | S47 同次结算记录 80/100/超支、停止意图按调用唯一；S46 R7-06/R8-04 旧通知与新代隔离 |
| 并发验证与进程中断 | S47 手动/自动验证唯一权与成本门禁；S31 J09 验证终态提交注入与重交原结果 |

## B08 最终专项与证据

环境：Windows x64、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1、SQLite `node:sqlite`。固定受测实现提交为 `bd6bf2bc47e22c5e7f960b4d4f445911e7f07333`；以下命令开始时 `server/` 与 `tools/` 相对该提交无差异。生产 Adapter 仍为空；未访问真实 Provider、外部 MCP、用户项目、生产凭证或付费规划。

| 命令 | 退出 | 结果、耗时与原始记录 |
| --- | ---: | --- |
| `npm.cmd test -- --suite=S47` | 0 | 新专项 1/1，14 组套内场景全部通过，无失败/跳过/漏跑/超时；S47 `duration_ms=6804.663`，运行器墙钟 `7070.893 ms`。原始 summary：`%LOCALAPPDATA%\Temp\minimap-test-runner\run-20270101111527528-32468-0455b1a9\summary.json` |
| `npm.cmd test -- --suite=S19,S20,S21,S23,S24,S25,S27,S28,S29,S30,S31` | 0 | 11/11 通过，失败/跳过/漏跑/超时均 0；套件合计 `115493.250 ms`，运行器墙钟 `116556.266 ms`。 summary：`%LOCALAPPDATA%\Temp\minimap-test-runner\run-20270101111541212-61496-919fd85f\summary.json` |
| `npm.cmd test -- --suite=S46` | 0 | 注册入口 46 个调度/恢复/Provider/预算组合全部实际执行，失败/跳过/漏跑/超时均 0；保持原 `900000 ms` 限制，S46 `duration_ms=898516.966`，运行器墙钟 `898782.345 ms`，距原限时 1.483 秒。 summary：`%LOCALAPPDATA%\Temp\minimap-test-runner\run-20270101115059218-31212-a49ad971\summary.json` |
| `node tools/worktree-fourth-remediation-test.mjs K02` | 0 | `executed=1, failed=0`；保留缺失前驱证明阻断依赖写的行为。 |
| `npm.cmd run verify:persistence` | 0 | v11 恢复完整、v11→v12、重复迁移幂等、v12 27 表/18 个 guard、摘要匹配和外键/负向约束通过；约 2.4 秒。 |

实施过程中保留且未计作通过的记录如下：

- 开发早期首次 S46 在 R6-01 的直接 `admitRunExecution` 装配缺少受信预算上下文而退出 1；补齐已持久占用路径后，一次中间工作树 S46 以 811.294 秒通过。`fc85acd` 上完整 S46 曾以 887.714 秒通过，但随后加入付费验证停止链，记录失效。`ea3ed48` 上曾以 900.049 秒超时、再以 832.578 秒通过；这些记录均被本批后续的 `bd6bf2b` 取代。
- 自主补修首个反例时，`bd6bf2b` 之前的 S47 以退出码 1 复现可收费预检未收到停止信号，报告为 `run-20270101111355083-33820-d8c8b26b`。补入信号后首个本地重跑因停止列表未返回 `callKind` 再次退出 1；补齐后 S47 通过。
- `bd6bf2b` 固定版本上，S46 前两次串行完整重跑分别以 `900059.361 ms`（完成 R3-03 后）和 `900039.396 ms`（完成 R6-03 后）超时，报告分别为 `run-20270101111824057-61840-bf5a6476`、`run-20270101113410529-13024-82ed5dfd`；两次均无断言错误，不记为通过。保持同一提交、注册清单与 `900000 ms` 限制不变，第三次完整运行以 `898516.966 ms` 通过。S46 当前余量仅 1.483 秒，属于已验证但接近限时的剩余风险；未调高限时、跳过场景或改写超时记录，阶段最终验收仍须在固定版本重新取得完整通过记录。

本批未运行全量回归，未触发远端 CI，未推送、合并、发布或代勾验收；生产 Adapter、真实 Provider/MCP/Worker/UI、§6.3 与阶段 6 均未启动。
