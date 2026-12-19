/* 扩展与运维页 ---------------------------------------------------------
 * 全部数据都从已有 API 读，页面自身不缓存业务状态：
 * 改完就重新拉一次，避免界面和真实配置各说各话。
 */

const $ = (sel) => document.querySelector(sel);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  // 允许 h('div', null, ...)：null 对 Object.entries 会直接抛，这里收口成 {}
  props = props ?? {};
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* ---------- token ---------- */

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
function toast(message, bad = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `set-toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3200);
}

/* ---------- 主题 ---------- */

function applyTheme() {
  const theme = localStorage.getItem('guys.theme') || 'auto';
  document.documentElement.dataset.theme = theme === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  const btn = $('#btnTheme');
  if (btn) btn.textContent = theme === 'auto' ? '跟随系统' : theme === 'dark' ? '浅色' : '深色';
}

function cycleTheme() {
  const now = localStorage.getItem('guys.theme') || 'auto';
  const next = now === 'auto' ? 'dark' : now === 'dark' ? 'light' : 'auto';
  localStorage.setItem('guys.theme', next);
  applyTheme();
}

/* ---------- 卡片骨架 ---------- */

function card(key, title, tag, actions, note, body) {
  return h(
    'section',
    { class: 'set-card', id: key },
    h('div', { class: 'set-card-head' }, h('h2', { text: title }), tag ? h('span', { class: 'set-tag', text: tag }) : null, actions ? h('div', { class: 'set-actions' }, ...actions) : null),
    note ? h('p', { class: 'set-note', text: note }) : null,
    body,
  );
}

const NAV = [
  ['catalog', '模型目录'],
  ['mcp', 'MCP 服务'],
  ['hooks', '工具钩子'],
  ['tenants', '租户与权限'],
  ['audit', '审计导出'],
  ['health', '健康与 SLO'],
];

function drawNav() {
  $('#nav').replaceChildren(...NAV.map(([id, label]) => h('a', { href: `#${id}`, text: label })));
}

/* ---------- 各卡片 ---------- */

function sourceLabel(source) {
  return source === 'seed' ? '预置加密文件' : source === 'cache' ? '本地缓存' : source === 'live' ? '实时同步' : String(source ?? '—');
}

function catalogCard(status) {
  const syncBtn = h('button', {
    class: 'btn primary',
    text: '立即同步',
    onclick: async (e) => {
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = '同步中…';
      try {
        const d = await api('/api/catalog/sync', { method: 'POST', body: {} });
        toast(`已同步 ${d.providers} 家 / ${d.models} 个模型`);
        await refresh();
      } catch (err) {
        toast(`同步失败：${err.message}（旧目录仍然可用）`, true);
      } finally {
        e.currentTarget.disabled = false;
        e.currentTarget.textContent = '立即同步';
      }
    },
  });

  const kv = h(
    'dl',
    { class: 'set-kv' },
    h('dt', { text: '来源' }),
    h('dd', { text: `${sourceLabel(status?.source)}${status?.loaded === false ? '（未加载）' : ''}` }),
    h('dt', { text: '规模' }),
    h('dd', { text: `${status?.providers ?? 0} 家连接商 · ${status?.models ?? 0} 个模型` }),
    h('dt', { text: '同步时间' }),
    h('dd', { text: status?.fetchedAt ? new Date(status.fetchedAt).toLocaleString('zh-CN') : '还没同步过' }),
    h('dt', { text: '指纹' }),
    h('dd', { class: 'mono', text: status?.digest ?? '—' }),
    status?.error ? h('dt', { text: '最近错误' }) : null,
    status?.error ? h('dd', { text: status.error }) : null,
  );

  return card(
    'catalog',
    '模型目录',
    'models.dev',
    [syncBtn],
    '连接页的连接商、模型 id、上下文窗口与计价都来自这里。同步失败不会覆盖旧目录；预置文件是加密快照，离线也能开箱用。',
    kv,
  );
}

/**
 * 每个 MCP 工具一行，点「试调用」展开参数框。
 * 目的不是"再来一个调试工具"，而是让用户接完 server 立刻知道它到底能干什么、
 * 参数怎么填、返回长什么样——否则只能起一个任务去赌。
 */
