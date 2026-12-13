/* ============================================================
   Guys 工作台前端
   原则：内容优先，界面后退。所有「能力」都是真接口，不是摆设。
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ---------------------------- 基础工具 ---------------------------- */

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** 极简 Markdown：够读、绝对安全（先转义再拼标签） */
function md(text) {
  if (!text) return '';
  const segs = String(text).split(/```/);
  let out = '';
  segs.forEach((seg, i) => {
    if (i % 2 === 1) {
      const nl = seg.indexOf('\n');
      const code = nl > -1 ? seg.slice(nl + 1) : seg;
      out += `<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`;
      return;
    }
    out += mdBlock(seg);
  });
  return out;
}

function mdInline(line) {
  let s = esc(line);
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  s = s.replace(/(^|\s)(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
  return s;
}

function mdBlock(text) {
  const lines = text.split('\n');
  let out = '';
  let list = null;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out += `<p>${para.map(mdInline).join('<br />')}</p>`;
      para = [];
    }
  };
  const flushList = () => {
    if (list) {
      out += `<${list.tag}>${list.items.map((i) => `<li>${mdInline(i)}</li>`).join('')}</${list.tag}>`;
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (hMatch) {
      flushPara();
      flushList();
      const level = hMatch[1].length;
      out += `<h${level}>${mdInline(hMatch[2])}</h${level}>`;
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      flushPara();
      flushList();
      out += '<hr />';
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara();
      flushList();
      out += `<blockquote>${mdInline(quote[1])}</blockquote>`;
      continue;
    }
    const ul = /^[-*]\s+(.*)$/.exec(line);
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push((ul || ol)[1]);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return out;
}

const fmtTime = (ts) => {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const fmtRel = (ts) => {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
};

const fmtBytes = (n) => {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n ?? 0));

const STATE_LABEL = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待确认',
  blocked: '受阻',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const RISK_LABEL = { low: '低风险', medium: '中风险', high: '高风险', critical: '极高风险' };

/* ---------------------------- 状态 ---------------------------- */

const state = {
  status: {},
  flags: { thinking: false, research: false },
  nativeThinking: false,
  models: [],
  tasks: new Map(),
  traces: new Map(),
  approvals: new Map(),
  workers: new Map(),
  journal: [],
  selectedId: null,
  project: null,
  filter: 'all',
  view: 'detail',
  panelOpen: window.innerWidth > 980,
  panelTab: 'preview',
  attachments: [],
  editing: null,
  stream: new Map(),
  files: [],
  currentFile: null,
  fileText: null,
  fileEditing: false,
  theme: localStorage.getItem('guys.theme') || 'auto',
  sending: false,
};

let liveEl = null;
let liveTaskId = null;
let streamRaf = 0;

/* ---------------------------- 接口 ---------------------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(data?.error || data?.reason || `HTTP ${res.status}`);
  return data;
}

let toastTimer = 0;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

/* ---------------------------- 主题 ---------------------------- */

function applyTheme() {
  const pref = state.theme;
  const dark = pref === 'dark' || (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

/* ---------------------------- 数据同步 ---------------------------- */

function applySnapshot(d) {
  state.status = d.status ?? {};
  state.flags = d.flags ?? state.flags;
  state.nativeThinking = Boolean(d.status?.nativeThinking);
  state.tasks = new Map((d.tasks ?? []).map((t) => [t.id, t]));
  state.workers = new Map((d.workers ?? []).map((w) => [w.id, w]));
  state.approvals = new Map((d.approvals ?? []).map((a) => [a.id, a]));

  if (!state.selectedId && state.tasks.size) {
    const latest = [...state.tasks.values()].sort((a, b) => b.createdAt - a.createdAt)[0];
    void selectTask(latest.id);
  }
  renderAll();
}

function applyChange(change) {
  if (!change) return;
  if (change.kind === 'task') {
    const task = change.task;
    state.tasks.set(task.id, task);
    if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') {
      state.stream.delete(task.id);
    }
    renderSidebar();
    if (task.id === state.selectedId) {
      renderHead();
      scheduleStream();
      if (state.panelOpen) renderPanel();
    }
    return;
  }
  if (change.kind === 'trace') {
    const entry = change.entry;
    const list = state.traces.get(entry.taskId) ?? [];
    list.push(entry);
    if (list.length > 800) list.splice(0, list.length - 800);
    state.traces.set(entry.taskId, list);
    if (entry.taskId === state.selectedId) {
      scheduleStream();
      if (entry.kind === 'tool.result' || entry.kind === 'worker.report') scheduleFiles();
      if (state.panelOpen && (state.panelTab === 'detail' || state.panelTab === 'terminal')) renderPanel();
    }
    return;
  }
  if (change.kind === 'approval') {
    state.approvals.set(change.approval.id, change.approval);
    if (change.approval.taskId === state.selectedId) {
      scheduleStream();
      if (state.panelOpen) renderPanel();
    }
    return;
  }
  if (change.kind === 'worker') {
    state.workers.set(change.worker.id, change.worker);
  }
}

function onToken({ taskId, delta }) {
  const text = (state.stream.get(taskId) ?? '') + delta;
  state.stream.set(taskId, text);
  if (taskId !== state.selectedId) return;
  if (liveEl && liveTaskId === taskId) {
    liveEl.textContent = text;
    scrollIfNearBottom();
  } else {
    scheduleStream();
  }
}

function pushJournal(record) {
  state.journal.push(record);
  if (state.journal.length > 400) state.journal.splice(0, state.journal.length - 400);
  if (state.panelOpen && state.panelTab === 'journal') renderPanel();
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('snapshot', (e) => applySnapshot(JSON.parse(e.data)));
  es.addEventListener('change', (e) => applyChange(JSON.parse(e.data)));
  es.addEventListener('token', (e) => onToken(JSON.parse(e.data)));
  es.addEventListener('journal', (e) => pushJournal(JSON.parse(e.data)));
  es.onerror = () => {
    /* EventSource 会自己重连；这里只需要别把界面卡死 */
  };
}

/* ---------------------------- 任务选择 ---------------------------- */

async function selectTask(id, { scroll = 'top' } = {}) {
  state.selectedId = id;
  state.currentFile = null;
  state.fileText = null;
  state.fileEditing = false;
  state.files = [];
  liveEl = null;
  liveTaskId = null;

  renderSidebar();
  renderHead();
  renderStream(scroll);
  if (state.panelOpen) renderPanel();

  try {
    const d = await api(`/api/tasks/${id}`);
    state.tasks.set(d.task.id, d.task);
    state.traces.set(id, d.trace ?? []);
    for (const a of d.approvals ?? []) state.approvals.set(a.id, a);
    if (state.selectedId === id) {
      renderHead();
      renderStream('keep');
      void loadFiles();
      if (state.panelOpen) renderPanel();
    }
  } catch (err) {
    toast(`读取任务失败：${err.message}`);
  }
}

function newTask() {
  state.selectedId = null;
  state.editing = null;
  state.currentFile = null;
  liveEl = null;
  renderSidebar();
  renderHead();
  renderStream('top');
  if (state.panelOpen) renderPanel();
  $('#input').focus();
}

/* ---------------------------- 渲染：左栏 ---------------------------- */

function projectOf(task) {
  const key = task.origin?.threadKey ?? '';
  if (key.startsWith('gh:')) return key.split(':')[1] || 'GitHub';
  if (key.startsWith('web:') || key.startsWith('http:')) return '网页';
  if (key.startsWith('cli:')) return '终端';
  if (key.startsWith('feishu:')) return '飞书';
  if (key.startsWith('cron:')) return '定时';
  return key.split(':')[0] || '其他';
}

function renderSidebar() {
  const tasks = [...state.tasks.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  /* Projects：按任务来源派生，不额外造一套持久化模型 */
  const counts = new Map();
  for (const t of tasks) {
    const p = projectOf(t);
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const projects = $('#projects');
  projects.replaceChildren(
    h(
      'li',
      null,
      h(
        'button',
        { class: `side-item${state.project === null ? ' is-on' : ''}`, onclick: () => setProject(null) },
        h('span', { class: 'side-item-text', text: '全部' }),
        h('span', { class: 'side-item-meta', text: String(tasks.length) }),
      ),
    ),
    ...[...counts.entries()].map(([name, n]) =>
      h(
        'li',
        null,
        h(
          'button',
          { class: `side-item${state.project === name ? ' is-on' : ''}`, onclick: () => setProject(name) },
          h('span', { class: 'side-item-text', text: name }),
          h('span', { class: 'side-item-meta', text: String(n) }),
        ),
      ),
    ),
  );

  const filtered = tasks.filter((t) => {
    if (state.project && projectOf(t) !== state.project) return false;
    if (state.filter === 'active') return ['queued', 'running', 'waiting_approval', 'blocked'].includes(t.state);
    if (state.filter === 'done') return ['done', 'failed', 'cancelled'].includes(t.state);
    return true;
  });

  const sessions = $('#sessions');
  if (!filtered.length) {
    sessions.replaceChildren(h('li', { class: 'side-empty', text: '还没有任务' }));
  } else {
    sessions.replaceChildren(
      ...filtered.map((t) =>
        h(
          'li',
          null,
          h(
            'button',
            {
              class: `side-item${t.id === state.selectedId ? ' is-on' : ''}`,
              title: t.goal,
              onclick: () => void selectTask(t.id),
            },
            h('span', { class: `dot ${t.state}` }),
            h('span', { class: 'side-item-text', text: t.title }),
            h('span', { class: 'side-item-meta', text: fmtRel(t.updatedAt) }),
          ),
        ),
      ),
    );
  }

  const label = `${state.status.provider ?? '—'} · ${state.status.model ?? ''}`;
  $('#modelLabel').textContent = label;
  $('#btnModelInline').textContent = state.status.model ?? '—';
}

function setProject(name) {
  state.project = name;
  renderSidebar();
}

/* ---------------------------- 渲染：顶栏 ---------------------------- */

function renderHead() {
  const head = $('#head');
  const task = state.selectedId ? state.tasks.get(state.selectedId) : null;

  const tools = h('div', { class: 'head-tools' });

  if (task) {
    const ratio = Math.min(1, (task.usage?.tokens ?? 0) / Math.max(1, task.budget?.maxTokens ?? 1));
    tools.append(
      h(
        'div',
        { class: 'seg', role: 'tablist' },
        h('button', {
          class: `seg-btn${state.view === 'detail' ? ' is-on' : ''}`,
          text: '详细',
          onclick: () => setView('detail'),
        }),
        h('button', {
          class: `seg-btn${state.view === 'summary' ? ' is-on' : ''}`,
          text: '摘要',
          onclick: () => setView('summary'),
        }),
      ),
      h(
        'div',
        { class: 'meter', title: `上下文用量：${task.usage?.tokens ?? 0} / ${task.budget?.maxTokens ?? 0} tokens` },
        h(
          'div',
          { class: 'meter-bar' },
          h('div', {
            class: `meter-fill${ratio > 0.85 ? ' is-danger' : ratio > 0.6 ? ' is-warn' : ''}`,
            style: `width:${(ratio * 100).toFixed(1)}%`,
          }),
        ),
        h('span', { text: `${fmtTokens(task.usage?.tokens)} / ${fmtTokens(task.budget?.maxTokens)}` }),
      ),
    );
  }

  tools.append(
    h('button', {
      class: 'icon-btn',
      title: state.panelOpen ? '关闭面板（⌘\\）' : '打开面板（⌘\\）',
      onclick: () => togglePanel(),
      html: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/></svg>`,
    }),
  );

  const sideBtn = h('button', {
    class: 'icon-btn',
    title: '展开侧栏（⌘B）',
    onclick: () => toggleSidebar(),
    html: sideOpenIcon(),
  });

  if (!task) {
    head.replaceChildren(sideBtn, h('div', { class: 'head-title', text: '新任务' }), tools);
    return;
  }

  head.replaceChildren(
    sideBtn,
    h(
      'div',
      { class: 'head-title' },
      task.title,
      h('span', { class: 'head-sub', text: `${projectOf(task)} · ${STATE_LABEL[task.state] ?? task.state}` }),
    ),
    h('span', { class: `pill state-${task.state}`, text: STATE_LABEL[task.state] ?? task.state }),
    tools,
  );
}

