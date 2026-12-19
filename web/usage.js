/* ============================================================
   Guys · 用量与成本页
   数据：GET /api/usage?days=7|30
   图表：手写 SVG —— 折线（输入 / 缓存读 / 输出）+ 环形（按模型占比）
   不引图表库：三根线、一圈弧，引一个 200KB 的库不值
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);

const state = {
  days: 30,
  data: null,
  loading: false,
};

const SERIES = [
  { key: 'input', name: '输入（未缓存）', color: 'var(--accent)' },
  { key: 'cacheRead', name: '缓存读', color: 'var(--ok)' },
  { key: 'output', name: '输出', color: 'var(--info)' },
];

const PIE_COLORS = [
  '#d97757',
  '#8a9a5b',
  '#56718c',
  '#b08968',
  '#7d6b91',
  '#c9a227',
  '#9c6b5a',
  '#6d8f8a',
];

const toastEl = $('#toast');
let toastTimer = 0;

function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 2400);
}

async function api(path) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

/* ---------------------------- 格式化 ---------------------------- */

function fmtTokens(n) {
  const v = Math.round(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}k`;
  return String(v);
}

function fmtExact(n) {
  return Math.round(n || 0).toLocaleString('en-US');
}

function fmtUsd(v) {
  const n = v || 0;
  if (n <= 0) return '$0';
  // 小额保留 4 位（<1 分钱），其余统一两位，避免同一列里 $0.920 / $5.41 混排
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtPct(v) {
  return `${((v || 0) * 100).toFixed(1)}%`;
}

function fmtDay(date) {
  const [, m, d] = date.split('-');
  return `${Number(m)}/${Number(d)}`;
}

function fmtClock(ts) {
  const d = new Date(ts);
  return `${`${d.getMonth() + 1}`.padStart(2, '0')}/${`${d.getDate()}`.padStart(2, '0')} ${`${d.getHours()}`.padStart(2, '0')}:${`${d.getMinutes()}`.padStart(2, '0')}`;
}

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const svgEl = (tag, props = {}) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    el.setAttribute(k, String(v));
  }
  return el;
};

/* ---------------------------- 折线图 ---------------------------- */

function niceMax(value) {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const scaled = value / base;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return step * base;
}

function renderLineChart(host, series, days) {
  host.replaceChildren();
  const width = Math.max(360, host.clientWidth || 720);
  const height = 260;
  const pad = { top: 12, right: 10, bottom: 26, left: 46 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const points = series[0]?.values ?? [];
  const maxRaw = Math.max(...series.flatMap((s) => s.values), 0);
  if (points.length === 0 || maxRaw === 0) {
    host.append(h('div', { class: 'chart-empty', text: '这段时间还没有调用记录。跑一个任务，这里就会有数。' }));
    return;
  }
  const max = niceMax(maxRaw);

  const x = (i) => pad.left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v) => pad.top + innerH - (v / max) * innerH;

  const svg = svgEl('svg', {
    class: 'chart',
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': '每日 token 用量',
  });

  // 横向网格 + y 轴刻度
  for (let i = 0; i <= 4; i += 1) {
    const value = (max / 4) * i;
    const gy = y(value);
    svg.append(svgEl('line', { class: 'grid-line', x1: pad.left, x2: width - pad.right, y1: gy, y2: gy }));
    const label = svgEl('text', { class: 'tick', x: pad.left - 10, y: gy + 3.5, 'text-anchor': 'end' });
    label.textContent = fmtTokens(value);
    svg.append(label);
  }

  // x 轴日期：按宽度决定隔几个标一次
  const step = Math.max(1, Math.ceil(points.length / Math.floor(innerW / 56)));
  points.forEach((p, i) => {
    if (i % step !== 0 && i !== points.length - 1) return;
    const label = svgEl('text', { class: 'tick', x: x(i), y: height - 8, 'text-anchor': 'middle' });
    label.textContent = fmtDay(days[i]);
    svg.append(label);
  });

  // 线
  for (const s of series) {
    const d = s.values
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`)
      .join(' ');
    svg.append(svgEl('path', { class: 'line', d, stroke: s.color }));
  }

  // hover：竖直参考线 + 三个点 + tooltip
  const hover = svgEl('line', { class: 'hover-line', y1: pad.top, y2: pad.top + innerH, x1: 0, x2: 0, opacity: 0 });
  svg.append(hover);
  const dots = series.map((s) => {
    const dot = svgEl('circle', { class: 'dot', r: 3.5, fill: s.color, opacity: 0 });
    svg.append(dot);
    return dot;
  });

  const tip = h('div', { class: 'chart-tip' });
  host.append(svg);

  const hit = svgEl('rect', {
    x: pad.left,
    y: pad.top,
    width: innerW,
    height: innerH,
    fill: 'transparent',
  });
  svg.append(hit);

  hit.addEventListener('mousemove', (ev) => {
    const box = svg.getBoundingClientRect();
    const rel = ((ev.clientX - box.left) / box.width) * width;
    const idx = Math.max(
      0,
      Math.min(points.length - 1, Math.round(((rel - pad.left) / innerW) * (points.length - 1))),
    );
    hover.setAttribute('x1', x(idx));
    hover.setAttribute('x2', x(idx));
    hover.setAttribute('opacity', 1);
    series.forEach((s, si) => {
      dots[si].setAttribute('cx', x(idx));
      dots[si].setAttribute('cy', y(s.values[idx]));
      dots[si].setAttribute('opacity', 1);
    });
    showTip(ev, idx);
  });
  hit.addEventListener('mouseleave', () => {
    hover.setAttribute('opacity', 0);
    dots.forEach((d) => d.setAttribute('opacity', 0));
    tip.remove();
  });

  function showTip(ev, idx) {
    tip.replaceChildren();
    tip.append(h('div', { class: 'tip-title', text: days[idx] }));
    for (const s of series) {
      tip.append(
        h(
          'div',
          { class: 'tip-row' },
          h('span', { class: 'legend-dot', style: `background:${s.color}` }),
          h('span', { class: 'tip-name', text: s.name }),
          h('span', { class: 'tip-value', text: fmtExact(s.values[idx]) }),
        ),
      );
    }
    tip.style.display = 'block';
    if (!tip.isConnected) document.body.append(tip);
    const box = ev.currentTarget.ownerSVGElement.getBoundingClientRect();
    const vx = ev.clientX;
    const vy = box.top + window.scrollY - 12;
    const tw = tip.offsetWidth || 180;
    tip.style.left = `${Math.min(window.innerWidth - tw - 12, Math.max(12, vx - tw / 2))}px`;
    tip.style.top = `${Math.max(8, vy - tip.offsetHeight)}px`;
  }
}

