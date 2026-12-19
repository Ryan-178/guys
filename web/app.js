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

const CLUSTER_LABEL = { running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消' };

/* ---------------------------- 状态 ---------------------------- */

const state = {
  status: {},
  flags: { thinking: false, research: false },
  nativeThinking: false,
  models: [],
  tasks: new Map(),
  traces: new Map(),
  loadedTraces: new Set(),
  approvals: new Map(),
  workers: new Map(),
  clusters: new Map(),
  /** 会话：一段可以持续追问的对话（多轮任务共享一个工作区） */
  conversations: new Map(),
  journal: [],
  /** 当前选中会话（侧栏高亮） */
  selectedConvId: null,
  /** 当前选中的那一轮任务（右栏文件/终端/详情都看它） */
  selectedId: null,
  /** 可选仓库列表（来自 /api/repos），选中项决定任务挂在哪个仓库上 */
  repos: [],
  repo: '',
  /** 待办：任务 id -> [{text,status}] */
  todos: new Map(),
  /** slash 命令（首次用到时拉一次） */
  commands: null,
  /** 工作区版本信息：任务 id -> {mount, snapshots, diff} */
  workspaceInfo: new Map(),
  filter: 'all',
  view: 'detail',
  // 默认收起：右栏是「用到了才出现」的辅助面，空态时不该先占掉 420px
  panelOpen: false,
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
  update: null,
  voice: { available: false, server: false, recording: false, provider: 'none' },
  optimize: { open: false, mode: 'balanced', loading: false, text: '', result: null },
};

let liveEl = null;
let liveTaskId = null;
let streamRaf = 0;

/* ---------------------------- 接口 ---------------------------- */

/** 非回环访问时 cookie 种不上，就靠链接里的 token：存一次，之后每个请求带上 */
function bearerToken() {
  try {
    const url = new URL(location.href);
    const fromUrl = url.searchParams.get('token');
    if (fromUrl) sessionStorage.setItem('guys-token', fromUrl);
    return sessionStorage.getItem('guys-token') ?? '';
  } catch {
    return '';
  }
}

async function api(path, opts = {}) {
  const token = bearerToken();
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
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
  state.status = { ...(d.status ?? {}) };
  state.status.connectionId = state.status.connection?.id;
  state.flags = d.flags ?? state.flags;
  state.nativeThinking = Boolean(d.status?.nativeThinking);
  state.tasks = new Map((d.tasks ?? []).map((t) => [t.id, t]));
  state.workers = new Map((d.workers ?? []).map((w) => [w.id, w]));
  state.approvals = new Map((d.approvals ?? []).map((a) => [a.id, a]));
  state.clusters = new Map((d.clusters ?? []).map((c) => [c.id, c]));
  state.conversations = new Map((d.conversations ?? []).map((c) => [c.id, c]));
  state.loadedTraces = new Set();

  if (!state.selectedId) {
    const latestConv = [...state.conversations.values()]
      .filter((c) => !c.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const latestTask = latestConv
      ? convTasks(latestConv.id).slice(-1)[0]
      : [...state.tasks.values()].sort((a, b) => b.createdAt - a.createdAt)[0];
    if (latestTask) void selectTask(latestTask.id);
  }
  renderAll();
  void maybeShowDatasetNotice();
}

function applyChange(change) {
  if (!change) return;
  if (change.kind === 'conversation') {
    const conv = change.conversation;
    if (change.deleted) {
      state.conversations.delete(conv.id);
      const gone = new Set(conv.turns ?? []);
      for (const [tid, t] of [...state.tasks]) {
        if (gone.has(tid) || t.conversationId === conv.id) {
          state.tasks.delete(tid);
          state.traces.delete(tid);
          state.stream.delete(tid);
          state.loadedTraces.delete(tid);
        }
      }
      if (state.selectedConvId === conv.id) {
        newTask();
        return;
      }
      renderSidebar();
      return;
    }
    state.conversations.set(conv.id, conv);
    renderSidebar();
    if (conv.id === state.selectedConvId) renderHead();
    return;
  }
  if (change.kind === 'task') {
    const task = change.task;
    state.tasks.set(task.id, task);
    if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') {
      state.stream.delete(task.id);
    }
    renderSidebar();
    if (isSelectedTask(task.id) || task.id === state.selectedId) {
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
    if (isSelectedTask(entry.taskId)) {
      scheduleStream();
      if (entry.kind === 'tool.result' || entry.kind === 'worker.report') scheduleFiles();
      if (state.panelOpen && (state.panelTab === 'detail' || state.panelTab === 'terminal')) renderPanel();
    }
    return;
  }
  if (change.kind === 'approval') {
    state.approvals.set(change.approval.id, change.approval);
    if (isSelectedTask(change.approval.taskId)) {
      scheduleStream();
      if (state.panelOpen) renderPanel();
    }
    return;
  }
  if (change.kind === 'cluster') {
    state.clusters.set(change.cluster.id, change.cluster);
    if (state.panelOpen && state.panelTab === 'cluster') renderPanel();
    const selected = state.selectedId ? state.tasks.get(state.selectedId) : null;
    if (selected?.cluster?.id === change.cluster.id) scheduleStream();
    return;
  }
  if (change.kind === 'worker') {
    state.workers.set(change.worker.id, change.worker);
  }
}

function onToken({ taskId, delta }) {
  const text = (state.stream.get(taskId) ?? '') + delta;
  state.stream.set(taskId, text);
  if (!isSelectedTask(taskId)) return;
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

/* ---------------------------- 会话与任务选择 ---------------------------- */

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_approval', 'blocked']);
const isActiveState = (st) => ACTIVE_STATES.has(st);

/** 一个会话里的所有轮次任务（按时间顺序） */
function convTasks(convId) {
  const conv = state.conversations.get(convId);
  const list = [];
  const seen = new Set();
  for (const tid of conv?.turns ?? []) {
    const t = state.tasks.get(tid);
    if (t && !seen.has(tid)) {
      list.push(t);
      seen.add(tid);
    }
  }
  for (const t of state.tasks.values()) {
    if (t.conversationId === convId && !seen.has(t.id)) {
      list.push(t);
      seen.add(t.id);
    }
  }
  return list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

function selectedConversation() {
  return state.selectedConvId ? state.conversations.get(state.selectedConvId) : null;
}

function isSelectedTask(taskId) {
  if (taskId === state.selectedId) return true;
  const t = state.tasks.get(taskId);
  return Boolean(t && state.selectedConvId && t.conversationId === state.selectedConvId);
}

/** 会话状态：有活跃轮次显示活跃状态，否则看最后一轮 */
function conversationState(tasks) {
  const active = tasks.find((t) => isActiveState(t.state));
  if (active) return active.state;
  return tasks.length ? tasks[tasks.length - 1].state : 'queued';
}

function conversationActive(convId) {
  return convTasks(convId).some((t) => isActiveState(t.state));
}

async function loadTaskDetail(id) {
  if (state.loadedTraces.has(id)) return;
  try {
    const d = await api(`/api/tasks/${id}`);
    state.tasks.set(d.task.id, d.task);
    state.traces.set(id, d.trace ?? []);
    state.loadedTraces.add(id);
    for (const a of d.approvals ?? []) state.approvals.set(a.id, a);
    if (isSelectedTask(id)) {
      renderHead();
      renderStream('keep');
      if (state.panelOpen) renderPanel();
    }
  } catch (err) {
    toast(`读取任务失败：${err.message}`);
  }
}

async function selectTask(id, { scroll = 'top' } = {}) {
  const task = state.tasks.get(id);
  state.selectedId = id;
  if (task?.conversationId && state.conversations.has(task.conversationId)) {
    state.selectedConvId = task.conversationId;
  }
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

  // 把同一会话里所有轮次的轨迹都拉下来，才能把多轮对话连起来看
  const turns = state.selectedConvId ? convTasks(state.selectedConvId) : [task].filter(Boolean);
  await Promise.all(turns.map((t) => loadTaskDetail(t.id)));
  if (state.selectedId === id) {
    renderHead();
    renderStream('keep');
    void loadFiles();
    if (state.panelOpen) renderPanel();
  }
}

/** 点侧栏里的一段对话：打开它的最新一轮（有正在跑的就看正在跑的） */
function selectConversation(convId) {
  const tasks = convTasks(convId);
  if (!tasks.length) return;
  const active = tasks.find((t) => isActiveState(t.state));
  const target = active ?? tasks[tasks.length - 1];
  void selectTask(target.id, { scroll: 'top' });
}

function newTask() {
  state.selectedId = null;
  state.selectedConvId = null;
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

/** 任务来自哪个入口（给详情/标题用；不再拿它造「Projects」假分组） */
function sourceLabel(task) {
  if (!task) return '';
  if (task.cluster) return `集群 · ${task.cluster.role}`;
  const ch = task.origin?.channel ?? '';
  return { http: '工作台', cli: '终端', feishu: '飞书', github: 'GitHub', cron: '定时', system: '系统' }[ch] ?? (ch || '工作台');
}

async function archiveConversation(convId, archived) {
  try {
    const d = await api(`/api/conversations/${encodeURIComponent(convId)}/archive`, {
      method: 'POST',
      body: { archived },
    });
    if (d.conversation) state.conversations.set(d.conversation.id, d.conversation);
    renderSidebar();
    toast(archived ? '已归档：对话保留下来，可在「已归档」里找到' : '已取消归档');
  } catch (err) {
    toast(`归档失败：${err.message}`);
  }
}

async function deleteConversationFlow(conv) {
  const ok = await confirmDialog({
    title: '永久删除这个对话？',
    body: `「${conv.title}」的所有轮次、工具记录和它独占的工作区文件都会被删掉，无法恢复。\n如果只是想收起来，可以选「归档对话」。`,
    confirmLabel: '永久删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/conversations/${encodeURIComponent(conv.id)}`, { method: 'DELETE' });
    toast('对话已永久删除');
  } catch (err) {
    toast(`删除失败：${err.message}`);
  }
}

function confirmDialog({ title, body, confirmLabel = '确定', danger = false }) {
  return new Promise((resolve) => {
    const close = (val) => {
      veil.remove();
      resolve(val);
    };
    const veil = h(
      'div',
      { class: 'dialog-veil', onclick: (e) => e.target === veil && close(false) },
      h(
        'div',
        { class: 'dialog dialog-sm', role: 'dialog', 'aria-modal': 'true' },
        h('div', { class: 'dialog-head' }, h('h2', { text: title })),
        h('div', { class: 'dialog-body' }, h('p', { class: 'confirm-text', text: body })),
        h(
          'div',
          { class: 'dialog-foot' },
          h('button', { type: 'button', class: 'btn ghost', text: '取消', onclick: () => close(false) }),
          h('button', {
            type: 'button',
            class: `btn ${danger ? 'danger' : 'primary'}`,
            text: confirmLabel,
            onclick: () => close(true),
          }),
        ),
      ),
    );
    document.body.append(veil);
    veil.querySelector('.btn.ghost')?.focus();
  });
}

function renderSidebar() {
  const convs = [...state.conversations.values()].filter((c) => {
    const tasks = convTasks(c.id);
    const active = tasks.some((t) => isActiveState(t.state));
    if (state.filter === 'archived') return Boolean(c.archived);
    if (c.archived) return false;
    if (state.filter === 'active') return active;
    if (state.filter === 'done') return !active;
    return true;
  });
  convs.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  const sessions = $('#sessions');
  if (!convs.length) {
    const text = state.filter === 'archived' ? '还没有归档的对话' : '还没有对话';
    sessions.replaceChildren(h('li', { class: 'side-empty', text }));
  } else {
    sessions.replaceChildren(
      ...convs.map((c) => {
        const tasks = convTasks(c.id);
        const st = conversationState(tasks);
        const hasCluster = tasks.some((t) => t.cluster);
        const lastGoal = tasks[tasks.length - 1]?.goal ?? c.title;
        return h(
          'li',
          { class: `side-conv${c.id === state.selectedConvId ? ' is-on' : ''}` },
          h(
            'button',
            {
              class: `side-item${c.id === state.selectedConvId ? ' is-on' : ''}`,
              title: lastGoal,
              onclick: () => selectConversation(c.id),
            },
            h('span', { class: `dot ${st}` }),
            hasCluster ? h('span', { class: 'cluster-mark', text: '簇' }) : null,
            h('span', { class: 'side-item-text', text: c.title }),
            tasks.length > 1 ? h('span', { class: 'turn-count', text: `${tasks.length}轮` }) : null,
            h('span', { class: 'side-item-meta', text: c.archived ? '已归档' : fmtRel(c.updatedAt) }),
          ),
          h(
            'div',
            { class: 'conv-actions' },
            h('button', {
              class: 'conv-act',
              title: c.archived ? '取消归档' : '归档对话（保留数据，用于后续优化）',
              text: c.archived ? '↩' : '▣',
              onclick: (e) => {
                e.stopPropagation();
                void archiveConversation(c.id, !c.archived);
              },
            }),
            h('button', {
              class: 'conv-act danger',
              title: '删除对话（永久删除，不可恢复）',
              text: '×',
              onclick: (e) => {
                e.stopPropagation();
                void deleteConversationFlow(c);
              },
            }),
          ),
        );
      }),
    );
  }

  // 没接任何模型时不说「mock」：那是内部夹具，不是给用户看的东西
  const unconnected = !state.status.connection && (state.status.provider === 'mock' || !state.status.provider);
  const label = unconnected
    ? '未连接模型 · 去连接页接入'
    : `${state.status.connection?.label ?? state.status.provider ?? '—'} · ${state.status.model ?? ''}`;
  $('#modelLabel').textContent = label;
  $('#btnModelInline').textContent = unconnected ? '未连接' : (state.status.model ?? '—');
  $('#btnModelInline').title = unconnected ? '切换模型（还没连接任何模型）' : `当前 ${state.status.model ?? ''} · 点击切换模型`;
}

/* ---------------------------- 渲染：顶栏 ---------------------------- */

function renderHead() {
  const head = $('#head');
  const selected = state.selectedId ? state.tasks.get(state.selectedId) : null;
  const conv = selectedConversation();
  const turns = conv ? convTasks(conv.id) : selected ? [selected] : [];
  // 仪表看正在跑的那一轮；都结束了就看选中的那一轮
  const task = turns.find((t) => t.state === 'running') ?? selected ?? turns[turns.length - 1] ?? null;

  const tools = h('div', { class: 'head-tools' });

  if (task) {
    const contextTokens = task.usage?.contextTokens ?? 0;
    const contextWindow = task.usage?.contextWindow ?? task.budget?.maxTokens ?? state.status.contextWindow ?? 0;
    const ratio = Math.min(1, contextTokens / Math.max(1, contextWindow));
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
        {
          class: 'meter',
          title: `上下文用量：${contextTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens（最近一次模型调用带进上下文的大小；窗口上限来自模型目录）`,
        },
        h(
          'div',
          { class: 'meter-bar' },
          h('div', {
            class: `meter-fill${ratio > 0.85 ? ' is-danger' : ratio > 0.6 ? ' is-warn' : ''}`,
            style: `width:${(ratio * 100).toFixed(1)}%`,
          }),
        ),
        h('span', { text: `${fmtTokens(contextTokens)} / ${fmtTokens(contextWindow)}` }),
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

  syncStopButton(conv?.id);

  if (!task) {
    head.replaceChildren(sideBtn, h('div', { class: 'head-title', text: '新对话' }), tools);
    return;
  }

  const st = conv ? conversationState(turns) : task.state;
  const count = conv && turns.length > 1 ? ` · 共 ${turns.length} 轮` : '';
  head.replaceChildren(
    sideBtn,
    h(
      'div',
      { class: 'head-title' },
      h('span', { class: 'head-name', text: conv?.title ?? task.title }),
      h('span', {
        class: 'head-sub',
        text: `${conv?.archived ? '已归档' : sourceLabel(task)} · ${STATE_LABEL[st] ?? st}${count}`,
      }),
    ),
    h('span', { class: `pill state-${st}`, text: STATE_LABEL[st] ?? st }),
    tools,
  );
}

/** 停止按钮：选中的对话里有活跃任务时才出现 */
function syncStopButton(convId = state.selectedConvId) {
  const btn = $('#btnStop');
  if (!btn) return;
  btn.hidden = !(convId && conversationActive(convId));
}

/** 停止当前对话里所有还在跑的任务（含集群成员） */
async function stopConversation() {
  const convId = state.selectedConvId;
  if (!convId) return;
  const active = convTasks(convId).filter((t) => isActiveState(t.state));
  if (!active.length) return;
  let stopped = 0;
  for (const t of active) {
    try {
      await api(`/api/tasks/${encodeURIComponent(t.id)}/cancel`, { method: 'POST', body: {} });
      stopped += 1;
    } catch (err) {
      toast(`停止失败：${err.message}`);
    }
  }
  if (stopped) toast(`已停止 ${stopped} 个正在跑的任务`);
  syncStopButton();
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
  const conv = selectedConversation();
  const turns = conv ? convTasks(conv.id) : task ? [task] : [];
  // 空态时把「招呼 + 输入框」当成一整块垂直居中，而不是顶在上方留一大片白
  $('#app').dataset.empty = turns.length ? '' : '1';
  if (!turns.length) {
    inner.replaceChildren(emptyState());
    return;
  }

  // 集群对话里每个执行体是一张独立对话 + 集群卡，点卡片切换；普通对话把所有轮次按顺序连起来
  const isClusterConv = turns.some((t) => t.cluster);
  if (isClusterConv) {
    inner.replaceChildren(...buildBlocks(task ?? turns[0]));
  } else {
    const els = [];
    turns.forEach((t, i) => {
      if (i > 0) els.push(h('div', { class: 'turn-rule', text: i === 1 ? '继续追问' : `第 ${i + 1} 轮` }));
      els.push(...buildBlocks(t));
    });
    inner.replaceChildren(...els);
  }

  const s = $('#stream');
  if (scroll === 'top') s.scrollTop = 0;
  else if (scroll === 'bottom' || wasNear) s.scrollTop = s.scrollHeight;
}

function emptyState() {
  const suggests = [
    '先看看工作区里有什么',
    '把需求拆成任务清单',
    '这个报错是什么意思',
    '写份项目说明',
  ];
  return h(
    'div',
    { class: 'empty' },
    h('img', { class: 'empty-mark', src: '/icon.svg', alt: '', width: 44, height: 44 }),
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

  if (task.cluster) blocks.push(clusterBlock(task));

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

  if (task.result) {
    // 收尾那条 agent.message 和 result.digest 常常是同一段话：正文只留一份，
    // 结论卡退化成「产物 + 反馈」的工具条，否则整段回答会在屏幕上出现两次
    const lastMsg = [...traces].reverse().find((t) => t.kind === 'agent.message' && t.body?.trim());
    const dup = !!lastMsg && squashed(lastMsg.body) === squashed(task.result.digest);
    const block = conclusionBlock(task, { prose: !dup });
    if (block) blocks.push(block);
  } else if (task.error) blocks.push(errorBlock(task));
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

/** 集群里每个执行体一行，点一下就切到它的对话 */
function clusterRows(cluster) {
  if (!cluster) return [];
  const list = cluster.members.map((m) => ({ id: m.taskId, role: m.role }));
  if (cluster.leadTaskId) list.push({ id: cluster.leadTaskId, role: '汇总' });
  return list.map((x) => ({ ...x, task: state.tasks.get(x.id) }));
}

function clusterBlock(task) {
  const cluster = task.cluster ? state.clusters.get(task.cluster.id) : null;
  const rows = clusterRows(cluster);

  return h(
    'section',
    { class: 'block cluster-block' },
    labelRow(
      '集群',
      cluster ? `${cluster.title} · ${CLUSTER_LABEL[cluster.state] ?? cluster.state} · ${rows.length} 个执行体` : '加载中…',
    ),
    h(
      'div',
      { class: 'cluster-grid' },
      rows.map((r) =>
        h(
          'button',
          {
            class: `cluster-card${r.task?.id === task.id ? ' is-on' : ''}`,
            title: r.task?.goal ?? '',
            onclick: () => (r.task ? void selectTask(r.task.id) : undefined),
          },
          h('span', { class: `dot ${r.task?.state ?? 'queued'}` }),
          h('span', { class: 'cluster-role', text: r.role }),
          h('span', { class: 'cluster-state', text: STATE_LABEL[r.task?.state] ?? '—' }),
          h('span', { class: 'cluster-tokens', text: r.task?.usage?.tokens ? fmtTokens(r.task.usage.tokens) : '' }),
        ),
      ),
    ),
    cluster?.note ? h('p', { class: 'note warn', text: cluster.note }) : null,
    h('p', { class: 'note', text: '同一个目标、共享一块工作区；汇总者读完同伴的产出再交付。' }),
  );
}

function assistantBlock(t, title = 'Guys') {
  return h(
    'section',
    { class: 'block assistant' },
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

let noticeVeil = null;
function showNotice(title, text) {
  if (noticeVeil) noticeVeil.remove();
  const veil = h('div', { class: 'dialog-veil' });
  const close = () => {
    veil.remove();
    if (noticeVeil === veil) noticeVeil = null;
  };
  const dialog = h(
    'div',
    { class: 'dialog notice-dialog', role: 'dialog', 'aria-modal': 'true' },
    h(
      'div',
      { class: 'dialog-head' },
      h('h2', { text: title || '提示' }),
      h('button', { class: 'btn', text: '×', title: '关闭', onclick: close }),
    ),
    h('div', { class: 'dialog-body notice-body' }, h('div', { class: 'prose', html: md(text || '') })),
    h('div', { class: 'dialog-foot' }, h('button', { class: 'btn primary', text: '知道了', onclick: close })),
  );
  veil.append(dialog);
  veil.addEventListener('click', (e) => {
    if (e.target === veil) close();
  });
  document.body.append(veil);
  noticeVeil = veil;
}

/** 计划审批 / 向用户提问 / 普通确认三种审批卡的统一渲染 */
function buildApprovalCard(a, { pending = true, fallbackSummary = '', fallbackRisk = 'medium', fallbackReason = '' } = {}) {
  const risk = a?.action?.risk ?? fallbackRisk;
  const tool = a?.action?.tool ?? '';
  const args = a?.action?.args ?? {};
  const isPlan = tool === 'plan.exit';
  const isAsk = tool === 'ask.user';
  const card = h('div', { class: `approval${pending ? '' : ' is-resolved'}${isPlan ? ' approval-plan' : ''}${isAsk ? ' approval-ask' : ''}` });
  let statusText = pending
    ? isPlan
      ? '请审阅实施计划'
      : isAsk
        ? '请回答下面的问题'
        : '这个动作需要你确认'
    : a?.state === 'approved'
      ? isPlan
        ? '已批准计划'
        : isAsk
          ? '已回答'
          : '已放行'
      : isPlan
        ? '已驳回计划'
        : isAsk
          ? '已跳过'
          : '已拒绝';
  card.append(
    h(
      'div',
      { class: 'approval-head' },
      h('span', { class: `pill ${risk}`, text: RISK_LABEL[risk] ?? '需要确认' }),
      h('span', { text: statusText }),
      tool ? h('span', { class: 'tool-name', text: isPlan ? '计划审批' : isAsk ? '向用户提问' : tool }) : null,
    ),
  );
  const reason = a?.decision?.reason ?? fallbackReason;
  if (reason && !isPlan && !isAsk) card.append(h('p', { class: 'approval-reason', text: reason }));

  if (isPlan) {
    const plan = String(args.plan ?? '');
    card.append(
      h(
        'div',
        { class: 'plan-box' },
        h('div', { class: 'plan-title', text: '实施计划' }),
        h('div', { class: 'prose plan-prose', html: md(plan || '（计划内容为空）') }),
      ),
    );
    if (pending) {
      const note = h('textarea', { class: 'approval-note', rows: 2, placeholder: '拒绝时填写修改意见（批准可留空）' });
      card.append(note);
      card.append(
        h(
          'div',
          { class: 'approval-actions' },
          h('button', { class: 'btn primary', text: '批准并执行', onclick: () => void resolveApproval(a.id, 'approve', '') }),
          h('button', { class: 'btn', text: '驳回计划', onclick: () => void resolveApproval(a.id, 'reject', note.value.trim()) }),
        ),
      );
    }
  } else if (isAsk) {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const selected = questions.map(() => new Set());
    const customInputs = [];
    questions.forEach((q, qi) => {
      const box = h('div', { class: 'ask-q' });
      const title = h('div', { class: 'ask-title' });
      if (q.header) title.append(h('span', { class: 'ask-tag', text: q.header }));
      title.append(h('span', { text: q.question }));
      if (q.multiSelect) title.append(h('span', { class: 'ask-multi', text: '可多选' }));
      box.append(title);
      const opts = h('div', { class: 'ask-opts' });
      (q.options ?? []).forEach((o, oi) => {
        const btn = h(
          'button',
          { type: 'button', class: 'ask-opt', title: o.description || '' },
          h('span', { class: 'ask-opt-label', text: o.label }),
          o.description ? h('span', { class: 'ask-opt-desc', text: o.description }) : null,
        );
        if (pending) {
          btn.addEventListener('click', () => {
            if (q.multiSelect) {
              if (selected[qi].has(oi)) selected[qi].delete(oi);
              else selected[qi].add(oi);
            } else {
              if (selected[qi].has(oi)) selected[qi].clear();
              else {
                selected[qi].clear();
                selected[qi].add(oi);
              }
            }
            [...opts.children].forEach((c, ci) => c.classList?.toggle('is-selected', selected[qi].has(ci)));
          });
        }
        opts.append(btn);
      });
      box.append(opts);
      if (pending) {
        const custom = h('input', { class: 'ask-custom', placeholder: '其他 / 补充回答（可选）' });
        customInputs[qi] = custom;
        box.append(custom);
      }
      card.append(box);
    });
    if (pending) {
      card.append(
        h(
          'div',
          { class: 'approval-actions' },
          h('button', {
            class: 'btn primary',
            text: '提交回答',
            onclick: () => {
              const lines = [];
              questions.forEach((q, qi) => {
                const picks = [...selected[qi]].map((oi) => q.options?.[oi]?.label).filter(Boolean);
                const extra = (customInputs[qi]?.value ?? '').trim();
                if (picks.length || extra) {
                  lines.push(`${qi + 1}. ${q.question}\n回答：${[picks.join('、'), extra].filter(Boolean).join('；')}`);
                }
              });
              void resolveApproval(a.id, 'approve', lines.join('\n\n'));
            },
          }),
          h('button', { class: 'btn', text: '跳过', onclick: () => void resolveApproval(a.id, 'reject', '') }),
        ),
      );
    }
  } else {
    card.append(h('div', { class: 'approval-summary', text: a?.action?.summary ?? fallbackSummary }));
    if (pending) {
      const remember = h('input', { type: 'checkbox' });
      const note = h('textarea', { class: 'approval-note', rows: 2, placeholder: '给模型的说明（可选，拒绝时尤其有用）' });
      card.append(
        h('label', { class: 'remember-row' }, remember, h('span', { text: '记住此类操作，之后自动允许（可在 /permissions 管理）' })),
      );
      card.append(note);
      card.append(
        h(
          'div',
          { class: 'approval-actions' },
          h('button', {
            class: 'btn primary',
            text: '批准',
            onclick: () => void resolveApproval(a.id, 'approve', note.value.trim(), remember.checked),
          }),
          h('button', { class: 'btn', text: '拒绝', onclick: () => void resolveApproval(a.id, 'reject', note.value.trim()) }),
        ),
      );
    }
  }
  if (!pending && a?.note) card.append(h('div', { class: 'approval-reason', text: `备注：${a.note}` }));
  return card;
}

function approvalBlock(t) {
  const id = t.data?.approvalId;
  const a = id ? state.approvals.get(id) : null;
  const pending = !a || a.state === 'pending';
  const tool = a?.action?.tool ?? t.data?.tool;
  const label = tool === 'plan.exit' ? '计划审批' : tool === 'ask.user' ? '提问' : '审批';
  const card = a
    ? buildApprovalCard(a, { pending, fallbackSummary: t.body ?? '', fallbackRisk: t.data?.risk, fallbackReason: '' })
    : h(
        'div',
        { class: 'approval' },
        h('div', { class: 'approval-head' }, h('span', { class: `pill ${t.data?.risk ?? 'medium'}`, text: RISK_LABEL[t.data?.risk] ?? '需要确认' })),
        h('div', { class: 'approval-summary', text: t.body || '等待审批详情…' }),
      );
  return h('section', { class: 'block' }, labelRow('Guys', label), card);
}

function squashed(s) {
  return String(s ?? '').replace(/\s+/g, '');
}

function conclusionBlock(task, { prose = true } = {}) {
  const r = task.result;
  const hasArtifacts = !!r.artifacts?.length;
  if (!prose && !hasArtifacts) return null;
  return h(
    'section',
    { class: 'block' },
    labelRow('Guys', prose ? '结论' : '产物'),
    h(
      'div',
      { class: prose ? 'conclusion' : 'conclusion is-compact' },
      prose ? h('div', { class: 'prose', html: md(r.digest) }) : null,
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

async function resolveApproval(id, action, note = '', remember = false) {
  if (!id) return;
  try {
    const d = await api(`/api/approvals/${id}`, {
      method: 'POST',
      body: { action, ...(note ? { note } : {}), ...(remember ? { remember: true } : {}) },
    });
    if (action === 'approve') {
      toast(d.remembered ? `已放行，并记住规则：${d.remembered}` : note ? '已提交' : '已放行');
    } else {
      toast(note ? '已驳回' : '已拒绝');
    }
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

  // 仓库选择：选中的仓库会被挂进任务工作区（git worktree 出独立分支）
  const repos = state.repos ?? [];
  if (repos.length) {
    const options = [h('option', { value: '', text: '不挂仓库（空工作区）' })];
    for (const r of repos) options.push(h('option', { value: r.id, text: r.name, title: r.path }));
    kids.push(
      h(
        'label',
        { class: 'chip chip-select', title: '任务在哪个仓库上干活' },
        h('span', { class: 'chip-name', text: '仓库' }),
        h(
          'select',
          {
            value: state.repo ?? '',
            onchange: (e) => {
              state.repo = e.target.value;
            },
          },
          ...options,
        ),
      ),
    );
  }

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

let desktopEnabledCache = null;
async function desktopEnabled() {
  if (desktopEnabledCache !== null) return desktopEnabledCache;
  try {
    const d = await api('/api/desktop/status');
    desktopEnabledCache = Boolean(d?.enabled);
  } catch {
    desktopEnabledCache = false;
  }
  return desktopEnabledCache;
}

/** 桌面本地指令的结果浮层：不进对话记录，也不调用模型 */
function showDesktopResult(command, result) {
  let box = document.getElementById('desktopResult');
  if (!box) {
    box = document.createElement('div');
    box.id = 'desktopResult';
    box.className = 'desktop-result';
    box.addEventListener('click', () => (box.hidden = true));
    document.body.appendChild(box);
  }
  box.replaceChildren();
  const head = document.createElement('div');
  head.className = 'desktop-result-head';
  head.textContent = `桌面指令 · ${command}`;
  const body = document.createElement('div');
  body.className = 'desktop-result-body';
  body.textContent = result || '完成';
  box.appendChild(head);
  box.appendChild(body);
  box.hidden = false;
  clearTimeout(showDesktopResult.timer);
  showDesktopResult.timer = setTimeout(() => (box.hidden = true), 9000);
}

/**
 * OpenSky 式本地快速路径：输入命中「滚动 / 打开应用 / 快捷键 / 编号 / 工作流 / 指认标注」时
 * 直接本地执行（敏感动作弹一次确认），不创建任务、不调用模型。返回 true 表示已处理。
 */
async function tryDesktopCommand(text) {
  if (!(await desktopEnabled())) return false;
  if (text.startsWith('/') || state.editing || state.attachments.length || state.repo) return false;
  let d;
  try {
    d = await api('/api/desktop/command', { method: 'POST', body: { text } });
  } catch {
    return false;
  }
  if (!d || !d.handled) return false;
  if (d.needsApproval && d.pendingId) {
    const steps = Array.isArray(d.review?.steps) ? d.review.steps.slice(0, 10).join('\n') : '';
    const ok = window.confirm(`${d.review?.summary ?? d.text}\n${steps ? '\n' + steps + '\n' : ''}\n允许执行吗？`);
    try {
      d = await api('/api/desktop/confirm', { method: 'POST', body: { id: d.pendingId, allow: ok } });
    } catch (err) {
      toast(`确认失败：${err.message}`);
      return true;
    }
  }
  const resultText = d.text ?? '完成';
  showDesktopResult(text, resultText);
  toast(resultText.slice(0, 80));
  $('#input').value = '';
  autosize();
  return true;
}

async function send(text) {
  if (state.sending) return;
  state.sending = true;
  $('#btnSend').disabled = true;

  try {
    if (await tryDesktopCommand(text)) return;
    const editing = state.editing;
    // 在当前对话里继续发就是「追问」：带上 conversationId，服务端把前几轮结论和同一个工作区接上；
    // 「新对话」时 selectedConvId 为空，服务端会新建一段对话。
    // 集群不再由用户开关：是否拆成多执行体并行由模型自己判断（Router 规划时决定）。
    const convId = editing ? null : state.selectedConvId;
    const body = {
      text,
      channel: 'http',
      attachments: state.attachments.map((a) => a.id),
      ...(state.repo ? { repo: state.repo } : {}),
      ...(convId ? { conversationId: convId } : {}),
      ...(editing ? { threadKey: `${editing.threadKey}:edit:${Date.now()}` } : {}),
    };
    const d = await api('/api/tasks', { method: 'POST', body });

    state.attachments = [];
    state.editing = null;
    $('#input').value = '';
    autosize();
    renderComposerChips();

    if (d.conversation) state.conversations.set(d.conversation.id, d.conversation);

    // 内置命令（/compact /context /rewind /permissions /help 等）：不创建任务，结果用对话框展示
    if (d.handled && !d.tasks?.length) {
      if (d.conversation && state.selectedConvId === d.conversation.id) {
        if (d.conversation.turns?.length) selectConversation(d.conversation.id);
        else {
          state.selectedId = null;
          renderSidebar();
          renderHead();
          renderStream('top');
        }
      } else {
        renderSidebar();
      }
      if (d.notice) showNotice(d.title || '命令结果', d.notice);
      return;
    }
    if (d.handled && d.notice) toast(d.notice);

    if (d.tasks?.length) {
      const first = d.tasks[0];
      const cid = d.conversation?.id ?? first.conversationId;
      if (cid && !state.conversations.has(cid)) {
        state.conversations.set(cid, {
          id: cid,
          title: first.title ?? '新对话',
          turns: d.tasks.map((t) => t.id),
          archived: false,
          updatedAt: Date.now(),
        });
      }
      for (const t of d.tasks) state.tasks.set(t.id, t);
      await selectTask(first.id, { scroll: 'bottom' });
    }
  } catch (err) {
    toast(`发送失败：${err.message}`);
  } finally {
    state.sending = false;
    $('#btnSend').disabled = false;
  }
}

async function ensureCommands() {
  if (state.commands) return state.commands;
  try {
    const d = await api('/api/commands');
    state.commands = d.commands ?? [];
  } catch {
    state.commands = [];
  }
  return state.commands;
}

/** 输入以 / 开头时列出命令；上下键选择，Enter 补全并保留后续参数 */
function setupCommandPalette(input) {
  const box = $('#cmdPalette');
  let items = [];
  let active = 0;

  const close = () => {
    box.hidden = true;
    items = [];
  };

  const paint = () => {
    box.replaceChildren(
      ...items.map((cmd, i) =>
        h(
          'div',
          { class: `cmd-item${i === active ? ' active' : ''}`, onclick: () => apply(cmd) },
          h('span', { class: 'cmd-name', text: `/${cmd.name}` }),
          h('span', { class: 'cmd-desc', text: cmd.description }),
          cmd.argumentHint ? h('span', { class: 'cmd-hint', text: cmd.argumentHint }) : null,
        ),
      ),
    );
    box.hidden = items.length === 0;
  };

  const apply = (cmd) => {
    const rest = input.value.replace(/^\/[A-Za-z0-9_-]*/, '').trim();
    input.value = `/${cmd.name}${rest ? ` ${rest}` : ' '}`;
    close();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };

  const refresh = async () => {
    const value = input.value;
    const m = value.match(/^\/([A-Za-z0-9_-]*)$/);
    if (!m) return close();
    const list = await ensureCommands();
    const q = m[1].toLowerCase();
    items = list.filter((c) => c.name.startsWith(q)).slice(0, 12);
    active = 0;
    paint();
  };

  input.addEventListener('input', () => void refresh());
  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('keydown', (e) => {
    if (box.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      active = (active + 1) % Math.max(1, items.length);
      paint();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active - 1 + items.length) % Math.max(1, items.length);
      paint();
    } else if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) && items[active]) {
      e.preventDefault();
      // 同一个元素上还有「Enter 直接发送」的监听，必须立刻截断，否则会连发两次
      e.stopImmediatePropagation();
      apply(items[active]);
    } else if (e.key === 'Escape') {
      close();
    }
  });
}

function setupComposer() {
  const form = $('#composer');
  const input = $('#input');

  setupCommandPalette(input);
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

  /* 停止：随时中断当前对话里正在跑的任务 */
  $('#btnStop').addEventListener('click', () => void stopConversation());

  /* 提示词优化 */
  bindOptimizeDialog();
  $('#btnOptimize').addEventListener('click', () => void openOptimize());

  /* 语音：优先服务端转写，其次浏览器自带识别，都不行就藏掉 */
  void initVoice();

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

async function loadTodos(taskId) {
  try {
    const d = await api(`/api/todos/${taskId}`);
    state.todos.set(taskId, d.items ?? []);
  } catch {
    state.todos.set(taskId, []);
  }
  if (state.panelOpen && state.panelTab === 'detail') renderPanel();
}

async function loadWorkspaceInfo(taskId) {
  try {
    const d = await api(`/api/tasks/${taskId}/snapshots`);
    state.workspaceInfo.set(taskId, d);
  } catch {
    state.workspaceInfo.set(taskId, { snapshots: [], mount: null, diff: '' });
  }
  if (state.panelOpen && state.panelTab === 'detail') renderPanel();
}

async function rollbackTask(taskId, sha) {
  try {
    await api(`/api/tasks/${taskId}/rollback`, { method: 'POST', body: { sha } });
    toast('已回滚到那个快照（回滚前的状态也提交了，随时能再回来）');
    await loadWorkspaceInfo(taskId);
    refreshFiles();
  } catch (err) {
    toast(`回滚失败：${err.message}`);
  }
}

function renderPanel() {
  const body = $('#panelBody');
  $$('#panelTabs .tab').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === state.panelTab));

  const task = state.selectedId ? state.tasks.get(state.selectedId) : null;
  if (!task && state.panelTab !== 'journal' && state.panelTab !== 'cluster') {
    body.replaceChildren(h('div', { class: 'panel-empty', text: '选一个任务，这里会显示它的产出、细节和日志。' }));
    return;
  }

  if (state.panelTab === 'detail' && task && !state.workspaceInfo.has(task.id)) void loadWorkspaceInfo(task.id);
  if (state.panelTab === 'detail' && task && !state.todos.has(task.id)) void loadTodos(task.id);

  if (state.panelTab === 'preview') body.replaceChildren(...previewTab(task));
  else if (state.panelTab === 'detail') body.replaceChildren(...detailTab(task));
  else if (state.panelTab === 'cluster') body.replaceChildren(...clusterTab(task));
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

  const ws = state.workspaceInfo.get(task.id);
  const todoItems = state.todos.get(task.id);
  const todoSection = h(
    'section',
    { class: 'panel-section' },
    h('h3', { class: 'panel-title', text: '待办清单' }),
    todoItems === undefined
      ? h('p', { class: 'note', text: '读取中…' })
      : todoItems.length === 0
        ? h('p', { class: 'note', text: '这个任务没写清单（短任务不需要）' })
        : h(
            'ul',
            { class: 'todo-list' },
            ...todoItems.map((item) =>
              h(
                'li',
                { class: `todo-item ${item.status}` },
                h('span', { class: 'todo-mark', text: item.status === 'done' ? '✓' : item.status === 'doing' ? '▸' : '○' }),
                h('span', { text: item.text }),
              ),
            ),
          ),
  );
  const versionSection = h(
    'section',
    { class: 'panel-section' },
    h('h3', { class: 'panel-title', text: '工作区版本' }),
    ws?.mount
      ? h('p', {
          class: 'note',
          text:
            ws.mount.mode === 'worktree'
              ? `仓库 ${ws.mount.repo?.name ?? ''} · 分支 ${ws.mount.branch ?? '—'}（主线未动，可直接 push / 开 PR）`
              : `${ws.mount.repo?.name ?? ''} 的工作副本：${ws.mount.warning ?? '改动不会回到原仓库'}`,
        })
      : h('p', { class: 'note', text: '这个工作区没有挂仓库，改动只留在任务目录里' }),
    ws?.snapshots?.length
      ? h(
          'ul',
          { class: 'snap-list' },
          ...ws.snapshots.slice(0, 8).map((snap, i) =>
            h(
              'li',
              { class: 'snap-item' },
              h('span', { class: 'snap-sha', text: snap.sha.slice(0, 7) }),
              h('span', { class: 'snap-msg', text: snap.message }),
              i === 0
                ? h('span', { class: 'snap-tag', text: '当前' })
                : h('button', {
                    class: 'snap-btn',
                    text: '回滚',
                    title: '把工作区恢复到这一轮',
                    onclick: () => rollbackTask(task.id, snap.sha),
                  }),
            ),
          ),
        )
      : h('p', { class: 'note', text: ws ? '还没有快照（任务跑完一轮就会有一条）' : '读取中…' }),
    ws?.diff ? h('pre', { class: 'snap-diff', text: ws.diff }) : null,
  );

  return [
    todoSection,
    versionSection,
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

function clusterTab(task) {
  const current = task?.cluster ? state.clusters.get(task.cluster.id) : null;
  const all = [...state.clusters.values()].sort((a, b) => b.createdAt - a.createdAt);
  const list = current ? [current] : all;

  if (!list.length) {
    return [
      h('div', {
        class: 'panel-empty',
        text: '还没有集群。打开输入区的「集群」开关，把一个目标拆给多个执行体并行做，最后自动汇总。',
      }),
    ];
  }

  return list.map((c) => {
    const rows = clusterRows(c);
    const tone = c.state === 'done' ? 'low' : c.state === 'running' ? 'medium' : 'high';
    return h(
      'section',
      { class: 'panel-section' },
      h(
        'div',
        { class: 'side-title-row' },
        h('h3', { class: 'panel-title', text: c.title }),
        h('span', { class: `pill ${tone}`, text: CLUSTER_LABEL[c.state] ?? c.state }),
      ),
      h('p', { class: 'note', text: c.goal }),
      h(
        'div',
        { class: 'file-list' },
        rows.map((r) =>
          h(
            'button',
            {
              class: `file-row${r.task?.id === state.selectedId ? ' is-on' : ''}`,
              onclick: () => (r.task ? void selectTask(r.task.id) : undefined),
              title: r.task?.goal ?? '',
            },
            h('span', { class: `dot ${r.task?.state ?? 'queued'}` }),
            h('span', { class: 'path', text: r.role }),
            h('span', { class: 'size', text: `${STATE_LABEL[r.task?.state] ?? '—'}${r.task?.usage?.tokens ? ` · ${fmtTokens(r.task.usage.tokens)}` : ''}` }),
          ),
        ),
      ),
      h(
        'div',
        { class: 'cluster-meta' },
        h('span', { class: 'mono', text: c.workspace }),
        c.state === 'running'
          ? h('button', { class: 'btn ghost small', text: '取消整个集群', onclick: () => void cancelCluster(c) })
          : null,
      ),
    );
  });
}

async function cancelCluster(cluster) {
  const first = cluster.members[0]?.taskId;
  if (!first) return;
  try {
    await api(`/api/tasks/${first}/cancel`, { method: 'POST' });
    toast('已取消整个集群');
  } catch (err) {
    toast(err.message);
  }
}

function terminalTab(task) {  const traces = state.traces.get(task.id) ?? [];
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
  const card = buildApprovalCard(a, { pending: a.state === 'pending' });
  card.style.margin = '8px 0';
  return card;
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

function showPopover(anchor, content, opts = {}) {
  const pop = $('#popover');
  pop.classList.toggle('pop-wide', Boolean(opts.wide));
  pop.replaceChildren(...content);
  pop.hidden = false;

  const rect = anchor.getBoundingClientRect();
  const width = opts.width ?? (opts.wide ? 420 : 300);
  const left = Math.min(window.innerWidth - width - 12, Math.max(12, rect.left));
  const top = Math.min(window.innerHeight - pop.offsetHeight - 12, rect.bottom + 8);
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(12, top)}px`;
  pop.style.width = `${width}px`;
  if (opts.focus) opts.focus();
}

function hidePopover() {
  $('#popover').hidden = true;
}

function fmtContextLimit(n) {
  if (!n) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(n / 1000)}K`;
}

/**
 * 模型切换器（对齐 Claude Code 的 /model 选择器）：
 * 一个可搜索的列表，把每条连接下的每个模型都列出来，上下键 + 回车即可切换，
 * 不用离开工作台、也不用去连接页改默认模型。
 */
async function openModelPopover(anchor) {
  let models = state.models;
  try {
    const d = await api('/api/models');
    models = d.models ?? [];
    state.models = models;
  } catch (err) {
    toast(err.message);
    return;
  }

  const currentConn = state.status.connectionId ?? state.status.connection?.id;
  const isCurrent = (m, modelName) => {
    if (modelName !== state.status.model) return false;
    return m.connectionId ? m.connectionId === currentConn : !currentConn && m.provider === state.status.provider;
  };

  // 展开成「连接 × 模型」的条目；环境变量内置 provider 也一并列出
  const entries = [];
  for (const m of models) {
    const on = m.connectionId ? m.connectionId === currentConn : !currentConn && m.provider === state.status.provider;
    if (!m.available && !on) continue;
    const names = [...new Set([m.model, ...(m.models ?? [])].filter(Boolean))];
    if (!names.length && m.model) names.push(m.model);
    for (const name of names) {
      entries.push({
        option: m,
        model: name,
        group: m.label ?? m.provider ?? '模型',
        sub: [
          m.connectionId ? m.label ?? '模型连接' : m.protocol === 'none' ? '内置演示' : m.provider,
          m.contextWindows?.[name] ? `${fmtContextLimit(m.contextWindows[name])} 上下文` : '',
          m.thinking ? '原生思考' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        current: isCurrent(m, name),
        disabled: !m.available,
        reason: m.reason,
      });
    }
  }

  const switchTo = async (entry) => {
    try {
      const body = entry.option.connectionId
        ? { connectionId: entry.option.connectionId, model: entry.model }
        : { provider: entry.option.provider, model: entry.model };
      const r = await api('/api/model', { method: 'POST', body });
      state.status.provider = r.current.provider;
      state.status.model = r.current.model;
      state.status.connectionId = r.current.connectionId ?? entry.option.connectionId;
      if (r.contextWindow) state.status.contextWindow = r.contextWindow;
      hidePopover();
      await refreshFlags();
      renderSidebar();
      renderHead();
      // 会话头部/进度条按新模型的上下文窗口刷新
      scheduleStream();
      toast(`已切到 ${entry.model}`);
    } catch (err) {
      toast(err.message);
    }
  };

  if (!entries.length) {
    showPopover(
      anchor,
      [
        h('div', { class: 'pop-title', text: '切换模型' }),
        h('div', { class: 'pop-empty', text: '还没有可用的模型：先接入一条连接并填好 API Key。' }),
        h(
          'a',
          { class: 'pop-item', href: '/connections' },
          h(
            'div',
            { class: 'pop-item-main' },
            h('div', { text: '打开模型连接 →' }),
            h('div', { class: 'pop-item-sub', text: 'DeepSeek / 智谱 / OpenCode Go / 任意兼容网关' }),
          ),
        ),
      ],
      { wide: true },
    );
    return;
  }

  const searchInput = h('input', {
    class: 'pop-search',
    type: 'text',
    placeholder: '搜索模型或连接…（↑↓ 选择，Enter 切换，Esc 关闭）',
    autocomplete: 'off',
    spellcheck: false,
  });
  const listBox = h('div', { class: 'model-list', role: 'listbox' });
  let filtered = entries.slice();
  let active = Math.max(
    0,
    entries.findIndex((e) => e.current),
  );

  const paint = () => {
    const rows = [];
    let lastGroup = '';
    filtered.forEach((e, idx) => {
      if (e.group !== lastGroup) {
        lastGroup = e.group;
        rows.push(h('div', { class: 'pop-group', text: e.group }));
      }
      const row = h(
        'button',
        {
          class: `pop-item model-row${idx === active ? ' is-active' : ''}${e.current ? ' is-on' : ''}`,
          role: 'option',
          disabled: e.disabled,
          title: e.disabled ? e.reason ?? '不可用' : `切换到 ${e.model}`,
          onmouseenter: () => {
            if (active !== idx) {
              active = idx;
              paint();
            }
          },
          onclick: () => void switchTo(e),
        },
        h(
          'div',
          { class: 'pop-item-main' },
          h(
            'div',
            { class: 'model-row-name' },
            h('span', { text: e.model }),
            e.current ? h('span', { class: 'model-badge', text: '当前' }) : null,
          ),
          h('div', { class: 'pop-item-sub', text: e.disabled ? e.reason ?? '不可用' : e.sub }),
        ),
        e.current ? h('span', { class: 'model-check', text: '✓' }) : null,
      );
      rows.push(row);
    });
    if (!rows.length) rows.push(h('div', { class: 'pop-empty', text: '没有匹配的模型' }));
    listBox.replaceChildren(...rows);
  };

  const visible = () => filtered.filter((e) => !e.disabled);
  const move = (delta) => {
    const vis = visible();
    if (!vis.length) return;
    let cur = filtered[active];
    let pos = vis.indexOf(cur);
    pos = pos < 0 ? 0 : (pos + delta + vis.length) % vis.length;
    active = filtered.indexOf(vis[pos]);
    paint();
    listBox.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  };

  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim().toLowerCase();
    filtered = q
      ? entries.filter((e) => `${e.model} ${e.group} ${e.sub}`.toLowerCase().includes(q))
      : entries.slice();
    active = Math.max(
      0,
      filtered.findIndex((e) => e.current),
    );
    if (active < 0 || active >= filtered.length) active = 0;
    paint();
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const pick = filtered[active];
      if (pick && !pick.disabled) void switchTo(pick);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hidePopover();
    }
  });

  paint();
  showPopover(
    anchor,
    [
      h('div', { class: 'pop-title', text: '切换模型' }),
      searchInput,
      listBox,
      h('div', { class: 'pop-sep' }),
      h(
        'button',
        {
          class: 'pop-item',
          onclick: () => {
            hidePopover();
            window.location.href = '/connections';
          },
        },
        h(
          'div',
          { class: 'pop-item-main' },
          h('div', { text: '管理模型连接…' }),
          h('div', { class: 'pop-item-sub', text: '添加 / 修改 API Key、端点与可用模型列表' }),
        ),
      ),
    ],
    {
      wide: true,
      width: 420,
      focus: () => searchInput.focus(),
    },
  );
}

async function refreshFlags() {
  try {
    const d = await api('/api/status');
    state.status = { ...state.status, ...d, connectionId: d.connection?.id };
    state.flags = { thinking: d.thinking, research: d.research, selfCheck: d.selfCheck };
    state.nativeThinking = Boolean(d.nativeThinking);
    renderFlags();
    renderSidebar();
  } catch {
    /* 忽略 */
  }
}

async function openSettingsPopover(anchor) {
  let facts = [];
  let factItems = [];
  try {
    const d = await api('/api/memory');
    facts = d.facts ?? [];
    factItems = d.items ?? [];
  } catch {
    /* 忽略 */
  }
  if (!factItems.length) factItems = facts.map((text, i) => ({ id: `legacy-${i}`, text, tags: [] }));

  let sandboxInfo = null;
  try {
    sandboxInfo = await api('/api/sandbox');
  } catch {
    /* 旧数据目录或接口异常时不影响设置面板 */
  }

  let dataset = null;
  try {
    dataset = await api('/api/dataset');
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
      ...factItems.slice(0, 12).map((item) =>
        h(
          'li',
          { class: 'fact' },
          h('span', { text: item.text }),
          h('button', {
            text: '×',
            title: '忘掉这条',
            onclick: async () => {
              try {
                const d = await api(`/api/memory/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
                factItems = d.items ?? factItems.filter((x) => x.id !== item.id);
                facts = factItems.map((x) => x.text);
                drawFacts();
              } catch (err) {
                toast(err.message);
              }
            },
          }),
        ),
      ),
      ...(factItems.length ? [h('li', { class: 'fact-note', text: `共 ${factItems.length} 条，检索时按相关度取前 6 条` })] : []),
    );
  factInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const fact = factInput.value.trim();
    if (!fact) return;
    try {
      const d = await api('/api/memory', { method: 'POST', body: { fact } });
      facts = d.facts ?? facts;
      factItems = d.items ?? factItems;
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
    h('div', { class: 'pop-title', text: '能力' }),
    h(
      'dl',
      { class: 'kv' },
      h('dt', { text: '模型' }),
      h('dd', { text: `${state.status.provider ?? '—'} · ${state.status.model ?? '—'}` }),
      h('dt', { text: '搜索' }),
      h('dd', { text: searchLabel() }),
      h('dt', { text: '语音' }),
      h('dd', { text: voiceLabel() }),
      h('dt', { text: '集群' }),
      h('dd', { text: `${state.clusters.size} 个` }),
      h('dt', { text: '沙箱' }),
      h('dd', { text: sandboxLabel(sandboxInfo) }),
      h('dt', { text: '节点' }),
      h('dd', { text: nodesLabel() }),
      h('dt', { text: '记忆' }),
      h('dd', { text: memoryVectorLabel() }),
      h('dt', { text: '花费' }),
      h('dd', { text: costLabel() }),
    ),
    h(
      'label',
      { class: 'check-row' },
      h('input', {
        type: 'checkbox',
        checked: Boolean(state.flags.selfCheck),
        onchange: async (e) => {
          try {
            const d = await api('/api/flags', { method: 'POST', body: { selfCheck: e.target.checked } });
            state.flags = d;
            toast(`结论自检：${e.target.checked ? '开' : '关'}`);
          } catch (err) {
            toast(err.message);
          }
        },
      }),
      h('span', { text: '结论自检（收尾多一次模型调用，不通过会自动补一轮）' }),
    ),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: '记忆' }),
    h('div', { class: 'pop-field' }, factInput, factList),
    h('p', {
      class: 'note',
      text: '每条记忆都有本地向量（离线可检索）；配了 OPENAI_API_KEY / GEMINI_API_KEY 时会自动升级成语义向量再排一次序。',
    }),
    h('p', {
      class: 'note',
      text: '主动感知：watch 触发器的 spec 支持 fs:/绝对路径、ci:owner/repo、github:issues:label；外部告警 POST /api/alerts/<令牌>。',
    }),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: '版本与更新' }),
    updateBlock(),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: '数据与改进' }),
    h(
      'div',
      { class: 'pop-field' },
      h('p', {
        class: 'note',
        text:
          'Guys 会把任务对话、模型推理摘要和工具调用记录保存在本地数据目录。' +
          '只有你打开「参与改进」，才会导出这些样本（JSONL）；关掉就一条都不导出，也不上传任何东西。',
      }),
      datasetConsentRow(dataset),
      h('button', {
        class: 'btn small',
        text: '导出数据集（JSONL）',
        onclick: async () => {
          try {
            const d = await api('/api/dataset/export', { method: 'POST', body: {} });
            toast(`已导出 ${d.count} 条到 ${d.path}`);
          } catch (err) {
            toast(err.message);
          }
        },
      }),
      h('p', { class: 'note', text: datasetStatsLabel(dataset) }),
    ),
  ]);
}

/**
 * 设置里的「版本与更新」：检查更新 → 下载（带进度）→ 安装。
 * 下载/安装都由本地服务做，界面只轮询 /api/update 的状态；
 * Windows 安装包可以静默覆盖安装并自动重启，其它平台会给出下载好的文件位置。
 */
function updateBlock() {
  const info = h('p', { class: 'note update-info', text: `当前版本 v${state.status.version ?? '—'}` });
  const fill = h('div', { class: 'update-bar-fill' });
  const bar = h('div', { class: 'update-bar', hidden: true }, fill);
  const extra = h('div', { class: 'update-extra' });
  const actions = h('div', { class: 'update-actions' });
  const box = h('div', { class: 'update-box' }, info, bar, extra, actions);
  let timer = 0;

  const stopPoll = () => {
    clearTimeout(timer);
    timer = 0;
  };
  const poll = () => {
    stopPoll();
    timer = setTimeout(async () => {
      if (!document.body.contains(box)) return;
      try {
        const u = await api('/api/update');
        render(u);
        if (u.state === 'downloading') poll();
      } catch {
        /* 下一轮再说 */
      }
    }, 700);
  };

  const btn = (label, onclick, cls = 'btn small') => h('button', { type: 'button', class: cls, text: label, onclick });

  const render = (u) => {
    state.update = u;
    const cur = u?.current ?? state.status.version ?? '—';
    info.textContent = `当前版本 v${cur}`;
    extra.replaceChildren();
    actions.replaceChildren();
    bar.hidden = true;
    const st = u?.state ?? 'idle';

    if (st === 'checking') {
      info.textContent = `正在检查更新…（当前 v${cur}）`;
      return;
    }
    if (st === 'up-to-date') {
      info.textContent = `已是最新版本 v${cur}`;
      actions.append(btn('再检查一次', () => void check()));
      return;
    }
    if (st === 'available') {
      info.textContent = `发现新版本 v${u.latest}（当前 v${cur}）`;
      if (u.notes) extra.append(h('pre', { class: 'update-notes', text: String(u.notes).slice(0, 1200) }));
      actions.append(btn(`下载 v${u.latest}${u.assetSize ? `（${fmtBytes(u.assetSize)}）` : ''}`, () => void download()));
      return;
    }
    if (st === 'downloading') {
      const got = u.downloadedBytes ?? 0;
      const total = u.assetSize ?? 0;
      info.textContent = `正在下载 v${u.latest ?? ''}… ${fmtBytes(got)}${total ? ` / ${fmtBytes(total)}` : ''}`;
      bar.hidden = false;
      fill.style.width = `${total ? Math.min(100, (got / total) * 100).toFixed(1) : 8}%`;
      actions.append(btn('下载中…', () => {}, 'btn small').valueOf());
      actions.firstChild.disabled = true;
      return;
    }
    if (st === 'downloaded') {
      info.textContent = `v${u.latest} 已下载完成${u.autoInstall ? '，可以一键安装并重启' : '；当前平台需要手动安装'}`;
      if (u.file) extra.append(h('p', { class: 'note update-file', text: u.file }));
      if (u.autoInstall) {
        actions.append(btn('立即安装并重启', () => void install(), 'btn small primary'));
      } else {
        if (window.guysDesktop?.showItemInFolder) {
          actions.append(btn('打开所在文件夹', () => window.guysDesktop.showItemInFolder(u.file)));
        }
        actions.append(btn('重新检查', () => void check()));
      }
      return;
    }
    if (st === 'installing') {
      info.textContent = u.message ?? '正在启动安装程序…';
      return;
    }
    if (st === 'error') {
      info.textContent = `当前版本 v${cur}`;
      extra.append(h('p', { class: 'note warn', text: `检查更新失败：${u.error ?? '未知错误'}` }));
      actions.append(btn('重试', () => void check()));
      return;
    }
    // idle
    actions.append(btn('检查更新', () => void check()));
  };

  const check = async () => {
    render({ ...(state.update ?? {}), state: 'checking' });
    try {
      render(await api('/api/update/check', { method: 'POST', body: {} }));
    } catch (err) {
      render({ ...(state.update ?? {}), state: 'error', error: err.message });
    }
  };
  const download = async () => {
    try {
      const u = await api('/api/update/download', { method: 'POST', body: {} });
      render(u);
      if (u.state === 'downloading' || u.started) poll();
    } catch (err) {
      render({ ...(state.update ?? {}), state: 'error', error: err.message });
    }
  };
  const install = async () => {
    try {
      const r = await api('/api/update/install', { method: 'POST', body: {} });
      render({ ...(state.update ?? {}), state: r.ok ? 'installing' : 'error', message: r.message, error: r.ok ? undefined : r.message, file: r.file ?? state.update?.file });
      if (!r.ok && r.manual) toast(r.message);
    } catch (err) {
      render({ ...(state.update ?? {}), state: 'error', error: err.message });
    }
  };

  render(state.update ?? { state: 'idle', current: state.status.version });
  void api('/api/update')
    .then((u) => {
      if (u?.state && u.state !== 'idle' && state.update?.state === u.state) render(u);
      else if (u?.state === 'downloading' || u?.state === 'downloaded') render(u);
    })
    .catch(() => {});
  box._guysCheck = check;
  return box;
}

async function autoCheckUpdate() {
  try {
    const last = Number(localStorage.getItem('guys.updateCheckedAt') || 0);
    if (Date.now() - last < 12 * 3600 * 1000) return;
    const u = await api('/api/update/check', { method: 'POST', body: {} });
    localStorage.setItem('guys.updateCheckedAt', String(Date.now()));
    state.update = u;
    if (u?.hasUpdate) toast(`发现新版本 v${u.latest}：在左下角「设置 → 版本与更新」里下载`);
  } catch {
    /* 离线时不打扰 */
  }
}

function openUpdateFromMenu() {
  hidePopover();
  void openSettingsPopover($('#btnSettings')).then(() => {
    const box = document.querySelector('.update-box');
    box?.scrollIntoView({ block: 'nearest' });
    box?._guysCheck?.();
  });
}

function sandboxLabel(info) {
  const cfg = state.status.sandbox ?? {};
  const mode = info?.mode ?? cfg.mode ?? '—';
  const label =
    mode === 'docker'
      ? 'docker 容器'
      : mode === 'namespace'
        ? 'Linux 命名空间（硬隔离）'
        : mode === 'process'
          ? '进程配额（兜底）'
          : mode === 'none'
            ? '无隔离'
            : mode;
  const limits = cfg.memoryMb ? ` · ${cfg.cpu ?? 1}C / ${cfg.memoryMb}MB / ${Math.round((cfg.timeoutMs ?? 0) / 1000)}s` : '';
  const note =
    mode === 'namespace'
      ? `${cfg.network === false ? '（断网 · ' : '（'}文件系统 / 进程 / 网络 / 内存四重隔离，不依赖 docker）`
      : mode === 'process'
        ? '（既没有 docker 也没有命名空间，只有配额，没有文件系统隔离）'
        : mode === 'docker' && info?.imageReady === false
          ? '（镜像未拉取，首次运行会尝试拉取）'
          : mode === 'docker' && cfg.network === false
            ? '（断网）'
            : '';
  return `${label}${limits}${note}`;
}

function nodesLabel() {
  const n = state.status.nodes;
  if (!n || !n.total) return state.status.nodes ? '0 在线（GUYS_NODES=1 可接入）' : '—';
  const names = (n.nodes ?? []).map((x) => x.name).slice(0, 3).join('、');
  return `${n.total} 在线${names ? `（${names}）` : ''} · ${n.leases ?? 0} 执行中 · ${n.queued ?? 0} 排队`;
}

function memoryVectorLabel() {
  const v = state.status.memoryVectors;
  if (!v) return '—';
  const semantic = v.semantic ?? 0;
  return semantic > 0 ? `语义向量 ${semantic} 条` : `本地向量 ${v.local ?? 0} 条`;
}

function costLabel() {
  const c = state.status.cost;
  if (!c) return '—';
  const usd = Number(c.spentUsd ?? 0);
  return `${usd <= 0 ? '$0' : `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`} · ${(c.tokens ?? 0).toLocaleString()} tokens`;
}

function datasetStatsLabel(dataset) {
  if (!dataset) return '暂时读不到数据集状态。';
  const s = dataset.stats ?? {};
  return `可导出样本 ${s.samples ?? 0} 条（含推理 ${s.reasoning ?? 0} 段、工具调用 ${s.toolCalls ?? 0} 次）`;
}

function datasetConsentRow(dataset) {
  const consent = Boolean(dataset?.consent);
  const checkbox = h('input', {
    type: 'checkbox',
    checked: consent,
    onchange: async (e) => {
      try {
        const d = await api('/api/dataset/consent', { method: 'POST', body: { consent: e.target.checked } });
        state.status.dataset = d;
        toast(e.target.checked ? '已同意参与改进，导出前会再提醒你' : '已关闭，不会导出任何样本');
      } catch (err) {
        toast(err.message);
      }
    },
  });
  return h('label', { class: 'check-row' }, checkbox, h('span', { text: '参与改进：允许导出对话与推理样本' }));
}

/**
 * 首次运行告知：默认不参与。这里必须由人点，不能替他勾上。
 */
async function maybeShowDatasetNotice() {
  const ds = state.status?.dataset;
  if (!ds || ds.notice || document.getElementById('consentVeil')) return;

  const close = async (consent) => {
    veiled.remove();
    try {
      const d = await api('/api/dataset/consent', { method: 'POST', body: { consent, notice: true } });
      state.status.dataset = d;
    } catch (err) {
      toast(err.message);
    }
    if (consent) toast('已同意参与改进，可在设置里随时关掉');
  };

  const veiled = h(
    'div',
    { class: 'dialog-veil', id: 'consentVeil' },
    h(
      'div',
      { class: 'dialog', role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'dialog-head' }, h('h3', { text: '一句实话：数据怎么用' })),
      h(
        'div',
        { class: 'dialog-body' },
        h('p', {
          text:
            'Guys 会把你的任务对话、模型的推理/思维链摘要和工具调用记录保存在本机数据目录，用于崩溃恢复和回放。' +
            '如果你同意「参与改进」，这些样本可以被导出成 JSONL，用来微调你自己的模型。',
        }),
        h('p', {
          text:
            '默认不导出、不上传。导出前会在设置里再确认一次；关掉开关就一条都不导。' +
            '密钥、附件原文和文件绝对路径不会进样本。',
        }),
      ),
      h(
        'div',
        { class: 'dialog-foot' },
        h('button', { class: 'btn ghost', text: '先不参与', onclick: () => close(false) }),
        h('button', { class: 'btn primary', text: '参与改进', onclick: () => close(true) }),
      ),
    ),
  );
  document.body.append(veiled);
}

function searchLabel() {
  const s = state.status.search;
  if (!s) return '—';
  if (s.provider === 'duckduckgo') return 'DuckDuckGo（无 Key 兜底）';
  return `${s.provider}${s.keyed ? '（已配 Key）' : '（缺 Key，已回落）'}`;
}

function voiceLabel() {
  const v = state.status.voice ?? state.voice;
  if (!v) return '—';
  if (v.available) return `${v.provider} · ${v.model}`;
  return state.voice.available ? '浏览器识别' : '不可用';
}

/* ---------------------------- 语音输入 ---------------------------- */

const hasWebSpeech = () => Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

function appendToInput(text) {
  const input = $('#input');
  const v = String(text ?? '').trim();
  if (!v) return;
  input.value = `${input.value}${input.value && !/\s$/.test(input.value) ? ' ' : ''}${v}`;
  autosize();
  input.focus();
}

/**
 * 语音入口的真实能力判断：
 * 服务端配了转写 → MediaRecorder 录音上传（任何浏览器都能用）；
 * 没配 → 浏览器自带 SpeechRecognition；
 * 都没有 → 按钮隐藏，不做假按钮。
 */
async function initVoice() {
  const btn = $('#btnVoice');
  let info = null;
  try {
    info = await api('/api/voice');
  } catch {
    /* 忽略：退到浏览器识别 */
  }

  state.voice.server = Boolean(info?.available);
  state.voice.provider = info?.provider ?? 'none';
  state.voice.available = Boolean(info?.available) || hasWebSpeech();
  state.voice.maxBytes = info?.maxBytes ?? 20 * 1024 * 1024;
  state.voice.maxSeconds = info?.maxSeconds ?? 120;
  btn.hidden = !state.voice.available;

  if (info?.available) bindRecorderVoice(btn);
  else if (hasWebSpeech()) bindBrowserVoice(btn);

  btn.title = info?.available
    ? `语音输入（${info.provider} 转写 · 最长 ${info.maxSeconds ?? 120} 秒）`
    : '语音输入（浏览器识别）';
}

function bindRecorderVoice(btn) {
  const bar = $('#voiceBar');
  const timeEl = $('#voiceTime');
  let recorder = null;
  let chunks = [];
  let stream = null;
  let startedAt = 0;
  let timer = 0;
  let cancelled = false;

  const resetUi = () => {
    clearInterval(timer);
    timer = 0;
    bar.hidden = true;
    btn.classList.remove('is-rec');
    state.voice.recording = false;
  };

  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      toast('这个浏览器不支持录音');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast('没有麦克风权限，允许后再试');
      return;
    }

    const mime = pickRecorderMime();
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch {
      toast('这个浏览器不支持录音');
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    chunks = [];
    cancelled = false;
    recorder.ondataavailable = (e) => {
      if (e.data?.size) chunks.push(e.data);
    };
    recorder.onstop = async () => {
      stream?.getTracks().forEach((t) => t.stop());
      const type = recorder?.mimeType || 'audio/webm';
      resetUi();
      if (cancelled || !chunks.length) return;

      toast('正在转写…');
      try {
        const audio = await blobToBase64(new Blob(chunks, { type: type.split(';')[0] }));
        const d = await api('/api/voice/transcribe', {
          method: 'POST',
          body: { audio, mime: type, lang: 'zh-CN' },
        });
        appendToInput(d.text ?? '');
        toast(d.polished ? '已插入语音转写（模型已整理口语）' : `已插入语音转写${d.note ? `：${d.note}` : ''}`);
      } catch (err) {
        toast(`转写失败：${err.message}`);
      }
    };

    recorder.start();
    startedAt = Date.now();
    timeEl.textContent = '00:00';
    bar.hidden = false;
    btn.classList.add('is-rec');
    state.voice.recording = true;
    timer = setInterval(() => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      const cap = state.voice.maxSeconds || 120;
      timeEl.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      // 到后端上限自动收尾（DeepSeek 只收 120 秒），避免录了却传不上去
      if (s >= cap) {
        toast(`已到 ${cap} 秒上限，自动结束录音`);
        recorder?.stop();
      }
    }, 500);
  };

  btn.addEventListener('click', () => {
    if (state.voice.recording) recorder?.stop();
    else void start();
  });

  $('#voiceCancel').addEventListener('click', () => {
    if (!state.voice.recording) return;
    cancelled = true;
    recorder?.stop();
  });
}

function bindBrowserVoice(btn) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;

  const rec = new SR();
  rec.lang = 'zh-CN';
  rec.interimResults = false;
  let listening = false;

  btn.addEventListener('click', () => {
    if (listening) {
      rec.stop();
      return;
    }
    listening = true;
    state.voice.recording = true;
    btn.classList.add('is-rec');
    try {
      rec.start();
    } catch {
      listening = false;
      state.voice.recording = false;
      btn.classList.remove('is-rec');
    }
  });

  const stop = () => {
    listening = false;
    state.voice.recording = false;
    btn.classList.remove('is-rec');
  };

  rec.onresult = (e) => {
    appendToInput([...e.results].map((r) => r[0].transcript).join(''));
  };
  rec.onend = stop;
  rec.onerror = stop;
}

// 优先 Ogg Opus：DeepSeek /v1/tools/asr 直接吃这个格式，不用服务端转码
const REC_MIMES = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];

function pickRecorderMime() {
  for (const m of REC_MIMES) {
    if (window.MediaRecorder?.isTypeSupported?.(m)) return m;
  }
  return '';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('读取录音失败'));
    reader.readAsDataURL(blob);
  });
}

/* ---------------------------- 提示词优化 ---------------------------- */

function bindOptimizeDialog() {
  $('#optCancel').addEventListener('click', closeOptimize);
  $('#optApply').addEventListener('click', applyOptimize);
  $('#optRetry').addEventListener('click', () => void runOptimize());

  $$('#optMode .seg-btn').forEach((b) =>
    b.addEventListener('click', () => {
      if (state.optimize.mode === b.dataset.mode) return;
      state.optimize.mode = b.dataset.mode;
      void runOptimize();
    }),
  );

  $('#optimizeVeil').addEventListener('click', (e) => {
    if (e.target === $('#optimizeVeil')) closeOptimize();
  });
}

async function openOptimize() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text) {
    toast('先写一句要做什么，再优化');
    input.focus();
    return;
  }
  state.optimize = { open: true, mode: state.optimize.mode || 'balanced', loading: false, text, result: null };
  renderOptimize();
  await runOptimize();
}

async function runOptimize() {
  const s = state.optimize;
  s.loading = true;
  renderOptimize();
  try {
    s.result = await api('/api/prompt/optimize', { method: 'POST', body: { text: s.text, mode: s.mode } });
  } catch (err) {
    toast(`优化失败：${err.message}`);
    s.open = false;
  }
  s.loading = false;
  renderOptimize();
}

function closeOptimize() {
  state.optimize.open = false;
  renderOptimize();
}

function applyOptimize() {
  const r = state.optimize.result;
  if (!r?.optimized) {
    toast('还没有可采纳的结果');
    return;
  }
  const input = $('#input');
  input.value = r.optimized;
  autosize();
  input.focus();
  state.optimize.open = false;
  renderOptimize();
  toast('已填入输入框，可以改完再发');
}

function renderOptimize() {
  const s = state.optimize;
  const veil = $('#optimizeVeil');
  veil.hidden = !s.open;
  if (!s.open) return;

  $$('#optMode .seg-btn').forEach((b) => b.classList.toggle('is-on', b.dataset.mode === s.mode));
  $('#optOriginal').textContent = s.text;

  const r = s.result;
  const out = $('#optResult');
  out.textContent = s.loading ? '正在改写…' : (r?.optimized ?? '（没有结果）');
  out.classList.toggle('is-loading', s.loading);

  const tag = $('#optTag');
  tag.hidden = !r;
  if (r) {
    tag.textContent = r.fallback ? '本地规则' : `${r.provider} · ${r.ms}ms`;
    tag.dataset.kind = r.fallback ? 'local' : 'model';
  }

  $('#optNotes').replaceChildren(...(r?.notes ?? []).map((n) => h('li', { text: n })));
  $('#optHint').textContent = r?.fallback
    ? '当前没有模型输出，这是本地规则整理的结果：只补结构，不编造你没说过的需求。'
    : '只改表达方式，不新增你没有说过的需求。';
  $('#optApply').disabled = !r?.optimized || s.loading;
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
  $('#btnQuit')?.addEventListener('click', () => void quitGuys());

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
    } else if (mod && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      void openOptimize();
    } else if (e.key === 'Escape') {
      if (state.optimize.open) {
        closeOptimize();
      } else if (!$('#popover').hidden) {
        hidePopover();
      } else if (document.querySelector('.dialog-veil')) {
        /* 让弹窗自己处理 */
      } else if (e.target?.id === 'input' && e.target.value.startsWith('/')) {
        /* 命令补全的 Esc */
      } else if (state.selectedConvId && conversationActive(state.selectedConvId)) {
        // 对齐 Claude Code：Esc 中断当前正在跑的任务
        e.preventDefault();
        void stopConversation();
      }
    }
  });

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
}

/** 退出：黑窗没了之后，这是最直接的关机入口（等价于 Guys.exe stop） */
async function quitGuys() {
  if (!window.confirm('退出 Guys？正在跑的任务会被中断，后台进程会关掉。')) return;
  try {
    await api('/api/shutdown', { method: 'POST', body: { reason: '界面点击退出' } });
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="bye"><div class="bye-card"><h2>Guys 已退出</h2><p>后台进程已关闭，可以关掉这个标签页了。</p></div></div>',
    );
  } catch (err) {
    toast(`退出失败：${err.message}`);
  }
}

async function loadRepos() {
  try {
    const d = await api('/api/repos');
    state.repos = d.repos ?? [];
  } catch {
    state.repos = [];
  }
}

async function boot() {
  applyTheme();
  $('#app').dataset.panel = state.panelOpen ? 'open' : 'closed';
  setupGlobal();
  setupComposer();
  renderAll();

  connect();
  void loadRepos().then(() => renderComposerChips());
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
  window.__guysCheckUpdate = openUpdateFromMenu;
  setTimeout(() => void autoCheckUpdate(), 3500);
}

boot();