function sideOpenIcon() {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg>`;
}

function setView(view) {
  state.view = view;
  renderHead();
  renderStream('keep');
}

/* ---------------------------- 渲染：对话流 ---------------------------- */

function scheduleStream() {
  if (streamRaf) return;
  streamRaf = requestAnimationFrame(() => {
    streamRaf = 0;
    renderStream('keep');
  });
}

function nearBottom() {
  const s = $('#stream');
  return s.scrollHeight - s.scrollTop - s.clientHeight < 120;
}

function scrollIfNearBottom() {
  const s = $('#stream');
  if (nearBottom()) s.scrollTop = s.scrollHeight;
}

function renderStream(scroll = 'keep') {
  const inner = $('#streamInner');
  const wasNear = nearBottom();
  liveEl = null;
  liveTaskId = null;

  const task = state.selectedId ? state.tasks.get(state.selectedId) : null;
  if (!task) {
    inner.replaceChildren(emptyState());
    return;
  }

  inner.replaceChildren(...buildBlocks(task));

  const s = $('#stream');
  if (scroll === 'top') s.scrollTop = 0;
  else if (scroll === 'bottom' || wasNear) s.scrollTop = s.scrollHeight;
}

function emptyState() {
  const suggests = [
    '看看工作区里有什么，再告诉我该从哪下手',
    '把这份需求拆成可执行的任务清单',
    '查一下这个报错到底是什么意思',
    '写一份项目说明，写完放到工作区',
  ];
  return h(
    'div',
    { class: 'empty' },
    h('h1', { text: '今天想做点什么？' }),
    h('p', { text: '把目标交给 Guys，它会自己拆解、动手，遇到高风险动作再来问你。' }),
    h(
      'div',
      { class: 'suggests' },
      suggests.map((text) =>
        h('button', {
          class: 'suggest',
          text,
          onclick: () => {
            const input = $('#input');
            input.value = text;
            autosize();
            input.focus();
          },
        }),
      ),
    ),
  );
}

const SUMMARY_KEEP = new Set(['agent.message', 'worker.report', 'approval.requested', 'approval.resolved']);

function buildBlocks(task) {
  const traces = state.traces.get(task.id) ?? [];
  const blocks = [userBlock(task)];
  let lastTool = null;

  for (const t of traces) {
    if (state.view === 'summary' && !SUMMARY_KEEP.has(t.kind)) continue;

    switch (t.kind) {
      case 'agent.thinking':
        if (!t.body) blocks.push(stepRow(t.title));
        else blocks.push(reasonBlock(t));
        break;
      case 'agent.message':
        if (t.body?.trim()) blocks.push(assistantBlock(t));
        break;
      case 'tool.call': {
        lastTool = toolBlock(t);
        blocks.push(lastTool);
        break;
      }
      case 'tool.result':
        if (lastTool && lastTool.dataset.name === t.title && !lastTool.dataset.filled) {
          lastTool.dataset.filled = '1';
          $('.tool-body', lastTool).textContent = t.body || '（无输出）';
        } else {
          blocks.push(standaloneResult(t));
        }
        break;
      case 'approval.requested':
        blocks.push(approvalBlock(t));
        break;
      case 'approval.resolved':
        blocks.push(note(t.title, t.body));
        break;
      case 'system':
        blocks.push(note(t.title, t.body));
        break;
      case 'worker.report':
        if (t.title !== '完成') blocks.push(assistantBlock(t, t.title));
        break;
      default:
        break;
    }
  }

  const live = state.stream.get(task.id);
  if (live) {
    const body = h('div', { class: 'prose streaming', text: live });
    liveEl = body;
    liveTaskId = task.id;
    blocks.push(h('section', { class: 'block' }, labelRow('Guys', '正在输出'), body));
  }

  if (task.result) blocks.push(conclusionBlock(task));
  else if (task.error) blocks.push(errorBlock(task));
  else if (task.state === 'waiting_approval') blocks.push(note('等待确认', '有动作需要你放行，见上方审批卡。'));
  else if (task.state === 'queued') blocks.push(note('排队中', '等一个空闲的执行体。'));

  return blocks;
}

function labelRow(name, sub) {
  return h(
    'div',
    { class: 'label-row' },
    h('span', { class: 'label-name', text: name }),
    sub ? h('span', { class: 'label-sep', text: '·' }) : null,
    sub ? h('span', { text: sub }) : null,
  );
}

function userBlock(task) {
  return h(
    'section',
    { class: 'block user' },
    labelRow('你', fmtTime(task.createdAt)),
    h('div', { class: 'prose', html: md(task.goal) }),
    task.attachments?.length ? chips(task.attachments) : null,
    h(
      'div',
      { class: 'actions' },
      actBtn('复制', () => copy(task.goal)),
      actBtn('编辑', () => startEdit(task)),
      actBtn('重新生成', () => void rerun(task.id)),
    ),
  );
}

function assistantBlock(t, title = 'Guys') {
  return h(
    'section',
    { class: 'block' },
    labelRow(title, fmtTime(t.at)),
    h('div', { class: 'prose', html: md(t.body) }),
    h('div', { class: 'actions' }, actBtn('复制', () => copy(t.body))),
  );
}

function stepRow(title) {
  return h('div', { class: 'step-row', text: title });
}

function note(title, body) {
  return h('p', { class: 'note' }, h('strong', { text: title }), body ? `　${body}` : '');
}

function reasonBlock(t) {
  return h(
    'section',
    { class: 'block' },
    h(
      'details',
      { class: 'reason' },
      h('summary', { text: t.title === '推理' ? '思考细节' : t.title }),
      h('div', { class: 'reason-body', text: t.body }),
    ),
  );
}

function toolBlock(t) {
  const body = h('div', { class: 'tool-body', hidden: true, text: '（等待结果…）' });
  const el = h(
    'div',
    { class: 'tool', dataset: { name: t.title } },
    h(
      'button',
      {
        class: 'tool-head',
        type: 'button',
        onclick: () => {
          const open = el.classList.toggle('is-open');
          body.hidden = !open;
        },
      },
      h('span', { class: 'tool-caret', text: '▸' }),
      h('span', { class: 'tool-name', text: t.title }),
      h('span', { class: 'tool-summary', text: t.body ?? '' }),
      t.data?.risk ? h('span', { class: `pill ${t.data.risk}`, text: RISK_LABEL[t.data.risk] ?? t.data.risk }) : null,
    ),
    body,
  );
  return el;
}

function standaloneResult(t) {
  const body = h('div', { class: 'tool-body', hidden: true, text: t.body || '（无输出）' });
  const el = h(
    'div',
    { class: 'tool', dataset: { name: t.title } },
    h(
      'button',
      {
        class: 'tool-head',
        type: 'button',
        onclick: () => {
          const open = el.classList.toggle('is-open');
          body.hidden = !open;
        },
      },
      h('span', { class: 'tool-caret', text: '▸' }),
      h('span', { class: 'tool-name', text: t.title }),
      h('span', { class: 'tool-summary', text: '结果' }),
    ),
    body,
  );
  return el;
}

function approvalBlock(t) {
  const id = t.data?.approvalId;
  const a = id ? state.approvals.get(id) : null;
  const pending = !a || a.state === 'pending';
  const risk = a?.action?.risk ?? t.data?.risk;

  const card = h(
    'div',
    { class: `approval${pending ? '' : ' is-resolved'}` },
    h(
      'div',
      { class: 'approval-head' },
      h('span', { class: `pill ${risk ?? 'medium'}`, text: RISK_LABEL[risk] ?? '需要确认' }),
      h('span', { text: pending ? '这个动作需要你确认' : a.state === 'approved' ? '已放行' : '已拒绝' }),
      a?.action?.tool ? h('span', { class: 'tool-name', text: a.action.tool }) : null,
    ),
    h('div', { class: 'approval-summary', text: a?.action?.summary ?? t.body ?? '' }),
    a?.decision?.reason ? h('p', { class: 'approval-reason', text: a.decision.reason }) : null,
    pending
      ? h(
          'div',
          { class: 'approval-actions' },
          h('button', { class: 'btn primary', text: '批准', onclick: () => void resolveApproval(id, 'approve') }),
          h('button', { class: 'btn', text: '拒绝', onclick: () => void resolveApproval(id, 'reject') }),
        )
      : null,
  );

  return h('section', { class: 'block' }, labelRow('Guys', '审批'), card);
}

function conclusionBlock(task) {
  const r = task.result;
  return h(
    'section',
    { class: 'block' },
    labelRow('Guys', '结论'),
    h(
      'div',
      { class: 'conclusion' },
      h('div', { class: 'prose', html: md(r.digest) }),
      r.artifacts?.length
        ? h(
            'div',
            { class: 'chips', style: 'margin-top:12px' },
            r.artifacts.map((a) =>
              h(
                'button',
                {
                  class: 'chip',
                  title: '在右侧面板查看',
                  onclick: () => {
                    state.panelTab = 'preview';
                    openPanel();
                    if (a.kind === 'file') void openFile(a.ref);
                  },
                },
                h('span', { class: 'chip-name', text: a.title || a.ref }),
              ),
            ),
          )
        : null,
      h(
        'div',
        { class: 'actions is-pinned' },
        actBtn('复制', () => copy(r.digest)),
        actBtn('有帮助', () => void feedback(task.id, 'up'), task.feedback === 'up'),
        actBtn('没帮助', () => void feedback(task.id, 'down'), task.feedback === 'down'),
        actBtn('重新运行', () => void rerun(task.id)),
        actBtn(state.view === 'detail' ? '收起思考细节' : '展开思考细节', () => toggleReasoning()),
      ),
    ),
  );
}

function errorBlock(task) {
  return h(
    'section',
    { class: 'block' },
    labelRow('Guys', '失败'),
    h(
      'div',
      { class: 'conclusion is-error' },
      h('div', { class: 'prose', html: md(task.error) }),
      h(
        'div',
        { class: 'actions is-pinned' },
        actBtn('重新运行', () => void rerun(task.id)),
        actBtn('复制', () => copy(task.error)),
      ),
    ),
  );
}

function actBtn(text, onclick, on = false) {
  return h('button', { class: `act${on ? ' is-on' : ''}`, text, onclick });
}

function chips(list) {
  return h(
    'div',
    { class: 'chips' },
    list.map((a) =>
      h(
        'span',
        { class: 'chip' },
        h('span', { class: 'chip-name', text: a.name }),
        h('span', { class: 'chip-size', text: fmtBytes(a.bytes) }),
      ),
    ),
  );
}

function toggleReasoning() {
  if (state.view === 'summary') {
    setView('detail');
    requestAnimationFrame(() => $$('details.reason').forEach((d) => (d.open = true)));
    return;
  }
  const all = $$('details.reason');
  const anyClosed = all.some((d) => !d.open);
  all.forEach((d) => (d.open = anyClosed));
}

/* ---------------------------- 动作 ---------------------------- */

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text ?? '');
    toast('已复制');
  } catch {
    toast('浏览器不允许复制');
  }
}

async function resolveApproval(id, action) {
  if (!id) return;
  try {
    await api(`/api/approvals/${id}`, { method: 'POST', body: { action } });
    toast(action === 'approve' ? '已放行' : '已拒绝');
  } catch (err) {
    toast(err.message);
  }
}

async function feedback(taskId, vote) {
  try {
    await api(`/api/tasks/${taskId}/feedback`, { method: 'POST', body: { vote } });
    const task = state.tasks.get(taskId);
    if (task) task.feedback = vote;
    renderStream('keep');
  } catch (err) {
    toast(err.message);
  }
}

async function rerun(taskId) {
  try {
    const d = await api(`/api/tasks/${taskId}/rerun`, { method: 'POST' });
    if (d.tasks?.length) {
      toast('已重新开一个任务');
      await selectTask(d.tasks[0].id);
    }
  } catch (err) {
    toast(err.message);
  }
}

function startEdit(task) {
  state.editing = { taskId: task.id, threadKey: task.origin?.threadKey ?? 'web:main' };
  const input = $('#input');
  input.value = task.goal;
  autosize();
  input.focus();
  renderComposerChips();
}

/* ---------------------------- 输入区 ---------------------------- */

function autosize() {
  const input = $('#input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(220, input.scrollHeight)}px`;
}

