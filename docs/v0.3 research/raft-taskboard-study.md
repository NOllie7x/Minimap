# Raft 与 Taskboard 研究 · 一个人怎么带一支 AI 研发团队

个人项目研究稿 · 以 Minimap 1.5 为现状基线 · [产品与使用场景](minimap-personal-workspace.md) · [正式前端设计基线](../design/v0.3/README.md)

**最值得借用的是一条能往返的路径。** 你在对话里说一次目标，系统把它变成能接手的工作。中间的细节留在各自的任务里。你回来时，在原处看到成果、未解决的选择和验收证据。只要这条路径畅通，Minimap 和 Raft 可以长得很像。

## 01　研究依据与边界

查阅了 Raft 的产品文档、工程案例、设计文章、公开发布的前端源码、两份使用者记录，以及 skyzh/taskboard 和 Minimap 最初的项目文档。三张用户截图来自 [Raft Builder Program](https://raft.builders/)，用于研究视觉语言。日常工作台的交互依据来自产品文档和源码。没有登录、安装或实跑 Raft，无法据此评价其实际延迟、长期稳定性、模型表现或使用成本。下文对 Minimap 的描述分为已有能力与设计建议。

先把三个参照物分清楚。

| 参照 | 最有价值的提问 | 对 Minimap 的意义 |
|---|---|---|
| [Raft](https://raft.build/zh-cn/) | 我该对谁说，别人怎么接上，结果去哪里看？ | 让提出目标和得到答复发生在同一处。 |
| [skyzh/taskboard](https://github.com/skyzh/taskboard#readme) | 换一个会话之后，还能沿用原来的测量方式和决定吗？ | 把当前步骤、证据和下一步留在工作记录上。 |
| [Minimap 早期指南](../../Minimap%20中文项目指南—架构、任务流转与自托管部署.md) 与 [v0.3 设计](minimap-v0.3-product-development-design.md) | 哪些事情可以交给 Agent，最后凭什么说整个目标达成了？ | 保留目标、计划批准、执行隔离、汇总验证与人工验收。 |

一个直接联系值得注意。Taskboard 的 README 列出 Raft 赞助，同时说明 Raft 接入可选。[项目介绍](https://skyzh.github.io/taskboard/)也把独立的编程会话列为可接入对象。这支持我们把协作入口和持久记录一起设计，同时允许你继续用熟悉的终端。赞助关系本身不能证明两个产品共用后台或必须捆绑使用。

## 02　拆开一次 Raft 协作

### 从想法到有人接手

**一次输入，保留出处。** 一条原消息可以关联多项任务。Agent 可从消息认领，人也能在发送时指定或事后创建。工作得到独立讨论区，发起人仍可从原消息收到结果。任务页区分交给我的和我发起的工作。[任务说明](https://docs.raft.build/zh-cn/features/collaboration/tasks/)

**人的成本在哪里。** 复制需求和创建第二份描述容易产生两个版本。Minimap 应当在消息下面挂一张计划卡，点开才见分工。再次点击应打开已有计划。问一句“这个想法怎么样”只产生讨论，不能自行启动写代码。能否把现有 Codex 对话带入项目取决于接入能力，不能假定能读取其他会话。

**状态需要按实际版本理解。** 官网演示强调四种状态，当前任务手册还列出暂缓，并解释过去的待确认流程。手册里的审核可以通过改派负责人完成。Minimap 保留原负责人，在旁边单列“等你决定”，以免你点完同意以后还要重新分派。这也保留了 Taskboard 的交接语义。

### 谁说话，谁工作，谁需要知道

**角色可以持续，执行环境可以变化。** Raft 的名称和职责同时面向人和 Agent。笔记与有限长度的会话上下文分开，计算机承担运行，外部 Agent 自己持有工具与记忆。机器休眠后本机工作会停，接入方式也会影响可用能力。[成员与记忆](https://docs.raft.build/zh-cn/features/agents/) · [计算机](https://docs.raft.build/zh-cn/features/server/computers/) · [外部成员](https://docs.raft.build/zh-cn/features/agents/external/)

Minimap 应把“谁负责”“这一次谁做”“在哪里做”分开。你可以一直把任务交给开发角色，上一轮由 DeepSeek CLI 运行，下一轮由 Codex 接手。切换后能保证传递的是项目明确记录的内容。模型的私人会话、凭据、未保存的推理和机器环境不能默认为已经转移。

**空间决定信息范围。** Raft 有频道、私信、消息列和任务讨论。关注关系决定通知，读过与处理完分开。提醒锚定原上下文，触发时先唤醒设置者。后台唤醒也可能消耗额度。[对话](https://docs.raft.build/zh-cn/features/messaging/channels/) · [动态](https://docs.raft.build/zh-cn/features/messaging/activity/) · [提醒](https://docs.raft.build/zh-cn/features/agents/reminders/) · [成员状态](https://docs.raft.build/zh-cn/features/agents/lifecycle/)

对个人版，默认只给一个项目讨论区，目标和任务自带讨论串。第一次只需要一个有名字的负责人，其他成员在被分派时出现。侧栏徽标只数需要你行动的事项。设置提醒要展示触发来源、预计次数与停止入口，默认不做无限周期唤醒。

### 防止多个 Agent 抢着回答

Raft 的[协作设计文章](https://raft.build/resources/blog/is-having-agents-in-the-room-meant-to-be-chaotic/)介绍了两处很容易被外观掩盖的设计。一是让 Agent 按需取用通知，二是发言前发现上下文已变化时，可修改或放弃草稿。这是作者描述的机制，覆盖范围没有逐个运行时实测。

对 Minimap，首席架构师默认汇总，执行者报告关键事实。给 Agent 的交接摘要应包含待处理的变更，允许它发现问题已解决后不再发言。你在 Agent 生成方案时改了验收条件，过时的提案保留为草稿，显示差异并重新请求批准。消息到达、成员读到、实际采纳要分别有依据。

### 从可讨论的成果到可验收的版本

Raft 的成果卡可在对话旁打开预览，评论能指向具体位置，历史版本可查看。普通链接倾向打开最新版。[成果手册](https://docs.raft.build/zh-cn/features/collaboration/artifacts/)

[工程团队案例](https://raft.build/resources/use-cases/engineering-team/)给出一种分工方法，先写清用户能得到什么，再约定实现边界和可验证条件。它是使用建议。另一个配套产品 [Stamp](https://raft.build/resources/blog/hello-stamp/) 将代码审查绑定到具体提交，并涉及 Agent 身份、独立工作区与 GitHub 协作。不能把 Stamp 的全部能力归给基础版 Raft。

**对我们最重要的是两种链接。** “看看进展”默认打开最新成果。“我批准了什么”始终打开当时的版本及其证据。有新版本时保留旧批注，提示查看变化。新版本需要重新核验。用户在某个文件上要求修改时，直接带上文件、版本和修改范围回到对应任务。

## 03　从公开源码核对界面细节

只读抽查 [Raft 发布镜像快照 7745d78](https://github.com/botiverse/raft-source/tree/7745d78334d74597ab0ac28996898be0036bf9a9)。这些证据说明该快照如何组织界面，不代表线上版本完全一致。

| 前端实现 | 核对到的细节 | Minimap 采用方式 |
|---|---|---|
| [TaskSourceRow](https://github.com/botiverse/raft-source/blob/7745d78334d74597ab0ac28996898be0036bf9a9/packages/web/src/components/task/TaskSourceRow.tsx#L16-L40) | 任务可跳转到来源消息，也考虑缺失来源。 | 卡片固定“起因”，终端导入的工作标明来源，找不到时显示原始摘要。 |
| [TaskHandoffCard](https://github.com/botiverse/raft-source/blob/7745d78334d74597ab0ac28996898be0036bf9a9/packages/web/src/components/task/TaskHandoffCard.tsx#L21-L70) | 交接记录区分发起人、前任、接手人和原因。 | 换模型也要记录谁要求换、为什么、移交哪些证据。 |
| [TasksPage](https://github.com/botiverse/raft-source/blob/7745d78334d74597ab0ac28996898be0036bf9a9/packages/web/src/components/task/tasksPage/TasksPage.tsx#L64-L140) | 列表与看板有筛选和阅读位置处理。 | 看完决定返回时保留列、筛选和原卡位置，事件刷新不抢焦点。 |
| [ArtifactVersionHistory](https://github.com/botiverse/raft-source/blob/7745d78334d74597ab0ac28996898be0036bf9a9/packages/web/src/apps/artifacts/ArtifactVersionHistory.tsx#L43-L76) | 当前版本、旧版本、新版本到达及读取失败有不同提示。 | 你正在看第二版时，第三版只能提示，不替换你眼前的内容。 |

## 04　把正反体验放在一起看

一份[独立开发者记录](https://kieran.build/zh/blog/indie-dev-weekly-02/)描述了工作由熟悉的成员转交给合适同事的体验。另一位[社区使用者](https://hk.v2ex.com/t/1231480)提到频道、角色和独立工作区的维护成本，以及掉线后的不确定性。两者都是个案，适合转成可验证的设计问题。

| 真实情境 | 我们可以减少的负担 | 观察是否有效 |
|---|---|---|
| 我只想问一个问题 | 直接回复，不创建任务或召集三位成员 | 提问结束后没有额外待办。 |
| 我只想修一句文案 | 一个执行者即可，沿用当前目标的权限与验证要求 | 不需要先建频道、配头像或选择三种模型。 |
| 我想把做到一半的开发交给另一种工具 | 显示已完成、未验证、文件位置、下一步和旧进程状态 | 接手者无需再问“上次做到哪”。 |
| 机器离线了 | 把连接状态和工作的最后已知状态并列 | 用户不会把离线理解为已停止或已失败。 |
| 我在手机上只想回答一个问题 | 给推荐项、备选项和延迟影响 | 不看聊天就能决定，操作后知道谁继续。 |

## 05　重新读 Taskboard

最早的 Minimap 文档已经把“当前下一步”和“已发生的事情”分开。Taskboard 的[说明案例](https://github.com/skyzh/taskboard#what-happens-after-a-fix-ships)再往前走一步，要求回到原来的测量场景验证是否真的改善。这比单看工单数量更适合个人项目。

| 原来的设计 | 回到新界面的位置 |
|---|---|
| Goal / Ticket | 长期项目目标下面保留一次可验收的阶段目标，任务只描述各自的工作。 |
| DRI / Worker | 固定负责人和本次执行者并列。换工具不会改写历史归属。 |
| Checkpoint / Next step | 最近证据和下一步分两行。先看下一步，展开时间线查原因。 |
| Question / Decision / FYI | 可稍后回答、必须决定、仅供知悉三种语义分开。阅读不会解除阻塞。 |
| Context Pack / Handoff | 从已有记录生成可复核的接手摘要。失败的尝试也留证据。 |
| Knowledge | 验收后可把经验保存为项目约定，带来源和适用范围，用户可以撤销。 |
| 验收后的复测 | 本地测试、远端检查和真实使用分别标明。一项通过不替另一项背书。 |

**用我们真实的 1.5 检验这个方向。** 第一次推送 [5e76f24](https://github.com/NOllie7x/Minimap/actions/runs/51927063703) 时，本地回归通过，远端 Windows 失败。首页应该写“还差 Windows 验证”，同时保留本地通过记录。后续 [b25618f](https://github.com/NOllie7x/Minimap/actions/runs/51928256607) 在两个平台通过，才显示该版本的完整结果。你点开失败项，应能看到它为何曾经失败、由谁修复、在哪个版本复测。这个例子是对历史的设计复盘，Minimap 目前还不会自动汇总这些信息。

## 06　取舍结论

**直接采用** 原消息关联任务、按任务讨论、稳定的成员身份、交接说明、工作与成果并排、按版本反馈。每一项都替你省掉一次寻找、解释或复制。

**简化后采用** 频道缩为项目内的讨论，私聊收在成员详情，动态拆成需决定与可浏览两类，团队先配一个负责人。保留自由提问和指定成员的能力，写代码前仍需明确授权。

**等真实需要再加** 跨组织频道、多台计算机迁移、应用市场、完整团队管理、全天候定时 Agent。若将来你确实需要合上笔记本继续工作，先验证远端执行环境和恢复机制，再增加机器管理页面。

**暂时不依赖** 自动读取全部订阅余额、直接接管任意桌面会话、无损搬运模型记忆。这三项都受具体工具能力约束。即使没有这些能力，单次记录、可靠交接和可核对的结果仍应成立。
