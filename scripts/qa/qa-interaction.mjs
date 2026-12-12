/**
 * 质检视角 1 · 交互实测：批号联想防反盖 + 请求收敛 + 掐断无报错
 * ------------------------------------------------------------------
 *  Part A 复演旧疾：早期“敲一字发一包、来包照单全收”的朴素实现，
 *          在可控乱序传输下必然出现候选反盖与 14 路在途堆叠。
 *  Part B 验明优化版（src/web/assets/autocomplete-core.js，浏览器同一份）：
 *          微窗并单、单调递增号、主动掐停、逐字复核、清空瞬切、静默吞并、
 *          十趟疾打收束、末次键入收敛 P90 ≤ 34ms。
 *  Part C 真实 HTTP + chaos 延迟画像：短串迟归 premise 成立，优化引擎
 *          在真实链路上收尾精准、发包收敛、无报错。
 */
import { createRunner, delay, stats as calcStats, startServer, stopServer, jfetch } from './lib/harness.mjs';
import { buildWarehouse, filterBatches, toSuggestItem, ANCHORS } from '../../src/data/seed.js';
import { createAutocompleteEngine } from '../../src/web/assets/autocomplete-core.js';

const runner = createRunner('交互实测 — 乱序反盖复演 / 优化引擎收敛');
const { test, ok, eq, deepEq } = runner;

const store = buildWarehouse({ seed: 122 });
const ALL = [...store.batches.values()];
const CODE = ANCHORS.ambient.batchNo; // HD20260915A007（14 位）
const fullExpected = filterBatches(ALL, CODE, 20).map(toSuggestItem);
const codes = [
  ANCHORS.ambient.batchNo,
  ANCHORS.cold.batchNo,
  ANCHORS.coldNeighbor.batchNo,
  ANCHORS.expired.batchNo,
  ...ALL.filter((b) => b.batchNo.startsWith('HD2026')).slice(0, 6).map((b) => b.batchNo),
];

let unhandled = 0;
process.on('unhandledRejection', (err) => { unhandled += 1; console.error('UNHANDLED_REJECTION', err); });

/* ---------------- 可控传输（手动挂起 / 自动放行双模式） ---------------- */
function createTransport(opts = {}) {
  const { abortMode = 'reject', auto = false, mapper, latency = () => 1 } = opts;
  const calls = [];
  const pending = new Map();
  let active = 0;
  let maxActive = 0;
  let idc = 0;

  function finish(entry, resolveValue) {
    if (entry.settled) return;
    entry.settled = true;
    active -= 1;
    pending.delete(entry.id);
    entry.resolve(resolveValue);
  }

  function transport(query, ctx = {}) {
    const id = ++idc;
    calls.push({ id, query, seq: ctx.seq || null });
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve, reject) => {
      const entry = { id, query, resolve, reject, settled: false, timer: null };
      pending.set(id, entry);
      ctx.signal?.addEventListener?.('abort', () => {
        if (entry.settled) return;
        if (abortMode === 'ignore') return; // 模拟掐停指令到达但旧包仍将迟归
        if (entry.timer) clearTimeout(entry.timer);
        entry.settled = true;
        active -= 1;
        pending.delete(id);
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
      if (auto) {
        const ms = typeof latency === 'function' ? latency(query) : latency;
        entry.timer = setTimeout(() => {
          if (entry.settled) return;
          const items = mapper ? mapper(query) : [];
          finish(entry, { items, q: query });
        }, ms);
        // 注意：测试桩的放行定时器必须保持 ref，否则 await 其结果时
        // 事件循环会被误判为空（Node 顶层 await 未完成 → exit 13）。
      }
    });
  }

  function settle(id, items, q) {
    const e = pending.get(id);
    if (!e) return false;
    finish(e, { items, q: q ?? e.query });
    return true;
  }
  function settleQuery(query, items, q) {
    const e = [...pending.values()].find((p) => p.query === query);
    return e ? settle(e.id, items, q) : false;
  }
  return {
    transport, calls, settle, settleQuery,
    pendingCount: () => pending.size,
    active: () => active,
    maxActive: () => maxActive,
  };
}