function renderComposerChips() {
  const box = $('#chips');
  const kids = [];

  if (state.editing) {
    kids.push(
      h(
        'div',
        { class: 'editing-banner', style: 'width:100%' },
        h('span', { text: '正在改写这条消息：发送后会作为一个新任务重跑' }),
        h('button', {
          class: 'chip-x',
          text: '×',
          title: '取消',
          onclick: () => {
            state.editing = null;
            $('#input').value = '';
            autosize();
            renderComposerChips();
          },
        }),
      ),
    );
  }

  for (const a of state.attachments) {
    kids.push(
      h(
        'span',
        { class: 'chip' },
        h('span', { class: 'chip-name', text: a.name }),
        h('span', { class: 'chip-size', text: fmtBytes(a.bytes) }),
        h('button', {
          class: 'chip-x',
          text: '×',
          title: '移除',
          onclick: () => {
            state.attachments = state.attachments.filter((x) => x.id !== a.id);
            renderComposerChips();
          },
        }),
      ),
    );
  }

  box.replaceChildren(...kids);
  box.hidden = kids.length === 0;
}

async function uploadFiles(files) {
  for (const file of files) {
    if (file.size > 4 * 1024 * 1024) {
      toast(`${file.name} 超过 4MB，先不传`);
      continue;
    }
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(new Error('读取失败'));
      reader.readAsDataURL(file);
    });
    try {
      const d = await api('/api/attachments', {
        method: 'POST',
        body: { name: file.name, content: base64, encoding: 'base64' },
      });
      state.attachments.push(d.attachment);
      renderComposerChips();
    } catch (err) {
      toast(`${file.name} 上传失败：${err.message}`);
    }
  }
}

