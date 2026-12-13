/* ============================================================
   Guys 工作台前端：无框架，单一状态树 + rAF 批量渲染。
   ============================================================ */

const S = {
  status: {},
  tasks: new Map(),
  workers: new Map(),
  approvals: new Map(),
  trace: new Map(), // taskId -> TraceEntry[]
  streaming: new Map(), // taskId -> 累积的 token 文本
  messages: [], // 渠道回写的结论文本
  selected: null,
  scrollTopFor: null,
  expanded: new Set(),
  connected: false,
  memory: null,
  loaded: false,
};

const $ = (sel) => document.querySelector(sel);
const el = {
  app: $('#app'),
  activeList: $('#activeList'),
  doneList: $('#doneList'),
  activeCount: $('#activeCount'),
  doneCount: $('#doneCount'),
  thread: $('#thread'),
  inspector: $('#inspector'),
  input: $('#input'),
  send: $('#send'),
  connDot: $('#connDot'),
  connText: $('#connText'),
  crumbTitle: $('#crumbTitle'),
  crumbChannel: $('#crumbChannel'),
  pillModel: $('#pillModel'),
  pillStats: $('#pillStats'),
  autonomy: $('#autonomy'),
  hintAutonomy: $('#hintAutonomy'),
};

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function md(text) {
  let out = esc(text);
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/`([^`]+)`/g, '<code style="font-family:var(--mono);font-size:0.92em;background:var(--panel-2);padding:1px 4px;border-radius:4px">$1</code>');
  return out;
}

const CHANNEL_LABEL = { http: '网页', cli: '终端', github: 'GitHub', feishu: '飞书', cron: '定时', system: '系统' };

function ago(ts) {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 60_000) return `${Math.max(1, Math.floor(d / 1000))} 秒前`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
}

const STATE_LABEL = {
  queued: '排队',
  running: '执行中',
  waiting_approval: '待确认',
  blocked: '受阻',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

function num(n) {
  if (!n) return '0';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/* ------------------------------------------------------------------ */
/* 渲染调度                                                            */
/* ------------------------------------------------------------------ */

let pendingRender = false;
function schedule() {
  if (pendingRender) return;
  pendingRender = true;
  requestAnimationFrame(() => {
    pendingRender = false;
    render();
  });
}

function nearBottom(node) {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 120;
}

/* ------------------------------------------------------------------ */
/* 主渲染                                                              */
/* ------------------------------------------------------------------ */

function render() {
  renderSidebar();
  renderTopbar();
  renderThread();
  renderInspector();
}

function sortedTasks() {
  return [...S.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
}

function renderSidebar() {
  const all = sortedTasks();
  const active = all.filter((t) => !['done', 'failed', 'cancelled'].includes(t.state));
  const done = all.filter((t) => ['done', 'failed', 'cancelled'].includes(t.state)).slice(0, 30);

  el.activeCount.textContent = String(active.length);
  el.doneCount.textContent = String(done.length);

  el.activeList.innerHTML = active.length
    ? active.map(taskItemHtml).join('')
    : `<div class="empty-hint" style="padding:6px 9px">空闲中。丢一件事给它。</div>`;
  el.doneList.innerHTML = done.length ? done.map(taskItemHtml).join('') : '';

  for (const node of document.querySelectorAll('.task-item')) {
    node.addEventListener('click', () => {
      S.selected = node.dataset.id;
      S.scrollTopFor = S.selected;
      if (!S.trace.has(S.selected)) loadTask(S.selected);
      schedule();
    });
  }
}

function taskItemHtml(t) {
  const pendingApproval = [...S.approvals.values()].some((a) => a.taskId === t.id && a.state === 'pending');
  const label = pendingApproval ? '待确认' : STATE_LABEL[t.state] ?? t.state;
  return `<div class="task-item ${t.id === S.selected ? 'active' : ''}" data-id="${t.id}">
    <div class="dot ${pendingApproval ? 'waiting_approval' : t.state}"></div>
    <div class="ti-body">
      <div class="ti-title">${esc(t.title)}</div>
      <div class="ti-meta"><span>${label}</span><span>·</span><span>${ago(t.updatedAt)}</span></div>
    </div>
  </div>`;
}

function renderTopbar() {
  el.pillModel.textContent = `${S.status.provider ?? '—'} · ${(S.status.model ?? '').slice(0, 22)}`;
  const s = S.status;
  el.pillStats.textContent = `跑 ${s.running ?? 0} · 队 ${s.queued ?? 0} · 批 ${s.approvals ?? 0}`;

  const t = S.selected ? S.tasks.get(S.selected) : null;
  el.crumbTitle.textContent = t ? t.title : '所有任务';
  el.crumbChannel.textContent = t ? (CHANNEL_LABEL[t.origin.channel] ?? t.origin.channel) : '工作台';

  el.connDot.className = S.connected ? 'live' : 'dead';
  el.connText.textContent = S.connected ? '实时连接' : '已断开';

  if (S.status.autonomy) el.autonomy.value = S.status.autonomy;
  const map = {
    observe: '只读，不会改动任何文件',
    supervised: '每一次写入都会先问你',
    autonomous: '高风险动作会先来问你',
    yolo: '全自动，仅记录不打扰',
  };
  el.hintAutonomy.textContent = map[S.status.autonomy] ?? '';
}

/* ------------------------------------------------------------------ */
/* 线程区                                                              */
/* ------------------------------------------------------------------ */

function renderThread() {
  const stick = nearBottom(el.thread);
  const t = S.selected ? S.tasks.get(S.selected) : null;
  const fresh = t && S.scrollTopFor === t.id;

  el.thread.innerHTML = t ? taskThreadHtml(t) : homeHtml();
  bindThreadEvents();

  if (fresh) {
    el.thread.scrollTop = 0;
    S.scrollTopFor = null;
  } else if (stick) {
    el.thread.scrollTop = el.thread.scrollHeight;
  }
}

function homeHtml() {
  const s = S.status;
  return `<div class="wrap">
    <section class="hero">
      <h1>把一整件事交给它。</h1>
      <p>Guys 常驻在后台：接收来自网页、飞书、GitHub 的消息，拆成任务，派给多个执行体并行推进，遇到高危动作才回来找你。</p>
      <div class="hero-grid">
        ${heroCard('跑一次构建并修掉失败的测试', '一条指令，执行体自己读代码、改、再跑')}
        ${heroCard('把仓库的 issue 整理成周报', '可以挂定时任务，每天 9:30 自动跑')}
        ${heroCard('给这个模块补一版 README', '产出会落在任务工作区里，可追踪')}
        ${heroCard('盯住某个文件，变了就提醒我', 'watch 触发，不需要你守着')}
      </div>
      <div class="stat-row">
        <div class="stat"><b>${s.tasks ?? 0}</b><span>累计任务</span></div>
        <div class="stat"><b>${s.done ?? 0}</b><span>已完成</span></div>
        <div class="stat"><b>${s.workers ?? 0}</b><span>执行体</span></div>
        <div class="stat"><b>${s.concurrency ?? 0}</b><span>并发上限</span></div>
        <div class="stat"><b>${s.autonomy ?? '—'}</b><span>自主性</span></div>
      </div>
    </section>

    ${
      S.messages.length
        ? `<section style="margin-top:8px">
            <div class="ins-title">最近的结论</div>
            ${S.messages
              .slice(-6)
              .reverse()
              .map(
                (m) => `<div class="msg assistant">
                  <div class="avatar">G</div>
                  <div class="body"><div class="who">Guys · ${new Date(m.at).toLocaleTimeString()} · ${esc(m.threadKey)}</div>
                  <div class="text">${md(m.text)}</div></div>
                </div>`,
              )
              .join('')}
          </section>`
        : ''
    }
  </div>`;
}

function heroCard(title, sub) {
  return `<button class="hero-card" data-prompt="${esc(title)}">
    <strong>${esc(title)}</strong><span>${esc(sub)}</span>
  </button>`;
}

function taskThreadHtml(t) {
  const entries = S.trace.get(t.id) ?? [];
  const live = S.streaming.get(t.id) ?? '';

  return `<div class="wrap">
    <div class="msg user">
      <div class="avatar">你</div>
      <div class="body">
        <div class="who">${esc(t.origin.actor)} · ${esc(CHANNEL_LABEL[t.origin.channel] ?? t.origin.channel)} · ${new Date(t.createdAt).toLocaleString()}</div>
        <div class="text">${md(t.goal)}</div>
      </div>
    </div>

    <div class="task-card">
      <div class="tc-head">
        <h3>${esc(t.title)}</h3>
        <span class="st ${t.state}">${STATE_LABEL[t.state] ?? t.state}</span>
      </div>
      <div class="tc-body">
        ${entries.map(traceHtml).join('')}
        ${
          live
            ? `<div class="trace-row"><div class="tr-dot agent-message"></div><div class="tr-body">
                 <div class="tr-title"><b>正在输出</b></div>
                 <div class="tr-content caret">${md(live)}</div>
               </div></div>`
            : ''
        }
        ${t.state === 'failed' && t.error ? `<div class="trace-row"><div class="tr-dot failed"></div><div class="tr-body"><div class="tr-title"><b>失败</b></div><div class="tr-content">${esc(t.error)}</div></div></div>` : ''}
      </div>
    </div>
  </div>`;
}

function traceHtml(e) {
  if (e.kind === 'agent.thinking' && !e.body) return '';
  if (e.kind === 'agent.thinking') {
    return row(e.kind, '', `<span style="color:var(--muted)">${esc(e.title)}</span>`);
  }

  if (e.kind === 'tool.call') {
    const risk = (e.data && e.data.risk) || 'low';
    return row(
      'tool.call',
      `<b>${esc(e.title)}</b><span class="risk ${risk}">${risk}</span>`,
      `<div class="tr-content mono">${esc(e.body)}</div>`,
    );
  }

  if (e.kind === 'tool.result') {
    const long = (e.body ?? '').length > 600;
    const open = S.expanded.has(e.id) || !long;
    return row(
      'tool.result',
      `<span style="color:var(--muted)">${esc(e.title)} · 结果</span>`,
      `<div class="tr-content mono ${open ? '' : 'clamp'}">${esc(e.body || '（空）')}</div>` +
        (long ? `<button class="more" data-expand="${e.id}">${open ? '收起' : '展开全部'}</button>` : ''),
    );
  }

  if (e.kind === 'approval.requested') {
    const ap = e.data && e.data.approvalId ? S.approvals.get(e.data.approvalId) : null;
    if (ap && ap.state === 'pending') return `<div style="padding:8px 0">${approvalCardHtml(ap)}</div>`;
    return row('approval.requested', `<b>${esc(e.title)}</b>`, `<div class="tr-content">${esc(e.body)}</div>`);
  }

  if (e.kind === 'worker.report') {
    return `<div class="message-block" style="border-left:2px solid var(--ok);padding-left:12px;margin:10px 0">
      <div class="tr-title" style="color:var(--ok)"><b>${esc(e.title)}</b> · 结论</div>
      <div class="tr-content">${md(e.body)}</div>
    </div>`;
  }

  return row(e.kind, `<span style="color:var(--muted)">${esc(e.title)}</span>`, `<div class="tr-content">${md(e.body)}</div>`);
}

function row(kind, titleHtml, contentHtml) {
  return `<div class="trace-row">
    <div class="tr-dot ${kind.replace(/\./g, '-')}"></div>
    <div class="tr-body">
      <div class="tr-title">${titleHtml}</div>
      ${contentHtml}
    </div>
  </div>`;
}

function approvalCardHtml(a) {
  return `<div class="approval" data-approval="${a.id}">
    <div class="ap-head">⚠ 需要你点头 · ${esc(a.decision.risk)}</div>
    <div class="ap-action">${esc(a.action.summary)}</div>
    <div class="ap-why">${esc(a.decision.reason)}</div>
    <div class="ap-actions">
      <button class="btn primary" data-approve="${a.id}">允许</button>
      <button class="btn danger" data-reject="${a.id}">拒绝</button>
      <button class="btn" data-inspect="${a.taskId}">查看任务</button>
    </div>
  </div>`;
}

function bindThreadEvents() {
  el.thread.querySelectorAll('[data-prompt]').forEach((b) =>
    b.addEventListener('click', () => {
      el.input.value = b.dataset.prompt;
      el.input.focus();
      autoGrow();
    }),
  );

  el.thread.querySelectorAll('[data-expand]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.expand;
      if (S.expanded.has(id)) S.expanded.delete(id);
      else S.expanded.add(id);
      schedule();
    }),
  );

  el.thread.querySelectorAll('[data-approve]').forEach((b) =>
    b.addEventListener('click', () => resolveApproval(b.dataset.approve, 'approve', b)),
  );
  el.thread.querySelectorAll('[data-reject]').forEach((b) =>
    b.addEventListener('click', () => resolveApproval(b.dataset.reject, 'reject', b)),
  );
  el.thread.querySelectorAll('[data-inspect]').forEach((b) =>
    b.addEventListener('click', () => {
      S.selected = b.dataset.inspect;
      if (!S.trace.has(S.selected)) loadTask(S.selected);
      schedule();
    }),
  );
}

async function resolveApproval(id, action, btn) {
  btn.disabled = true;
  try {
    await api(`/api/approvals/${id}`, { method: 'POST', body: JSON.stringify({ action, by: 'web-user' }) });
  } catch (err) {
    btn.disabled = false;
    alert(`操作失败：${err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* 右栏                                                                */
/* ------------------------------------------------------------------ */

function renderInspector() {
  const t = S.selected ? S.tasks.get(S.selected) : null;
  const workers = [...S.workers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const pendingAll = [...S.approvals.values()].filter((a) => a.state === 'pending');

  el.inspector.innerHTML = `
    ${
      t
        ? `<div class="ins-block">
            <div class="ins-title">当前任务</div>
            <dl class="kv">
              <dt>状态</dt><dd>${STATE_LABEL[t.state] ?? t.state}</dd>
              <dt>执行体</dt><dd>${esc(workerName(t.workerId)) || '未分配'}</dd>
              <dt>步数</dt><dd>${t.usage?.steps ?? 0} / ${t.budget?.maxSteps ?? '—'}</dd>
              <dt>Token</dt><dd>${num(t.usage?.tokens ?? 0)}</dd>
              <dt>尝试</dt><dd>${t.attempts ?? 0} 次</dd>
              <dt>来源</dt><dd>${esc(CHANNEL_LABEL[t.origin.channel] ?? t.origin.channel)} · ${esc(t.origin.actor)}</dd>
              <dt>开始</dt><dd>${t.usage?.startedAt ? ago(t.usage.startedAt) : '—'}</dd>
            </dl>
            <div class="bar"><i style="width:${Math.min(100, ((t.usage?.steps ?? 0) / Math.max(1, t.budget?.maxSteps ?? 1)) * 100)}%"></i></div>
            <div class="ap-actions" style="margin-top:12px">
              ${['running', 'queued', 'waiting_approval', 'blocked'].includes(t.state) ? `<button class="btn" data-act="cancel">取消</button>` : ''}
              ${['failed', 'blocked'].includes(t.state) ? `<button class="btn" data-act="retry">重试</button>` : ''}
            </div>
          </div>`
        : `<div class="ins-block"><div class="ins-title">概览</div>
            <div class="empty-hint">选中左侧任一任务，这里会显示它的执行细节、产出与审批记录。</div>
          </div>`
    }

    ${
      t && t.result?.artifacts?.length
        ? `<div class="ins-block"><div class="ins-title">产出</div>
            ${t.result.artifacts.map((a) => `<div class="artifact"><span class="a-kind">${esc(a.kind)}</span><code>${esc(a.ref)}</code></div>`).join('')}
          </div>`
        : ''
    }

    <div class="ins-block">
      <div class="ins-title">待确认 <span class="badge">${pendingAll.length}</span></div>
      ${
        pendingAll.length
          ? pendingAll
              .map(
                (a) => `<div class="approval" style="margin:0 0 8px">
                  <div class="ap-head">⚠ ${esc(a.decision.risk)}</div>
                  <div class="ap-action" style="font-size:11px">${esc(a.action.summary)}</div>
                  <div class="ap-actions">
                    <button class="btn primary" style="padding:4px 10px" data-approve="${a.id}">允许</button>
                    <button class="btn danger" style="padding:4px 10px" data-reject="${a.id}">拒绝</button>
                  </div>
                </div>`,
              )
              .join('')
          : `<div class="empty-hint">没有卡住的动作。</div>`
      }
    </div>

    <div class="ins-block">
      <div class="ins-title">执行体 <span class="badge">${workers.filter((w) => w.state === 'busy').length}/${workers.length}</span></div>
      ${workers
        .map((w) => {
          const task = w.taskId ? S.tasks.get(w.taskId) : null;
          return `<div class="worker-row">
            <div class="dot ${w.state === 'busy' ? 'running' : 'done'}" style="margin-top:0"></div>
            <span class="w-name">${esc(w.name)}</span>
            <span class="w-task">${task ? esc(task.title) : '空闲'}</span>
            <span class="w-step">${w.state === 'busy' ? `第 ${w.step} 步` : ''}</span>
          </div>`;
        })
        .join('')}
    </div>

    <div class="ins-block">
      <div class="ins-title">长期记忆</div>
      <div id="memList" class="${S.memory === null || S.memory.length ? '' : 'empty-hint'}">${
        S.memory === null
          ? '加载中…'
          : S.memory.length
            ? S.memory.slice(-6).map((f) => `<div class="mem-item">${esc(f)}</div>`).join('')
            : '还没有记忆。任务结论确认后可以手动写入一条。'
      }</div>
    </div>
  `;

  el.inspector.querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', async () => {
      const act = b.dataset.act;
      b.disabled = true;
      try {
        await api(`/api/tasks/${t.id}/${act}`, { method: 'POST' });
        await loadTask(t.id);
      } catch (err) {
        alert(err.message);
      }
    }),
  );

  el.inspector.querySelectorAll('[data-approve]').forEach((b) =>
    b.addEventListener('click', () => resolveApproval(b.dataset.approve, 'approve', b)),
  );
  el.inspector.querySelectorAll('[data-reject]').forEach((b) =>
    b.addEventListener('click', () => resolveApproval(b.dataset.reject, 'reject', b)),
  );

  loadMemory();
}

