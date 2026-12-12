# 华东医药 · 药仓批号即时联想查验端 + 冷链出库复核服务

任务号 **fe-sec-122**。面向药品集货出库高峰的单机自托管作业台：复核员扫码/疾打十多位生产批号时，
下拉即时联想、**拦截先发后至的迟到旧包并收束发包**；出库复核服务凭定稿核验单的
**药批号 / 货品码 / 修订号**审验冷链总闸与当日复核通道余量，核验单升版后凭新版续签，
旧复核单永久封存只读。

- **零运行时依赖**：仅使用 Node.js ≥ 20 内置模块与原生浏览器 ESM，无需 `npm install`、无构建步骤。
- **仓内只有源码与依赖清单**：`package.json` 即依赖清单（`dependencies: {}`），不产生 `node_modules`、`dist`、日志或临时废件。
- 药批主档（276 个批号）与效期账目（276 条）、4 个当日待检波次（100 批）、12 张定稿核验单、
  当日复核通道均在**服务启航时按固定种子 122 即时确定性生成**，重启即复原，质检可反复复演。

## 快速开始

```bash
node --version          # 需要 >= 20
npm start               # 或 node src/server.js
# 打开 http://127.0.0.1:8080
```

`npm test` 运行三条质检视角的全部自检（语法检查 14 个 JS 文件 + 交互 9 项 + 复核 8 项 + 首屏拆包 5 项），
全部通过时退出码为 0。质检脚本本身也是仓内源码（`scripts/qa/`），不依赖任何第三方包。

```bash
npm test                 # 总入口（依次跑 4 个套件）
npm run qa:interaction   # 视角一：乱序反盖复演 + 收敛/P90/HTTP chaos
npm run qa:review        # 视角二：升版续签/迟读守卫/落闸余量/邻批放行/首单封存
npm run qa:frontend      # 视角三：118KB 包体/懒加载/堆净涨/P90（含可选真机浏览器）
npm run qa:browser       # 仅真实 Chromium 实测（仓外 Playwright 可用时）
npm run check            # 全部自有 JS 的 node --check
```

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HD_HOST` | `127.0.0.1` | 监听地址；局域网演示可设 `0.0.0.0` |
| `HD_PORT` / `PORT` | `8080` | 端口；质检用 `HD_PORT=0` 取随机端口并解析 `HD_READY` 行 |
| `HD_SEED` | `122` | 账表确定性种子 |
| `HD_CHANNEL_CAPACITY` | `24` | 当日复核通道额度 |
| `HD_LATENCY_PROFILE` | `fast` | `chaos` 时短串查验比整串慢约 0.5s（短串 ≈666ms / 14 位整串 ≈61ms），用于真实链路复演乱序迟归 |
| `HD_AUDIT_LOG` | 关 | 设为任意值打印复核领域事件审计行 |

chaos 演示：`HD_LATENCY_PROFILE=chaos npm start`，然后在「批号查验」快速连敲。

## 批号联想的四条硬杠与工程选型

题面给出两套均合法、侧重相反的方案，本实现选定 **方案 B：微窗并单 + 单调递增号**，
并额外叠加方案 A 的“发新途即掐停旧途”与客户端逐字复核，形成三层防线：

1. **防反盖（核心底线）**
   - 引擎为每一代发包取单调递增 `generation/seq`；回包落定先比 `seq`，再比“当前输入归一化键”
     与回包回声 `q`，最后对每条候选项做 `batchNo/productCode 前缀 + 中文品名包含` 的逐字校验。
   - 任何非最新一代、键不符、条目不对口的回包一律静默丢弃，**永不渲染**。
   - 视图层 `lookup.js` 渲染前再做一次 `itemMatchesKey` 校验（纵深防御）。
2. **逐字对口 + 瞬切**
   - 每次击键同步下发 `loading` 空候选帧，旧条目立即从下拉撤下（加载提示不是候选项）；
   - 一键清零或退格到空：同步 `idle` 空帧、撤销并窗定时器、推进代际并 abort 在途，旧条目瞬刻清空。
3. **发包收束**
   - 12ms 微窗合并连击：字符间隔小于窗口的整段疾打只在窗闭发 **1 包**
     （质检实测 140 次击键/10 趟 → 10 包；朴素直发为 140 包）。
   - 发新途前 `AbortController.abort()` 旧途，引擎统计与可控传输双侧实测**峰值在途并发 = 1**。
4. **静默吞并**
   - `AbortError` 与代际失效只计入 `stats/onFault` 遥测（`aborted/stale-dropped`），
     不调用 `alert`、不产生 error 帧、不产生 unhandledRejection，后续键入照常收敛；
     真实网络故障也只显示一行非阻断提示并由下次键入自然重试。

> 方案取舍说明：纯方案 A（即打即发+掐停）首字零窗延迟但总发包高、服务端消化大量半程断链；
> 纯方案 B 总发包最低但停手后多一个并窗等待。本实现取 12ms 小窗（实测末次键入→候选
> **Node 同构引擎 P90 ≈ 17.9ms、真实 Chromium P90 ≈ 21.9~24.4ms**，严限 34ms 内），
> 同时保留掐停把在途锁死为 1，兼顾首字敏捷与后台承压。状态机是环境无关的纯 ESM
> `src/web/assets/autocomplete-core.js`，浏览器与 Node 质检跑的是同一份代码。

## 出库复核服务

领域层 `src/domain/review-service.js` 的 `submit()` 依次审验，业务拒绝返回结构化
`{ ok:false, code, message, details }`（HTTP 映射对应状态码），不抛异常打断操作员：

1. 核验单存在且 `status=finalized`；
2. 请求的 `revision` 必须等于核验单**当前定稿修订号**——升版后旧 r1 再签返回
   `SHEET_REVISION_SUPERSEDED (409)`，只能凭 r2 续签；
3. 底表/效期账读取带 **tableVersion 守卫**：迟来的旧版本（如 `tableVersion=0` 的过期底表快照）
   触发 `stale-base-guard` 事件并回退当前权威账表，旧快照结论不得作为签发依据；
4. 药批号 + 货品码与定稿核验单、当前主档三者逐字一致，否则 `PRODUCT_MISMATCH (422)`；
5. 效期账为 `expired` → `BATCH_EXPIRED (422)`（种子含确定的过期锚点
   `HM20240310M002 / 2026-03-09`）；
6. 冷链出库总闸落锁且批次为冷链 → `COLD_CHAIN_GATE_LOCKED (409)`（检查先于余量）；
7. 当日通道 `used >= capacity` → `CHANNEL_CAPACITY_EXHAUSTED (409)`；
8. 通过后生成复核单：`RV<YYYYMMDD>-####`，字段快照 + SHA-256 canonical `SealHash`，
   立即 `deepFreeze`，写入只追加列表并占用一个通道名额。系统**没有任何修改/删除路由**，
   `PATCH/PUT/DELETE /api/reviews/:id` 一律 404/405；验签 `verifySeal()` 可随时回验。