async function send(text) {
  if (state.sending) return;
  state.sending = true;
  $('#btnSend').disabled = true;

  try {
    const editing = state.editing;
    const body = {
      text,
      channel: 'http',
      threadKey: editing ? `${editing.threadKey}:edit:${Date.now()}` : 'web:main',
      attachments: state.attachments.map((a) => a.id),
    };
    const d = await api('/api/tasks', { method: 'POST', body });
    state.attachments = [];
    state.editing = null;
    $('#input').value = '';
    autosize();
    renderComposerChips();
    if (d.tasks?.length) await selectTask(d.tasks[0].id, { scroll: 'top' });
  } catch (err) {
    toast(`发送失败：${err.message}`);
  } finally {
    state.sending = false;
    $('#btnSend').disabled = false;
  }
}

function setupComposer() {
  const form = $('#composer');
  const input = $('#input');

  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    void send(text);
  });

  $('#btnAttach').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => {
    const files = [...(e.target.files ?? [])];
    if (files.length) void uploadFiles(files);
    e.target.value = '';
  });

  /* 拖拽上传 */
  const veil = $('#dropVeil');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    depth += 1;
    veil.hidden = false;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) veil.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    veil.hidden = true;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) void uploadFiles(files);
  });

  /* 能力分区：扩展思考 / Research */
  $('#tglThinking').addEventListener('click', () => void setFlags({ thinking: !state.flags.thinking }));
  $('#tglResearch').addEventListener('click', () => void setFlags({ research: !state.flags.research }));

  /* 语音入口：浏览器不支持就藏起来，不做假按钮 */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voiceBtn = $('#btnVoice');
  if (SR) {
    voiceBtn.hidden = false;
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    let listening = false;
    voiceBtn.addEventListener('click', () => {
      if (listening) {
        rec.stop();
        return;
      }
      listening = true;
      voiceBtn.style.color = 'var(--accent)';
      rec.start();
    });
    rec.onresult = (e) => {
      const text = [...e.results].map((r) => r[0].transcript).join('');
      input.value = `${input.value}${input.value ? ' ' : ''}${text}`;
      autosize();
    };
    rec.onend = () => {
      listening = false;
      voiceBtn.style.color = '';
    };
    rec.onerror = () => {
      listening = false;
      voiceBtn.style.color = '';
    };
  }

  renderComposerChips();
}

