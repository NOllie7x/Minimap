# Minimap v0.3 阶段 3.1–3.3 Mission、Plan 与人工决策报告

**d81b1d1 首轮开发自测结论（历史记录）：** 完整实施清单 §4.1（10）、§4.2（18）、§4.3（7）共 35 项中，34 项通过，M06 最终交付拒绝为部分完成：拒绝语义、证据门槛与错误态安全拒绝已实现，正向 `awaiting_review → rejected` 依赖阶段 8 独立验证，不在本轮伪造。该结论保留为开发自测历史；独立复核随后发现 R1～R7，返修结果见第零节，不能把本节视为独立复验或产品验收。本轮使用现有 Schema v11，没有新增迁移；Planner/Reviewer 使用同步确定性替身，不代表真实模型或异步 Runtime 已接入。批准后生成 Mission Task 和依赖，但没有创建 Agent Run、Dispatch、Lease 或启动许可。

首轮起点为阶段 2 收尾提交 `4cfb8b1`；上一轮代码/文档提交为 `4b89e21` / `2e0e378`，首轮代码提交为 `2063a8064f701a69132fa2626aeea163f0d8a666`，其文档提交为 `d81b1d1`。第一次定向返修以 `d81b1d1` 为起点，代码提交为 `873ae8ef77d974f74c599093e5de4aa44365101e`，文档提交为 `e9d10a3`。第二次独立复验继续以 `e9d10a3` 为起点，仍为 Schema v11；本轮返修代码提交为 `6d718adf3954e7c27d70725f1935245f41cf2b63`。实施者自测不等于架构师独立复验或产品验收；本轮文档提交哈希由聊天交付记录。

## 零、独立复核后的定向返修（开发者自测，待独立复验）

独立复核在 `d81b1d1` 上提供外部只读脚本，发现 7 个问题、8 个行为场景失败（R2 覆盖到期前/后）。本轮在 `d81b1d1` 工作树上复现，再把对应正反例纳入 `tools/mission-governance-test.mjs` 与 `tools/dispatch-consistency-test.mjs`。没有用直接改 `missions.state`、预插目标 Task 或伪造 `valid` 证明成功；生产 Adapter 与真实模型调用仍关闭。

| 编号 | 复现前值 | 修复后值 | 入口函数 | 测试名 | 命令记录 ID | 残余风险 |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | 普通 clarification 经 `mission.blocked` 后可让高风险 Plan 生成 1 Task | 通过 — 只有服务端 `plan.review.escalated` 精确绑定当前 Project/Mission/Plan/version/hash/证据后才有审查语义；普通 clarification/scope_conflict 再审批仍 `PLAN_REVIEW_REQUIRED`，Task 0 | `repository.js` `planReviewJournal` / `planReviewHumanState` / `requirePlanReviewResolved` / `runPlanReview`；`execution-repository.js` 事件保留命名空间 | `reviewProvenanceCases`、`dispatch-consistency-test.mjs` Worker 保留事件拒绝 | `RR-IND-01`、`RR-MISSION-01` | 历史无来源决定不会被猜为审查结果，必须重新审查 |
| R2 | blocked 后恢复报 `MISSION_BLOCKER_PENDING`；审批到期扫描后恢复出幽灵 `awaiting_plan_approval` | 通过 — `mission.blocked` 持久记录原审批 ID/version/hash/证据；恢复只保留这一笔仍有效审批，其他 pending 仍阻塞；未扫描或已扫描到期均回 `planning`，原决定为 expired/cancelled | `repository.js` `blockMission` / `resumeMission` / `expireDueHumanDecisions` | `blockedPlanApprovalResumeCases`、`concurrencyCases` 恢复/审批与恢复/到期竞争 | `RR-IND-01`、`RR-MISSION-01` | 旧 blocked 事件缺少精确绑定时明确拒绝诊断，不静默猜测或清理 |
| R3 | `src/shared/**` 与 `src/*/config.json` 被判 valid 并生成 2 Task | 通过 — 按路径段 NFA 计算通配语言交集/包含；上例返回 `PLAN_WRITE_CONFLICT`，掉换、读写、Windows 分隔符/大小写、`?`、递归通配均覆盖，`src`/`src2` 正例仍 valid | `mission-plan-validator.js` `segmentNfa` / `segmentLanguagesIntersect` / `scopeCovers` / `scopesOverlap` / `concreteMatches` | `invalidPlanCases` 路径场景与 `disjoint-path-patterns` | `RR-IND-01`、`RR-MISSION-01` | 分析设 8192 状态保守上限，不能证明不相交时按冲突处理 |
| R4 | 审批申请后把 Lead Planner 改为可写，批准仍成功并生成 1 Task | 通过 — validator v2.1 将 Lead Planner 与 Work Profile 的身份、版本、状态、权限、预算和能力绑定纳入证据；申请前漂移 `PLAN_VALIDATION_STALE`，申请后 `PLAN_EVIDENCE_STALE`，原 Decision pending、Task 0 | `mission-plan-validator.js` `validatePlannerProfile` / `profileEvidenceRecord` / `validateMissionPlan` | `capabilityAndStalenessCases` planner writable/disabled/version drifts | `RR-IND-01`、`RR-MISSION-01` | 旧 v2.0 校验记录仍可读，但当前审批需重新校验生成新证据 |
| R5 | `tools:{}` 记录类型错误后调用 `.includes`，抛出 TypeError | 通过 — 先判数组形状并使用安全局部数组；对象、数字、字符串、null、错误元素和重复值均稳定返回 `INVALID_WORKSTREAM_TOOLS` 与字段路径；HTTP 返回无效 Plan 结果而非 500 | `mission-plan-validator.js` `validateMissionPlan` 局部 `workstreamTools` | `malformed-workstream-inputs`、`httpMalformedToolsCase` | `RR-IND-01`、`RR-MISSION-01` | 畸形草稿按契约保存为 invalid，不生成 Task |
| R6 | 单 Reviewer 已 approve 后换键复查进入 blocked | 通过 — 先恢复同版本、同证据的审查终态；同键返回原回执，异键和重启返回稳定 `review_passed`，不重复调用 Reviewer、不建 Decision、不再阻塞 | `repository.js` `runPlanReview` prior review 终态分支 | `reviewCompletionCases` 单/双 Reviewer、同/异键、重启 | `RR-IND-01`、`RR-MISSION-01` | 审查仍使用同步确定性替身，不代表真实模型评测 |
| R7 | Worker Profile 明确要求 `supports_resume=supported`，目录 unknown，工作项未声明要求时 Plan 仍 valid | 通过 — Profile 自身硬要求与 Workstream/工具派生要求分别校验，沿用 `reason==='matched' && matches===true`；unknown/unsupported/冲突均拒绝，无要求 unknown 的单 Agent 正例仍可批准 | `mission-plan-validator.js` `validateMissionPlan` Profile/effective requirements 检查 | `capabilityAndStalenessCases` 四组 Profile 自身能力正反例 | `RR-IND-01`、`RR-MISSION-01` | 能力满足不等于生产 Adapter 已注册或可执行 |
| J02 | 每个 Worker ready 即单独放行，不能证明先建立全部连接再竞争 | 通过 — 所有独立连接 ready 后统一放行，15 秒超时、异常/早退拒绝、最终 terminate；保留活动名额、同键/异键/相反审批、批准/到期、恢复/审批、恢复/到期与双项目票号竞争；断言最终任务、依赖、事件、回执和 Run 数 | `tools/mission-governance-test.mjs` `runConcurrent` / `concurrencyCases` | `independent connections synchronize Mission slot, approvals, expiry and replay` | `RR-MISSION-01` | 屏障证明独立连接同时起跑，不把“多连接”单独等同于已观测到写锁争用 |

