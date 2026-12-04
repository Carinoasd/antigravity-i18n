#!/usr/bin/env node
/**
 * 一鍵新版掃描（維護者工具）：Antigravity 升級後執行一次，檢查掛鉤相容性、靜態替換與 Hub 新字串。
 *
 *   npm run scan:antigravity
 *   npm run scan:antigravity -- --path <安裝資料夾、resources 資料夾或 app.asar> --out scan/report.json
 *
 * - 全程唯讀，不修改任何安裝檔；路徑一律由自動偵測或 --path 決定
 * - --out：輸出完整報告 JSON，另外輸出 <名稱>.todo.json（詞庫沒有的 Hub 字串，可貼進詞庫補上譯文）
 * - 讀取 dist/ 的實作：請先執行 npm run build
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const LANGS = ['zh-TW', 'zh-CN', 'ja', 'ko'];
const HELP = `用法：npm run scan:antigravity -- [選項]

選項：
  -p, --path <路徑>   Antigravity 安裝資料夾、resources 資料夾或 app.asar（預設自動偵測）
  -o, --out <檔案>    輸出完整報告 JSON，並另外輸出 <名稱>.todo.json 待翻譯範本
  -l, --lang <語系>   靜態替換與比對使用的語系：${LANGS.join(' | ')}（預設 zh-TW）
  -h, --help          顯示說明`;

let values;
try {
  ({ values } = parseArgs({
    options: {
      path: { type: 'string', short: 'p' },
      out: { type: 'string', short: 'o' },
      lang: { type: 'string', short: 'l' },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (e) {
  console.error(`✖ ${e.message}\n\n${HELP}`);
  process.exit(1);
}
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
const lang = values.lang ?? 'zh-TW';
if (!LANGS.includes(lang)) {
  console.error(`✖ 不支援的語系：${lang}（${LANGS.join(' | ')}）`);
  process.exit(1);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = path.join(root, 'dist', 'core', 'scan.js');
if (!fs.existsSync(entry)) {
  console.error('✖ 找不到 dist/core/scan.js，請先執行 npm run build');
  process.exit(1);
}
const { runScan, formatScanReport } = await import(pathToFileURL(entry).href);

const started = Date.now();
let report;
try {
  report = runScan({ path: values.path, lang });
} catch (e) {
  console.error(`✖ ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
console.log(formatScanReport(report));

if (values.out) {
  const out = path.resolve(values.out);
  const todo = `${out.replace(/\.json$/i, '')}.todo.json`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(todo, `${JSON.stringify(report.todo, null, 2)}\n`);
  console.log(`\n報告：${out}\n待翻譯範本：${todo}`);
}
console.log(`\n完成（${((Date.now() - started) / 1000).toFixed(1)} 秒，未修改任何檔案）`);
