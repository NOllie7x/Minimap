# ADR-0007：Worktree Manager、结束快照与独立集成

> 状态：原生 Codex 已完成 R4-M01，Windows 本地 42 套回归通过。实施与复核分工见实施报告 §18，阶段独立复验和产品验收分别记录
>
> 日期：2026-12-29
>
> 起点：`d5263078fae6bb669286e3c00bf15681ccb3b966`
>
> Schema：v12 最小增量
>
> 关联：[阶段 4 实施报告](../worktree-manager-report.md)、[ADR-0001](0001-mission-core-decisions.md)、[ADR-0005](0005-mission-planning-command-authority.md)

## 背景

v11 已记录 Agent Run 的单一路径、分支、base/head 和摘要，但阶段 4 还需要证明：

- 哪次数据库操作拥有一个 Git 外部资源，Git 已经成功而数据库尚未提交时如何恢复；
- 同路径目录重建、Git common-dir 替换、Junction、外部对象库和悬空管理指针；
- Run 结束后不可变的提交链、文件范围、敏感路径和可交付证据；
- 独立 Integration Worktree、批准拓扑顺序、逐提交 mapping、冲突现场和回滚点。

仅在现有 `workspace_summary_json` 中追加 JSON 无法解决并发唯一性、跨重启所有权恢复和不可变历史，因此增加 Migration 12。

## 决策

### 1. 增加最小 v12；不改写 v1～v11 事实

v12 新增七张表：

- `mission_git_bindings`：冻结主仓库 realpath、目录 inode/birthtime、Git common-dir 身份、受管根身份、默认/当前分支、精确 Mission base、Git 版本和 Preflight 摘要。
- `worktree_operations`：记录外部 Git 操作的幂等键、请求摘要、资源键、意图、租约、结果和失败证据。
- `managed_worktrees`：记录 Run/Integration/Rollback 目录所有权、路径、branch、基线与真实目录/Git 管理目录身份。
- `run_snapshots`：保存不可变提交链、diff、状态、范围/敏感检查、日志摘要、provenance 和验证状态。
- `integration_bindings`：保存完整集成或前驱集成点的代次、活动状态、最近成功提交和证据摘要。
- `integration_commits`：保存源提交到 Integration 提交的一一映射。
- `integration_checks`：保存固定受信命令在工作树内的检查事实。

已发布 v1～v11 迁移不修改。`runMigrations()` 默认仍构造历史 v11，调用方显式请求 `through: 12`；服务端启动请求 v12。`schema.sql` 保留 v11 历史快照，v12 由迁移安装。

### 2. 主仓库、受管根与实际 Worktree 是三个不同对象

- `missions.workspace_root` 是经服务端授权并规范化的主仓库顶层。
- 受管根由 `MINIMAP_WORKTREE_ROOT` 或 `DATA_DIR/worktrees` 派生，必须在主仓库外，且不得包含数据库、凭证、备份或其他保留区。
- 写 Run 目录为 `<worktree-root>/<encoded-mission>/<encoded-run>`；Integration 和 rollback 使用独立节点。
- ID 段包含稳定摘要，避免大小写碰撞、保留名、路径穿越和机器语言差异。
- branch 为 `minimap/<mission-short>/<agent>/<workstream>-<run-unique>` 或等价的 Integration 专用前缀。

主仓库与 linked worktree 都同时保存真实路径与文件系统身份。读取时联查 `git worktree list`、Git top-level、绝对 git-dir、common-dir、branch、HEAD、索引/工作树状态；任一侧不对称或指向外部对象源即拒绝写入。

### 3. 客户端不能指定写目录或 Git 身份

