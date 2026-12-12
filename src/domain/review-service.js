/**
 * 出库复核服务（领域层，环境无关）
 * =================================
 * 读取“定稿核验单”的药批号 / 货品码 / 修订号，专责两道出库闸：
 *   1. 冷链出库总闸（gateLocked）——落锁立刻挡单；
 *   2. 当日复核通道余量（channel.used < capacity）——用罄立刻挡单。
 * 另做货批号↔货品码↔当前主档/效期账的一致性审验，并对“迟来的过期底表
 * 快照”做表版本守卫：旧版本快照一律不得作为签发依据，回退当前权威账表。
 *
 * 核验单升版后，必须凭新版修订号续签复核单；每一笔落定的复核单立即
 * 深冻结并加 SealHash，永远封存只读，后续任何流程都不能改写首笔。
 */

import { createHash } from 'node:crypto';

export const REVIEW_CODES = {
  OK: 'OK',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  SHEET_NOT_FOUND: 'SHEET_NOT_FOUND',
  SHEET_REVISION_SUPERSEDED: 'SHEET_REVISION_SUPERSEDED',
  SHEET_NOT_FINALIZED: 'SHEET_NOT_FINALIZED',
  BATCH_NOT_FOUND: 'BATCH_NOT_FOUND',
  PRODUCT_MISMATCH: 'PRODUCT_MISMATCH',
  BATCH_EXPIRED: 'BATCH_EXPIRED',
  STALE_BASE_TABLE: 'STALE_BASE_TABLE',
  GATE_LOCKED: 'COLD_CHAIN_GATE_LOCKED',
  CAPACITY_EXHAUSTED: 'CHANNEL_CAPACITY_EXHAUSTED',
};

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function sealHash(order) {
  const { sealHash: _omit, ...fields } = order;
  return createHash('sha256').update(canonical(fields), 'utf8').digest('hex');
}

export function verifySeal(order) {
  if (!order || typeof order.sealHash !== 'string') return false;
  return sealHash(order) === order.sealHash;
}

export function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  for (const v of Object.values(obj)) deepFreeze(v);
  return Object.freeze(obj);
}

/**
 * @param {object} store buildWarehouse() 产物（含可变 channel/sheets/reviews）
 * @param {object} [deps]
 * @param {() => Date} [deps.now]
 * @param {(batchNo:string)=>Promise<{record:object,tableVersion:number}|null>|null} [deps.readBase]
 *        底表读取器（可注入“迟读旧表”以复演）；默认直读当前权威账表。
 * @param {(batchNo:string)=>{record:object,tableVersion:number}|null} [deps.readAuthoritative]
 *        旧快照被守卫拦下后的权威重读。
 * @param {(event:object)=>void} [deps.onEvent]
 */