const itemsFor = (q, limit = 20) => filterBatches(ALL, q, limit).map(toSuggestItem);

/* ---------------- Part A：旧疾复演 ---------------- */
test('A1 朴素直发实现：14 次击键 = 14 包且在途堆叠到 14，末帧被单字符旧包反盖', async () => {
  const tr = createTransport();
  const renders = [];
  class NaiveTypeahead {
    constructor() { this.value = ''; this.seq = 0; }
    onInput(v) {
      this.value = v;
      this.seq += 1;
      // 旧实现：敲一字发一包，响应照单全收，无序号、无中止、无当前键复核
      tr.transport(v).then((resp) => renders.push({ q: resp.q, items: resp.items }));
    }
  }
  const naive = new NaiveTypeahead();
  for (const ch of CODE) naive.onInput(naive.value + ch);
  eq(tr.calls.length, CODE.length, '每键一包，请求数=击键数');
  eq(tr.maxActive(), CODE.length, '所有短串查验并发悬而未决');
  eq(tr.pendingCount(), CODE.length, '14 条并发查验堆叠');

  // 先让齐整长串（最后一击）的精准包归来
  tr.settleQuery(CODE, fullExpected, CODE);
  // 再按“短串迟归半秒”的现实顺序，从长到短补发旧包，单字符包最晚
  for (let len = CODE.length - 1; len >= 1; len--) {
    const q = CODE.slice(0, len);
    tr.settleQuery(q, itemsFor(q, 100), q);
  }
  await delay(10); // 等待朴素实现的 .then 照单渲染全部落屏
  eq(renders.length, CODE.length, '14 个回包全部被照单渲染');
  const finalRender = renders[renders.length - 1];
  eq(finalRender.q, CODE[0], '最终落屏的是最早发出的单字符旧包回声 H');
  ok(finalRender.items.length > fullExpected.length, '旧短串候选面远大于完整批号结果');
  const correctRender = renders.find((r) => r.q === CODE);
  ok(correctRender && correctRender.items.some((i) => i.batchNo === CODE), '完整批号精准候选确实曾被渲染');
  // 反盖铁证：操作员当前输入已是完整 CODE，下拉却被 H 的旧列表顶换
  const finalBatchNos = finalRender.items.map((i) => i.batchNo);
  ok(finalBatchNos.length >= 20, '最终列表是 H 前缀的宽泛旧列表');
  ok(!(finalRender.q === CODE), '当前完整批号的精准列表被过时短串结果反盖');
  console.log(`    复演证据：末帧回声 q="${finalRender.q}"，候选 ${finalRender.items.length} 条；`
    + `当前输入="${CODE}" 正确结果仅 ${fullExpected.length} 条`);
});

/* ---------------- Part B：优化引擎 ---------------- */
test('B1 微窗并单：14 连击在 12ms 窗内合并为 1 次发包且候选精准', async () => {
  const tr = createTransport({ auto: true, mapper: (q) => itemsFor(q), latency: () => 1 });
  const renders = [];
  const engine = createAutocompleteEngine({
    transport: tr.transport,
    windowMs: 12,
    onItems: (items, meta) => renders.push({ items, meta }),
  });
  let v = '';
  for (const ch of CODE) { v += ch; engine.setQuery(v); await delay(1); }
  await engine.whenQuiet();
  eq(tr.calls.length, 1, '整段快打只发 1 包');
  eq(tr.calls[0].query, CODE, '唯一请求的键是完整批号');
  eq(tr.maxActive(), 1, '在途并发恒为 1');
  const results = renders.filter((r) => r.meta.phase === 'result');
  eq(results.length, 1, '只有一帧结果渲染');
  const last = results[results.length - 1];
  eq(last.meta.key, CODE);
  eq(last.items.length, fullExpected.length);
  ok(last.items.every((it) => it.batchNo.toUpperCase().startsWith(CODE) || it.productCode.startsWith(CODE)),
    '每条候选与完整输入逐字对口');
  ok(last.items.some((it) => it.batchNo === CODE), '锚点批号在列且居前');
  eq(engine.getState().staleDropped, 0);
  eq(engine.getState().transportErrors, 0);
  engine.destroy();
});

