# Minimap v0.3 阶段 3.1–3.3 Mission、Plan 与人工决策报告

**结论：本地工程范围通过。** 完整实施清单 §4.1（10）、§4.2（18）、§4.3（7）共 35 项中，34 项通过，M06 最终交付拒绝为部分完成：拒绝语义、证据门槛与错误态安全拒绝已实现，正向 `awaiting_review → rejected` 依赖阶段 8 独立验证，不在本轮伪造。本轮使用现有 Schema v11，没有新增迁移；Planner/Reviewer 使用同步确定性替身，不代表真实模型或异步 Runtime 已接入。批准后生成 Mission Task 和依赖，但没有创建 Agent Run、Dispatch、Lease 或启动许可。

起点为阶段 2 收尾提交 `4cfb8b1`；上一轮代码/文档提交为 `4b89e21` / `2e0e378`。本轮代码提交：`2063a8064f701a69132fa2626aeea163f0d8a666`。最终文档提交哈希由聊天交付记录；实施者自审不等于架构师独立复核或产品验收。

## 一、基线与环境

| 项目 | 实测 |
| --- | --- |
| 工作目录 / 分支 | `D:\Minimap` / `main` |
| 阶段 2 收尾起点 | `4cfb8b1`（独立提交只读 Profile 与 HTTP 边界修复） |
| Schema | v11，无新迁移 |
| Node / npm / Git | Node.js `v24.18.0` / npm `11.16.0` / Git `2.56.1.windows.1` |
| 开始阶段 3 前基线 | `npm.cmd test` 27/27；`verify:persistence` v11→v11、20 表摘要一致 |
| 真实 Runtime | 生产 Adapter 注册表仍为空；真实实验额度 0 |
| 保护项 | 私有讨论记录与工作期间出现的未跟踪 `AGENTS.md` 均未暂存、提交或覆盖 |

收尾修复已先于阶段 3 修改单独提交，未重复开发阶段 2。阶段 2 报告与 50/54 勾选状态继续作为本批前置证据。

## 二、状态权威与命令表

唯一状态入口为 `server/mission-governance-service.js`。受信上下文使用私有 Symbol 标记，请求体不能覆盖 Actor 或 Project；HTTP 只提供固定命令路由，不存在 `setState`。

