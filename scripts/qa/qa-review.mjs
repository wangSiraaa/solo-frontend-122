/**
 * 质检视角 2 · 出库复核服务
 * ------------------------------------------------------------------
 *  进程内领域层（可注入“迟读旧底表”）：
 *    R1 首笔复核单签发 + SealHash + 深冻结
 *    R2 核验单升版 → 旧修订号拒签 → 凭新版续签
 *    R3 过期底表迟读（tableVersion=0 的旧快照迟到）被守卫拦下，回退权威账表放行
 *    R4 主档中真实过期批次 → BATCH_EXPIRED 拒签
 *    R5 总闸落锁 → 冷链单 GATE_LOCKED；解锁后放行
 *    R6 通道余量用罄 → CAPACITY_EXHAUSTED；扩额后邻批顺利放行
 *    R7 首笔复核单全程完好（哈希/快照/冻结/不可变）
 *  真实 HTTP 端到端：同样链路走网络，并验证复核单只读、无修改入口。
 */
import { createRunner, delay, startServer, stopServer, jfetch } from './lib/harness.mjs';
import { buildWarehouse, ANCHORS } from '../../src/data/seed.js';
import { createReviewService, verifySeal } from '../../src/domain/review-service.js';

const runner = createRunner('复核服务 — 升版续签 / 迟读守卫 / 落闸余量拒签 / 邻批放行 / 首单封存');
const { test, ok, eq } = runner;

function sheetOf(store, batchNo) {
  const s = store.sheets.find((x) => x.batchNo === batchNo);
  if (!s) throw new Error(`缺少锚点核验单 ${batchNo}`);
  return s;
}

/* ================= 进程内领域层 ================= */
test('R1 首笔复核单：按定稿核验单 r1 签发，SealHash 有效且对象深冻结', async () => {
  const store = buildWarehouse({ seed: 122, channelCapacity: 5 });
  const svc = createReviewService(store);
  const sheet = sheetOf(store, ANCHORS.ambient.batchNo);

  const res = await svc.submit({
    sheetId: sheet.sheetId, revision: 1,
    batchNo: ANCHORS.ambient.batchNo, productCode: ANCHORS.ambient.productCode,
    operator: '质检员-甲',
  });
  eq(res.ok, true, `签发应成功：${JSON.stringify(res).slice(0, 200)}`);
  const r1 = res.review;
  eq(r1.reviewId, `RV${store.day.replaceAll('-', '')}-0001`);
  eq(r1.status, 'SEALED');
  eq(r1.sealed, true);
  eq(r1.sheetRevision, 1);
  eq(r1.batchNo, ANCHORS.ambient.batchNo);
  eq(r1.productCode, ANCHORS.ambient.productCode);
  ok(/^[0-9a-f]{64}$/.test(r1.sealHash), 'SealHash 为 sha256 hex');
  eq(verifySeal(r1), true, 'SealHash  canonical 验签通过');
  eq(Object.isFrozen(r1), true, '复核单已深冻结');
  eq(store.channel.used, 1, '通道占用 +1');
  globalThis.__R1_STORE__ = { store, svc, r1 }; // 供后续用例同进程延续（见 R2~R7）
});

