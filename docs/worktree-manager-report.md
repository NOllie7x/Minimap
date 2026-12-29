# Minimap v0.3 阶段 4 Worktree Manager 与代码隔离实施报告

更新日期为 2026-12-29，最新交付见 §18。

§1～17 保留 DeepSeek Flash CLI 的历次实施记录。§18 记录原生 Codex 接手第六次定向返修后的实施与验证。各轮结论仅适用于当时受测版本，产品最终验收由产品负责人决定。

## 1. 基线、范围与执行顺序

- 工作根：`D:\Minimap`；分支 `main`。
- 实施起点：`d5263078fae6bb669286e3c00bf15681ccb3b966`（阶段 3 本地工程验收提交）。
- 起点代码提交：`e79ffa20b04d6777aa6682856160b6caeac2889d`。
- 阶段 4 代码与测试提交：`3d69dbcc0eb89077a4ecc6b128c772ade20c4303`。
- 起点工作树仅有未跟踪的平台讨论文档和 `docs/开发指令/`；本实施不读取、不暂存、不提交私人平台讨论文档，也保持 `AGENTS.md` 与 `docs/开发指令/` 原样。
- 范围终点：完整实施清单 §5.1～§5.4 的 P01～P09、W01～W11、S01～S10、I01～I09 共 39 项，以及联合项 J01～J05。停在阶段 4，不进入阶段 5、不启动真实模型、不 Push。
- 执行顺序：先建立 v12 持久化与可信 Git 边界，再依次完成 P、W、S、I，最后完成 J01～J05、文档和全量回归。

### 基线运行记录

| 记录 | 命令 | 退出码 | 实测 |
| --- | --- | --- | --- |
| B01 | `npm.cmd test` | 0 | 起点 31/31 套件通过；阶段 3 既有回归完整保留 |

## 2. 设计决定（实现事实）

### 2.1 Schema 选择

v11 已能记录 `agent_runs` 的单一路径、分支、基线、HEAD 和 `workspace_summary_json`，但无法以一次逻辑操作持久表达以下事实：

- Git 外部操作前的意图、请求摘要、所有权与资源唯一性；
- 主仓库、Git common-dir、受管根和 linked worktree 管理目录的跨重启文件系统身份；
- 结束快照的不可变证据、验证状态与交付资格；
- integration branch、每步集成点、commit mapping、失败现场和检查结果。

因此新增最小增量 Migration 12；不修改 v1～v11 事实。旧数据库仍按 v11 建立或读取，调用方明确请求 `through: 12` 时安装 v12。服务端启动请求 v12。新增表为：

- `mission_git_bindings`
- `worktree_operations`
- `managed_worktrees`
- `run_snapshots`
- `integration_bindings`
- `integration_commits`
- `integration_checks`

### 2.2 安全边界

- Git 只通过服务端配置的绝对可执行路径和固定参数数组运行，`shell:false`，环境白名单，禁交互、禁网络协议、禁 hooks/fsmonitor/签名和仓库本地危险配置。
- 客户端提交的路径、branch、命令、环境、仓库身份、布尔标志均不能授予权限；写 Run 的目录和 branch 由服务端从 Mission 绑定、受管根、Run/Attempt 和 Profile/Workstream 派生。
- 主仓库与受管根不得互相包含；受管根不得覆盖数据库、凭证等保留路径。
- 每个写 Run、integration、rollback 目录均有唯一数据库所有权和真实目录/Git 管理目录身份；缺失身份、链接替换、登记不对称或无法确认时拒绝写入并保留现场。
- SQLite 与 Git 不在同一事务中。短事务记录意图，锁外执行 Git，再以条件更新记录结果、事件与回执；崩溃后只对完全匹配的意图补记，歧义转人工。

## 3. 进度总览

| 分段 | 范围 | 状态 |
| --- | --- | --- |
| P | P01～P09 | 实施者自测通过，等待独立复验 |
| W | W01～W11 | 实施者自测通过，等待独立复验 |
| S | S01～S10 | 实施者自测通过，等待独立复验 |
| I | I01～I09 | 实施者自测通过，等待独立复验 |
| R4-A01/A02 | 依赖基线与批准顺序补充 | 已并入 W、I03～I05、J02 |
| J | J01～J05 | 实施者自测通过，等待独立复验 |

39 个清单项均已完成本地实现与实施者自测。另有 R4-A01/A02 补充约束和 J01～J05 联合检查单独计数，不冲抵或增加原清单项。产品验收与原生 Codex 独立复验尚未进行。

## 4. P · Git Preflight

实现入口：`server/git-runtime.js`、`server/worktree-manager.js`、`server/mission-governance-service.js`、`server/repository.js`。

专项：`tools/worktree-preflight-test.mjs`，命令 `npm.cmd run worktree:preflight:test`。

| 编号 | 状态 | 实现与预期 | 实测证据 / 限制 |
| --- | --- | --- | --- |
| R4-P01 | 通过 | Mission `start-planning` 与批准前读取并规范化仓库；不存在、普通文件、裸仓库、父仓库内普通子目录均在任何 Mission/Plan/Task 写入前拒绝。 | 正例返回真实顶层；负例 HTTP 类状态 409；拒绝后 Mission/Plan/Task 仍为 `1/0/0`。 |
| R4-P02 | 通过 | 实际执行 `git --version`、`--list-cmds=main`，探测 `worktree/status/diff/cherry-pick`；缺失、超时、无效/不可执行路径返回稳定错误。 | 实测 Git 2.56.1；缺命令 409、超时 504、缺可执行 503。 |
| R4-P03 | 通过 | `path.resolve`/`realpath`、目录 inode/birthtime、盘符大小写与跨卷判断；相对路径、Junction、同路径重建拒绝。 | `..` 别名归一到真实顶层；跨盘不存在路径拒绝；Junction 与受管仓库重建由身份差拒绝。 |
| R4-P04 | 通过 | 记录主仓库/common-dir 身份、可验证 `refs/remotes/origin/HEAD` 默认分支、当前分支、精确 base OID 及来源；默认未知不猜 `main`。 | 实测默认 `main`、当前 `feature`、base 来源 `mission.base_commit`；批准前主分支漂移不改冻结基线。 |
| R4-P05 | 通过 | `status --porcelain=v2 -z` 分类 clean/staged/unstaged/untracked/conflict，不修改主区 HEAD/文件。 | 五种真实仓库均得到对应分类；冲突仓为 1 个 conflict，HEAD 不变。 |
| R4-P06 | 通过 | dirty 默认拒绝且无客户端绕过；批准前新变脏在事务外 Preflight 失败，旧审批/Plan/Task/绑定/文件/索引保持。 | 真实 dirty 批准返回 409 `WORKSPACE_NOT_CLEAN`；Decision 仍 pending、Plan 仍 valid，所有相关表计数不变。 |
| R4-P07 | 通过 | base 解析为精确 commit，再校验对象类型、tree 与祖先/交付链可用性。 | 正例记录完整 base/tree；不存在对象与 blob 均返回 `BASE_COMMIT_UNAVAILABLE`。 |
| R4-P08 | 通过 | 校验受管根与仓库/保留路径不重叠，独占创建探针并删除；观测卷可用空间，阈值取 `max(256 MiB, 2%)` 或显式服务端配置。 | 正例真实磁盘可写；注入 999B/阈值 1000B 返回 507 `LOW_SPACE`，写探针 false 返回 `WRITE_DENIED`。 |
| R4-P09 | 通过 | 派生 ID 带稳定摘要，branch/ref 校验覆盖穿越、保留名、尾点/lock、选项样式和大小写；受管根重叠、危险 local config、attributes filter 拒绝。 | 8 组恶意 ID 无大小写碰撞；`--upload-pack`、`../`、`*.lock` 拒绝；本地 fsmonitor 与 filter 在命令执行前拒绝，无标记文件产生。 |

## 5. W · 独立创建、绑定、恢复

实现入口：`server/worktree-manager.js`、`server/mission-run-lifecycle-service.js`、`server/mission-run-launcher.js`、`server/dispatch-repository.js`、`server/mission-run-recovery.js`。

专项：`tools/worktree-manager-test.mjs`，命令 `npm.cmd run worktree:manager:test`。

| 编号 | 状态 | 实现与预期 | 实测证据 / 限制 |
| --- | --- | --- | --- |
| R4-W01 | 通过 | 每个写 execution Run 在 DB 中唯一占用 Managed Worktree 与 branch；Retry 生成新 Run/Attempt 与新资源，旧资源保留。 | 真实失败 Attempt 与 Retry 得到两个路径/branch、两个 `managed_worktrees`，旧目录与旧 branch 均存在。 |
| R4-W02 | 通过 | 按 `<worktree-root>/<encoded-mission>/<encoded-run>` 派生；编码对恶意 ID 稳定且大小写无碰撞。 | 实测派生目录父级为编码 Mission、叶为编码 Run；P09 覆盖 8 组碰撞/穿越输入。 |
| R4-W03 | 通过 | branch 使用 `minimap/<mission-short>/<agent>/<workstream>-<run-unique>`；同 Agent/Workstream 的 Retry 不复用 ref。 | 两个 Attempt 的 branch 不同且均不存在于既有 branch；实际成功绑定由 `git worktree list` 确认。 |
| R4-W04 | 通过 | Adapter 只接收服务端绑定路径；启动前、Adapter preflight 后、许可前、许可后均复核同一目录/Git 身份。 | 真实 Node 子进程读取 `cwd`、`git top-level`、HEAD、branch，全部与绑定一致；J04 覆盖回调中替换拒绝。 |
| R4-W05 | 通过 | 路径/branch/资源唯一索引与 Operation 活跃租约共同仲裁；失败方不发许可、不删除胜者。 | 两个独立 SQLite 连接竞争同一 Run，恰一成功、一 `WORKTREE_RECOVERY_REQUIRED`；形成一个物理 Worktree/绑定。 |
| R4-W06 | 通过 | 只读 Run 持久记录根、工具、读写范围、网络模式，且不能通过准备接口升级写入。 | 记录 root、`tools=[read_file]`、`writeScope=[]`；升级请求返回 `READ_ONLY_REQUIRED`，Run 仍 `read_only`。 |
| R4-W07 | 通过 | Operation 先记意图并占资源，Git 后条件提交；Git 成功、DB 失败保留 `git_applied` 并允许原键对账；清理重放不重复删除。 | 注入 `run.worktree_ready` 事件失败后 Git 目录存在、Run 未绑定、Operation `git_applied`；去故障后原键变 `committed`，仅一个物理目录。 |
| R4-W08 | 通过 | 处理路径/branch 已存在、Git ref 锁、登记残缺；拒绝时保留外来对象并给出错误。 | 路径冲突/ branch 冲突分别返回 `PATH/BRANCH_CONFLICT`；ref lock 返回 `GIT_LOCKED`；异分支同名登记保留并转人工恢复。 |
| R4-W09 | 通过 | 支持合法空格、中文与特殊路径；在宿主安全长度阈值前拒绝过长派生路径。 | 实测 `路径 空间 #1` 成功创建；另一真实根派生长度 258 大于限制 240，在 Git 前拒绝。OS ACL 拒绝由写探针注入覆盖，未修改系统 ACL。 |
| R4-W10 | 通过 | 每层防链接/Junction；保存并比较实际 Worktree 目录与 Git admin 目录身份；拒绝 same-path rebuild、管理指针错配、外部对象库。 | 真实 Junction、目录移走重建、`.git` 指针改到外部均拒绝；`objects/info/alternates` 外部来源在 W10 反例拒绝。 |
| R4-W11 | 通过 | P 阶段统一阻断 submodule/gitlink、`.gitmodules`、LFS 指针/配置、自定义 filter 与 working-tree encoding。 | 真实 gitlink 仓库与 LFS pointer 仓库均返回 `WORKSPACE_UNSUPPORTED_CONTENT`，Worktree 表为 0。 |

依赖规则另实现在 `server/integration-manager.js#preparePredecessorBaseline` 和生命周期验证事务：只有快照交付且验证通过的前驱才会置 Task `done`、解析依赖；缺少前驱时后继 Task 为 waiting，且不能创建/准备写 Run。

## 6. S · 结束快照与交付资格

实现入口：`server/worktree-manager.js`、`server/mission-run-launcher.js`、`server/mission-run-lifecycle-service.js`、`server/mission-run-recovery.js`、`server/dispatch-repository.js`。

专项：`tools/worktree-snapshot-test.mjs`，命令 `npm.cmd run worktree:snapshot:test`。

| 编号 | 状态 | 实现与预期 | 实测证据 / 限制 |
| --- | --- | --- | --- |
| R4-S01 | 通过 | 最终快照记录 base→HEAD 每提交、changed files、三份 diff stat、untracked、dirty、状态摘要、脱敏事件日志与 logRef。 | 两次真实提交快照含 2 commits、2 changed files、11 条日志；无 untracked、dirty=false，证据摘要写入不可变表。 |
| R4-S02 | 通过 | 冻结 base/head/branch；detached、branch 漂移、非祖先或不相关历史不可交付。 | detached 复核拒绝；重写无关闭提交后生成快照为 `BASE_NOT_ANCESTOR`、`not_deliverable`。 |
| R4-S03 | 通过 | 写交付只消费已验证 linear commit chain 或受控最终快照；无提交保留诊断，绝不自动 add/commit。 | 双提交链可交付；取消后零提交快照为 `NO_COMMITTED_DELIVERY`，HEAD 不变。 |
| R4-S04 | 通过 | Integration 消费前重新核对绑定目录、HEAD、branch、clean 与状态摘要，快照后变化使证据过期。 | 快照后新增文件时 `assertDeliverableRun` 返回 `WORKTREE_NOT_CLEAN`，未创建 Integration。 |
| R4-S05 | 通过 | staged、unstaged、untracked、真实冲突均标记不可合成，保留文件，不 stash/clean/delete。 | 三种 dirty Run 均 `DIRTY_WORKTREE` 且文件仍在；真实 merge conflict 保留 1 个冲突，交付状态 `not_deliverable`。 |
| R4-S06 | 通过 | 逐提交检查授权范围，不仅检查最终树；覆盖越界后再还原。 | Run 先提交 `outside.txt` 再删除，最终树干净但快照仍为 `SCOPE_VIOLATION`。 |
| R4-S07 | 通过 | 禁止路径优先并扫描敏感文件/凭证路径；不把文件内容写入事件或 SQLite。 | `.env` 提交得到 `SENSITIVE_PATH`；数据库文件与 WAL 中检索假密钥内容为 0 命中。 |
| R4-S08 | 通过 | 快照冻结 Plan/version/hash、Task、Workstream、Run/Attempt/generation、Profile 版本/快照摘要、repository/workspace 与 base。 | 实测全部字段与当前批准记录一致；Integration 再校验并拒绝漂移。 |
| R4-S09 | 通过 | 任何自动路径都不删除未验收目录；Integration 成功也不删除源 Run Worktree。 | 完成 Run 被完整集成后源目录仍存在，Managed 状态保持 `snapshot_ready`/`preserved`。 |
| R4-S10 | 通过 | 默认无限保留；`retention_until` 仅提示。显式清理需已批准 Decision、无活动租约/恢复/Integration、身份与 clean（含 ignored），不使用 `--force`；branch 默认保留，显式时 CAS 删除。 | ignored 文件与活动 Lease 均拒绝；clean 后目录移除、branch 按策略保留或条件删除；同键/异键重放不重复删除。 |

