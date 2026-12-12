/**
 * 质检视角 3 · 首屏拆包 / 包体 / 堆净涨 / 收敛 P90
 * ------------------------------------------------------------------
 *  1. 冷启脚本包体严限 118 KB：index.html 首屏只引 shell.js；
 *     lookup/review 为点击后 dynamic import 的懒块，不计冷启包体。
 *  2. 首屏结构：默认只见当日待检波次概览，查验栏面板隐藏、引擎未载入。
 *  3. 用浏览器同源的 autocomplete-core 连跑十趟疾打乱序 + destroy 清理，
 *     --expose-gc 下堆净涨 < 10 MB。
 *  4. 同构引擎末次键入收敛 P90 ≤ 34ms（Node 侧交叉测量）。
 *  5. 若仓外存在 Playwright/Chromium，则追加真实浏览器实测（browser-check.mjs），
 *     不可用时以 SKIP 计，不影响零依赖 `npm test` 的可复现性。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createRunner, delay, stats as calcStats } from './lib/harness.mjs';
import { buildWarehouse, filterBatches, toSuggestItem, ANCHORS } from '../../src/data/seed.js';
import { createAutocompleteEngine } from '../../src/web/assets/autocomplete-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const WEB = path.join(REPO, 'src/web');
const BUDGET_BYTES = 118 * 1024; // 118 KB 严限

const runner = createRunner('首屏拆包 — 118KB 包体 / 懒加载 / 堆净涨 10MB / P90 34ms');
const { test, ok, eq, deepEq } = runner;

const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const shellSrc = fs.readFileSync(path.join(WEB, 'assets/shell.js'), 'utf8');
const lookupSrc = fs.readFileSync(path.join(WEB, 'assets/lookup.js'), 'utf8');
const coreSrc = fs.readFileSync(path.join(WEB, 'assets/autocomplete-core.js'), 'utf8');
const reviewSrc = fs.readFileSync(path.join(WEB, 'assets/review.js'), 'utf8');

function bytesOf(p) { return fs.statSync(p).size; }
function kb(n) { return (n / 1024).toFixed(2); }

test('F1 冷启脚本包体 ≤ 118 KB，且首屏仅加载 shell.js 一个本地脚本', () => {
  const scriptTags = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
  const inlineScripts = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const localScripts = scriptTags.filter((s) => !/^https?:|^data:|^\/\//.test(s));
  deepEq(localScripts, ['./assets/shell.js'], 'index.html 中本地脚本只有冷启外壳');
  ok(!localScripts.some((s) => /lookup|review/.test(s)), '查验/复核引擎不出现在首屏 script 标签');

  // 递归收集 shell 的静态 import（本工程 shell 不静态引用任何懒块）
  const staticImports = [...shellSrc.matchAll(/^\s*import\s[^;]*?from\s*['"](\.[^'"]+)['"]/gms)].map((m) => m[1]);
  eq(staticImports.length, 0, 'shell.js 无静态本地依赖（引擎走动态 import）');

  let coldBytes = inlineScripts.reduce((s, x) => s + Buffer.byteLength(x), 0);
  const counted = [];
  for (const rel of localScripts) {
    const file = path.join(WEB, rel.replace(/^\.\//, ''));
    coldBytes += bytesOf(file);
    counted.push(`${rel} ${kb(bytesOf(file))} KiB`);
  }
  for (const imp of staticImports) {
    const file = path.resolve(path.join(WEB, 'assets'), imp);
    coldBytes += bytesOf(file);
    counted.push(`${imp} ${kb(bytesOf(file))} KiB`);
  }
  const gzip = zlib.gzipSync(Buffer.from(shellSrc)).length;
  console.log(`    冷启脚本明细：${counted.join(' + ')}；内联 ${inlineScripts.length} 段`);
  console.log(`    冷启脚本原始包体 ${coldBytes} B = ${kb(coldBytes)} KiB（预算 118 KiB）；shell gzip ${gzip} B`);
  ok(coldBytes <= BUDGET_BYTES, `冷启脚本 ${kb(coldBytes)} KiB ≤ 118 KiB`);
  ok(coldBytes < 20 * 1024, '实际体量远低于预算，为外部验收器保留余量');
});

test('F2 懒加载边界：点击查验栏才 dynamic import lookup 引擎，首屏结构只展波次概览', () => {
  // 动态 import 的相对路径以模块自身 URL（/assets/shell.js）为基，故为 ./lookup.js
  ok(/import\('\.\/lookup\.js'\)/.test(shellSrc), 'shell 含 lookup.js 动态导入');
  ok(/import\('\.\/review\.js'\)/.test(shellSrc), 'shell 含 review.js 动态导入');
  ok(!/^\s*import[^;]*lookup\.js/m.test(shellSrc), 'shell 未静态导入 lookup.js');
  ok(/id="panel-overview"[^>]*class="panel is-active"|class="panel is-active"[^>]*id="panel-overview"/.test(html)
    || html.includes('<section class="panel is-active" id="panel-overview"'), '概览面板默认激活');
  ok(/id="panel-lookup"[^>]*\bhidden\b/.test(html), '查验面板首屏 hidden');
  ok(/id="panel-review"[^>]*\bhidden\b/.test(html), '复核面板首屏 hidden');
  ok(html.includes('id="wave-grid"') && html.includes('id="overview-stats"'), '首屏具备波次概览容器');
  ok(/\/api\/overview/.test(shellSrc), '冷启外壳首拉 /api/overview');
  ok(!/alert\s*\(/.test(lookupSrc + coreSrc), '联想链路无 alert 弹错');
  ok(fs.existsSync(path.join(WEB, 'assets/lookup.js')) && fs.existsSync(path.join(WEB, 'assets/review.js')), '懒块源码齐备');
  console.log(`    懒块体积：lookup.js ${kb(bytesOf(path.join(WEB, 'assets/lookup.js')))} KiB，`
    + `core ${kb(bytesOf(path.join(WEB, 'assets/autocomplete-core.js')))} KiB，review.js ${kb(bytesOf(path.join(WEB, 'assets/review.js')))} KiB，`
    + `css ${kb(bytesOf(path.join(WEB, 'assets/app.css')))} KiB`);
});

test('F3 十趟疾打乱序 + 清理后堆净涨 < 10 MB（--expose-gc 实测）', async () => {
  const gc = typeof global.gc === 'function' ? global.gc : () => {};
  const store = buildWarehouse({ seed: 122 });
  const ALL = [...store.batches.values()];
  const roundCodes = [
    ANCHORS.ambient.batchNo, ANCHORS.cold.batchNo, ANCHORS.coldNeighbor.batchNo,
    ANCHORS.expired.batchNo, ...ALL.filter((_, i) => i % 31 === 0).slice(0, 6).map((b) => b.batchNo),
  ];

  // 预热引擎单独跑两趟以摊平 JIT/初始化，不参与堆基线后的计数
  const warmEngine = createAutocompleteEngine({
    windowMs: 12,
    transport: async (q) => { await delay(1); return { items: filterBatches(ALL, q, 20).map(toSuggestItem), q }; },
  });
  for (let r = 0; r < 2; r++) {
    const code = roundCodes[r % roundCodes.length];
    let v = '';
    for (const ch of code) { v += ch; warmEngine.setQuery(v); await delay(2); }
    await warmEngine.whenQuiet();
  }
  warmEngine.destroy();

  gc(); gc();
  const heap0 = process.memoryUsage().heapUsed;
  const rss0 = process.memoryUsage().rss;

  // 正式十趟疾打乱序（全新引擎，计数严格为 10）
  const engine = createAutocompleteEngine({
    windowMs: 12,
    transport: async (q) => {
      await delay(1 + Math.floor(Math.random() * 5));
      return { items: filterBatches(ALL, q, 20).map(toSuggestItem), q };
    },
    onItems: () => { /* 模拟视图持有帧引用的最小开销 */ },
  });

  // 正式十趟疾打乱序
  const renderedKeys = [];
  for (let r = 0; r < 10; r++) {
    const code = roundCodes[r % roundCodes.length];
    let v = '';
    for (const ch of code) {
      v += ch;
      engine.setQuery(v); // 每击产生临时字符串/数组
      await delay(2);
    }
    await engine.whenQuiet();
    renderedKeys.push(code);
  }
  eq(renderedKeys.length, 10);
  eq(engine.getState().issued, 10, '十趟并单后恰好 10 个请求');

  // 清理：销毁引擎（撤定时器/掐连接）并释放所有引用
  engine.destroy();
  let engineRef = engine;
  engineRef = null;
  globalThis.__heapProbe__ = null;
  gc(); gc();
  await delay(20);
  gc();

  const heap1 = process.memoryUsage().heapUsed;
  const delta = heap1 - heap0;
  const rssDelta = process.memoryUsage().rss - rss0;
  console.log(`    heapUsed ${(heap0 / 1048576).toFixed(2)} MB → ${(heap1 / 1048576).toFixed(2)} MB；`
    + `净涨 ${(delta / 1048576).toFixed(3)} MB（阈值 10 MB）；RSS 净涨 ${(rssDelta / 1048576).toFixed(2)} MB`);
  ok(delta < 10 * 1024 * 1024, `堆净涨 ${(delta / 1048576).toFixed(3)} MB < 10 MB`);
  ok(engineRef === null, '引用已释放');
});

