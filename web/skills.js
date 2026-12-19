/* ============================================================
   Guys · 技能页
   数据：GET/POST /api/skills、PATCH/DELETE /api/skills/:slug
   安装三种输入：拖文件（zip/md）、贴文本、给服务器路径
   ============================================================ */

const $ = (sel) => document.querySelector(sel);

const state = {
  skills: [],
  active: null,
  detail: null,
};

const listEl = $('#list');
const detailEl = $('#detail');
const statEl = $('#stat');
const toastEl = $('#toast');
let toastTimer = 0;

function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 2400);
}

async function api(path, init) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** 极简 markdown 渲染：标题、列表、行内加粗/代码、段落。够看 SKILL.md，不引库 */
function mdLite(src) {
  const inline = (t) =>
    esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  const out = [];
  let list = null;
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };
  for (const raw of String(src).split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      closeList();
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const level = Math.min(4, h[1].length + 1);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
    } else if (bullet || ordered) {
      const want = bullet ? 'ul' : 'ol';
      if (list !== want) {
        closeList();
        out.push(`<${want}>`);
        list = want;
      }
      out.push(`<li>${inline((bullet || ordered)[1])}</li>`);
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

const kb = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);

const ago = (ts) => {
  const d = Date.now() - ts;
  if (d < 60_000) return '刚装';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
};

async function load() {
  try {
    const data = await api('/api/skills');
    state.skills = data.skills || [];
    statEl.textContent = `${data.enabled} / ${data.total} 已启用${data.builtin ? ` · 内置 ${data.builtin}` : ''}`;
    renderList();
    if (state.active && !state.skills.some((s) => s.slug === state.active)) {
      state.active = null;
      state.detail = null;
      renderDetail();
    }
  } catch (err) {
    listEl.innerHTML = `<div class="sk-skeleton">读不到技能库：${esc(err.message)}</div>`;
  }
}

function renderList() {
  if (!state.skills.length) {
    listEl.innerHTML = `<div class="sk-skeleton">还没有技能。点右上角「安装技能」放一个进来。</div>`;
    return;
  }
  listEl.innerHTML = state.skills
    .map((s) => {
      const on = s.slug === state.active;
      const badge = s.source === 'builtin' ? '<span class="sk-badge is-builtin">内置</span>' : '';
      const off = s.enabled ? '' : '<span class="sk-badge is-off">已停用</span>';
      return `
        <div class="sk-item ${on ? 'is-on' : ''} ${s.enabled ? '' : 'is-off'}" role="button" tabindex="0" data-slug="${esc(s.slug)}">
          <div class="sk-item-head">
            <span class="sk-item-name" title="${esc(s.slug)}">${esc(s.name)}</span>
            ${badge}${off}
            <span class="sk-switch" role="switch" aria-checked="${s.enabled}" data-toggle="${esc(s.slug)}"></span>
          </div>
          <div class="sk-item-desc">${esc(s.description || '（没有写用途，模型只能靠名字猜）')}</div>
          <div class="sk-item-foot">
            <span>${s.files} 个文件</span>
            <span>${kb(s.bytes)}</span>
            <span>${ago(s.installedAt)}</span>
            <button class="sk-del" data-del="${esc(s.slug)}">删除</button>
          </div>
        </div>`;
    })
    .join('');
}

async function open(slug) {
  state.active = slug;
  renderList();
  detailEl.innerHTML = `<div class="sk-skeleton" style="padding:28px 20px">正在读…</div>`;
  try {
    state.detail = await api(`/api/skills/${encodeURIComponent(slug)}`);
  } catch (err) {
    detailEl.innerHTML = `<div class="sk-empty"><h2>读不到</h2><p>${esc(err.message)}</p></div>`;
    return;
  }
  renderDetail();
}

function renderDetail() {
  const d = state.detail;
  if (!d) {
    detailEl.innerHTML = `
      <div class="sk-empty">
        <h2>还没选技能</h2>
        <p>左边点一个看流程，或者直接装一个新的。</p>
        <ul>
          <li><b>拖一个 .zip</b>：包里要有 <code>SKILL.md</code></li>
          <li><b>贴一段 markdown</b>：开头写 <code>---</code> 加 name / description 最省事</li>
          <li><b>填服务器路径</b>：指向一个含 <code>SKILL.md</code> 的目录</li>
        </ul>
      </div>`;
    return;
  }
  const files = d.files?.length
    ? `<div class="sk-files">附带文件：${d.files.map((f) => `<code>${esc(f)}</code>`).join('')}</div>`
    : '';
  detailEl.innerHTML = `
    <div class="sk-detail-head">
      <div>
        <h2>${esc(d.meta.name)}</h2>
        <p>${esc(d.meta.description || '（没有写用途）')}</p>
      </div>
      <span class="sk-mono">${esc(d.meta.slug)}</span>
    </div>
    <div class="sk-md">${mdLite(d.body)}</div>
    ${files}`;
}