/* ---------------------------- 环形图 ---------------------------- */

function renderDonut(host, rows, totalTokens) {
  host.replaceChildren();
  if (!rows.length) {
    host.append(h('div', { class: 'chart-empty', text: '还没有按模型的数据。' }));
    return;
  }

  const top = rows.slice(0, 6);
  const rest = rows.slice(6);
  const slices = [...top.map((r) => ({ name: r.model, value: r.tokens }))];
  if (rest.length) slices.push({ name: `其他 ${rest.length} 个模型`, value: rest.reduce((n, r) => n + r.tokens, 0) });
  const sum = slices.reduce((n, s) => n + s.value, 0) || 1;

  const size = 148;
  const r = 60;
  const cx = size / 2;
  const cy = size / 2;
  const svg = svgEl('svg', { class: 'donut', viewBox: `0 0 ${size} ${size}` });

  let angle = -Math.PI / 2;
  slices.forEach((slice, i) => {
    const sweep = (slice.value / sum) * Math.PI * 2;
    const x1 = cx + r * Math.cos(angle);
    const y1 = cy + r * Math.sin(angle);
    const x2 = cx + r * Math.cos(angle + sweep);
    const y2 = cy + r * Math.sin(angle + sweep);
    const large = sweep > Math.PI ? 1 : 0;
    const path = svgEl('path', {
      d: `M${x1.toFixed(2)},${y1.toFixed(2)} A${r},${r} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}`,
      stroke: PIE_COLORS[i % PIE_COLORS.length],
      'stroke-width': 20,
      fill: 'none',
      'stroke-linecap': 'butt',
    });
    const title = svgEl('title');
    title.textContent = `${slice.name} · ${fmtTokens(slice.value)} · ${fmtPct(slice.value / sum)}`;
    path.append(title);
    svg.append(path);
    angle += sweep;
  });

  const centerValue = svgEl('text', {
    x: cx,
    y: cy - 2,
    'text-anchor': 'middle',
    'font-size': 15,
    'font-weight': 600,
    fill: 'var(--ink)',
  });
  centerValue.textContent = fmtTokens(totalTokens);
  const centerLabel = svgEl('text', {
    x: cx,
    y: cy + 15,
    'text-anchor': 'middle',
    'font-size': 10,
    fill: 'var(--ink-3)',
  });
  centerLabel.textContent = '窗口内 token';
  svg.append(centerValue, centerLabel);

  const legend = h(
    'div',
    { class: 'donut-legend' },
    slices.map((slice, i) =>
      h(
        'div',
        { class: 'donut-row' },
        h('span', { class: 'legend-dot', style: `background:${PIE_COLORS[i % PIE_COLORS.length]}` }),
        h('span', { class: 'donut-name', text: slice.name, title: slice.name }),
        h('span', { class: 'donut-pct', text: fmtPct(slice.value / sum) }),
      ),
    ),
  );

  host.append(h('div', { class: 'donut-wrap' }, svg, legend));
}