test('B2 先发后至乱序包：递增号 + 当前键双重守卫，迟归旧包永不渲染', async () => {
  // abortMode=ignore：模拟服务端回包已在路上、掐停不影响旧包迟归
  const tr = createTransport({ abortMode: 'ignore' });
  const resultFrames = [];
  const faults = [];
  const engine = createAutocompleteEngine({
    transport: tr.transport,
    windowMs: 5,
    onItems: (items, meta) => { if (meta.phase === 'result') resultFrames.push({ key: meta.key, n: items.length }); },
    onFault: (f) => faults.push(f.kind),
  });

  engine.setQuery('H');
  await delay(18);
  eq(tr.calls.length, 1, 'H 已发出（旧途 A）');
  const callA = tr.calls[0];

  engine.setQuery(CODE); // 新一代完整串
  await delay(18);
  eq(tr.calls.length, 2, '完整串发出（新途 B）');
  const callB = tr.calls[1];
  ok(callB.seq > callA.seq, '请求代际号单调递增');

  // 先让新途 B 的精准包归来
  tr.settle(callB.id, fullExpected, CODE);
  await delay(5);
  eq(resultFrames.length, 1, '仅新途结果渲染一帧');
  eq(resultFrames[0].key, CODE);

  // 旧途 A 的宽泛包姗姗来迟（真实“先发后至”）
  tr.settle(callA.id, itemsFor('H', 100), 'H');
  await delay(10);
  await engine.whenQuiet();

  eq(resultFrames.length, 1, '旧包被递增号筛掉，没有产生第二帧');
  eq(resultFrames.map((f) => f.key).join(','), CODE, '下拉始终只指向当前完整输入');
  ok(faults.includes('stale-dropped'), '旧包计入 stale-dropped 遥测');
  ok(engine.getState().staleDropped >= 1, `staleDropped=${engine.getState().staleDropped}`);
  eq(engine.getState().transportErrors, 0, '乱序不构成链路错误');
  engine.destroy();
});

test('B3 主动掐停旧途：AbortError 静默吞并，无错误外溢、后续联想正常', async () => {
  const tr = createTransport({ abortMode: 'reject' });
  const faults = [];
  const phases = [];
  const engine = createAutocompleteEngine({
    transport: tr.transport, windowMs: 5,
    onItems: (_items, meta) => phases.push(meta.phase),
    onFault: (f) => faults.push(f.kind),
  });

  engine.setQuery('HD2026');
  await delay(18); // 旧途 A 在途挂起
  const callA = tr.calls[tr.calls.length - 1];
  eq(callA.query, 'HD2026');

  engine.setQuery(CODE); // 新代际立即掐停旧途 A
  await delay(20); // 让 abort 拒绝链跑完
  ok(faults.includes('aborted'), '旧途取消被识别为 aborted 并静默吞并');
  ok(!faults.includes('transport-error'), 'AbortError 未被当作链路故障');
  eq(engine.getState().transportErrors, 0);
  ok(!phases.includes('error'), '视图从未收到 error 帧（无弹错来源）');

  // 放行新途 B
  const callB = tr.calls[tr.calls.length - 1];
  eq(callB.query, CODE);
  tr.settle(callB.id, fullExpected, CODE);
  await engine.whenQuiet();
  eq(phases.filter((p) => p === 'result').length, 1, '新途精准结果正常渲染');

  // 掐断之后继续正常联想
  const coldCode = ANCHORS.cold.batchNo;
  engine.setQuery(coldCode);
  await delay(15); // 等并窗闭、请求发出
  const callC = tr.calls[tr.calls.length - 1];
  eq(callC.query, coldCode, '后续请求照常发出，未被取消阻滞');
  tr.settle(callC.id, itemsFor(coldCode), coldCode);
  await engine.whenQuiet();
  eq(engine.getState().transportErrors, 0);
  ok(unhandled === 0, '全程无 unhandledRejection');
  engine.destroy();
});