export function createReviewService(store, deps = {}) {
  const now = deps.now || (() => new Date());
  const onEvent = deps.onEvent || (() => {});

  const defaultReadAuthoritative = (batchNo) => {
    const batch = store.batches.get(batchNo);
    if (!batch) return null;
    const expiry = store.expiry.get(batchNo) || null;
    return { record: { ...batch, expiry }, tableVersion: store.tableVersion };
  };
  const readAuthoritative = deps.readAuthoritative || defaultReadAuthoritative;
  const readBase = deps.readBase || (async (batchNo) => defaultReadAuthoritative(batchNo));

  function findSheet(sheetId) {
    return store.sheets.find((s) => s.sheetId === sheetId) || null;
  }

  /** 核验单升版：追加修订快照，原修订历史永久保留。 */
  function reviseSheet(sheetId, patch = {}, note = '核验单升版') {
    const sheet = findSheet(sheetId);
    if (!sheet) return { ok: false, code: REVIEW_CODES.SHEET_NOT_FOUND, message: `核验单不存在: ${sheetId}` };
    if (sheet.status !== 'finalized') {
      return { ok: false, code: REVIEW_CODES.SHEET_NOT_FINALIZED, message: '非定稿核验单不能升版' };
    }
    const nextRevision = sheet.revision + 1;
    const allowed = ['note', 'qty', 'waveId', 'operator'];
    for (const [k, v] of Object.entries(patch)) {
      if (allowed.includes(k)) sheet[k] = v;
    }
    const finalizedAt = now().toISOString();
    const snapshot = {
      sheetId: sheet.sheetId,
      batchNo: sheet.batchNo,
      productCode: sheet.productCode,
      drugName: sheet.drugName,
      spec: sheet.spec,
      coldChain: sheet.coldChain,
      waveId: sheet.waveId,
      qty: sheet.qty ?? null,
    };
    sheet.revisions.push({ revision: nextRevision, note: note || `修订号升至 ${nextRevision}`, finalizedAt, snapshot: { ...snapshot } });
    sheet.revision = nextRevision;
    sheet.finalizedAt = finalizedAt;
    onEvent({ type: 'sheet-revised', sheetId, revision: nextRevision, at: finalizedAt });
    return { ok: true, sheet };
  }

  function setGateLocked(locked, reason = null) {
    store.channel.gateLocked = !!locked;
    store.channel.gateReason = locked ? reason || '冷链出库总闸落锁' : null;
    store.channel.gateChangedAt = now().toISOString();
    onEvent({ type: 'gate-changed', locked: store.channel.gateLocked, reason: store.channel.gateReason, at: store.channel.gateChangedAt });
    return { ...store.channel };
  }

  function setChannelCapacity(capacity) {
    const cap = Number(capacity);
    if (!Number.isInteger(cap) || cap < 0) {
      return { ok: false, code: REVIEW_CODES.VALIDATION_ERROR, message: '通道额度必须是非负整数' };
    }
    store.channel.capacity = cap;
    if (store.channel.used > cap) store.channel.used = cap; // 演练收口
    return { ok: true, channel: { ...store.channel } };
  }

  /**
   * 签发复核单。业务拒绝统一返回 { ok:false, code, ... }，不抛异常。
   * @param {object} input { sheetId, revision, batchNo, productCode, operator }
   */
  async function submit(input = {}) {
    const { sheetId, revision, batchNo, productCode, operator } = input;

    if (!sheetId || !batchNo || !productCode || revision == null) {
      return {
        ok: false,
        code: REVIEW_CODES.VALIDATION_ERROR,
        message: '必须提供 sheetId / revision / batchNo / productCode',
      };
    }
    const rev = Number(revision);
    if (!Number.isInteger(rev) || rev < 1) {
      return { ok: false, code: REVIEW_CODES.VALIDATION_ERROR, message: '修订号必须是正整数' };
    }

    // 1) 读取定稿核验单
    const sheet = findSheet(String(sheetId));
    if (!sheet) {
      return { ok: false, code: REVIEW_CODES.SHEET_NOT_FOUND, message: `定稿核验单不存在: ${sheetId}` };
    }
    if (sheet.status !== 'finalized') {
      return { ok: false, code: REVIEW_CODES.SHEET_NOT_FINALIZED, message: '核验单未定稿，不能续签复核单' };
    }

    // 2) 修订号必须等于当前定稿修订号：旧版只能对照封存的旧复核单，不能再签。
    if (rev !== sheet.revision) {
      return {
        ok: false,
        code: REVIEW_CODES.SHEET_REVISION_SUPERSEDED,
        message: `核验单已升版至 r${sheet.revision}，r${rev} 旧版已封存，请凭新版续签`,
        details: { requestedRevision: rev, currentRevision: sheet.revision, sheetId },
      };
    }

    // 3) 底表/效期账读取（带表版本守卫，吞掉迟来的过期旧表快照）
    let base;
    try {
      base = await readBase(String(batchNo), { sheetId, revision: rev });
    } catch (err) {
      return { ok: false, code: REVIEW_CODES.BATCH_NOT_FOUND, message: `底表读取失败: ${err?.message || err}` };
    }
    if (!base || !base.record) {
      return { ok: false, code: REVIEW_CODES.BATCH_NOT_FOUND, message: `药批主档无此批号: ${batchNo}` };
    }
    if (base.tableVersion < store.tableVersion) {
      // “过期底表迟读”：旧版本快照迟到，绝不据此挡单/放行；重读当前权威账表。
      onEvent({ type: 'stale-base-guard', batchNo, staleVersion: base.tableVersion, currentVersion: store.tableVersion, at: now().toISOString() });
      const authoritative = readAuthoritative(String(batchNo));
      if (!authoritative) {
        return { ok: false, code: REVIEW_CODES.BATCH_NOT_FOUND, message: `权威主档无此批号: ${batchNo}` };
      }
      base = authoritative;
    }
    const batch = base.record;

    // 4) 药批号 + 货品码必须与定稿核验单、当前主档三者逐字一致
    if (String(batch.batchNo) !== String(batchNo) || String(batch.productCode) !== String(productCode)
      || String(sheet.batchNo) !== String(batchNo) || String(sheet.productCode) !== String(productCode)) {
      return {
        ok: false,
        code: REVIEW_CODES.PRODUCT_MISMATCH,
        message: '药批号/货品码与定稿核验单或药批主档不一致，拒签',
        details: {
          sheet: { batchNo: sheet.batchNo, productCode: sheet.productCode },
          input: { batchNo, productCode },
          master: { batchNo: batch.batchNo, productCode: batch.productCode },
        },
      };
    }

    // 5) 效期账目审验：过期药批不得出库（效期账随启航生成）
    const expiry = batch.expiry || store.expiry.get(String(batchNo));
    if (expiry && expiry.accountStatus === 'expired') {
      return {
        ok: false,
        code: REVIEW_CODES.BATCH_EXPIRED,
        message: `批号 ${batchNo} 效期已于 ${expiry.expiryDate} 届满，禁止出库`,
        details: { expiryDate: expiry.expiryDate, daysToExpiry: expiry.daysToExpiry },
      };
    }

    // 6) 冷链出库总闸：落锁立刻挡单（冷链批次受总闸管辖）
    if (store.channel.gateLocked && batch.coldChain) {
      return {
        ok: false,
        code: REVIEW_CODES.GATE_LOCKED,
        message: `冷链出库总闸已落锁（${store.channel.gateReason || '未注明原因'}），冷链批次 ${batchNo} 立即挡单`,
        details: { gateLocked: true, gateReason: store.channel.gateReason, coldChain: true },
      };
    }

    // 7) 当日复核通道余量：用罄立刻挡单
    const remaining = store.channel.capacity - store.channel.used;
    if (remaining <= 0) {
      return {
        ok: false,
        code: REVIEW_CODES.CAPACITY_EXHAUSTED,
        message: `当日复核通道余量用罄（${store.channel.used}/${store.channel.capacity}），立即挡单`,
        details: { used: store.channel.used, capacity: store.channel.capacity, remaining: 0 },
      };
    }

    // 8) 签发：生成永久封存只读复核单
    const at = now();
    const day = store.channel.day;
    const reviewId = `RV${day.replaceAll('-', '')}-${String(store.reviews.length + 1).padStart(4, '0')}`;
    const order = {
      reviewId,
      status: 'SEALED',
      sealed: true,
      sheetId: sheet.sheetId,
      sheetRevision: sheet.revision,
      revisionNote: sheet.revisions[sheet.revisions.length - 1]?.note || null,
      batchNo: sheet.batchNo,
      productCode: sheet.productCode,
      drugName: sheet.drugName,
      spec: sheet.spec,
      coldChain: !!sheet.coldChain,
      waveId: sheet.waveId,
      operator: operator || sheet.operator || '复核员-01',
      channelDay: day,
      gateLockedAtDecision: !!store.channel.gateLocked,
      capacityBefore: store.channel.used,
      capacityAfter: store.channel.used + 1,
      decisionAt: at.toISOString(),
      sealAlgorithm: 'sha256-canonical-json',
    };
    order.sealHash = sealHash(order);
    deepFreeze(order);

    store.reviews.push(order);
    store.channel.used += 1;
    onEvent({ type: 'review-sealed', reviewId, batchNo, sheetRevision: rev, at: order.decisionAt });

    return { ok: true, review: order, channel: { ...store.channel, remaining: store.channel.capacity - store.channel.used } };
  }

  return { submit, reviseSheet, setGateLocked, setChannelCapacity, findSheet, verifySeal };
}