async function setFlags(patch) {
  try {
    state.flags = await api('/api/flags', { method: 'POST', body: patch });
    renderFlags();
  } catch (err) {
    toast(err.message);
  }
}

function renderFlags() {
  const t = $('#tglThinking');
  const r = $('#tglResearch');
  t.setAttribute('aria-pressed', String(Boolean(state.flags.thinking)));
  r.setAttribute('aria-pressed', String(Boolean(state.flags.research)));
  t.classList.toggle('is-native', Boolean(state.nativeThinking));
  t.title = state.nativeThinking
    ? '扩展思考：当前模型原生支持，走真实 reasoning'
    : '扩展思考：当前模型不支持原生推理，会用提示词要求它先写理由';
}

/* ---------------------------- 右侧面板 ---------------------------- */

function openPanel() {
  state.panelOpen = true;
  $('#app').dataset.panel = 'open';
  renderPanel();
  void loadFiles();
}

function closePanel() {
  state.panelOpen = false;
  $('#app').dataset.panel = 'closed';
}

function togglePanel() {
  if (state.panelOpen) closePanel();
  else openPanel();
  renderHead();
}

function toggleSidebar() {
  const app = $('#app');
  app.dataset.sidebar = app.dataset.sidebar === 'open' ? 'closed' : 'open';
}

let filesTimer = 0;
function scheduleFiles() {
  clearTimeout(filesTimer);
  filesTimer = setTimeout(() => void loadFiles(), 500);
}

async function loadFiles() {
  const id = state.selectedId;
  if (!id) return;
  try {
    const d = await api(`/api/tasks/${id}/files`);
    if (state.selectedId !== id) return;
    state.files = d.files ?? [];
    if (state.panelOpen && state.panelTab === 'preview') renderPanel();
  } catch {
    /* 工作区还没建好时正常 */
  }
}

async function openFile(path) {
  const id = state.selectedId;
  if (!id) return;
  state.currentFile = path;
  state.fileEditing = false;
  state.fileText = null;
  renderPanel();

  try {
    const d = await api(`/api/files?taskId=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`);
    state.fileText = d;
    renderPanel();
  } catch (err) {
    state.fileText = { error: err.message };
    renderPanel();
  }
}