| 命令 | 当前状态 | 允许角色 | 前置事实 | 目标状态 | 原子写入 | 代表拒绝 |
| --- | --- | --- | --- | --- | --- | --- |
| `createMission` | 无 | owner/manager | 项目/章程有效 | `draft` | Mission | `CHARTER_NOT_FOUND` |
| `startPlanning` | `draft` | owner/manager | 最新章程、active 只读 Planner、无其他活动 Mission | `planning` | Mission、事件、回执 | `MISSION_ACTIVE_CONFLICT`, `PLANNER_PROFILE_WRITABLE` |
| `submitPlanDraft` | `planning` | Lead Planner / owner / manager | 预期最新版本、v2 结构、服务端确定性校验 | `planning` | 新 Plan 版本、不可变校验结果、事件、回执 | `PLAN_VERSION_CONFLICT`, `PLAN_PROPOSAL_REUSED` |
| `reviewPlan` | `planning` | 受信协调者 | 显式触发点；Reviewer ≤2；修订 ≤1 | `planning` 或 `blocked` | 审查事件、最多一个新版本、必要时 Decision | `PLAN_REVIEW_LIMIT`, `PLAN_NOT_LATEST` |
| `requestPlanApproval` | `planning` | owner/manager | 最新 `valid` Plan、当前事实指纹一致、审查已解决 | `awaiting_plan_approval` | pending Decision、Mission、事件、回执 | `PLAN_VALIDATION_STALE`, `PLAN_REVIEW_PENDING` |
| `approvePlan` | `awaiting_plan_approval` | owner/manager | pending Decision、版本/Hash/当前批准版本一致、重验通过、无旧在途工作 | `running` | Decision、Plan、Task、依赖、旧 Task、Mission、事件、回执 | `DECISION_EXPIRED`, `PLAN_EVIDENCE_STALE`, `PLAN_SUPERSEDE_ACTIVE_WORK` |
| `rejectPlan` | `awaiting_plan_approval` | owner/manager | pending Decision 未过期 | `planning` | Decision rejected、Plan rejected、Mission、事件、回执 | `DECISION_ALREADY_RESOLVED` |
| `cancel/expirePlanApproval` | `awaiting_plan_approval` | owner/manager / 可信时钟 | 条件更新只命中 pending；到期绝不批准 | `planning` | Decision、Mission、事件、回执 | `DECISION_EXPIRED` |
| `reopenPlanning` | `awaiting_plan_approval` / `running` | owner/manager | `running` 时无未关闭 Run/Lease/Dispatch | `planning` | Mission、取消旧 pending Decision、事件、回执 | `MISSION_ACTIVE_WORK_REQUIRES_RECOVERY` |
| `blockMission` | 活动态 | owner/manager | reason、blocker 类型、必要时 pending Decision | `blocked` | Mission、事件、回执；保留名额与执行事实 | `MISSION_TRANSITION_INVALID` |
| `resumeMission` | `blocked` | owner/manager | blocker 已解且所有 pending Decision 已处理 | 阻塞前活动状态 | Mission、事件、回执；不重启 Run | `MISSION_BLOCKER_PENDING` |
| `enterSynthesis` | `running` | owner/manager | 当前 Plan Task 全终态、依赖已解、无 pending/活动执行 | `synthesizing` | Mission、事件、回执 | `MISSION_WORK_INCOMPLETE` |
| `markAwaitingReview` / `completeMission` | `synthesizing` / `awaiting_review` | owner/manager | 需要后续独立验证与验收证据 | 拒绝 | 无 | `MISSION_EVIDENCE_UNAVAILABLE` |
| `cancelMission` | 任意非终态 | owner/manager | 无非终态 Run/Dispatch、uncertain 或 Lease | `cancelled` | Mission、取消 pending Decision、事件、回执；保留 Task | `MISSION_ACTIVE_WORK_REQUIRES_RECOVERY` |
| `failMission` | 任意非终态 | system | 机器可解释失败证据；无活动工作 | `failed` | Mission、事件、回执 | `PERMISSION_DENIED` |
| `rejectFinalMission` | `awaiting_review` | owner/manager | 已解决 `final_acceptance` rejected | `rejected` | Mission、事件、回执 | `FINAL_REJECTION_DECISION_REQUIRED` |

活动名额占用状态：`planning`、`awaiting_plan_approval`、`running`、`blocked`、`synthesizing`、`awaiting_review`。终态不可重开；`blocked` 不释放名额。独立连接并发测试证明两个同 Project Mission 只有一个能 Started。

### 2.1 为什么没有 Migration v12

`missions` 没有版本列，但本轮没有用 `updated_at` 伪装版本。所有 Mission 写命令经 `UnitOfWork` 的 `BEGIN IMMEDIATE`：

1. 写锁内重新读取活动 Mission；
2. Mission 更新必须匹配当前状态；
3. pending Decision 使用 `status='pending'` 条件更新；
4. `idempotency_keys` 以 `mission-v1-<scope digest>` 唯一保存回执；
5. Task 票号在写锁内 MAX+1，并由 `(project_prefix, project_number)` 唯一约束兜底。

这组条件在独立 SQLite 连接上经验证足以保证本阶段控制，不扩大 v11，也不修改旧迁移。限制是活动名额依赖服务事务；直接 SQL 修改数据库不属于受支持 API。

## 三、Plan v2 与服务端校验

`server/mission-plan-validator.js` 只计算结果，不接受调用方 `outcome=valid`。业务入口只接受 `schema_version=2`；v1 Plan 仍可由旧仓储读取，不能通过新业务服务。

必需结构：