test('B4 一键清零/退格削减：旧条目同步瞬刻清空且待发窗撤销', async () => {
  const tr = createTransport({ auto: true, mapper: (q) => itemsFor(q), latency: () => 1 });
  const frames = [];
  const engine = createAutocompleteEngine({
    transport: tr.transport, windowMs: 30, // 故意大窗，验证清零撤窗
    onItems: (items, meta) => frames.push({ phase: meta.phase, n: items.length, key: meta.key }),
  });

  engine.setQuery('HD20260915');
  await engine.whenQuiet();
  const before = frames.filter((f) => f.phase === 'result');
  eq(before.length, 1);
  ok(before[0].n > 0, '前置候选已收敛');

  // 退格削减到更短键：setQuery 返回前必须已同步下发 loading 空候选帧
  engine.setQuery('HD2');
  const syncFrame = frames[frames.length - 1];
  eq(syncFrame.phase, 'loading', '击键瞬间同步撤下旧候选（loading 非候选）');
  eq(syncFrame.n, 0);

  // 一键清零：同步 idle 空帧，且大窗内的请求永不发出
  engine.clear();
  const idleFrame = frames[frames.length - 1];
  eq(idleFrame.phase, 'idle');
  eq(idleFrame.n, 0);
  await delay(60);
  eq(tr.calls.length, 1, '只有早先收敛的 1 包；退格/清零后的待发窗全部撤销');

  // 清零后重新输入仍正常收敛
  engine.setQuery(CODE);
  await engine.whenQuiet();
  eq(tr.calls.length, 2);
  eq(tr.calls[1].query, CODE);
  const lastResult = [...frames].reverse().find((f) => f.phase === 'result');
  eq(lastResult.key, CODE);
  engine.destroy();
});

test('B5 十趟疾打乱序：每趟收尾精准、总发包=10、峰值在途≤1、零真实故障', async () => {
  const tr = createTransport({
    auto: true,
    mapper: (q) => itemsFor(q),
    latency: () => 2 + Math.floor(Math.random() * 6), // 库表检索快慢参差
  });
  const faults = [];
  const finalByRound = [];
  const engine = createAutocompleteEngine({
    transport: tr.transport,
    windowMs: 12,
    onItems: (items, meta) => { if (meta.phase === 'result') finalByRound.push({ key: meta.key, batchNos: items.map((i) => i.batchNo) }); },
    onFault: (f) => faults.push(f.kind),
  });

  for (let r = 0; r < 10; r++) {
    const code = codes[r % codes.length];
    let v = '';
    // 极限疾打：字符间 2ms，全部落在 12ms 并窗内
    for (const ch of code) { v += ch; engine.setQuery(v); await delay(2); }
    await Promise.race([
      engine.whenQuiet(),
      delay(3000).then(() => { throw new Error(`第 ${r + 1} 趟收敛超时`); }),
    ]);
    const expected = filterBatches(ALL, code, 20).map((b) => b.batchNo);
    const got = finalByRound[finalByRound.length - 1];
    eq(got.key, code, `第 ${r + 1} 趟收尾键=${code}`);
    deepEq(got.batchNos, expected, `第 ${r + 1} 趟候选与库表逐字一致`);
    ok(got.batchNos.every((n) => n.startsWith(code)), `第 ${r + 1} 趟无一对口外条目`);
  }
  eq(engine.getState().issued, 10, '十趟 140+ 击键仅收敛为 10 个发包');
  eq(tr.maxActive(), 1, '传输层峰值在途并发 = 1');
  eq(engine.getState().maxInFlight, 1, '引擎统计峰值在途 = 1');
  eq(engine.getState().transportErrors, 0, '十趟无真实传输故障');
  ok(!faults.includes('transport-error'), '无 transport-error 遥测');
  eq(unhandled, 0, '全程无 unhandledRejection（掐断无报错）');
  engine.destroy();
  const totalKeys = codes.slice(0, 10).reduce((n, c) => n + c.length, 0);
  console.log(`    收束证据：10 趟共 ${totalKeys} 次击键 → 引擎发包 ${engine.getState().issued} 次（朴素实现将达 ${totalKeys} 包）`);
});