- 新 `prepare-workspace` 只接受 `missionId`、`runId`、`expectedVersion` 和幂等键。
- 路径、branch、base 和仓库身份均由服务端从当前批准 Plan、Task、Run/Attempt、Profile/Workstream 和 Mission 绑定派生。
- 旧 `bind-workspace` 在启用 Worktree Manager 的生产路径中拒绝路径、branch、base 请求字段；未启用 Manager 的纯领域夹具保留为兼容测试入口。
- 只读 Run 必须记录访问根、工具、读写范围和网络模式，且保持 `workspace_mode=read_only`。

### 4. Preflight 在 Mission 启动和批准转 running 前执行

Preflight 依次验证：Git 绝对可执行路径、最低版本和命令能力、主仓库顶层、非裸仓库、common-dir、安全本地配置、对象来源、精确 base commit/tree、默认引用、dirty 分类、受管根重叠、可写探针、磁盘空间和 unsupported checkout 特性。

- `submodule/gitlink`、Git LFS 指针/LFS filter、自定义 `filter` 和 `working-tree-encoding` 本批阻断。
- 主工作区 dirty 默认拒绝，不提供客户端绕过。
- 默认分支只取可验证的 `refs/remotes/origin/HEAD`；不知道就不猜 `main`，必须显式冻结 base commit。
- Git 命令固定参数、`shell:false`、环境白名单、禁交互/网络，覆盖 hooks、fsmonitor、签名、editor、credential helper 和危险 local config。
- 异步 Git 检查完成后，写事务再次核对 Mission/Plan/Decision 版本、状态与证据绑定；Git 失败不会消费审批或生成 Task。

### 5. 写 Run 的准备、派发和启动共用同一证据

- 创建意图和资源所有权先进入短 SQLite 事务，Git 在事务外执行，完成后条件更新 Run、Managed Worktree、Operation 与事件。
- 同键异参拒绝；异键同路径/ref 只允许一个效果；竞争失败方不删除胜者资源。
- 执行前检查 Run 状态、版本、依赖、权限、Profile、预算、租约代际和有效 Worktree 身份。
- 凭据解析和 Adapter preflight 前、Adapter preflight 后、发许可前、发许可后调用适配器前均重新验证。
- Adapter/Observer 的回调不能扩大写根；产物路径继续使用同一有效权限交集和受管实际目录。
- SQLite 不能覆盖“最后一次文件系统检查到创建进程”之间的宿主机竞态；该残余窗口要求在启动前阻断并记录为未消除边界，不能据此声称绝对 TOCTOU 安全。

### 6. 结束快照、交付资格和独立验证相互分离

- 仅在确认停止或可信退出后记录 `final` 快照；未确认停止只写 `observation`，不释放 `uncertain` 名额。
- 快照合并 base→HEAD 的提交链、每提交改动、提交 diff stat、索引/工作树 diff、未跟踪文件、dirty、事件日志摘要、执行日志引用、范围和敏感路径检查。
- 合并提交、分叉、基线非祖先、空提交、截断、超出 Workstream/Profile 权限交集、敏感或禁止路径均不能成为可交付快照。
- 快照本身不执行 `add`、`commit`、`stash`、`clean` 或删除。
- 独立验证结果与 Run 终态、`run_snapshots.verification_status` 和事件在同一 SQLite 事务提交。
- 通过验证且可交付的前驱 Task 才可置为 `done` 并解析依赖；这只建立后继可执行资格，不自动创建后继 Run、不验收 Mission。
- Integration 消费前再次核验快照、目录身份、HEAD、branch、clean 和状态摘要，过期证据拒绝。

### 7. 依赖基线按批准图求传递前驱

- 依赖来自当前批准 Plan，不接收调用方提供的子集、路径或 OID。
- 前驱集合为目标的全部传递前驱，顺序取批准拓扑序中的相对位置。
- 无前驱 Run 绑定 Mission base；有前驱 Run 绑定一个 `scope=predecessors`、已通过受信步级检查的独立 Integration 提交。
- 前驱未齐、Run 未完成/未验证、快照过期、基线冲突或检查缺失时，后继 Task 保持 waiting，不能派发或启动。
- 前驱集成点只作为后继 Run 的冻结基线；Mission base 不变，完整集成仍复核整张 Plan 图和所有 Workstream。

