/* ============================================================
   Guys · 模型连接页
   左：连接列表（已保存 / 环境变量）  右：详情表单
   数据全部走 /api/connections*，Key 只在保存时上行一次
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const PROTOCOLS = [
  {
    id: 'chat',
    label: 'OpenAI Chat Completions',
    path: '/chat/completions',
    hint: 'DeepSeek、智谱、Kimi、OpenCode Go、vLLM / Ollama 都走这套。',
  },
  {
    id: 'responses',
    label: 'OpenAI Responses',
    path: '/responses',
    hint: 'OpenAI 新接口，支持内置工具与更细的推理控制。',
  },
  {
    id: 'messages',
    label: 'Anthropic Messages',
    path: '/v1/messages',
    hint: 'Claude 官方与 Anthropic 兼容网关；鉴权头是 x-api-key。',
  },
  {
    id: 'generateContent',
    label: 'Gemini generateContent',
    path: '/models/{model}:generateContent',
    hint: 'Google Gemini 原生协议；鉴权头是 x-goog-api-key。',
  },
];

/** 同一家平台换协议时端点也换：不换的话「OpenCode Go 选 Messages」会打到 OpenAI 路径 */
const PRESET_PROTOCOL_BASES = {
  'opencode-go': {
    chat: 'https://opencode.ai/inference/go/openai/v1',
    responses: 'https://opencode.ai/inference/go/openai/v1',
    messages: 'https://opencode.ai/inference/go/anthropic',
    generateContent: 'https://opencode.ai/inference/go/google/v1beta',
  },
  zhipu: {
    chat: 'https://open.bigmodel.cn/api/paas/v4',
    messages: 'https://open.bigmodel.cn/api/anthropic',
  },
  zai: {
    chat: 'https://api.z.ai/api/paas/v4',
    messages: 'https://api.z.ai/api/anthropic',
  },
};

const BRANDS = {
  deepseek: ['DS', 'blue'],
  zhipu: ['智', 'indigo'],
  zai: ['Z', 'sky'],
  'opencode-go': ['OC', 'slate'],
  kimi: ['K', 'ink'],
  minimax: ['MM', 'orange'],
  openrouter: ['OR', 'violet'],
  siliconflow: ['硅', 'cyan'],
  openai: ['OA', 'green'],
  anthropic: ['CL', 'clay'],
  gemini: ['GM', 'google'],
  grok: ['X', 'ink'],
  'custom-openai': ['自', 'gray'],
  'custom-anthropic': ['自', 'gray'],
};

const PROVIDER_BRANDS = {
  deepseek: ['DS', 'blue'],
  zhipu: ['智', 'indigo'],
  anthropic: ['CL', 'clay'],
  openai: ['OA', 'green'],
  gemini: ['GM', 'google'],
  grok: ['X', 'ink'],
  compatible: ['自', 'slate'],
};

const state = {
  presets: [],
  connections: [],
  env: [],
  activeId: undefined,
  selected: null, // 已保存连接的 id
  draft: null, // 正在编辑的对象（新建时 id 为空）
  fresh: false, // draft 是不是新连接
  baseline: '', // 上次保存时的快照，用来判断「有未保存改动」
  models: [],
  test: null,
  testing: false,
  loadingModels: false,
  saving: false,
  loading: true,
  query: '',
  view: 'detail', // detail | add | empty
};

/* ----------------------------- 网络 ----------------------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `请求失败（${res.status}）`);
  return data;
}

async function loadAll() {
  state.loading = true;
  render();
  try {
    const [view, models] = await Promise.all([
      api('/api/connections'),
      api('/api/models').catch(() => ({ models: [] })),
    ]);
    state.presets = view.presets ?? [];
    state.connections = view.connections ?? [];
    state.activeId = view.activeId;
    state.env = (models.models ?? []).filter((m) => m.source === 'env');
  } catch (err) {
    state.loading = false;
    $('#connMain').innerHTML = `<div class="conn-result bad">加载失败：${esc(err.message)}</div>`;
    return;
  }
  state.loading = false;

  if (state.fresh && state.draft) {
    // 新建草稿在刷新时保留
  } else if (state.selected && state.connections.some((c) => c.id === state.selected)) {
    const conn = state.connections.find((c) => c.id === state.selected);
    state.draft = fromConnection(conn);
    state.baseline = signature(state.draft);
  } else {
    const active = state.connections.find((c) => c.id === state.activeId) ?? state.connections[0];
    if (active) {
      state.selected = active.id;
      state.draft = fromConnection(active);
      state.baseline = signature(state.draft);
      state.fresh = false;
      state.view = 'detail';
    } else if (state.view !== 'add') {
      state.view = 'empty';
      state.draft = null;
    }
  }
  render();
}

function fromConnection(conn) {
  return {
    id: conn.id,
    label: conn.label,
    provider: conn.provider,
    protocol: conn.protocol,
    baseUrl: conn.baseUrl,
    model: conn.model,
    apiKey: '',
    models: [...(conn.models ?? [])],
    enabled: conn.enabled,
    preset: conn.preset,
    note: conn.note,
    hasKey: conn.hasKey,
    keyHint: conn.keyHint,
    lastTest: conn.lastTest,
  };
}

function fromPreset(preset) {
  return {
    id: '',
    label: preset.label,
    provider: preset.provider,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    model: preset.defaultModel,
    apiKey: '',
    models: [...preset.models],
    enabled: true,
    preset: preset.id,
    note: preset.note,
    hasKey: false,
    keyHint: undefined,
    lastTest: undefined,
  };
}

/* ----------------------------- 工具 ----------------------------- */

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function hostOf(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url || '未填写 Base URL';
  }
}