test('B6 末次键入落定 → 候选收敛 P90 ≤ 34ms（200 样本，同构引擎+极速传输）', async () => {
  const samples = [];
  let sink = null;
  const fastTransport = async (q) => {
    await new Promise((r) => setImmediate(r));
    return { items: itemsFor(q), q };
  };
  const engine = createAutocompleteEngine({
    transport: fastTransport,
    windowMs: 12,
    onItems: (items, meta) => { if (meta.phase === 'result' && sink) sink({ meta }); },
  });
  const pool = codes.concat(ALL.filter((_, i) => i % 17 === 0).map((b) => b.batchNo)).slice(0, 40);
  for (let t = 0; t < 200; t++) {
    const code = pool[t % pool.length];
    let v = '';
    for (let i = 0; i < code.length - 1; i++) { v += code[i]; engine.setQuery(v); await delay(1); }
    await engine.whenQuiet(); // 前缀窗先收敛，避免污染末次计时
    let resolveTrial;
    const done = new Promise((res) => { resolveTrial = res; });
    let t0 = 0;
    sink = ({ meta }) => resolveTrial(performance.now() - t0);
    t0 = performance.now();
    engine.setQuery(code); // 末次键入落定
    const dt = await Promise.race([
      done,
      delay(500).then(() => { throw new Error('P90 样本超时'); }),
    ]);
    samples.push(dt);
    sink = null;
    await engine.whenQuiet();
  }
  const st = calcStats(samples);
  console.log(`    收敛时延 ms：n=${st.n} p50=${st.p50.toFixed(2)} p90=${st.p90.toFixed(2)} p99=${st.p99.toFixed(2)} max=${st.max.toFixed(2)} avg=${st.avg.toFixed(2)}`);
  ok(st.p90 <= 34, `P90=${st.p90.toFixed(2)}ms 必须 ≤ 34ms`);
  engine.destroy();
});