- 顶层：`goal`、`acceptance_criteria`、`assumptions`、`workstreams`、`integration_strategy`、`integration_order`、带 `id/version/description/producers/consumers` 的 `interfaces`、`shared_files`、`risks`、`open_questions`、`max_parallel`、`planning`。
- Workstream：唯一 `key`、`title`、`goal`、Profile、role、`required`、inputs、`depends_on`、`parallelizable`、读写范围、验收、产物、完整四项预算、失败策略、工具、Runtime 要求、接口和共享文件引用。
- `planning`：revision（直接提交必须 0）、Lead Planner Profile、不可复用 proposal ID。

确定性结果：

- 稳定拓扑顺序和并行批次；环、未知/重复/自依赖拒绝；
- 保守路径规则：规范化回斜杠，重叠读写安全关系；并行写写和读写冲突拒绝，有序重叠进入 Review；
- Profile 必须属于当前 Project、active、v2 安全配置、工具与路径覆盖；
- Runtime 只按服务端证据匹配；需要的能力必须同时在 Profile 要求和当前矩阵中满足。无关能力保持 unknown 不阻塞单 Agent；
- Profile、Mission、Workstream 预算逐层校验，缺失不等于无限；
- 接口 producer/consumer 与共享文件 writer/reader 引用必须一致。

验证记录包含 validator 版本、Plan ID/hash/schema、稳定拓扑、预算合计、错误路径/代码、Profile 版本与权限预算摘要、章程版本/hash、Runtime revision 和整体证据指纹。审批申请与批准事务都重验该指纹；Profile 更新/停用或目录变化会让旧验证失效。

## 四、有界审查与人工决策

`runPlanReview` 只在下列触发点调用 Reviewer：

- `risks` 中存在 high/critical；
- 有依赖顺序的写写或读写范围重叠；
- 多 producer/自消费接口冲突；
- `coordinated_write` 共享文件。

约束：

- 注册 Reviewer 最多 2 名；
- Reviewer 只能返回结构化 verdict/findings/evidence，注册身份不能被返回值覆盖；
- Planner 最多自动修订 1 次，修订必须创建新 Plan 版本并重新校验；
- 未解决、Reject、无可用 Reviewer 或 Reviewer 异常均升级 pending Human Decision 并进入 `blocked`；
- 次数、finding ID、verdict 和证据摘要写入 Mission 事件，重启或重放不能重置。

当前为离线同步确定性替身。后续接真实异步模型时，必须引入持久 planning job/lease，不能把网络调用放入 SQLite 事务。

通用 Decision 支持 schema 的全部八种类型。`plan_approval` 只能走专用审批事务；`run_recovery` 沿用停止/工作区证据；高风险 Decision 必须声明未来截止时间，到期只可成为 expired/cancelled，不能批准。Decision 完成本身不启动或重启 Run；Mission 恢复必须显式调用 `resumeMission`，并确认所有 pending Decision 均已解决。

## 五、批准与 Workstream 生成

`resolvePlanApprovalAndMaterialize` 在同一 UnitOfWork 内原子完成：

```text
校验 Decision/Plan/version/hash/当前批准版本/截止时间
→ 按当前事实重验 Plan 与证据指纹
→ 更新 Decision、取消其他 pending Decision
→ 旧批准 Plan superseded；旧未启动 Task closed 保留
→ 新 Plan approved
→ 按确定性拓扑顺序分配项目票号并插入 1～3 个 Task
→ 写入 task_dependencies
→ Mission → running
→ 追加连续 Mission 事件与命令回执
```

Task 无依赖为 `ready`，有未解依赖为 `waiting`，Mission Task 的 `blocked_by` 保持 NULL，只使用 `task_dependencies`。Task 固化 `mission_id`、`source_plan_id`、`workstream_key` 和 DRI Profile；详细目标、范围、预算、工具与验收从不可变来源 Plan 解析，不建立平行 Workstream 表。

旧批准 Plan 存在 active/uncertain Run、非关闭 Dispatch 或 Task Lease 时禁止替换，不静默迁移到新版本。该事务不创建 Run、Dispatch、Lease、Worktree 或启动许可，返回：

