/**
 * 批号查验视图控制器（懒加载块：仅在首次点选「批号查验」时由 shell 动态 import）
 * 负责 DOM 装配与事件接线；防反盖 / 并单 / 掐停 / 静默吞并全部在
 * ./autocomplete-core.js 的状态机内完成，本文件不另发裸请求。
 */

import { createAutocompleteEngine, createHttpTransport, itemMatchesKey } from './autocomplete-core.js';

const h = (tag, attrs = {}, children = []) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v != null && v !== false) el.setAttribute(k, String(v));
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
};

function highlight(text, key) {
  const safe = String(text);
  const k = (key || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!k) return safe;
  const idx = safe.toUpperCase().indexOf(k.toUpperCase());
  if (idx < 0) return safe;
  return [safe.slice(0, idx), safe.slice(idx, idx + k.length), safe.slice(idx + k.length)];
}

const EXPIRY_LABEL = { valid: '有效', 'near-expiry': '近效期（≤90 天）', expired: '已过期（禁出库）' };
function expiryLabel(status) { return EXPIRY_LABEL[status] || status || '—'; }

export function mountLookup(root) {
  if (root.dataset.mounted === '1') return window.__HD_LOOKUP__;
  root.dataset.mounted = '1';

  const input = h('input', {
    id: 'batch-input',
    type: 'text',
    autocomplete: 'off',
    autocapitalize: 'characters',
    spellcheck: 'false',
    placeholder: '扫描或输入十多位生产批号，如 HD20260915A007',
    role: 'combobox',
    'aria-expanded': 'false',
    'aria-controls': 'batch-options',
    'aria-autocomplete': 'list',
    'aria-label': '生产批号输入',
  });

  const clearBtn = h('button', {
    id: 'batch-clear',
    type: 'button',
    class: 'clear-btn',
    title: '一键清零',
    'aria-label': '清空批号输入',
    text: '✕',
  });

  const status = h('span', { id: 'search-status', class: 'search-status', text: '待输入' });
  const stats = h('span', { id: 'engine-stats', class: 'engine-stats', text: '发包 0 · 在途 0 · 丢旧包 0' });

  const list = h('div', { id: 'batch-options', class: 'dropdown', role: 'listbox', hidden: true });
  const detail = h('div', { id: 'batch-detail', class: 'detail-card', hidden: true });

  const box = h('div', { class: 'search-box' }, [
    h('span', { class: 'search-ico', 'aria-hidden': 'true', text: '⌕' }),
    input,
    clearBtn,
  ]);
  const meta = h('div', { class: 'search-meta' }, [status, stats]);

  root.append(box, meta, list, detail);

  let options = [];          // 当前渲染的候选项
  let activeIndex = -1;      // 键盘高亮
  let currentKey = '';
  let selected = null;
  let selectionLockKey = null; // 刚点选/回车选中的完整批号：其收尾回包只刷新数据，不重新弹下拉

  function setStatus(text, busy = false) {
    status.textContent = text;
    status.classList.toggle('busy', busy);
  }

  function refreshStats() {
    const s = engine.getState();
    stats.textContent = `发包 ${s.issued} · 在途 ${s.inFlight} · 峰值并发 ${s.maxInFlight} · 丢旧包 ${s.staleDropped} · 掐停 ${s.aborted}`;
  }
  // 结果帧在引擎 finally 递减 inFlight 之前发出，补一个微任务刷新以显示落定后的在途数
  function refreshStatsAfterSettle() {
    refreshStats();
    queueMicrotask(refreshStats);
  }

  function showDropdown() {
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }
  function hideDropdown() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    activeIndex = -1;
  }

  function renderOptions(items, meta) {
    currentKey = meta.key || '';
    options = items;
    activeIndex = items.length ? 0 : -1;
    list.innerHTML = '';

    if (meta.phase === 'loading') {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      setStatus('微窗并单中…', true);
      return;
    }

    if (meta.phase === 'idle') {
      hideDropdown();
      setStatus('待输入');
      return;
    }

    if (meta.phase === 'error') {
      // 查验链路故障不弹告警：仅在下拉位给一行非阻断提示，下次键入自动恢复
      list.appendChild(h('div', { class: 'dropdown-note' }, ['链路波动，已静默重试收口；继续输入即可']));
      showDropdown();
      setStatus('链路波动（已静默）');
      refreshStatsAfterSettle();
      return;
    }

    if (meta.phase === 'empty' || items.length === 0) {
      list.appendChild(h('div', { class: 'dropdown-note' }, [`没有与「${meta.query || currentKey}」逐字对口的药批，可核对批号/货品码`]));
      showDropdown();
      setStatus(`0 条候选 · ${Math.round(meta.elapsedMs || 0)} ms`);
      refreshStatsAfterSettle();
      return;
    }

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      // 视图层最后一道逐字校验：任何不对口条目绝不挂到下拉
      if (!itemMatchesKey(it, currentKey)) continue;
      const codeParts = highlight(it.batchNo, currentKey);
      const codeEl = h('span', { class: 'option-code', role: 'option', id: `opt-${i}`, 'aria-selected': i === 0 ? 'true' : 'false' });
      codeEl.append(
        document.createTextNode(codeParts[0] || ''),
        h('span', { class: 'match', text: codeParts[1] || '' }),
        document.createTextNode(codeParts[2] || ''),
      );
      const drug = h('div', { class: 'option-drug' }, [
        h('strong', { text: it.drugName }),
        h('small', { text: `${it.spec} · 货品码 ${it.productCode} · 库位 ${it.zone}` }),
      ]);
      const tags = h('div', { class: 'option-tags' }, [
        it.coldChain ? h('span', { class: 'badge badge-cold', text: '冷链 2~8℃' }) : h('span', { class: 'badge badge-ambient', text: '常温' }),
        h('span', {
          class: `badge ${it.expiryStatus === 'expired' ? 'badge-bad' : it.expiryStatus === 'near-expiry' ? 'badge-warn' : 'badge-ok'}`,
          text: `效期 ${it.expiryDate}`,
        }),
      ]);
      const btn = h('button', {
        type: 'button',
        class: `option${i === 0 ? ' is-active' : ''}`,
        'data-index': String(i),
        onClick: () => selectOption(i),
        onMouseenter: () => setActive(i),
      }, [codeEl, drug, tags]);
      list.appendChild(btn);
    }
    const lockedAfterSelect = selectionLockKey && meta.key === selectionLockKey;
    if (lockedAfterSelect) selectionLockKey = null;
    if (lockedAfterSelect) {
      // 选中后的同串收尾包：候选已落定到详情卡，不再把下拉重新展开
      hideDropdown();
    } else {
      showDropdown();
    }
    setStatus(`命中 ${items.length} 条 · 收敛 ${Math.round(meta.elapsedMs || 0)} ms · 代际 #${meta.seq}`);
    refreshStatsAfterSettle();
  }

  function setActive(i) {
    const btns = [...list.querySelectorAll('.option')];
    btns.forEach((b, idx) => {
      b.classList.toggle('is-active', idx === i);
      b.setAttribute('aria-selected', idx === i ? 'true' : 'false');
    });
    activeIndex = i;
    if (btns[i]) input.setAttribute('aria-activedescendant', `opt-${i}`);
  }

  function renderDetail(batch) {
    selected = batch;
    detail.hidden = false;
    detail.innerHTML = '';
    const head = h('div', { class: 'detail-head' }, [
      h('div', {}, [
        h('div', { class: 'detail-batch', text: batch.batchNo }),
        h('div', { class: 'muted', text: `${batch.drugName} · ${batch.spec}` }),
      ]),
      h('div', { class: 'option-tags' }, [
        batch.coldChain ? h('span', { class: 'badge badge-cold', text: '冷链出库受总闸管辖' }) : h('span', { class: 'badge badge-ambient', text: '常温批次' }),
        h('span', { class: 'badge badge-rev', text: `货品码 ${batch.productCode}` }),
      ]),
    ]);
    const field = (label, value) => h('div', { class: 'detail-field' }, [h('label', { text: label }), h('span', { text: String(value ?? '—') })]);
    const grid = h('div', { class: 'detail-grid' }, [
      field('生产/效期', `${batch.expiryDate}（余 ${batch.daysToExpiry ?? '—'} 天）`),
      field('效期账目状态', expiryLabel(batch.expiryStatus)),
      field('库位', batch.zone),
      field('在库件数', `${batch.qty} ${batch.unit || '件'}`),
      field('所属波次', batch.waveId || '历史主档'),
      field('待验状态', batch.inspectStatus === 'pending' ? '当日待检' : batch.inspectStatus === 'verified' ? '已复核' : '归档主档'),
    ]);
    const actions = h('div', { class: 'detail-actions' }, [
      h('button', {
        type: 'button', class: 'btn btn-primary',
        onClick: () => window.dispatchEvent(new CustomEvent('hd:select-batch', { detail: { batch } })),
        text: '带入出库复核 →',
      }),
      h('button', {
        type: 'button', class: 'btn btn-ghost',
        onClick: async () => {
          try {
            const data = await (await fetch(`/api/batches/${encodeURIComponent(batch.batchNo)}`)).json();
            const acc = data.batch?.expiryAccount;
            if (acc) renderDetail({ ...batch, daysToExpiry: acc.daysToExpiry, expiryStatus: acc.accountStatus });
          } catch { /* 详情补读失败不阻断 */ }
        },
        text: '刷新效期账目',
      }),
    ]);
    detail.append(head, grid, actions);
  }

  function selectOption(i) {
    const it = options[i];
    if (!it) return;
    selectionLockKey = String(it.batchNo).toUpperCase();
    input.value = it.batchNo;
    clearBtn.classList.add('visible');
    engine.setQuery(it.batchNo); // 以完整批号走一遍收束链路（最终结果与选中一致）
    renderDetail(it);
    hideDropdown();
    input.focus();
  }

  const engine = createAutocompleteEngine({
    transport: createHttpTransport(window.fetch.bind(window)),
    windowMs: 12,
    onItems: renderOptions,
    onFault: () => refreshStats(),
  });

  // ---- 事件接线 ----
  input.addEventListener('input', () => {
    selectionLockKey = null; // 操作员再次键入即解除“选中锁定”
    clearBtn.classList.toggle('visible', input.value.length > 0);
    engine.setQuery(input.value);
  });

  clearBtn.addEventListener('click', () => {
    input.value = '';
    clearBtn.classList.remove('visible');
    engine.clear(); // 同步清空下拉与在途
    detail.hidden = true;
    input.focus();
  });

  input.addEventListener('keydown', (e) => {
    const btns = () => [...list.querySelectorAll('.option')];
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (list.hidden && options.length) showDropdown();
      if (options.length) setActive((activeIndex + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length) setActive((activeIndex - 1 + options.length) % options.length);
    } else if (e.key === 'Enter') {
      if (!list.hidden && options.length) {
        e.preventDefault();
        selectOption(activeIndex >= 0 ? activeIndex : 0);
      }
    } else if (e.key === 'Escape') {
      if (input.value) {
        input.value = '';
        clearBtn.classList.remove('visible');
        engine.clear();
        detail.hidden = true;
      } else {
        hideDropdown();
      }
    }
  });

  // 点击外部收起下拉（不影响输入）
  document.addEventListener('pointerdown', (e) => {
    if (!root.contains(e.target)) hideDropdown();
  }, { passive: true });

  // 供质检 / 排障只读检视（不影响业务）
  const controller = { engine, input, list, get options() { return options; }, get selected() { return selected; }, renderDetail };
  window.__HD_LOOKUP__ = controller;
  refreshStats();
  input.focus();
  return controller;
}