/* ---------------- Part C：真实 HTTP + chaos ---------------- */
test('C1 真实 HTTP chaos 链路复演短串迟归，并验证引擎端到端收束', async () => {
  const ctx = await startServer({ HD_LATENCY_PROFILE: 'chaos' });
  try {
    // 前提验证：单字符短串 vs 完整长串同时发出，长串必先归
    const tA = performance.now();
    const shortP = jfetch(ctx.base, '/api/batches/suggest?q=H&limit=20').then(() => ({ kind: 'short', dt: performance.now() - tA }));
    await delay(5);
    const tB = performance.now();
    const longP = jfetch(ctx.base, `/api/batches/suggest?q=${encodeURIComponent(CODE)}&limit=20`).then(() => ({ kind: 'long', dt: performance.now() - tB }));
    const order = await Promise.all([shortP, longP]);
    const short = order.find((o) => o.kind === 'short');
    const long = order.find((o) => o.kind === 'long');
    console.log(`    chaos 归包耗时：短串 H=${short.dt.toFixed(0)}ms，完整串=${long.dt.toFixed(0)}ms`);
    ok(long.dt < short.dt, 'chaos 画像下齐整长串确实早于短串归包（先发后至 premise）');

    let httpCalls = 0;
    const faults = [];
    const frames = [];
    const engine = createAutocompleteEngine({
      windowMs: 12,
      transport: async (q, { signal }) => {
        httpCalls += 1;
        const r = await fetch(`${ctx.base}/api/batches/suggest?q=${encodeURIComponent(q)}&limit=20`, { signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      },
      onItems: (items, meta) => frames.push({ phase: meta.phase, key: meta.key, n: items.length }),
      onFault: (f) => faults.push(f.kind),
    });

    const roundCodes = [CODE, ANCHORS.cold.batchNo, ANCHORS.coldNeighbor.batchNo, codes[5], codes[6]];
    for (let r = 0; r < roundCodes.length; r++) {
      const code = roundCodes[r];
      let v = '';
      for (const ch of code) { v += ch; engine.setQuery(v); await delay(3); }
      await Promise.race([
        engine.whenQuiet(),
        delay(4000).then(() => { throw new Error('HTTP 快打收敛超时'); }),
      ]);
      const result = [...frames].reverse().find((f) => f.phase === 'result');
      eq(result.key, code, `HTTP 第 ${r + 1} 趟收尾键精准`);
      ok(result.n > 0, '有候选返回');
    }
    eq(httpCalls, roundCodes.length, `真实链路 5 趟疾打仅 ${httpCalls} 包（每趟并单 1 包）`);
    eq(engine.getState().maxInFlight, 1);
    eq(engine.getState().transportErrors, 0);
    ok(!faults.some((k) => k === 'transport-error'), 'HTTP 掐断/乱序全程无错误上抛');
    eq(unhandled, 0, 'HTTP 阶段无 unhandledRejection');
    engine.destroy();
  } finally {
    await stopServer(ctx);
  }
});

test('C2 大量半程断链掐停：客户端 AbortError 静默、服务存活且后续查询正常', async () => {
  const ctx = await startServer({ HD_LATENCY_PROFILE: 'chaos' });
  try {
    // 8 个短串慢查验并发发出，随即分批掐停（模拟疾打中新途掐旧途 / 操作员放弃）
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => {
      const ac = new AbortController();
      const p = fetch(`${ctx.base}/api/batches/suggest?q=H&limit=20`, { signal: ac.signal })
        .then((r) => r.json());
      setTimeout(() => ac.abort(), 20 + i * 8);
      return p;
    }));
    const abortedCount = outcomes.filter((o) => o.status === 'rejected' && o.reason?.name === 'AbortError').length;
    eq(abortedCount, 8, '8 个被掐请求在客户端均以 AbortError 结束（由引擎静默吞并的同一类取消）');
    await delay(120); // 让服务端感知断链
    eq(ctx.child.exitCode, null, '服务进程未因半程断链崩溃');
    ok(!ctx.logs.some((l) => l.includes('SERVER_ERROR')), '服务日志无 SERVER_ERROR');

    // 断链风暴之后正常查询仍秒回精准结果
    const after = await jfetch(ctx.base, `/api/batches/suggest?q=${encodeURIComponent(CODE)}&limit=20`);
    eq(after.status, 200);
    eq(after.data.q, CODE);
    ok(after.data.items.some((i) => i.batchNo === CODE), '掐断风暴后完整批号查验照常');
    const health = await jfetch(ctx.base, '/api/health');
    eq(health.status, 200, '健康检查正常');

    // 引擎层面制造“上一串在途、新一串并窗后发”的重叠，验证掐停旧途 + 收尾精准
    const faults = [];
    const frames = [];
    const engine = createAutocompleteEngine({
      windowMs: 12,
      transport: async (q, { signal }) => {
        const r = await fetch(`${ctx.base}/api/batches/suggest?q=${encodeURIComponent(q)}&limit=20`, { signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      },
      onItems: (items, meta) => frames.push({ phase: meta.phase, key: meta.key, n: items.length }),
      onFault: (f) => faults.push(f.kind),
    });
    // 第一趟只打前 6 位并等其发包（chaos 下短键更慢，确保在途）
    let v1 = '';
    for (const ch of CODE.slice(0, 6)) { v1 += ch; engine.setQuery(v1); await delay(3); }
    await delay(25); // 越过 12ms 并窗，首请求已在服务端延迟中
    // 紧接着打完完整新串（新代际发包时掐停旧途）
    let v2 = v1;
    for (const ch of CODE.slice(6)) { v2 += ch; engine.setQuery(v2); await delay(3); }
    await Promise.race([engine.whenQuiet(), delay(4000).then(() => { throw new Error('C2 引擎收敛超时'); })]);
    const result = [...frames].reverse().find((f) => f.phase === 'result');
    eq(result.key, CODE, '重叠掐停后收尾仍指向完整当前输入');
    ok(result.n >= 1);
    ok(engine.getState().aborted >= 1 || faults.includes('aborted') || engine.getState().staleDropped >= 1,
      '旧途被掐停或被代际号丢弃');
    eq(engine.getState().transportErrors, 0, 'AbortError 不计为传输故障');
    engine.destroy();
  } finally {
    await stopServer(ctx);
  }
});

const runnerResult = await runner.run();
process.exit(runnerResult.failed ? 1 : 0);