function workerName(id) {
  const w = [...S.workers.values()].find((x) => x.id === id);
  return w ? w.name : '';
}

let memoryLoaded = 0;
async function loadMemory() {
  if (S.memory !== null && Date.now() - memoryLoaded < 15_000) return;
  try {
    const { facts } = await api('/api/memory');
    memoryLoaded = Date.now();
    S.memory = facts;
    schedule();
  } catch {
    S.memory = [];
  }
}

/* ------------------------------------------------------------------ */
/* 数据加载                                                            */
/* ------------------------------------------------------------------ */

async function loadTask(id) {
  try {
    const data = await api(`/api/tasks/${id}`);
    S.tasks.set(data.task.id, data.task);
    S.trace.set(id, data.trace ?? []);
    for (const a of data.approvals ?? []) S.approvals.set(a.id, a);
    S.streaming.delete(id);
    S.scrollTopFor = id;
    schedule();
  } catch (err) {
    console.error(err);
  }
}

async function bootstrap() {
  try {
    const [status, { tasks }, { workers }, { approvals }] = await Promise.all([
      api('/api/status'),
      api('/api/tasks'),
      api('/api/workers'),
      api('/api/approvals'),
    ]);
    S.status = status;
    for (const t of tasks) S.tasks.set(t.id, t);
    for (const w of workers) S.workers.set(w.id, w);
    for (const a of approvals) S.approvals.set(a.id, a);
    S.loaded = true;
    schedule();
  } catch (err) {
    console.error('bootstrap failed', err);
  }
}

