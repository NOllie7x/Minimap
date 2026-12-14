/* global actionName, esc, niceDate, projectName, render, setView, state, statusName, taskRow */

function pixelAvatar(kind) {
  const frames = {
    prism: `
      <rect width="32" height="32" fill="#FBF1C7"/>
      <rect x="7" y="8" width="18" height="17" fill="#F5D76E"/>
      <rect x="10" y="5" width="5" height="5" fill="#287A59"/>
      <rect x="10" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="19" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="14" y="18" width="5" height="3" fill="#15382F"/>
      <rect x="5" y="16" width="3" height="4" fill="#287A59"/>
      <rect x="24" y="16" width="3" height="4" fill="#287A59"/>
      <rect x="10" y="25" width="3" height="3" fill="#15382F"/>
      <rect x="19" y="25" width="3" height="3" fill="#15382F"/>`,
    gauge: `
      <rect width="32" height="32" fill="#A8E5BB"/>
      <rect x="7" y="7" width="18" height="19" fill="#FBF1C7"/>
      <rect x="11" y="3" width="3" height="5" fill="#15382F"/>
      <rect x="18" y="3" width="3" height="5" fill="#15382F"/>
      <rect x="10" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="19" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="13" y="19" width="7" height="3" fill="#287A59"/>
      <rect x="4" y="14" width="4" height="7" fill="#287A59"/>
      <rect x="24" y="14" width="4" height="7" fill="#287A59"/>
      <rect x="10" y="26" width="12" height="2" fill="#15382F"/>`,
    herald: `
      <rect width="32" height="32" fill="#F5D76E"/>
      <rect x="7" y="8" width="18" height="16" fill="#FBF1C7"/>
      <rect x="10" y="5" width="12" height="4" fill="#287A59"/>
      <rect x="9" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="19" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="13" y="19" width="6" height="2" fill="#15382F"/>
      <rect x="4" y="14" width="4" height="7" fill="#15382F"/>
      <rect x="24" y="14" width="4" height="7" fill="#15382F"/>
      <rect x="10" y="25" width="3" height="4" fill="#15382F"/>
      <rect x="19" y="25" width="3" height="4" fill="#15382F"/>`,
    human: `
      <rect width="32" height="32" fill="#FBF1C7"/>
      <rect x="8" y="8" width="16" height="17" fill="#A8E5BB"/>
      <rect x="11" y="5" width="10" height="4" fill="#15382F"/>
      <rect x="10" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="18" y="12" width="4" height="4" fill="#15382F"/>
      <rect x="13" y="20" width="6" height="2" fill="#287A59"/>
      <rect x="4" y="17" width="4" height="3" fill="#287A59"/>
      <rect x="24" y="17" width="4" height="3" fill="#287A59"/>
      <rect x="10" y="25" width="3" height="3" fill="#15382F"/>
      <rect x="19" y="25" width="3" height="3" fill="#15382F"/>`
  };

  return `<svg class="pixel-avatar" viewBox="0 0 32 32" aria-hidden="true">${frames[kind] || frames.prism}</svg>`;
}

