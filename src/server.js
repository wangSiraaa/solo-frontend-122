/**
 * 华东医药 · 药仓批号查验 + 出库复核 单机自托管服务（Node 内置模块，零依赖）
 * --------------------------------------------------------------------------
 * 启动：node src/server.js            （默认 127.0.0.1:8080）
 * 环境：
 *   HD_HOST                 监听地址（默认 127.0.0.1）
 *   HD_PORT / PORT          端口（默认 8080；QA 用 0 取随机端口）
 *   HD_SEED                 账表种子（默认 122，对应任务号 fe-sec-122）
 *   HD_CHANNEL_CAPACITY     当日复核通道额度（默认 24）
 *   HD_LATENCY_PROFILE      fast（默认）| chaos（短串查验更慢，复现乱序迟归）
 * 就绪后向 stdout 打印一行 `HD_READY {...json...}`，供质检脚本解析端口。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWarehouse, filterBatches, toSuggestItem, attachExpiry, todayStr } from './data/seed.js';
import { createReviewService, verifySeal } from './domain/review-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.join(__dirname, 'web');
const PORT = Number(process.env.HD_PORT || process.env.PORT || 8080);
const HOST = process.env.HD_HOST || '127.0.0.1';
const SEED = Number(process.env.HD_SEED || 122);
const CAPACITY = Number(process.env.HD_CHANNEL_CAPACITY || 24);
const LATENCY_PROFILE = process.env.HD_LATENCY_PROFILE === 'chaos' ? 'chaos' : 'fast';

const store = buildWarehouse({ seed: SEED, channelCapacity: CAPACITY });
attachExpiry(store);
const reviewService = createReviewService(store, {
  onEvent: (e) => { if (process.env.HD_AUDIT_LOG) console.log('AUDIT', JSON.stringify(e)); },
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  // 客户端已主动掐断（联想引擎 abort 旧途）时不再写响应，避免流式 socket 报错外溢
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    try { res.destroy(); } catch { /* noop */ }
  }
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 无线链路波动画像：短串（前面几击）触发的查验比齐整长串更慢，
 * 且带随机抖动 —— 天然制造“先发后至”，供交互质检在真实 HTTP 链路复演。
 */
function chaosDelayFor(q) {
  const len = [...String(q)].length;
  const base = 34 + Math.max(0, 14 - len) * 46; // 单字符约 632ms，14 字符约 34ms
  const jitter = Math.floor(Math.random() * 130);
  return Math.min(900, base + jitter);
}