第一次返修后 35 项为 **34 项通过、1 项部分完成（M06）**；第二轮独立复核已确认第一份脚本的 1 个正常对照和 8 个原失败场景全部通过，J02 的 ready 屏障已保留。第一轮记录继续作为历史；本轮 A～D 结果见下一节，仍等待架构师独立复验，不代表产品验收。Schema 仍为 v11：审查来源写入服务端事件、阻塞等待绑定写入既有 `mission.blocked` 事件，不需要迁移。

## 零·补、第二次独立复验后的定向返修（开发者自测，待独立复验）

第二次独立复验在 `e9d10a3` 上使用第二份只读脚本直接加载项目服务、路径策略与仓储，在内存 SQLite 和测试矩阵上运行 15 个定向场景。基线为 9 通过、6 失败（C2、C3、C6、C8、C11、C13）；失败路径均错误批准并生成任务。该 15 场景是定向复现集，不是整个产品统计样本。本轮没有修改外部脚本，也没有把外部路径写入仓库。

| 编号 / 场景 | e9d10a3 复现前 | 本轮修复后（工程自测） | 入口函数 | 项目内测试名 | 命令记录 ID | 残余风险 |
| --- | --- | --- | --- | --- | --- | --- |
| A / C2、C3 | 非 BMP 文件 `src/📁.json`、`src/𠮷.json` 与 `src/*.json` 共用见证文件但被判 valid，生成 2 Task | `PLAN_WRITE_CONFLICT`，申请审批 `PLAN_NOT_VALID`，Task 2→0；所有模式索引/字母表/具体值/`?` 统一按运行时不带 `u` 正则的 UTF-16 码元处理 | `mission-plan-validator.js` `segmentAlphabet` / `segmentMatches` / `segmentNfa` | `pathPatternConsistencyCases`：普通 ASCII、汉字、扩展汉字、表情、目录、大小写/分隔符、左右对调与 `?`/`??` | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | 输入仍要求 well-formed；分析达到 8192 状态上限时保守按冲突/不覆盖 |
| A / C11 | Profile 仅允许 `src/allowed-*.json`，具体写 `src/📁.json` 却 valid 并生成 1 Task | `PLAN_WRITE_SCOPE_NOT_AUTHORIZED`，申请审批 `PLAN_NOT_VALID`，Task 1→0；运行时先拒绝时规划端不再批准 | `mission-plan-validator.js` `segmentMatches` / `scopeCovers`；运行时基线 `security-policy.js` `pathMatchesScopes` | `pathPatternConsistencyCases`、`recursiveScopeBoundaryCases` | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | 未修改运行时 Profile 权限 |
| B / C13 | Profile 只允许 `src/allowed/**`，写同名文件 `src/allowed` 却授权成功并生成 1 Task | `PLAN_WRITE_SCOPE_NOT_AUTHORIZED`，Task 1→0；递归规则最少需要前缀段加 1 个非空后代，不再把父级文件算入；相同递归规则仍包含自身 | `mission-plan-validator.js` `concreteMatches` / `scopeCovers`；`scopesOverlap` 保留文件/同名目录物理冲突的保守拒绝 | `recursiveScopeBoundaryCases`：父级文件、直接/多级子文件、通配递归、相邻前缀、共享文件 writer/reader | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | `src/allowed` 与 `src/allowed/**` 作为并行写范围仍保守冲突；未实现物理文件/目录模型 |
| C / C6 | tools 含 `mcp_tool` 且显式 `supports_mcp=unsupported`，Profile/矩阵 supported，被工具隐含值覆盖后生成 1 Task | 显式要求不被覆盖；首个稳定错误码 `PLAN_RUNTIME_REQUIREMENT_CONFLICT`（路径 `runtime_requirements.supports_mcp`），随后保留 Profile 冲突/矩阵不满足诊断；审批 `PLAN_NOT_VALID`，Task 1→0 | `mission-plan-validator.js` `validateMissionPlan` declared/implicit 合并检查 | `runtimeRequirementConflictCases`：显式冲突/一致、工具隐含未写明、Profile 缺失、矩阵 unknown | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | 新增错误码不改变既有码；冲突按无效 Plan 保存，不产生批准 |
| D / C8 | Lead Planner 要求 `supports_resume=supported`、矩阵 unknown、Worker 无要求，仍 valid 并生成 1 Task | `PLAN_RUNTIME_REQUIREMENT_UNMET` 指向 `$.planning.planner_profile_id`，申请审批 `PLAN_NOT_VALID`，Task 1→0；同时要求 `reason==='matched' && matches===true` | `mission-plan-validator.js` `checkProfileRuntimeRequirements`；Planner/Worker 共用能力判断 | `plannerRequirementRevalidationCases`；加强后的 `reviewAndRevisionCases` 覆盖自动修订后的证据 | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | 同步 Planner 仍不等于真实 Runtime 已执行；unknown 不记作 supported |
| 回归 / 正例 | C1、C4、C5、C7、C9、C10、C12、C14、C15 基线已通过 | 最终脚本 15/15 PASS：C5 保持生成 2 个可并行 Task，C7/C14/C15 保持 1 Task；C1/C4 冲突与 C9/C10/C12 拒绝保持无执行资格；Run/Dispatch/Execution Command 均为 0 | 同一 `validateMissionPlan` 与 Mission 服务命令 | 原 18 行专项全部保持，新增 4 行专项输出 | `RV2-REVIEW-FINAL-01`、`RV2-MISSION-01` | 仅工程自测，等待架构师复验 |