function sparkSvg() {
  return `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1c.45 5.55 3.45 8.55 9 9-5.55.45-8.55 3.45-9 9-.45-5.55-3.45-8.55-9-9 5.55-.45 8.55-3.45 9-9Z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
}

function relativeAgentTime(value) {
  if (!value) return "尚未记录";
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return "时间未知";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function agentDisplayName(task, fallback) {
  const name = task?.lease_owner || task?.dri;
  return name && name !== "local-dev" ? name : fallback;
}

function leaseIsActive(task) {
  return Boolean(task?.lease_owner && task?.lease_expires_at && Date.parse(task.lease_expires_at) > Date.now());
}

function heroIllustration(relevant = []) {
  const active = relevant.filter((task) => task.state === "in_progress");
  const waiting = relevant.filter((task) => task.state === "waiting");
  const firstAgent = active[0];
  const secondAgent = active[1] || waiting[0];
  const pendingAsk = state.inbox[0];
  return `
    <div class="agent-stage" aria-label="三位像素风编程代理通过共享上下文协作">
      <svg class="agent-connections" viewBox="0 0 390 500" preserveAspectRatio="none" aria-hidden="true">
        <path d="M76 108C132 108 133 231 191 247"/>
        <path d="M302 263C251 263 244 291 209 298"/>
        <path d="M128 388C144 337 164 317 193 305"/>
        <circle cx="191" cy="247" r="4"/>
        <circle cx="209" cy="298" r="4"/>
      </svg>
      <span class="spark spark-one" aria-hidden="true">${sparkSvg()}</span>
      <span class="spark spark-two" aria-hidden="true">${sparkSvg()}</span>
      <span class="spark spark-three" aria-hidden="true">${sparkSvg()}</span>
      <article class="agent-card agent-card--one">
        <div class="agent-card-head">
          ${pixelAvatar("prism")}
          <div class="agent-identity">
            <div class="agent-name">${esc(agentDisplayName(firstAgent, "棱镜"))} <small>${firstAgent ? "LIVE" : "PRISM"}</small></div>
            <div class="agent-role">${firstAgent ? esc(firstAgent.ticket) : "任务侦察代理"}</div>
          </div>
          <span class="agent-live ${firstAgent ? "" : "is-idle"}" aria-label="${firstAgent ? "在线" : "待命"}"></span>
        </div>
        <p class="agent-message">${firstAgent ? `“${esc(firstAgent.current_step || firstAgent.title)}”` : "“我的任务在哪里？”"}</p>
        <span class="agent-tag">${firstAgent ? `心跳 ${relativeAgentTime(firstAgent.lease_heartbeat_at)} · ${leaseIsActive(firstAgent) ? "租约有效" : "租约待恢复"}` : "正在读取下一个目标"}</span>
      </article>
      <article class="agent-card agent-card--two">
        <div class="agent-card-head">
          ${pixelAvatar("gauge")}
          <div class="agent-identity">
            <div class="agent-name">${esc(agentDisplayName(secondAgent, "轨距"))} <small>${secondAgent ? "LIVE" : "GAUGE"}</small></div>
            <div class="agent-role">${secondAgent ? esc(secondAgent.ticket) : "执行工作代理"}</div>
          </div>
          <span class="agent-live ${secondAgent ? "" : "is-idle"}" aria-label="${secondAgent ? "在线" : "待命"}"></span>
        </div>
        <p class="agent-message">${secondAgent ? `“${esc(secondAgent.current_step || secondAgent.title)}”` : "“正在等待任务。”"}</p>
        <span class="agent-tag">${secondAgent ? `${statusText(secondAgent)} · ${secondAgent.blocked_by ? `依赖 ${esc(secondAgent.blocked_by)}` : "上下文已同步"}` : "租约 · 心跳 · 执行状态"}</span>
      </article>
      <div class="agent-core" aria-hidden="true">
        <svg viewBox="0 0 32 32"><path d="M5 25V7h5l6 10 6-10h5v18h-5V15l-6 9-6-9v10Z" fill="currentColor"/></svg>
      </div>
      <span class="agent-core-label">SHARED CONTEXT</span>
      <article class="agent-card agent-card--three">
        <div class="agent-card-head">
          ${pixelAvatar("herald")}
          <div class="agent-identity">
            <div class="agent-name">${esc(pendingAsk?.created_by || "先驱报")} <small>${pendingAsk ? "WAITING" : "HERALD"}</small></div>
            <div class="agent-role">${pendingAsk?.task ? esc(pendingAsk.task) : "协作与决策代理"}</div>
          </div>
          <span class="agent-live ${pendingAsk ? "is-waiting" : "is-idle"}" aria-label="${pendingAsk ? "等待人工回复" : "待命"}"></span>
        </div>
        <p class="agent-message">${pendingAsk ? `“${esc(pendingAsk.question)}”` : "“决策请求已经在你的收件箱里了。”"}</p>
        <span class="agent-tag">${pendingAsk ? "等待你的答复 · 已进入收件箱" : "等待人工确认"}</span>
      </article>
    </div>`;
}

function statusText(task) {
  return statusName[task?.state] || "待创建";
}

function taskFeatureShowcase(relevant) {
  const latest = [...relevant].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  const examples = relevant.length
    ? [...relevant].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 3)
    : [
        { ticket: "STEP-1", title: "写清希望完成的结果", state: "ready" },
        { ticket: "STEP-2", title: "填写接手者能执行的下一步", state: "next" },
        { ticket: "STEP-3", title: "标记依赖并释放等待任务", state: "waiting" }
      ];

  return `
    <div class="showcase-card showcase-card--yellow">
      <div class="showcase-head">
        <div>
          <span class="showcase-label">任务结构示意</span>
          <h3 class="showcase-title">${esc(latest?.title || "把目标变成下一步行动")}</h3>
        </div>
        <span class="showcase-status">${esc(statusText(latest))}</span>
      </div>
      <div class="task-schematic">
        ${examples.map((task) => `
          <div class="task-schematic-row">
            <code>${esc(task.ticket)}</code>
            <span>${esc(task.title)}</span>
            <b>${esc(statusText(task))}</b>
          </div>`).join("")}
      </div>
      <div class="dependency-note">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3 2 8l4 5M10 3l4 5-4 5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>
        ${latest?.blocked_by ? `当前任务依赖 ${esc(latest.blocked_by)}` : "依赖完成后，等待中的任务会自动恢复为待开始"}
      </div>
    </div>`;
}

function contextFeatureShowcase(relevant) {
  const latest = [...relevant].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  const nextStep = latest?.current_step || "先创建任务，写下接手者可以立即执行的一步。";
  const action = latest
    ? `data-task="${esc(latest.ticket)}"`
    : `data-goto="tasks"`;

  return `
    <div class="context-stack">
      <div class="context-sheet" aria-hidden="true"></div>
      <div class="context-sheet" aria-hidden="true">
        <div class="context-meta"><span>CONTEXT PACK</span><span>V1 / V2</span></div>
        <p class="context-step">最近检查点</p>
        <div class="context-path">
          <span>目标</span><i>→</i><span>下一步</span><i>→</i><span>未决请求</span><i>→</i><span>最近活动</span>
        </div>
      </div>
      <div class="context-sheet">
        <div class="context-meta"><span>可恢复交接摘要</span><span>HUMAN + AGENT</span></div>
        <p class="context-step">${esc(nextStep)}</p>
        <div class="context-path">
          <span>${latest?.blocked_by ? `阻塞 ${esc(latest.blocked_by)}` : "无阻塞"}</span>
          <span>未决请求</span>
          <span>最近检查点</span>
        </div>
        <button class="small-btn" ${action}>打开任务详情 →</button>
      </div>
    </div>`;
}

function orchestrationFeatureShowcase() {
  return `
    <div class="orchestration-map">
      <div class="worker-node">
        <svg viewBox="0 0 32 32" aria-hidden="true">
          <path d="M6 10h20v15H6z" fill="#FBF1C7" stroke="#A8E5BB" stroke-width="1.5"/>
          <path d="M11 6v4m10-4v4M11 16h3m4 0h3M12 21h8" fill="none" stroke="#FBF1C7" stroke-width="2"/>
        </svg>
        <strong>CODEX WORKER</strong>
        <span>LEASE / HEARTBEAT</span>
      </div>
      <div class="worker-lane" aria-label="Worker 任务生命周期">
        <div>领取任务</div>
        <div>持续心跳</div>
        <div>超时恢复</div>
      </div>
    </div>`;
}

function decisionFeatureShowcase() {
  const ask = state.inbox[0];
  const question = ask?.question || "这个方案可以进入人工验收吗？";
  const options = ask?.options?.length ? ask.options.slice(0, 2) : ["确认并继续", "请求补充说明"];

  return `
    <div class="showcase-card decision-card">
      <div class="showcase-head">
        <div class="decision-avatar">
          ${pixelAvatar("human")}
          <div class="decision-from">
            <strong>${ask?.created_by ? esc(ask.created_by) : "Human in the loop"}</strong>
            ${ask ? "等待你的答复" : "人工决策流程示意"}
          </div>
        </div>
        <span class="showcase-status">${state.inbox.length} 项待处理</span>
      </div>
      <p class="decision-question">${esc(question)}</p>
      <div class="decision-options">
        ${options.map((option, index) => `<div class="decision-option ${index === 0 ? "preferred" : ""}">${esc(option)}</div>`).join("")}
      </div>
      <div class="decision-footer">
        <span class="decision-chip">QUESTION · DECISION · HUMAN RESPONSE</span>
        <button class="link-btn" data-goto="inbox">打开收件箱 →</button>
      </div>
    </div>`;
}

function renderEditorialFirstVisit() {
  const relevant = state.tasks.filter((task) => !state.project || task.project_prefix === state.project);
  const count = Object.fromEntries(
    ["ready", "in_progress", "waiting", "parked", "done", "closed"]
      .map((key) => [key, relevant.filter((task) => task.state === key).length])
  );
  const active = relevant.filter((task) => task.state === "in_progress");
  const recent = [...relevant].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 5);
  const projectOptions = state.projects
    .map((project) => `<option value="${esc(project.prefix)}" ${state.project === project.prefix ? "selected" : ""}>${esc(project.prefix)} · ${esc(project.title)}</option>`)
    .join("");

  return `
    <section class="editorial-hero">
      <div class="hero-copy">
        <div class="hero-kicker">AI AGENT WORKBENCH · LOCAL FIRST</div>
        <h1 class="hero-title">
          <span>给你的编程代理</span>
          <em>设定一个目标。</em>
          <span class="hero-title-quiet">让它们专注于工作。</span>
        </h1>
        <p class="hero-intro">
          Minimap 是你的 AI Agent 工作台。统一管理编程智能体的任务、执行进度与协作过程，让开发工作持续推进。
        </p>
        <div class="hero-actions">
          <button class="btn primary" data-modal="task">开始使用 <span aria-hidden="true">→</span></button>
          <button class="btn" data-scroll="product-features">了解产品</button>
        </div>
        <div class="hero-note">本地 SQLite · 可恢复交接 · 人类保留最终决定权</div>
      </div>
      ${heroIllustration(relevant)}
    </section>

    <hr class="editorial-divider">

    <section class="product-features" id="product-features">
      <div class="feature-lede">
        <div class="eyebrow">一套清晰的工作方式 / WORKFLOW</div>
        <h2>少一点盲目执行，<br>多一点<em>确定的前进。</em></h2>
        <p>每个任务都有目标与下一步，每次交接都留下上下文，每个关键决定都能回到人手中。</p>
      </div>

      <article class="editorial-feature">
        <div class="feature-copy">
          <div class="feature-index">01 / AGENT TASK MANAGEMENT</div>
          <h3 class="feature-title">让编程代理拥有<em>明确的目标。</em></h3>
          <p class="feature-description">把目标、负责人、当前步骤、优先级和任务依赖放在同一张地图上。代理知道接下来做什么，也清楚为什么等待。</p>
          <ul class="feature-points">
            <li>任务创建</li><li>负责人分配</li><li>状态流转</li><li>阻塞依赖</li>
          </ul>
          <button class="link-btn" data-goto="tasks">进入任务工作区 →</button>
        </div>
        ${taskFeatureShowcase(relevant)}
      </article>

      <article class="editorial-feature">
        <div class="feature-copy">
          <div class="feature-index">02 / CONTEXT HANDOFF</div>
          <h3 class="feature-title">让工作在不同会话间<em>继续。</em></h3>
          <p class="feature-description">检查点与 Context Pack 保留最近的下一步、阻塞、未决请求和活动记录。新会话不必从零猜测，接手后可以继续推进。</p>
          <ul class="feature-points">
            <li>Context Pack</li><li>检查点</li><li>负责人转交</li><li>摘要复制</li>
          </ul>
          <button class="link-btn" data-goto="activity">查看工作动态 →</button>
        </div>
        ${contextFeatureShowcase(relevant)}
      </article>

      <article class="editorial-feature">
        <div class="feature-copy">
          <div class="feature-index">03 / AGENT ORCHESTRATION</div>
          <h3 class="feature-title">让多个智能体<em>协同工作。</em></h3>
          <p class="feature-description">Worker 通过持久化租约领取任务并持续发送心跳。有效租约避免重复执行，过期租约与失败状态可以安全恢复。</p>
          <ul class="feature-points">
            <li>任务领取</li><li>租约心跳</li><li>执行状态</li><li>异常恢复</li>
          </ul>
          <button class="link-btn" data-goto="tasks">查看可领取任务 →</button>
        </div>
        ${orchestrationFeatureShowcase()}
      </article>

      <article class="editorial-feature">
        <div class="feature-copy">
          <div class="feature-index">04 / HUMAN-IN-THE-LOOP</div>
          <h3 class="feature-title">最终决定权，<em>始终在你手中。</em></h3>
          <p class="feature-description">代理可以提出问题、请求决策或发送知会。问题进入收件箱，答复回到原任务活动；人类通过任务状态流转确认完成，必要时重新打开继续处理。</p>
          <ul class="feature-points">
            <li>Question</li><li>Decision</li><li>收件箱答复</li><li>完成 / 重开</li>
          </ul>
          <button class="link-btn" data-goto="inbox">查看待处理请求 →</button>
        </div>
        ${decisionFeatureShowcase()}
      </article>
    </section>

    <section class="live-workspace" id="live-workspace">
      <div class="workspace-intro">
        <div>
          <div class="eyebrow">你的工作区 / LIVE WORKSPACE</div>
          <h2>今天，要推进什么？</h2>
          <p>这里显示真实的本地任务数据。创建目标，然后把清晰的下一步交给代理。</p>
        </div>
        <div class="workspace-tools">
          <select id="projectSelect" aria-label="选择项目">
            <option value="">全部项目</option>
            ${projectOptions}
          </select>
          <button class="btn primary" data-modal="task">＋ 新建任务</button>
        </div>
      </div>

      <div class="overview">
        <div class="metric">
          <div class="metric-label">全部任务</div>
          <div class="metric-number">${relevant.length}</div>
          <div class="metric-foot">当前可见范围</div>
        </div>
        <div class="metric">
          <div class="metric-label">进行中</div>
          <div class="metric-number blue">${count.in_progress || 0}</div>
          <div class="metric-foot">正在推进</div>
        </div>
        <div class="metric">
          <div class="metric-label">等待处理</div>
          <div class="metric-number amber">${count.waiting || 0}</div>
          <div class="metric-foot">等待输入或依赖</div>
        </div>
        <div class="metric">
          <div class="metric-label">待你回复</div>
          <div class="metric-number green">${state.inbox.length}</div>
          <div class="metric-foot">收件箱请求</div>
        </div>
      </div>

      <div class="cols">
        <section>
          <div class="panel workspace-panel">
            <div class="panel-head">
              <div>
                <div class="eyebrow">正在推进</div>
                <h2>进行中的工作</h2>
              </div>
              <button class="link-btn" data-goto="tasks">查看全部 →</button>
            </div>
            ${active.length
              ? `<div class="task-list">${active.slice(0, 4).map(taskRow).join("")}</div>`
              : `<div class="empty"><strong>现在没有进行中的任务</strong>创建一个目标，写清下一步与负责人。</div>`}
          </div>

          <div class="panel workspace-panel">
            <div class="panel-head">
              <div>
                <div class="eyebrow">最近更新</div>
                <h2>工作动态</h2>
              </div>
              <button class="link-btn" data-goto="activity">打开动态 →</button>
            </div>
            ${recent.length
              ? `<div class="task-list">${recent.map(taskRow).join("")}</div>`
              : `<div class="empty">还没有任务记录，创建第一项工作。</div>`}
          </div>
        </section>

        <aside>
          <div class="panel workspace-panel">
            <div class="panel-head">
              <div>
                <div class="eyebrow">项目</div>
                <h2>工作空间</h2>
              </div>
              <button class="small-btn" data-modal="project">＋ 新建</button>
            </div>
            <div class="project-list">
              <button class="project-item ${!state.project ? "active" : ""}" data-project="">
                <span><span class="project-prefix">全部项目</span><br><span class="project-title">所有可见工作</span></span>
                <span class="project-count">${state.tasks.length}</span>
              </button>
              ${state.projects.map((project) => `
                <button class="project-item ${state.project === project.prefix ? "active" : ""}" data-project="${esc(project.prefix)}">
                  <span><span class="project-prefix">${esc(project.prefix)}</span><br><span class="project-title">${esc(project.title)}</span></span>
                  <span class="project-count">${state.tasks.filter((task) => task.project_prefix === project.prefix).length}</span>
                </button>`).join("")}
            </div>
          </div>

          <div class="panel workspace-panel">
            <div class="panel-head">
              <div>
                <div class="eyebrow">需要你的决定</div>
                <h2>收件箱</h2>
              </div>
              <button class="link-btn" data-goto="inbox">查看 →</button>
            </div>
            ${state.inbox.length
              ? state.inbox.slice(0, 2).map((ask) => `
                <div class="inbox-item">
                  <h3>${ask.request_type === "decision" ? "决策请求" : ask.request_type === "fyi" ? "工作知会" : "代理提问"}</h3>
                  <p>${esc(ask.question)}</p>
                  <button class="small-btn" data-ask="${esc(ask.id)}">立即回复</button>
                </div>`).join("")
              : `<div class="empty"><strong>收件箱已清空</strong>新的问题与决策请求会出现在这里。</div>`}
          </div>
        </aside>
      </div>
    </section>`;
}

const HOME_VISIT_KEY = "minimap.workspace-visited.v1";

function hasVisitedWorkspace() {
  try {
    return localStorage.getItem(HOME_VISIT_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberWorkspaceVisit() {
  try {
    localStorage.setItem(HOME_VISIT_KEY, "1");
  } catch {
    // The cockpit still works for this session when storage is unavailable.
  }
}

function renderActiveAgent(task, index) {
  const leaseActive = leaseIsActive(task);
  const agent = agentDisplayName(task, `Worker ${index + 1}`);
  const heartbeat = relativeAgentTime(task.lease_heartbeat_at);
  return `
    <article class="active-agent-row">
      <div class="active-agent-avatar">
        ${pixelAvatar(["prism", "gauge", "herald"][index % 3])}
        <span class="agent-pulse ${leaseActive ? "" : "is-warning"}" aria-hidden="true"></span>
      </div>
      <div class="active-agent-main">
        <div class="active-agent-line">
          <strong>${esc(agent)}</strong>
          <span>${esc(task.ticket)}</span>
        </div>
        <button class="active-agent-task" data-task="${esc(task.ticket)}">${esc(task.title)}</button>
        <p>${esc(task.current_step || task.brief || "等待代理记录下一步")}</p>
      </div>
      <div class="active-agent-status">
        <span class="${leaseActive ? "is-live" : "is-warning"}">${leaseActive ? "运行中" : "租约待恢复"}</span>
        <small>心跳 ${heartbeat}</small>
        <small>${esc(task.branch || task.workspace || projectName(task.project_prefix))}</small>
      </div>
    </article>`;
}

function renderAttentionItem(item) {
  const isRequest = item.kind === "request";
  return `
    <article class="attention-entry">
      <div class="attention-entry-icon ${isRequest ? "is-request" : "is-blocked"}">
        ${isRequest ? "?" : "!"}
      </div>
      <div class="attention-entry-copy">
        <div class="attention-entry-meta">
          <span>${isRequest ? (item.type === "decision" ? "决策请求" : item.type === "fyi" ? "工作知会" : "Agent 提问") : "等待依赖"}</span>
          ${item.ticket ? `<code>${esc(item.ticket)}</code>` : ""}
        </div>
        <strong>${esc(item.title)}</strong>
        <p>${esc(item.detail)}</p>
      </div>
      <button class="small-btn" ${isRequest ? `data-ask="${esc(item.id)}"` : `data-task="${esc(item.ticket)}"`}>
        ${isRequest ? "回复" : "查看"}
      </button>
    </article>`;
}

function renderCockpit(relevant, count, active, recent) {
  const waiting = relevant.filter((task) => task.state === "waiting");
  const pendingRequests = state.inbox;
  const attentionCount = pendingRequests.length + waiting.length;
  const activeLeaseCount = active.filter(leaseIsActive).length;
  const attentionItems = [
    ...pendingRequests.map((ask) => ({
      kind: "request",
      id: ask.id,
      type: ask.request_type,
      ticket: ask.task,
      title: ask.request_type === "decision" ? "有一项决定等待你确认" : "Agent 正在等待你的回复",
      detail: ask.question
    })),
    ...waiting.map((task) => ({
      kind: "blocked",
      ticket: task.ticket,
      title: task.title,
      detail: task.blocked_by ? `任务依赖 ${task.blocked_by}` : (task.current_step || "等待外部输入")
    }))
  ].slice(0, 5);
  const headline = attentionCount
    ? `有 ${attentionCount} 项<em>需要你。</em>`
    : active.length
      ? "Agent 正在<em>推进工作。</em>"
      : "工作区<em>等待下一步。</em>";

  return `
    <section class="cockpit-shell" aria-label="Minimap Agent 驾驶舱">
      <header class="cockpit-head">
        <div class="cockpit-heading">
          <div class="hero-kicker">LIVE AGENT CONTROL ROOM · 本机工作区</div>
          <h1>${headline}</h1>
          <p>${attentionCount
            ? "先处理会阻断代理的请求，再确认正在运行的任务是否保持心跳。"
            : "当前没有需要人工处理的事项。检查 Agent 状态，或为下一项工作设定目标。"}</p>
        </div>
        <div class="cockpit-actions">
          ${attentionCount ? `<button class="btn primary" data-goto="inbox">处理待办 ${attentionCount}</button>` : ""}
          <button class="btn ${attentionCount ? "" : "primary"}" data-modal="task">＋ 新建任务</button>
          <button class="icon-btn" id="cockpitRefresh" title="刷新工作区">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16.5 6.5V3m0 0h-3.5m3.5 0-2.24 2.24A6 6 0 1 0 16 12"/></svg>
          </button>
        </div>
      </header>

      <div class="cockpit-signals">
        <article class="signal-card signal-card--attention">
          <div class="signal-label">需要你处理</div>
          <div class="signal-value">${attentionCount}</div>
          <div class="signal-foot">${pendingRequests.length} 个请求 · ${waiting.length} 项等待</div>
          <button class="signal-action" data-goto="${pendingRequests.length ? "inbox" : "tasks"}">${pendingRequests.length ? "打开收件箱 →" : "检查等待任务 →"}</button>
        </article>
        <article class="signal-card signal-card--agents">
          <div class="signal-label">Agent 运行中</div>
          <div class="signal-value">${active.length}</div>
          <div class="signal-foot">${activeLeaseCount} 个有效租约</div>
          <div class="signal-mini-row">
            <span class="${activeLeaseCount ? "agent-pulse" : ""}"></span>
            ${active.length ? "执行状态正在同步" : "当前没有执行中的 Worker"}
          </div>
        </article>
        <article class="signal-card signal-card--ready">
          <div class="signal-label">可领取任务</div>
          <div class="signal-value">${count.ready || 0}</div>
          <div class="signal-foot">等待 Worker 或人工开始</div>
          <button class="signal-action" data-goto="tasks">浏览任务 →</button>
        </article>
        <article class="signal-card signal-card--context">
          <div class="signal-label">可恢复上下文</div>
          <div class="signal-value">${count.waiting || 0}</div>
          <div class="signal-foot">等待、失败或依赖阻塞</div>
          <button class="signal-action" data-goto="activity">查看最新记录 →</button>
        </article>
      </div>

      <div class="cockpit-grid">
        <section class="cockpit-panel">
          <div class="cockpit-panel-head">
            <div>
              <div class="eyebrow">Agent activity</div>
              <h2>现在谁在工作</h2>
            </div>
            <span class="cockpit-live-label"><i></i>${active.length ? "LIVE" : "IDLE"}</span>
          </div>
          <div class="active-agent-list">
            ${active.length
              ? active.slice(0, 4).map(renderActiveAgent).join("")
              : `<div class="cockpit-idle">
                  ${pixelAvatar("gauge")}
                  <div>
                    <strong>执行队列现在为空</strong>
                    <p>${count.ready ? `有 ${count.ready} 项任务可以开始，Worker 尚未领取。` : "创建一项目标，Worker 才能领取并开始执行。"}</p>
                  </div>
                  <button class="small-btn" data-goto="tasks">${count.ready ? "查看可领取任务" : "创建任务"}</button>
                </div>`}
          </div>
        </section>

        <section class="cockpit-panel cockpit-panel--attention">
          <div class="cockpit-panel-head">
            <div>
              <div class="eyebrow">Needs you</div>
              <h2>需要你的决定</h2>
            </div>
            <button class="link-btn" data-goto="inbox">全部待办 →</button>
          </div>
          <div class="attention-list">
            ${attentionItems.length
              ? attentionItems.map(renderAttentionItem).join("")
              : `<div class="cockpit-clear">
                  <span>✓</span>
                  <div><strong>没有待处理事项</strong><p>Agent 可以继续工作，新的问题会进入收件箱。</p></div>
                </div>`}
          </div>
        </section>
      </div>

      <div class="cockpit-lower">
        <section class="cockpit-panel">
          <div class="cockpit-panel-head">
            <div>
              <div class="eyebrow">Recent work</div>
              <h2>最近任务</h2>
            </div>
            <button class="link-btn" data-goto="tasks">全部任务 →</button>
          </div>
          ${recent.length
            ? `<div class="task-list cockpit-task-list">${recent.map(taskRow).join("")}</div>`
            : `<div class="empty"><strong>还没有任务</strong>创建第一项工作，给 Agent 一个明确目标。</div>`}
        </section>
        <aside class="cockpit-panel">
          <div class="cockpit-panel-head">
            <div>
              <div class="eyebrow">Workspace</div>
              <h2>项目</h2>
            </div>
            <button class="small-btn" data-modal="project">＋ 新建</button>
          </div>
          <div class="project-list">
            ${state.projects.length
              ? state.projects.slice(0, 5).map((project) => `
                <button class="project-item ${state.project === project.prefix ? "active" : ""}" data-project="${esc(project.prefix)}">
                  <span><span class="project-prefix">${esc(project.prefix)}</span><br><span class="project-title">${esc(project.title)}</span></span>
                  <span class="project-count">${state.tasks.filter((task) => task.project_prefix === project.prefix).length}</span>
                </button>`).join("")
              : `<div class="empty">还没有项目。</div>`}
          </div>
          <div class="cockpit-footer-links">
            <button data-goto="stats">统计 →</button>
            <button data-goto="maintenance">项目管理 →</button>
          </div>
        </aside>
      </div>

      <details class="product-notes">
        <summary>
          <span>了解 Minimap 如何工作</span>
          <span>任务目标 · Context Pack · Worker 租约 · 人工决策</span>
        </summary>
        <div class="product-note-grid">
          <article><b>01</b><strong>明确目标</strong><p>任务保留负责人、下一步、状态与依赖。</p></article>
          <article><b>02</b><strong>持续交接</strong><p>Context Pack 恢复检查点和未决请求。</p></article>
          <article><b>03</b><strong>安全编排</strong><p>Worker 通过租约和心跳避免重复执行。</p></article>
          <article><b>04</b><strong>人类决策</strong><p>问题进入收件箱，关键状态由人确认。</p></article>
        </div>
        <button class="link-btn" data-show-story>查看完整产品介绍 →</button>
      </details>
    </section>`;
}

function renderEditorialHome() {
  const relevant = state.tasks.filter((task) => !state.project || task.project_prefix === state.project);
  const count = Object.fromEntries(
    ["ready", "in_progress", "waiting", "parked", "done", "closed"]
      .map((key) => [key, relevant.filter((task) => task.state === key).length])
  );
  const active = relevant.filter((task) => task.state === "in_progress");
  const recent = [...relevant].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 5);

  if (!state.homeMode) {
    state.homeMode = hasVisitedWorkspace() ? "cockpit" : "story";
    if (relevant.length) rememberWorkspaceVisit();
  }

  return state.homeMode === "story"
    ? renderEditorialFirstVisit()
    : renderCockpit(relevant, count, active, recent);
}

renderReports = renderEditorialHome;

setView = function editorialSetView(view) {
  const previousView = state.view;
  state.view = view;
  if (view === "reports" && previousView !== "reports" && state.tasks.length) {
    state.homeMode = "cockpit";
    rememberWorkspaceVisit();
  }
  document.body.dataset.view = view;
  document.querySelectorAll(".nav button").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  document.querySelectorAll(".nav-more").forEach((details) => {
    details.open = false;
  });
  const viewNames = {
    reports: "概览",
    tasks: "任务",
    activity: "动态",
    knowledge: "知识",
    stats: "统计",
    inbox: "收件箱",
    maintenance: "管理"
  };
  document.querySelector("#crumbView").textContent = viewNames[view] || view;
  document.title = view === "reports"
    ? "Minimap · 给编程代理一张清晰地图"
    : `${viewNames[view] || "工作区"} · Minimap`;
  render();
  window.scrollTo({ top: 0, behavior: "auto" });
};

document.body.dataset.view = state.view;

document.addEventListener("click", (event) => {
  if (event.target.closest("#cockpitRefresh")) {
    load();
    return;
  }

  if (event.target.closest("[data-show-story]")) {
    state.homeMode = "story";
    render();
    window.scrollTo({ top: 0, behavior: "auto" });
    return;
  }

  const homeLink = event.target.closest("[data-home]");
  if (homeLink) {
    event.preventDefault();
    setView("reports");
    return;
  }

  const scrollButton = event.target.closest("[data-scroll]");
  if (scrollButton) {
    document.querySelector(`#${scrollButton.dataset.scroll}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
});