test('R2 核验单升版续签：旧 r1 拒签，凭 r2 签第二单，首单快照不变', async () => {
  const { store, svc, r1 } = globalThis.__R1_STORE__;
  const r1JsonBefore = JSON.stringify(r1);
  const sheet = sheetOf(store, ANCHORS.ambient.batchNo);

  const rev = svc.reviseSheet(sheet.sheetId, { note: '外箱箱码与修订说明升版' }, '核验单升版演练');
  eq(rev.ok, true);
  eq(rev.sheet.revision, 2);
  eq(rev.sheet.revisions.length, 2, '两版修订快照都保留');
  eq(rev.sheet.revisions[0].revision, 1, '首版定稿历史永久保留');

  const staleRev = await svc.submit({
    sheetId: sheet.sheetId, revision: 1,
    batchNo: sheet.batchNo, productCode: sheet.productCode,
  });
  eq(staleRev.ok, false);
  eq(staleRev.code, 'SHEET_REVISION_SUPERSEDED', '旧修订号不得再签');
  eq(store.reviews.length, 1, '拒签不产生复核单、不占通道');
  eq(store.channel.used, 1);

  const res2 = await svc.submit({
    sheetId: sheet.sheetId, revision: 2,
    batchNo: sheet.batchNo, productCode: sheet.productCode,
    operator: '质检员-乙',
  });
  eq(res2.ok, true, `凭新版续签应成功：${res2.code || ''}`);
  eq(res2.review.reviewId, `RV${store.day.replaceAll('-', '')}-0002`);
  eq(res2.review.sheetRevision, 2);
  eq(store.channel.used, 2);

  eq(JSON.stringify(r1), r1JsonBefore, '首笔复核单 JSON 快照逐字节不变');
  eq(verifySeal(r1), true, '首单哈希仍有效');
  eq(store.reviews[0], r1, '列表首项仍是同一封存对象');
  let mutated = false;
  try { r1.operator = '被篡改'; } catch { mutated = true; }
  eq(mutated, true, '严格模式下改写冻结单直接抛错');
  eq(r1.operator, '质检员-甲', '首单复核员未被改写');
});

test('R3 过期底表迟读：tableVersion=0 的旧快照迟到，守卫弃用并回退权威账表放行', async () => {
  const store2 = buildWarehouse({ seed: 122, channelCapacity: 5 });
  const sheet = sheetOf(store2, ANCHORS.coldNeighbor.batchNo);
  const events = [];
  let releaseStale;
  const staleReader = async () => new Promise((resolve) => {
    releaseStale = () => resolve({
      // 迟归的“过期底表”快照：版本旧、效期已过、内容不可信
      record: {
        batchNo: ANCHORS.coldNeighbor.batchNo,
        productCode: ANCHORS.coldNeighbor.productCode,
        coldChain: true,
        expiry: { accountStatus: 'expired', expiryDate: '2020-01-01', daysToExpiry: -2400 },
      },
      tableVersion: 0,
    });
  });
  const svc2 = createReviewService(store2, {
    readBase: staleReader,
    onEvent: (e) => events.push(e),
  });

  const pending = svc2.submit({
    sheetId: sheet.sheetId, revision: 1,
    batchNo: ANCHORS.coldNeighbor.batchNo, productCode: ANCHORS.coldNeighbor.productCode,
    operator: '质检员-迟读',
  });
  await delay(25); // 底表读取已挂起，模拟无线/库表迟归
  eq(events.some((e) => e.type === 'review-sealed'), false, '迟读未归前不得签发');
  releaseStale(); // 旧表此刻才姗姗来迟
  const res = await pending;
  eq(res.ok, true, `版本守卫后应以权威当前账表放行：${res.code || ''} ${res.message || ''}`);
  ok(events.some((e) => e.type === 'stale-base-guard'), '记录 stale-base-guard 事件');
  eq(res.review.batchNo, ANCHORS.coldNeighbor.batchNo);
  eq(res.review.sealHash.length, 64);
  eq(verifySeal(res.review), true);
  // 旧快照里的“过期”结论没有污染决策
  eq(store2.reviews.length, 1);
});

test('R4 当前权威账表中真实过期批次：立即 BATCH_EXPIRED 拒签', async () => {
  const { store, svc } = globalThis.__R1_STORE__;
  const sheet = sheetOf(store, ANCHORS.expired.batchNo);
  const before = store.reviews.length;
  const res = await svc.submit({
    sheetId: sheet.sheetId, revision: 1,
    batchNo: ANCHORS.expired.batchNo, productCode: ANCHORS.expired.productCode,
  });
  eq(res.ok, false);
  eq(res.code, 'BATCH_EXPIRED');
  ok(res.message.includes(ANCHORS.expired.expiryDate), '拒签信息带届满日期');
  eq(store.reviews.length, before, '过期单不签发');
});