校验器版本由 `mission-plan-validator-v2.1` 提升为 `mission-plan-validator-v2.2`。旧 Plan 与旧 validation result 保持可读；证据指纹包含 validator version，旧 v2.1 或缺少 evidence 的历史记录不会在申请审批/批准时静默重绑：`requestPlanApproval` 重验后返回 `PLAN_VALIDATION_STALE`，已有待审批 Decision 的批准事务返回 `PLAN_EVIDENCE_STALE` 并保留 pending Decision、Task 0。当前仍为 Schema v11，未新增迁移。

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
| `reviewPlan` | `planning` | 受信协调者 | 显式触发点；Reviewer ≤2；修订 ≤1；完成态按同版本/证据恢复 | `planning` 或 `blocked` | 审查事件、最多一个新版本、必要的受信升级 Decision/事件 | `PLAN_REVIEW_LIMIT`, `PLAN_NOT_LATEST` |
| `requestPlanApproval` | `planning` | owner/manager | 最新 `valid` Plan、当前事实指纹一致、审查已解决 | `awaiting_plan_approval` | pending Decision、Mission、事件、回执 | `PLAN_VALIDATION_STALE`, `PLAN_REVIEW_PENDING` |
| `approvePlan` | `awaiting_plan_approval` | owner/manager | pending Decision、版本/Hash/当前批准版本一致、重验通过、无旧在途工作 | `running` | Decision、Plan、Task、依赖、旧 Task、Mission、事件、回执 | `DECISION_EXPIRED`, `PLAN_EVIDENCE_STALE`, `PLAN_SUPERSEDE_ACTIVE_WORK` |
| `rejectPlan` | `awaiting_plan_approval` | owner/manager | pending Decision 未过期 | `planning` | Decision rejected、Plan rejected、Mission、事件、回执 | `DECISION_ALREADY_RESOLVED` |
| `cancel/expirePlanApproval` | `awaiting_plan_approval` | owner/manager / 可信时钟 | 条件更新只命中 pending；到期绝不批准 | `planning` | Decision、Mission、事件、回执 | `DECISION_EXPIRED` |
| `reopenPlanning` | `awaiting_plan_approval` / `running` | owner/manager | `running` 时无未关闭 Run/Lease/Dispatch | `planning` | Mission、取消旧 pending Decision、事件、回执 | `MISSION_ACTIVE_WORK_REQUIRES_RECOVERY` |
| `blockMission` | 活动态 | owner/manager | reason、blocker 类型、必要时 pending Decision；从等待审批进入时记录精确 Plan Approval 绑定 | `blocked` | Mission、事件、回执；保留名额、执行事实与等待审批绑定 | `MISSION_TRANSITION_INVALID`, `MISSION_APPROVAL_WAIT_INVALID` |
| `resumeMission` | `blocked` | owner/manager | blocker 已解；仅原阶段仍有效且绑定的 Plan Approval 可被保留，其他 pending 仍拒绝 | 阻塞前活动状态；原审批到期/失效时 `planning` | Mission、审批收口、事件、回执；不自动批准或重启 Run | `MISSION_BLOCKER_PENDING`, `MISSION_RESUME_EVIDENCE_REQUIRED` |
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
- 保守路径规则：规范化回斜杠和大小写后，按与运行时不带 `u` 正则一致的 UTF-16 码元计算段级通配语言交集/包含（`*`、`?`、递归尾 `**`）。递归规则最少需要前缀段加 1 个非空后代，不把父级同名文件算入授权；只证明不相交才放行，并行写写/读写冲突拒绝，有序重叠进入 Review，同名文件与递归目录的物理冲突继续保守拒绝；
- Lead Planner 与参与 Workstream 的 Profile 都必须属于当前 Project、active、v2 安全配置、工具与路径覆盖；
- Runtime 只按服务端证据匹配；Lead Planner 与 Worker Profile 自身硬要求、Workstream 显式要求和工具隐含要求分别保留并检查，同名要求冲突返回 `PLAN_RUNTIME_REQUIREMENT_CONFLICT`，不得由后者覆盖前者。矩阵比较沿用 `reason==='matched'` 与 `matches===true` 双判定；无关能力保持 unknown 不阻塞单 Agent；
- 所有 Workstream 数组先做形状校验再派生，畸形 `tools` 等领域错误不会触发底层 TypeError；
- Profile、Mission、Workstream 预算逐层校验，缺失不等于无限；
- 接口 producer/consumer 与共享文件 writer/reader 引用必须一致。

