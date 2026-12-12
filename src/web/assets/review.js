/**
 * 出库复核控制台（懒加载块：首次点选「出库复核」时动态载入）
 * 对接 /api/sheets、/api/reviews、/api/console/*；复核单只有读与签，
 * 不存在任何修改/删除入口，旧单永久封存只读。
 */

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

async function api(url, opts) {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

export function mountReview(root) {
  if (root.dataset.mounted === '1') return window.__HD_REVIEW__;
  root.dataset.mounted = '1';

  const msg = h('div', { class: 'inline-msg', role: 'status' });
  const sheetList = h('div', { class: 'sheet-pick' });
  const sheetDetail = h('div', {});
  const reviewList = h('div', { class: 'seal-list' });
  const reviewDetail = h('div', { class: 'seal-detail panel-card', hidden: true });

  const operatorInput = h('input', { type: 'text', value: '复核员-周岚', id: 'rv-operator' });
  const gateBtn = h('button', { type: 'button', class: 'btn btn-danger', text: '落锁冷链总闸' });
  const capacityInput = h('input', { type: 'number', min: '0', value: '24', id: 'rv-capacity' });
  const capacityBtn = h('button', { type: 'button', class: 'btn btn-ghost', text: '设置额度' });
  const channelState = h('div', { class: 'muted', style: 'font-size:12.5px' });

  let sheets = [];
  let selectedSheet = null;
  let reviews = [];
  let selectedReview = null;

  function showMsg(text, kind = 'ok') {
    msg.textContent = text;
    msg.className = `inline-msg show ${kind === 'ok' ? 'ok' : 'err'}`;
  }
  function clearMsg() { msg.className = 'inline-msg'; msg.textContent = ''; }

  function renderChannel(ch) {
    channelState.innerHTML = `总闸 <b>${ch.gateLocked ? '落锁' : '敞开'}</b> · 通道 <b>${ch.used}/${ch.capacity}</b> · 余量 <b>${ch.remaining}</b>`;
    gateBtn.textContent = ch.gateLocked ? '解锁冷链总闸（敞开）' : '落锁冷链总闸';
    gateBtn.className = `btn ${ch.gateLocked ? 'btn-primary' : 'btn-danger'}`;
    capacityInput.value = String(ch.capacity);
  }

  function renderSheetList() {
    sheetList.innerHTML = '';
    for (const s of sheets) {
      const row = h('div', {
        class: `sheet-option${selectedSheet?.sheetId === s.sheetId ? ' is-selected' : ''}`,
        role: 'button', tabindex: '0',
        onClick: () => selectSheet(s.sheetId),
        onKeydown: (e) => { if (e.key === 'Enter') selectSheet(s.sheetId); },
      }, [
        h('div', {}, [
          h('div', { class: 'mono', style: 'font-weight:700' }, `${s.sheetId} · ${s.batchNo}`),
          h('div', { class: 'muted', style: 'font-size:12px' }, `${s.drugName} · 货品码 ${s.productCode}${s.coldChain ? ' · 冷链' : ''}`),
        ]),
        h('span', { class: 'badge badge-rev', text: `r${s.revision}` }),
      ]);
      sheetList.appendChild(row);
    }
    if (!sheets.length) sheetList.appendChild(h('div', { class: 'muted', text: '当日无定稿核验单' }));
  }

  function renderSheetDetail() {
    sheetDetail.innerHTML = '';
    if (!selectedSheet) {
      sheetDetail.appendChild(h('p', { class: 'muted', text: '从左侧选择一张定稿核验单；服务将校验批号/货品码/修订号、冷链总闸与通道余量。' }));
      return;
    }
    const s = selectedSheet;
    sheetDetail.appendChild(h('div', { class: 'detail-grid' }, [
      field('核验单号', s.sheetId),
      field('当前修订号', `r${s.revision}（共 ${s.revisionCount || s.revisions?.length || 1} 版）`),
      field('药批号', s.batchNo),
      field('货品码', s.productCode),
      field('药品', `${s.drugName} ${s.spec || ''}`),
      field('冷链', s.coldChain ? '是（受总闸管辖）' : '否'),
    ]));
    const reviseBtn = h('button', {
      type: 'button', class: 'btn btn-ghost',
      onClick: async () => {
        clearMsg();
        const note = `控制台升版演练 ${new Date().toLocaleTimeString('zh-CN')}`;
        const { status, data } = await api(`/api/sheets/${encodeURIComponent(s.sheetId)}/revise`, {
          method: 'POST', body: JSON.stringify({ note }),
        });
        if (status === 201 && data.ok) {
          showMsg(`核验单 ${s.sheetId} 已升版至 r${data.sheet.revision}；旧版核验快照保留，须凭新版续签。`, 'ok');
          await loadAll();
          selectSheet(s.sheetId);
        } else {
          showMsg(`升版失败：${data.message || status}`, 'err');
        }
      },
      text: '核验单升版（+1 修订号）',
    });
    const submitBtn = h('button', {
      type: 'button', class: 'btn btn-primary',
      onClick: submitReview,
      text: `凭 r${s.revision} 签发复核单`,
    });
    sheetDetail.appendChild(h('div', { class: 'review-actions' }, [submitBtn, reviseBtn]));
    sheetDetail.appendChild(msg);
  }

  function field(label, value) {
    return h('div', { class: 'detail-field' }, [h('label', { text: label }), h('span', { text: String(value ?? '—') })]);
  }

  async function submitReview() {
    if (!selectedSheet) return;
    clearMsg();
    const btn = sheetDetail.querySelector('.btn-primary');
    if (btn) btn.disabled = true;
    try {
      const { status, data } = await api('/api/reviews', {
        method: 'POST',
        body: JSON.stringify({
          sheetId: selectedSheet.sheetId,
          revision: selectedSheet.revision,
          batchNo: selectedSheet.batchNo,
          productCode: selectedSheet.productCode,
          operator: operatorInput.value.trim() || '复核员-01',
        }),
      });
      if (status === 201 && data.ok) {
        showMsg(`✅ 复核单 ${data.review.reviewId} 已封存签发（${data.review.batchNo} · r${data.review.sheetRevision} · SealHash ${data.review.sealHash.slice(0, 12)}…）`, 'ok');
        await loadReviews();
        await loadChannel();
        selectReview(data.review.reviewId);
      } else {
        showMsg(`拒签 [${data.code}] ${data.message}`, 'err');
        await loadChannel();
      }
    } catch (err) {
      showMsg(`请求异常：${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function selectSheet(sheetId) {
    selectedSheet = sheets.find((s) => s.sheetId === sheetId) || null;
    renderSheetList();
    renderSheetDetail();
  }

  async function loadChannel() {
    const { data } = await api('/api/health');
    if (data.channel) renderChannel(data.channel);
  }

  async function loadSheets() {
    const { data } = await api('/api/sheets');
    sheets = data.sheets || [];
    renderSheetList();
    if (selectedSheet) {
      const fresh = sheets.find((s) => s.sheetId === selectedSheet.sheetId);
      if (fresh) selectedSheet = fresh;
      renderSheetDetail();
    }
  }

  async function loadReviews() {
    const { data } = await api('/api/reviews');
    reviews = data.reviews || [];
    renderReviewList();
  }

  function renderReviewList() {
    reviewList.innerHTML = '';
    if (!reviews.length) {
      reviewList.appendChild(h('div', { class: 'muted', style: 'padding:8px 2px' }, '尚无封存复核单；签发后在此永久只读列示。'));
      return;
    }
    for (const r of [...reviews].reverse()) {
      const item = h('div', {
        class: `seal-item${selectedReview?.reviewId === r.reviewId ? ' is-selected' : ''}`,
        role: 'button', tabindex: '0',
        onClick: () => selectReview(r.reviewId),
        onKeydown: (e) => { if (e.key === 'Enter') selectReview(r.reviewId); },
      }, [
        h('div', { class: 'seal-top' }, [
          h('span', { class: 'mono', text: r.reviewId }),
          h('span', { class: 'badge badge-ok', text: '已封存只读' }),
        ]),
        h('div', { class: 'seal-sub', text: `${r.batchNo} · 核验单 r${r.sheetRevision} · ${r.operator} · ${r.decisionAt}` }),
        h('div', { class: 'seal-sub', text: `Seal ${r.sealHash.slice(0, 20)}…` }),
      ]);
      reviewList.appendChild(item);
    }
  }

  async function selectReview(id) {
    const { status, data } = await api(`/api/reviews/${encodeURIComponent(id)}`);
    if (status !== 200) return;
    selectedReview = data.review;
    renderReviewList();
    reviewDetail.hidden = false;
    reviewDetail.innerHTML = '';
    reviewDetail.appendChild(h('h2', { style: 'font-size:15px;margin:0 0 8px', text: `复核单 ${selectedReview.reviewId}（封存只读）` }));
    const dl = h('dl', {});
    const rows = [
      ['状态', `${selectedReview.status} · sealed=${selectedReview.sealed}`],
      ['来源核验单', `${selectedReview.sheetId} @ r${selectedReview.sheetRevision}`],
      ['药批号', selectedReview.batchNo],
      ['货品码', selectedReview.productCode],
      ['药品', `${selectedReview.drugName} ${selectedReview.spec || ''}`],
      ['冷链总闸决策态', selectedReview.gateLockedAtDecision ? '落锁' : '敞开'],
      ['通道额度变动', `${selectedReview.capacityBefore} → ${selectedReview.capacityAfter}`],
      ['复核员', selectedReview.operator],
      ['签发时间', selectedReview.decisionAt],
      ['SealHash', selectedReview.sealHash],
      ['验签', data.sealValid ? '✔ SHA-256  canonical 校验通过' : '✘ 哈希不符'],
    ];
    for (const [k, v] of rows) dl.append(h('dt', { text: k }), h('dd', { text: String(v) }));
    reviewDetail.appendChild(dl);
    reviewDetail.appendChild(h('p', { class: 'muted', style: 'font-size:12px;margin:8px 0 0', text: '本单为落定快照：核验单后续升版不改变本单，系统不提供任何修改/删除入口。' }));
  }

  // ---- 控制台动作 ----
  gateBtn.addEventListener('click', async () => {
    const locked = gateBtn.classList.contains('btn-danger');
    const { status, data } = await api('/api/console/gate', {
      method: 'POST', body: JSON.stringify({ locked, reason: locked ? '仓务控制台演练落锁' : null }),
    });
    if (status === 200 && data.ok) {
      renderChannel(data.channel);
      showMsg(locked ? '冷链出库总闸已落锁：冷链批次将被立即挡单。' : '冷链出库总闸已敞开：符合余量的批次可正常签发。', 'ok');
    } else showMsg('总闸操作失败', 'err');
  });
  capacityBtn.addEventListener('click', async () => {
    const cap = Number(capacityInput.value);
    const { status, data } = await api('/api/console/channel', { method: 'POST', body: JSON.stringify({ capacity: cap }) });
    if (status === 200 && data.ok) {
      renderChannel(data.channel);
      showMsg(`当日复核通道额度已设为 ${cap}（已用 ${data.channel.used}）。`, 'ok');
    } else showMsg(`额度设置失败：${data.message || status}`, 'err');
  });

  // ---- 布局装配 ----
  const left = h('div', {}, [
    h('div', { class: 'panel-card' }, [
      h('h2', { text: '① 选择定稿核验单（批号 / 货品码 / 修订号）' }),
      sheetList,
      sheetDetail,
    ]),
    h('div', { class: 'panel-card' }, [
      h('h2', { text: '② 冷链总闸与当日复核通道' }),
      h('div', { class: 'form-row' }, [h('label', { text: '复核员' }), operatorInput]),
      h('div', { class: 'console-row', style: 'margin:10px 0' }, [gateBtn, channelState]),
      h('div', { class: 'console-row', style: 'margin-top:6px' }, [h('label', { text: '通道额度', style: 'font-size:13px;color:var(--ink-2)' }), capacityInput, capacityBtn]),
    ]),
  ]);
  const right = h('div', {}, [
    h('div', { class: 'panel-card' }, [
      h('h2', { text: '③ 已封存复核单（永远只读）' }),
      reviewList,
    ]),
    reviewDetail,
  ]);
  root.appendChild(h('div', { class: 'review-layout' }, [left, right]));

  const controller = {
    root,
    async prefillBatch(batch) {
      await loadSheets();
      const match = sheets.find((s) => s.batchNo === batch.batchNo && s.productCode === batch.productCode);
      if (match) {
        await selectSheet(match.sheetId);
        showMsg(`已从批号查验带入 ${batch.batchNo}，匹配定稿核验单 ${match.sheetId}（r${match.revision}）。`, 'ok');
      } else {
        clearMsg();
        sheetDetail.innerHTML = '';
        sheetDetail.appendChild(h('p', { class: 'inline-msg show err' }, `批号 ${batch.batchNo} 暂无对应定稿核验单，不能直接续签；请先在核验单台账定稿。`));
      }
    },
    refresh: async () => { await Promise.all([loadSheets(), loadReviews(), loadChannel()]); },
  };
  window.__HD_REVIEW__ = controller;

  Promise.all([loadSheets(), loadReviews(), loadChannel()]);
  return controller;
}