async function saveFile(path, content) {
  try {
    const d = await api('/api/files', { method: 'PUT', body: { taskId: state.selectedId, path, content } });
    if (d.state === 'done') {
      toast('已保存');
      state.fileEditing = false;
      await openFile(path);
    } else if (d.state === 'pending') {
      toast('这个写入需要你确认，审批卡已生成');
      state.fileEditing = false;
      renderPanel();
    } else {
      toast(d.reason ?? '被策略拒绝');
    }
  } catch (err) {
    toast(err.message);
  }
}

function renderPanel() {
  const body = $('#panelBody');
  $$('#panelTabs .tab').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === state.panelTab));

  const task = state.selectedId ? state.tasks.get(state.selectedId) : null;
  if (!task && state.panelTab !== 'journal') {
    body.replaceChildren(h('div', { class: 'panel-empty', text: '选一个任务，这里会显示它的产出、细节和日志。' }));
    return;
  }

  if (state.panelTab === 'preview') body.replaceChildren(...previewTab(task));
  else if (state.panelTab === 'detail') body.replaceChildren(...detailTab(task));
  else if (state.panelTab === 'terminal') body.replaceChildren(...terminalTab(task));
  else body.replaceChildren(...journalTab());
}

function previewTab(task) {
  const out = [];
  const files = state.files.filter((f) => !f.dir);

  out.push(
    h(
      'section',
      { class: 'panel-section' },
      h(
        'div',
        { class: 'side-title-row' },
        h('h3', { class: 'panel-title', text: 'Artifacts' }),
        h('button', { class: 'btn ghost small', text: '刷新', onclick: () => void loadFiles() }),
      ),
      files.length
        ? h(
            'div',
            { class: 'file-list' },
            files.map((f) =>
              h(
                'button',
                {
                  class: `file-row${state.currentFile === f.path ? ' is-on' : ''}`,
                  onclick: () => void openFile(f.path),
                },
                h('span', { class: 'path', text: f.path }),
                h('span', { class: 'size', text: fmtBytes(f.bytes) }),
              ),
            ),
          )
        : h('div', { class: 'panel-empty', text: '这个任务还没有产出文件。' }),
    ),
  );

  if (state.currentFile) out.push(viewer());

  return out;
}

function viewer() {
  const path = state.currentFile;
  const info = state.fileText;

  const head = h('div', { class: 'viewer-head' }, h('span', { class: 'path', text: path }));
  const box = h('div', { class: 'viewer' }, head);

  if (!info) {
    box.append(h('pre', { text: '读取中…' }));
    return box;
  }
  if (info.error) {
    box.append(h('pre', { text: `读取失败：${info.error}` }));
    return box;
  }
  if (info.tooLarge) {
    box.append(h('pre', { text: `文件 ${fmtBytes(info.bytes)}，太大不预览。` }));
    return box;
  }
  if (info.binary) {
    if (info.mime?.startsWith('image/')) {
      box.append(
        h('img', {
          src: `/api/files?taskId=${encodeURIComponent(state.selectedId)}&path=${encodeURIComponent(path)}&raw=1`,
          alt: path,
        }),
      );
    } else {
      box.append(h('pre', { text: `二进制文件（${fmtBytes(info.bytes)}），不预览。` }));
    }
    return box;
  }

  if (state.fileEditing) {
    const ta = h('textarea', { spellcheck: false });
    ta.value = info.text ?? '';
    head.append(
      h('button', { class: 'btn small primary', text: '保存', onclick: () => void saveFile(path, ta.value) }),
      h('button', {
        class: 'btn small ghost',
        text: '取消',
        onclick: () => {
          state.fileEditing = false;
          renderPanel();
        },
      }),
    );
    box.append(ta);
    return box;
  }

  head.append(
    h('button', {
      class: 'btn small ghost',
      text: '编辑',
      onclick: () => {
        state.fileEditing = true;
        renderPanel();
      },
    }),
  );
  box.append(h('pre', { text: info.text ?? '' }));
  return box;
}

function detailTab(task) {
  const traces = state.traces.get(task.id) ?? [];
  const folds = traces.filter((t) => t.title === '上下文压缩').length;
  const approvals = [...state.approvals.values()].filter((a) => a.taskId === task.id);
  const worker = task.workerId ? state.workers.get(task.workerId) : null;

  const tokenRatio = Math.min(1, (task.usage?.tokens ?? 0) / Math.max(1, task.budget?.maxTokens ?? 1));
  const stepRatio = Math.min(1, (task.usage?.steps ?? 0) / Math.max(1, task.budget?.maxSteps ?? 1));

  const bar = (label, used, max, ratio) =>
    h(
      'div',
      { class: 'bar-row' },
      h('div', { class: 'bar-row-head' }, h('span', { text: label }), h('span', { text: `${used} / ${max}` })),
      h(
        'div',
        { class: 'bar-track' },
        h('div', {
          class: `bar-fill${ratio > 0.85 ? ' is-danger' : ratio > 0.6 ? ' is-warn' : ''}`,
          style: `width:${(ratio * 100).toFixed(1)}%`,
        }),
      ),
    );

  return [
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: '上下文用量' }),
      bar('Tokens', fmtTokens(task.usage?.tokens), fmtTokens(task.budget?.maxTokens), tokenRatio),
      bar('步数', task.usage?.steps ?? 0, task.budget?.maxSteps ?? 0, stepRatio),
      h('p', { class: 'note', text: `上下文压缩 ${folds} 次（长对话自动折叠中间步骤，界面不打扰你）` }),
    ),
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: '任务' }),
      h(
        'dl',
        { class: 'kv' },
        h('dt', { text: 'ID' }),
        h('dd', { class: 'mono', text: task.id }),
        h('dt', { text: '状态' }),
        h('dd', { text: STATE_LABEL[task.state] ?? task.state }),
        h('dt', { text: '来源' }),
        h('dd', { class: 'mono', text: `${task.origin?.channel} · ${task.origin?.threadKey}` }),
        h('dt', { text: '执行体' }),
        h('dd', { text: worker ? worker.name : '—' }),
        h('dt', { text: '尝试' }),
        h('dd', { text: `${task.attempts} 次` }),
        h('dt', { text: '创建' }),
        h('dd', { text: `${fmtRel(task.createdAt)}（${fmtTime(task.createdAt)}）` }),
        h('dt', { text: '更新' }),
        h('dd', { text: fmtRel(task.updatedAt) }),
        h('dt', { text: '扩展思考' }),
        h('dd', {
          text: state.flags.thinking ? (state.nativeThinking ? '开（原生 reasoning）' : '开（提示词模式）') : '关',
        }),
        h('dt', { text: 'Research' }),
        h('dd', { text: state.flags.research ? '开' : '关' }),
      ),
    ),
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: `审批（${approvals.length}）` }),
      approvals.length
        ? h(
            'div',
            { class: 'file-list' },
            approvals.map((a) =>
              h(
                'div',
                { class: 'file-row' },
                h('span', { class: `pill ${a.action?.risk ?? 'medium'}`, text: RISK_LABEL[a.action?.risk] ?? '' }),
                h('span', { class: 'path', text: a.action?.summary ?? a.action?.tool ?? '' }),
                h('span', {
                  class: 'size',
                  text: a.state === 'pending' ? '待确认' : a.state === 'approved' ? '已放行' : '已拒绝',
                }),
              ),
            ),
          )
        : h('div', { class: 'panel-empty', text: '没有需要审批的动作。' }),
    ),
  ];
}