function overviewPayload() {
  const pending = [...store.batches.values()].filter((b) => b.waveDate === store.day && b.inspectStatus === 'pending');
  const waves = store.waves.map((w) => {
    const rows = pending.filter((b) => b.waveId === w.waveId);
    return {
      ...w,
      pendingBatches: rows.length,
      totalQty: rows.reduce((s, b) => s + b.qty, 0),
      coldChainBatches: rows.filter((b) => b.coldChain).length,
      nearestExpiry: rows.map((b) => store.expiry.get(b.batchNo)?.expiryDate).filter(Boolean).sort()[0] || null,
    };
  });
  const channel = {
    ...store.channel,
    remaining: Math.max(0, store.channel.capacity - store.channel.used),
  };
  return {
    day: store.day,
    generatedAt: store.generatedAt,
    seed: store.seed,
    latencyProfile: LATENCY_PROFILE,
    totals: {
      pendingToday: pending.length,
      coldPendingToday: pending.filter((b) => b.coldChain).length,
      waves: store.waves.length,
      sheetsToday: store.sheets.length,
      sealedReviews: store.reviews.length,
      expiredBatches: store.stats.expiredCount,
    },
    waves,
    channel,
    sheets: store.sheets.map((s) => ({
      sheetId: s.sheetId,
      batchNo: s.batchNo,
      productCode: s.productCode,
      drugName: s.drugName,
      spec: s.spec,
      coldChain: s.coldChain,
      revision: s.revision,
      status: s.status,
      operator: s.operator,
      waveId: s.waveId,
      finalizedAt: s.finalizedAt,
    })),
  };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(WEB_ROOT, rel));
  if (!filePath.startsWith(WEB_ROOT + path.sep) && filePath !== WEB_ROOT) {
    sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'path traversal blocked' });
    return true;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `静态资源不存在: ${pathname}` });
      return;
    }
    if (res.destroyed) return;
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
    stream.pipe(res);
  });
  return true;
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      service: 'hd-batch-warehouse',
      time: new Date().toISOString(),
      day: todayStr(),
      seed: SEED,
      latencyProfile: LATENCY_PROFILE,
      counts: store.stats,
      channel: { ...store.channel, remaining: Math.max(0, store.channel.capacity - store.channel.used) },
    });
  }

  if (pathname === '/api/overview' && method === 'GET') {
    return sendJson(res, 200, { ok: true, overview: overviewPayload() });
  }

  // 批号即时联想查验
  if (pathname === '/api/batches/suggest' && method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const limit = Number(url.searchParams.get('limit') || 20);
    const started = Date.now();
    if (LATENCY_PROFILE === 'chaos') await sleep(chaosDelayFor(q));
    if (res.destroyed) return; // 客户端已掐停旧途：静默结束，不写回包
    const rows = filterBatches(store.batches.values(), q, limit).map((b) => {
      const item = toSuggestItem(b);
      item.expiryAccount = store.expiry.get(b.batchNo)
        ? {
            expiryDate: store.expiry.get(b.batchNo).expiryDate,
            daysToExpiry: store.expiry.get(b.batchNo).daysToExpiry,
            accountStatus: store.expiry.get(b.batchNo).accountStatus,
            accountVersion: store.expiry.get(b.batchNo).accountVersion,
          }
        : null;
      return item;
    });
    return sendJson(res, 200, {
      ok: true,
      q: q.trim().toUpperCase(),
      echoRaw: q,
      latencyProfile: LATENCY_PROFILE,
      serverElapsedMs: Date.now() - started,
      count: rows.length,
      items: rows,
    });
  }

  // 单个药批主档 + 效期账目
  let m = pathname.match(/^\/api\/batches\/([^/]+)$/);
  if (m && method === 'GET') {
    const batchNo = decodeURIComponent(m[1]);
    const b = store.batches.get(batchNo);
    if (!b) return sendJson(res, 404, { ok: false, code: 'BATCH_NOT_FOUND', message: batchNo });
    return sendJson(res, 200, {
      ok: true,
      batch: { ...b, expiryAccount: store.expiry.get(batchNo) || null },
    });
  }

  // 当日定稿核验单列表
  if (pathname === '/api/sheets' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      sheets: store.sheets.map((s) => ({
        sheetId: s.sheetId,
        batchNo: s.batchNo,
        productCode: s.productCode,
        drugName: s.drugName,
        spec: s.spec,
        coldChain: s.coldChain,
        revision: s.revision,
        status: s.status,
        operator: s.operator,
        waveId: s.waveId,
        finalizedAt: s.finalizedAt,
        revisionCount: s.revisions.length,
      })),
    });
  }

  m = pathname.match(/^\/api\/sheets\/([^/]+)$/);
  if (m && method === 'GET') {
    const sheet = reviewService.findSheet(decodeURIComponent(m[1]));
    if (!sheet) return sendJson(res, 404, { ok: false, code: 'SHEET_NOT_FOUND', message: m[1] });
    return sendJson(res, 200, { ok: true, sheet });
  }

  m = pathname.match(/^\/api\/sheets\/([^/]+)\/revise$/);
  if (m && method === 'POST') {
    const body = await readBody(req);
    const result = reviewService.reviseSheet(decodeURIComponent(m[1]), body.patch || {}, body.note || '核验单升版');
    if (!result.ok) return sendJson(res, result.code === 'SHEET_NOT_FOUND' ? 404 : 409, result);
    return sendJson(res, 201, { ok: true, sheet: result.sheet });
  }

  // 复核单：只有列表/详情（只读），没有任何修改/删除路由
  if (pathname === '/api/reviews' && method === 'GET') {
    return sendJson(res, 200, { ok: true, reviews: store.reviews });
  }

  m = pathname.match(/^\/api\/reviews\/([^/]+)$/);
  if (m && method === 'GET') {
    const review = store.reviews.find((r) => r.reviewId === decodeURIComponent(m[1]));
    if (!review) return sendJson(res, 404, { ok: false, code: 'REVIEW_NOT_FOUND', message: m[1] });
    return sendJson(res, 200, { ok: true, review, sealValid: verifySeal(review) });
  }

  if (pathname === '/api/reviews' && method === 'POST') {
    const body = await readBody(req);
    const result = await reviewService.submit(body);
    if (result.ok) return sendJson(res, 201, result);
    const status = {
      VALIDATION_ERROR: 400,
      SHEET_NOT_FOUND: 404,
      SHEET_REVISION_SUPERSEDED: 409,
      SHEET_NOT_FINALIZED: 409,
      BATCH_NOT_FOUND: 404,
      PRODUCT_MISMATCH: 422,
      BATCH_EXPIRED: 422,
      COLD_CHAIN_GATE_LOCKED: 409,
      CHANNEL_CAPACITY_EXHAUSTED: 409,
    }[result.code] || 400;
    return sendJson(res, status, result);
  }

  // 仓务控制台（单机自托管运维动作：总闸 / 通道额度）
  if (pathname === '/api/console/gate' && method === 'POST') {
    const body = await readBody(req);
    const channel = reviewService.setGateLocked(!!body.locked, body.reason || null);
    return sendJson(res, 200, { ok: true, channel });
  }

  if (pathname === '/api/console/channel' && method === 'POST') {
    const body = await readBody(req);
    const result = reviewService.setChannelCapacity(body.capacity ?? store.channel.capacity);
    if (!result.ok) return sendJson(res, 400, result);
    return sendJson(res, 200, { ok: true, channel: { ...store.channel, remaining: Math.max(0, store.channel.capacity - store.channel.used) } });
  }

  return sendJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', message: `${method} ${pathname}` });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  // 客户端 abort 半程连接是联想收束的常态：吞掉 socket 级错误，保证服务进程不被拖垮
  res.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
  req.on('error', () => { /* 客户端断连 */ });
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url.pathname);
    } else {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: req.method });
    }
  } catch (err) {
    if (err?.message === 'BODY_TOO_LARGE') return sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE' });
    console.error('SERVER_ERROR', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: String(err?.message || err) });
    else res.destroy();
  }
});

function start() {
  server.listen(PORT, HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    const ready = {
      event: 'HD_READY',
      url: `http://${HOST}:${actualPort}`,
      host: HOST,
      port: actualPort,
      seed: SEED,
      latencyProfile: LATENCY_PROFILE,
      counts: store.stats,
    };
    console.log(`HD_READY ${JSON.stringify(ready)}`);
  });

  const shutdown = (sig) => {
    console.log(`HD_SHUTDOWN received ${sig}`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// 仅在直接运行时启动（被 QA import 时可复用 store/server 工厂——这里保持简单）
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.js')) {
  start();
}

export { server, store, reviewService };