```json
{
  "executionEligibility": {
    "status": "not_dispatched",
    "physicalExecutionStarted": false,
    "launchGranted": false,
    "readyTaskIds": ["..."],
    "waitingTaskIds": ["..."],
    "reason": "本命令只生成 Mission Task 与依赖，不创建 Run、Dispatch、Lease 或启动许可"
  }
}
```

## 六、实际 HTTP 入口

| 方法与路径 | 行为 |
| --- | --- |
| `GET/POST /api/v1/projects/{prefix}/missions` | 列出项目 Mission；owner/manager 创建 draft |
| `GET /api/v1/projects/{prefix}/missions/{id}` | 读取 Mission、Plan、批准版本、Decision、Task、依赖 |
| `POST /api/v1/projects/{prefix}/missions/{id}/commands/{command}` | 白名单命令入口；必须提供 `idempotencyKey` 或 `Idempotency-Key` |

命令白名单不包含 `set-state`、`set-outcome` 或 `complete`。HTTP 从已认证主体和项目成员关系生成受信上下文；普通 writer/member 只能读，不能请批或批准。成功提交后会 `hydrateState()` 重载旧任务内存读模型；失败事务不修改内存。服务重启后从 SQLite 重建一致视图。

## 七、测试与最终实测

```powershell
npm.cmd run mission:governance:test
npm.cmd test
npm.cmd run verify:persistence
npm.cmd run runtime:matrix -- --json
git diff --check
git diff --cached --check
```

| 运行记录 ID | 命令 | 环境 / 版本 | 退出码与工具统计 |
| --- | --- | --- | --- |
| `R2-CLOSE-01` | `npm.cmd test`；`npm.cmd run verify:persistence` | Windows / Node 24.18.0 / 起点 `4cfb8b1` | 退出码 0；27/27 套件；v11 20 表摘要一致 |
| `R3-MISSION-02` | `npm.cmd run mission:governance:test` | Windows / Node 24.18.0 / `4cfb8b1` + 本轮全部代码差异 | 退出码 0；14 组输出，内部包含 M/P/D/J 参数化与并发场景 |
| `R3-FULL-02` | `npm.cmd test` | Windows / Node 24.18.0 / 本轮最终工作树 | 退出码 0；28/28 注册套件 |
| `R3-PERSIST-02` | `npm.cmd run verify:persistence` | Windows / Node 24.18.0 / Schema v11 | 退出码 0；v11→v11、20 表摘要一致、完整性 ok、外键 0 |
| `R3-MATRIX-02` | `npm.cmd run runtime:matrix -- --json` | Windows / Node 24.18.0 | 退出码 0；3 个目录行 × 16 项；真实执行仍 unknown/关闭 |
| `R3-DIFF-02` | `git diff --check`；`git diff --cached --check` | 本轮差异 / 暂存区 | 退出码 0；无空白错误 |

专项覆盖：

1. 正常 A/B/C：A、B 可并行，C 依赖两者；任务号 1/2/3、2 条边、事件连续、重启一致、无 Run/Dispatch。
2. 最小单 Workstream：无 Reviewer、无依赖，单 Agent 不因 native subagents/function tools unknown 失败。
3. 非法 Plan：0/4 Workstream、重复 key、无 required、自依赖/未知依赖/环、并行写写冲突、未授权工具、跨 Project Profile、未知能力、预算缺失/越界、600 KB 输入。
4. 版本与 Decision：v1 审批失效、v2 再批准、批准计划替换、拒批、取消、到期、Profile 版本/停用与目录漂移、错误 hash、旧版/重复处理。
5. Review：2 Reviewer、1 次修订、修订仍未解决、Reviewer 异常、重启/重放不重置次数。
6. 并发：两独立连接争同 Project 活动 Mission、双击 Start、同/异键审批、相反审批、两个项目同时生成票号。
7. 故障：第二 Task、Dependency、Event、Receipt、COMMIT 延迟外键失败均整体回滚，移除故障后用原键重试成功。
8. 兼容：旧 Task API 可读 Mission Task，但旧 Transition 返回 `MISSION_RUN_REQUIRED`，旧 Lease Claim 不会领取。