## 7. I · 独立 Integration Worktree

实现入口：`server/integration-manager.js`、`server/worktree-manager.js`、`server/index.js`。

专项：`tools/worktree-integration-test.mjs`，命令 `npm.cmd run worktree:integration:test`。

| 编号 | 状态 | 实现与预期 | 实测证据 / 限制 |
| --- | --- | --- | --- |
| R4-I01 | 通过 | Integration 使用独立目录、branch、generation、Operation 和管理目录身份，不复用主区或 Run 区。 | `git worktree list` 与真实 cwd 确认 Integration 目录独立于 main、A、B；branch 与 Run 不同。 |
| R4-I02 | 通过 | branch 只从冻结 Mission base 创建；主分支前进不改变起点，base 对象丢失/不可用拒绝。 | 主区新增提交后 Integration 首父仍为 Mission base；P 阶段对象/提交反例与 Identity 检查阻断失效基线。 |
| R4-I03 | 通过 | 消费时重验当前批准 Plan、hash、完整图、validator 证据和三处 topology；同层取批准拓扑位置，不重排。 | `B,A → C` 得到 `B,B,A,C`，`B,A → C` 双前驱得到 `B,B,A,C`；伪造 `runOrder` 在 Git 前 400。 |
| R4-I04 | 通过 | 固定逐提交 cherry-pick；拒绝 merge/分叉/空提交/不明分叉，重复证据复用同一效果。 | 4 个真实源提交逐一生成为线性 Integration 提交；每步父提交、tree、source/patch 与顺序均核对。 |
| R4-I05 | 通过 | mapping 记录 source、before、integration commit、tree、sequence、Run/Workstream；Git 成功/DB 失败可凭 trailer+mapping 对账。 | 4/4 mapping 完整；J03 注入 mapping COMMIT 失败后关闭/重开 SQLite，从 Git HEAD trailer 恢复 1 条 mapping 并完成。 |
| R4-I06 | 通过 | 真实 Git 冲突停止后续步骤，保留冲突树、冲突路径、失败源提交和最后成功点；不标成功。 | Integration 层真实 Git 冲突夹具保留 `src/b/output.txt`、冲突 mapping 与目录；主区/源 Run 不变。 |
| R4-I07 | 通过 | 从最后成功 OID 新建恢复目录/branch，核验树后原子切换；原现场保留，重复回滚复用，重试跳过已包含 mapping。 | 首步检查失败从 Mission base 恢复；A 后冲突从 A 恢复；旧目录始终存在，同请求只一个 rollback 目录，重试完成。 |
| R4-I08 | 通过 | 不写回主区，仅产生受管 refs、必要公共 Git 对象与 worktree 登记。 | 比较主区 HEAD、当前 branch ref、index、文件内容树摘要、status：集成前后完全一致。 |
| R4-I09 | 通过 | 服务不接受调用方目标分支、接受标记、OID/子集；不合并 main、不 Push、不改 Mission 状态。 | 伪造 `runOrder` 等字段 400；主分支 ref 未变，Mission 仍 running/未验收。 |

### R4-A01/A02 追加证据

- A01 验证入口在 `validateApprovedPlan`：当前批准 Plan、version/hash、validator v2.2 证据、完整图、Task/Profile 归属，以及 `validationResult.topology.order === plan.integration_order` 全部一致后才创建资源。
- A02 传递前驱按批准拓扑相对顺序筛选，不按 Task ID 重排；`B,A → C` 的前驱 mapping 为 `B,B,A`，C 自身 Run base 是该 completed predecessor integration commit。
- C Run 的增量只包含 C 自身 base→HEAD；最终完整 Integration 仍应用 `B,B,A,C`，最终树与 C 工作树 HEAD tree 相同。
- 前驱未齐时 C Task 保持 waiting；A、B 交付后依赖边解析且 C 转 ready；重放前驱基线只返回同一 Integration；前驱快照变脏时新基线请求被 `WORKTREE_NOT_CLEAN` 拒绝且旧 mapping/成功点不变。

## 8. J · 联合验收

实现：`tools/worktree-joint-test.mjs`，命令 `npm.cmd run worktree:joint:test`。

| 编号 | 状态 | 实测 |
| --- | --- | --- |
| R4-J01 | 通过 | 3 个写 Run 经受信服务同时启动并在 Adapter 屏障汇合；真实 child process 读取各 `cwd/top/HEAD/branch`；三个目录互不可见，各自提交/验证后按 `A,B,C` 集成，最终 Integration 树含全部输出。 |
| R4-J02 | 通过 | 覆盖单/双前驱、前驱未齐、前驱齐备、重放、前驱失效、多提交、批准顺序 `B,A,C`、真实 Integration 层冲突、回滚到 A 点和重试完成；逐例核对 Task/依赖、基线、树、mapping、许可与主区摘要。 |
| R4-J03 | 通过 | 同键/异键并发 Integration、并发清理、独立连接仲裁、Git 成功后 mapping DB COMMIT 故障与关闭/重开 SQLite 对账；同资源只有一个 binding、Worktree 或清理效果。 |
| R4-J04 | 通过 | Adapter preflight 内替换在发许可前拒绝；verifier 回调末尾替换在写验证结果前拒绝；Integration 应用边界替换在 mapping 前拒绝；清理前替换在删除前拒绝；相关文件摘要和外置目标未变。绑定后替换和同路径重建见 W10。 |
| R4-J05 | 通过 | 自审第 1 轮从 HTTP/受信上下文追至 Git/SQLite，验证伪造路径、Worker 角色与成功后 dirty 重放；第 2 轮保留跨模块组合回归：Windows 长路径 range 参数、rollback 后重复同源提交、ignored 状态解析、跨操作幂等键与操作状态转换等发现均已形成回归。 |

## 9. 关键失败复现、修复与回归

| 发现 | 复现与影响 | 修复与保留回归 |
| --- | --- | --- |
| Windows 长 Worktree 路径下 `base..head` range 被 Git 当路径并报 `Filename too long` | J04 长目录中快照 `rev-list base..head` 退出 128，真实退出事实被保留但快照失败。 | 改用独立 `HEAD ^BASE` 参数；S03 零提交跳过 rev-list，P/I/J 长/普通路径回归均通过。 |
| rollback 后重试把已集成提交当空提交 | J02 冲突回滚后，新 binding 从 last-success 目录继续，但未保留此前 mapping，重试 A 得到 `EMPTY_OR_UNPROVEN_COMMIT`。 | rollback 新 binding 保留 Mission base，并复制成功点之前的 applied mapping；重试只应用剩余源提交，J02 恢复完成。 |
| `git status --ignored=all` 不受支持 | S10 ignored 文件探测得到 Git 退出 128，可能错误放宽/阻断清理。 | 改为 `--ignored=traditional`；ignored 文件被识别并拒绝清理，移除后才成功，回归保留在 S10。 |
| observation 快照尝试写 `deliverable` | 未确认停止 Run 的 observation 触发 v12 insert guard，快照失败。 | observation 强制 `STOP_NOT_CONFIRMED`/`not_deliverable`，只记观测且不释放 uncertain 名额。 |
| 清理活动/失败 Worktree 状态转换被旧 guard 拒绝 | S10 取消后清理触发 `invalid managed worktree transition`，删除已发生但 DB 不能记结果。 | 仅允许经清理事务验证后的 `active/failed → cleaned`，仍保留不可逆身份字段和 no-delete 守卫。 |
| prepare 成功后 dirty 状态重放失败 | `execution_commands` 存的是 `body` 摘要，Manager 重放按 `parameters` 摘要比较，合法重放误报冲突。 | 两处统一为同一 `requestHash`；J05 在 main dirty 时原键重放返回原回执且不再访问 Git。 |
| 跨操作复用幂等键仍可产生第二类效果 | 原唯一键含 operation kind，create 键可用于 cleanup。 | v12 对 `(project,mission,created_by,idempotency_key)` 全局唯一，`getOperationByKey` 比较 kind；J05 清理被 `IDEMPOTENCY_KEY_CONFLICT` 拒绝并保留目录。 |
| 不同 key 并发 Integration 误进入同一 prepared 资源 | J03 失败方作为 recover 操作重复 `worktree add` 并报 Git branch 已存在。 | 只允许原操作租约或 rollback 后 `integrating` 安全恢复；transient `prepared` 的异键并发稳定返回 `INTEGRATION_ALREADY_ACTIVE`。 |

## 10. 命令与退出码

| 记录 | 命令 | 退出码 | 实测 |
| --- | --- | --- | --- |
| B01 | `npm.cmd test`（实施起点） | 0 | 31/31 套件，阶段 3 基线通过 |
| C01 | `npm.cmd run worktree:preflight:test` | 0 | P01～P09 + W11，9 个主题全部通过 |
| C02 | `npm.cmd run worktree:manager:test` | 0 | W01～W11 通过，含 2 独立连接竞争和 DB 故障恢复 |
| C03 | `npm.cmd run worktree:snapshot:test` | 0 | S01～S10 通过，含真实 merge conflict 与安全清理 |
| C04 | `npm.cmd run worktree:integration:test` | 0 | I01～I09 + R4-A01/A02 通过 |
| C05 | `npm.cmd run worktree:joint:test` | 0 | 最终代码上 J01～J05 全部通过；含 J04 清理前替换和 J05 两轮自审回归 |
| C06 | `npm.cmd run verify:persistence` | 0 | 原 v11 演练继续通过；v11→v12、27 表、18 个 v12 触发器、备份恢复全通过 |
| C07 | `npm.cmd run mission:governance:test` | 0 | Mission 规划治理 HTTP/服务/独立连接全部通过 |
| C08 | `npm.cmd run run:lifecycle:test`、`run:recovery:test`、`run:joint:test` | 0 / 0 / 0 | 生命周期 8 行、恢复 7 行、联合 19 行继续通过；HTTP Artifact 用例使用 v12 受管工作区 |
| C09 | `npm.cmd test` | 0 | 最终 36/36 套件完成；原 31 组完整保留，新增 5 组 Worktree 专项全部通过 |
| C10 | `npm.cmd run runtime:matrix -- --json` | 0 | 原 3 行 × 16 项保持不扩大；仅既有 Codex `mcp_config` 为 supported |
| C11 | 四份外部阶段 3 只读脚本 | 0 / 0 / 0 / 0 | SHA-256 全部匹配；V 17/17、W 15/15、X 13/13、Y 9/9，共 54/54 |
| C12 | `npm.cmd run runtime:adapter:test`、`runtime:security:test` | 0 / 0 | Adapter 5 行、安全 6 行通过；生产 Adapter 为空、真实凭证未使用 |

## 11. 未验证项、残余风险与边界

- 39/39、R4-A01/A02 和 J01～J05 是本地实施者自测；原生 Codex 独立复验和产品最终验收仍需另行完成。
- 文件系统检查到 Adapter 真正创建进程之间仍是 SQLite 事务之外的最终竞态窗口；当前只把窗口压缩到许可前最后一次身份复核并在发现替换时进入 uncertain，不能声称宿主机 TOCTOU 被完全消除。
- Windows 真实 Junction、同路径目录重建和长/Unicode 路径已实测；普通文件符号链接仍受本机策略限制，沿用阶段 3 的“Junction 真实 + 符号链接替身”证据边界。
- Git 外部效果与 SQLite 仍非单事务；已覆盖 Git 成功后事件/mapping 失败、重开原键对账和文件系统无效果/歧义分类，进程在外部 Git 内部任意指令处被强杀的每种中间状态仍需独立故障注入复核。
- 生产 Integration 检查注册为空，生产结果只能 `pending_verification`；阶段 8 才可注入项目受信 test/build/lint 命令并执行完整验证。
- 生产 Adapter 注册表保持空、独立 verifier 保持 null；真实 Provider、远端停止、外部 MCP、原生 Subagent 未启动、未验证。
- 未实现阶段 5 调度器/常驻 Supervisor、完整 API/UI、语义冲突处理、自动发布或主分支合并；本批停在阶段 4。

## 12. 最终回归补记

2026-12-27 在最终代码上完成以下复跑：

- `npm.cmd test` 退出码 0：注册 36、完成 36。原阶段 3 的 31 组全部执行未删减；新增 `worktree:preflight:test`、`worktree:manager:test`、`worktree:snapshot:test`、`worktree:integration:test`、`worktree:joint:test` 5 组全部完成。
- `worktree:joint:test` 单独以 npm 命令重跑退出码 0：J01～J05 全通过，J03 异键竞争稳定为 `INTEGRATION_ALREADY_ACTIVE`，J04 额外覆盖清理前路径替换，J05 两轮自审回归保留。
- `mission:governance:test` 退出码 0；`run:lifecycle:test`、`run:recovery:test`、`run:joint:test` 分别退出 0；`runtime:adapter:test`、`runtime:security:test` 分别退出 0。
- `verify:persistence` 退出码 0：保留 v11→v11 20 表演练；v11→v12、重复迁移、7 张新表、18 个 v12 守卫触发器、27 张表的备份与恢复摘要一致，完整性 ok，外键违规 0。
- `runtime:matrix -- --json` 退出码 0：仍为 3 行 × 16 项，未新增 supported 声明。
- 四份外部只读脚本 SHA-256 与上批记录全部一致，原样执行均退出 0：`R35-independent-v1.mjs` 17/17、v2 15/15、v3 13/13、v4 9/9，共 54/54；没有修改、复制或暂存外部脚本。
- `git diff --check` 在待提交代码与测试、暂存区、实际起点到最终 HEAD 均通过；工作区只保留用户原有平台讨论文档和受保护的开发指令目录未跟踪。
- 代码与测试提交为 `3d69dbcc0eb89077a4ecc6b128c772ade20c4303`；本报告、ADR、README 与清单在独立文档提交中交付。最终文档提交哈希由聊天交付信息给出，不回写文档以免产生自引用。

最终结果仍是阶段 4 实施者自测，等待原生 Codex 独立复验与产品负责人最终验收。

## 13. 首次独立复验 R4-F01～F10 定向返修（2026-12-28）

### 13.1 起点、结论和范围

- 返修起点：`230c99c8280962cc887b73a9a1620f0560a78278`；上批业务代码：`3d69dbcc0eb89077a4ecc6b128c772ade20c4303`。
- 返修代码与测试提交：`2aeaf94a4ef1e66ae0e2039a4c927f8958299c0f`。
- 首次独立复验结论保持为未通过：29 个定向场景中 5 通过、24 失败。本批仅处理合并后的 R4-F01～F10，不回退上批已通过语义，不修改已发布迁移，也不扩大阶段 4 能力声明。
- 本轮未改 v12 表结构；继续使用既有 `worktree_operations.evidence_json`、`integration_bindings.evidence_json` 和不可变历史保存授权、源占用、检查、清理进度与恢复证据。
- 新增独立部署授权：`MINIMAP_PROJECT_REPOSITORIES_FILE` 每次受保护操作重读，支持即时撤权；静态 `MINIMAP_PROJECT_REPOSITORIES` 作为替代。客户端字段不参与授权。
- 范围终点仍为清单 §5.4；生产 Adapter 仍为空，verifier 仍为 `null`，生产 Integration 检查注册仍为空，未进入阶段 5，未 Push。

### 13.2 逐项返修证据