/** 文件 → 安装请求体。zip 走 base64，md 直接当文本 */
async function installFromFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.zip')) {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 1) bin += String.fromCharCode(buf[i]);
    return api('/api/skills', { method: 'POST', body: JSON.stringify({ zip: btoa(bin) }) });
  }
  if (name.endsWith('.md') || name.endsWith('.txt')) {
    return api('/api/skills', {
      method: 'POST',
      body: JSON.stringify({ text: await file.text(), name: name.replace(/\.(md|txt)$/, '') }),
    });
  }
  throw new Error('只认 .zip 和 .md');
}

function bindModal() {
  const modal = $('#modal');
  const drop = $('#drop');
  const file = $('#file');
  const hint = $('#hint');

  const openModal = () => {
    modal.hidden = false;
    hint.textContent = '';
    hint.classList.remove('is-bad');
    $('#text').focus();
  };
  const closeModal = () => {
    modal.hidden = true;
  };

  $('#btnInstall').addEventListener('click', openModal);
  $('#btnClose').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) closeModal();
  });

  $('#btnPick').addEventListener('click', () => file.click());
  drop.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    file.click();
  });
  file.addEventListener('change', () => {
    if (file.files?.[0]) submitFile(file.files[0]);
  });

  for (const type of ['dragenter', 'dragover']) {
    drop.addEventListener(type, (e) => {
      e.preventDefault();
      drop.classList.add('is-over');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    drop.addEventListener(type, (e) => {
      e.preventDefault();
      drop.classList.remove('is-over');
    });
  }
  drop.addEventListener('drop', (e) => {
    const dropped = e.dataTransfer?.files?.[0];
    if (dropped) submitFile(dropped);
  });

  async function submitFile(f) {
    hint.textContent = `正在装 ${f.name}…`;
    hint.classList.remove('is-bad');
    try {
      const out = await installFromFile(f);
      toast(`装好了：${out.skill.name}`);
      closeModal();
      file.value = '';
      await load();
      open(out.skill.slug);
    } catch (err) {
      hint.textContent = err.message;
      hint.classList.add('is-bad');
    }
  }

  $('#btnSubmit').addEventListener('click', async () => {
    const text = $('#text').value.trim();
    const path = $('#path').value.trim();
    if (!text && !path) {
      hint.textContent = '贴内容，或者给个路径';
      hint.classList.add('is-bad');
      return;
    }
    hint.textContent = '正在安装…';
    hint.classList.remove('is-bad');
    try {
      const body = text ? { text } : { path };
      const out = await api('/api/skills', { method: 'POST', body: JSON.stringify(body) });
      toast(`装好了：${out.skill.name}`);
      $('#text').value = '';
      $('#path').value = '';
      closeModal();
      await load();
      open(out.skill.slug);
    } catch (err) {
      hint.textContent = err.message;
      hint.classList.add('is-bad');
    }
  });
}

function bindList() {
  listEl.addEventListener('click', async (e) => {
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      e.stopPropagation();
      const slug = toggle.dataset.toggle;
      const next = toggle.getAttribute('aria-checked') !== 'true';
      try {
        await api(`/api/skills/${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: next }),
        });
        toast(next ? '已启用' : '已停用');
        await load();
      } catch (err) {
        toast(err.message);
      }
      return;
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      const slug = del.dataset.del;
      if (!confirm(`删掉技能「${slug}」？目录会一起删。`)) return;
      try {
        await api(`/api/skills/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        toast('已删除');
        if (state.active === slug) {
          state.active = null;
          state.detail = null;
          renderDetail();
        }
        await load();
      } catch (err) {
        toast(err.message);
      }
      return;
    }
    const item = e.target.closest('.sk-item');
    if (item) open(item.dataset.slug);
  });
}

function bindTheme() {
  const btn = $('#btnTheme');
  const sync = () => {
    const theme = document.documentElement.dataset.theme || 'auto';
    btn.textContent = theme === 'dark' ? '浅色' : '深色';
  };
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('guys.theme', next);
    sync();
  });
  sync();
}

bindModal();
bindList();
bindTheme();
renderDetail();
load();