function brandOf(d) {
  const key = d.preset && BRANDS[d.preset] ? d.preset : d.id && BRANDS[d.id] ? d.id : d.provider;
  const pair = BRANDS[key] ?? PROVIDER_BRANDS[d.provider];
  if (pair) return { mark: pair[0], tone: pair[1] };
  return { mark: initial(d.label), tone: 'gray' };
}

const initial = (label) => (label || '?').trim().charAt(0).toUpperCase() || '?';

const protocolPath = (id) => PROTOCOLS.find((p) => p.id === id)?.path ?? '';
const protocolHint = (id) => PROTOCOLS.find((p) => p.id === id)?.hint ?? '';
const presetOf = (id) => state.presets.find((p) => p.id === id);

function timeAgo(ts) {
  const diff = Math.max(0, Date.now() - Number(ts || 0));
  if (diff < 45_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  return `${Math.round(diff / 86_400_000)} 天前`;
}

function signature(d) {
  return JSON.stringify({
    label: d.label.trim(),
    provider: d.provider,
    protocol: d.protocol,
    baseUrl: d.baseUrl.trim().replace(/\/+$/, ''),
    model: d.model.trim(),
    models: d.models,
    enabled: d.enabled,
    preset: d.preset ?? '',
    apiKey: d.apiKey,
  });
}

const isDirty = () => Boolean(state.draft) && !state.fresh && signature(state.draft) !== state.baseline;

function toast(text, kind = '') {
  const el = $('#toast');
  el.textContent = text;
  el.className = `conn-toast ${kind}`;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function statusOf(d) {
  if (!d) return { cls: '', text: '未保存' };
  if (d.id && d.id === state.activeId) return { cls: 'live', text: '使用中' };
  if (!d.id) return d.enabled ? { cls: '', text: '未保存' } : { cls: 'warn', text: '已停用' };
  if (!d.enabled) return { cls: 'warn', text: '已停用' };
  if (!d.hasKey && !d.apiKey) return { cls: 'warn', text: '缺 Key' };
  return { cls: '', text: '已配置' };
}

function verifiedOf(d) {
  const t = d?.lastTest;
  if (!t) return '<span class="conn-verified">尚未验证</span>';
  return t.ok
    ? `<span class="conn-verified ok">✓ ${timeAgo(t.at)}验证通过 · ${t.latencyMs} ms</span>`
    : `<span class="conn-verified bad" title="${esc(t.error ?? '')}">✕ ${timeAgo(t.at)}验证失败</span>`;
}

/* ----------------------------- 渲染入口 ----------------------------- */

function render() {
  renderList();
  if (state.loading) return renderSkeleton();
  if (state.view === 'add') return renderPresets();
  if (state.view === 'empty') return renderEmpty();
  return renderDetail();
}

function renderSkeleton() {
  $('#connMain').innerHTML = `
    <div class="conn-card conn-skeleton" aria-busy="true">
      <div class="sk-line w40"></div>
      <div class="sk-line w70"></div>
      <div class="sk-block"></div>
      <div class="sk-block"></div>
      <div class="sk-block short"></div>
    </div>`;
}

/* ----------------------------- 渲染：列表 ----------------------------- */

function renderList() {
  const root = $('#connList');
  if (!root) return;
  if (state.loading) {
    root.innerHTML = '<div class="conn-side-skeleton"><span></span><span></span><span></span></div>';
    return;
  }

  const q = state.query.trim().toLowerCase();
  const match = (text) => !q || String(text).toLowerCase().includes(q);
  const groups = [];

  if (state.fresh && state.draft) {
    groups.push({
      title: '草稿',
      items: [
        {
          id: '__draft__',
          label: state.draft.label || '新连接',
          sub: hostOf(state.draft.baseUrl),
          brand: brandOf(state.draft),
          dot: '',
          cls: 'is-draft',
          onClick: () => {
            state.view = 'detail';
            state.selected = null;
            render();
          },
        },
      ],
    });
  }

  const conns = state.connections.filter(
    (c) => match(c.label) || match(c.baseUrl) || match(c.model) || match(c.preset ?? ''),
  );
  if (conns.length) {
    groups.push({
      title: `已保存 · ${conns.length}`,
      items: conns.map((c) => ({
        id: c.id,
        label: c.label,
        sub: `${c.id === state.activeId ? '当前 · ' : ''}${c.model || '未选模型'}`,
        brand: brandOf(c),
        dot: !c.hasKey ? 'warn' : c.lastTest ? (c.lastTest.ok ? 'ok' : 'fail') : 'idle',
        dotTitle: !c.hasKey ? '缺少 API Key' : c.lastTest ? (c.lastTest.ok ? '上次验证通过' : '上次验证失败') : '尚未验证',
        cls: state.selected === c.id && !state.fresh && state.view === 'detail' ? 'is-on' : '',
        active: state.selected === c.id && !state.fresh && state.view === 'detail',
        onClick: () => {
          state.selected = c.id;
          state.fresh = false;
          state.draft = fromConnection(c);
          state.baseline = signature(state.draft);
          state.test = null;
          state.view = 'detail';
          render();
        },
      })),
    });
  }

  // 只列已经配好 Key 的；一串「未配置」不解决问题
  const envs = state.env.filter((m) => m.available && (match(m.label) || match(m.provider)));
  if (envs.length) {
    groups.push({
      title: '环境变量',
      items: envs.map((m) => {
        const pair = PROVIDER_BRANDS[m.provider] ?? [initial(m.label), 'gray'];
        return {
          id: `env:${m.provider}`,
          label: m.label,
          sub: '环境变量里已配置',
          brand: { mark: pair[0], tone: pair[1] },
          dot: 'ok',
          cls: '',
          onClick: () => useEnv(m),
        };
      }),
    });
  }

  if (!groups.length) {
    root.innerHTML = `<div class="conn-side-empty">${q ? `没有匹配「${esc(state.query)}」的连接` : '还没有连接'}</div>`;
    return;
  }

  root.innerHTML = groups
    .map(
      (g) => `
      <div class="conn-group">
        <h3 class="conn-group-title">${esc(g.title)}</h3>
        ${g.items
          .map(
            (it) => `
          <button type="button" class="conn-item ${it.cls}" data-key="${esc(it.id)}"
            ${it.active ? 'aria-current="true"' : ''} title="${esc(it.label)}">
            <span class="conn-item-mark tone-${it.brand.tone}">${esc(it.brand.mark)}</span>
            <span class="conn-item-body">
              <span class="conn-item-name">${esc(it.label)}</span>
              <span class="conn-item-sub">${esc(it.sub)}</span>
            </span>
            <span class="conn-dot ${it.dot}" title="${esc(it.dotTitle || '')}"></span>
          </button>`,
          )
          .join('')}
      </div>`,
    )
    .join('');

  const handlers = new Map();
  for (const g of groups) for (const it of g.items) handlers.set(it.id, it.onClick);
  $$('.conn-item', root).forEach((btn) => {
    btn.addEventListener('click', () => handlers.get(btn.dataset.key)?.());
  });
}

/* ----------------------------- 渲染：空态 ----------------------------- */

function renderEmpty() {
  const quick = ['deepseek', 'zhipu', 'opencode-go']
    .map((pid) => presetOf(pid))
    .filter(Boolean)
    .map((p) => {
      const b = brandOf(p);
      return `
      <button type="button" class="conn-preset conn-quick" data-quick="${esc(p.id)}">
        <span class="conn-preset-mark tone-${b.tone}">${esc(b.mark)}</span>
        <span class="conn-preset-text">
          <span class="conn-preset-name">${esc(p.label)}</span>
          <span class="conn-preset-sub">${esc(hostOf(p.baseUrl))}</span>
        </span>
      </button>`;
    })
    .join('');

  $('#connMain').innerHTML = `
    <div class="conn-empty">
      <div class="conn-empty-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 3v5M15 3v5" />
          <path d="M6 8h12v4a6 6 0 0 1-12 0V8z" />
          <path d="M12 18v3" />
        </svg>
      </div>
      <h2>还没有接上任何模型</h2>
      <p>选一个你自己的账号。Key 只留在本机，工作台只在你发消息时用它调模型。</p>
      <div class="conn-quick-grid">${quick}</div>
      <button type="button" class="btn ghost" id="emptyAll">浏览全部 14 个预设</button>
    </div>`;

  $('#emptyAll').addEventListener('click', openAdd);
  $$('[data-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = presetOf(btn.dataset.quick);
      if (!preset) return;
      startDraft(preset);
    });
  });
}