### 8. Integration 顺序来自已批准 Plan，策略固定为逐提交 cherry-pick

消费时重新验证：

- 当前批准 Plan 的 project/mission/plan id、version、hash；
- 当前 validator 结果、证据 fingerprint、完整依赖图与 Task/Profile 归属；
- `validationResult.topology.order`、重新计算拓扑序与 `plan.integration_order` 三者一致。

同层顺序取已批准拓扑序中的位置，不按 Task ID、完成时间、请求排列或随机批次重排。

对每条 Run 仅应用其“自身 base→交付 HEAD”的线性提交范围；不接受 merge、分叉或空提交。每个源提交用 `cherry-pick --no-commit` 应用，再用固定 `commit-tree` 元数据创建 Integration 提交，提交正文写入 integration、workstream、run、snapshot、source commit 和 sequence。Git 成功而 mapping 事务失败时，重开后以父提交、树、trailer 和当前操作证据对账；无法证明则转人工。

### 9. 冲突、回滚和检查

- 真实 Git 冲突停止后续步骤，保留工作树冲突、失败路径、源提交和最后成功点；失败提交不得记为成功。
- 回滚从 `last_success_commit`（首步失败时为 Mission base）创建新的受管目录和 branch，核验树后原子把旧 binding 置为 `superseded` 并切换新活动 binding；旧冲突现场不删除。
- 回滚新 binding 保留 Mission base，并复制已证明位于成功点之前的 mapping；重试时跳过这些同源提交，避免重复应用。
- 检查只来自进程内受信固定注册：绝对 executable、固定 args、`shell:false`、最小环境、超时和输出上限；不读取仓库自报的 package script 作为任意命令。
- 缺少步级检查时不得形成前驱启动资格；完整集成完成 Git 集成但缺少最终检查时保持 `pending_verification`。Git 成功不推导产品通过。

### 10. 清理必须显式、可审计且保守

- 本批不自动删除未验收或已验收 Worktree；默认无限保留，`retention_until` 仅作为提示字段。
- 清理必须提供当前 Mission 已批准的 `final_acceptance` 或 `synthesis_exception` Decision。
- 清理前拒绝活动租约、`starting/running/uncertain`、活动 Integration 或 mapping 引用；复验目录/Git 身份，并要求包含 ignored 文件在内完全干净。
- 不使用 `git worktree remove --force`。普通移除成功后，branch 默认保留；只有 Decision 明确 `deleteBranches=true` 时，才以期望 OID 条件删除。
- 清理操作幂等；重复不会删除其他资源或创建第二个物理效果。

### 11. 首次独立复验后的定向返修

