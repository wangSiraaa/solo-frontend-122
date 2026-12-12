/**
 * `npm test` 总入口：语法检查 → 视角一交互 → 视角二复核 → 视角三前端拆包。
 * 全部为仓内源码、Node 内置能力，无需 npm install、不产生 node_modules。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const qaDir = __dirname;

const steps = [
  { name: '语法检查', file: path.join(qaDir, 'check-syntax.mjs'), gc: false },
  { name: '视角一 · 交互实测', file: path.join(qaDir, 'qa-interaction.mjs'), gc: true },
  { name: '视角二 · 复核服务', file: path.join(qaDir, 'qa-review.mjs'), gc: false },
  { name: '视角三 · 首屏拆包', file: path.join(qaDir, 'qa-frontend.mjs'), gc: true },
];

let failed = 0;
for (const step of steps) {
  console.log(`\n########## RUN ${step.name} (${path.basename(step.file)}) ##########`);
  const args = [step.gc ? '--expose-gc' : '', step.file].filter(Boolean);
  const r = spawnSync(process.execPath, args, {
    cwd: path.resolve(qaDir, '../..'),
    stdio: 'inherit',
    env: process.env,
    timeout: 300000,
  });
  if (r.status !== 0) {
    failed += 1;
    console.error(`\n!!!!!!!!!! ${step.name} 未通过（exit ${r.status}） !!!!!!!!!!\n`);
  }
}

if (failed) {
  console.error(`\n================ 质检完成：${steps.length - failed}/${steps.length} 个套件通过，${failed} 个失败 ================`);
  process.exit(1);
}
console.log(`\n================ 全部 ${steps.length} 个质检套件通过 ✅ ================`);