/* ----------------------------- 渲染：添加视图 ----------------------------- */

function openAdd() {
  state.view = 'add';
  render();
}

function renderPresets() {
  // 分组顺序：手写预设优先，目录里自动生成的那组放最后
  const known = ['智谱', '常用', '聚合与 Coding Plan', '自定义'];
  const groups = [...known.filter((g) => state.presets.some((p) => p.group === g)), ...new Set(state.presets.filter((p) => !known.includes(p.group)).map((p) => p.group))];
  const connected = new Set(state.connections.map((c) => c.preset).filter(Boolean));
  const query = (state.presetQuery ?? '').trim().toLowerCase();

  $('#connMain').innerHTML = `
    <div class="conn-card conn-add">
      <div class="conn-card-head">
        <div class="conn-head-text">
          <h2>添加连接</h2>
          <p class="conn-add-sub">选一家，Base URL 和协议已经填好；只需要补一把 Key。</p>
        </div>
        <button type="button" class="conn-inline-btn" id="addBack">返回</button>
      </div>
      <div class="conn-add-search">
        <input id="presetSearch" type="search" placeholder="搜索连接商 / 模型（models.dev 目录共 ${state.presets.length} 家）" value="${esc(state.presetQuery ?? '')}" />
        <span class="conn-add-search-hint">目录会随 models.dev 自动同步；价格、上下文窗口都来自那里</span>
      </div>
      <div class="conn-add-body">
        ${groups
          .map((g) => {
            const items = state.presets.filter(
              (p) =>
                p.group === g &&
                (!query || p.label.toLowerCase().includes(query) || (p.baseUrl ?? '').toLowerCase().includes(query) || (p.models ?? []).some((m) => m.toLowerCase().includes(query))),
            );
            if (!items.length) return '';
            return `
              <div class="conn-preset-group">
                <h3>${esc(g)}</h3>
                <div class="conn-preset-grid">
                  ${items
                    .map((p) => {
                      const b = brandOf(p);
                      return `
                    <button type="button" class="conn-preset" data-preset="${esc(p.id)}" title="${esc(p.note ?? '')}">
                      <span class="conn-preset-mark tone-${b.tone}">${esc(b.mark)}</span>
                      <span class="conn-preset-text">
                        <span class="conn-preset-name">${esc(p.label)}</span>
                        <span class="conn-preset-sub">${esc(p.baseUrl ? hostOf(p.baseUrl) : '自己填端点')}</span>
                      </span>
                      ${connected.has(p.id) ? '<span class="conn-pill ok">已添加</span>' : ''}
                    </button>`;
                    })
                    .join('')}
                </div>
              </div>`;
          })
          .join('')}
      </div>
    </div>`;

  $('#addBack').addEventListener('click', closeAdd);
  const search = $('#presetSearch');
  if (search) {
    search.addEventListener('input', () => {
      state.presetQuery = search.value;
      renderPresets();
      const again = $('#presetSearch');
      if (again) {
        again.focus();
        again.setSelectionRange(again.value.length, again.value.length);
      }
    });
  }
  $$('.conn-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = presetOf(btn.dataset.preset);
      if (!preset) return;
      startDraft(preset);
    });
  });
}

