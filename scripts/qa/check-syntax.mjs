/** 语法检查：对仓内全部自有 JS 源码执行 node --check（ESM 由 package.json type=module 判定） */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function walk(dir, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else if (/\.(m?js)$/.test(name)) acc.push(full);
  }
  return acc;
}

const files = walk(path.join(ROOT, 'src')).concat(walk(path.join(ROOT, 'scripts')));
let bad = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    console.log(`  syntax ok  ${path.relative(ROOT, f)}`);
  } catch (err) {
    bad += 1;
    console.error(`  SYNTAX FAIL ${path.relative(ROOT, f)}\n${err.stderr?.toString() || err.message}`);
  }
}
console.log(`\n语法检查 ${files.length} 个 JS 文件，失败 ${bad} 个`);
process.exit(bad ? 1 : 0);