| 任务 | 状态 | 实现和仓内回归 | 修前缺口与修后实测 |
| --- | --- | --- | --- |
| R4-F01 P0 | 实施者自测通过 | `server/project-repository-authorization.js:68`、`server/worktree-manager.js:484`、`server/mission-governance-service.js:211`；`tools/worktree-remediation-test.mjs:276`（F01） | 修前跨项目可首次抢占仓库并绑定第二项目；修后未授权请求在 Git 前 403，Git 调用 0，绑定项目数保持 1。文件撤权后旧键重放 403；显式授权后合法项目成功且绑定项目数 1→2；同路径换新仓库被目录身份拒绝；显式相对受管根在解析前拒绝。 |
| R4-F02 P0 | 实施者自测通过 | `server/worktree-manager.js:867,1191,1837,2041,2555,4276`、`server/integration-manager.js:1389`；`tools/worktree-remediation-test.mjs:433`（F02）及 W10 | 修前既存匹配路径会被认领，受管根替换后才在 Git 后失败，只读 Run 复制 `.git` 后仍 valid。修后在 Git 前建立独占所有权凭据；无凭据既存路径/分支拒绝且 Run、目录、ref 不变；受管根替换无新分支/目录；`.git` common-dir 身份变化在重启后仍被拒绝；Integration/Rollback 同样要求先决凭据。 |
| R4-F03 P1 | 实施者自测通过 | `server/worktree-manager.js:867,2748,2795,3468`、`server/run-lifecycle-policy.js:39`；`tools/worktree-remediation-test.mjs:542`（F03） | 修前只查 HEAD 与前 64 个属性文件，大小写敏感路径及 mode 120000 误判可交付。修后检查冻结 base 树、全部受限属性层、`.git/info/attributes`、gitlink、`.gitmodules`、LFS/filter/encoding；旧 base 返回 `WORKSPACE_UNSUPPORTED_CONTENT`，第 65 个风险属性也拒绝。逐提交及最终树检查 mode、改名两端、大小写敏感路径和 Workstream/Profile/Run 写范围交集；`.ENV` 与 mode 120000 均 `not_deliverable`，合法普通文件正例保留，Integration 消费前重算。 |
| R4-F04 P1 | 实施者自测通过 | `server/mission-run-lifecycle-service.js:322,343,398,658`、`server/mission-governance-service.js:377`、`server/repository.js:4023`、`server/integration-manager.js:2474,2737`；`tools/worktree-remediation-test.mjs:698`（F04） | 修前恢复未走干净检查、错误版本会先创建前驱 Integration、取消 Mission 仍完成、主区变脏后 Integration 已写绑定。修后重新进入 running 前执行同一 Preflight；版本/当前 Attempt/Task/依赖在任何前驱 Git 前核对；取消后新 Integration 零绑定/映射/检查；主区变脏时绑定、登记、目录、ref 与用户文件均不变。 |
| R4-F05 P0 | 实施者自测通过 | `server/mission-run-lifecycle-service.js:658,752`、`server/worktree-manager.js:3112,3309,3419`；`tools/worktree-remediation-test.mjs:813`（F05） | 修前退出后新提交可被新幂等键冻结并验证通过。修后验证按 Run/Attempt/Generation 消费唯一原退出快照，验证前后复核目录、branch、HEAD、状态、主区与操作租约；新键不得重冻可交付证据，缺失/多快照明确保留现场。新增提交后验证不调用 verifier、原快照仍 pending、Run 保持 blocked；verifier 回调内改 tracked 文件也被拒绝且只有一个最终快照。 |
| R4-F06 P1 | 实施者自测通过 | `server/integration-manager.js:239,253,287,301,344,1812`；`tools/worktree-remediation-test.mjs:894`（F06）及 J03 | 修前异键恢复可绕过活动租约并赢得错误结果。修后同资源有效租约返回 `INTEGRATION_ALREADY_ACTIVE`；过期租约由唯一恢复操作对账并将旧操作转 manual；每个异步 Git/检查边界和写事务核对 owner/generation/lease/state/影响行数。实测活动租约下第二连接失败、第一连接完成；过期接管后旧持有者迟到失败、仅一提交与映射；源目录变脏后原提交键无 Git/新映射/新检查地返回同一回执，新键仍被拒绝。 |
| R4-F07 P0 | 实施者自测通过 | `server/worktree-manager.js:3633,3755,3786,3849,3912,4276`、`server/integration-manager.js:359,2624,2682,2990`；`tools/worktree-remediation-test.mjs:1076`（F07） | 修前无关例外可删 pending Run，首条 mapping 前清理可删活动 Integration 源，清理 COMMIT 失败无法对账。修后 Decision 必须绑定明确 workspace 集合、理由和版本，`synthesis_exception` 需显式 `allowWorkspaceCleanup`，清理者须当前 owner/manager/admin；pending/未验收/活动租约/恢复/dirty/ignored/源引用全部保留。Integration 首条 mapping 前持久登记全部源占用，清理与集成事务内互查；反向竞争零 binding。删除目录、删除/保留 branch 分步持久化，启动和新键只按已证明进度补记一次 cleaned、事件与回执；branch 缺失用 `show-ref` 语义判定。 |
| R4-F08 P0 | 实施者自测通过 | `server/integration-manager.js:1186,1244,1389,1812,1956`；`tools/worktree-remediation-test.mjs:1276`（F08）及 J03 | 修前 mapping 后恢复会跳过步级检查，amend 后仅凭 rev-parse/trailers 补记。修后恢复核对活动操作、目录/branch、唯一父、完整 trailers、作者与提交者身份/时间、patch-id、实际改动文件集、预期 OID/tree；缺检查按序补跑，失败停当前步且不跑 final。实测 mapping COMMIT 后恢复执行 step 7 并 `checks_failed`，成功点不前移；amend 新增文件保持映射 0；检查写入 COMMIT 失败可补一次；检查成功但成功点未更新可恢复且不重复检查。 |
| R4-F09 P0 | 实施者自测通过 | `server/integration-manager.js:1091,1186,1244,2404`；`tools/worktree-remediation-test.mjs:1487`（F09） | 修前空注册写入缺 `summary` 导致 SQL 错误，缺步检查仍可能 completed，检查后修改工作树仍通过。修后修正参数与时间列，`not_configured` 可观察；任一必要步级/最终检查缺失返回 `pending_verification`、`verified=false`；已存通过检查幂等复用。受信回调前后检查 cwd、目录身份、HEAD、branch、干净性（含 ignored）、主区与租约。实测 `.ENV`/mode 规则之外，缺失步骤、缺失 final、无任何检查均 pending；test/build/lint 各自独立失败均 `checks_failed`；最终检查改文件保留现场且不写通过检查。 |
| R4-F10 P2 | 实施者自测通过 | `server/mission-run-recovery.js:572`、`server/worktree-manager.js:550`、`tools/worktree-test-fixture.mjs:78`；`tools/worktree-remediation-test.mjs:1676`（F10） | 修前 Mission 父目录误报 orphan，夹具清理出现 EPERM。修后诊断先按当前授权 Mission 构建分区、Run、Integration、Rollback 与旧布局归属集合，再递归扫描；同 Mission 多 Run 和旧布局不报警，真正未引用目录保留一条 orphan 且不删除，其他 Mission 分区不暴露信息。夹具先关闭重开的所有数据库连接、等待句柄释放，Junction 用 `rmdir` 解除且不修改外部哨兵；连续两次清理后临时根不存在，无 `fixture cleanup warning`。 |

### 13.3 命令、退出码与结果

| 记录 | 命令 | 退出码 | 实测 |
| --- | --- | --- | --- |
| C13 | `npm.cmd run worktree:remediation:test` | 0 | 注册并完成 R4-F01～F10 共 10 组，`executed=10, failed=0`；无清理告警。 |
| C14 | `npm.cmd test` | 0 | 最终 37/37 套件全部完成；原 31 套件与上批 5 个 Worktree 套件不删减，新增 remediation 套件通过。 |
| C15 | `npm.cmd run verify:persistence` | 0 | v11→v11 20 表摘要一致；v11→v12 新增 7 表/18 守卫、重复迁移幂等、恢复 27 表摘要一致，完整性 ok、外键违规 0。 |
| C16 | `npm.cmd run runtime:matrix -- --json` | 0 | 3 行 × 16 项，仅原 Codex `mcp_config` 为 supported，生产 Adapter 仍空、verifier 仍 null。 |
| C17 | `npm.cmd run runtime:adapter:test`、`runtime:security:test` | 0 / 0 | Adapter 5 行、安全 6 行通过；未使用真实凭证或模型。 |
| C18 | `npm.cmd run worktree:preflight:test`、`worktree:manager:test`、`worktree:snapshot:test`、`worktree:integration:test`、`worktree:joint:test` | 0 / 0 / 0 / 0 / 0 | 五组均在最终全量中各完成一次；P01～P09、W01～W11、S01～S10、I01～I09/R4-A01/A02、J01～J05 均保留。 |
| C19 | `npm.cmd run mission:governance:test`、`run:lifecycle:test`、`run:recovery:test`、`run:joint:test` | 0 / 0 / 0 / 0 | 最终全量及对应直接复核通过；原生命周期、恢复、联合断言保留。 |
| C20 | 四份阶段 3 外部只读脚本 | 0 / 0 / 0 / 0 | SHA-256 全部匹配；V 17/17、W 15/15、X 13/13、Y 9/9，共 54/54。 |
| C21 | 本轮统一外部脚本 `replay.ps1 -Revision 2aeaf94a4ef1e66ae0e2039a4c927f8958299c0f` | 1；分组 `1 / 1 / 0 / 0 / 0` | 旧脚本 29 项中 26 项通过、3 项在新授权边界提前阻断：#03 的合成 Mission 未携带 Project 身份；#07/#15 重开连接后直接构造无授权 Manager，返回 `PROJECT_REPOSITORY_NOT_AUTHORIZED`。等强授权仓内 F03/F07/F08 均已跑到目标断言通过。 |
| C22 | `node tools/worktree-remediation-test.mjs R4-F10` 连续两次 | 0 / 0 | `executed=1, failed=0` × 2；`minimap-remediation-f10-cleanup-*` 临时残留 `before=0, after=0`。 |

### 13.4 外部脚本适配说明与残余风险

- 新授权契约要求直接 Manager 调用携带当前 Project 身份，并要求重新打开数据库后的 Manager 仍提供当前项目-仓库授权；外部 #03/#07/#15 因此在目标断言前被阻断。这些阻断不删除原脚本，也不通过扩大默认授权绕过；相同目标断言已由使用显式受信授权的仓内 F03/F07/F08 场景覆盖。
- 真实 Provider、远端停止、外部 MCP、原生 Subagent 和操作系统级强制隔离仍未验证；生产 Integration 检查注册保持为空，阶段 8 前只能 `pending_verification`。
- SQLite 与 Git/文件系统仍非单一事务。本轮已把授权、占用、租约、意图、结果、检查、清理进度和故障恢复提升到可重证，但宿主机在最后一个检查到外部动作之间的物理竞态仍不能被 SQLite 完全消除。
- 本报告只记录返修后的实施者自测；首次独立复验未通过的历史不变，二次独立复验和产品验收仍由架构师/产品负责人分别完成。

## 14. 第二次独立复验 R4-G01～G05 定向返修（2026-12-28）

### 14.1 起点、结论和范围

- 返修起点：`cf56a73a92a8e83025ff710f9acb9adff10fe084`；上批代码提交：`2aeaf94a4ef1e66ae0e2039a4c927f8958299c0f`。
- 本轮代码与测试提交：`6c409f7c6aabd39daa8b722428d127b7807cec9d`、`5c20edd09a3e5df72d5235b2a188383269904bd0`。第二个提交仅把重复源证据复核收敛为等价轻量检查，并把联合套件的保护上限从 300 秒调整为既有 remediation 套件同级的 900 秒；断言与场景未删减。
- 二次独立复验结论保持为未通过：新增 18 个场景中 6 通过、12 失败，归并为 R4-G01～G05。本批只处理这五组缺口及直接回归，不修改已发布 v12 表结构，不扩大阶段 4 能力，不启动阶段 5、真实模型或 Push。
- 新增 `worktree:second-remediation:test`，注册 R4-G01～G05 五组；仓库完整回归从 37 套增至 38 套，原 37 套不删减。
- 范围终点仍为清单 §5.4；生产 Adapter 为空、verifier 为 `null`，生产 Integration 检查注册仍为空。

### 14.2 逐项返修证据

| 任务 | 状态 | 实现和仓内回归 | 修前缺口与修后实测 |
| --- | --- | --- | --- |
| R4-G01 P0 | 实施者自测通过 | `server/integration-manager.js:904,966,1027,1490,2359,2680`；`tools/worktree-second-remediation-test.mjs:195`（G01）及 `worktree:integration:test` | 每次应用和检查前后复核 Mission/仓库授权、操作租约与代际、全部源 Run/Attempt/快照、源目录身份/branch/HEAD/索引状态摘要、主区摘要、Integration 目录/HEAD/branch/parent。合并树由显式 `merge-base` 的 `merge-tree` 独立计算，实际暂存树必须完全相等。实测同范围额外暂存、同路径改写、后序源漂移、主区新增文件、最终检查改源文件或替换源目录均在映射前/最终放行前拒绝，映射 0（已应用步骤保留 1）、HEAD 不前进、用户/源文件不改写；仅由受信钩子制造且全部状态项均为 conflict 的真实冲突继续按原契约保留并报告。 |
| R4-G02 P0 | 实施者自测通过 | `server/integration-manager.js:562,665,1490,1670,2445,3341`；`tools/worktree-second-remediation-test.mjs:393`（G02） | 完整集成只读放行要求全部已应用提交的步级检查通过，并且最终有效集合覆盖 `test/build/lint` 三类；缺类、同类替代或可选类替代均 `pending_verification/verified=false`，回执和证据列出 `missingFinalKinds`/`missingStepChecks`。检查摘要绑定 phase、key、kind、可执行文件、参数、超时、commit 与 tree；同配置可恢复，配置变化保留旧记录为历史并停止旧成功复用，新键启动新代次重新取证。实测缺 lint、同类替代、真实 final 失败、final 写入 COMMIT 故障同键恢复、改命令待重验、历史同键回执及新键重验全部符合要求。 |
| R4-G03 P1 | 实施者自测通过 | `server/integration-manager.js:1583,1670,3853`；`tools/worktree-second-remediation-test.mjs:640`（G03）及 I07/J02 | 回滚为每条保留 mapping 写入原代次、原 mapping、源 Run/快照、父链、目标树和原检查的 `retainedProofs`；新代次从 base 随时间成功点验证，不预置到旧成功点。配置相同的检查按原检查 ID/位置溯源复用；配置改变或旧摘要不足时在独立临时 Git Worktree 还原准确历史树补查。实测保留 1/2 条映射、重开库、首条历史补查失败、后续仍有新提交均正确：不重复应用保留贡献、不把 HEAD 结果回填历史提交、失败不前移成功点。 |
| R4-G04 P0 | 实施者自测通过 | `server/repository.js:1658,2324`、`server/worktree-manager.js:607,3146,3669,3994`、`server/dispatch-repository.js:1123`；`tools/worktree-second-remediation-test.mjs:762`（G04） | 受信决策事务按每个目标冻结当时版本、分支和唯一已通过快照；清理执行不得用当前最新快照回填旧决策，时间相等或回拨均不单独构成因果。缺少版本、目标集合不全或目标在批准后才出现已验收快照时拒绝并要求新决定。同一 Run/Attempt/代际只允许一个最终快照，写事务内二次检查唯一性；后续只能记 observation，验证、交付、清理与集成读取同一权威记录。实测 pending 决策后提交被保持、同刻正常对照、时钟回拨对照、混合目标缺证、重复 final 与脏 observation 均符合要求；v12 未改。 |
| R4-G05 P1 | 实施者自测通过 | `server/integration-manager.js:276,3853`、`server/worktree-manager.js:3994`；`tools/worktree-second-remediation-test.mjs:934`（G05）及 J05 | 清理在资源快捷返回前先核对当前授权/actor、资源、操作类型、决策与完整请求摘要；已 cleaned 资源只能由原 actor 按同一请求复用。恢复操作持久关联外部 Integration 命令的 scope、target、plan 与 request fingerprint，只对精确匹配的已提交 recover 返回同一回执，不把任意 recover 当同一命令。实测清理同键换决策返回 `IDEMPOTENCY_KEY_CONFLICT` 且分支/事件不变；映射 COMMIT 故障后新键恢复、源变脏后同恢复键无 Git 重放、新键仍读源拒绝、撤权后历史重放拒绝。 |