## 八、35 项逐项验收

| 编号 | 状态 | 实现文件与函数 | 测试文件与用例 | 预期与实测关键值 | 运行记录 ID | 差异及下一步 |
| --- | --- | --- | --- | --- | --- | --- |
| M01 | 通过 | `mission-governance-service.js` `MISSION_TRANSITIONS`；`repository.js` Mission 命令 | `mission-governance-test.mjs` 状态表/并发 Start/阻断占位 | 11 状态表完整；11 个活动/终态语义；两连接仅 1 个 Planning，0 Task | `R3-MISSION-02` | 后续状态由证据门禁失败关闭 |
| M02 | 通过 | service 私有 Symbol、`pick`；HTTP `missionMatch` 成员映射 | 越权 HTTP、伪造 actor/project、归档 Project、可写 Planner | 越权 403；伪造字段 400；归档/可写 Planner 拒绝且状态不变 | `R3-MISSION-02` | 无 |
| M03 | 通过 | `blockMission`、`resumeMission` | 两 pending Decision；最后一个解决后恢复 | 一个未解仍 `MISSION_BLOCKER_PENDING`；恢复不新增 Run/许可 | `R3-MISSION-02` | 多 blocker 采用保守全 pending 检查 |
| M04 | 通过 | `failMission`、`requireNoActiveExecution` | manager 自报失败、system 失败、pending/uncertain Run 妨碍取消 | 仅 system 可写 failed；活动工作存在不释放名额 | `R3-MISSION-02` | 无 |
| M05 | 通过 | `cancelMission` | 无活动工作取消；pending Run 与 uncertain Run 取消拒绝 | 成功为 cancelled 且 Task 保留；活动/失联保持 running | `R3-MISSION-02` | 物理停止由后续 Supervisor 提供 |
| M06 | 部分完成 | `rejectFinalMission` | Wrong-state 拒绝；等待已解决 final_acceptance rejected | 草案/规划阶段错误返回 `MISSION_TRANSITION_INVALID`，不会误拒绝 Mission | `R3-MISSION-02` | 正向 awaiting_review 依赖阶段 8 独立验证，当前不伪造 |
| M07 | 通过 | `reopenPlanning`、批准替换事务 | 新 Plan 版本、旧 Task closed、active Run 保护 | 旧批准保留至新批准；在途 Run 时拒绝替换 | `R3-MISSION-02` | 无 |
| M08 | 通过 | `addMissionEvent`、Decision 记录、UnitOfWork | 事件写入注入故障；actor/reason/time 断言 | 事件失败时状态/回执/Decision 全部回滚 | `R3-MISSION-02` | 无 |
| M09 | 通过 | service/repository 稳定错误 | 乱序 Start/Approval/Resume/Synthesis/Reject | 返回稳定领域码，无裸 SQLite 错误或成功 | `R3-MISSION-02` | 无 |
| M10 | 通过 | `missionCommandTransaction`；HTTP 每次重验成员 | 同键同参重放、同键异参、撤权后重放、并发同键批准 | 原回执/同 Task IDs；冲突 409；撤权 403；任务数 1 | `R3-MISSION-02` | 无 |
| P01 | 通过 | `validatePlannerProfile`、Plan `planning.planner_profile_id` | 可写 Planner、伪造 revision/valid 字段 | 仅 Lead Planner；调用方不能提交 outcome；可写 Planner 拒绝 | `R3-MISSION-02` | 真实 Planner 模型未接 |
| P02 | 通过 | `runPlanReview` 触发点/注册 Reviewer | 无触发、高风险、接口/共享触发、第二 Reviewer | 无触发 0 次；最多 2 次；重启/重放不增加 | `R3-MISSION-02` | 当前同步替身 |
| P03 | 通过 | `runPlanReview` 自动修订 | 一次修订成功；修订仍 unresolved；Reviewer 异常 | 第二修订拒绝；新版本或阻塞 Decision；调用数不回滚 | `R3-MISSION-02` | 异步 Runtime 需持久 job |
| P04 | 通过 | validator 顶层字段检查 | 逐字段缺失/错类型；空 acceptance/空 optional arrays | 错误消息定位字段；空验收拒绝，空 optional 合法 | `R3-MISSION-02` | 无 |
| P05 | 通过 | Plan schema=2、required 布尔；旧 v1 可读 | 未知 schema、直接 revision=1、required 缺失；旧 v1 仓库测试 | v1 历史可读；v2 入口拒绝伪造 metadata；至少一个 required | `R3-MISSION-02` | 契约采用 required 布尔，无额外引用键 |
| P06 | 通过 | validator `WORKSTREAM_FIELDS` | 19 个 Workstream 字段逐一删除 | 每项返回稳定 code 与 WS/path；无效 Plan 版本隔离 | `R3-MISSION-02` | 无 |
| P07 | 通过 | validator interfaces/shared/integration | 接口 v1 正例；重复/缺失引用；无明确 writer | `version` 必填；唯一 writer/引用一致；有序集成顺序 | `R3-MISSION-02` | 复杂模式保守拒绝 |
| P08 | 通过 | Kahn topology、`parallelizable`、`max_parallel` | A/B 独立、C 依赖 A/B；输入顺序变化 | 稳定 `[A,B]`/`[C]`；C 永不在前置前 | `R3-MISSION-02` | 物理并行留给 Scheduler |
| P09 | 通过 | Profile tools/requirements + Runtime Matrix | required unknown；无关 unknown 单 Agent | 必需能力 unknown 拒绝；无关 unknown 计划仍 valid | `R3-MISSION-02` | 真实执行仍关闭 |
| P10 | 通过 | Kahn 图校验 | 自环、两点/三点环、未知依赖、重复边 | 全部拒绝并带工作/路径信息 | `R3-MISSION-02` | 无 |
| P11 | 通过 | Profile 项目/状态/role 校验 | 缺失/跨 Project/停用/metadata 变化 | 全部拒绝；当前启用且同项目才可解析 | `R3-MISSION-02` | 无 |
| P12 | 通过 | `scopesOverlap`、`scopeCovers`、可达性 | 并行写写、读写冲突；`src`/`src2`；顺序重叠 | 未解重叠拒绝；有序进入 Review；前缀不混淆 | `R3-MISSION-02` | 无法证明的模式拒绝 |
| P13 | 通过 | Profile permission、workspace、Runtime 证据 | 只读工具、路径越权、Profiler 停用/目录漂移 | 计划可存/可审/可批准边界分离；失效证据阻止批准 | `R3-MISSION-02` | 执行启动另走阶段 2 门禁 |
| P14 | 通过 | validator 预算与 `max_parallel` | 四个维度 exact/over；Profile 预算变化 | exact 全 valid；over 全 invalid；缺值拒绝；变化 stale | `R3-MISSION-02` | 真实费用依赖 Provider 报告 |
| P15 | 通过 | validator workstream count | 0/1/2/3/4 工作结构 | 1/2/3 valid，0/4 invalid，无部分 Task | `R3-MISSION-02` | 无 |
| P16 | 通过 | DB 版本不可变、revision/proposal 唯一 | 并发两提交同旧版本；直接 revision=1；proposal 复用 | 仅一版本胜出，另一 `PLAN_VERSION_CONFLICT` | `R3-MISSION-02` | 无 |
| P17 | 通过 | Decision binding、expected approved/version/hash | 错 hash、旧 v1、证据漂移、跨版本请求 | 每个字段替换均拒绝；无 Task/Run | `R3-MISSION-02` | 无 |
| P18 | 通过 | `reopenPlanning`、`resolvePlanApprovalAndMaterialize` | 新草稿不改旧批准；新批准保留旧源；在途保护 | 草稿阶段旧 Task 仍 ready/旧 Plan approved；批准后旧 Task closed | `R3-MISSION-02` | 无 |
| D01 | 通过 | schema 8 类型、通用/专用服务 | 7 通用类型 + 专用 Plan Approval；plan_approval 误入通用 | 8 类均定义；通用绕过 Plan Approval 返回 `UNSUPPORTED_DECISION_TYPE` | `R3-MISSION-02` | 后续类型只落实状态合同 |
| D02 | 通过 | Decision relation SQL、service `pick` | 跨 Project、跨 Mission Plan、错 Task/Run | 拒绝且无 Decision/事件/任务写入 | `R3-MISSION-02` | Workstream 等同 Mission Task |
| D03 | 通过 | service/repository create Decision | 空 options、非法/缺失 high-risk deadline | 仅非空合法选项；高风险必须未来时限；非法拒绝 | `R3-MISSION-02` | 无 |
| D04 | 通过 | pending 条件更新、expiry sweep | 相反批准并发、同键并发、批准/到期并发、重复扫描 | 每个 Decision 仅一次有效解决；最多一批 Task | `R3-MISSION-02` | 无 |
| D05 | 通过 | trusted actor/clock、HTTP membership | 伪造 requester/resolver/time、撤权后重放 | 伪造字段 400；撤权 403；解决人和时间只取可信值 | `R3-MISSION-02` | 无 |
| D06 | 通过 | explicit resume、no auto run | 两 blocker、generic resolve、Mission overview | 仅解决关联 blocker；不重启 Run；批准后 Adapter 调用 0 | `R3-MISSION-02` | 无 |
| D07 | 通过 | `expireDueHumanDecisions`、时钟边界 | 截止前批准、恰好截止/之后、高风险过期 | 截止即过期；不批准/不创建 Task/Run/费用 | `R3-MISSION-02` | 无 |