验证记录（当前 `mission-plan-validator-v2.2`）包含 Plan ID/hash/schema、稳定拓扑、预算合计、错误路径/代码、Lead Planner、参与 Profile 的角色/版本/状态/身份/权限/预算/能力绑定摘要、章程版本/hash、Runtime revision 和整体证据指纹。旧验证记录保持可读；审批申请与批准事务都按当前事实重验，Lead Planner/Worker Profile 更新或停用、能力要求变化或目录变化会让旧证据失效。审批后的事实漂移以 `PLAN_EVIDENCE_STALE` 拒绝，不静默沿用旧指纹；v2.1 旧记录不会静默升级为 v2.2。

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
- 审查升级同时写入服务端专用 `plan.review.escalated` 事件，绑定 Project/Mission/Plan ID/version/hash/证据指纹/Domain Decision；普通 clarification、scope_conflict、客户端 context 或凭空字段不能建立审查语义；
- 人工结果必须明确为 `allow_original`、`accept_findings` 或 `reject_plan`：接受 findings 要求重新规划版本；只有明确允许原版本才能申请原版本审批；
- 次数、finding ID、verdict 和证据摘要写入 Mission 事件，重启或重放不能重置；同版本同证据已完成审查时先恢复终态，不再次调用 Reviewer，也不错误升级为 `blocked`。

当前为离线同步确定性替身。后续接真实异步模型时，必须引入持久 planning job/lease，不能把网络调用放入 SQLite 事务。

通用 Decision 支持 schema 的全部八种类型。`plan_approval` 只能走专用审批事务，也不能被伪装成通用 Mission blocker；`run_recovery` 沿用停止/工作区证据；高风险 Decision 必须声明未来截止时间，到期只可成为 expired/cancelled，不能批准。Decision 完成本身不启动或重启 Run；Mission 恢复必须显式调用 `resumeMission`。从 `awaiting_plan_approval` 进入 blocked 时记录原审批精确绑定；恢复只暂时保留这一笔仍有效审批，其他 pending Decision 仍阻止恢复。审批在阻塞期间到期或证据失效时，恢复事务收口该审批并回到 `planning`，不留下幽灵审批。

## 五、批准与 Workstream 生成

`resolvePlanApprovalAndMaterialize` 在同一 UnitOfWork 内原子完成：