/* ---------------------------- 页面 ---------------------------- */

function kpi(label, value, sub, delta) {
  return h(
    'div',
    { class: 'kpi' },
    h('div', { class: 'kpi-label', text: label }),
    h(
      'div',
      { class: 'kpi-value' },
      value,
      delta === null || delta === undefined
        ? null
        : h('span', {
            class: `kpi-delta ${delta >= 0 ? 'up' : 'down'}`,
            text: `${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(0)}%`,
          }),
    ),
    sub ? h('div', { class: 'kpi-sub', text: sub }) : null,
  );
}

function ratio(cur, prev) {
  if (!prev) return null;
  return (cur - prev) / prev;
}

function render() {
  const data = state.data;
  if (!data) return;
  const shell = $('#shell');
  const totals = data.totals;
  const prev = data.previous;
  const days = data.series.map((d) => d.date);

  const kpis = h(
    'section',
    { class: 'use-kpis' },
    kpi('总 token', fmtTokens(totals.tokens), `${fmtExact(totals.tokens)} · ${totals.requests} 次调用`, ratio(totals.tokens, prev.tokens)),
    kpi('估算成本', fmtUsd(totals.costUsd), '按目录价折算，不是账单', ratio(totals.costUsd, prev.costUsd)),
    kpi(
      '缓存命中率',
      fmtPct(totals.cacheHitRate),
      `缓存读 ${fmtTokens(totals.cacheRead)} / 未缓存 ${fmtTokens(totals.input)}`,
      null,
    ),
    kpi(
      '缓存节省',
      fmtUsd(cacheSaved(totals)),
      '同样 token 按原价会多花的部分',
      null,
    ),
  );

  const lineCard = h(
    'section',
    { class: 'use-card' },
    h(
      'div',
      { class: 'use-card-head' },
      h('h2', { text: `每日用量（${data.days} 天）` }),
      h('span', { text: '输入 / 缓存读 / 输出分开画，看缓存到底有没有吃上' }),
    ),
    h(
      'div',
      { class: 'legend' },
      SERIES.map((s) =>
        h(
          'span',
          { class: 'legend-item' },
          h('span', { class: 'legend-dot', style: `background:${s.color}` }),
          s.name,
        ),
      ),
    ),
    h('div', { class: 'chart-host' }),
  );

  const pieCard = h(
    'section',
    { class: 'use-card' },
    h(
      'div',
      { class: 'use-card-head' },
      h('h2', { text: '模型占比（30 天）' }),
      h('span', { text: '按 token 计' }),
    ),
    h('div', { class: 'donut-host' }),
  );

  const tableCard = h(
    'section',
    { class: 'use-card' },
    h(
      'div',
      { class: 'use-card-head' },
      h('h2', { text: '按模型' }),
      h('span', { text: `${data.byModel.length} 个模型 · 点列名没有排序，按成本降序` }),
    ),
    h(
      'table',
      { class: 'use-table' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          h('th', { text: '模型' }),
          h('th', { text: '调用' }),
          h('th', { text: '输入' }),
          h('th', { text: '缓存读' }),
          h('th', { text: '缓存写' }),
          h('th', { text: '输出' }),
          h('th', { text: '命中率' }),
          h('th', { text: '成本' }),
        ),
      ),
      h(
        'tbody',
        {},
        data.byModel.length
          ? data.byModel.map((row) =>
              h(
                'tr',
                {},
                h(
                  'td',
                  {},
                  h(
                    'div',
                    { class: 'model-cell' },
                    h('span', { class: 'model-name', text: row.model }),
                    h('span', { class: 'model-provider', text: row.provider }),
                  ),
                ),
                h('td', { text: fmtExact(row.requests) }),
                h('td', { text: fmtTokens(row.input) }),
                h('td', { text: fmtTokens(row.cacheRead) }),
                h('td', { text: fmtTokens(row.cacheWrite) }),
                h('td', { text: fmtTokens(row.output) }),
                h('td', { text: fmtPct(row.cacheHitRate) }),
                h('td', { text: fmtUsd(row.costUsd) }),
              ),
            )
          : [
              h(
                'tr',
                {},
                h('td', { colspan: 8, style: 'text-align:center;color:var(--ink-3);padding:24px' }, '还没有数据'),
              ),
            ],
      ),
    ),
  );

  const recentCard = h(
    'section',
    { class: 'use-card' },
    h('div', { class: 'use-card-head' }, h('h2', { text: '最近调用' }), h('span', { text: '一行一次模型调用' })),
    h(
      'div',
      { class: 'recent' },
      (data.recent ?? []).length
        ? data.recent.map((r) =>
            h(
              'div',
              { class: 'recent-row' },
              h('span', { class: 'recent-time', text: fmtClock(r.ts) }),
              h('span', { class: 'recent-model', text: `${r.model} · ${kindLabel(r.kind)}` }),
              h('span', {
                class: 'recent-tokens',
                text: `in ${fmtTokens(r.input)} · cache ${fmtTokens(r.cacheRead)} · out ${fmtTokens(r.output)}`,
              }),
              h('span', { class: 'recent-cost', text: fmtUsd(r.cost?.total ?? 0) }),
            ),
          )
        : h('div', { class: 'chart-empty', text: '还没有调用记录。' }),
    ),
  );

  shell.replaceChildren(
    kpis,
    h('div', { class: 'use-grid' }, lineCard, pieCard),
    tableCard,
    recentCard,
  );

  const chartHost = $('.chart-host', lineCard);
  renderLineChart(
    chartHost,
    SERIES.map((s) => ({ ...s, values: data.series.map((d) => d[s.key] ?? 0) })),
    days,
  );
  renderDonut($('.donut-host', pieCard), data.byModel, totals.tokens);

  // 窗口宽度变了要重画：折线图是按像素算的，不重画会被拉伸变形
  if (state.resizeTimer) clearTimeout(state.resizeTimer);
  window.onresize = () => {
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(() => {
      if (!state.data) return;
      renderLineChart(
        $('.chart-host'),
        SERIES.map((s) => ({ ...s, values: state.data.series.map((d) => d[s.key] ?? 0) })),
        state.data.series.map((d) => d.date),
      );
    }, 180);
  };
}