联合检查单独计数为 4/4：

| 编号 | 状态 | 证据 | 结果 | 运行记录 ID |
| --- | --- | --- | --- | --- |
| J01 | 通过 | 3 Workstream 与最小单 Workstream 主链、重放、零 Run/Dispatch | 3 Task/2 依赖与 1 Task/0 依赖均正确，批准后物理启动 0 | `R3-MISSION-02` |
| J02 | 通过 | 独立连接争活动名额、相反审批、同/异键审批、批准/到期竞争 | 每个竞争仅一个有效业务结果，无重复 Task/事件 | `R3-MISSION-02` |
| J03 | 通过 | 批准切换后第二 Task、依赖、事件、回执、COMMIT 故障 | 前后快照一致，原键重试恰好生成一批工作 | `R3-MISSION-02` |
| J04 | 通过 | 旧 Transition/Lease 隔离、API/MCP/Worker/安全全量回归 | 旧入口无法执行 Mission Task；28/28 原回归保持 | `R3-MISSION-02`、`R3-FULL-02` |

阶段 1 回填：Run 快照字段与“关键状态变更+事件同事务”已有本轮及阶段 2 证据，已勾选。仍保留：所有 JSON 字段的完整通用 schema、前端本地时区展示、包含 Synthesis 的全部写命令幂等（Synthesis 未实现）。