test('R5 冷链总闸落锁立刻挡单；解锁后冷链锚点批正常签发', async () => {
  const { store, svc } = globalThis.__R1_STORE__;
  const coldSheet = sheetOf(store, ANCHORS.cold.batchNo);
  const before = store.reviews.length;

  const ch = svc.setGateLocked(true, '质检演练：冷链总闸落锁');
  eq(ch.gateLocked, true);
  const blocked = await svc.submit({
    sheetId: coldSheet.sheetId, revision: 1,
    batchNo: ANCHORS.cold.batchNo, productCode: ANCHORS.cold.productCode,
  });
  eq(blocked.ok, false);
  eq(blocked.code, 'COLD_CHAIN_GATE_LOCKED', '总闸落锁冷链单立即挡单');
  eq(blocked.details.gateLocked, true);
  eq(store.reviews.length, before, '落闸拒签不产生复核单');
  eq(store.channel.used, 2, '通道占用不变');

  svc.setGateLocked(false);
  const passed = await svc.submit({
    sheetId: coldSheet.sheetId, revision: 1,
    batchNo: ANCHORS.cold.batchNo, productCode: ANCHORS.cold.productCode,
    operator: '质检员-丙',
  });
  eq(passed.ok, true, `总闸敞开后冷链批放行：${passed.code || ''}`);
  eq(passed.review.reviewId, `RV${store.day.replaceAll('-', '')}-0003`);
  eq(passed.review.gateLockedAtDecision, false, '决策快照记录闸门敞开');
  eq(store.channel.used, 3);
});

test('R6 通道余量用罄拒签；扩额后邻近批号顺利放行；闸优先于余量', async () => {
  const { store, svc } = globalThis.__R1_STORE__;
  const neighborSheet = sheetOf(store, ANCHORS.coldNeighbor.batchNo);
  const otherSheet = store.sheets[4]; // 波次 0 的随机常温核验单

  // 把额度压到与已用持平（3/3）
  const cap = svc.setChannelCapacity(3);
  eq(cap.ok, true);
  eq(store.channel.capacity, 3);
  eq(store.channel.used, 3);

  const full = await svc.submit({
    sheetId: otherSheet.sheetId, revision: otherSheet.revision,
    batchNo: otherSheet.batchNo, productCode: otherSheet.productCode,
  });
  eq(full.ok, false);
  eq(full.code, 'CHANNEL_CAPACITY_EXHAUSTED', '余量用罄立刻挡单');
  eq(full.details.remaining, 0);
  eq(store.reviews.length, 3, '余量拒签不签发');

  // 落闸 + 余量罄同时存在时，审验顺序先报总闸
  svc.setGateLocked(true);
  const both = await svc.submit({
    sheetId: sheetOf(store, ANCHORS.cold.batchNo).sheetId, revision: 1,
    batchNo: ANCHORS.cold.batchNo, productCode: ANCHORS.cold.productCode,
  });
  eq(both.code, 'COLD_CHAIN_GATE_LOCKED', '总闸检查先于余量');
  svc.setGateLocked(false);

  // 扩额恢复富余，邻批（与冷链锚点同波次、连号 C004）照常发单
  svc.setChannelCapacity(10);
  const neighbor = await svc.submit({
    sheetId: neighborSheet.sheetId, revision: 1,
    batchNo: ANCHORS.coldNeighbor.batchNo, productCode: ANCHORS.coldNeighbor.productCode,
    operator: '质检员-丁',
  });
  eq(neighbor.ok, true, `邻近富余批次放行：${neighbor.code || ''} ${neighbor.message || ''}`);
  eq(neighbor.review.reviewId, `RV${store.day.replaceAll('-', '')}-0004`);
  eq(neighbor.review.batchNo, ANCHORS.coldNeighbor.batchNo);
  eq(store.channel.used, 4);
  eq(store.channel.capacity - store.channel.used, 6, '余量大增');
});