```text
校验 Decision/Plan/version/hash/当前批准版本/截止时间
→ 按当前事实重验 Plan、Lead Planner/Worker 证据指纹与受信审查来源/人工结论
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

下列 `R2-*` / `R3-*` 记录是 `d81b1d1` 首轮开发自测历史，不替代本轮返修结果。返修在 Windows 普通用户权限、Node.js `v24.18.0`、npm `11.16.0`、Git `2.56.1.windows.1`、Schema v11 下执行；起始 HEAD `d81b1d1`，命令记录对应本轮代码差异。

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

### 7.1 本轮返修命令记录

| 运行记录 ID | 实际命令 | 环境 / 对应版本或差异 | 退出码与工具统计 |
| --- | --- | --- | --- |
| `RR-IND-01` | 运行复核提供的外部只读脚本 `node <外部只读复核脚本>`（脚本不在仓库内，路径不写入产品代码或文档） | Windows 普通用户 / Node 24.18.0 / HEAD `d81b1d1` + 本轮代码差异 | 退出码 `0`；`PASS control`，R1、R2（到期前/后）、R3、R4、R5、R6、R7 全部 PASS，`Unexpected outcomes: 0` |
| `RR-MISSION-01` | `npm.cmd run mission:governance:test` | Windows / Node 24.18.0 / 本轮源码、测试与夹具差异 | 退出码 `0`；专项输出 18 行 `ok`，`Mission planning governance passed` 1 次；含新增 4 组行为输出及原 14 组保持 |
| `RR-FULL-01` | `npm.cmd test` | Windows / Node 24.18.0 / 本轮最终代码差异 | 退出码 `0`；`tools/test-all.mjs` 注册 28/28 套件全部通过；Mission planning governance 内 18 行 `ok` |
| `RR-PERSIST-01` | `npm.cmd run verify:persistence` | Windows / Node 24.18.0 / Schema v11 临时库、备份与恢复演练 | 退出码 `0`；v11→v11、20 张表摘要一致、完整性 `ok`、外键违规 `0`、负向约束 `ok`、触发器摘要一致 |
| `RR-MATRIX-01` | `npm.cmd run runtime:matrix -- --json` | Windows / Node 24.18.0 / 生产目录 | 退出码 `0`；3 个目录行各 16 项能力；Codex `0.180.0-alpha.5.1`/`0.180.0` 均仅 `mcp_config` 为 supported，其余真实能力保持 unknown，真实调用 0 |
| `RR-DIFF-01` | `git diff --check` | 本轮未暂存差异 | 退出码 `0`；无空白错误 |
| `RR-CACHED-01` | `git diff --cached --check` | 提交前仅暂存本轮相关文件 | 退出码 `0`；无空白错误；`AGENTS.md` 与私人讨论记录未暂存 |

`RR-MISSION-01` 中原 14 组覆盖继续保留；新增输出为 `review provenance, generic-decision isolation and explicit human outcomes`、`completed Plan review is terminal across keys/restarts and never blocks again`、`blocked Plan approval is precisely bound, resumed once and never left expired/stale`、`HTTP malformed Workstream tools return a stable domain validation result`，以及加强后的 `independent connections synchronize Mission slot, approvals, expiry and replay`。这些是行为用例统计，不把新增函数数或 `ok` 行数冒充 35 项清单与 4 项联合检查的完成数。

### 7.2 第二次独立复验与本轮返修命令记录

| 运行记录 ID | 实际命令 | 环境 / 起点或版本 | 退出码与工具统计 |
| --- | --- | --- | --- |
| `RV2-REVIEW-BASE-01` | 运行复核提供的第二份外部只读脚本 `node <外部独立复验脚本>` | Windows 普通用户 / Node 24.18.0 / 起点 `e9d10a3` | 退出码 `1`；15 场景中 9 PASS、6 FAIL（C2、C3、C6、C8、C11、C13），`Unexpected outcomes: 6` |
| `RV2-IND-01` | 运行复核提供的第一份外部只读脚本 `node <外部独立复验脚本>` | Windows / Node 24.18.0 / 本轮最终代码 | 退出码 `0`；1 个正常对照与 R1～R7 原 8 个失败场景全部 PASS，`Unexpected outcomes: 0` |
| `RV2-REVIEW-FINAL-01` | 同一第二份外部只读脚本 | Windows / Node 24.18.0 / 本轮最终代码 `6d718ad` | 退出码 `0`；15/15 PASS，`Unexpected outcomes: 0`；C2/C3 `PLAN_WRITE_CONFLICT` Task 0，C6 `PLAN_RUNTIME_REQUIREMENT_CONFLICT` Task 0，C8 `PLAN_RUNTIME_REQUIREMENT_UNMET` Task 0，C11/C12/C13 `PLAN_WRITE_SCOPE_NOT_AUTHORIZED` Task 0，C5/C7/C14/C15 正例仍生成 Task |
| `RV2-MISSION-01` | `npm.cmd run mission:governance:test` | Windows / Node 24.18.0 / 本轮最终源码与夹具 | 退出码 `0`；22 行 `ok`，`Mission planning governance passed` 1 次；新增 4 行路径/递归/要求冲突/Planner 用例，原 18 行保持 |
| `RV2-FULL-01` | `npm.cmd test` | Windows / Node 24.18.0 / 本轮最终代码 | 退出码 `0`；`tools/test-all.mjs` 注册 28/28 套件通过；Mission planning governance 内 22 行 `ok` |
| `RV2-PERSIST-01` | `npm.cmd run verify:persistence` | Windows / Node 24.18.0 / Schema v11 临时库与恢复演练 | 退出码 `0`；v11→v11、20 表摘要一致、完整性 `ok`、外键违规 `0`、负向约束 `ok` |
| `RV2-MATRIX-01` | `npm.cmd run runtime:matrix -- --json` | Windows / Node 24.18.0 / 生产目录不变 | 退出码 `0`；3 行 × 16 能力；两个 Codex 行仅 `mcp_config` supported，真实执行能力仍 unknown |
| `RV2-DIFF-01` | `git diff --check` | 本轮最终未暂存差异 | 退出码 `0`；无空白错误 |
| `RV2-CACHED-01` | `git diff --cached --check` | 提交前仅暂存本轮相关文件 | 退出码 `0`；无空白错误；未夹带 `AGENTS.md` 或私人记录 |

本轮项目内专项新增/加强的测试名为：`pathPatternConsistencyCases`（用 `pathMatchesScopes` 对预定义具体路径作独立 oracle，并检查所有共享见证文件）、`recursiveScopeBoundaryCases`、`runtimeRequirementConflictCases`、`plannerRequirementRevalidationCases`，以及带 Planner 硬要求并核对 validator v2.2 的 `reviewAndRevisionCases`。每个无效计划均断言申请审批被拒且 `missionFacts` 中的计划/决定/Task/依赖/事件/回执/Run/Dispatch/Execution Command 不变。

专项覆盖：

1. 正常 A/B/C：A、B 可并行，C 依赖两者；任务号 1/2/3、2 条边、事件连续、重启一致、无 Run/Dispatch。
2. 最小单 Workstream：无 Reviewer、无依赖，单 Agent 不因 native subagents/function tools unknown 失败。
3. 非法 Plan：0/4 Workstream、重复 key、无 required、自依赖/未知依赖/环、ASCII/汉字/扩展汉字/表情的 UTF-16 路径交集与授权、递归父文件边界、模式交集写写/读写冲突、未授权工具、跨 Project Profile、Planner/Worker 自身未知能力、显式/工具隐含要求冲突、预算缺失/越界、600 KB 输入、畸形 tools 等数组字段；`src`/`src2` 与 `?`/`??` 证明互斥时仍 valid。
4. 版本与 Decision：v1 审批失效、v2 再批准、批准计划替换、拒批、取消、到期、Profile 版本/停用与目录漂移、错误 hash、旧版/重复处理。
5. Review：2 Reviewer、1 次修订、修订仍未解决、Reviewer 异常、受信升级来源、普通 Decision 隔离、明确允许/重规划/拒绝、同版本审查终态、重启/重放不重置次数；修订验证携带 Planner 硬要求并记录 validator v2.2。
6. 并发：全连接屏障释放；两独立连接争同 Project 活动 Mission、双击 Start、同/异键审批、相反审批、批准/到期、恢复/审批、恢复/到期、两个项目同时生成票号，并由最终库状态/事件/Task/Run 计数证明唯一结果。
7. 故障：第二 Task、Dependency、Event、Receipt、COMMIT 延迟外键失败均整体回滚，移除故障后用原键重试成功。
8. 兼容：旧 Task API 可读 Mission Task，但旧 Transition 返回 `MISSION_RUN_REQUIRED`，旧 Lease Claim 不会领取；Worker 不能写入 `mission.*`、`plan.*`、`human_decision.*` 保留事件。

## 八、35 项逐项验收

| 编号 | 状态 | 实现文件与函数 | 测试文件与用例 | 预期与实测关键值 | 运行记录 ID | 差异及下一步 |
| --- | --- | --- | --- | --- | --- | --- |
| M01 | 通过 | `mission-governance-service.js` `MISSION_TRANSITIONS`；`repository.js` Mission 命令 | `mission-governance-test.mjs` 状态表/并发 Start/阻断占位 | 11 状态表完整；11 个活动/终态语义；两连接仅 1 个 Planning，0 Task | `R3-MISSION-02` | 后续状态由证据门禁失败关闭 |
| M02 | 通过 | service 私有 Symbol、`pick`；HTTP `missionMatch` 成员映射 | 越权 HTTP、伪造 actor/project、归档 Project、可写 Planner | 越权 403；伪造字段 400；归档/可写 Planner 拒绝且状态不变 | `R3-MISSION-02` | 无 |
| M03 | 通过 | `blockMission`、`resumeMission`，等待审批精确绑定 | `blockedPlanApprovalResumeCases`：其他 pending、未到期保留、到期/失效收口；恢复幂等 | 只保留绑定且仍有效的原审批；其他 pending 仍阻止；到期/无效回 planning；不新增许可 | `RR-MISSION-01` | 旧 blocked 事件缺少绑定时明确拒绝诊断 |
| M04 | 通过 | `failMission`、`requireNoActiveExecution` | manager 自报失败、system 失败、pending/uncertain Run 妨碍取消 | 仅 system 可写 failed；活动工作存在不释放名额 | `R3-MISSION-02` | 无 |
| M05 | 通过 | `cancelMission` | 无活动工作取消；pending Run 与 uncertain Run 取消拒绝 | 成功为 cancelled 且 Task 保留；活动/失联保持 running | `R3-MISSION-02` | 物理停止由后续 Supervisor 提供 |
| M06 | 部分完成 | `rejectFinalMission` | Wrong-state 拒绝；等待已解决 final_acceptance rejected | 草案/规划阶段错误返回 `MISSION_TRANSITION_INVALID`，不会误拒绝 Mission | `R3-MISSION-02` | 正向 awaiting_review 依赖阶段 8 独立验证，当前不伪造 |
| M07 | 通过 | `reopenPlanning`、批准替换事务 | 新 Plan 版本、旧 Task closed、active Run 保护 | 旧批准保留至新批准；在途 Run 时拒绝替换 | `R3-MISSION-02` | 无 |
| M08 | 通过 | `addMissionEvent`、Decision 记录、UnitOfWork | 事件写入注入故障；actor/reason/time 断言 | 事件失败时状态/回执/Decision 全部回滚 | `R3-MISSION-02` | 无 |
| M09 | 通过 | service/repository 稳定错误 | 乱序 Start/Approval/Resume/Synthesis/Reject | 返回稳定领域码，无裸 SQLite 错误或成功 | `R3-MISSION-02` | 无 |
| M10 | 通过 | `missionCommandTransaction`；HTTP 每次重验成员 | 同键同参/异键并发、撤权后重放、重启恢复 | 同键原回执、异键至多一个成功；唯一审批事件和 Task；冲突/撤权稳定拒绝 | `RR-MISSION-01` | 全连接屏障不单独宣称写锁竞争观测 |
| P01 | 通过 | `validatePlannerProfile`、Planner 证据记录、自身硬要求检查 | 可写/停用/版本/能力漂移、未知硬要求、伪造 revision/valid、普通 Decision 冒充 | C8 `PLAN_RUNTIME_REQUIREMENT_UNMET`、Task 0；申请前 `PLAN_VALIDATION_STALE`、申请后 `PLAN_EVIDENCE_STALE`；原 Decision pending | `RV2-MISSION-01` | 旧 v2.1 证据需重新校验；真实 Planner 未接 |
| P02 | 通过 | `runPlanReview` 触发点、受信升级事件与完成终态 | 无触发、高风险、普通 pending 不抢占、单/双 Reviewer、同/异键/重启重放 | 无触发 0 次；最多 2 次；已完成不重复调用/不建 Decision/不阻塞 | `RR-MISSION-01` | 当前为同步确定性替身 |
| P03 | 通过 | `runPlanReview` 自动修订 | 一次修订成功；修订仍 unresolved；Reviewer 异常 | 第二修订拒绝；新版本或阻塞 Decision；调用数不回滚 | `R3-MISSION-02` | 异步 Runtime 需持久 job |
| P04 | 通过 | validator 顶层字段检查 | 逐字段缺失/错类型；空 acceptance/空 optional arrays | 错误消息定位字段；空验收拒绝，空 optional 合法 | `R3-MISSION-02` | 无 |
| P05 | 通过 | Plan schema=2、required 布尔；旧 v1 可读 | 未知 schema、直接 revision=1、required 缺失；旧 v1 仓库测试 | v1 历史可读；v2 入口拒绝伪造 metadata；至少一个 required | `R3-MISSION-02` | 契约采用 required 布尔，无额外引用键 |
| P06 | 通过 | validator `WORKSTREAM_FIELDS` 与安全数组局部变量 | 19 字段逐一删除；tools 对象/数字/字符串/null/坏元素/重复；相邻数组错形；HTTP | 稳定 `INVALID_WORKSTREAM_TOOLS` 与字段路径，无 TypeError/500；Task 0 | `RR-MISSION-01` | 无效草稿按契约保留为 invalid |
| P07 | 通过 | validator interfaces/shared/integration | 接口 v1 正例；重复/缺失引用；无明确 writer | `version` 必填；唯一 writer/引用一致；有序集成顺序 | `R3-MISSION-02` | 复杂模式保守拒绝 |
| P08 | 通过 | Kahn topology、`parallelizable`、`max_parallel` | A/B 独立、C 依赖 A/B；输入顺序变化 | 稳定 `[A,B]`/`[C]`；C 永不在前置前 | `R3-MISSION-02` | 物理并行留给 Scheduler |
| P09 | 通过 | Planner/Worker Profile 自身 requirements、Workstream 显式/工具隐含要求分别合并 + Runtime Matrix | C6 显式 unsupported 与 `mcp_tool` 冲突；C7 一致；C8 Planner unknown；C14/C15 正例 | 冲突 `PLAN_RUNTIME_REQUIREMENT_CONFLICT` 且不覆盖；双判定不满足均拒绝，无要求 unknown 不误伤 | `RV2-MISSION-01` | 新增冲突码；真实 Adapter 仍关闭 |
| P10 | 通过 | Kahn 图校验 | 自环、两点/三点环、未知依赖、重复边 | 全部拒绝并带工作/路径信息 | `R3-MISSION-02` | 无 |
| P11 | 通过 | Profile 项目/状态/role 校验 | 缺失/跨 Project/停用/metadata 变化 | 全部拒绝；当前启用且同项目才可解析 | `R3-MISSION-02` | 无 |
| P12 | 通过 | UTF-16 码元段级 NFA、递归最少段数 `scopeCovers`/`concreteMatches`、保守 `scopesOverlap` | C2/C3/emoji/扩展汉字/? 与 ??、C11/C13、父文件与子文件、相邻前缀 | 共享见证必冲突；运行时拒绝的 Profile 范围不得批准；C13 Task 1→0；明确互斥仍 valid | `RV2-MISSION-01` | 8192 状态上限与同名文件/目录物理冲突保守拒绝 |
| P13 | 通过 | Profile permission、Runtime 证据、Planner/Worker 硬要求、证据版本 | 只读工具、路径越权、C6/C8/C11/C13、Planner/Worker 能力漂移 | 可存/可审/可批准分离；冲突/不满足/旧 v2.1 证据均阻止批准且 Task 0 | `RV2-MISSION-01` | 执行启动另走阶段 2 门禁 |
| P14 | 通过 | validator 预算与 `max_parallel` | 四个维度 exact/over；Profile 预算变化 | exact 全 valid；over 全 invalid；缺值拒绝；变化 stale | `R3-MISSION-02` | 真实费用依赖 Provider 报告 |
| P15 | 通过 | validator workstream count | 0/1/2/3/4 工作结构 | 1/2/3 valid，0/4 invalid，无部分 Task | `R3-MISSION-02` | 无 |
| P16 | 通过 | DB 版本不可变、revision/proposal 唯一 | 并发两提交同旧版本；直接 revision=1；proposal 复用 | 仅一版本胜出，另一 `PLAN_VERSION_CONFLICT` | `R3-MISSION-02` | 无 |
| P17 | 通过 | Decision binding、Lead Planner/Worker 证据、validator v2.2、expected approved/version/hash | 错 hash、旧 v1/v2.1、申请前/后 Planner 版本与能力漂移、跨版本请求 | 每个字段/版本替换均拒绝；原 Decision pending；无 Task/Run | `RV2-MISSION-01` | 旧 v2.1 证据可读但必须重新校验 |
| P18 | 通过 | `reopenPlanning`、`resolvePlanApprovalAndMaterialize` | 新草稿不改旧批准；新批准保留旧源；在途保护 | 草稿阶段旧 Task 仍 ready/旧 Plan approved；批准后旧 Task closed | `R3-MISSION-02` | 无 |
| D01 | 通过 | schema 8 类型、通用/专用服务 | 7 通用类型 + 专用 Plan Approval；plan_approval 误入通用 | 8 类均定义；通用绕过 Plan Approval 返回 `UNSUPPORTED_DECISION_TYPE` | `R3-MISSION-02` | 后续类型只落实状态合同 |
| D02 | 通过 | Decision relation SQL、service `pick`、受信审查事件来源 | 跨 Project/Mission Plan/Run、普通 clarification/scope_conflict 冒充审查 | 关联越权拒绝；普通 Decision 无审查语义，审批仍 `PLAN_REVIEW_REQUIRED`、Task 0 | `RR-MISSION-01` | 无来源历史决定要求重新审查 |
| D03 | 通过 | service/repository create Decision | 空 options、非法/缺失 high-risk deadline | 仅非空合法选项；高风险必须未来时限；非法拒绝 | `R3-MISSION-02` | 无 |
| D04 | 通过 | pending 条件更新、expiry sweep、恢复收口 | 相反批准、同/异键、批准/到期、恢复/到期并发、重复扫描 | 每 Decision 一次有效解决；到期无幽灵审批；最多一批 Task/一条事件 | `RR-MISSION-01` | 无 |
| D05 | 通过 | trusted actor/clock、HTTP membership | 伪造 requester/resolver/time、撤权后重放 | 伪造字段 400；撤权 403；解决人和时间只取可信值 | `R3-MISSION-02` | 无 |
| D06 | 通过 | explicit resume、精确等待审批绑定、no auto run | 其他 pending 并存、原审批保留/收口、generic Decision 尝试绑定 | 只忽略原有效审批；其他 blocker 仍生效；恢复不批准、不重启 Run | `RR-MISSION-01` | 无 |
| D07 | 通过 | `expireDueHumanDecisions`、resume 内到期判定、时钟边界 | 截止前批准、恰好截止/之后、阻塞期间未扫描/已扫描、恢复/到期竞争 | 到达截止即 expired；恢复切回 planning、无 Task/Run/费用/授权 | `RR-MISSION-01` | 无 |

联合检查单独计数为 4/4：

| 编号 | 状态 | 证据 | 结果 | 运行记录 ID |
| --- | --- | --- | --- | --- |
| J01 | 通过 | 3 Workstream 与最小单 Workstream 主链、重放、零 Run/Dispatch | 3 Task/2 依赖与 1 Task/0 依赖均正确，批准后物理启动 0 | `R3-MISSION-02` |
| J02 | 通过 | 全连接屏障后的独立连接争活动名额、相反审批、同/异键审批、批准/到期、恢复/审批、恢复/到期与票号竞争 | 以最终库状态、唯一成功回执、事件、Task/依赖和 Run=0 证明胜者；不把多连接单独当锁竞争观测 | `RR-MISSION-01` |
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

### 定向返修自审（实施者）

- **P0：** 本轮未发现需要调用真实模型、真实外部 MCP 或真实业务库才能闭环的 P0。新增代码仍只经临时库、确定性 Reviewer/Planner 与测试矩阵；生产 Adapter 注册保持关闭。
- **P1 已修复：**
  1. R1：普通 clarification/scope_conflict 经服务端 `mission.blocked` 也能满足高风险审查，会绕过必需审查。现在只有 `runPlanReview` 同事务写入的 `plan.review.escalated` 事件与 Decision 精确绑定才有效，申请批准与最终批准两处都复核；Worker 不能写 `plan.*`/`mission.*`。
  2. R2：等待审批进入 blocked 时丢失等待对象，且恢复无条件扫描全部 pending，导致正常审批成为自阻塞或到期后留下幽灵状态。现在进入时固化决定/Plan/version/hash/证据绑定，恢复只排除仍有效的那一笔；其他 pending 继续阻断，到期/失效在恢复事务内收口并回 planning。
  3. R3：路径前缀式重叠判断无法识别 `**` 与单段通配的共享文件。现在按段 NFA 证明交集/包含；不能证明不相交时保守拒绝。
  4. R4：审批证据只覆盖 Work Profile，Lead Planner 漂移不使旧 Plan 失效。现在 Planner 身份/版本/状态/权限/预算/能力绑定进入指纹；申请前/后分别返回 validation/evidence stale。
  5. R7：只校验 Workstream 明示要求会遗漏 Profile 自身硬要求。现在 Profile 自身 requirements、Workstream 声明和工具派生要求分别与矩阵比较，并同时要求 `reason==='matched'` 与 `matches===true`。
- **P2 已修复：**
  1. R5：畸形 `tools` 继续进入 `.includes` 导致 TypeError；现先做形状校验并让后续逻辑仅使用安全局部数组，HTTP 稳定返回 invalid Plan 结果。
  2. R6：已完成的单 Reviewer 审查在换键后误入 blocked；现先恢复同版本同证据终态，再决定是否调用剩余 Reviewer。
  3. J02：并发 Worker 曾在各自 ready 后立即启动；现等待全部连接 ready 后统一释放，并增加超时、异常退出与 terminate 清理。新增最终库计数断言覆盖异键同计划、恢复/审批和恢复/到期竞争。

第一次返修自审未发现新的绕过路径；其 R1～R7 与 J02 已由第二轮独立复验基线确认通过。特别是多连接屏障不直接证明 SQLite 写锁在同一时刻被两个事务持有，只证明所有连接已完成初始化后竞争同一业务命令。

### 第二次独立复验返修自审（实施者）

- **P0：** 未发现仍可批准绕过路径的 P0。两轮外部脚本均只触发项目服务、仓储、迁移与内存/临时库，没有真实 Provider、外部 MCP 或生产执行器；生产 Adapter 注册表保持为空。
- **P1 已修复：**
  1. A：路径模式索引、字母表和具体值遍历统一为 UTF-16 码元，与现有无 `u` 正则的运行时语义一致。非 BMP 文件或目录不会再因拆分单位不同而漏判交集或授权。
  2. B：递归尾 `**` 最少要求前缀段加 1 个非空后代；`concreteMatches` 不再把父级同名文件当命中，`scopeCovers` 按最少段数证明覆盖。相同递归规则包含自身、根 `**` 和非空后代正例保持。
  3. C：显式要求与工具隐含要求先独立保留再合并，冲突返回 `PLAN_RUNTIME_REQUIREMENT_CONFLICT`，不再最后写入者覆盖；随后继续检查 Profile 声明与矩阵证据。
  4. D：Lead Planner 与 Worker 复用同一 Profile 硬要求检查；身份/矩阵 matched 不再代替能力满足，C8 写入 `PLAN_RUNTIME_REQUIREMENT_UNMET` 并保持无效草案语义。
- **P2：** 证据版本提升至 v2.2，旧记录只读不回写；`scopesOverlap` 对父文件与递归后代继续保守冲突，没有为了 C13 放宽并行安全；8192 状态上限保持保守失败关闭。

本轮自审未发现需扩大到 3.4 的问题。以下结论仍需架构师复验：第二份脚本 15/15、专项 22 行 `ok`、完整回归 28 套件以及 v11 恢复演练均属本轮开发自测证据，不是产品验收。

### 残余风险与明确边界

- Planner/Reviewer 是同步确定性替身；真实异步 Runtime 必须使用持久 planning job/lease，不能在写事务中等待网络。
- 活动 Mission 唯一性由服务 `BEGIN IMMEDIATE` 保证，不是数据库部分唯一索引；绕过服务直接写 SQL 不属于授权路径。
- 多个服务端进程共享同一 SQLite 仍不受支持；本轮用多个独立连接验证单机事务语义。
- `markAwaitingReview`、`completeMission` 和真实 Synthesis/验收故意失败关闭，等待阶段 8 独立证据。
- 计划期路径分析不替代阶段 4 Worktree Manager 和 OS 权限隔离。
- 工作期间新增的未跟踪 `AGENTS.md` 与私有讨论记录均保持原样、未进入提交。

## 十、下一批依赖与交接

后续编号以完整实施版为准：**3.4 对应 §4.4 Agent Run 生命周期；3.5 对应 §4.5 Worker / 服务重启后的恢复。** Worktree Manager 属于阶段 4，Scheduler 与 Run Supervisor 属于阶段 5。3.4 必须把已生成的 `ready/waiting` Mission Task 作为输入，但不得使用旧 Task Lease 执行；3.5 必须区分可恢复 Session、可安全重试 Run 与必须人工处理的 uncertain Run。两者都保持当前“批准≠启动、退出≠验收”的边界，且必须继续经过阶段 2 的 Profile/Adapter 启动门禁。本轮停在 3.3，不开始 3.4/3.5。

## 十一、适合后端面试复盘的真实案例

1. **为什么没有给 Mission 加版本列也能并发安全？** 因为本阶段所有写都经过 SQLite `BEGIN IMMEDIATE` 和状态条件更新，活动 Mission 检查与写入在同一写锁内，另有唯一命令回执和 Task 票号唯一约束；worker_threads 独立连接在全连接屏障后恰好一个 Mission 获得名额。
2. **如何保证“批准 Plan”不会只完成一半？** 将 Decision、Plan 替换、1～3 个 Task、依赖边、旧 Task 失效、Mission 状态、事件和回执放入同一 UnitOfWork；分别在第二个 Task、依赖、事件、回执与 COMMIT 注入失败，确认全部回滚并用原键重试。
3. **为什么审批时要做事实指纹，而不是只看 Plan Hash？** Plan 不变，但 Lead Planner、Work Profile、权限、预算、章程或 Runtime 目录可能变化。证据指纹使旧批准在依赖事实变化时返回 `PLAN_EVIDENCE_STALE`，不会用过期资格生成可执行工作。
4. **为什么“普通人工决定已批准”不能算审查已通过？** 来源不明的人工批准可以伪造业务例外；只有服务端审查事务写入专用事件并精确绑定 Plan/version/hash/证据的 Decision 才具有审查语义。
5. **阻塞恢复为什么不能简单忽略所有 pending？** 原等待的 Plan Approval 不应成为自阻塞，但其他 Decision 仍是真实 blocker。持久化原审批精确实例后只排除这一笔，同时拒绝到期/漂移的幽灵审批，是“恢复”与“放宽安全”之间的边界。