- **项目仓库独立授权**：新增服务端 `MINIMAP_PROJECT_REPOSITORIES_FILE`（每次检查重读）和静态 `MINIMAP_PROJECT_REPOSITORIES` 配置，把精确 Project ID 绑定到绝对仓库路径。生产默认拒绝新 Git 操作；未授权请求不探测目标 Git。绑定的仓库 realpath、目录身份和 Git common-dir 身份在写前、写事务及受保护读取中复核；撤权后历史重放同样拒绝。客户端路径只能匹配配置，不能产生授权。
- **先决所有权**：写 Run、Integration 和 Rollback 在第一次 Git/文件系统创建前，将包含随机 `operationId` 的独占凭据写入 `DATA_DIR/worktree-claims`。恢复只接受与当前操作、路径、branch、base、仓库和受管根身份完全一致且先于效果落盘的凭据；仅凭路径、branch 或 OID 匹配不能认领外部对象。
- **冻结内容与交付策略**：Preflight 检查实际冻结 base 树，不用当前 HEAD 替代；扫描全部受限数量的嵌套属性文件、`.git/info/attributes`、gitlink、`.gitmodules`、LFS 指针与 filter/encoding。交付快照逐提交和最终树核对 Git mode（120000/160000 等）、平台大小写规则、禁止项和 Workstream/Profile/Run 写范围交集；Integration 消费前重算实际树与历史。
- **验证绑定原结束事实**：Run 验证不再以新幂等键重新冻结可交付快照，而是按 Run/Attempt/Generation 查找退出时形成的唯一最终快照，并在验证器前后复核目录、branch、HEAD、状态摘要和主区；最终事务只消费该快照 ID 与摘要。漂移产生的新诊断快照不得成为可交付证据。
- **资源租约与迟到写入**：同一 Integration 的创建、继续、恢复、回滚共用资源占用仲裁；有效租约存在时其他连接得到 `INTEGRATION_ALREADY_ACTIVE`。过期接管先核对目录、HEAD、提交父子、完整 trailers、作者/提交时间、patch-id、实际文件集合、预期结果 OID/树和操作证据；所有异步 Git/检查边界及写事务均复核所有者、代际、租约、状态和影响行数。旧持有者迟到不能提交、释放新租约或清理胜者资源。
- **恢复与检查完整性**：Integration mapping 只证明“已应用”；恢复按顺序补齐必须的步级检查，失败停在当前步，不运行后续步骤/final，且不前移成功点。`integration_checks` 的 `not_configured` 写入补齐 `summary`；缺失任一必要步级或最终检查返回 `pending_verification`/`verified=false`。受信检查回调前后核对 Integration 目录/HEAD/branch/索引/工作树、主区和操作租约，任何漂移都拒绝写入通过证据。
- **源占用与清理对账**：Integration 在首条 mapping 前把全部源 Workspace ID 原子登记在持久化占用中；清理和集成分别在同一 SQLite 事务内互查，先到者有效。清理 Decision 必须明确目标、理由和版本，`synthesis_exception` 只有显式 `allowWorkspaceCleanup=true` 才可删；未结束、未验收、活动租约、恢复、回滚、dirty/ignored 和未解除引用均保留现场。Worktree 删除、branch 删除/保留分步持久化进度，启动与同键重试只在证据足够时补记一次 `cleaned`、事件和回执；锁残留、同名重建或归属不明转人工。Branch 缺失使用 `show-ref` 语义确认，任意其他 Git 错误不视为不存在。
- **诊断归属与夹具清理**：恢复诊断先由当前授权范围建立 Mission 分区、Run、Integration、Rollback 和旧布局引用集合，再在受管根内递归识别真正无主目录；不暴露或删除其他 Mission 分区。测试夹具对目录型链接/Junction 使用 `rmdir`，关闭所有重开数据库连接并等待句柄释放后仅删除自身拥有的临时根。

### 12. 第二次独立复验后的定向返修