### 14.3 命令、退出码与结果

| 记录 | 命令 | 退出码 | 实测 |
| --- | --- | --- | --- |
| C23 | 固定版本 `round2-cf56a73/replay.ps1 -Revision cf56a73` 定向基线 | 1 | 基础点 `#03/#24` 通过；G 组原先 12 个目标失败，本批修前复现 `#32`、`#37` 等关键缺口。 |
| C24a | `npm.cmd test`（`6c409f7`，与外层外部脚本并行） | 1 | `worktree:joint:test` 场景运行中触发既有 300 秒外层 `spawnSync ETIMEDOUT`；不是业务断言失败。 |
| C24b | `npm.cmd test`（`6c409f7`，完全串行重试） | 1 | 独立运行仍因新增逐检查边界复核使联合套件超过 300 秒（到 J03 完成时被外层终止）。随后在 `5c20edd` 把重复内容扫描收敛为等价的冻结状态摘要/身份复核，并将联合套件保护上限调为 900 秒。 |
| C24c | `npm.cmd run worktree:joint:test`（`5c20edd`） | 0 | J01～J05 完整通过，实测 `elapsed_ms=325479`。 |
| C25 | `npm.cmd test`（`5c20edd`，单进程串行） | 0 | 注册 38、完成 38；原 37 套完整保留，新增 `worktree:second-remediation:test` 完成，最后一套输出 `executed=5, failed=0`，无超时/跳过/清理告警。 |
| C26 | `npm.cmd run verify:persistence`（`5c20edd`） | 0 | v11→v11 20 表摘要一致；v11→v12 7 张新表、18 个守卫、重复迁移幂等、恢复 27 表摘要一致，完整性 ok、外键违规 0。 |
| C27 | `npm.cmd run runtime:matrix -- --json`（`5c20edd`） | 0 | 3 行 × 16 项，仅既有 Codex `mcp_config` 为 supported；生产 Adapter 仍空、verifier 仍 null。 |
| C28 | 四份阶段 3 外部只读脚本（`5c20edd`） | 0 / 0 / 0 / 0 | SHA-256 全部匹配；V 17/17、W 15/15、X 13/13、Y 9/9，共 54/54。 |
| C29 | 第二轮统一外部脚本 `round2-cf56a73/replay.ps1 -Revision 5c20edd09a3e5df72d5235b2a188383269904bd0` | 0 | 26/26：`authorized` 7/7、`checks` 6/6、`inputs` 5/5、`rollback` 3/3、`lifetime` 5/5；G01～G05 原始失败点全部到达并通过。 |
| C30 | 首轮外部脚本 `round1-230c99c/replay.ps1 -Revision 5c20edd09a3e5df72d5235b2a188383269904bd0` | 1 | 原脚本 26/29；仍为已记录的 `#03/#07/#15` 在新项目仓库授权边界提前阻断。第二轮 `authorized.mjs` 已用显式受信授权覆盖这三项目标分支并 7/7 通过；未修改原脚本或扩大默认授权。 |
| C31 | `git diff --check cf56a73..HEAD`、工作区与暂存区 | 0 / 0 / 0 | 提交区间无空白错误；工作区仅保留用户清单修改、`AGENTS.md`、开发指令和既有未跟踪讨论文档；未暂存、未推送。 |

### 14.4 残余风险与交付边界

- SQLite 与 Git/文件系统仍非单一事务；最后一场受信回调到物理清理之间仍有宿主机 TOCTOU 窗口。本批已把角色、授权、源快照、主区、Integration 目录、预期树、检查配置、回滚证明、唯一 final 与幂等指纹纳入边界复核，不能据此宣称消除全部操作系统竞态。
- 历史补查的临时 Git Worktree 只位于受管根专用目录；若 Git 无法定向移除，保留现场并返回 `WORKTREE_RECOVERY_REQUIRED`，不执行仓库级 `worktree prune`。
- 生产 Integration 检查注册保持为空，因此生产完整集成仍只能 `pending_verification`；阶段 8 前不得把测试注册注入结果当作产品通过。
- 真实 Provider、凭证、远端、外部 MCP、原生 Subagent 和阶段 5 常驻调度均未运行；生产 Adapter、verifier 与集成检查门禁保持 fail-closed。
- 本节仅是 DeepSeek Flash CLI 实施者自测。第二次独立复验的未通过历史保留，第三次独立复验和产品最终验收仍由对应角色分别完成。

## 15. 第三次独立复验 R4-H01～H06 定向返修（2026-12-28）

### 15.1 起点、结论和范围

- 返修起点：`a17cd125a6f5ab710eb399a32394f66f08f6b447`；前批代码提交为 `5c20edd09a3e5df72d5235b2a188383269904bd0`。起点工作区仅保留用户侧未提交清单、`AGENTS.md`、开发指令和既有讨论材料；本批未暂存、读取或提交这些材料。
- 本轮代码与测试提交：`86460a2`（H01 清理集合）、`2269907`（H06 ignored/状态分类）、`ec26a19`（H02 隔离补查）、`c69bcca`（H03 作用域检查）、`f5e5ff2`（H04 有效前驱门禁）、`a8c0480`（H05 复用键）、`b110d3e`（许可后边界与组合回归）、`4f4e838`（旧摘要升级夹具修正）。最终代码与测试受测版本为 `4f4e838a1e70e02ed0ab1eef9e5161900e7535d0`；工程文档在独立本地提交中续写，不再改变受测代码、测试注册或配置。
- 架构师第三次独立复验的 23 个新增场景原为 10 通过、13 失败，归并为 R4-H01～H06；本轮按 `H01 → H06 → H02 → H03 → H04 → H05` 实施，只有 H04/H05 依赖 H03。最终第三轮外部脚本 23/23 通过。
- 新增 `tools/worktree-third-remediation-test.mjs` 并注册 `worktree:third-remediation:test`，包含 H01～H06 和一个未列出的 H03/H04/H05 组合反例；完整回归由 38 套增至 39 套。原 38 套、原有断言和历史验收场景均保留；新增套件外层保护上限设为 1,200,000 ms，高于实际完成耗时，未放宽业务断言。
- 范围终点仍为清单 §5.4。生产 Adapter 保持为空、verifier 保持 `null`、生产 Integration 检查注册保持为空；未启动 §6.0 测试效率改造、前端 A、阶段 5、真实模型、真实凭证、外部 MCP、远端或原生 Subagent，未 Push。

### 15.2 逐项返修证据

| 任务 | 状态 | 实现与仓内回归 | 修前复现与修后实测 |
| --- | --- | --- | --- |
| R4-H01 P0 | 实施者自测通过 | `server/repository.js:1658`；`server/worktree-manager.js:3736,4062,4301`；`tools/worktree-third-remediation-test.mjs:554`（H01） | 修前 #48 混合 pending、#49 第二目标显式版本错误、#69 同目标矛盾声明均仍删除 A，正常 #50 也通过。修后在删除意图前校验整个批准集合的身份、状态、目录/ref、冻结版本、唯一通过 final 和所有显式版本映射；顺序对换、同目标矛盾、先清 A 后清 B 并重开、批准后才出现 final、集合内脏目标均有回归。最终 `48/49/50/67/68/69` 为 6/6，失败组保留目录、ref、零成功事件；顺序清理仍只删除明确请求目标。 |
| R4-H06 P0 | 实施者自测通过 | `server/git-runtime.js:262`；`server/integration-manager.js:2438`；`tools/worktree-third-remediation-test.mjs:144`（H06） | 修前 #62 将普通 `1 AM` 误写成 conflict mapping，#63 在 Git 覆盖 ignored 文件后才完成。修后只有真实 unmerged 记录标记冲突；Integration 初始、回调后、后续和恢复边界都检查包含 ignored 的现场，在 Git 应用前按 `WORKTREE_NOT_CLEAN` 拒绝。新增回归覆盖 `AM`/`UU` 分类、忽略同名文件、嵌套忽略目录、前一提交新增忽略规则、正常应用和故障重开；最终 `61～64` 为 4/4，原文件字节、索引与 HEAD 不变，真实 cherry-pick 冲突仍保留。 |
| R4-H02 P0 | 实施者自测通过 | `server/integration-manager.js:2120`；`tools/worktree-third-remediation-test.mjs:829`（H02） | 修前 #54 的 `finally` 无条件 `worktree remove --force`，在检查写入 `keep.txt` 后仍删除现场；#55 干净补查通过。修后先记录自建临时树的目录身份、Git 管理目录身份、双向登记、预期 commit/tree，只有原操作租约仍有效、身份/登记/提交树一致且包含 ignored 在内完全干净时才无 `--force` 定向移除；任何异常、tracked/ignored 新文件、同路径重建或移除失败都保留现场并把恢复依据写入操作证据。新增回归覆盖 dirty、ignored、同址重建、回执 COMMIT 失败后重开、正常只读与干净退出 7；最终 `54/55` 为 2/2。 |
| R4-H03 P1 | 实施者自测通过 | `server/integration-manager.js:679,1079`；`tools/worktree-third-remediation-test.mjs:1133`（H03） | 修前 #51 补齐缺省步级检查后仍复用 pending 前驱；#52 只改完整集成 final lint 就使已完成前驱基线失效。修后按 `predecessors/full` 作用域分别计算有效配置与摘要；前驱只要求步级检查，旧合并摘要仅在其 step 配置与当前完全等价且自校验成立时使用；配置变化后旧记录保留、新键创建新代次重新取证。回归覆盖缺 step 后补齐、缺检查仍拒绝、失败命令不放行、只改 final、真正改 step 再失败、无 final 的两步正例、重开及同键历史。最终 `51/52/59/65/66` 为 5/5。 |
| R4-H04 P0 | 实施者自测通过 | `server/integration-manager.js:1079,4515,4592`；`server/mission-run-lifecycle-service.js:435,534,581,625`；`server/mission-run-launcher.js:160,225,478,689,772,814`；`tools/worktree-third-remediation-test.mjs:1398`（H04） | 修前 #56 源 A 变脏、#57 前驱已 superseded 且重验失败、#60 历史回执在 A 变脏后重试时仍能发许可/新建 B；#58 正常。修后统一解析当前前驱证明：核对批准图、全部传递前驱、Run/Attempt/代际、快照、源目录、冻结 mapping 的父链/tree/来源和等价重验链；建树、入队、领取、Adapter preflight、发许可前与执行前分别复核。历史同键回执仍可查看，但不能授权新写；许可后才失效时走 uncertain 停机语义且不调用执行器。回归覆盖 stale、superseded、正常对照、回执 COMMIT 失败、入队后、领取后、preflight、双前驱、post-permit、等价重验后继续使用原不可变 base；最终 `56/57/58/60` 为 4/4。 |
| R4-H05 P1 | 实施者自测通过 | `server/worktree-manager.js:1716,4301`；`server/integration-manager.js:3948,4740`；`tools/worktree-third-remediation-test.mjs:1746`（H05） | 修前 #53 新复用键没有 `worktree_operations` 记录，换 `planId` 仍复用；#70 新键复用后源变脏，历史复用键无法无 Git 重放。修后成功复用先确认当前权限与有效消费资格，再用短事务持久化 actor、作用域、外部命令、完整请求指纹、参数和原回执；覆盖完成集成、前驱、清理和已回滚快捷分支。同键同参可重放，异参/跨操作拒绝，双连接同键竞争收敛为一条 committed 记录，回执 COMMIT 失败回滚后可补记。源变脏后原键和复用键均无 Git 重放，新键仍拒绝。最终 `53/70` 为 2/2。 |

H01～H06 之外另补 `COMBINED`（`tools/worktree-third-remediation-test.mjs:2114`）：前驱复用键先持久化，再改变检查配置令前驱生成等价新代次；源变脏时历史复用键无 Git 回放，源恢复后现有后继通过显式重验链继续启动，冻结 base 与 `baselineIntegrationId` 不被静默改写。

### 15.3 分组验证、完整回归与交付检查