function closeAdd() {
  state.view = state.draft ? 'detail' : state.connections.length ? 'detail' : 'empty';
  render();
}

function startDraft(preset) {
  state.draft = fromPreset(preset);
  state.selected = null;
  state.fresh = true;
  state.test = null;
  state.baseline = '';
  state.view = 'detail';
  render();
  requestAnimationFrame(() => {
    const el = $('#fKey');
    if (el) el.focus({ preventScroll: true });
  });
}

/* ----------------------------- 渲染：详情 ----------------------------- */

function renderDetail() {
  const d = state.draft;
  if (!d) return renderEmpty();

  const st = statusOf(d);
  const preset = d.preset ? presetOf(d.preset) : undefined;
  const brand = brandOf(d);
  const dirty = isDirty();
  const isNew = !d.id;

  $('#connMain').innerHTML = `
    <div class="conn-card">
      <div class="conn-card-head">
        <div class="conn-logo tone-${brand.tone}">${esc(brand.mark)}</div>
        <div class="conn-head-text">
          <h2>
            ${esc(d.label || '未命名连接')}
            <span class="conn-pill ${st.cls}">${esc(st.text)}</span>
            ${preset ? `<span class="conn-pill">${esc(preset.group)}</span>` : ''}
            <span class="conn-dirty-dot" id="dirtyDot" ${dirty || isNew ? '' : 'hidden'} title="有未保存的改动"></span>
          </h2>
          <p>${esc(hostOf(d.baseUrl))}</p>
          <div class="conn-verified-row" id="verifiedRow">${verifiedOf(d)}</div>
        </div>
        <label class="conn-switch" title="停用后不会出现在模型列表里">
          <input type="checkbox" id="fEnabled" role="switch" aria-checked="${d.enabled}" ${d.enabled ? 'checked' : ''} />
          <span class="conn-switch-track"></span>
          <span>启用</span>
        </label>
      </div>

      <div class="conn-form">
        <div class="conn-row">
          <label for="fLabel">名称</label>
          <div>
            <input class="conn-input" id="fLabel" value="${esc(d.label)}" maxlength="60" placeholder="例如：我的 DeepSeek" />
            <p class="hint">只用于这个页面和模型列表，不影响请求。</p>
          </div>
        </div>

        <div class="conn-row">
          <label for="fBase">Base URL</label>
          <div>
            <div class="conn-field">
              <input class="conn-input mono" id="fBase" value="${esc(d.baseUrl)}" placeholder="https://api.deepseek.com/v1" spellcheck="false" autocomplete="off" />
              ${preset ? '<button type="button" class="conn-inline-btn" id="fReset" title="恢复预设的地址与模型">恢复预设</button>' : ''}
            </div>
            <p class="hint" id="baseHint">填到版本号为止，不要带 <code>${esc(protocolPath(d.protocol))}</code>；请求路径由 Guys 自己拼。</p>
          </div>
        </div>

        <div class="conn-row">
          <label for="fKey">API Key</label>
          <div>
            <div class="conn-field">
              <input class="conn-input mono" id="fKey" type="password" value="" autocomplete="off" spellcheck="false"
                placeholder="${d.hasKey ? `已保存 ${esc(d.keyHint ?? '••••')}，留空不修改` : '粘贴你的 Key'}" />
              <button type="button" class="conn-inline-btn" id="fEye" title="显示 / 隐藏">显示</button>
            </div>
            <p class="hint">
              ${preset?.keyUrl ? `<a href="${esc(preset.keyUrl)}" target="_blank" rel="noreferrer">去 ${esc(preset.label)} 获取 API Key</a> · ` : ''}
              Key 在本机加密存储（落盘文件权限 0600），页面与日志不会回显完整 Key。
            </p>
          </div>
        </div>

        <div class="conn-row">
          <label for="fProtocol">协议</label>
          <div>
            <select class="conn-select" id="fProtocol">
              ${PROTOCOLS.map(
                (p) => `<option value="${p.id}" ${p.id === d.protocol ? 'selected' : ''}>${esc(p.label)}</option>`,
              ).join('')}
            </select>
            <p class="hint" id="protocolHint">${esc(protocolHint(d.protocol))}</p>
          </div>
        </div>

        <div class="conn-row">
          <label>模型</label>
          <div>
            <div class="conn-model-chips" id="fModels" role="listbox" aria-label="模型列表"></div>
            <div class="conn-model-tools">
              <button type="button" class="conn-inline-btn" id="fAddModel">+ 添加模型</button>
              <button type="button" class="conn-inline-btn" id="fFetch" ${state.loadingModels ? 'disabled' : ''}>
                ${state.loadingModels ? '拉取中…' : '从平台拉取'}
              </button>
              <span class="conn-model-count" id="modelCount"></span>
            </div>
            <p class="hint">点一个模型设为默认；默认模型是聊天实际用的那个。拉取会合并，不会删掉你手填的。</p>
          </div>
        </div>

        ${d.note ? `<div class="conn-row"><label>说明</label><div><p class="hint" style="margin-top:8px">${esc(d.note)}</p></div></div>` : ''}
      </div>

      <div class="conn-actions">
        <div class="conn-actions-main">
          <button type="button" class="btn primary" id="fSave" ${state.saving || (!isNew && !dirty) ? 'disabled' : ''}>
            ${state.saving ? '保存中…' : isNew ? '保存并设为当前' : dirty ? '保存更改' : '已保存'}
          </button>
          ${!isNew && d.id !== state.activeId ? `<button type="button" class="btn ghost" id="fActivate" ${state.saving ? 'disabled' : ''}>设为当前</button>` : ''}
          <button type="button" class="btn" id="fTest" ${state.testing ? 'disabled' : ''}>
            ${state.testing ? '测试中…' : '测试模型'}
          </button>
          <span class="conn-save-hint" id="saveHint">${isNew ? '还没有保存' : dirty ? '有未保存的改动' : '所有改动已保存'}</span>
        </div>
        <span class="spacer"></span>
        ${d.id ? '<button type="button" class="conn-danger" id="fDelete">删除连接</button>' : '<button type="button" class="conn-danger" id="fCancel">取消</button>'}
      </div>

      <div id="fResult" aria-live="polite">${renderTestResult()}</div>
    </div>`;

  bindDetail(d);
  renderChips();
  bindCopyButtons();
}

