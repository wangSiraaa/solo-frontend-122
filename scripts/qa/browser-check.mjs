/**
 * 真实浏览器实测（可选增强项）
 * ------------------------------------------------------------------
 * 仅当仓外存在 Playwright + 已补齐系统库（本机 /tmp/hd-qa）时由
 * qa-frontend.mjs F5 拉起；任何缺失都以 SKIP(0) 退出，不影响零依赖
 * `npm test` 的离线可复现性。
 *
 * 实测内容（对应题面第三视角的真机部分）：
 *  - 冷启进页只加载 shell.js，首屏只展当日波次概览，lookup/review  chunk 未取；
 *  - 点击「批号查验」才动态加载 lookup.js + autocomplete-core.js；
 *  - 真实 DOM 事件驱动十趟疾打乱序：收尾候选与库表逐字一致；
 *  - 末次键入→候选渲染 P90 ≤ 34ms（页面内 performance.now 度量）；
 *  - 十趟 + 清零清理后 performance.memory.usedJSHeapSize 净涨 < 10 MB；
 *  - 全程无 pageerror / console error / 失败请求。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer, stopServer, delay } from './lib/harness.mjs';
import { buildWarehouse, filterBatches, ANCHORS } from '../../src/data/seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pwDir = process.env.HD_PW_DIR || '/tmp/hd-qa/node_modules';
const libPath = '/tmp/hd-qa/root/lib/aarch64-linux-gnu:/tmp/hd-qa/root/usr/lib/aarch64-linux-gnu';

function fail(msg) { console.error(`  ✗ BROWSER FAIL: ${msg}`); process.exitCode = 1; }
function ok(cond, msg) { if (cond) console.log(`  ✓ ${msg}`); else fail(msg); }

let playwright;
try {
  const require = createRequire(path.join(pwDir, 'probe.cjs'));
  playwright = require('playwright');
} catch (err) {
  console.log(`  SKIP 真实浏览器实测：Playwright 不可用（${err.message.split('\n')[0]}）`);
  process.exit(0);
}

const store = buildWarehouse({ seed: 122 });
const ALL = [...store.batches.values()];
const roundCodes = [
  ANCHORS.ambient.batchNo, ANCHORS.cold.batchNo, ANCHORS.coldNeighbor.batchNo,
  ANCHORS.expired.batchNo,
  ...ALL.filter((_, i) => i % 29 === 0).slice(0, 6).map((b) => b.batchNo),
];
const p90Codes = [...roundCodes, ...ALL.filter((_, i) => i % 7 === 0).slice(0, 24).map((b) => b.batchNo)].slice(0, 34);

const browserEnv = { ...process.env };
if (fs.existsSync('/tmp/hd-qa/root/usr/lib/aarch64-linux-gnu')) {
  browserEnv.LD_LIBRARY_PATH = `${libPath}${browserEnv.LD_LIBRARY_PATH ? ':' + browserEnv.LD_LIBRARY_PATH : ''}`;
}
if (fs.existsSync('/tmp/hd-qa/fonts.conf')) {
  browserEnv.FONTCONFIG_FILE = '/tmp/hd-qa/fonts.conf';
}

const serverCtx = await startServer({ HD_LATENCY_PROFILE: 'fast' });
let browser;
try {
  browser = await playwright.chromium.launch({
    headless: true,
    env: browserEnv,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-precise-memory-info',
      '--js-flags=--expose-gc',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.stack || e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} :: ${r.failure()?.errorText}`));

  await page.goto(`${serverCtx.base}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#wave-grid .wave-card', { timeout: 10000 });

  // ---- 1. 冷启拆包与首屏结构 ----
  const coldResources = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter((r) => r.initiatorType === 'script' || r.name.endsWith('.js'))
      .map((r) => ({ name: r.name.split('/').pop(), decoded: r.decodedBodySize || 0, transfer: r.transferSize || 0 })));
  const coldJsBytes = coldResources.reduce((s, r) => s + r.decoded, 0);
  console.log('    冷启脚本资源:', JSON.stringify(coldResources));
  ok(coldResources.some((r) => r.name === 'shell.js'), '冷启加载 shell.js');
  ok(!coldResources.some((r) => /lookup|review/.test(r.name)), '冷启未加载 lookup/review 引擎块');
  ok(coldJsBytes <= 118 * 1024, `浏览器实测冷启脚本解码体积 ${(coldJsBytes / 1024).toFixed(2)} KiB ≤ 118 KiB`);

  const overviewText = await page.textContent('#overview-day');
  ok(/2026-12-12/.test(overviewText), `首屏概览日期为当日（${overviewText.trim()}）`);
  const waveCount = await page.locator('#wave-grid .wave-card').count();
  eq(waveCount, 4, '首屏渲染 4 张当日波次卡片');
  const sheetRows = await page.locator('#overview-sheets tbody tr').count();
  ok(sheetRows >= 10, `首屏核验单台账行 ${sheetRows} ≥ 10`);
  const lookupHidden = await page.locator('#panel-lookup').getAttribute('hidden');
  ok(lookupHidden !== null, '查验面板首屏 hidden');
  const statsText = await page.textContent('#overview-stats');
  ok(/\d+/.test(statsText), '概览统计数字已渲染');

  // ---- 2. 点击查验栏动态加载引擎 ----
  await page.click('#tab-lookup');
  await page.waitForSelector('#batch-input', { timeout: 10000 });
  await page.waitForFunction(() => !!window.__HD_LOOKUP__, null, { timeout: 10000 });
  await delay(150);
  const afterClick = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter((r) => r.name.endsWith('lookup.js') || r.name.endsWith('autocomplete-core.js'))
      .map((r) => r.name.split('/').pop()));
  ok(afterClick.includes('lookup.js') && afterClick.includes('autocomplete-core.js'),
    `点击后动态加载联想引擎：${afterClick.join(', ')}`);

  // ---- 3. 页面内驱动：十趟疾打 + 逐字精准 ----
  const driveRound = (code, measureLast = false) => page.evaluate(async ({ code, measureLast }) => {
    const input = document.querySelector('#batch-input');
    const list = document.querySelector('#batch-options');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    input.focus();
    input.value = '';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    let t0 = 0;
    const n = code.length;
    for (let i = 1; i <= n; i++) {
      const prefix = code.slice(0, i);
      if (measureLast && i === n) t0 = performance.now();
      input.value = prefix;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await sleep(2);
    }
    // 等待与完整输入逐字对口的候选落定
    const deadline = performance.now() + 3000;
    let dt = null;
    while (performance.now() < deadline) {
      const codes = [...list.querySelectorAll('.option-code')].map((el) => el.textContent.trim());
      const first = codes[0] || '';
      if (codes.length && first.startsWith(code)) {
        if (measureLast) dt = performance.now() - t0;
        return { ok: true, first, count: codes.length, allVerb: codes.every((c) => c.startsWith(code)), dt };
      }
      await new Promise((r) => new MutationObserver(r).observe(list, { childList: true, subtree: true }));
      await sleep(1);
    }
    return { ok: false, first: '', count: 0, allVerb: false, dt: null };
  }, { code, measureLast });

  for (let r = 0; r < 10; r++) {
    const code = roundCodes[r % roundCodes.length];
    const res = await driveRound(code, false);
    const expectedFirst = filterBatches(ALL, code, 20)[0]?.batchNo;
    ok(res.ok && res.allVerb, `浏览器第 ${r + 1} 趟候选全部逐字对口（${code} → ${res.count} 条）`);
    eq(res.first, expectedFirst, `浏览器第 ${r + 1} 趟首条=${res.first} 与库表首位 ${expectedFirst} 一致`);
  }

  // ---- 4. 真实浏览器 P90（60 样本，末次键入计时） ----
  const samples = [];
  for (let i = 0; i < 60; i++) {
    const code = p90Codes[i % p90Codes.length];
    const res = await driveRound(code, true);
    if (!res.ok) { fail(`P90 样本 ${i}（${code}）未收敛`); break; }
    samples.push(res.dt);
  }
  if (samples.length === 60) {
    const sorted = [...samples].sort((a, b) => a - b);
    const p90 = sorted[Math.ceil(sorted.length * 0.9) - 1];
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    const max = sorted[sorted.length - 1];
    console.log(`    浏览器收敛时延 ms：n=${samples.length} p50=${p50.toFixed(2)} p90=${p90.toFixed(2)} max=${max.toFixed(2)}`);
    ok(p90 <= 34, `真实浏览器末次键入收敛 P90=${p90.toFixed(2)}ms ≤ 34ms`);
  }

  // ---- 5. 十趟 + 清零清理后的堆净涨 ----
  const heapBefore = await page.evaluate(() => { gc?.(); gc?.(); return performance.memory ? performance.memory.usedJSHeapSize : 0; });
  for (let r = 0; r < 10; r++) {
    const code = roundCodes[r % roundCodes.length];
    await driveRound(code, false);
  }
  await page.click('#batch-clear'); // 一键清零：引擎同步清空
  await page.waitForFunction(() => document.querySelector('#batch-options').hidden === true, null, { timeout: 5000 });
  const heapAfter = await page.evaluate(async () => {
    gc?.();
    await new Promise((r) => setTimeout(r, 50));
    gc?.();
    return performance.memory ? performance.memory.usedJSHeapSize : 0;
  });
  const heapDelta = heapAfter - heapBefore;
  console.log(`    浏览器堆：清理前 ${(heapBefore / 1048576).toFixed(2)} MB → 清理后 ${(heapAfter / 1048576).toFixed(2)} MB；净涨 ${(heapDelta / 1048576).toFixed(3)} MB`);
  ok(heapDelta < 10 * 1024 * 1024, `真实浏览器堆净涨 ${(heapDelta / 1048576).toFixed(3)} MB < 10 MB`);

  // ---- 6. 复核栏懒加载冒烟 ----
  await page.click('#tab-review');
  await page.waitForSelector('.review-layout .sheet-option', { timeout: 10000 });
  const reviewSheets = await page.locator('.review-layout .sheet-option').count();
  ok(reviewSheets >= 10, `复核控制台动态加载并列出 ${reviewSheets} 张核验单`);

  // ---- 7. 零报错 ----
  await delay(300);
  ok(pageErrors.length === 0, `页面无 uncaught error${pageErrors.length ? '：' + pageErrors.join(' | ') : ''}`);
  const realConsoleErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/i.test(t));
  ok(realConsoleErrors.length === 0, `控制台无 error 级别日志${realConsoleErrors.length ? '：' + realConsoleErrors.slice(0, 3).join(' | ') : ''}`);
  const realFailed = failedRequests.filter((r) => !/favicon/.test(r.url));
  ok(realFailed.length === 0, `无失败请求${realFailed.length ? '：' + realFailed.slice(0, 3).join(' | ') : ''}`);

  console.log(`\n  浏览器实测${process.exitCode ? '存在失败 ❌' : '全部通过 ✅'}`);
} catch (err) {
  fail(`浏览器实测异常：${err.stack || err}`);
} finally {
  await browser?.close().catch(() => {});
  await stopServer(serverCtx);
  process.exit(process.exitCode || 0);
}

function eq(a, b, msg) { if (a === b) console.log(`  ✓ ${msg} (${a})`); else fail(`${msg}（期望 ${b}，实际 ${a}）`); }