以下记录均为实施者在 Windows 本机实跑。环境：Windows NT 10.0.26300.0、PowerShell 7.7.0、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1；全部使用临时 Git 仓库、临时 SQLite、本地回环 HTTP 和本机子进程。外部原始日志位于仓库外 `C:\Users\olive\.codex\visualizations\2026\12\28\01a2bb94-8f5d-7461-afde-d0636061efb9\R4-third\cli-delivery\`；复现日志在 `repro/`，不纳入工程提交。

| 记录 | 命令 | 退出码 | 实测与证据 |
| --- | --- | --- | --- |
| C32 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 48,49,50,67,68,69` | 1 | 复现 #48/#49/#69 失败、#50/#67/#68 正常对照通过；原始日志 `cli-delivery/repro/H01-mixed.log`、`H01-cross.log`。 |
| C33 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 61,62,63,64` | 1 | #62/#63 失败，#61/#64 对照通过；日志 `repro/H06-boundary.log`。 |
| C34 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 54,55` | 1 | #54 脏补查现场被强删，#55 干净补查通过；日志 `repro/H02-historical.log`。 |
| C35 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 51,52,59,65,66` | 1 | #51/#52 失败，#59/#65/#66 对照通过；日志 `repro/H03-mixed.log`、`H03-gates.log`、`H03-boundary.log`。 |
| C36 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 56,57,58,60` | 1 | #56/#57/#60 失败，#58 正常执行对照通过；日志 `repro/H04-gates.log`。 |
| C37 | 修前 `R4-third/replay.ps1 -Revision a17cd12 -Cases 53,70` | 1 | 两例均失败；日志 `repro/H05-mixed.log`、`H05-cross.log`。 |
| C38 | 分组仓内专项 `node tools/worktree-third-remediation-test.mjs H01/H02/H03/H04/H05/H06/COMBINED` | 0 | 逐项自测通过；最终版本在同一次完整回归中再次执行 H01～H06 与 COMBINED，不重复累计专项。 |
| C39 | 完整回归首次执行 `npm.cmd test`（`b110d3e`） | 1 | 运行 2,420,444 ms 后在 H03 旧摘要回归夹具停止：夹具只改写 integration binding，未同步旧化 `managed_worktrees.baseline_evidence_json`，新校验器正确拒绝不一致。失败日志保留为 `cli-delivery/npm-test.log`；未将本次失败记为通过。 |
| C40 | H03 受影响专项复核 | 0 | `node tools/worktree-third-remediation-test.mjs H03`：`executed=1, failed=0`。随后只修改测试夹具提交 `4f4e838`，未改动生产语义；该先行结果未另存独立日志，同版本最终结果见 C41 完整日志中的 H03。 |
| C41 | 最终完整回归 `npm.cmd test`（`4f4e838`） | 0 | 耗时 2,956,558 ms；注册并完成 39/39，最后一套 `executed=7, failed=0`，无超时、跳过、断言失败或夹具清理告警。P/W/S/I、A01/A02、J01～J05、F 10/10、G 5/5、H01～H06/COMBINED 及治理、生命周期、恢复、Runtime 均在同一日志中完成；日志 `cli-delivery/npm-test-rerun.log`。 |
| C42 | `npm.cmd run verify:persistence`（`4f4e838`） | 0 | 1,604 ms；v11→v11 恢复摘要一致、完整性 ok、外键违规 0；v11→v12 新增 7 表/18 守卫、重复迁移幂等、恢复 27 表摘要一致；日志 `cli-delivery/verify-persistence.log`。 |
| C43 | `npm.cmd run runtime:matrix -- --json`（`4f4e838`） | 0 | 448 ms；3 行 × 16 项，两条 Codex 行的 `mcp_config` 为唯一 `supported`，其余保持 unknown/unverified；生产 Adapter 仍空、verifier 仍 `null`；日志 `cli-delivery/runtime-matrix.log`。 |
| C44 | `R4-third/replay.ps1 -Revision 4f4e838` | 0 | 928,647 ms；23/23：`mixed` 6/6、`historical` 2/2、`gates` 5/5、`boundary` 6/6、`cross` 4/4；日志 `cli-delivery/third-replay.log`。 |
| C45 | 第二轮 `round2-cf56a73/replay.ps1 -Revision 4f4e838` | 0 | 829,738 ms；26/26：authorized 7/7、checks 6/6、inputs 5/5、rollback 3/3、lifetime 5/5；日志 `cli-delivery/round2-replay.log`。 |
| C46 | 首轮 `round1-230c99c/replay.ps1 -Revision 4f4e838` | 1 | 772,781 ms；原样 26/29，仍为授权边界提前阻断 #03/#07/#15，其余 `audit` 6/8、`more` 6/7、`edges` 6/6、`gates` 4/4、`controls` 4/4 通过；未修改脚本或扩大授权，日志 `cli-delivery/round1-replay.log`。 |
| C47 | 四份 V/W/X/Y 外部脚本（`4f4e838`） | 0/0/0/0 | 四个 SHA-256 与记录一致；V 17/17、W 15/15、X 13/13、Y 9/9，共 54/54；耗时分别 15,527/1,095/1,514/6,520 ms，日志 `cli-delivery/V-*.log`、`W-*.log`、`X-*.log`、`Y-*.log`。 |
| C48 | Git 工作区、暂存区、区间 `a17cd12..4f4e838` 的 `git diff --check` | 0 / 0 / 0 | 三项均无空白错误；工作区仅保留用户清单修改、`AGENTS.md`、开发指令和既有未跟踪讨论材料，未暂存、未 Push。 |

两轮自审与 J05：

- 第一轮核对 H01～H06 实现差异，发现并补强两个内部边界：许可后前驱校验异常必须转入既有 `blocked/uncertain` 停机语义，不得直接冒泡；隔离补查的 `git worktree add` 也纳入统一异常保留路径，避免创建失败时绕过现场记录。
- 第二轮复核共享表结构、操作指纹、事务边界、重入/重开、跨操作冲突和外部脚本契约，新增真实双连接同键竞争、清理/集成/回滚/前驱复用回执 COMMIT 故障、许可后漂移及 `COMBINED` 跨组组合。J05 两轮原有外部入口自审也在完整回归中再次通过。
- 最终完整回归没有失败的业务断言；日志中仅测试名称包含 “failure/fail”，不是失败结果。最终代码版本与外部脚本版本一致，审查记录可从上表与 `cli-delivery/commands-summary.txt` 交叉核对。

### 15.4 残余风险与交付边界

- SQLite、Git 和文件系统仍不是单一事务。本批已将批准目标集合、当前前驱证明、等价重验链、逻辑复用回执、ignored 现场及隔离补查所有权纳入多层复核，但最后一个受信异步观察到外部命令之间仍保留宿主机 TOCTOU 窗口，不能据此宣称完全消除并发物理竞态。
- 隔离补查现场及无法证明等价的前驱/后继保留原目录和证据，不自动 `git worktree prune`、不强制删除、不改写历史；需要人工核查时由现有恢复诊断给出位置和原因。
- 成功的逻辑复用会为每个不同 actor+请求键保留一条 committed `worktree_operations` 回执记录；本批未引入自动淘汰或清理策略，避免在阶段 4 无依据删除幂等审计证据，后续容量治理留在后续运维/性能阶段。
- 首轮原脚本的 #03/#07/#15 仍由新的项目仓库授权边界提前阻断；第二轮授权场景已覆盖目标分支，最终 `round2` 26/26，未通过扩大默认授权让旧脚本表面变绿。
- 生产 Integration 检查注册为空，因此生产完整集成仍只能 `pending_verification`；§6.0 测试效率、前端 A、阶段 5、真实 Provider/模型/凭证/远端/外部 MCP/原生 Subagent 均未启动或验证。M06 正向继续留阶段 8。
- 本节仅是 DeepSeek Flash CLI 实施者自测。第三次独立复验未通过的历史保留；等待架构师在固定新提交执行第四次独立复验，阶段 4 验收和产品最终验收均未自行宣布通过。

## 16. 第四次独立复验 R4-CI01/02、R4-K01～K04 定向返修（2026-12-29）

### 16.1 起点、提交与交付边界

- 本轮起点为 `8196c59a83d447b54054658f67fa5926ed26007d`。起点工作区保留用户既有清单修改、`AGENTS.md`、开发指令目录和既有讨论材料；这些文件未暂存、未提交，也未作为本批实现依据修改。
- 本轮本地提交：

| 提交 | 内容 |
| --- | --- |
| `f9b0ecdafe0e76ddbd14d07594fe057edd09324d` | Runtime Adapter 测试临时根与跨平台环境断言（CI01/CI02） |
| `9d0b17d7bba31c998f63106d507d1861cea7e7c4` | Lifecycle/Launcher 共用依赖证明能力判据（K02） |
| `4d962009c0bce8b3b2851baca5b6577952e62a60` | 清理提交失败后的原键对账与启动恢复（K01） |
| `977951664e09493b72b58799d8c2455fb30f7f28` | 完整集成前驱复核与不可变回滚复用（K03/K04） |
| `1e864ab7cf62e0afaaba0f6642316fd8508bacfb` | 第四轮仓内回归与注册（最终代码/测试受测提交） |
| `2a15dc3e8730f1fe23c5cf99638a17a860e7c4cf` | ADR-0007 第四轮决定记录（仅文档） |

- 最终代码/测试受测提交为 `1e864ab7cf62e0afaaba0f6642316fd8508bacfb`；`2a15dc3` 只修改 ADR。包含本节后的文档提交为本批交付 HEAD。未 Push，未重触发 GitHub Actions。
- 既有 39 套回归入口及断言保持；新增 `tools/worktree-fourth-remediation-test.mjs`，并在 `tools/test-all.mjs:43` 注册为第 40 套。新增套件包含 K01、K02、K03、K04 与一组未列出的清理跨模块组合。
- 范围止于清单 §5.4。不启动 §6.0、前端 A 或阶段 5；M06 正向继续留阶段 8。

### 16.2 六项正式任务

| 任务 | 状态 | 根因与实现 | 修前复现 / 修后验证 |
| --- | --- | --- | --- |
| R4-CI01 P1 | 实施者自测通过；Linux 待远端 | `tools/runtime-adapter-test.mjs:359` 将公共隔离键与平台键分开。Windows 要求 `SystemRoot`、`WINDIR`、`LOCALAPPDATA`、`HOMEDRIVE`、`HOMEPATH`、`SYSTEMDRIVE`；非 Windows 仅要求公共键，并断言不出现 `SystemRoot`/`WINDIR`。父进程 canary、凭证、空 `PATH`、临时 `HOME` 与通用身份断言保留，生产 `childEnvFor` 未改。 | 修前 Ubuntu CI 在原断言报 `child missing SystemRoot`；Windows 本地 `runtime-adapter-test` 通过。本机未安装可用 Linux/WSL，未安装环境，也未伪造非 Windows 实跑；已静态核对条件分支并保留原 Ubuntu 日志。 |
| R4-CI02 P1 | Windows 本地通过；Ubuntu 待远端 | `tools/runtime-adapter-test.mjs:23,1030` 在测试自建根创建后先取真实路径，再构造 Mission；显式覆盖普通/联接合法别名和绑定后 Junction 替换越界。未放宽生产 `inspectRunWorkspaceRoot` 或重新绑定身份。 | 用无法解析为真实路径的 Junction 作为 `TEMP/TMP/TMPDIR` 运行 `8196c59` 归档，退出 1，命中 `PATH_OUTSIDE_WORKSPACE / MISSION_ROOT_REBOUND`（`ci02-baseline.log`）。最终版本同环境退出 0，输出 `canonical test roots, Junction aliases and post-binding replacement`，执行器调用与清理均通过（`ci02-fixed-junction.log`）。 |
| R4-K01 P1 | 实施者自测通过 | `server/worktree-manager.js:4124,4536,5031` 将新删除前的整组现场核验与已发生效果的原键补记分开：首次授权变更和仍需物理动作时才检查尚未处置目标；纯对账只认领原操作、核验进度/目录/登记/branch 并补记一次。启动与直接重试共用缺失 branch 结果解释；启动扫描在“效果已证明、回执 COMMIT 再次失败”时保留 `git_applied`，不再直接转人工。 | 修前 #75/#76 原键均 `WORKTREE_IDENTITY_MISMATCH`，事件 0；#77 启动可补记，#78 重建分支保留现场。修前失败记录见 `R4-fourth/evidence/recover.log` 与本轮 `MR4-110c4746`。修后 #75/#76 直接重试均补记一次，`branchDeleted` 分别 true/false；#77/#78 保持。仓内另覆盖双连接、局部删除后重试、组合目标、启动 COMMIT 再失败、同名同 OID 分支重建和兄弟目标变脏（K01/CROSS）。 |
| R4-K02 P1 | 实施者自测通过 | `server/run-lifecycle-policy.js:98` 统一判定“写型 execution Run 有持久化依赖或依赖基线绑定”；`server/mission-run-lifecycle-service.js:548,592,641` 与 `server/mission-run-launcher.js:162` 在各自受信入口拒绝缺失 Integration Manager。历史回执先于新建效果判断；无依赖、只读、非 execution 与正常重建保留。 | 修前 #71（源脏）和 #72（源干净）均成功入队、领取并执行 1 次，之后才 blocked。修后两者均 `DEPENDENCY_BASELINE_REQUIRED`，派发/领取/启动事件为 0，Adapter 增量 0。仓内 K02 分别覆盖两者漏配、仅 Lifecycle 漏配、仅 Launcher 漏配、历史键回放、缺配拒绝后正常重建、无依赖控制与只读/非 execution 判据；H04 继续覆盖许可前后前驱失效。 |
| R4-K03 P0 | 实施者自测通过 | `server/integration-manager.js:1205,1443,1827,2017,3600,4070,4194` 保留并递归复核本次消费的传递前驱 Integration、代次、来源/证据摘要、冻结绑定和父链。每个回调、应用边界、检查前后、恢复、复用和最终事务均重新解析当前证明；业务短事务内再次核对来源 Run、快照、绑定及最新前驱代次。最终证据持久化本次实际使用的 `predecessorProofs`。 | 修前 #73 前驱集成目录在回调后变脏仍完成 2 mapping/5 checks 并 verified；#79 新失败代次仍通过；#80 最后 lint 写入前驱目录仍发布通过。修后依次为：回调后 `WORKTREE_NOT_CLEAN`、0 mapping/0 check，文件保留；新失败代次 `DEPENDENCY_BASELINE_REQUIRED`、0 mapping/0 check；最后 lint 后失败、2 mapping/4 checks、不发布通过，文件保留；#74 正常对照保持 2 mapping/5 checks。仓内 K03 另覆盖多层级、重开复用和最终检查漂移。 |
| R4-K04 P1 | 实施者自测通过 | `server/integration-manager.js:5062,5222` 从唯一 committed 物理回滚操作、旧 Integration 的冻结映射/保留证明及原目标树构造不可变回执；新逻辑键记录 `originalOperationId`、原/现 actor、目标提交、树、映射数和请求指纹。当前活动 Integration 的后续 HEAD/状态不再进入旧回滚结果，也不再次触发 Git 回退。 | 修前 #81 后续集成推进到 `27ba595` 后，新键回执的 `targetCommit` 为原目标而 `receipt.commit` 为当前 HEAD，退出 1。修后 #81 原键、早期复用键与新键都返回原回滚目标；回执 `commit/lastSuccessCommit/finalTree/mappingCount/state/operation` 一致，逻辑操作已提交，绑定仍只有两代，Git 分支未回退。仓内 K04 覆盖继续集成、重开、并发新键、回执 COMMIT 故障及异操作冲突；H05 继续覆盖撤权与历史键。 |

### 16.3 四主题系统性审查