function renderTestResult() {
  const t = state.test;
  if (!t) return '';
  if (t.ok) {
    return `
      <div class="conn-result ok" role="status">
        <div class="conn-result-head">
          <span class="conn-result-badge">连接正常</span>
          <span class="conn-result-lat">${t.latencyMs} ms</span>
        </div>
        <dl class="conn-result-rows">
          <div><dt>回复</dt><dd>${esc(t.reply || '（模型没说话，但接口接受了请求）')}</dd></div>
          <div><dt>端点</dt><dd><code>${esc(t.endpoint ?? '')}</code>${t.endpoint ? `<button type="button" class="conn-copy" data-copy="${esc(t.endpoint)}">复制</button>` : ''}</dd></div>
        </dl>
      </div>`;
  }
  return `
    <div class="conn-result bad" role="alert">
      <div class="conn-result-head">
        <span class="conn-result-badge">连接失败</span>
        ${t.latencyMs ? `<span class="conn-result-lat">${t.latencyMs} ms</span>` : ''}
      </div>
      <p class="conn-result-error">${esc(String(t.error || '未知错误').slice(0, 500))}</p>
      ${t.endpoint ? `<div class="conn-result-rows"><div><dt>端点</dt><dd><code>${esc(t.endpoint)}</code><button type="button" class="conn-copy" data-copy="${esc(t.endpoint)}">复制</button></dd></div></div>` : ''}
    </div>`;
}

function updateModelCount() {
  const el = $('#modelCount');
  if (el && state.draft) el.textContent = `${state.draft.models.length} 个`;
}

/* ----------------------------- 模型 chips ----------------------------- */

function renderChips() {
  const box = $('#fModels');
  if (!box || !state.draft) return;
  const d = state.draft;
  const models = d.models?.length ? d.models : [d.model].filter(Boolean);

  box.innerHTML = models
    .map(
      (m) => `
      <span class="conn-chip ${m === d.model ? 'is-default' : ''}" data-model="${esc(m)}" role="option"
        aria-selected="${m === d.model}" tabindex="0" title="${m === d.model ? '当前默认模型' : '点一下设为默认'}">
        ${m === d.model ? '<span class="conn-chip-check">✓</span>' : ''}
        ${esc(m)}
        ${m === d.model ? '' : `<button type="button" class="x" data-remove="${esc(m)}" aria-label="移除 ${esc(m)}">×</button>`}
      </span>`,
    )
    .join('');

  $$('.conn-chip', box).forEach((chip) => {
    chip.addEventListener('click', (e) => {
      if (e.target.closest('.x')) return;
      d.model = chip.dataset.model;
      renderChips();
      syncDirty();
    });
    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        d.model = chip.dataset.model;
        renderChips();
        syncDirty();
      }
    });
  });
  $$('.x', box).forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const m = btn.dataset.remove;
      d.models = d.models.filter((x) => x !== m);
      if (d.model === m) d.model = d.models[0] ?? '';
      renderChips();
      syncDirty();
    });
  });
  updateModelCount();
}

