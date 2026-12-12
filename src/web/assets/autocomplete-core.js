/**
 * 批号即时联想状态机（环境无关的纯 ESM，浏览器与 Node 质检共用同一份实现）
 * ========================================================================
 *
 * 所选路线：【微窗并单 + 单调递增号】（题面方案 B），并叠加主动掐停与
 * 客户端逐字复核，死守两条底线：
 *
 *  1. 防反盖：每次发包取单调递增 seq；回包落定先比 seq，再比对“当前输入
 *     归一化键”与回包回声；非最新一代的迟归旧包一律丢弃，永不渲染。
 *  2. 发包收束：极短并窗内的连击只发一次请求；发新途前 abort 旧途，
 *     在途并发恒 ≤ 1；清空/退格到空立即撤定时器、掐在途并同步清空列表。
 *
 *  取消（AbortError）与代际失效（stale）只计内部统计并走 onFault 遥测，
 *  绝不向操作员弹错，也不影响后续输入。
 *
 * 不直接触碰 DOM：通过 onItems(items, meta) 回调把结果交给视图层。
 */

export const DEFAULT_COALESCE_MS = 12;

export function normalizeKey(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

/** 逐字对口校验：候选项的批号/货品码必须以当前输入键开头（中文品名包含） */
export function itemMatchesKey(item, key) {
  const k = normalizeKey(key);
  if (!k) return false;
  const batchNo = String(item?.batchNo || '').toUpperCase();
  if (batchNo.startsWith(k)) return true;
  const productCode = String(item?.productCode || '').toUpperCase();
  if (productCode.startsWith(k)) return true;
  if (/[一-鿿]/.test(k) && String(item?.drugName || '').includes(k)) return true;
  return false;
}

function defaultNow() {
  if (typeof globalThis.performance !== 'undefined' && typeof globalThis.performance.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

export function createAutocompleteEngine(options = {}) {
  const transport = options.transport;
  if (typeof transport !== 'function') {
    throw new Error('AutocompleteEngine requires a transport(queryKey, ctx)');
  }
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : DEFAULT_COALESCE_MS;
  const onItems = typeof options.onItems === 'function' ? options.onItems : () => {};
  const onFault = typeof options.onFault === 'function' ? options.onFault : () => {};
  const now = typeof options.now === 'function' ? options.now : defaultNow;
  const setTimer = options.setTimer || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options.clearTimer || ((id) => globalThis.clearTimeout(id));

  let rawValue = '';          // 输入框当前原文（视图层负责回填，引擎不改写）
  let currentKey = '';        // 当前检索键（归一化）
  let timerId = null;         // 并窗定时器
  let generation = 0;        // 单调代际号：每次“发包/清零”推进
  let activeController = null;
  let inFlight = 0;
  let destroyed = false;

  const stats = {
    keystrokes: 0,
    issued: 0,        // 真正发出的查验请求数（收束效果看它）
    rendered: 0,      // 实际渲染的结果包数
    staleDropped: 0,  // 递增号/当前键筛掉的迟归包
    aborted: 0,       // 主动掐停的旧途
    cancelledEmpty: 0,// 清零/退格取消的待发窗
    transportErrors: 0,
    maxInFlight: 0,
  };

  const quietWaiters = [];

  function emit(items, meta) {
    if (destroyed) return;
    onItems(items, meta);
  }

  function fault(kind, detail) {
    if (kind === 'stale-dropped') stats.staleDropped += 1;
    else if (kind === 'aborted') stats.aborted += 1;
    else if (kind === 'transport-error') stats.transportErrors += 1;
    try {
      onFault({ kind, ...detail, stats: snapshotStats() });
    } catch {
      /* 遥测回调本身不得影响联想主链路 */
    }
  }

  function snapshotStats() {
    return { ...stats, inFlight, timerPending: timerId !== null, generation };
  }

  function resolveQuietWaiters() {
    if (timerId === null && inFlight === 0) {
      const waiters = quietWaiters.splice(0);
      for (const resolve of waiters) {
        try { resolve(); } catch { /* noop */ }
      }
    }
  }

  function clearCoalesceTimer() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function abortActive(reason) {
    if (activeController) {
      const c = activeController;
      activeController = null;
      try { c.abort(reason || 'superseded'); } catch { /* noop */ }
    }
  }

  /** 并窗结束后真正发包 */
  async function issue(forKey, forRaw) {
    if (destroyed) return;
    if (forKey !== currentKey) return; // 窗内又被改写，本次排程作废

    const seq = ++generation; // 单调递增号：新一代请求
    clearCoalesceTimer();
    abortActive('newer-query'); // 掐停前序未完连接：在途并发锁死为 1

    const controller = new AbortController();
    activeController = controller;
    inFlight += 1;
    stats.issued += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    const t0 = now();

    try {
      const resp = await transport(forKey, { signal: controller.signal, seq, raw: forRaw });

      // 防线一：单调号。先发后至的旧包 seq 必然落后，静默吞并。
      if (seq !== generation) {
        fault('stale-dropped', { seq, generation, key: forKey, reason: 'seq' });
        return;
      }
      // 防线二：当前输入逐字对口（键级）。
      if (forKey !== currentKey) {
        fault('stale-dropped', { seq, generation, key: forKey, currentKey, reason: 'key' });
        return;
      }
      const items = Array.isArray(resp && resp.items) ? resp.items : [];
      const echoedKey = normalizeKey(resp && resp.q != null ? resp.q : forKey);
      if (echoedKey !== forKey) {
        fault('stale-dropped', { seq, key: forKey, echoedKey, reason: 'echo' });
        return;
      }
      // 防线三：逐条逐字校验，任何不沾当前输入的条目一律不进下拉。
      const verified = items.filter((it) => itemMatchesKey(it, forKey));
      if (verified.length !== items.length) {
        fault('stale-dropped', { seq, key: forKey, reason: 'item-verb', dropped: items.length - verified.length });
      }
      stats.rendered += 1;
      emit(verified, {
        phase: verified.length > 0 ? 'result' : 'empty',
        key: forKey,
        query: rawValue,
        seq,
        elapsedMs: now() - t0,
      });
    } catch (err) {
      const aborted = (err && err.name === 'AbortError') || controller.signal.aborted;
      if (aborted) {
        // 主动取消 / 被新一代掐停：静默吞并，不弹错、不阻滞。
        fault('aborted', { seq, key: forKey });
      } else {
        // 真实链路故障同样不弹告警，仅以空态交由下次键入自然重试。
        fault('transport-error', { seq, key: forKey, message: String((err && err.message) || err) });
        if (seq === generation && forKey === currentKey) {
          emit([], { phase: 'error', key: forKey, query: rawValue, seq });
        }
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      if (activeController === controller) activeController = null;
      resolveQuietWaiters();
    }
  }

  /**
   * 输入框每次变更调用（等价于一次 keystroke / input 事件后的取值）。
   * @param {string} raw 输入框当前完整原文
   */
  function setQuery(raw) {
    if (destroyed) return;
    stats.keystrokes += 1;
    rawValue = String(raw ?? '');
    const nextKey = normalizeKey(rawValue);
    currentKey = nextKey;

    clearCoalesceTimer();

    if (nextKey === '') {
      // 一键清零 / 退格削减至空：旧条目瞬刻清空，待发窗与在途一并作废。
      generation += 1;
      stats.cancelledEmpty += 1;
      abortActive('cleared');
      emit([], { phase: 'idle', key: '', query: rawValue, seq: generation });
      resolveQuietWaiters();
      return;
    }

    // 同步撤下上一串的候选（加载态不是候选项），保证下拉中永不出现
    // 与输入框当前字符不对口的旧条目。
    emit([], { phase: 'loading', key: nextKey, query: rawValue, seq: generation });

    // 微窗并单：窗口内的连续连击只保留最后一次取值，窗闭发一包。
    timerId = setTimer(() => {
      timerId = null;
      void issue(nextKey, rawValue);
    }, windowMs);
  }

  /** 显式清空（清零按钮 / Esc）。 */
  function clear() {
    setQuery('');
  }

  /** 测试/卸载用：销毁引擎，撤定时器、掐连接、释放等待。 */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearCoalesceTimer();
    generation += 1;
    abortActive('destroyed');
    const waiters = quietWaiters.splice(0);
    for (const resolve of waiters) {
      try { resolve(); } catch { /* noop */ }
    }
  }

  /** 等待“并窗已闭且在途归零”，质检驱动快打后据此收束。 */
  function whenQuiet() {
    if (destroyed || (timerId === null && inFlight === 0)) return Promise.resolve();
    return new Promise((resolve) => quietWaiters.push(resolve));
  }

  function getState() {
    return snapshotStats();
  }

  return { setQuery, clear, destroy, whenQuiet, getState, itemMatchesKey, normalizeKey };
}

/**
 * 浏览器默认传输：走同源查验接口。
 * 不做任何重试/弹窗——收敛与防反盖由引擎负责。
 */
export function createHttpTransport(fetchImpl = globalThis.fetch) {
  return async function httpTransport(key, { signal } = {}) {
    const url = `/api/batches/suggest?q=${encodeURIComponent(key)}&limit=20`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) throw new Error(`suggest HTTP ${res.status}`);
    const data = await res.json();
    return { items: data.items || [], q: data.q, meta: data.meta || null };
  };
}
