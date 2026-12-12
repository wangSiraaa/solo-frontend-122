/**
 * 药批主档 / 效期账目 / 当日待检波次 / 定稿核验单 / 复核通道
 * ------------------------------------------------------------
 * 服务启航时依据固定种子即时生成全部账表（内存态，不落任何数据文件），
 * 保证每次冷启、每趟质检面对的批号与效期完全一致、可复演。
 *
 * 批号形制（14 位，扫码枪/疾打均为长串）：
 *   H + 行线字母(1) + 生产日期 YYYYMMDD(8) + 产线/箱码(1) + 序号(3)
 *   例：HD20260915A007
 */

export const DAY_COMPACT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function todayStr(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function compactDay(day) {
  return day.replaceAll('-', '');
}

export function addDays(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

/** 确定性伪随机（mulberry32），同一 seed 永远生成同一套账表 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rnd() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function daysBetween(fromDay, toDay) {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/** 药品目录：名称 / 规格 / 是否冷链 / 效期天数 / 货品行码前缀 */
const CATALOG = [
  { name: '注射用头孢曲松钠', spec: '1.0g×10瓶', cold: false, shelf: 1095, line: 'D', code: 'HP-100207', maker: '华东医药（杭州）制药有限公司' },
  { name: '注射用头孢哌酮钠舒巴坦钠', spec: '1.5g×10瓶', cold: false, shelf: 730, line: 'D', code: 'HP-100218', maker: '华东医药（杭州）制药有限公司' },
  { name: '阿莫西林胶囊', spec: '0.25g×24粒', cold: false, shelf: 1095, line: 'M', code: 'HP-100042', maker: '华东医药（宁波）制药有限公司' },
  { name: '阿莫西林克拉维酸钾片', spec: '0.375g×12片', cold: false, shelf: 730, line: 'M', code: 'HP-100055', maker: '华东医药（宁波）制药有限公司' },
  { name: '布洛芬缓释胶囊', spec: '0.3g×20粒', cold: false, shelf: 1095, line: 'B', code: 'HP-100331', maker: '华东医药（绍兴）制药有限公司' },
  { name: '双氯芬酸钠缓释片', spec: '75mg×10片', cold: false, shelf: 1095, line: 'B', code: 'HP-100336', maker: '华东医药（绍兴）制药有限公司' },
  { name: '二甲双胍格列本脲片', spec: '250mg×48片', cold: false, shelf: 730, line: 'G', code: 'HP-100410', maker: '华东医药（杭州）制药有限公司' },
  { name: '盐酸二甲双胍缓释片', spec: '0.5g×30片', cold: false, shelf: 1095, line: 'G', code: 'HP-100418', maker: '华东医药（杭州）制药有限公司' },
  { name: '阿托伐他汀钙片', spec: '20mg×7片', cold: false, shelf: 730, line: 'T', code: 'HP-100520', maker: '华东医药（温岭）制药有限公司' },
  { name: '苯磺酸氨氯地平片', spec: '5mg×28片', cold: false, shelf: 1095, line: 'T', code: 'HP-100527', maker: '华东医药（温岭）制药有限公司' },
  { name: '硝苯地平控释片', spec: '30mg×7片', cold: false, shelf: 730, line: 'T', code: 'HP-100533', maker: '华东医药（温岭）制药有限公司' },
  { name: '奥美拉唑肠溶胶囊', spec: '20mg×14粒', cold: false, shelf: 730, line: 'O', code: 'HP-100601', maker: '华东医药（宁波）制药有限公司' },
  { name: '雷贝拉唑钠肠溶片', spec: '10mg×14片', cold: false, shelf: 730, line: 'O', code: 'HP-100612', maker: '华东医药（宁波）制药有限公司' },
  { name: '阿奇霉素干混悬剂', spec: '0.1g×6袋', cold: false, shelf: 540, line: 'A', code: 'HP-100702', maker: '华东医药（杭州）制药有限公司' },
  { name: '蒙脱石散', spec: '3g×10袋', cold: false, shelf: 1095, line: 'S', code: 'HP-100780', maker: '华东医药（绍兴）制药有限公司' },
  { name: '复方甘草片', spec: '100片/瓶', cold: false, shelf: 730, line: 'C', code: 'HP-100815', maker: '华东医药（宁波）制药有限公司' },
  { name: '连花清瘟胶囊', spec: '0.35g×24粒', cold: false, shelf: 730, line: 'L', code: 'HP-100901', maker: '华东医药（合作药厂）' },
  { name: '重组人胰岛素注射液', spec: '300IU:3ml×1支', cold: true, shelf: 540, line: 'N', code: 'HP-200311', maker: '华东医药（冷链事业部）' },
  { name: '甘精胰岛素注射液', spec: '300IU:3ml×1支', cold: true, shelf: 540, line: 'N', code: 'HP-200318', maker: '华东医药（冷链事业部）' },
  { name: '人血白蛋白', spec: '10g:50ml×1瓶', cold: true, shelf: 1095, line: 'P', code: 'HP-200402', maker: '华东医药（冷链事业部）' },
  { name: '静注人免疫球蛋白(pH4)', spec: '2.5g:50ml×1瓶', cold: true, shelf: 730, line: 'P', code: 'HP-200410', maker: '华东医药（冷链事业部）' },
  { name: '低分子肝素钙注射液', spec: '4100AXaIU:0.4ml×2支', cold: true, shelf: 540, line: 'H', code: 'HP-200506', maker: '华东医药（冷链事业部）' },
  { name: '注射用重组人干扰素α2b', spec: '300万IU×1支', cold: true, shelf: 365, line: 'F', code: 'HP-200519', maker: '华东医药（冷链事业部）' },
  { name: '医用低温保存箱配套疫苗', spec: '0.5ml×1支', cold: true, shelf: 365, line: 'V', code: 'HP-200601', maker: '华东医药（冷链事业部）' },
];

const WAVE_DEFS = [
  { waveId: 'W-{day}-01', title: '常温收货·整箱待检波次', zone: 'A 区常温货架', cold: false, target: 26 },
  { waveId: 'W-{day}-02', title: '冷链 2~8℃ 拣选复核波次', zone: 'C 区冷链库', cold: true, target: 24 },
  { waveId: 'W-{day}-03', title: '处方药批次复核波次', zone: 'B 区处方药区', cold: false, target: 24 },
  { waveId: 'W-{day}-04', title: '急诊与基层配送波次', zone: 'D 区快拣区', cold: false, target: 22 },
];

/** 质检脚本依赖的固定锚点批号（务必存在、状态确定） */
export const ANCHORS = {
  ambient: {
    batchNo: 'HD20260915A007',
    productCode: 'HP-100207',
    drugName: '注射用头孢曲松钠',
    spec: '1.0g×10瓶',
    coldChain: false,
    produceDate: '2026-09-15',
    expiryDate: '2028-09-14',
    waveIndex: 0,
    zone: 'A-03-12',
    qty: 1200,
  },
  cold: {
    batchNo: 'HN20261120C003',
    productCode: 'HP-200311',
    drugName: '重组人胰岛素注射液',
    spec: '300IU:3ml×1支',
    coldChain: true,
    produceDate: '2026-11-20',
    expiryDate: '2027-05-18',
    waveIndex: 1,
    zone: 'C-02-07',
    qty: 480,
  },
  coldNeighbor: {
    batchNo: 'HN20261120C004',
    productCode: 'HP-200311',
    drugName: '重组人胰岛素注射液',
    spec: '300IU:3ml×1支',
    coldChain: true,
    produceDate: '2026-11-20',
    expiryDate: '2027-05-18',
    waveIndex: 1,
    zone: 'C-02-08',
    qty: 460,
  },
  expired: {
    batchNo: 'HM20240310M002',
    productCode: 'HP-100042',
    drugName: '阿莫西林胶囊',
    spec: '0.25g×24粒',
    coldChain: false,
    produceDate: '2024-03-10',
    expiryDate: '2026-03-09',
    waveIndex: 2,
    zone: 'B-11-03',
    qty: 320,
  },
};

function expiryState(expiryDate, day) {
  const left = daysBetween(day, expiryDate);
  if (left < 0) return { status: 'expired', daysToExpiry: left };
  if (left <= 90) return { status: 'near-expiry', daysToExpiry: left };
  return { status: 'valid', daysToExpiry: left };
}

function makeBatch(partial) {
  return {
    batchNo: partial.batchNo,
    productCode: partial.productCode,
    drugName: partial.drugName,
    spec: partial.spec,
    manufacturer: partial.manufacturer,
    coldChain: !!partial.coldChain,
    storage: partial.coldChain ? '2~8℃ 冷藏' : '常温干燥',
    produceDate: partial.produceDate,
    expiryDate: partial.expiryDate,
    zone: partial.zone,
    qty: partial.qty,
    unit: partial.unit || '盒',
    waveId: partial.waveId || null,
    waveDate: partial.waveDate || null,
    inspectStatus: partial.inspectStatus || 'archived',
    masterVersion: 1,
  };
}

function makeExpiryAccount(batch) {
  const es = expiryState(batch.expiryDate, batch.waveDate || batch._today || todayStr());
  return {
    batchNo: batch.batchNo,
    expiryDate: batch.expiryDate,
    produceDate: batch.produceDate,
    daysToExpiry: es.daysToExpiry,
    accountStatus: es.status,
    accountVersion: 1,
    ledger: 'EXP-LEDGER-2026',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 生成整套仓账。
 * @param {object} opts
 * @param {number} opts.seed 确定性种子
 * @param {Date} [opts.now] 启航时刻（决定“当日”）
 * @param {number} [opts.channelCapacity] 当日复核通道额度
 */
export function buildWarehouse(opts = {}) {
  const seed = opts.seed ?? 122;
  const now = opts.now || new Date();
  const day = todayStr(now);
  const rnd = mulberry32(seed);

  const batches = new Map();
  const expiry = new Map();
  const waves = WAVE_DEFS.map((w) => ({
    waveId: w.waveId.replace('{day}', compactDay(day)),
    title: w.title,
    zone: w.zone,
    coldChain: w.cold,
    date: day,
    targetBatches: w.target,
  }));

  const putBatch = (b) => {
    batches.set(b.batchNo, b);
    expiry.set(b.batchNo, makeExpiryAccount({ ...b, _today: day }));
  };

  // 1) 固定锚点（质检与演示的确定性落点）
  for (const a of Object.values(ANCHORS)) {
    const wave = waves[a.waveIndex];
    const b = makeBatch({
      ...a,
      manufacturer: CATALOG.find((c) => c.code === a.productCode)?.maker || '华东医药股份有限公司',
      waveId: wave.waveId,
      waveDate: day,
      inspectStatus: 'pending',
      unit: a.coldChain ? '支' : '盒',
    });
    putBatch(b);
  }

  // 2) 当日四个波次的待检箱（确定性生成，序号与锚点错开）
  const seqCounter = new Map();
  const nextSeq = (line) => {
    const n = (seqCounter.get(line) || 0) + 1;
    seqCounter.set(line, n);
    return String(10 + n).padStart(3, '0'); // 从 011 起，避开锚点 002/003/007/004
  };

  for (let wi = 0; wi < waves.length; wi++) {
    const wave = waves[wi];
    const def = WAVE_DEFS[wi];
    for (let i = 0; i < def.target; i++) {
      // 冷链波次只抽冷链目录；其余波次按波次主题抽常温/全目录
      const pool = def.cold ? CATALOG.filter((c) => c.cold) : CATALOG.filter((c) => !c.cold);
      const cat = pool[Math.floor(rnd() * pool.length)];
      // 生产日期落在近 200 天内；冷链批次更近一些
      const ageDays = def.cold ? 10 + Math.floor(rnd() * 90) : 20 + Math.floor(rnd() * 220);
      const produceDate = addDays(day, -ageDays);
      const expiryDate = addDays(produceDate, cat.shelf);
      const plant = String.fromCharCode(65 + Math.floor(rnd() * 3)); // A/B/C
      const batchNo = `H${cat.line}${compactDay(produceDate)}${plant}${nextSeq(cat.line)}`;
      const zone = `${wave.zone.startsWith('C') ? 'C' : wave.zone.startsWith('B') ? 'B' : wave.zone.startsWith('D') ? 'D' : 'A'}-${String(1 + Math.floor(rnd() * 12)).padStart(2, '0')}-${String(1 + Math.floor(rnd() * 24)).padStart(2, '0')}`;
      const qty = 20 + Math.floor(rnd() * 1400);
      const b = makeBatch({
        batchNo,
        productCode: cat.code,
        drugName: cat.name,
        spec: cat.spec,
        manufacturer: cat.maker,
        coldChain: cat.cold,
        produceDate,
        expiryDate,
        zone,
        qty,
        unit: cat.cold ? '支' : '盒',
        waveId: wave.waveId,
        waveDate: day,
        inspectStatus: 'pending',
      });
      putBatch(b);
    }
  }

  // 3) 主档中的历史批次（联想可查，但不属于当日波次），补足检索体量
  for (let i = 0; i < 176; i++) {
    const cat = CATALOG[Math.floor(rnd() * CATALOG.length)];
    const ageDays = 120 + Math.floor(rnd() * 900);
    const produceDate = addDays(day, -ageDays);
    const expiryDate = addDays(produceDate, cat.shelf);
    const plant = String.fromCharCode(65 + Math.floor(rnd() * 3));
    const batchNo = `H${cat.line}${compactDay(produceDate)}${plant}${String(1 + i % 999).padStart(3, '0')}`;
    const inspected = rnd() > 0.35 ? 'verified' : 'archived';
    const b = makeBatch({
      batchNo,
      productCode: cat.code,
      drugName: cat.name,
      spec: cat.spec,
      manufacturer: cat.maker,
      coldChain: cat.cold,
      produceDate,
      expiryDate,
      zone: `${cat.cold ? 'C' : 'A'}-${String(1 + Math.floor(rnd() * 20)).padStart(2, '0')}-${String(1 + Math.floor(rnd() * 30)).padStart(2, '0')}`,
      qty: 10 + Math.floor(rnd() * 900),
      unit: cat.cold ? '支' : '盒',
      waveId: `W-${compactDay(addDays(day, -Math.floor(rnd() * 60) - 1))}-${1 + Math.floor(rnd() * 4)}`,
      waveDate: null,
      inspectStatus: inspected,
    });
    // 极小概率批号碰撞时跳过（Map 去重即可）
    if (!batches.has(b.batchNo)) putBatch(b);
  }

  // 4) 当日定稿核验单（每个波次抽若干待检批；锚点各一张）
  const sheets = [];
  const sheetSeq = { n: 0 };
  const operators = ['周岚', '陈屿', '林晚晴', '赵启明', '孙禾'];
  const makeSheet = (batch, note = '首版定稿，货批号/货品码/修订号三核对一致') => {
    sheetSeq.n += 1;
    const id = `FS${compactDay(day)}-${String(sheetSeq.n).padStart(3, '0')}`;
    const finalizedAt = new Date(now.getTime() - sheetSeq.n * 47 * 1000).toISOString();
    const snapshot = {
      batchNo: batch.batchNo,
      productCode: batch.productCode,
      drugName: batch.drugName,
      spec: batch.spec,
      coldChain: batch.coldChain,
      waveId: batch.waveId,
    };
    return {
      sheetId: id,
      day,
      status: 'finalized',
      revision: 1,
      operator: operators[sheetSeq.n % operators.length],
      createdAt: finalizedAt,
      finalizedAt,
      note,
      ...snapshot,
      revisions: [
        { revision: 1, note, finalizedAt, snapshot: { ...snapshot } },
      ],
    };
  };

  // 锚点核验单（顺序固定，便于质检按批号定位）
  sheets.push(makeSheet(batches.get(ANCHORS.ambient.batchNo)));
  sheets.push(makeSheet(batches.get(ANCHORS.cold.batchNo)));
  sheets.push(makeSheet(batches.get(ANCHORS.coldNeighbor.batchNo)));
  sheets.push(makeSheet(batches.get(ANCHORS.expired.batchNo)));

  // 每个当日波次再抽 2 张待检批核验单
  for (const wave of waves) {
    const inWave = [...batches.values()].filter((b) => b.waveId === wave.waveId && b.inspectStatus === 'pending');
    const picked = [];
    for (const b of inWave) {
      if (picked.length >= 2) break;
      if (!sheets.some((s) => s.batchNo === b.batchNo)) picked.push(b);
    }
    for (const b of picked) sheets.push(makeSheet(b));
  }

  const channel = {
    day,
    capacity: opts.channelCapacity ?? 24,
    used: 0,
    gateLocked: false, // 冷链出库总闸：默认敞开
    gateReason: null,
    gateChangedAt: new Date().toISOString(),
  };

  return {
    service: 'hd-batch-warehouse',
    seed,
    day,
    generatedAt: now.toISOString(),
    tableVersion: 1,
    batches,
    expiry,
    waves,
    sheets,
    channel,
    reviews: [],
    stats: {
      batchCount: batches.size,
      expiryCount: expiry.size,
      sheetCount: sheets.length,
      pendingToday: [...batches.values()].filter((b) => b.waveDate === day && b.inspectStatus === 'pending').length,
      coldPendingToday: [...batches.values()].filter((b) => b.waveDate === day && b.coldChain && b.inspectStatus === 'pending').length,
      expiredCount: [...expiry.values()].filter((e) => e.accountStatus === 'expired').length,
    },
  };
}

/** 纯函数：批号联想过滤（服务端与质检共用同一套逐字对口规则） */
export function filterBatches(batches, rawQuery, limit = 20) {
  const key = normalizeKey(rawQuery);
  if (!key) return [];
  const out = [];
  for (const b of batches) {
    if (matchesKey(b, key)) out.push(b);
  }
  // 前缀命中优先，其次包含命中；同序按批号字典序，保证结果确定
  out.sort((a, b) => {
    const ap = a.batchNo.toUpperCase().startsWith(key) ? 0 : 1;
    const bp = b.batchNo.toUpperCase().startsWith(key) ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return a.batchNo.localeCompare(b.batchNo);
  });
  return out.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
}

export function normalizeKey(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

export function matchesKey(batch, key) {
  const k = normalizeKey(key);
  if (!k) return false;
  if (String(batch.batchNo || '').toUpperCase().startsWith(k)) return true;
  if (String(batch.productCode || '').toUpperCase().startsWith(k)) return true;
  // 中文品名按包含匹配；键为字母数字串时不走中文包含
  if (/[一-龥]/.test(k) && String(batch.drugName || '').includes(k)) return true;
  return false;
}

/** 对外序列化的候选项（只暴露查验端需要的字段） */
export function toSuggestItem(b) {
  const acc = b.__expiry;
  return {
    batchNo: b.batchNo,
    productCode: b.productCode,
    drugName: b.drugName,
    spec: b.spec,
    coldChain: b.coldChain,
    storage: b.storage,
    expiryDate: b.expiryDate,
    daysToExpiry: acc?.daysToExpiry ?? null,
    expiryStatus: acc?.accountStatus ?? 'valid',
    zone: b.zone,
    qty: b.qty,
    unit: b.unit,
    waveId: b.waveId,
    inspectStatus: b.inspectStatus,
  };
}

/** 给批次挂上效期账目引用（服务端装配时使用） */
export function attachExpiry(store) {
  for (const b of store.batches.values()) {
    b.__expiry = store.expiry.get(b.batchNo) || null;
  }
}