function addModelFromInput() {
  const input = $('#fModelInput');
  if (!input) return;
  const value = input.value.trim();
  if (!value) return;
  const d = state.draft;
  if (!d.models.includes(value)) d.models.push(value);
  if (!d.model) d.model = value;
  input.value = '';
  renderChips();
  syncDirty();
}

/* ----------------------------- 事件绑定 ----------------------------- */

function bindDetail(d) {
  const on = (sel, ev, fn) => {
    const el = $(sel);
    if (el) el.addEventListener(ev, fn);
  };

  on('#fLabel', 'input', (e) => {
    d.label = e.target.value;
    syncDirty();
  });

  on('#fBase', 'input', (e) => {
    d.baseUrl = e.target.value.trim();
    const host = $('.conn-head-text p');
    if (host) host.textContent = hostOf(d.baseUrl);
    validateBaseHint();
    syncDirty();
  });

  on('#fBase', 'blur', () => {
    const v = d.baseUrl.replace(/\s+/g, '').replace(/\/+$/, '');
    if (v !== d.baseUrl) {
      d.baseUrl = v;
      const input = $('#fBase');
      if (input) input.value = v;
      const host = $('.conn-head-text p');
      if (host) host.textContent = hostOf(v);
    }
    validateBaseHint();
    syncDirty();
  });

  on('#fKey', 'input', (e) => {
    d.apiKey = e.target.value.trim();
    syncDirty();
  });

  on('#fEye', 'click', () => {
    const input = $('#fKey');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('#fEye').textContent = input.type === 'password' ? '显示' : '隐藏';
  });

  on('#fProtocol', 'change', (e) => {
    const next = e.target.value;
    const previousBase = d.baseUrl;
    d.protocol = next;
    const preset = d.preset ? presetOf(d.preset) : undefined;
    const mapped = d.preset ? PRESET_PROTOCOL_BASES[d.preset]?.[next] : undefined;
    const knownBases = d.preset ? Object.values(PRESET_PROTOCOL_BASES[d.preset] ?? {}) : [];
    const untouched = !previousBase || previousBase === preset?.baseUrl || knownBases.includes(previousBase);
    if (mapped && untouched) {
      d.baseUrl = mapped;
      const input = $('#fBase');
      if (input) input.value = mapped;
      const host = $('.conn-head-text p');
      if (host) host.textContent = hostOf(mapped);
      toast(`已按协议换成 ${hostOf(mapped)}`);
    }
    const hint = $('#protocolHint');
    if (hint) hint.textContent = protocolHint(next);
    validateBaseHint();
    syncDirty();
  });

  on('#fEnabled', 'change', async (e) => {
    d.enabled = e.target.checked;
    e.target.setAttribute('aria-checked', String(d.enabled));

    if (!d.id) {
      updateHeadStatus();
      return;
    }

    const previous = !d.enabled;
    e.target.disabled = true;
    try {
      const r = await api(`/api/connections/${encodeURIComponent(d.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: d.enabled }),
      });
      state.connections = r.view.connections;
      state.activeId = r.view.activeId;
      toast(d.enabled ? '已启用' : '已停用，模型列表里不再出现');
      state.baseline = signature(d);
      syncDirty();
      renderList();
      updateHeadStatus();
    } catch (err) {
      d.enabled = previous;
      e.target.checked = previous;
      toast(err.message, 'bad');
    } finally {
      e.target.disabled = false;
    }
  });

  on('#fReset', 'click', () => {
    const p = presetOf(d.preset);
    if (!p) return;
    d.baseUrl = p.baseUrl;
    d.models = [...p.models];
    d.model = p.defaultModel;
    d.protocol = p.protocol;
    state.test = null;
    render();
    toast('已恢复预设');
  });

  on('#fAddModel', 'click', () => {
    if ($('#fModelInput')) {
      $('#fModelInput').focus();
      return;
    }
    const tools = $('.conn-model-tools');
    const wrap = document.createElement('div');
    wrap.className = 'conn-model-add';
    wrap.innerHTML = `<input id="fModelInput" placeholder="模型 ID，回车添加" spellcheck="false" autocomplete="off" />
      <button type="button" class="conn-inline-btn" id="fModelAdd">添加</button>`;
    tools.parentElement.insertBefore(wrap, tools);
    $('#fModelInput').focus();
    $('#fModelInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addModelFromInput();
      }
      if (e.key === 'Escape') wrap.remove();
    });
    $('#fModelAdd').addEventListener('click', addModelFromInput);
  });

  on('#fFetch', 'click', fetchModels);
  on('#fTest', 'click', testModel);
  on('#fSave', 'click', () => save(false));
  on('#fActivate', 'click', () => save(true));

  on('#fDelete', 'click', async () => {
    if (!d.id) return;
    if (!confirm(`删除「${d.label}」？Key 会一起从本机删除，平台上的 Key 不受影响。`)) return;
    try {
      await api(`/api/connections/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
      toast('已删除');
      state.selected = null;
      state.draft = null;
      state.fresh = false;
      state.view = 'empty';
      await loadAll();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  on('#fCancel', 'click', () => {
    state.fresh = false;
    state.draft = null;
    state.baseline = '';
    state.selected = null;
    state.view = state.connections.length ? 'detail' : 'empty';
    if (state.connections.length) {
      const c = state.connections[0];
      state.selected = c.id;
      state.draft = fromConnection(c);
      state.baseline = signature(state.draft);
    }
    render();
  });
}

/* ----------------------------- 交互：脏状态 ----------------------------- */

function syncDirty() {
  const d = state.draft;
  if (!d) return;
  const dirty = isDirty();
  const dot = $('#dirtyDot');
  if (dot) dot.hidden = !dirty && Boolean(d.id);
  const hint = $('#saveHint');
  if (hint) hint.textContent = !d.id ? '还没有保存' : dirty ? '有未保存的改动' : '所有改动已保存';
  const btn = $('#fSave');
  if (btn) {
    btn.disabled = state.saving || (Boolean(d.id) && !dirty);
    if (!state.saving) btn.textContent = d.id ? (dirty ? '保存更改' : '已保存') : '保存并设为当前';
  }
  const act = $('#fActivate');
  if (act) act.disabled = state.saving;
}

function updateHeadStatus() {
  const d = state.draft;
  if (!d) return;
  const st = statusOf(d);
  const pill = $('.conn-card-head .conn-pill');
  if (pill) {
    pill.className = `conn-pill ${st.cls}`;
    pill.textContent = st.text;
  }
}

function validateBaseHint() {
  const d = state.draft;
  const hint = $('#baseHint');
  if (!d || !hint) return;
  const value = d.baseUrl.trim();
  let problem = '';
  if (value) {
    try {
      const url = new URL(value);
      if (url.search || url.hash) problem = 'Base URL 不要带查询参数或 # 片段';
      else if (
        /\/(chat\/completions|responses|messages)$/i.test(url.pathname.replace(/\/+$/, '')) ||
        /:generateContent$/i.test(url.pathname)
      ) {
        problem = '这里只填到版本号，具体端点（/chat/completions 等）由 Guys 自己拼';
      } else if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        problem = '只支持 http:// 或 https://';
      }
    } catch {
      problem = '还不是合法网址，需要以 http:// 或 https:// 开头';
    }
  }
  hint.innerHTML = problem
    ? `<span class="hint-bad">${esc(problem)}</span>`
    : `填到版本号为止，不要带 <code>${esc(protocolPath(d.protocol))}</code>；请求路径由 Guys 自己拼。`;
}

/* ----------------------------- 交互：测活 / 拉模型 ----------------------------- */

async function testModel() {
  const d = state.draft;
  if (!d) return;
  if (!d.baseUrl) return toast('先填 Base URL', 'bad');
  if (!d.model) return toast('先选一个默认模型', 'bad');
  if (!d.apiKey && !d.hasKey) return toast('先填 API Key', 'bad');

  state.testing = true;
  state.test = null;
  const btn = $('#fTest');
  const box = $('#fResult');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '测试中…';
  }
  if (box) box.innerHTML = '<div class="conn-result pending">正在发一条 16 token 的 ping…</div>';

  try {
    const r = await api('/api/connections/test', {
      method: 'POST',
      body: JSON.stringify({
        id: d.id || undefined,
        baseUrl: d.baseUrl,
        protocol: d.protocol,
        model: d.model,
        apiKey: d.apiKey || undefined,
        record: !isDirty(),
      }),
    });
    state.test = r;
    if (d.id && !isDirty()) {
      // 不管成功失败都回写「上次验证」，失败也要让人看见时间
      const view = await api('/api/connections');
      state.connections = view.connections;
      const fresh = state.connections.find((c) => c.id === d.id);
      if (fresh) {
        d.lastTest = fresh.lastTest;
        d.hasKey = fresh.hasKey;
        d.keyHint = fresh.keyHint;
      }
      const row = $('#verifiedRow');
      if (row) row.innerHTML = verifiedOf(d);
      renderList();
    }
  } catch (err) {
    state.test = { ok: false, latencyMs: 0, error: err.message };
  }

  state.testing = false;
  if (box) box.innerHTML = renderTestResult();
  if (btn) {
    btn.disabled = false;
    btn.textContent = '测试模型';
  }
  bindCopyButtons();
}

async function fetchModels() {
  const d = state.draft;
  if (!d) return;
  if (!d.baseUrl) return toast('先填 Base URL', 'bad');
  if (!d.apiKey && !d.hasKey) return toast('先填 API Key', 'bad');

  state.loadingModels = true;
  const btn = $('#fFetch');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '拉取中…';
  }
  try {
    const r = await api('/api/connections/models', {
      method: 'POST',
      body: JSON.stringify({
        id: d.id || undefined,
        baseUrl: d.baseUrl,
        protocol: d.protocol,
        apiKey: d.apiKey || undefined,
      }),
    });
    if (r.error && !(r.models ?? []).length) throw new Error(r.error);
    const merged = [...new Set([...(r.models ?? []), ...(d.models ?? [])])];
    d.models = merged;
    if (!d.model || !merged.includes(d.model)) d.model = merged[0] ?? d.model;
    renderChips();
    syncDirty();
    toast(
      r.error ? `拉到 ${r.models.length} 个（${r.error}）` : merged.length ? `拉到 ${r.models.length} 个模型` : '平台没返回模型',
      r.error ? 'bad' : '',
    );
  } catch (err) {
    toast(`拉取失败：${err.message}`, 'bad');
  } finally {
    state.loadingModels = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '从平台拉取';
    }
  }
}