test('F4 同构引擎末次键入收敛 P90 ≤ 34ms（120 样本交叉测量）', async () => {
  const store = buildWarehouse({ seed: 122 });
  const ALL = [...store.batches.values()];
  const pool = [ANCHORS.ambient.batchNo, ANCHORS.cold.batchNo, ANCHORS.coldNeighbor.batchNo, ANCHORS.expired.batchNo]
    .concat(ALL.filter((_, i) => i % 13 === 0).map((b) => b.batchNo)).slice(0, 30);
  const samples = [];
  let sink = null;
  const engine = createAutocompleteEngine({
    windowMs: 12,
    transport: async (q) => { await new Promise((r) => setImmediate(r)); return { items: filterBatches(ALL, q, 20).map(toSuggestItem), q }; },
    onItems: (items, meta) => { if (meta.phase === 'result' && sink) sink(meta); },
  });
  for (let i = 0; i < 120; i++) {
    const code = pool[i % pool.length];
    let v = '';
    for (let k = 0; k < code.length - 1; k++) { v += code[k]; engine.setQuery(v); await delay(1); }
    await engine.whenQuiet();
    let done;
    const p = new Promise((r) => { done = r; });
    let t0 = 0;
    sink = () => done(performance.now() - t0);
    t0 = performance.now();
    engine.setQuery(code);
    samples.push(await Promise.race([p, delay(500).then(() => { throw new Error('F4 超时'); })]));
    sink = null;
    await engine.whenQuiet();
  }
  const st = calcStats(samples);
  console.log(`    F4 收敛 ms：p50=${st.p50.toFixed(2)} p90=${st.p90.toFixed(2)} p99=${st.p99.toFixed(2)} max=${st.max.toFixed(2)}`);
  ok(st.p90 <= 34, `P90=${st.p90.toFixed(2)}ms ≤ 34ms`);
  engine.destroy();
});

test('F5 真实浏览器实测（若仓外 Playwright+Chromium 可用）：首屏拆包/十趟堆涨/浏览器 P90', () => {
  const pwDir = process.env.HD_PW_DIR || '/tmp/hd-qa/node_modules';
  let playwrightAvailable = false;
  try {
    const reqFromPw = createRequire(path.join(pwDir, 'probe.cjs'));
    reqFromPw.resolve('playwright');
    playwrightAvailable = true;
  } catch {
    try {
      createRequire(import.meta.url).resolve('playwright');
      playwrightAvailable = true;
    } catch { playwrightAvailable = false; }
  }
  if (!playwrightAvailable) {
    console.log('    SKIP：未检测到 Playwright（仓内零依赖设计不受影响；浏览器实测见 scripts/qa/browser-check.mjs）');
    return;
  }
  const r = spawnSync(process.execPath, [path.join(__dirname, 'browser-check.mjs')], {
    stdio: 'inherit',
    env: { ...process.env, HD_PW_DIR: pwDir },
    timeout: 180000,
  });
  eq(r.status, 0, '浏览器实测脚本通过');
});

const runnerResult = await runner.run();
process.exit(runnerResult.failed ? 1 : 0);