- **只消费可重证的源增量结果**：每次实际应用和受信检查前后重新核对仓库/Mission 授权、操作租约与代际、全部源 Run/Attempt/快照、源目录身份/branch/HEAD/索引状态摘要、主区摘要以及 Integration 目录、branch、HEAD、parent。Integration 结果树由显式 `merge-base` 的 `merge-tree` 从已验证父树和该步源提交独立计算，实际暂存区写出的树必须完全一致。无冲突的额外暂存、部分暂存、同路径改写或模式变化不进入提交，不以 reset/clean/删除修复现场。只有受信钩子已形成的纯 conflict 索引继续按既有冲突契约保留并报告，不在其上叠加修改。
- **检查资格绑定当前有效配置**：`integration_checks.command_digest` 绑定 phase、key、kind、可执行文件、参数、超时、commit 与 tree；复用只接受完全一致的通过记录。完整集成的最终有效配置必须覆盖 test、build、lint 三类且全部通过，缺类或可选类别替代保持 `pending_verification/verified=false`，并记录具体缺项；真实失败保留 `checks_failed`。配置变化时旧检查只作历史保留，旧成功不可由新键复用，新消费创建新一代次并重新取证。
- **回滚证明与历史树隔离补查**：回滚新 binding 从 Mission base 开始，随每条保留 mapping 的检查证明逐级推进 `last_success_commit`，不会在补查前预置到旧成功点。每条 retained proof 绑定原代次、原 mapping、源 Run/快照、父链、目标树和原命令证据；证据完全匹配时可显式溯源复用，否则在受管根专用临时 Git Worktree 还原准确 historical tree 补查。不得把 HEAD 检查写给历史提交，也不得重复应用已保留贡献。
- **决策时固定清理版本，唯一权威 final**：批准 `final_acceptance`/`synthesis_exception` 时，由受信决策事务为每个列出目标冻结当时版本、branch、Run/Attempt/代际与唯一已通过快照；客户端提交字段不能授予版本。执行清理不得选当前最新快照或只按时间比较，缺证、目标集合不全、批准后出现新验收版本均拒绝并要求新决定。同一 Run/Attempt/代际在写事务内唯一检查 final，后续诊断只能记录 observation；验证、交付、集成、清理与读取使用同一权威证据。
- **快捷回执先核对原始请求**：清理、已 superseded 回滚、已完成集成和已提交恢复都不能在幂等键冲突、actor 不符、撤权或请求参数改变时直接复用旧回执。内部 `recover` 持久绑定原外部 Integration 命令的 scope、target、plan 与 request fingerprint；仅精确匹配且已提交时返回同一 integrationId 的回执，不读取变脏源或执行 Git。跨操作或同键异参仍返回 `IDEMPOTENCY_KEY_CONFLICT`。
- **测试规模调整不降低断言**：新增 R4-G01～G05 仓内套件后完整回归为 38 套。Worktree joint acceptance 的外层保护上限从 300 秒调整为 900 秒，与既有 remediation 套件一致；同时把逐检查重复的完整内容扫描收敛为“冻结快照摘要 + 当前目录/Git 身份、branch、HEAD 与 clean 状态摘要完全一致”的等价复核，初始消费仍执行完整内容、属性与权限交集重算。

### 13. 第三次独立复验后的定向返修

- **清理前验证完整批准集合**：清理 Decision 的 `workspaceIds` 是完整批准集合，单次物理清理仍只处理请求目标。删除意图前逐目标核对冻结身份、目录/ref、可处置状态、冻结版本与唯一通过 final，并校验 `workspaceVersions`、`expectedHeads`、`expectedHead` 等全部显式声明；批准后才出现的新版本不能补齐旧决定。集合中已由同一决定清理的目标可凭原提交回执跳过，其他缺失、运行中、活动引用、版本或身份变化均阻止整组清理。
- **隔离补查只清理可证明干净的自建树**：历史补查临时 Git Worktree 建立初始目录身份、Git 管理身份、双向登记、提交和树基线。只有原操作租约仍有效、身份与登记未变、HEAD/tree 符合预期、包含 ignored 在内完全干净时，才无 `--force` 定向移除；任何异常、新文件、替换、越权或移除失败都保留现场，并把原失败原因、状态摘要、登记和恢复路径写入操作证据，不运行仓库级 prune。
- **检查要求按 Integration 作用域生效**：前驱基线只依赖步级检查配置和实际证明，完整集成叠加 test/build/lint 最终要求。旧版合并摘要只有在存储的 step 配置与当前前驱要求完全等价、且摘要自校验成立时才可沿用；配置补齐或变化时旧记录保留为历史，新键创建新代次重新取证。待验证前驱补齐检查后可通过新代次完成，同键历史重放仍保持原回执。
- **后继只消费当前有效前驱证明**：后继建树先重新解析当前批准图和传递前驱，不接受仅可查看的历史回执直接授权新写。入队、领取、Adapter preflight、发许可前和执行前均复核冻结基线、当前前驱证明、目标 Task、Run/Attempt/代际与来源快照；历史同键回执仍可在撤权检查后无 Git 重放。许可后发生失效时按既有停机恢复语义记事实，不调用执行器。
- **等价重验显式关联不可变 base**：前驱因检查配置变化而重验时，替代 binding 必须通过 `revalidatesIntegrationId` / `supersededByRevalidation` 双向关联，并与原代次具有同一批准图、输入摘要、base、来源映射、每步结果树和最终树。后继继续使用原不可变 base 时，必须验证这条关联和两侧 mapping 父链；无法证明等价或当前代次失败则拒绝。
- **成功复用持久绑定新逻辑请求键**：完成集成、前驱基线、已回滚集成和已清理资源的成功复用，在核对当前授权与有效消费证据后，以原子短事务写入 committed 逻辑操作，绑定 actor、作用域、外部命令、完整请求指纹、参数与原回执。同键同参可在源变脏或服务重开后不访问 Git 重放；同键异参、跨操作或撤权后读取被拒绝，同一资源仍只保留一个物理效果。双连接同键竞争由数据库唯一约束收敛，回执 COMMIT 故障回滚后可用同键补记。
- **Integration 状态分类与 ignored 覆盖保护**：普通 `1 AM` 等部分暂存记录不归为合并冲突，只有真实 unmerged 记录标记 conflict；普通外来变更在 Git 应用前按 `WORKTREE_NOT_CLEAN` 拒绝。Integration 初始、后续、回调后与恢复边界均检查包含 ignored 的现场，任何可能被 Git 覆盖的 ignored 文件都保留原字节、索引、HEAD 并拒绝应用，不写入 conflict 或成功 mapping。