function mcpToolsSection(tools) {
  if (!tools.length) return null;
  const byServer = new Map();
  for (const t of tools) {
    if (!byServer.has(t.server)) byServer.set(t.server, []);
    byServer.get(t.server).push(t);
  }

  const rows = [];
  for (const [server, list] of byServer) {
    rows.push(h('div', { class: 'set-group', text: `${server} · ${list.length} 个工具` }));
    for (const t of list) {
      const output = h('pre', { class: 'set-out', hidden: true });
      const argsBox = h('textarea', {
        class: 'set-args',
        rows: 3,
        spellcheck: 'false',
        'aria-label': `${t.name} 的参数`,
        placeholder: '{}',
        hidden: true,
      });
      argsBox.value = exampleArgs(t.parameters);
      const runBtn = h('button', { class: 'btn primary', text: '执行', hidden: true });
      const meta = h('span', { class: 'set-sub', text: '' });

      const run = async () => {
        runBtn.disabled = true;
        meta.textContent = '调用中…';
        output.hidden = false;
        output.textContent = '';
        output.classList.remove('bad');
        try {
          const raw = argsBox.value.trim() || '{}';
          JSON.parse(raw); // 先在本地报语法错，别把坏 JSON 发到服务端
          const r = await api('/api/mcp/call', { method: 'POST', body: { server, tool: t.name, args: raw } });
          output.textContent = `${r.ok ? '✓' : '✗'} ${r.ms} ms\n${r.output || '(空结果)'}`;
          if (!r.ok) output.classList.add('bad');
          meta.textContent = `${r.ms} ms`;
        } catch (err) {
          output.textContent = `✗ ${err.message}`;
          output.classList.add('bad');
          meta.textContent = '失败';
        } finally {
          runBtn.disabled = false;
        }
      };
      runBtn.addEventListener('click', () => void run());

      const toggle = h('button', {
        class: 'btn',
        text: '试调用',
        title: t.connected ? '直接调用一次这个工具' : '这个 server 未连接，调用会失败',
        onclick: () => {
          const open = argsBox.hidden;
          argsBox.hidden = !open;
          runBtn.hidden = !open;
          if (!open) output.hidden = true;
          if (open) argsBox.focus();
        },
      });

      rows.push(
        h(
          'div',
          { class: 'set-row set-row-tool' },
          h('span', { class: `set-dot ${t.connected ? 'ok' : 'off'}` }),
          h(
            'div',
            { class: 'set-grow' },
            h('div', { class: 'set-name', text: t.name }),
            h('div', { class: 'set-sub', text: `${t.description || '(无描述)'} · ${t.risk}` }),
          ),
          meta,
          toggle,
        ),
        h('div', { class: 'set-tool-io' }, argsBox, h('div', { class: 'set-actions' }, runBtn), output),
      );
    }
  }

  return h('div', { class: 'set-tools' }, ...rows);
}

/** 从参数 schema 里拼一个能直接跑的示例：有 required 就只填 required */
function exampleArgs(schema) {
  try {
    const props = schema?.properties ?? {};
    const required = Array.isArray(schema?.required) ? schema.required : Object.keys(props);
    const out = {};
    for (const key of required) {
      const p = props[key] ?? {};
      if (p.default !== undefined) out[key] = p.default;
      else if (p.type === 'number' || p.type === 'integer') out[key] = 0;
      else if (p.type === 'boolean') out[key] = false;
      else if (p.type === 'array') out[key] = [];
      else out[key] = '';
    }
    return Object.keys(out).length ? JSON.stringify(out, null, 2) : '{}';
  } catch {
    return '{}';
  }
}