| 入口与调用位置 | 适用配置 / 共同规则 | 复核时点与失效动作 | 可能外部效果 / 拒绝或恢复后状态 | 证据与未验项 |
| --- | --- | --- | --- | --- |
| 写 Run 建树、入队、领取、Launcher preflight | Lifecycle 与 Launcher 独立装配；R4-K02 共用判据 | 新效果前识别持久化依赖/冻结依赖基线；缺 Integration Manager 立即拒绝；历史回执只读重放 | 零派发、零领取、零许可、零 Adapter/用量/事件；claim 后拒绝许可时原租约/队列事实保留 | K02、H04、J01～J05；真实生产装配 `server/index.js:546` 已注入，本地只测正常与受测漏配 |
| Integration 输入解析与复用 | 完整/前驱/回滚；批准图、传递前驱、源快照和等价重验链 | 解析、复用验证、回调后、恢复均重新验证源与前驱现场；异步观察后在短事务复核 DB 代次 | 不消费陈旧/失败/新代次证明；已有失败现场保留，不重复应用；历史同键回执可只读重放 | K03、H03/H04、COMBINED 与第三轮 #51/#52/#56～58/#60 |
| 提交应用、回调与 mapping | 完整/前驱；Git 事务外、SQLite 短事务内 | `beforeApply` 后、post-tree、Git commit 后、mapping 提交前重新观察；mapping 事务复核观察令牌 | 拒绝时保留源区、主区和 Integration 现场；已生成 Git commit 但未记 mapping 时保留恢复证据，不重复 cherry-pick | K03 #73/#79/#80、H06、F08；不包含最后检查到宿主机 Git 动作间不可消除 TOCTOU |
| 受信步级/最终检查与发布 | 完整/前驱；固定命令、已通过检查配置 | 每个子进程前后复核源/前驱/Integration/主区；记录检查、推进成功点与最终发布事务再次核对代次 | 检查副作用导致漂移时保留已发生 mapping/已完成检查，不记录漂移后的通过；最终状态停在 `failed`/`pending_verification` 或保留冲突现场 | K03 #74/#80、H02/H03/H06 与 F09；生产检查注册为空，未验证真实项目命令 |
| 启动恢复与集成 head 对账 | 服务重开、租约过期后；原操作、冻结身份、当前代次 | 启动或直接重试先按原操作认领；恢复 Git 前进链前复核当前输入证明，mapping 前再次观察 | 证据不足转 `manual`，不盲删/盲建/前进；证明完整才补记一次；回执 COMMIT 再失败保留可重试状态 | K01/K03/K04、F06/F07/F08/H02/H04/H06、K02；外部删除与宿主机并发仍按保守恢复处理 |
| 清理首次执行与中断补记 | 已验收且当前授权；完整批准集合 | 首次删除/分支删除前验证完整未处置集合；已发生效果的原键重试先认领，纯补记不重新产生删除；仍需物理动作时重新核验 | 目录/登记/branch 实际结果沿用一次；其他目标后续变化不污染历史；同名重建、异决定、未授权或证据不足保留现场 | K01 #75～78、H01、F07、CROSS；本地覆盖双连接、局部效果和启动 COMMIT 故障 |
| 回滚创建、恢复与复用 | 失败/冲突现场；原成功点、旧映射与前驱证明 | 回滚前验当前来源；物理回滚事务原子切换；已 superseded 历史只从原物理回滚回执和冻结映射复用 | 不再执行 Git 回退；同键/并发新键只追加逻辑回执；跨操作、撤权或证据不符拒绝，旧/新工作区按既有转移规则保留 | K04 #81、H05、I07/G03/G05；不自动删除旧冲突现场 |
| Runtime CLI 子进程与测试路径 | Provider/Runtime 绑定、本地 CLI Adapter；平台隔离白名单 | 发许可前检查 Run 根；子进程启动按平台构造环境；测试绑定前只规范化自建临时根 | 父进程变量/凭证不进入子进程；PATH 为空；非 Windows 不出现 Windows 专用键；Junction 替换和越界拒绝，Adapter 零调用 | CI01/CI02、Runtime security/joint；Ubuntu 与新版远端行为未在本地实跑 |

审查中主动发现并修复的两处同类问题：

1. 启动扫描原先不接受 `worktree_remove_intended + 目录与登记均已消失`，而直接重试接受，证据判据不一致；现共享路径/分支结果解释，仅完整证明后补记。
2. 启动扫描在效果已证明但回执 COMMIT 再次失败时会把操作转 `manual`；现保留 `git_applied`，允许后续同键或启动恢复继续补记，不把瞬时提交故障升级为人工归属。

### 16.4 J05 两轮自审与未列出组合

- 第一轮从 Lifecycle、Launcher、Worktree Manager、Integration Manager 到 Git、文件系统与 SQLite 追踪首次效果、历史读取和补记入口，确认所有依赖写 Run 入口共用判据；顺带发现启动/直接清理证据不一致与启动提交失败误转人工，并在本批修复。
- 第二轮先写预期，再设计架构师未列出的 `CROSS`：同一最终验收决定批准 A、B 两棵 Worktree；A 安全删除后事件提交失败，解除故障后让 B 变脏。预期是 A 的原键仍可仅凭已生效证据补记一次，但 B 的新键必须因仍需物理删除而拒绝，不能借 A 的缺目录或同一决定删除 B。实测 A 补为 `cleaned` 且一个事件，B 保持 `snapshot_ready`、原目录和文件字节不变，退出 0。
- K03 的 #73/#79/#80 与仓内多层级场景覆盖“回调后、子进程后、最终发布前”；K01 覆盖双连接和局部删除后重试；K04 覆盖并发新键和回执提交故障。第一轮审查结果已用于指导实现，第二轮组合已保留为仓内回归。

### 16.5 第四轮 11 个场景与历史回归

| 场景 | 最终结果 | 关键现场 |
| --- | --- | --- |
| #71 | PASS | 源 A 脏、两服务缺 Integration Manager；`enqueued=false`、`claimed=false`、启动事件空、Adapter 增量 0，`DEPENDENCY_BASELINE_REQUIRED` |
| #72 | PASS | 源 A 干净、同样缺服务；同样拒绝且零执行 |
| #73 | PASS | 回调在完整集成前污染前驱集成目录；回调 1 次、目录文件保留、完整集成 `failed`、0 mapping/0 check |
| #74 | PASS | 正常对照；2 mapping、5 checks、`completed/verified=true`，新消费成功复用 |
| #75 | PASS | 目录删除、删除分支后事件 COMMIT 失败；原键直接重试补记一次、`branchDeleted=true`、事件 1 |
| #76 | PASS | 保留分支的提交失败；直接重试 `branchPreserved=true`，ref 仍指向原 OID、事件 1 |
| #77 | PASS | 先重开并启动扫描；补记一次、`branchDeleted=true`、事件 1，原键重放为历史 |
| #78 | PASS | 删除后同名同 OID 分支重建；拒绝并保留新 ref，事件 0、managed 未伪报 cleaned |
| #79 | PASS | 回调创建失败的新前驱代次；整批 `failed`、0 mapping/0 check，不发布通过 |
| #80 | PASS | 最后 lint 写脏前驱目录；保留 2 mapping/4 checks 与文件，不发布最后检查或整体通过 |
| #81 | PASS | 继续集成后新回滚键仍返回原目标 `39693191…`；参数目标与回执一致，两代绑定未增，Git 分支未回退 |

第四轮入口退出 0，11/11，耗时 389,947 ms；原始日志 `MR4-delivery-23d2c794/fourth-review.log`。修前同一入口在 `8196c59` 为 3/11，8 例失败，原始输出见本轮 `MR4-110c4746`（与架构师存档一致）。

历史外部回归（均按原 SHA-256 核对脚本、在 `1e864ab` 归档运行）：

| 入口 | 退出码 | 耗时（ms） | 结果与边界 |
| --- | --- | --- | --- |
| 第三轮 `R4-third/replay.ps1` | 0 | 1,014,328 | 23/23：混合 6、历史 2、门禁 5、边界 6、组合 4 |
| 第二轮 `round2-cf56a73/replay.ps1` | 0 | 886,861 | 26/26：authorized 7、checks 6、inputs 5、rollback 3、lifetime 5 |
| 首轮 `round1-230c99c/replay.ps1` | 1 | 848,211 | 原样 26/29；仍仅 `#03/#07/#15` 在项目仓库授权边界提前阻断，未修改脚本或扩大默认授权 |
| `R35-independent-v1.mjs` | 0 | 15,560 | 17/17，SHA-256 匹配 |
| `R35-independent-v2.mjs` | 0 | 1,212 | 15/15，SHA-256 匹配 |
| `R35-independent-v3.mjs` | 0 | 1,601 | 13/13，SHA-256 匹配 |
| `R35-independent-v4.mjs` | 0 | 6,518 | 9/9，SHA-256 匹配 |