/* ------------------------------------------------------------------ */
/* SSE                                                                 */
/* ------------------------------------------------------------------ */

function connect() {
  const es = new EventSource('/api/events');

  es.addEventListener('open', () => {
    S.connected = true;
    schedule();
  });

  es.addEventListener('snapshot', (ev) => {
    const data = JSON.parse(ev.data);
    S.status = data.status;
    S.tasks.clear();
    for (const t of data.tasks) S.tasks.set(t.id, t);
    S.workers.clear();
    for (const w of data.workers) S.workers.set(w.id, w);
    S.approvals.clear();
    for (const a of data.approvals) S.approvals.set(a.id, a);
    S.connected = true;
    if (!S.selected) {
      const first = [...S.tasks.values()].sort((a, b) => b.createdAt - a.createdAt)[0];
      if (first) {
        S.selected = first.id;
        loadTask(first.id);
      }
    }
    schedule();
  });

  es.addEventListener('change', (ev) => {
    const change = JSON.parse(ev.data);
    switch (change.kind) {
      case 'task': {
        S.tasks.set(change.task.id, change.task);
        if (!S.selected && S.loaded) {
          S.selected = change.task.id;
          loadTask(change.task.id);
        }
        if (['done', 'failed', 'cancelled'].includes(change.task.state)) {
          S.streaming.delete(change.task.id);
          if (change.task.id === S.selected) loadTask(change.task.id);
        }
        refreshStatus();
        break;
      }
      case 'worker':
        S.workers.set(change.worker.id, change.worker);
        break;
      case 'trace': {
        const list = S.trace.get(change.entry.taskId) ?? [];
        list.push(change.entry);
        S.trace.set(change.entry.taskId, list);
        if (change.entry.kind === 'agent.message') S.streaming.delete(change.entry.taskId);
        break;
      }
      case 'approval':
        S.approvals.set(change.approval.id, change.approval);
        if (change.approval.state !== 'pending' && change.approval.taskId === S.selected) {
          loadTask(change.approval.taskId);
        }
        break;
      default:
        break;
    }
    schedule();
  });

  es.addEventListener('token', (ev) => {
    const { taskId, delta } = JSON.parse(ev.data);
    const prev = S.streaming.get(taskId) ?? '';
    if (prev.length > 4000) return;
    S.streaming.set(taskId, prev + delta);
    schedule();
  });

  es.addEventListener('message', (ev) => {
    const data = JSON.parse(ev.data);
    S.messages.push(data);
    if (S.messages.length > 40) S.messages.shift();
    schedule();
  });

  es.addEventListener('error', () => {
    S.connected = false;
    schedule();
    es.close();
    setTimeout(connect, 2500);
  });
}