function mcpCard(view) {
  // 配置来自 configs（显示「连的是什么」），连接结果来自 servers（同序）
  const servers = (view?.configs ?? []).map((s) => ({ ...s, enabled: s.enabled !== false }));
  const statusBy = new Map((view?.servers ?? []).map((s) => [s.name, s]));

  const rows = servers.length
    ? servers.map((srv) => {
        const status = statusBy.get(srv.name) ?? {};
        const on = status.connected;
        return h(
          'div',
          { class: 'set-row' },
          h('span', { class: `set-dot ${on ? 'ok' : status.error ? 'bad' : 'off'}`, title: on ? '已连接' : status.error ?? '未连接' }),
          h(
            'div',
            { class: 'set-grow' },
            h('div', { class: 'set-name', text: srv.name }),
            h('div', {
              class: 'set-sub',
              text: `${srv.type}${srv.command ? ` · ${srv.command} ${(srv.args ?? []).join(' ')}` : srv.url ? ` · ${srv.url}` : ''}${on ? ` · ${status.tools ?? 0} 个工具` : status.error ? ` · ${status.error}` : ''}`,
            }),
          ),
          h('button', {
            class: 'btn danger',
            text: '移除',
            onclick: () => void saveServers(servers.filter((x) => x.name !== srv.name)),
          }),
        );
      })
    : [h('p', { class: 'set-empty', text: '还没有接 MCP server。接上以后，它的工具会以 mcp__<server>__<tool> 出现在任务里，默认走审批闸口。' })];

  const nameInput = h('input', { placeholder: '名字，例如 filesystem', 'aria-label': 'MCP server 名字' });
  const typeSelect = h('select', { 'aria-label': '传输方式' }, h('option', { value: 'stdio', text: 'stdio（子进程）' }), h('option', { value: 'http', text: 'http（Streamable）' }));
  const targetInput = h('input', { placeholder: '命令或 URL：npx -y @modelcontextprotocol/server-filesystem .', 'aria-label': '命令或 URL', class: 'set-wide' });

  return card(
    'mcp',
    'MCP 服务',
    'Model Context Protocol',
    [
      h('button', {
        class: 'btn',
        text: '重新连接全部',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api('/api/mcp/reconnect', { method: 'POST', body: {} });
            toast('已重新连接');
            await refresh();
          } catch (err) {
            toast(err.message, true);
          } finally {
            e.currentTarget.disabled = false;
          }
        },
      }),
    ],
    'stdio 只继承清洗过的环境变量（不含任何模型 Key）；MCP 工具默认 medium 风险，写操作会被审批拦一下。',
    h(
      'div',
      null,
      ...rows,
      view?.tools?.length
        ? h('details', { class: 'set-details', open: view.tools.length <= 6 ? true : null },
            h('summary', { text: `工具清单（${view.tools.length}）—— 可逐个试调用` }),
            mcpToolsSection(view.tools) ?? h('p', { class: 'set-empty', text: '没有工具' }),
          )
        : null,
      h(
        'div',
        { class: 'set-form' },
        nameInput,
        typeSelect,
        targetInput,
        h(
          'div',
          { class: 'set-actions' },
          h('button', {
            class: 'btn primary',
            text: '添加并连接',
            onclick: async (e) => {
              const name = nameInput.value.trim();
              const target = targetInput.value.trim();
              if (!name) return toast('先起个名字（它会成为工具前缀）', true);
              if (!target) return toast('填命令或 URL', true);
              if (servers.some((s) => s.name === name)) return toast('这个名字已经存在', true);
              e.currentTarget.disabled = true;
              try {
                if (typeSelect.value === 'http') {
                  await saveServers([...servers, { name, type: 'http', url: target }]);
                } else {
                  const parts = target.split(/\s+/);
                  await saveServers([...servers, { name, type: 'stdio', command: parts[0], args: parts.slice(1) }]);
                }
                toast(`已添加 ${name}，连接结果见列表`);
                await refresh();
              } finally {
                e.currentTarget.disabled = false;
              }
            },
          }),
        ),
      ),
    ),
  );
}