控制台动作（单机自托管运维/演练用）：`POST /api/console/gate {locked,reason}`、
`POST /api/console/channel {capacity}`。

## HTTP API

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康、种子、画像、账表计数、通道状态 |
| `GET /api/overview` | 首屏当日波次概览：统计、4 波次卡片、总闸/通道、今日核验单 |
| `GET /api/batches/suggest?q=&limit=20` | 批号联想；回显归一化 `q` 与逐字过滤后的 `items`；chaos 画像在此注入短串慢延迟 |
| `GET /api/batches/:batchNo` | 单批主档 + 效期账目 |
| `GET /api/sheets` / `GET /api/sheets/:id` | 定稿核验单列表 / 含全部修订快照的详情 |
| `POST /api/sheets/:id/revise` | 核验单升版 `{note, patch?}`，追加修订历史 |
| `GET /api/reviews` / `GET /api/reviews/:id` | 封存复核单列表 / 详情（含 `sealValid`），只读 |
| `POST /api/reviews` | 签发 `{sheetId,revision,batchNo,productCode,operator}` → 201 复核单或 4xx 拒绝码 |
| `POST /api/console/gate` | 冷链总闸落锁/解锁 |
| `POST /api/console/channel` | 设置当日通道额度 |
| `GET /`、`GET /assets/*` | 原生静态前端（正确 MIME、防路径穿越、`no-cache`） |

## 前端与首屏拆包

- `src/web/index.html` 冷启只引用 **`assets/shell.js` 一个脚本**（7,334 B / 7.16 KiB，gzip 3.0 KiB），
  远低于 **118 KB** 严限；首屏默认且仅展示「当日待检波次概览」。
- 点击「批号查验」才 `await import('./lookup.js')`（其再静态载入同目录 `autocomplete-core.js`）；
  点击「出库复核」才载入 `review.js`。懒块体积：lookup 10.9 KiB、core 9.7 KiB、review 13.0 KiB、CSS 15.1 KiB。
- 查验栏：等宽批号输入（combobox/ARIA）、一键清零、上下键/回车/鼠标选择、命中片段红色高亮、
  冷链/效期徽标、引擎实时遥测（发包/在途/峰值并发/丢旧包/掐停）、选中详情卡与
  「带入出库复核 →」跨视图预填。
- 复核栏：核验单点选、升版、凭当前修订号签发、总闸/额度控制台、封存单列表与 SealHash 验签详情。

## 目录结构

```
.
├── package.json                 # 依赖清单（零依赖）与 npm 脚本
├── .gitignore
├── README.md
├── src
│   ├── server.js                # 零依赖 HTTP 服务、路由、静态托管、chaos 延迟
│   ├── data/seed.js             # 确定性账表生成 + 纯函数过滤（服务端/质检共用）
│   ├── domain/review-service.js # 复核审验、升版续签、迟读守卫、封存哈希
│   └── web
│       ├── index.html           # 冷启外壳（只引 shell.js）
│       └── assets
│           ├── app.css
│           ├── shell.js         # 冷启脚本：波次概览 + 标签 + 动态 import 懒块
│           ├── autocomplete-core.js  # 联想状态机（同构，浏览器/Node 共用）
│           ├── lookup.js       # 查验视图 DOM 控制器（懒块）
│           └── review.js        # 复核控制台（懒块）
└── scripts/qa
    ├── run-all.mjs              # npm test 总入口
    ├── check-syntax.mjs
    ├── qa-interaction.mjs       # 视角一
    ├── qa-review.mjs            # 视角二
    ├── qa-frontend.mjs          # 视角三（Node 指标 + 可选真机浏览器）
    ├── browser-check.mjs        # 真实 Chromium 拆包/十趟堆涨/P90/零报错
    └── lib/harness.mjs         # 运行器、拉起服务、百分位统计
```