let statusTimer = null;
function refreshStatus() {
  if (statusTimer) return;
  statusTimer = setTimeout(async () => {
    statusTimer = null;
    try {
      S.status = await api('/api/status');
      schedule();
    } catch {
      /* ignore */
    }
  }, 800);
}

/* ------------------------------------------------------------------ */
/* 输入                                                                */
/* ------------------------------------------------------------------ */

function autoGrow() {
  el.input.style.height = 'auto';
  el.input.style.height = `${Math.min(200, el.input.scrollHeight)}px`;
}

async function send() {
  const text = el.input.value.trim();
  if (!text) return;
  el.input.value = '';
  autoGrow();
  el.send.disabled = true;

  try {
    const { tasks } = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ text }) });
    if (tasks && tasks[0]) {
      S.selected = tasks[0].id;
      await loadTask(tasks[0].id);
    }
  } catch (err) {
    el.input.value = text;
    alert(`提交失败：${err.message}`);
  } finally {
    el.send.disabled = false;
    el.input.focus();
  }
}

el.input.addEventListener('input', autoGrow);
el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
el.send.addEventListener('click', send);

$('#newTask').addEventListener('click', () => {
  S.selected = null;
  el.input.value = '';
  el.input.focus();
  schedule();
});

$('#themeToggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('guys-theme', next);
});

el.autonomy.addEventListener('change', async () => {
  try {
    await api('/api/autonomy', { method: 'POST', body: JSON.stringify({ mode: el.autonomy.value }) });
    S.status.autonomy = el.autonomy.value;
    schedule();
  } catch (err) {
    alert(err.message);
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    $('#newTask').click();
  }
  if (e.key === 'Escape') {
    el.input.blur();
  }
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

const savedTheme = localStorage.getItem('guys-theme');
if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);

bootstrap();
connect();
setInterval(() => {
  if (S.connected) schedule();
}, 30_000);