### 14. 第四次独立复验后的定向返修

- **跨平台子进程断言**：CLI 子进程的公共隔离键与平台键分开验证。Windows 必须包含 `SystemRoot` 等宿主必需键；非 Windows 不得要求或人为注入 Windows 专用键。父进程标记、凭证、空 `PATH`、临时 `HOME` 和通用身份隔离继续逐项验证。
- **测试临时根的规范身份**：测试只对自己创建的临时根在 Mission 绑定前取真实路径；生产启动检查不比较或改写绑定，仍拒绝 Mission 根或 Worktree 的 Junction/符号链接替换和越界。
- **完整前驱证明随消费复核**：每个依赖输入的解析结果保留本次使用的原始前驱 Integration、当前代次、来源摘要、证据摘要和父链。Integration 在每个外部回调、应用边界、受信检查子进程前后、恢复、复用及最终事务前重新解析当前传递证明；写事务内再次核对来源 Run、Attempt、代次、快照、冻结绑定和最新前驱代次，禁止仅凭历史通过或旧边推进。
- **缺少前驱取证服务时拒绝推进**：Lifecycle 与 Launcher 共用“写型 execution Run + 持久化依赖或依赖基线绑定”的判据。任一服务未注入 Integration Manager 时，依赖 Run 不得入队、领取、发放许可、调用执行器或产生用量；无依赖、只读、历史回放、取消与合法恢复保持原语义。
- **清理已发生效果与原键对账分离**：清理提交失败后，先用当前授权、原决策、请求指纹、资源绑定和操作所有权认领原操作，再按持久化进度、目录/Git 登记和 branch 结果完成一次补记。纯对账不因其他目标后续变化而改写历史；仍需删除目录或 branch 时才重新验证整个尚未处置目标集，同名重建或归属不明继续保留现场。
- **回滚复用只引用原物理回滚**：新键复用已回滚 Integration 时，从唯一 committed 物理回滚操作及其冻结目录、branch、目标提交、树、原映射和保留证明生成不可变回执；当前活动 Integration 的后续 HEAD 和状态不进入旧回滚结果。新逻辑操作记录原操作、actor、目标、树和请求指纹；同键重放、并发、撤权及回执提交故障均不再次执行 Git 回退。