function terminalTab(task) {
  const traces = state.traces.get(task.id) ?? [];
  const entries = [];
  let pendingWorker = null;

  for (const t of traces) {
    if (t.kind === 'tool.call' && t.title === 'shell.run') {
      pendingWorker = { cmd: t.body ?? '', out: null };
      entries.push(pendingWorker);
      continue;
    }
    if (t.kind === 'tool.result' && t.title === 'shell.run' && pendingWorker && !pendingWorker.out) {
      pendingWorker.out = t.body;
      pendingWorker = null;
      continue;
    }
    if (t.kind === 'tool.result' && t.title.startsWith('$ ')) {
      entries.push({ cmd: t.title.slice(2), out: t.body, human: true });
    }
  }

  const pendingHuman = [...state.approvals.values()].filter(
    (a) => a.taskId === task.id && a.workerId === 'human' && a.state === 'pending',
  );

  const out = [
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: '命令记录' }),
      entries.length
        ? h(
            'div',
            { class: 'term-log' },
            entries.map((e) =>
              h(
                'div',
                { class: 'term-entry' },
                h('div', { class: 'term-cmd', text: `$ ${e.cmd}` }),
                h('pre', { class: 'term-out', text: e.out ?? '（执行中…）' }),
              ),
            ),
          )
        : h('div', { class: 'panel-empty', text: '还没有执行过命令。' }),
    ),
  ];

  if (pendingHuman.length) {
    out.push(
      h(
        'section',
        { class: 'panel-section' },
        h('h3', { class: 'panel-title', text: '等你确认' }),
        pendingHuman.map((a) => approvalCard(a)),
      ),
    );
  }

  const input = h('input', { placeholder: '在任务工作区里执行一条命令，回车运行', spellcheck: false });
  input.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const command = input.value.trim();
    if (!command) return;
    input.value = '';
    try {
      const d = await api(`/api/tasks/${task.id}/terminal`, { method: 'POST', body: { command } });
      if (d.state === 'pending') toast('需要你确认，见下方审批卡');
      else if (d.state === 'denied') toast(d.reason ?? '被策略拒绝');
    } catch (err) {
      toast(err.message);
    }
  });

  out.push(
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: '终端' }),
      h('div', { class: 'term-input' }, h('span', { text: '$' }), input),
      h('p', { class: 'note', text: '和执行体走同一套策略闸口：高风险命令会先问你。' }),
    ),
  );

  return out;
}

function approvalCard(a) {
  return h(
    'div',
    { class: 'approval', style: 'margin:8px 0' },
    h(
      'div',
      { class: 'approval-head' },
      h('span', { class: `pill ${a.action?.risk ?? 'medium'}`, text: RISK_LABEL[a.action?.risk] ?? '' }),
      h('span', { text: '这个动作需要你确认' }),
    ),
    h('div', { class: 'approval-summary', text: a.action?.summary ?? '' }),
    h(
      'div',
      { class: 'approval-actions' },
      h('button', { class: 'btn primary', text: '批准', onclick: () => void resolveApproval(a.id, 'approve') }),
      h('button', { class: 'btn', text: '拒绝', onclick: () => void resolveApproval(a.id, 'reject') }),
    ),
  );
}

function journalTab() {
  const rows = state.journal.slice(-200).reverse();
  return [
    h(
      'section',
      { class: 'panel-section' },
      h('h3', { class: 'panel-title', text: `事件日志（最新 ${rows.length} 条）` }),
      rows.length
        ? h(
            'div',
            { class: 'journal' },
            rows.map((r) =>
              h(
                'div',
                { class: 'jrow', title: JSON.stringify(r.data, null, 2) },
                h('span', { class: 'seq', text: `#${r.seq}` }),
                h('span', { class: 'type', text: r.type }),
                h('span', { class: 'data', text: JSON.stringify(r.data) }),
              ),
            ),
          )
        : h('div', { class: 'panel-empty', text: '日志还是空的。' }),
    ),
  ];
}

/* ---------------------------- 浮层 ---------------------------- */