## 九、实施者自审

### P0/P1 已修复

1. **证据指纹误含可变 Mission 状态。** 申请审批本身改变 `planning→awaiting_plan_approval`，曾导致批准时自报 stale。已从指纹移除状态，只绑定 Plan、Profile、章程、权限、预算和目录事实；批准回归通过。
2. **直接提交 revision=1 可伪造修订历史。** 业务提交只接受 revision=0；revision=1 只能由审查事务在已验证 finding 后创建。
3. **proposal ID 可重放重置尝试。** 同一 Mission 重复 proposal ID 返回 `PLAN_PROPOSAL_REUSED`，修订 proposal 也必须唯一。
4. **Reviewer 抛错会回滚次数，允许无限重试。** 同步异常现在形成结构化 `REVIEWER_FAILED` 驳回意见、记录次数并升级人工；不会假定通过。
5. **恢复只检查首个 blocker，可能忽略第二个 pending Decision。** `resumeMission` 现在要求 Mission 下所有 pending Decision 均已解决。
6. **批准 Plan 与生成 Task 分事务会产生半成品。** 已合并同一 UnitOfWork；第二 Task、依赖、事件、回执和 COMMIT 延迟外键故障均整体回滚。
7. **旧批准版本可能被新草稿/新批准静默覆盖。** 新批准事务检查旧 Run/Dispatch/Lease；保留旧 Plan/Task，未启动旧 Task 明确 `closed`，活动工作存在则拒绝。
8. **HTTP 成功写库后旧任务读模型不刷新。** 成功命令后同步 `hydrateState()`；测试验证旧 `/tasks` 可读但旧 Transition/Lease 被隔离。