async function saveServers(servers) {
  try {
    const d = await api('/api/mcp', { method: 'POST', body: { servers } });
    const bad = (d.failed ?? []).map((e) => `${e.name}: ${e.error}`).join('；');
    if (bad) toast(`已保存，但有连接失败：${bad}`, true);
    else toast('已保存');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

function hooksCard(config) {
  const pre = config?.preToolUse ?? [];
  const post = config?.postToolUse ?? [];

  const renderList = (list, phase) =>
    list.length
      ? list.map((hook, i) =>
          h(
            'div',
            { class: 'set-row' },
            h('span', { class: 'set-badge', text: phase === 'pre' ? '执行前' : '执行后' }),
            h(
              'div',
              { class: 'set-grow' },
              h('div', { class: 'set-name', text: hook.matcher || '所有工具' }),
              h('div', { class: 'set-sub', text: hook.command }),
            ),
            h('button', {
              class: 'btn danger',
              text: '移除',
              onclick: () => void saveHooks(phase, list.filter((_, idx) => idx !== i)),
            }),
          ),
        )
      : [h('p', { class: 'set-empty', text: phase === 'pre' ? '没有执行前钩子。' : '没有执行后钩子。' })];

  const phaseSelect = h('select', { 'aria-label': '阶段' }, h('option', { value: 'pre', text: '执行前（退出码 2 阻止）' }), h('option', { value: 'post', text: '执行后（只观测）' }));
  const matcher = h('input', { placeholder: '工具正则，留空=全部（^shell\\.run$）', 'aria-label': '工具名正则' });
  const command = h('input', { placeholder: '命令，例如 pnpm lint --fix', 'aria-label': '要执行的命令', class: 'set-wide' });

  return card(
    'hooks',
    '工具钩子',
    'pre / post',
    null,
    'Policy 管「能不能做」，钩子管「做之前/之后还要做什么」。执行前钩子退出码 2 即阻止，并把 stderr 作为拒绝理由回给模型；其他非零只记警告。',
    h(
      'div',
      null,
      h('div', { class: 'set-sub', style: 'margin-top:6px' }, h('strong', { text: '执行前（preToolUse）' })),
      ...renderList(pre, 'pre'),
      h('div', { class: 'set-sub', style: 'margin-top:10px' }, h('strong', { text: '执行后（postToolUse）' })),
      ...renderList(post, 'post'),
      h(
        'div',
        { class: 'set-form' },
        phaseSelect,
        matcher,
        command,
        h(
          'div',
          { class: 'set-actions' },
          h('button', {
            class: 'btn primary',
            text: '添加钩子',
            onclick: async (e) => {
              const cmd = command.value.trim();
              if (!cmd) return toast('命令不能为空', true);
              const hook = { command: cmd, ...(matcher.value.trim() ? { matcher: matcher.value.trim() } : {}) };
              e.currentTarget.disabled = true;
              try {
                if (phaseSelect.value === 'pre') await saveHooks('pre', [...pre, hook]);
                else await saveHooks('post', [...post, hook]);
                toast('已保存');
                await refresh();
              } finally {
                e.currentTarget.disabled = false;
              }
            },
          }),
        ),
      ),
    ),
    config?.path ? h('p', { class: 'set-note', text: `配置文件：${config.path}` }) : null,
  );
}

async function saveHooks(phase, list) {
  try {
    // 接口要求同时给两段，所以先把另一段读出来再发，避免「改一段清掉另一段」
    const current = await api('/api/hooks');
    await api('/api/hooks', {
      method: 'POST',
      body: {
        preToolUse: phase === 'pre' ? list : (current.preToolUse ?? []),
        postToolUse: phase === 'post' ? list : (current.postToolUse ?? []),
      },
    });
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

function tenantsCard(view) {
  const list = view?.tenants ?? [];
  const current = view?.current ?? {};

  const rows = list.length
    ? list.map((t) =>
        h(
          'div',
          { class: 'set-row' },
          h('span', { class: `set-badge ${t.role}`, text: t.role }),
          h(
            'div',
            { class: 'set-grow' },
            h('div', { class: 'set-name', text: `${t.name}${t.id === current.id ? '（当前）' : ''}` }),
            h('div', { class: 'set-sub', text: `${t.id} · 令牌 ${t.tokenHint ?? ''}${t.note ? ` · ${t.note}` : ''}` }),
          ),
          t.id === current.id
            ? null
            : h('button', {
                class: 'btn danger',
                text: '删除',
                onclick: async () => {
                  if (!confirm(`删除租户「${t.name}」？它的令牌马上失效。`)) return;
                  try {
                    await api(`/api/tenants/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
                    toast('已删除');
                    await refresh();
                  } catch (err) {
                    toast(err.message, true);
                  }
                },
              }),
        ),
      )
    : [h('p', { class: 'set-empty', text: '只有默认租户。同一个工作台要给团队用时，在这里加人。' })];

  const nameInput = h('input', { placeholder: '名字，例如 设计组', 'aria-label': '租户名字' });
  const roleSelect = h('select', { 'aria-label': '角色' }, h('option', { value: 'operator', text: 'operator · 能发任务、能审批' }), h('option', { value: 'viewer', text: 'viewer · 只能看' }), h('option', { value: 'admin', text: 'admin · 能改一切配置' }));
  const noteInput = h('input', { placeholder: '备注（谁的机器/哪个团队，可空）', 'aria-label': '备注' });

  return card(
    'tenants',
    '租户与权限',
    `${list.length + 1} 个`,
    null,
    '同进程是权限与归属隔离：各自的令牌、任务列表、审计记录。要「互不可见」用 GUYS_TENANT 一租户一进程（compose 里有示例）。',
    h(
      'div',
      null,
      ...rows,
      view?.tools?.length
        ? h('details', { class: 'set-details', open: view.tools.length <= 6 ? true : null },
            h('summary', { text: `工具清单（${view.tools.length}）—— 可逐个试调用` }),
            mcpToolsSection(view.tools) ?? h('p', { class: 'set-empty', text: '没有工具' }),
          )
        : null,
      h(
        'div',
        { class: 'set-form' },
        nameInput,
        roleSelect,
        noteInput,
        h(
          'div',
          { class: 'set-actions' },
          h('button', {
            class: 'btn primary',
            text: '创建租户',
            onclick: async (e) => {
              const name = nameInput.value.trim();
              if (!name) return toast('名字不能为空', true);
              e.currentTarget.disabled = true;
              try {
                const d = await api('/api/tenants', { method: 'POST', body: { name, role: roleSelect.value, note: noteInput.value.trim() || undefined } });
                // 顺序很关键：refresh 会重建卡片，先显示令牌再刷新会被冲掉
                await refresh();
                showSecret(d.tenant);
              } catch (err) {
                toast(err.message, true);
              } finally {
                e.currentTarget.disabled = false;
              }
            },
          }),
        ),
      ),
    ),
  );
}

/** 新令牌只回显一次：给完就只剩前缀，这是故意的 */
function showSecret(tenant) {
  const old = $('#tenantSecret');
  if (old) old.remove();
  const box = h(
    'div',
    { class: 'set-secret', id: 'tenantSecret' },
    h('div', { text: `租户「${tenant.name}」的令牌（只显示这一次，复制走）：` }),
    h('code', { text: tenant.token }),
    h(
      'div',
      { style: 'margin-top:8px' },
      h('button', {
        class: 'btn',
        text: '复制',
        onclick: () => {
          void navigator.clipboard?.writeText(tenant.token).then(() => toast('已复制'), () => toast('复制失败，手动选一下吧', true));
        },
      }),
    ),
  );
  $('#tenants').append(box);
}

function auditCard() {
  const rangeSelect = h('select', { 'aria-label': '时间范围' }, h('option', { value: '7', text: '最近 7 天' }), h('option', { value: '30', text: '最近 30 天' }), h('option', { value: '0', text: '全部' }));
  const scopeSelect = h('select', { 'aria-label': '范围' }, h('option', { value: 'mine', text: '我的租户' }), h('option', { value: 'all', text: '全部租户（仅 admin）' }));

  const download = async (format, btn) => {
    btn.disabled = true;
    try {
      const days = Number(rangeSelect.value);
      const params = new URLSearchParams({ format });
      if (days > 0) params.set('from', String(Date.now() - days * 86_400_000));
      if (scopeSelect.value === 'all') params.set('tenant', 'all');
      const token = bearerToken();
      const res = await fetch(`/api/audit/export?${params.toString()}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const blob = await res.blob();
      const name = `guys-audit-${new Date().toISOString().slice(0, 10)}.${format === 'csv' ? 'csv' : 'jsonl'}`;
      const link = h('a', { href: URL.createObjectURL(blob), download: name, style: 'display:none' });
      document.body.append(link);
      link.click();
      setTimeout(() => {
        URL.revokeObjectURL(link.href);
        link.remove();
      }, 4000);
      toast(`已导出 ${name}`);
    } catch (err) {
      toast(`导出失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  };

  return card(
    'audit',
    '审计导出',
    'CSV / JSONL',
    null,
    '导出的是事实：任务创建与状态、审批、工具调用与结果、并发冲突、收到的消息。模型增量不进审计——那是噪声，不是行为记录。',
    h(
      'div',
      null,
      h(
        'div',
        { class: 'set-form' },
        rangeSelect,
        scopeSelect,
        h(
          'div',
          { class: 'set-actions' },
          h('button', { class: 'btn primary', text: '导出 CSV', onclick: (e) => void download('csv', e.currentTarget) }),
          h('button', { class: 'btn', text: '导出 JSONL', onclick: (e) => void download('jsonl', e.currentTarget) }),
        ),
      ),
    ),
  );
}

function healthCard(slo, sandbox) {
  const objectives = (slo?.objectives ?? []).map((o) =>
    h(
      'div',
      { class: 'set-slo-row' },
      h('span', { text: o.name }),
      h('span', { class: 'set-mark', text: o.target }),
      h('span', { class: `set-mark ${o.ok ? 'ok' : 'bad'}`, text: `${o.actual} ${o.ok ? '✓' : '✗'}` }),
    ),
  );

  const summary = h(
    'dl',
    { class: 'set-kv' },
    h('dt', { text: '任务' }),
    h('dd', { text: `${slo?.window?.tasks ?? 0} 个` }),
    h('dt', { text: '成功率' }),
    h('dd', { text: `${((slo?.successRate ?? 1) * 100).toFixed(1)}%` }),
    h('dt', { text: '耗时 p50/p95' }),
    h('dd', { text: `${fmtMs(slo?.p50Ms)} / ${fmtMs(slo?.p95Ms)}` }),
    h('dt', { text: '审批' }),
    h('dd', { text: `待 ${slo?.approvals?.pending ?? 0} · 通过 ${slo?.approvals?.approved ?? 0} · 拒绝 ${slo?.approvals?.rejected ?? 0}` }),
    h('dt', { text: '沙箱' }),
    h('dd', { text: sandboxLabel(sandbox) }),
  );

  return card(
    'health',
    '健康与 SLO',
    '实时',
    [h('a', { class: 'btn', href: '/metrics', target: '_blank', text: 'Prometheus 指标' })],
    '指标从当前进程状态算，不引外部时序库；耗时只统计已结束的任务，跑着的不算进去。',
    h('div', null, summary, h('div', { class: 'set-slo', style: 'margin-top:14px' }, ...objectives)),
  );
}

function fmtMs(ms) {
  if (!ms) return '0 秒';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  return `${(ms / 60_000).toFixed(1)} 分钟`;
}

function sandboxLabel(info) {
  const mode = info?.mode ?? '—';
  const map = { docker: 'docker 容器（硬隔离）', namespace: 'Linux 命名空间（硬隔离）', process: '进程配额（兜底，无文件系统隔离）', none: '无隔离' };
  return map[mode] ?? mode;
}

/* ---------- 装载 ---------- */

async function refresh() {
  const main = $('#main');
  try {
    const [status, pathInfo, mcp, mcpTools, hooks, tenants, slo, sandbox] = await Promise.all([
      api('/api/catalog/status').catch(() => null),
      api('/api/status').catch(() => ({})),
      api('/api/mcp').catch(() => ({ servers: [], configs: [], tools: [] })),
      api('/api/mcp/tools').catch(() => ({ tools: [] })),
      api('/api/hooks').catch(() => ({})),
      api('/api/tenants').catch(() => ({ tenants: [] })),
      api('/api/slo').catch(() => null),
      api('/api/sandbox').catch(() => null),
    ]);
    void pathInfo;
    main.replaceChildren(
      catalogCard(status),
      mcpCard({ ...mcp, tools: mcpTools?.tools ?? [] }),
      hooksCard(hooks),
      tenantsCard(tenants),
      auditCard(),
      healthCard(slo, sandbox),
    );
  } catch (err) {
    main.replaceChildren(h('div', { class: 'set-error', text: `读取失败：${err.message}（令牌可能不对，用 ?token= 打开本页）` }));
  }
}

function boot() {
  applyTheme();
  drawNav();
  $('#btnTheme').addEventListener('click', cycleTheme);
  $('#btnReload').addEventListener('click', () => void refresh());
  void refresh();
}

boot();
