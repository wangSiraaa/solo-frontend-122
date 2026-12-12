/**
 * 冷启外壳（首屏唯一脚本，刻意保持极小）
 * --------------------------------------
 * 冷启进页只做两件事：拉取 /api/overview 渲染“当日待检波次概览”、
 * 绑定三个视图标签。批号联想引擎 lookup.js 与复核控制台 review.js
 * 均在操作员首次点选对应栏位时才 dynamic import() 动态加载，
 * 首屏脚本包体因此严格压在预算内。
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const loadedPanels = new Set();
const panelModules = {};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtClock(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function fetchJson(url, opts) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, ...opts });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

function renderStats(ov) {
  const ch = ov.channel;
  const cards = [
    { label: '当日待检药箱', value: ov.totals.pendingToday, cls: '' },
    { label: '冷链待检', value: ov.totals.coldPendingToday, cls: ov.totals.coldPendingToday > 0 ? 'is-warn' : '' },
    { label: '在跑波次', value: ov.totals.waves, cls: '' },
    {
      label: '复核通道余量',
      value: ch.remaining,
      cls: ch.remaining === 0 ? 'is-bad' : ch.remaining <= 5 ? 'is-warn' : '',
    },
  ];
  $('#overview-stats').innerHTML = cards.map((c) => `
    <div class="stat-card ${c.cls}">
      <span class="stat-label">${esc(c.label)}</span>
      <strong class="stat-value">${esc(c.value)}</strong>
    </div>`).join('');
}

function renderGateStrip(ov) {
  const ch = ov.channel;
  const pct = ch.capacity > 0 ? Math.min(100, Math.round((ch.used / ch.capacity) * 100)) : 100;
  const state = $('#gate-state');
  state.innerHTML = ch.gateLocked
    ? `<span class="gate-dot locked"></span>冷链出库总闸：<b>落锁</b>${ch.gateReason ? `（${esc(ch.gateReason)}）` : ''}`
    : `<span class="gate-dot"></span>冷链出库总闸：<b>敞开</b>`;
  const fill = $('#channel-bar-fill');
  fill.style.width = `${pct}%`;
  fill.classList.toggle('full', ch.remaining === 0);
  $('#channel-text').textContent = `当日复核通道 ${ch.used}/${ch.capacity} · 余量 ${ch.remaining}`;
  $('#latency-pill').textContent = ov.latencyProfile === 'chaos' ? '链路：波动复演' : '链路：快速';
}

function renderWaves(ov) {
  $('#wave-grid').innerHTML = ov.waves.map((w) => `
    <article class="wave-card ${w.coldChain ? 'cold' : ''}">
      <h3>${esc(w.title)}</h3>
      <div class="wave-id">${esc(w.waveId)} · ${esc(w.zone)}</div>
      <div class="wave-meta">
        ${w.coldChain ? '<span class="badge badge-cold">冷链 2~8℃</span>' : '<span class="badge badge-ambient">常温</span>'}
        <span class="badge badge-ok">待检 ${w.pendingBatches} 批</span>
      </div>
      <div class="wave-num"><span>待检箱量</span><b>${w.totalQty.toLocaleString()} 件</b></div>
      <div class="wave-num"><span>其中冷链批</span><b>${w.coldChainBatches}</b></div>
      <div class="wave-num"><span>最近效期</span><b>${esc(w.nearestExpiry || '—')}</b></div>
    </article>`).join('');
}

function renderSheets(ov) {
  const tbody = $('#overview-sheets tbody');
  if (!ov.sheets.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">当日暂无定稿核验单</td></tr>';
    return;
  }
  tbody.innerHTML = ov.sheets.slice(0, 12).map((s) => `
    <tr>
      <td class="mono">${esc(s.sheetId)}</td>
      <td class="mono">${esc(s.batchNo)}</td>
      <td class="mono">${esc(s.productCode)}</td>
      <td>${esc(s.drugName)}<br><small class="muted">${esc(s.spec)}</small></td>
      <td>${s.coldChain ? '<span class="badge badge-cold">冷链</span>' : '<span class="badge badge-ambient">常温</span>'}</td>
      <td><span class="badge badge-rev">r${s.revision}</span></td>
      <td>${esc(s.operator)}</td>
    </tr>`).join('');
}

async function loadOverview() {
  const dayEl = $('#overview-day');
  try {
    const data = await fetchJson('/api/overview');
    const ov = data.overview;
    dayEl.textContent = `账表随服务启航即时生成 · 当日 ${ov.day} · 种子 ${ov.seed}`;
    renderStats(ov);
    renderGateStrip(ov);
    renderWaves(ov);
    renderSheets(ov);
    window.__HD_OVERVIEW__ = ov; // 供质检/排障只读取用
  } catch (err) {
    dayEl.textContent = '当日波次概览装载失败，请确认查验服务已启动。';
    $('#wave-grid').innerHTML = `<div class="wave-card skeleton-card">概览接口不可用：${esc(err.message)}</div>`;
  }
}

async function openTab(name) {
  $$('.tab').forEach((t) => {
    const active = t.dataset.tab === name;
    t.classList.toggle('is-active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $$('.panel').forEach((p) => {
    const active = p.id === `panel-${name}`;
    p.classList.toggle('is-active', active);
    if (active) p.hidden = false;
    else p.hidden = true;
  });

  // 动态加载重型视图引擎（冷启包不含这些脚本）
  if (name === 'lookup' && !loadedPanels.has('lookup')) {
    loadedPanels.add('lookup');
    $('#footer-status').textContent = 'engine: loading lookup chunk…';
    try {
      const mod = await import('./lookup.js');
      panelModules.lookup = mod;
      mod.mountLookup($('#lookup-mount'));
      $('#footer-status').textContent = 'engine: lookup-ready (lazy chunk)';
    } catch (err) {
      loadedPanels.delete('lookup');
      $('#lookup-mount').innerHTML = `<div class="dropdown-note">联想引擎加载失败：${esc(err.message)}</div>`;
      $('#footer-status').textContent = 'engine: lookup-load-failed';
    }
  }
  if (name === 'review' && !loadedPanels.has('review')) {
    loadedPanels.add('review');
    $('#footer-status').textContent = 'engine: loading review chunk…';
    try {
      const mod = await import('./review.js');
      panelModules.review = mod;
      mod.mountReview($('#review-mount'));
      $('#footer-status').textContent = 'engine: review-ready (lazy chunk)';
    } catch (err) {
      loadedPanels.delete('review');
      $('#review-mount').innerHTML = `<div class="panel-card">复核控制台加载失败：${esc(err.message)}</div>`;
      $('#footer-status').textContent = 'engine: review-load-failed';
    }
  }
}

function init() {
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => openTab(tab.dataset.tab)));
  $('#overview-refresh').addEventListener('click', loadOverview);
  setInterval(() => { $('#clock').textContent = fmtClock(); }, 1000);
  $('#clock').textContent = fmtClock();
  loadOverview();

  // 查验端选中药批后，带批号跳转到复核台并预填
  window.addEventListener('hd:select-batch', (e) => {
    const batch = e.detail?.batch;
    openTab('review').then(() => {
      if (panelModules.review && batch) panelModules.review.prefillBatch(batch);
    });
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

export { openTab, loadOverview };
