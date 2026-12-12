/**
 * 质检公共库：极简测试运行器 + 被测服务拉起 + 时延统计。
 * 全部为 Node 内置能力，质检本身也是源码、随仓交付。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const SERVER_ENTRY = path.join(REPO_ROOT, 'src', 'server.js');

export function createRunner(suiteName) {
  const tests = [];
  let passed = 0;
  let failed = 0;
  const failures = [];

  function test(name, fn) {
    tests.push({ name, fn });
  }

  async function run() {
    const t0 = Date.now();
    console.log(`\n==================================================================`);
    console.log(` 质检视角：${suiteName}`);
    console.log(`==================================================================`);
    for (const t of tests) {
      try {
        await t.fn();
        passed += 1;
        console.log(`  ✓ ${t.name}`);
      } catch (err) {
        failed += 1;
        failures.push({ name: t.name, err });
        console.log(`  ✗ ${t.name}`);
        console.log(`    ${String(err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err)}`);
      }
    }
    console.log(`------------------------------------------------------------------`);
    console.log(` 合计 ${tests.length} 项 · 通过 ${passed} · 失败 ${failed} · 耗时 ${Date.now() - t0} ms`);
    if (failed) {
      console.log(` 失败项：${failures.map((f) => f.name).join('；')}`);
      console.log(`==================================================================\n`);
      process.exitCode = 1;
    } else {
      console.log(` 全部通过 ✅`);
      console.log(`==================================================================\n`);
    }
    return { passed, failed, failures };
  }

  return { test, run, assert, ok: assert.ok, eq: assert.equal, deepEq: assert.deepEqual };
}

/** 百分位（线性插值，与常见 P90 口径一致） */
export function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  const arr = [...sortedAsc].sort((a, b) => a - b);
  if (arr.length === 1) return arr[0];
  const pos = (arr.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return arr[lo];
  return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo);
}

export function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    n: s.length,
    min: s[0],
    p50: percentile(s, 0.5),
    p90: percentile(s, 0.9),
    p99: percentile(s, 0.99),
    max: s[s.length - 1],
    avg: s.reduce((a, b) => a + b, 0) / (s.length || 1),
  };
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 拉起真实 HTTP 服务子进程，解析 HD_READY 行。
 * @param {object} env 额外环境变量
 * @returns {Promise<{port:number, base:string, child:import('child_process').ChildProcess, logs:string[]}>}
 */
export function startServer(env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: REPO_ROOT,
      env: { ...process.env, HD_PORT: '0', HD_HOST: '127.0.0.1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logs = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`等待 HD_READY 超时。日志:\n${logs.join('\n')}`));
    }, 20000);

    const onLine = (line) => {
      logs.push(line);
      const m = line.match(/^HD_READY (\{.*\})$/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        try {
          const ready = JSON.parse(m[1]);
          resolve({ port: ready.port, base: ready.url, child, logs, ready });
        } catch (e) {
          reject(e);
        }
      }
    };
    child.stdout.on('data', (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) if (line.trim()) onLine(line);
    });
    child.stderr.on('data', (buf) => {
      const text = buf.toString();
      logs.push('[stderr] ' + text.trim());
    });
    child.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`服务提前退出 code=${code} signal=${signal}\n${logs.join('\n')}`));
      }
    });
    child.on('error', reject);
  });
}

export async function stopServer(ctx) {
  if (!ctx || !ctx.child || ctx.child.killed) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { ctx.child.kill('SIGKILL'); } catch { /* noop */ }
      resolve();
    }, 2500);
    ctx.child.once('exit', () => { clearTimeout(t); resolve(); });
    ctx.child.kill('SIGTERM');
  });
}

/** 带 JSON 的 fetch 封装 */
export async function jfetch(base, route, opts = {}) {
  const res = await fetch(base + route, {
    headers: { Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  return { status: res.status, data, headers: res.headers };
}