function bindCopyButtons() {
  $$('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        toast('端点已复制');
      } catch {
        toast('复制失败，请手动选择', 'bad');
      }
    });
  });
}

/* ----------------------------- 保存 / 启用 ----------------------------- */

async function save(activate) {
  const d = state.draft;
  if (!d || state.saving) return;
  if (!d.baseUrl) {
    $('#fBase')?.focus();
    return toast('先填 Base URL', 'bad');
  }
  try {
    const url = new URL(d.baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http:// 或 https://');
    if (url.search || url.hash) throw new Error('Base URL 不要带查询参数或 # 片段');
    if (
      /\/(chat\/completions|responses|messages)$/i.test(url.pathname.replace(/\/+$/, '')) ||
      /:generateContent$/i.test(url.pathname)
    ) {
      throw new Error('Base URL 只填到版本号，具体端点由 Guys 自己拼');
    }
  } catch (err) {
    $('#fBase')?.focus();
    return toast(err.message, 'bad');
  }
  if (!d.model) return toast('先选一个默认模型', 'bad');
  if (!d.id && !d.apiKey) {
    $('#fKey')?.focus();
    return toast('新连接需要一把 Key', 'bad');
  }

  state.saving = true;
  syncDirty();
  const primary = $('#fSave');
  if (primary) {
    primary.disabled = true;
    primary.textContent = '保存中…';
  }

  const body = {
    label: d.label || '未命名连接',
    provider: d.provider,
    protocol: d.protocol,
    baseUrl: d.baseUrl,
    model: d.model,
    models: d.models,
    enabled: d.enabled,
    preset: d.preset,
    note: d.note,
  };
  if (d.apiKey) body.apiKey = d.apiKey;

  try {
    const r = d.id
      ? await api(`/api/connections/${encodeURIComponent(d.id)}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        })
      : await api('/api/connections', { method: 'POST', body: JSON.stringify(body) });

    const saved = r.connection;
    const firstOne = !r.view?.activeId && (r.view?.connections?.length ?? 0) === 1;
    state.connections = r.view?.connections ?? state.connections;
    state.activeId = r.view?.activeId ?? state.activeId;
    state.selected = saved.id;
    state.fresh = false;
    state.draft = fromConnection(saved);
    state.draft.apiKey = d.apiKey; // 刚填的 Key 留在内存里，方便紧接着测试
    state.draft.hasKey = Boolean(saved.hasKey || d.apiKey);
    state.draft.keyHint = saved.keyHint;
    state.baseline = signature(state.draft);
    state.test = null;

    if (activate || firstOne) {
      const activated = await api(`/api/connections/${encodeURIComponent(saved.id)}/activate`, { method: 'POST' });
      state.activeId = saved.id;
      if (activated.view) {
        state.connections = activated.view.connections;
        state.activeId = activated.view.activeId ?? saved.id;
      }
      toast(activate ? '已保存，并设为当前模型' : '已保存，第一条连接自动设为当前');
    } else {
      toast('已保存');
    }
    state.saving = false;
    render();
  } catch (err) {
    state.saving = false;
    syncDirty();
    toast(err.message, 'bad');
  }
}

async function useEnv(model) {
  if (!model.available) {
    toast(model.reason || '这个 provider 没配 Key', 'bad');
    return;
  }
  try {
    await api('/api/model', { method: 'POST', body: JSON.stringify({ provider: model.provider }) });
    toast(`已切到 ${model.label}`);
    state.selected = null;
    state.draft = null;
    await loadAll();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

/* ----------------------------- 主题 / 快捷键 / 启动 ----------------------------- */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#btnTheme').textContent = theme === 'dark' ? '浅色' : '深色';
  localStorage.setItem('guys.theme', theme);
}

function initTheme() {
  applyTheme(localStorage.getItem('guys.theme') || 'auto');
}

$('#btnTheme').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

$('#btnAdd').addEventListener('click', openAdd);

$('#search').addEventListener('input', (e) => {
  state.query = e.target.value;
  renderList();
});

document.addEventListener('keydown', (e) => {
  const meta = e.metaKey || e.ctrlKey;
  if (meta && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openAdd();
    return;
  }
  if (meta && e.key.toLowerCase() === 's') {
    if (state.view === 'detail') {
      e.preventDefault();
      void save(false);
    }
    return;
  }
  if (e.key === 'Escape') {
    if (state.view === 'add') {
      e.preventDefault();
      closeAdd();
    }
    return;
  }
  if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT') {
    e.preventDefault();
    $('#search').focus();
  }
});

window.addEventListener('beforeunload', (e) => {
  if (isDirty() || (state.fresh && state.draft?.apiKey)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

initTheme();
loadAll();