function showPopover(anchor, content) {
  const pop = $('#popover');
  pop.replaceChildren(...content);
  pop.hidden = false;

  const rect = anchor.getBoundingClientRect();
  const width = 300;
  const left = Math.min(window.innerWidth - width - 12, Math.max(12, rect.left));
  const top = Math.min(window.innerHeight - pop.offsetHeight - 12, rect.bottom + 8);
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(12, top)}px`;
}

function hidePopover() {
  $('#popover').hidden = true;
}

async function openModelPopover(anchor) {
  try {
    const d = await api('/api/models');
    state.models = d.models ?? [];
  } catch (err) {
    toast(err.message);
    return;
  }

  const items = [
    h('div', { class: 'pop-title', text: '模型' }),
    ...state.models.map((m) =>
      h(
        'button',
        {
          class: `pop-item${m.provider === state.status.provider ? ' is-on' : ''}`,
          disabled: !m.available,
          onclick: async () => {
            try {
              const r = await api('/api/model', { method: 'POST', body: { provider: m.provider, model: m.model } });
              state.status.provider = r.current.provider;
              state.status.model = r.current.model;
              hidePopover();
              renderSidebar();
              renderHead();
              toast(`已切到 ${r.current.model}`);
              void refreshFlags();
            } catch (err) {
              toast(err.message);
            }
          },
        },
        h(
          'div',
          { class: 'pop-item-main' },
          h('div', { text: `${m.provider} · ${m.model}` }),
          h('div', {
            class: 'pop-item-sub',
            text: !m.available ? m.reason ?? '不可用' : m.thinking ? '原生支持扩展思考' : '扩展思考走提示词模式',
          }),
        ),
      ),
    ),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-field' }, h('p', { class: 'note', text: '没有 Key 的 provider 不会被悄悄降级成 mock。' })),
  ];

  showPopover(anchor, items);
}

async function refreshFlags() {
  try {
    const d = await api('/api/status');
    state.status = { ...state.status, ...d };
    state.flags = { thinking: d.thinking, research: d.research };
    state.nativeThinking = Boolean(d.nativeThinking);
    renderFlags();
    renderSidebar();
  } catch {
    /* 忽略 */
  }
}

async function openSettingsPopover(anchor) {
  let facts = [];
  try {
    facts = (await api('/api/memory')).facts ?? [];
  } catch {
    /* 忽略 */
  }

  const modeSelect = h(
    'select',
    {
      class: 'select',
      onchange: async (e) => {
        try {
          await api('/api/autonomy', { method: 'POST', body: { mode: e.target.value } });
          state.status.autonomy = e.target.value;
          toast(`自主性：${e.target.value}`);
        } catch (err) {
          toast(err.message);
        }
      },
    },
    ...['observe', 'supervised', 'autonomous', 'yolo'].map((m) =>
      h('option', { value: m, selected: state.status.autonomy === m, text: m }),
    ),
  );

  const themeSelect = h(
    'select',
    {
      class: 'select',
      onchange: (e) => {
        state.theme = e.target.value;
        localStorage.setItem('guys.theme', state.theme);
        applyTheme();
      },
    },
    ...[
      ['auto', '跟随系统'],
      ['light', '浅色'],
      ['dark', '深色'],
    ].map(([v, label]) => h('option', { value: v, selected: state.theme === v, text: label })),
  );

  const factInput = h('input', { class: 'text-input', placeholder: '记住一条事实，回车添加' });
  const factList = h('ul', { class: 'fact-list' });
  const drawFacts = () =>
    factList.replaceChildren(
      ...facts.map((f, i) =>
        h(
          'li',
          { class: 'fact' },
          h('span', { text: f }),
          h('button', {
            text: '×',
            title: '忘掉',
            onclick: () => {
              facts.splice(i, 1);
              drawFacts();
            },
          }),
        ),
      ),
    );
  factInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const fact = factInput.value.trim();
    if (!fact) return;
    try {
      const d = await api('/api/memory', { method: 'POST', body: { fact } });
      facts = d.facts ?? facts;
      factInput.value = '';
      drawFacts();
    } catch (err) {
      toast(err.message);
    }
  });
  drawFacts();

  showPopover(anchor, [
    h('div', { class: 'pop-title', text: '自主性' }),
    h(
      'div',
      { class: 'pop-field' },
      modeSelect,
      h('p', {
        class: 'note',
        text: 'observe 只读 · supervised 写要问 · autonomous 高危才问 · yolo 除禁令外全放行',
      }),
    ),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: '外观' }),
    h('div', { class: 'pop-field' }, themeSelect),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: '记忆' }),
    h('div', { class: 'pop-field' }, factInput, factList),
  ]);
}

/* ---------------------------- 启动 ---------------------------- */

function renderAll() {
  renderSidebar();
  renderHead();
  renderStream('keep');
  renderFlags();
  if (state.panelOpen) renderPanel();
}

function setupGlobal() {
  $('#btnCollapse').addEventListener('click', toggleSidebar);
  $('#btnNew').addEventListener('click', newTask);
  $('#btnPanelClose').addEventListener('click', () => {
    closePanel();
    renderHead();
  });
  $('#btnModel').addEventListener('click', (e) => void openModelPopover(e.currentTarget));
  $('#btnModelInline').addEventListener('click', (e) => void openModelPopover(e.currentTarget));
  $('#btnSettings').addEventListener('click', (e) => void openSettingsPopover(e.currentTarget));

  $$('#panelTabs .tab').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.panelTab = btn.dataset.tab;
      renderPanel();
      if (state.panelTab === 'preview') void loadFiles();
    }),
  );

  $$('#sessionFilter .seg-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      $$('#sessionFilter .seg-btn').forEach((b) => b.classList.toggle('is-on', b === btn));
      renderSidebar();
    }),
  );

  document.addEventListener('click', (e) => {
    const pop = $('#popover');
    if (pop.hidden) return;
    if (pop.contains(e.target) || e.target.closest?.('#btnModel, #btnModelInline, #btnSettings')) return;
    hidePopover();
  });

  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleSidebar();
    } else if (mod && e.key === '\\') {
      e.preventDefault();
      togglePanel();
      renderHead();
    } else if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      newTask();
    } else if (e.key === 'Escape') {
      hidePopover();
    }
  });

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
}

async function boot() {
  applyTheme();
  $('#app').dataset.panel = state.panelOpen ? 'open' : 'closed';
  setupGlobal();
  setupComposer();
  renderAll();

  connect();
  try {
    const [status, journal] = await Promise.all([api('/api/status'), api('/api/journal?limit=200')]);
    state.status = status;
    state.flags = { thinking: status.thinking, research: status.research };
    state.nativeThinking = Boolean(status.nativeThinking);
    state.journal = journal.records ?? [];
    renderFlags();
    renderSidebar();
    if (state.panelOpen) renderPanel();
  } catch {
    /* SSE 会兜底 */
  }
}

boot();