test('R7 全程跑完后回验首笔复核单完好无损，且全部复核单验签通过', () => {
  const { store, r1 } = globalThis.__R1_STORE__;
  eq(store.reviews.length, 4, '共 4 笔封存单（r1 首单 / r2 升版续签 / 冷链 / 邻批）');
  eq(store.reviews[0].reviewId, r1.reviewId);
  eq(store.reviews[0].sheetRevision, 1, '首单永远锚定核验单 r1');
  eq(verifySeal(store.reviews[0]), true, '首单 SealHash 仍有效');
  for (const r of store.reviews) {
    eq(verifySeal(r), true, `${r.reviewId} 验签通过`);
    eq(Object.isFrozen(r), true, `${r.reviewId} 深冻结只读`);
  }
  // 首单关键业务字段未被后续任何动作波及
  eq(store.reviews[0].operator, '质检员-甲');
  eq(store.reviews[0].capacityAfter, 1);
});

/* ================= 真实 HTTP 端到端 ================= */
test('H1 HTTP：升版续签全链路 + 旧单只读 + 各类拒签 + 邻批放行，首单完好', async () => {
  const ctx = await startServer({ HD_CHANNEL_CAPACITY: '3' });
  try {
    const health = await jfetch(ctx.base, '/api/health');
    eq(health.status, 200);
    eq(health.data.channel.capacity, 3, '服务按环境变量加载当日通道额度 3');

    const sheetsRes = await jfetch(ctx.base, '/api/sheets');
    eq(sheetsRes.status, 200);
    const findSheet = (batchNo) => sheetsRes.data.sheets.find((s) => s.batchNo === batchNo);
    const ambient = findSheet(ANCHORS.ambient.batchNo);
    const cold = findSheet(ANCHORS.cold.batchNo);
    const neighbor = findSheet(ANCHORS.coldNeighbor.batchNo);
    const expired = findSheet(ANCHORS.expired.batchNo);
    ok(ambient && cold && neighbor && expired, '四个锚点核验单均已随启航生成');

    // 首笔复核单
    const r1post = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: ambient.sheetId, revision: 1, batchNo: ambient.batchNo, productCode: ambient.productCode, operator: 'HTTP质检-甲' },
    });
    eq(r1post.status, 201, `首单 201：${JSON.stringify(r1post.data).slice(0, 160)}`);
    const r1 = r1post.data.review;
    const r1Json = JSON.stringify(r1);
    const r1get = await jfetch(ctx.base, `/api/reviews/${r1.reviewId}`);
    eq(r1get.status, 200);
    eq(r1get.data.sealValid, true, 'HTTP 详情验签通过');

    // 升版
    const rev = await jfetch(ctx.base, `/api/sheets/${ambient.sheetId}/revise`, {
      method: 'POST', body: { note: 'HTTP 升版' },
    });
    eq(rev.status, 201);
    eq(rev.data.sheet.revision, 2);

    // 旧版续签被拒
    const oldRev = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: ambient.sheetId, revision: 1, batchNo: ambient.batchNo, productCode: ambient.productCode },
    });
    eq(oldRev.status, 409);
    eq(oldRev.data.code, 'SHEET_REVISION_SUPERSEDED');

    // 新版续签
    const r2post = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: ambient.sheetId, revision: 2, batchNo: ambient.batchNo, productCode: ambient.productCode, operator: 'HTTP质检-乙' },
    });
    eq(r2post.status, 201, `新版续签 201：${r2post.data.code || ''}`);
    eq(r2post.data.review.sheetRevision, 2);

    // 首单回验完好
    const r1again = await jfetch(ctx.base, `/api/reviews/${r1.reviewId}`);
    eq(r1again.status, 200);
    eq(JSON.stringify(r1again.data.review), r1Json, '首笔复核单经多次操作后逐字节完好');
    eq(r1again.data.sealValid, true);

    // 只读性：不存在修改/删除路由
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const attempt = await fetch(`${ctx.base}/api/reviews/${r1.reviewId}`, { method });
      ok([404, 405].includes(attempt.status), `${method} 旧复核单被拒（${attempt.status}）`);
    }
    const postToItem = await jfetch(ctx.base, `/api/reviews/${r1.reviewId}`, { method: 'POST', body: {} });
    eq(postToItem.status, 404, '对复核单资源 POST 无此路由');

    // 货品码不一致
    const mismatch = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: cold.sheetId, revision: 1, batchNo: cold.batchNo, productCode: 'HP-999999' },
    });
    eq(mismatch.status, 422);
    eq(mismatch.data.code, 'PRODUCT_MISMATCH');

    // 过期底表批次
    const exp = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: expired.sheetId, revision: 1, batchNo: expired.batchNo, productCode: expired.productCode },
    });
    eq(exp.status, 422);
    eq(exp.data.code, 'BATCH_EXPIRED');

    // 落闸拒签冷链
    const lock = await jfetch(ctx.base, '/api/console/gate', { method: 'POST', body: { locked: true, reason: 'HTTP质检落闸' } });
    eq(lock.status, 200);
    eq(lock.data.channel.gateLocked, true);
    const gated = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: cold.sheetId, revision: 1, batchNo: cold.batchNo, productCode: cold.productCode },
    });
    eq(gated.status, 409);
    eq(gated.data.code, 'COLD_CHAIN_GATE_LOCKED');

    // 解锁 + 放行冷链（此时额度 3：已用 2）
    await jfetch(ctx.base, '/api/console/gate', { method: 'POST', body: { locked: false } });
    const coldOk = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: cold.sheetId, revision: 1, batchNo: cold.batchNo, productCode: cold.productCode, operator: 'HTTP质检-丙' },
    });
    eq(coldOk.status, 201, `解锁后冷链放行：${coldOk.data.code || ''}`);

    // 额度 3/3 用罄，邻批拒签
    const full = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: neighbor.sheetId, revision: 1, batchNo: neighbor.batchNo, productCode: neighbor.productCode },
    });
    eq(full.status, 409);
    eq(full.data.code, 'CHANNEL_CAPACITY_EXHAUSTED');

    // 扩额后邻批顺利放行
    const expand = await jfetch(ctx.base, '/api/console/channel', { method: 'POST', body: { capacity: 8 } });
    eq(expand.status, 200);
    const neighborOk = await jfetch(ctx.base, '/api/reviews', {
      method: 'POST',
      body: { sheetId: neighbor.sheetId, revision: 1, batchNo: neighbor.batchNo, productCode: neighbor.productCode, operator: 'HTTP质检-丁' },
    });
    eq(neighborOk.status, 201, `扩额后邻批放行：${neighborOk.data.code || ''} ${neighborOk.data.message || ''}`);

    // 终态回验：列表 4 单，首单完好，全部验签
    const list = await jfetch(ctx.base, '/api/reviews');
    eq(list.data.reviews.length, 4);
    for (const r of list.data.reviews) eq(verifySeal(r), true, `${r.reviewId} 服务端封存哈希有效`);
    const first = list.data.reviews[0];
    eq(first.reviewId, r1.reviewId);
    eq(first.sheetRevision, 1);
    const finalFirst = await jfetch(ctx.base, `/api/reviews/${r1.reviewId}`);
    eq(JSON.stringify(finalFirst.data.review), r1Json, '质检收尾时首笔复核单仍完好无损');
    eq(finalFirst.data.sealValid, true);
  } finally {
    await stopServer(ctx);
  }
});

const runnerResult = await runner.run();
process.exit(runnerResult.failed ? 1 : 0);