日志分别为 `third-replay.log`、`round2-replay.log`、`round1-replay.log`、`V-*.log`、`W-*.log`、`X-*.log`、`Y-*.log`，均在 `C:\Users\olive\AppData\Local\Temp\MR4-delivery-23d2c794\`。

### 16.6 完整回归、持久化、Runtime 与 Git 检查

环境：Windows NT 10.0.26300.0、PowerShell 7.7.0、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。测试使用临时仓库、临时 SQLite、本机回环 HTTP、本地 Adapter/验证器/受信检查替身；未启用真实模型、凭证、外部 MCP 或生产 Adapter。

| 命令 | 退出码 | 耗时（ms） | 结果与日志 |
| --- | --- | --- | --- |
| `npm.cmd test` | 0 | 4,381,183 | 注册/执行 40/40，无失败、跳过、漏跑或超时；原 39 套 + 第四轮 5 组；`npm-test.log` |
| `npm.cmd run verify:persistence` | 0 | 2,716 | v11 恢复完整性 ok、外键 0、摘要一致；v11→v12 7 表/18 守卫、迁移幂等、恢复 27 表摘要一致；`verify-persistence.log` |
| `npm.cmd run runtime:matrix -- --json` | 0 | 1,104 | 3×16 能力矩阵；仅两条 Codex 的 `mcp_config` 为 supported；`runtime-matrix.log` |
| `node tools/runtime-adapter-test.mjs` | 0 | 18,766 | 平台、路径、CLI/API、超时/取消与恢复断言全过；`runtime-adapter.log` |
| `git diff --check`（工作区/暂存区/`8196c59..HEAD`） | 0/0/0 | — | 无空白错误；暂存区为空；工作区仅保留用户既有材料 |

完整回归逐一套件标题与 `tools/test-all.mjs` 注册顺序一致，共 40/40；最后一套为 `Worktree fourth remediation`，最终 `executed=5, failed=0`。本轮仅执行一次最终 `npm.cmd test`，首次即退出 0；未用重复执行替代首次结果。
上述日志索引为 `MR4-delivery-23d2c794/SHA256SUMS.txt`（SHA-256 `134D3FD1E26A585A57216FE9EEADD3D3629537B520F53BCC6EDED918CBC1DF39`，14 个日志条目），不计入工程提交。

### 16.7 两个 CI 平台情况

- **Windows 本地**：CI02 原提交归档在 Junction 临时根下稳定复现（退出 1，`PATH_OUTSIDE_WORKSPACE` / `MISSION_ROOT_REBOUND`）；最终代码在同一 Junction 环境退出 0。CI01 的 Windows 必需键与隔离断言通过。新增合法 Junction 别名和绑定后替换越界用例均通过，执行器调用分别为 1 与 0，损坏现场测试后已恢复并由测试夹具清理。
- **Ubuntu**：本机没有可用 Linux/WSL 环境（`wsl.exe -l -q` 确认未安装），未安装环境、未伪造通过。静态审查确认非 Windows 分支只要求公共键、不注入 `SystemRoot`/`WINDIR`，并继续验证禁止平台变量和全部隔离项。原 Ubuntu 日志中的首错 `child missing SystemRoot` 不再由该断言产生。
- **待远端确认**：本轮提交未 Push、未重触发 GitHub Actions；新版 Ubuntu/Windows 实际远端结果需下一代有权限的 CI 运行确认，不能据本地 Windows 结果宣称两平台远端已通过。

### 16.8 残余风险、未验证项与交付结论

- SQLite、Git 与文件系统仍不是单一事务。最后受信观察到实际外部命令之间仍存在宿主机 TOCTOU 窗口；本批通过多时点复核、短事务令牌复核与保守恢复缩小窗口，但不能宣称完全消除并发物理竞态。
- Ubuntu 实跑、新版 GitHub Actions、真实模型/凭证/生产 Adapter/外部 MCP 未验证；生产 Integration 检查注册为空，因此生产完整集成仍保持 `pending_verification`，阶段 8 再注入项目受信检查。M06 正向留阶段 8。
- 首轮原脚本 #03/#07/#15 继续受独立项目仓库授权边界提前阻断；第二轮授权版 26/26 与仓内 F/G/H 覆盖对应目标，未通过放宽生产授权换通过数。
- 新增前驱证明复核使跨多前驱的 Integration 场景显著增加 Git 检查次数；这是证据有效性优先于速度的本轮取舍。未启动 §6.0 效率改造，也未设置额外耗时目标。
- 未发现需要在实施阶段裁决的新产品语义冲突。实现者自测及全部规定本地验证通过；第四轮历史不通过记录保留，本批等待首席架构师第五次独立复验，不自行宣布阶段 4 或产品验收通过。

## 17. 第五次独立复验 R4-L01 定向返修（2026-12-29）

### 17.1 起点、提交与范围

- 起点为 `5f6510369cccc7dd4ca485b56faaeb1a323207de`。核对时工作区只有用户既有开发清单修改、`AGENTS.md`、开发指令目录和既有讨论材料；本轮未修改、暂存或提交这些文件。
- 本轮代码与测试提交：

| 提交 | 内容 |
| --- | --- |
| `5273208` | 保留 worktree 完整 branch ref；清理前唯一占用复核；物理删分支前实时仓库身份、授权、OID 与占用判断；阻塞续删保留 `git_applied` 进度 |
| `65274cc` | 新增第 41 套 `tools/worktree-fifth-remediation-test.mjs`，覆盖 #82～#85 与两组关联组合，并注册到 `tools/test-all.mjs:44` |

- 最终代码与测试受测提交为 `65274cc7399c4c53020eece67df9a7ac9d2375ef`。包含本节和 ADR-0007 更新的文档提交位于其后，不再改变代码、测试、配置或运行环境。
- 范围仅处理 R4-L01。未重复第四次返修、未启动 §6.0、前端 A 或阶段 5，M06 正向继续留阶段 8；未调用真实模型、未 Push、未重跑远端 CI、未打标签或创建 Release。

### 17.2 根因、实现与关键取舍

**根因。** `deleteBranchCas` 原实现只按 `show-ref` 读取当前 OID 并用 `update-ref -d <ref> <old-oid>` 删除。OID 未变化不能证明分支使用者未变化：受管目录移除后，用户可以在主工作区或另一 linked worktree 检出同一 branch；plumbing `update-ref` 不做工作树占用保护，因此旧值 CAS 仍会删除用户正在使用的引用。

**实现。**

- `server/git-runtime.js:390` 的 `parseWorktreeList` 保留原始 `branchRef`，现有 `branch` 字段语义不变。
- `server/worktree-manager.js:1999` 的 `inspectExistingManaged` 要求目标完整 branch ref 只由当前受管路径检出；首次清理在移除目录前遇到额外占用即拒绝，避免先产生不必要的目录删除。
- `server/worktree-manager.js:3720` 的 `assertBranchDeleteRepository` 在实际删除前重新检查当前项目仓库授权、不可变仓库绑定及主仓库/Git common-dir 文件系统身份。
- `server/worktree-manager.js:3756` 的 `inspectBranchOccupants` 要求实时 `worktree list --porcelain -z` 成功、输出完整且包含批准的仓库主工作区，再按完整 `refs/heads/<branch>` 查找占用者。
- `server/worktree-manager.js:3782` 的 `deleteBranchCas` 依次验证仓库、当前 ref 与预期 OID，执行实时占用检查，最后才调用旧 OID 条件的 `update-ref -d`。占用时返回 `WORKTREE_CLEANUP_UNAVAILABLE`（`reason=BRANCH_CHECKED_OUT`、`branchRef`、`occupantCount`），不执行其他 Git 动作。
- `server/worktree-manager.js:4888` 将 `branch_delete_intended` 纳入已可能产生外部效果的状态。占用拒绝发生中断续删时，操作保持 `git_applied`，原进度、目录效果和同键恢复资格不丢失。
- `tools/worktree-fifth-remediation-test.mjs` 与 `tools/test-all.mjs` 注册第 41 套回归；既有清理专项未改断言，新增套件等价覆盖 #82～#85 并检查完整工作树签名、索引、文件、登记、DB 状态、回执与事件。

**取舍。** 只修改唯一物理删分支收口及其前置身份规则，不重写操作调度、数据库或 Integration。不能仅比较 OID，也不能恢复“目录缺失就一律拒绝”的旧行为；空闲分支的合法续删继续完成。删除前仍保留 OID CAS，用于拒绝并发 ref 前进；一次预查不构成 Git 外部并发互斥。

### 17.3 #82～#85 修前与修后对照

修前起点 `5f65103` 的未修改外置第五轮脚本执行 #82～#85，退出 1，耗时 53,238 ms；`independent.mjs` 2/3、`primary.mjs` 0/1。两例失败均真实删除用户分支并把用户 HEAD 变为不可解析，同时错误落为 `cleaned / committed`、事件 1。

| 编号 | 修前结果 | 修后结果（提交 `65274cc`） |
| --- | --- | --- |
| #82 空闲续删 | PASS：分支删除一次、事件 1、重放无新效果 | PASS：保持同样结果；原键重放 `replayed=true`、事件仍 1 |
| #83 同 OID 的另一分支 | PASS：仍只删受管分支，`personal` 未变 | PASS：`personal` 的 HEAD、符号引用、分支 OID、文件、索引与登记均未变 |
| #84 linked worktree 直接检出目标分支 | FAIL：分支被删，用户 `HEAD` 从有效 OID 变为退出 128/全零 | PASS：返回 `WORKTREE_CLEANUP_UNAVAILABLE / BRANCH_CHECKED_OUT`；分支与用户 HEAD、符号引用、索引、文件、登记不变，事件 0，操作保持 `git_applied / branch_delete_intended`，managed 仍为 `snapshot_ready` |
| #85 主工作区检出目标分支 | FAIL：分支被删，主区 `HEAD` 从有效 OID 变为退出 128/全零 | PASS：同样拒绝；分支、主区 HEAD、符号引用、索引、`local.txt`、登记、操作进度和事件数均保持 |

修后原样重放外置 `replay.ps1 -Revision HEAD -Cases 82,83,84,85` 退出 0，耗时 55,438 ms，4/4；独立归档为 `MR5-6d557364`。脚本 SHA-256 保持 `replay.ps1=E9388481…`、`independent.mjs=F965DE2B…`、`primary.mjs=34D18311…`、`rollback.ps1=70590E27…`、`again.mjs=B72D6488…`，未修改仓外脚本。

### 17.4 正常清理、中断恢复、用户占用保护与实际效果

| 路径 | 实际 Git / DB 效果与边界 |
| --- | --- |
| 空闲分支首次或中断续删 | 干净受管目录及登记按既有流程移除；仅在仓库、授权、OID、完整 ref 与实时登记全部通过后删除空 branch；提交回执、`managed=cleaned`、一次 `worktree.cleaned` 事件；原键重放不新增效果 |
| 其他分支同 OID（#83） | 只按受管 branch 精确删除；使用不同 branch ref 的工作树 HEAD、索引、文件与登记保持 |
| linked worktree 占用目标（#84） | 拒绝新分支删除；用户工作树与 DB 进度保持，事件 0。仓内回归随后由用户将其他工作树 detached，再以原键重试：分支安全删除一次、事件 1，用户 detached HEAD/索引/文件保持 |
| 主工作区占用目标（#85） | 拒绝新分支删除；主区 HEAD/符号引用/索引/追踪文件/未跟踪文件/登记及原操作进度均不变 |
| 首次清理前已经有第二登记占用（`FIRST`，未列出组合） | 在 `reserveOperation` 和目录移除前以 `WORKTREE_IDENTITY_MISMATCH / BRANCH_CHECKED_OUT` 拒绝；受管目录和 ref 均保留，cleanup 操作 0、事件 0。解除占用后同键正常清理一次 |
| 占用期间分支前进（`ADVANCED`，未列出组合） | 用户在占用工作树提交后，占用时和解除占用后的重试均返回 `WORKTREE_NOT_CLEAN`；新提交 OID、用户文件/HEAD/登记和事件 0 保持，不删除演进后的分支 |
| 保留分支、纯补记和启动恢复 | `deleteBranches=false` 不增加占用删除动作；branch 已缺时仅按原进度补记；启动扫描本就不执行新的分支删除。K01 的原键对账、幂等回执与一次事件语义保留 |

首次清理与实际删除前复核失败可能已进入 `branch_delete_intended`（目录移除已经发生）时，只保留该既有外部效果；不把批次误报为失败后重放，也不删除用户分支。

### 17.5 系统性自审与新增组合

- 生产代码只有一个物理删 branch 点：`server/worktree-manager.js` 的 `deleteBranchCas` 内 `update-ref -d`；清理主路径唯一调用点位于持久化 `branch_delete_intended` 之后。Integration 的隔离检查只移除自建 detached worktree，Rollback 只创建新目录/ref 并保留冲突现场，不存在第二个 branch 删除入口。
- 核对首次清理、同键续删、启动补记、保留分支、活动授权/租约、完整批准集合、结果回执与事件。共享规则放在物理删除函数内，因此首次删除和续删不会因分支不同而绕过；实时 OID 校验继续防止并发 ref 前进。
- 自审发现并修复了直接关联的状态问题：中断续删处于 `branch_delete_intended` 时被占用拒绝，原异常路径会把已发生目录删除效果的操作从 `git_applied` 误降为 `failed`。加入该阶段后，拒绝保留既有进度，占用解除后原键可以安全续删。
- 新增仓内组合除 #82～#85 外，还包括 `FIRST`（首次清理前第二登记占用及解除恢复）与 `ADVANCED`（占用分支前进后拒绝删除）。完整第五轮仓内套件 6/6、耗时 91,213 ms。

### 17.6 专项与外部回归

所有外部归档均指向提交 `65274cc`；仓内专项在该代码/测试内容上执行，之后仅新增文档提交。

| 命令 / 入口 | 退出码 | 耗时（ms） | 结果与证据 |
| --- | --- | --- | --- |
| 修前外置 #82～#85 | 1 | 53,238 | 2/3 + 0/1，保留为 `baseline-82-85-direct.log` 与 `MR5-a14b534c` |
| 修后外置 #82～#85 | 0 | 55,438 | 4/4，`fixed-external-82-85.log`、`MR5-6d557364` |
| 外置 `R4-fourth/review.ps1 -Cases @('75','76','77','78')` | 0 | 59,602 | 4/4；K01 原键补记、保留分支、启动对账和同名重建保护，`fixed-external-75-78.log` |
| 外置第五轮 `rollback.ps1`（#86） | 0 | 40,482 | 1/1；连续两次物理回滚与三代绑定未重放，`fixed-external-86.log` |
| 外置第二轮 `15,26,45`（F07/G04 关联） | 0 | 68,089 | 3/3；真实 COMMIT 失败同键清理、活动源拒绝、同名分支保护，`fixed-external-round2-15-26-45.log` |
| 外置第三轮 `48,49,50,69`（H01 关联） | 0 | 86,236 | 4/4；批准集合、错误版本、正常对照和同目标冲突，`fixed-external-round3-48-49-50-69.log` |
| `node tools/worktree-fifth-remediation-test.mjs` | 0 | 91,213 | 6/6，`fifth-suite.log` |
| `node tools/worktree-fourth-remediation-test.mjs K01` | 0 | 67,708 | 1/1，`fourth-k01.log` |
| `node tools/worktree-remediation-test.mjs R4-F07` | 0 | 110,931 | 1/1，`fixed-inrepo-F07.log` |
| `node tools/worktree-second-remediation-test.mjs R4-G04` | 0 | 96,104 | 1/1，`fixed-inrepo-G04.log` |
| `node tools/worktree-third-remediation-test.mjs H01` | 0 | 136,898 | 1/1，`fixed-inrepo-H01.log` |
| `node tools/worktree-manager-test.mjs` | 0 | 80,718 | W01～W11（W11 与 Preflight 共用），`fixed-worktree-manager.log` |
| `R35-independent-v1/v2/v3/v4.mjs` | 0/0/0/0 | 15,593 / 1,422 / 1,625 / 6,516 | 17/17、15/15、13/13、9/9；四个 SHA-256 与历史记录一致 |

本轮没有改动的首轮 29 项、第二轮其余编号、第三轮其余编号和第四轮 #71～#74、#79～#81 未再次通过外置脚本运行；它们依赖的底层代码除完整 `parseWorktreeList` 增加字段外未改，最终完整回归覆盖了仓内 F/G/H/K/J/A、Integration、Rollback 与清理相关路径。此处明确区分，未把未跑项目计入通过数。

### 17.7 完整回归、持久化、Runtime 与 Git 检查

环境：Windows NT 10.0.26300.0、PowerShell 7.7.0、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。测试使用临时 Git 仓库、临时 SQLite、本机回环 HTTP 与本地 Adapter/验证器/受信检查替身；未启用真实模型、托管凭证、外部 MCP 或生产 Adapter。

| 命令 | 退出码 | 耗时（ms） | 结果与日志 |
| --- | --- | --- | --- |
| `npm.cmd test`（`65274cc`，唯一最终完整执行） | 0 | 3,901,638 | 注册与实跑 41/41；`final-npm-test.log` 中有 41 个顺序一致的套件标题，最后一套 `Worktree fifth remediation` 6/6；无失败、跳过、漏跑或超时 |
| `npm.cmd run verify:persistence` | 0 | 1,697 | v11 恢复完整、外键 0、摘要一致；v11→v12 7 表/18 守卫、迁移幂等、恢复 27 表摘要一致；`final-verify-persistence.log` |
| `npm.cmd run runtime:matrix -- --json` | 0 | 459 | 3×16 能力矩阵；仅两条 Codex 的 `mcp_config` 为 supported；`final-runtime-matrix.log` |
| `node tools/runtime-adapter-test.mjs` | 0 | 16,887 | Profile、路径/Junction、CLI/API、超时/取消、恢复断言全过；`final-runtime-adapter.log` |
| `git diff --check`（工作区、暂存区、起点至交付 HEAD） | 0/0/0 | — | 无空白错误；暂存区为空；工作区只保留用户既有材料 |

完整回归首次执行即退出 0，没有最终版失败或超时，因此没有用重复全量覆盖首次记录。早期仓内 `FIRST` 组首次执行暴露的是测试期望错误：它在正常清理后比较了包含受管 Worktree 移除的全局登记。删除该错误期望后定向重跑通过，产品清理行为当时已正确；首次失败 `fifth-first.log`（退出 1，19,386 ms）和修复重跑 `fifth-first-rerun.log`（退出 0，13,033 ms）均保留。首次尝试用 `pwsh -File` 传递逗号数组时在参数校验阶段退出、未执行任何外置用例，亦保留为 `baseline-82-85.log`。

本轮证据根目录为 `C:\Users\olive\AppData\Local\Temp\MR5-delivery-20261229-L01`。日志索引 `SHA256SUMS.txt` 的 SHA-256 为 `B5C56015ECD4A28918F5044E08756823B4A083D8EE5987E8783F2B54F7CCE337`（28 个日志条目）。

### 17.8 剩余风险、未验证项与交付结论

- 外部 Git 并发窗口未消除：实时 `worktree list` 与 `update-ref -d` 之间，Git 没有原子化“确认无占用并删除”的原语。目标 ref 前进会被旧 OID CAS 拒绝；恰在两者之间完成的同 OID 符号 HEAD 切换或同 OID 删除/重建（ABA）仍可能绕过本次预查。该限制已写入 ADR-0007 §15。
- 保障基于可信 Git 对当前仓库的实时登记。Git 命令失败、输出不完整、缺少批准主工作区或无法验证仓库/common-dir 身份均拒绝删除；若仓库自身元数据已损坏到 Git 完全不报告某占用，本实现无法凭空发现该隐藏登记。
- 服务在 `branch_delete_intended` 且分支仍存在时重开，启动扫描继续保守转人工且不执行新的删除；占用解除后同键直接续删已由仓内回归覆盖。这是 K01 对启动恢复不产生新外部效果的既有边界。
- Ubuntu/其他平台、真实 Provider/模型/凭证、外部 MCP、生产 Adapter 与远端 CI 未运行；本轮无 Schema/迁移改动。未发现与本轮范围冲突的新产品决策。
- L01 实现、仓内回归、指定外置反例及正常路径、关联专项、持久化、Runtime 和最终完整回归均已完成。交付状态为“阶段 4 第五次定向返修已完成并集中交付，等待架构师第六次独立复验”，不自行宣布阶段 4 或产品验收通过。

## 18. 原生 Codex 第六次定向返修 R4-M01（2026-12-29）

### 18.1 固定版本与修前复现

产品负责人将本轮实施和验证交给原生 Codex。起点为 `8c68e28872ce30ab2be0c1dd6ad0c12723800743`。代码 `b2cf7560beb148e8308c990ff229056e707a92f9`，测试与注册 `1728a4e18ae2c2be5e6f03882be715f484e75d42`，共 5 文件 +673/−135。保留原 41 套、原超时和失败传播，新增第 42 套 [Worktree branch ownership](../tools/worktree-branch-ownership-test.mjs)。本节和 [ADR-0007 §16](adr/0007-worktree-manager.md#L168) 单独交付。用户已有清单及未跟踪资料均不在受测归档内。

- M01a 在起点重放第六轮原 `review.ps1 -Revision 8c68e28`，退出 1，191,036 ms。#87～92 为 1/6，#93～95 为 1/3，#96～97 为 1/2。#90、95、97 正常。其余 8 例均到达目标，实测误删、悬空引用误补记和集成主区污染。见 baseline.log。
- 新增三项对照。把新测试脚本放到同一起点的临时归档，分别运行 `node tools/worktree-branch-ownership-test.mjs 98`、`99` 和 `callback`。执行许可前新增检出、删除受阻后只改名、beforeApply 新增检出均未按预期拒绝。首次退出码依次为 1/1/1，见 baseline98、baseline99、baselineCallback。修后专项 newCases、callback 退出 0。脚本使用真实 Git 工作树，beforeApply 和 Adapter 预检为进程内受信测试钩子。
- 开发期先跑原 L01，6/6。用原三个仓外 mjs 复测 #87～97，6/6、3/3、2/2，见 devL01、devRefs、devOwnership、devResume。此后增加写前复查及新测试，以固定提交的最终回归为准。

### 18.2 实现、职责与自审

第一轮沿调用方核查新动作、补记和历史重放。第二轮在原反例之外复核启动许可、清理失败后的用户改名及集成回调中新增占用。共享判断仅提供事实，具体拒绝、进度与回执由各服务负责。

| 任务及入口 | 证据和检查时点 | 拒绝、恢复及对照 |
| --- | --- | --- |
| M01b [Git 归属检查](../server/git-branch-ownership.js) | 检查 common-dir、登记完整性、受管路径、直接引用及真实文件身份。主区与 linked worktree 的 rebase、update-refs、bisect 记录也参与判断。保留 Git 读取限制 | 不跟随符号引用。相同对象可由独立分支或普通 detached HEAD 引用。#87～93、95～97 |
| M01b [写 Run](../server/worktree-manager.js#L2000) 和 [Launcher](../server/mission-run-launcher.js#L468) | 建树前核对引用缺失、授权与租约。已有工作树在许可、执行和交付证据消费时共用身份检查。读取未经递归解析的 HEAD | #98 预检钩子到达后新增第二个检出，许可事件、启动事件、Adapter 执行均为 0，原 Run 仍 dispatching |
| M01c [清理](../server/worktree-manager.js#L4349) 和 [物理删除](../server/worktree-manager.js#L3756) | 冻结决定和全体目标检查仍有效。首次移除前绑定分支连续性，删分支前复查项目、当前 actor、租约、批准集合、OID、使用者和连续性。以不解引用的旧值条件删除 | #93 不移除原树。续删遇到冲突保留已发生进度，事件 0。#94 保留重建分支，#95 打包后正常重放。L01 占用解除后恢复 |
| M01c [缺失判断](../server/worktree-manager.js#L4150)、[提交](../server/worktree-manager.js#L4222) 和 [启动扫描](../server/worktree-manager.js#L4889) | 原键及启动扫描识别悬空引用和明确遭拒的删除尝试。补记前核验授权、原操作、目录和分支结果，最终事务检查当前成员和租约，提交状态、回执、事件 | #91、92、99 不写成功。启动不发起删除，缺证转人工。旧进度无 branchProof 时不续删。已提交历史按键及权限读取，保留分支不增加删除动作 |
| M01d [集成身份](../server/integration-manager.js#L2702)、[恢复](../server/integration-manager.js#L3378) 及 [写前检查](../server/integration-manager.js#L3596) | 继续前、回调后、cherry-pick 前及更新受管完整引用前复核。使用旧 OID 条件、当前租约、授权与输入证明，映射提交保留代次和来源检查。回滚的新目录也经过集成身份检查 | #96 和 callback 拒绝时主区、目标 HEAD、索引及文件不变，新增映射和检查均为 0。#97 独立 personal 正常完成 1 映射、4 检查，主区未变 |

### 18.3 最终验证

受测归档为 `1728a4e`。Windows 10.0.26300.0、PowerShell 7.7.0、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1。测试使用一次性目录、真实 Git 和 SQLite、回环 HTTP、本地进程、测试 Adapter 与受信检查替身。证据目录为 `%TEMP%\MR6-Codex-8c68e28`。日志同名 txt 记录命令、时间、实际退出码和耗时。各组部分并行，外部重放与全量使用不同归档。

下表所有命令均亲自执行。仓外 PowerShell 入口从项目根运行并传入 `-Revision 1728a4e18ae2c2be5e6f03882be715f484e75d42`。脚本位置和散列见 scripts.log，轮次区分同名入口。其余命令从该提交的干净归档运行。

| 命令或入口 | 日志名 | 退出码 | 耗时 ms | 核验结果 |
| --- | --- | --- | --- | --- |
| `npm.cmd run verify:persistence` | persistence | 0 | 1,897 | v11 到 v12，7 表、18 触发器，恢复 27 表摘要相同 |
| `npm.cmd run runtime:matrix -- --json` | matrix | 0 | 540 | 3 个 Runtime 各 16 项，仅两项 Codex mcp_config 为 supported |
| `node tools/runtime-adapter-test.mjs` | adapter | 0 | 18,207 | 本地进程、路径别名、替换与注入 API 超时取消 |
| `node R35-independent-vN.mjs`，N 为 1～4 | v1～v4 | 均 0 | 16,249 / 1,483 / 1,730 / 6,525 | V/W/X/Y 分别 17、15、13、9，共 54/54 |
| 第一轮 `replay.ps1 -Cases 16,20,27` | first | 0 | 185,601 | 3/3，三写并发与审批顺序、依赖顺序、历史键与新消费 |
| 第二轮 `replay.ps1 -Cases 15,26,45` | second | 0 | 52,398 | 3/3，提交失败补记、首映射前保护、重建保护 |
| 第三轮 `replay.ps1 -Cases 48,49,50,69` | third | 0 | 67,550 | 4/4，批准集合、待决、版本及冲突对照 |
| 第四轮 `review.ps1` | fourth | 0 | 554,683 | #71～81 共 11/11，前置证明、清理恢复、集成与回滚回执 |
| 第五轮 `replay.ps1 -Cases 82,83,84,85` 和 `rollback.ps1` | fifth、again | 0 / 0 | 77,389 / 45,948 | 4/4 和 1/1，续删时两种占用、空闲、同 OID 独立分支及两次物理回滚 |
| 第六轮 `review.ps1` | sixth | 0 | 240,425 | #87～97 共 11/11。原 8 个失败点均已进入目标并拒绝，3 个正常对照通过。前后 OID、登记、主区签名及数据库状态见原始日志 |
| `node "$env:TEMP\MR6-Codex-8c68e28\extra.mjs"` | extra | 0 | 3,819 | 真实 Git 的 bisect 占用与解除、pack-refs 后连续性、rebase --update-refs 的第二分支保留。另用输出替身验证截断和重复登记拒绝 |
| 首次 `npm.cmd test` | full | 1 | 803,458 | 前 34 套完成，第 35 套 ETIMEDOUT，后 7 套未启动。该次不通过 |
| `node tools/worktree-integration-test.mjs` | integrationSolo | 0 | 227,953 | I01～I09、A01/A02，含真实冲突与回滚 |
| 从头重跑 `npm.cmd test` | fullSolo | 0 | 4,173,949 | 42/42，2026-12-29 16:50:21 至 17:59:55（UTC+8）。注册和实跑顺序逐项相同，无跳过、漏跑、超时或失败 |

首次全量在第 35 套输出步骤失败回滚的 I07 后触及原 300 秒上限，未见断言错误。当时仓外真实 Git 重放也在运行，负载可能有关，无法确认唯一原因。保留 full.log 和 timeout-fixtures.log。自动审批策略拒绝清除两个超时夹具，保留在 `%TEMP%\minimap-integration-conflict-WeI6W3` 和 `%TEMP%\minimap-worktree-integration-Ps4Fqd`。待并发任务结束，先单跑失败套件，再在原归档从头运行全量。没有改代码、注册、超时或断言。

### 18.4 M01e 交付与结论

- 最终全量中，第 32～36 套依次为预检、管理、快照与清理、集成、联合验收。J01～J05 包含真实冲突、并发互斥、Git 已写而映射提交失败后的补记及两轮自审。第 37～42 套 F、G、H、K、L、M 依次通过 10/10、5/5、7/7、5/5、6/6、14/14。覆盖 F07、G04、H01、FIRST、ADVANCED 和 M01 的新增组合。#88、93、96、98 与 callback 均在 Windows 实际建立大小写别名。六轮仓外共 37/37，与仓内有重叠，分开统计。
- audit.log 列出全部实跑顺序和 Git 检查。重导提交与 fixed.zip 散列相同，运行后核对归档中全部 174 个文件，内容未变。scripts.log 的 12 个仓外入口散列复核一致。`git diff --check` 覆盖工作区、暂存区、8c68e28 与 d526307 至受测提交，均退出 0，工作区仅有换行转换提示。
- 证据根目录见 §18.3。runs.csv 汇总含修前失败和开发期测试在内的 29 条运行记录。SHA256SUMS.txt 覆盖证据目录顶层除自身外 67 个文件，逐项校验通过。索引 SHA-256 为 `A4605248694162B04CF6097D526BAFEE2CD1230F7BD15581ADF5CC79D8BCB72A`。
- **本轮实施验证通过。** 第六次独立复验对 8c68e28 的判退保留。原生 Codex 实施并亲自复核 1728a4e，在约定的 Windows 本地范围未发现剩余阻断项。同一实施者的复核不另计一次独立复验，未代替产品负责人验收。
- 剩余边界见 ADR-0007 §16。外部 Git 并发改变相同 OID 引用仍有检查与写入的时间窗口。连续性缺证时保留现场。未改 Schema、迁移或生产检查门禁。未验证 Ubuntu、远端 CI、真实模型及凭证、外部 MCP 和生产 Adapter。未 Push 或发布。

## 19. 第七次独立复验 R7-B01 定向返修（2026-12-29）

### 19.1 起点、提交与范围

- 起点为 `8de413d70b5715b20d21fa03aa59aa434cd6b1a4`。代码提交 `2cfaf44`，测试与注册提交 `d204195`；代码与测试两笔提交合计 3 文件 +189/−13。文档只更新本报告与 ADR-0007 §17。
- 本轮范围只处理 R7-B01 清理恢复缺失判断，不改 Schema、迁移、生产检查门禁或阶段 5；原 42 套全部保留，分支归属套件由 14 项扩展为 19 项。
- 修前在固定起点用 `%TEMP%\Minimap-R4-R7-Codex-8de413d-20261229-185136\repro-crash-rename.mjs` 复现：直接重试与启动扫描两路均把未删除分支补成 `cleaned/committed` 和成功事件，正常不改名对照通过，退出码 1、耗时 33,599 ms；日志 `%TEMP%\MR7-remediation-8de413d-20261229-193029\evidence\baseline-repro.log`。R4-seventh 的 A1/A2/A7/A8 为同一根因。

### 19.2 根因、实现与自审

**根因。** `cleanupBranchResultWhenMissing` 在没有持久化删除结果时，仅凭 `stage=branch_delete_intended` 或 `branch_removed` 就推导 `deleted=true`。进程在 `branch_delete_intended` 后、物理 `update-ref -d` 前退出时，`branchDeleteRejected` 无法落盘；用户随后改名保留分支，原短名缺失被错误认作成功。完整删除后写入 `branch_removed`/`branchResult` 的正常补记与这一歧义被混在一起。

**实现。**

- [`server/worktree-manager.js`](../server/worktree-manager.js) 的 `cleanupBranchResultWhenMissing` 现在只在以下两种情况下允许缺失补记：进度已到 `branch_removed` 且持久化了 `branchResult` 的互斥布尔结果，或首次观察即为 `initialBranchExisted=false`。它不再消费 `branch_delete_intended` 阶段文本。
- `writeCleanupProgress` 在写入 `branchResult` 时同步写入浅层 `branchResultDeleted`、`branchResultAlreadyMissing`。`releaseOperation` 调用的通用 `safeDetails` 会按嵌套深度折叠对象；这两个布尔证明可穿过失败释放保留下来，嵌套 `branchResult` 仍是原始证据。
- `cleanupWorkspace` 的直接路径与 `recoverOnStartup` 的启动扫描继续共用判断。缺证时分别返回 `WORKTREE_RECOVERY_REQUIRED` 或 block 转人工，不写 `cleaned`、回执或事件；启动扫描不发起新删除，原分支和用户改名引用保持。
- 自审保留真实完成后的 `branch_removed`/`branchResult` 补记、初始缺失分支、保留分支清理、同名重建保护和历史回执；不扩大删除能力，也不改变 ADR-0007 §15～16 的宿主并发边界。

**开发期发现。** 首轮只删除阶段回退后，`node tools/worktree-fourth-remediation-test.mjs K01` 在 `tools/worktree-fourth-remediation-test.mjs:306` 失败：期望 `git_applied`，实际 `manual`。原因是通用脱敏使嵌套 `branchResult` 在释放证据中丢失。保留首次日志 `evidence/fourth-k01.log`（退出 1，12,485 ms），加入浅层布尔证明后重跑 `evidence/fourth-k01-rerun.log` 通过（退出 0，57,613 ms）。该失败属于实现问题，未弱化 K01 断言。

### 19.3 最终验证

最终代码/测试提交为 `d204195003c55ca88fd58c62c882b204b3cae67f`。Windows 10.0.26300.0、PowerShell 7.7.0、Node v24.18.0、npm 11.16.0、Git 2.56.1.windows.1；测试均为仓外一次性真实 Git/SQLite 夹具，外部入口按 `-Revision d204195` 导出，未接真实模型或生产 Adapter。

| 命令或入口 | 退出 | 耗时 ms | 结果 |
| --- | --- | --- | --- |
| 修前 `repro-crash-rename.mjs` | 1 | 33,599 | 直接/启动两路复现阻断；不改名对照通过 |
| `node tools/worktree-branch-ownership-test.mjs 100 101 102 103 104` | 0 | 61,394 | 5/5；直接/启动改名、无改名对照、已知拒绝后再中断 |
| `node tools/worktree-branch-ownership-test.mjs` | 0 | 288,869 | 19/19；原 14 项 + 新增 5 项 |
| 外部 `R4-fourth/review.ps1 -Revision d204195 -Cases 75,76,77,78` | 0 | 53,676 | 4/4；清理提交故障后的原键补记、保留分支、启动补记、同名重建 |
| 外部 `R4-fifth/replay.ps1 -Revision d204195 -Cases 82,83,84,85` | 0 | 56,909 | 4/4；L01 续删与占用保护保持 |
| 外部 `R4-sixth/review.ps1 -Revision d204195` | 0 | 186,177 | 11/11；#87～97 原失败点与正常对照保持 |
| 原生 `R4-seventh/crash.mjs A1 A2 A5 A6` | 0 | 50,230 | 4/4；最终提交上改名拒绝、正常补记通过 |
| 原生 `R4-seventh/reserve.mjs B1 B2 B3 B4` | 0 | 66,538 | 4/4；rebase/间接占用拒绝与正常对照保持 |
| 原生 `R4-seventh/integration.mjs C1 C2` | 0 | 47,759 | 2/2；集成占用拒绝与 detached 对照保持 |
| `npm.cmd run verify:persistence` | 0 | 1,625 | v11 完整、外键 0；v11→v12 7 表/18 守卫、迁移幂等、27 表恢复摘要一致 |
| `npm.cmd run runtime:matrix -- --json` | 0 | 410 | 3×16；仅两条 Codex `mcp_config` 为 supported |
| `node tools/runtime-adapter-test.mjs` | 0 | 16,957 | 首次额外调用误写错路径并在加载阶段退出 1，保留 `runtime-adapter.log`；正确路径重跑通过，见 `runtime-adapter-rerun.log` |
| 四份 `R35-independent-v1～v4.mjs` | 0/0/0/0 | 16,012 / 1,275 / 1,574 / 6,487 | V/W/X/Y 分别为 17、15、13、9，共 54/54 |
| `npm.cmd test`（`d204195`，唯一最终全量） | 0 | 4,005,052 | 2026-12-29 19:58:50 至 21:05:35（UTC+8）；注册 42/42，实跑标题逐项同序，无失败、跳过、漏跑或超时；第 42 套 `Worktree branch ownership` 19/19 |

全量首次执行即退出 0，没有最终版失败或超时。开发期首个 K01 失败、误写 Adapter 路径加载失败、以及未提交前错误的 `-Revision HEAD` 旧归档运行均保留在证据目录并明确排除，不计作最终版通过或产品失败。V/W/X/Y 外部脚本散列、R4 第四/五/六轮与 R4-seventh 脚本散列记录在 `evidence/scripts.log`。

### 19.4 证据、剩余风险与交付结论

- 证据根目录：`%TEMP%\MR7-remediation-8de413d-20261229-193029`。`evidence/runs.csv` 含 24 条运行记录；`evidence/SHA256SUMS.txt` 覆盖 50 个文件，除自身外全部核验通过，索引 SHA-256 为 `4052C7840B0CF04043AA8536ED28707F9F6EABF815B01BE62671BDC05AF50C60`。`scripts.log` 记录 11 个外部脚本散列。
- 剩余风险：用户在物理 `update-ref` 已执行但尚未持久化 `branch_removed` 的窗口崩溃时，现场仍表现为“仅有意图、分支缺失”；本实现按缺证转人工，不自动补成功或发起新删除。ADR §15～16 的 Git 检查到物理写入竞态未消除。
- 未验证 Ubuntu/其他平台、远端 CI、真实模型/凭证、外部 MCP、生产 Adapter 或阶段 5；未 Push、未发布。
- **R7-B01 定向返修实施验证通过。** 阻断对 `8de413d` 的判退保留；本轮完成后等待独立复验与产品负责人验收，不自行宣布阶段 4 或产品通过。
