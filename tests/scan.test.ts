import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compareHubStrings,
  extractHubBundle,
  extractUiStrings,
  findEmbeddedZips,
  findLanguageServer,
  findSchemes,
  formatScanReport,
  isSuspiciousContext,
  looksLikeUiText,
  readZipEntry,
  runScan,
  staticHits,
} from '../src/core/scan.js';
import { detectTarget } from '../src/config/paths.js';
import { loadDictionary } from '../src/core/locales.js';
import { applyTarget } from '../src/core/patcher.js';
import { translateContent } from '../src/core/translator.js';
import { TARGET_MODULES } from '../src/types.js';
import { packAsar, rm, tmpDir, write } from './helpers.js';

/** 依 ZIP 規格組出最小的封存（本地標頭 + 中央目錄 + EOCD），不檢查 CRC */
function buildZip(files: { name: string; data: string; deflate?: boolean }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.from(f.data, 'utf8');
    const body = f.deflate ? deflateRawSync(raw) : raw;
    const name = Buffer.from(f.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(f.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(f.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

/** 模擬執行檔：前面有假的 EOCD 簽章，中間嵌入 ZIP，後面還有其他資料 */
function fakeBinary(zip: Buffer): Buffer {
  return Buffer.concat([Buffer.from('MZ\x90\x00 header PK\x05\x06 decoy bytes '), zip, Buffer.from(' trailing go runtime data')]);
}

const HUB = [
  'F.createElement("span",null,"Usage")',
  '{label:"Brand New Hub Text",title:\'Open Settings…\',className:"flex gap-2"}',
  '{children:"flex items-center"}',
  '{placeholder:"Search conversations"}',
].join(';');

describe('內嵌 ZIP：從執行檔抽出 Hub 前端', () => {
  it('找出內嵌的 ZIP（略過假的 EOCD），讀出 stored 與 deflate 檔案', () => {
    const bin = fakeBinary(buildZip([{ name: 'web/index.html', data: '<html></html>' }, { name: 'web/main.js', data: HUB, deflate: true }]));
    const zips = findEmbeddedZips(bin);
    expect(zips).toHaveLength(1);
    expect(zips[0]!.entries.map((e) => e.name)).toEqual(['web/index.html', 'web/main.js']);
    expect(readZipEntry(bin, zips[0]!, zips[0]!.entries[0]!).toString()).toBe('<html></html>');
    expect(readZipEntry(bin, zips[0]!, zips[0]!.entries[1]!).toString()).toBe(HUB);
  });

  it('多個 ZIP 時取名稱為 main*.js 的最大檔案', () => {
    const small = buildZip([{ name: 'main.js', data: 'x' }]);
    const big = buildZip([{ name: 'hub/main.js', data: HUB, deflate: true }]);
    const bundle = extractHubBundle(Buffer.concat([fakeBinary(small), fakeBinary(big)]));
    expect(bundle).toEqual({ name: 'hub/main.js', content: HUB });
    expect(extractHubBundle(fakeBinary(buildZip([{ name: 'other.js', data: 'x' }])))).toBeNull();
  });
});

describe('掛鉤相容性：自訂協定', () => {
  const files = {
    'dist/customScheme.js': [
      "exports.HIDDEN_VIEW_SCHEME = 'agy-hidden-view';",
      "exports.FAVICON_SCHEME = 'agy-favicon';",
      "electron_1.protocol.registerSchemesAsPrivileged([{ scheme: 'plugin', privileges: { standard: true } }]);",
      'electron_1.protocol.handle(exports.HIDDEN_VIEW_SCHEME, h);',
      'electron_1.protocol.handle(customScheme_1.FAVICON_SCHEME, h);',
    ].join('\n'),
    'dist/win.js': [
      "exports.CAPTURE_PAGE_URL = 'agy-browser-stream://capture/';",
      'const w = new electron_1.BrowserWindow({}); const v = new electron_1.WebContentsView({});',
      "w.loadURL('agy-secret://x'); v.loadURL(exports.CAPTURE_PAGE_URL); w.loadURL('about:blank');",
    ].join('\n'),
  };

  it('解析協定常數，標出會被注入、需要人工確認的自訂協定', () => {
    const { schemes, windows } = findSchemes(files);
    const by = Object.fromEntries(schemes.map((s) => [s.scheme, s]));
    expect(Object.keys(by).sort()).toEqual(['agy-browser-stream', 'agy-favicon', 'agy-hidden-view', 'agy-secret', 'plugin']);
    expect(by['agy-hidden-view']).toMatchObject({ injected: true, needsReview: true });
    expect(by['agy-hidden-view']!.sources[0]).toMatchObject({ file: 'dist/customScheme.js', kind: 'protocol' });
    expect(by['plugin']!.sources[0]!.kind).toBe('privileged');
    expect(by['agy-secret']!.sources[0]!.kind).toBe('load-url');
    // 掛鉤 v8 起已排除的協定
    expect(by['agy-favicon']).toMatchObject({ injected: false, needsReview: false });
    expect(by['agy-browser-stream']).toMatchObject({ injected: false, needsReview: false });
    // 需要確認的排在前面；標準協定（about:）不列入
    const flags = schemes.map((s) => s.needsReview);
    expect(flags).toEqual([...flags].sort((a, b) => Number(b) - Number(a)));
    expect(windows).toEqual([{ file: 'dist/win.js', count: 2 }]);
  });
});

describe('靜態替換安全檢查', () => {
  it.each([
    ['比較式', 'if (x === ', ') {', true],
    ['case', 'case ', ':', true],
    ['集合查詢', 'list.includes(', ')', true],
    ['索引存取', 'obj[', ']', true],
    ['物件 key', '{ ', ': 1 }', true],
    ['陣列常值', 'buttons: [', ', ', false],
    ['陣列最後一個元素', "buttons: ['Cancel', ", '], ', false],
    ['三元運算', 'cond ? ', ' : "B"', false],
    ['介面屬性', 'label: ', ', ', false],
  ])('%s', (_name, before, after, expected) => {
    expect(isSuspiciousContext(before, after)).toBe(expected);
  });

  it('只列出實際替換的位置；onReplace 只回報、不影響替換結果', () => {
    const text = 'const m=[{label:"Check for Updates"}];if(a.id==="Settings"){}const t={title:"Settings"};';
    const dict = { 'Check for Updates': '檢查更新', Settings: '設定' };
    const seen: [string, number][] = [];
    const withCb = translateContent(text, dict, { filename: 'a.js', onReplace: (k, o) => seen.push([k, o]) });
    expect(withCb.output).toBe(translateContent(text, dict, { filename: 'a.js' }).output);
    expect(seen.map(([k]) => k)).toEqual(['Check for Updates', 'Settings']);
    expect(text.slice(seen[1]![1]).startsWith('"Settings"};')).toBe(true);

    const r = staticHits({ 'dist/a.js': text }, dict);
    expect(r).toMatchObject({ totalHits: 2, keys: 2 });
    const settings = r.hits.find((h) => h.key === 'Settings')!;
    expect(settings.count).toBe(1);
    expect(settings.contexts[0]!.suspicious).toBe(false);
    expect(settings.contexts[0]!.snippet).toContain('title:"Settings"');

    // 同一詞條出現在多個檔案只算一個詞條；JSON 依翻譯結果計數（沒有上下文）
    const multi = staticHits({ 'dist/a.js': text, 'dist/b.json': JSON.stringify({ title: 'Settings' }) }, dict);
    expect(multi).toMatchObject({ totalHits: 3, keys: 2 });
    expect(multi.hits.find((h) => h.file === 'dist/b.json')).toMatchObject({ key: 'Settings', count: 1, contexts: [] });
  });
});

describe('Hub 前端字串', () => {
  it.each([
    ['Usage', true],
    ['Open in New Window', true],
    ['Loading...', true],
    ['flex items-center', false],
    ['data-testid', false],
    ['MAX_SIZE', false],
    ['https://example.com', false],
    ['a/b', false],
    ['foo_bar', false],
    ['x', false],
  ])('looksLikeUiText(%j) = %s', (s, expected) => {
    expect(looksLikeUiText(s)).toBe(expected);
  });

  it('只取介面文字位置的字串，並與詞庫比較', () => {
    const found = extractUiStrings(HUB);
    expect([...found.keys()].sort()).toEqual(['Brand New Hub Text', 'Open Settings…', 'Search conversations', 'Usage']);
    const cmp = compareHubStrings(HUB, ['Usage', 'Search conversations'], ['Usage', 'Old Removed Key', '{count} files changed']);
    expect(cmp).toMatchObject({ candidates: 4, known: 2 });
    expect(cmp.missing.map((m) => m.text)).toEqual(['Brand New Hub Text', 'Open Settings…']);
    expect(cmp.stale).toEqual(['Old Removed Key']);
  });
});

describe('runScan：對模擬的 App 唯讀掃描', () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpDir('agi18n-scan-');
  });
  afterEach(() => rm(dir));

  it('偵測版本、協定、靜態命中與 Hub 新字串，且不修改任何檔案', async () => {
    const src = path.join(dir, 'src');
    write(path.join(src, 'package.json'), JSON.stringify({ name: 'antigravity', version: '9.8.7', main: 'dist/main.js' }));
    write(
      path.join(src, 'dist', 'main.js'),
      [
        "'use strict';",
        "exports.HIDDEN_VIEW_SCHEME = 'agy-hidden-view';",
        'electron_1.protocol.handle(exports.HIDDEN_VIEW_SCHEME, h);',
        'const w = new electron_1.BrowserWindow({});',
        'const menu = [{ label: "Check for Updates" }];',
      ].join('\n'),
    );
    write(path.join(src, 'dist', 'menu.js'), 'Menu.buildFromTemplate([{ label: "Check for Updates" }]);');
    write(path.join(src, 'dist', 'loading.html'), '<p>Check for Updates</p>');
    // apply 不翻譯測試用 mock，掃描也不列入（靜態替換與建立視窗都不算）
    write(path.join(src, 'dist', '__mocks__', 'electron.js'), 'module.exports = { menu: { label: "Check for Updates" }, w: new electron.BrowserWindow({}) };');
    const root = path.join(dir, 'Antigravity');
    write(path.join(root, process.platform === 'win32' ? 'Antigravity.exe' : 'antigravity'), '#!/bin/sh\n');
    write(path.join(root, 'version'), '44.0.0');
    const asarPath = path.join(root, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(asarPath), { recursive: true });
    await packAsar(src, asarPath, {});
    const bin = path.join(root, 'resources', 'bin');
    write(path.join(bin, 'language_server_tiny'), 'tiny');
    write(path.join(bin, process.platform === 'win32' ? 'language_server.exe' : 'language_server'), fakeBinary(buildZip([{ name: 'main.js', data: HUB, deflate: true }])));
    expect(findLanguageServer(path.join(root, 'resources'))).toMatch(/language_server(\.exe)?$/);
    const before = fs.readFileSync(asarPath);

    const r = runScan({ path: root });
    expect(r.app).toMatchObject({ version: '9.8.7', electron: '44.0.0', asar: asarPath });
    expect(r.hook.schemes.find((s) => s.scheme === 'agy-hidden-view')).toMatchObject({ needsReview: true });
    expect(r.hook.windows).toEqual([{ file: 'dist/main.js', count: 1 }]);
    expect(r.static.hits.map((h) => h.file).sort()).toEqual(['dist/loading.html', 'dist/main.js', 'dist/menu.js']);
    expect(r.static).toMatchObject({ totalHits: 3, keys: 1 });
    expect('error' in r.hub).toBe(false);
    expect(r.todo).toHaveProperty(['Brand New Hub Text'], '');
    expect(r.todo).not.toHaveProperty(['Usage']);

    // 與 apply 試跑的靜態層統計一致
    const target = detectTarget('app', { customPath: root });
    const dry = await applyTarget(target!, { lang: 'zh-TW', dict: loadDictionary('zh-TW', TARGET_MODULES.app), toolHome: path.join(dir, 'home'), dryRun: true });
    expect(dry.stats).toMatchObject({ totalHits: r.static.totalHits, matchedKeys: r.static.keys });
    expect(fs.readFileSync(asarPath)).toEqual(before);

    const text = formatScanReport(r);
    expect(text).toContain('1 個詞條、3 處');
    expect(text).toContain('Antigravity 9.8.7（Electron 44.0.0）');
    expect(text).toMatch(/需確認 1 個/);
    expect(text).toContain('"Brand New Hub Text"');
  });

  it('找不到 App 時回報錯誤', () => {
    expect(() => runScan({ path: path.join(dir, 'missing') })).toThrow(/找不到 Antigravity App/);
  });
});