### P2 已修复

1. 计划批准到期扫描曾把刚标记 expired 的 Decision 再次 cancel；已按 ID 排除。
2. 宽泛 Profile `**` 路径未覆盖嵌套计划范围；已修正保守包含判断。
3. 接口/共享文件数组未拒绝重复引用；已补齐。
4. 旧审批 Decision 在新版本重开后优先返回 `DECISION_ALREADY_RESOLVED`，而非模糊 Mission 状态冲突。
5. `scopeCovers`/`scopesOverlap` 对不能证明的模式保守处理，避免路径前缀混淆。

### 残余风险与明确边界

- Planner/Reviewer 是同步确定性替身；真实异步 Runtime 必须使用持久 planning job/lease，不能在写事务中等待网络。
- 活动 Mission 唯一性由服务 `BEGIN IMMEDIATE` 保证，不是数据库部分唯一索引；绕过服务直接写 SQL 不属于授权路径。
- 多个服务端进程共享同一 SQLite 仍不受支持；本轮用多个独立连接验证单机事务语义。
- `markAwaitingReview`、`completeMission` 和真实 Synthesis/验收故意失败关闭，等待阶段 8 独立证据。
- 计划期路径分析不替代阶段 4 Worktree 和 OS 权限隔离。
- 工作期间新增的未跟踪 `AGENTS.md` 与私有讨论记录均保持原样、未进入提交。

## 十、下一批依赖与交接

3.4 Worktree Manager 必须把已生成的 `ready/waiting` Mission Task 作为输入，但不得使用旧 Task Lease 执行；写 Run 必须获得独立 Worktree/branch、Git preflight、路径范围检查与提交 provenance。3.5 Scheduler/Run Supervisor 需要基于 `task_dependencies` 解除等待、遵守 Mission `concurrency_limit`、为每次尝试创建独立 Run，并继续遵守阶段 2 的 Profile/Adapter 启动门禁。两者都必须保持当前“批准≠启动、退出≠验收”的边界。

## 十一、适合后端面试复盘的真实案例

1. **为什么没有给 Mission 加版本列也能并发安全？** 因为本阶段所有写都经过 SQLite `BEGIN IMMEDIATE` 和状态条件更新，活动 Mission 检查与写入在同一写锁内，另有唯一命令回执和 Task 票号唯一约束；worker_threads 独立连接证明一个 Project 只有一个 Mission 被启动。没有把毫秒时间戳冒充版本号。
2. **如何保证“批准 Plan”不会只完成一半？** 将 Decision、Plan 替换、1～3 个 Task、依赖边、旧 Task 失效、Mission 状态、事件和回执放入同一 UnitOfWork；分别在第二个 Task、依赖、事件、回执与 COMMIT 注入失败，确认全部回滚并用原键重试。
3. **为什么审批时要做事实指纹，而不是只看 Plan Hash？** Plan 不变，但它依赖的 Profile、权限、预算、章程或 Runtime 目录可能变化。证据指纹使旧批准在依赖事实变化时返回 `PLAN_EVIDENCE_STALE`，不会用过期资格生成可执行工作。