### 15. 第五次独立复验后的定向返修

- **物理删分支前的归属与占用复核**：`git worktree list --porcelain -z` 的解析结果保留原始 branch ref。受管 Worktree 的身份核验要求目标完整 `refs/heads/<branch>` 只由当前受管路径检出；清理目录后、实际 `update-ref -d` 前再次复核当前项目仓库授权、不可变 Mission 仓库绑定、主仓库与 Git common-dir 身份、目标 ref 的预期 OID，以及完整分支引用是否被主工作区或其他登记工作树占用。
- **占用时拒绝且不制造新效果**：目标分支被主工作区或其他工作树检出时返回 `WORKTREE_CLEANUP_UNAVAILABLE`，记录 `reason=BRANCH_CHECKED_OUT`、完整 ref 和占用数。不执行强删、不自动切换用户工作区、不移除其他登记、不写 `cleaned`/成功事件；分支、用户 HEAD、索引、文件和已有清理进度保持原样。占用解除后，原键续删重新按相同判据判断并可安全完成。
- **保留已发生效果与原键恢复语义**：`branch_delete_intended` 只会出现在受管目录已被移除并持久化之后，因此续删在该阶段被占用或 OID/仓库复核拒绝时，操作保持 `git_applied`，不能误降为 `failed`。启动恢复仍不执行新的分支删除；目录和分支效果完整时才补记一次回执，同名重建、缺证和人工状态继续保留。
- **保障边界**：实时登记检查与 OID 条件 `update-ref` 之间不存在 Git 提供的原子“检查占用并删除 ref”原语。目标 ref 若在两者之间前进，OID CAS 会拒绝；若外部进程恰在列表检查后、`update-ref` 前完成同 OID 的符号 HEAD 切换或同 OID 重建，仍存在无法由单次预查消除的宿主机 TOCTOU 窗口，不能表述为并发互斥。

### 16. 受管分支的实际归属与中断恢复

R4-M01 补充 §15。第六次复验发现，两个工作树的分支拼写不同也可能共用一个引用。直接比较名称会漏掉 Windows 大小写别名。只比较 OID 还可能沿符号引用删除其他分支，或在重试时删除已经重建的分支。

- **共同判据。** Run 和 Integration 都要求受管 HEAD 直接指向预期完整分支。Git 只读检查核对 common-dir 身份、完整登记、分支本身及当前 OID。对松散引用比较实际文件身份。需要判断占用时，同时检查主区和 linked worktree 的变基、更新其他引用及二分定位记录。普通 detached HEAD 与独立的同 OID 分支可以共存。证据异常或无法排除别名时拒绝写入。
- **写入目标。** 受管写入只允许预期工作树独占该引用。清理移除目录前也要满足独占，删除分支前必须无人占用。继续集成在恢复、应用前、回调后及更新前重新检查。删除和集成更新均显式指定受管完整引用，使用不跟随符号引用的 `update-ref --no-deref` 和预期旧 OID。保留项目授权、所有者、租约代次、主区及输入证据检查。
- **清理连续性。** 首次准备删除分支时，在已有操作的 cleanupProgress 中保存 branchProof。它绑定完整引用、批准的 OID、分支 reflog 的文件身份与完整内容摘要。reflog 不存在时使用可核实的松散引用身份及内容。正常 pack-refs 可凭未变的 reflog 继续。缺少旧进度证明、身份变化或材料不可读时不继续自动删除。无须迁移，已提交历史回执仍按原授权和请求重放。
- **恢复。** 直接重试与启动扫描共用引用观察。不把悬空符号引用当作缺失。已记录的删除尝试遭拒后，后续缺失也不能单凭意图补成成功。占用解除并重新证明归属后，原键可以继续。启动扫描只补记已证明的效果，歧义转人工。进度、回执、状态与事件沿用原来的分步持久化及最终事务。
- **限制。** Git 检查、外部操作与 SQLite 提交之间仍有时间窗口。旧值条件能拒绝 OID 前进，无法锁住另一个进程的同 OID 检出或重建。证据以可信 Git 和本机可观察的文件身份为基础。若同时缺少可证明的分支日志与松散引用，或日志超过 8 MiB，保留分支并要求人工核查。没有新增强制删除、自动切换或回退用户区的能力。