## 三条质检视角与实测证据（本机 2026-12-12 实跑）

| 视角 | 脚本 | 关键复演/断言 | 实测结果 |
| --- | --- | --- | --- |
| ① 交互实测 | `qa-interaction.mjs`（9 项） | 可控乱序传输先复演朴素直发：14 击键=14 包、峰值在途 14、末帧被单字符 `H` 旧包反盖（100 条 vs 正确 1 条）；再验优化引擎 | A1 复演成功；B1 14 连击并为 **1 包**；B2 迟归旧包被递增号丢弃只渲染 CODE 帧；B3 掐停 AbortError 静默且后续正常；B4 清零/退格同步清空且撤窗；B5 十趟 140 击键→**10 包、峰值在途 1、零故障**；B6 P90；C1 真实 HTTP chaos；C2 8 路半程断链掐停 + 引擎重叠掐停，服务进程存活、日志无 SERVER_ERROR |
| ① 时延 | 同上 B6/C1 | 末次键入→候选渲染，200 样本 | Node 同构 **p50 14.12 / p90 17.91 / p99 18.23 ms（≤34）**；chaos 归包短串 **666ms** vs 整串 **61ms** |
| ② 复核服务 | `qa-review.mjs`（8 项） | 进程内注入 `tableVersion:0` 迟读旧底表；真实 HTTP 全链路 | R1 首单 SealHash+深冻结；R2 升 r2、旧 r1 409、首单 JSON 逐字节不变；R3 迟读守卫放行；R4 过期拒签；R5 落闸 409/解锁放行；R6 余量罄 409/扩额邻批 C004 放行/闸优先；R7 四单全验签；H1 HTTP 含 PATCH/PUT/DELETE 只读性 |
| ③ 首屏拆包 | `qa-frontend.mjs`（5 项）+ `browser-check.mjs` | 包体字节、懒加载边界、`--expose-gc` 堆净涨、120 样本 P90、真机 Chromium 十趟疾打 | 冷启脚本 **7,334 B = 7.16 KiB ≤ 118 KiB**；首屏仅 shell.js、4 波次卡、12 核验单；点击后才载 lookup+core；Node 堆净涨 **+0.254 MB < 10 MB**；Node P90 **17.87ms** |
| ③ 真机浏览器 | `browser-check.mjs`（Playwright+Chromium 131，arm64 容器，仓外 `/tmp/hd-qa`） | 真实 DOM 事件十趟疾打、页面内 `performance.now()`、`performance.memory` 堆、控制台/网络错误 | 十趟候选逐字一致且首条=库表首位；浏览器 **P90 21.90~24.40ms ≤ 34**；堆 1.74→1.76MB 净涨 **0.025MB < 10MB**；冷启解码 7.16KiB；**pageerror/console error/失败请求均为 0**；复核懒块列出 12 单 |

复跑：`npm test`（真机浏览器探测到仓外 Playwright 时自动执行；缺失时 F5/`browser-check` 以 SKIP(0) 退出，
不影响零依赖离线验收）。质检会自行在随机端口拉起 `src/server.js` 并在结束后关闭，不占用 8080。

## 固定锚点批号（质检与演示的确定性落点）

| 角色 | 批号 | 货品码 | 说明 |
| --- | --- | --- | --- |
| 常温锚点 | `HD20260915A007` | `HP-100207` | 注射用头孢曲松钠，唯一精确命中，核验单 `FS20261212-001` |
| 冷链锚点 | `HN20261120C003` | `HP-200311` | 重组人胰岛素，2~8℃，总闸演练对象 |
| 邻近批 | `HN20261120C004` | `HP-200311` | 同波次连号邻批，扩额后放行对象 |
| 过期锚点 | `HM20240310M002` | `HP-100042` | 阿莫西林胶囊，效期 2026-03-09 已届满，拒签对象 |

## 部署与边界

- 服务为**内存态单机服务**：账表随进程启航生成，复核单只在进程生命周期内封存；重启回到种子初始态
  （这正契合“药批主档与效期账目随服务启航即时生成”与质检可复演要求）。如需持久化可在领域层之外
  另加存储适配，当前刻意不向仓内写任何数据文件。
- 默认仅监听回环地址；反代/局域网部署时用 `HD_HOST=0.0.0.0` 并自行加网关鉴权。
- 仓内不含 `node_modules` 与任何编译产物；浏览器实测所用 Playwright/Chromium 与补齐的系统库
  均安装在仓外 `/tmp/hd-qa`，不属于本仓依赖清单。