function kindLabel(kind) {
  return (
    { task: '任务', selfcheck: '自检', prompt: '提示词优化', voice: '语音', cluster: '集群', probe: '探测' }[kind] ??
    kind
  );
}

/** 缓存读如果按原价会多花的钱（用整体均价近似，够用且不引额外接口） */
function cacheSaved(totals) {
  if (!totals.cacheRead || !totals.tokens) return 0;
  const avg = totals.costUsd / totals.tokens;
  return totals.cacheRead * avg * 0.9;
}

async function load() {
  if (state.loading) return;
  state.loading = true;
  try {
    state.data = await api(`/api/usage?days=${state.days}`);
    render();
  } catch (err) {
    $('#shell').replaceChildren(h('div', { class: 'use-skeleton', text: `读取失败：${err.message}` }));
  } finally {
    state.loading = false;
  }
}

/* ---------------------------- 交互 ---------------------------- */

$('#range').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-days]');
  if (!btn) return;
  state.days = Number(btn.dataset.days);
  for (const b of $('#range').querySelectorAll('button')) b.classList.toggle('is-on', b === btn);
  load();
});

$('#btnRefresh').addEventListener('click', () => {
  load().then(() => toast('已刷新'));
});

$('#btnTheme').addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = cur;
  localStorage.setItem('guys.theme', cur);
  syncThemeLabel();
  if (state.data) render();
});

function syncThemeLabel() {
  $('#btnTheme').textContent = document.documentElement.dataset.theme === 'dark' ? '浅色' : '深色';
}

syncThemeLabel();
load();