### 17. 第七次独立复验后的定向返修

第七次独立复验把 R4-M01 的清理缺失判断判为阻断 `R7-B01`：进程在 `branch_delete_intended` 后中断，用户把分支改名保留；直接重试和启动扫描都把旧短名缺失补成 `cleaned / committed` 与一次成功事件。R4-M01 的共同规则继续有效，并补充以下边界。

- **缺失不等于已删。** `branch_delete_intended` 只表示已持久化删除意图。分支缺失时，恢复路径不得仅凭该阶段或阶段文本推定 `deleted=true`；必须拿到与该操作绑定的持久化完成证明，否则返回恢复失败、保留分支和现场并转人工，不能写成功回执或 `worktree.cleaned`。
- **完成后结果才可补记。** 只有已写入 `stage=branch_removed` 的 `branchResult`（`deleted`/`alreadyMissing` 二选一），或首次观察为 `initialBranchExisted=false`，才允许缺失分支补记。`branchDeleteRejected=true`、悬空符号引用、同名重建以及只看到意图而没有完成结果的情形继续拒绝；直接重试与启动扫描共用同一判断，启动扫描不发起新的删除。
- **结果字段要穿过失败脱敏。** 进度写入 `branchResult` 时同时持久化浅层布尔字段 `branchResultDeleted`、`branchResultAlreadyMissing`；通用 `safeDetails` 在操作失败释放时的深度限制可以折叠嵌套对象，但这两个布尔值必须保留，供后续原键或启动对账使用。嵌套 `branchResult` 仍是原始证明。
- **保留已证实补记。** 真正完成目录移除和分支删除后、最终事务失败时仍可用原键或启动扫描补记一次；保留分支清理、初始不存在分支、同名重建保护和已提交历史回执不变。
- **剩余歧义。** 物理 `update-ref` 已执行但尚未能持久化 `branch_removed` 时进程退出，仍可能表现为只有意图而分支缺失；该情形现按缺证转人工，不能为了自动完成而重新猜算。ADR §15～16 的宿主机并发时间窗继续存在，本次不扩大自动删除能力。

## Schema 约束与并发语义

- 操作幂等键在 Mission + actor 下不区分操作类型唯一，跨操作复用返回 `IDEMPOTENCY_KEY_CONFLICT`。
- 活动路径/branch、Managed Worktree 资源和 Integration 活动作用域均有唯一索引。
- Operation/Managed Worktree 身份字段、Snapshot 证据、Integration mapping/check 历史使用触发器保护不可变或合法状态转换。
- 每个外部 Git 操作通过短租约认领；活跃租约不可被另一调用方抢占。旧进程租约到期后，同键或启动恢复按完整匹配证据补记。

## 明确限制

- 不实现阶段 5 调度器或常驻 Supervisor；本批只提供可调用的受信准备、复核和 Integration 能力。
- 不支持 checkout 会执行外部程序或改变对象来源的配置、submodule、Git LFS、自定义 filter、working-tree encoding 和仓库外对象库。
- 不自动解决语义冲突，不合并主分支，不 Push，不执行发布，不改写 Mission 验收状态。
- 生产 Integration 检查注册为空，因此 Git 集成只能保持 `pending_verification`。阶段 8 必须注入项目受信检查后才能把集成结果标为已验证。本轮修复和本地复核由同一实施者执行，阶段独立复验结论须另行记录。
- 真实 Provider、外部 MCP、原生 Subagent 和阶段 5 常驻进程不在本批授权内。
