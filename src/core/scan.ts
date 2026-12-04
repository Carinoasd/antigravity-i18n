import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { detectTarget } from '../config/paths.js';
import { TARGET_MODULES, type Dictionary, type Lang } from '../types.js';
import { electronAsarArchiver, type AsarArchiver } from './asar.js';
import { loadDictionary, loadModule, defaultLocalesDir } from './locales.js';
import { isAsarContent } from './patcher.js';
import { isInternalUrl } from './runtime.js';
import { Translator } from './translator.js';

/**
 * 新版掃描（維護者工具，`npm run scan:antigravity`）：Antigravity 升級後一次完成
 *
 * 1. 版本：讀取 app.asar 內 package.json 與安裝目錄的 Electron 版本
 * 2. 掛鉤相容性：找出主行程的自訂協定（registerSchemesAsPrivileged、protocol.handle、loadURL 與協定常數），
 *    對照 isInternalUrl()：會被注入翻譯 runtime 與面板的自訂協定標為「需確認」
 * 3. 靜態替換安全檢查：以與 apply 相同的檔案範圍與翻譯器試跑 app.asar，列出命中與上下文，
 *    標出位於比較式、case、物件 key 等可能是程式邏輯的位置
 * 4. Hub 前端：從 `resources/bin/language_server*` 內嵌的 ZIP 抽出 main.js（解析 EOCD + node:zlib），
 *    取出介面文字位置的字串，與現有詞庫比較，列出新增候選與已不存在的 key
 *
 * 全程唯讀，不修改任何安裝檔；路徑一律由偵測或 --path 決定，不寫死任何位置。
 */

// ── 內嵌 ZIP ──────────────────────────────────────────────

export interface ZipEntry {
  name: string;
  /** 0：stored；8：deflate */
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

export interface EmbeddedZip {
  /** ZIP 在檔案中的起始位置 */
  start: number;
  entries: ZipEntry[];
}

const EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function readCentralDirectory(buf: Buffer, cdStart: number, count: number, end: number): ZipEntry[] | null {
  const entries: ZipEntry[] = [];
  let p = cdStart;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || buf.readUInt32LE(p) !== CENTRAL_SIG) return null;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      localHeaderOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 找出檔案中所有內嵌的 ZIP：由後往前搜尋 EOCD，並以中央目錄簽章驗證（執行檔中可能有多個） */
export function findEmbeddedZips(buf: Buffer, maxZips = 16): EmbeddedZip[] {
  const out: EmbeddedZip[] = [];
  let pos = buf.lastIndexOf(EOCD_SIG);
  while (pos >= 0 && out.length < maxZips) {
    if (pos + 22 <= buf.length) {
      const count = buf.readUInt16LE(pos + 10);
      const cdSize = buf.readUInt32LE(pos + 12);
      const cdOffset = buf.readUInt32LE(pos + 16);
      const cdStart = pos - cdSize;
      const start = cdStart - cdOffset;
      if (cdStart >= 0 && start >= 0 && buf.readUInt32LE(cdStart) === CENTRAL_SIG) {
        const entries = readCentralDirectory(buf, cdStart, count, pos);
        if (entries) out.push({ start, entries });
      }
    }
    pos = pos > 0 ? buf.lastIndexOf(EOCD_SIG, pos - 1) : -1;
  }
  return out;
}

/** 讀出 ZIP 內的單一檔案（支援 stored 與 deflate） */
export function readZipEntry(buf: Buffer, zip: EmbeddedZip, entry: ZipEntry, maxSize = 128 * 1024 * 1024): Buffer {
  const lh = zip.start + entry.localHeaderOffset;
  if (lh < 0 || lh + 30 > buf.length || buf.readUInt32LE(lh) !== LOCAL_SIG) throw new Error(`ZIP 本地標頭不正確：${entry.name}`);
  if (entry.size > maxSize) throw new Error(`檔案過大：${entry.name}`);
  const dataStart = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
  const data = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: maxSize });
  throw new Error(`不支援的壓縮方式 ${entry.method}：${entry.name}`);
}

/** 找出語言伺服器執行檔（`<resources>/bin/language_server*`，取最大的一個） */
export function findLanguageServer(resourcesDir: string): string | null {
  const bin = path.join(resourcesDir, 'bin');
  let names: string[];
  try {
    names = fs.readdirSync(bin);
  } catch {
    return null;
  }
  const files = names
    .filter((n) => /^language_server/i.test(n))
    .map((n) => path.join(bin, n))
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return st.isFile() ? { p, size: st.size } : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is { p: string; size: number } => x !== null)
    .sort((a, b) => b.size - a.size);
  return files[0]?.p ?? null;
}

/** 從語言伺服器內嵌的 ZIP 抽出 Hub 前端（名稱為 main*.js 的最大檔案） */
export function extractHubBundle(binary: Buffer): { name: string; content: string } | null {
  let best: { zip: EmbeddedZip; entry: ZipEntry } | null = null;
  for (const zip of findEmbeddedZips(binary)) {
    for (const entry of zip.entries) {
      if (!/(^|\/)main[^/]*\.js$/.test(entry.name)) continue;
      if (!best || entry.size > best.entry.size) best = { zip, entry };
    }
  }
  if (!best) return null;
  return { name: best.entry.name, content: readZipEntry(binary, best.zip, best.entry).toString('utf8') };
}

// ── 掛鉤相容性：自訂協定 ──────────────────────────────────

export type SchemeSourceKind = 'privileged' | 'protocol' | 'load-url';

export interface SchemeFinding {
  scheme: string;
  /** isInternalUrl() 是否放行（＝掛鉤會注入翻譯 runtime 與 Ctrl+Alt+B 面板） */
  injected: boolean;
  /** 會被注入的自訂協定：需要人工確認是否為介面視窗 */
  needsReview: boolean;
  sources: { file: string; kind: SchemeSourceKind; snippet: string }[];
}

export interface WindowFinding {
  file: string;
  /** new BrowserWindow / WebContentsView / BrowserView 的次數 */
  count: number;
}

/** 網頁標準協定：不列為 App 自訂協定 */
const STANDARD_SCHEMES = new Set(['http', 'https', 'file', 'data', 'blob', 'about', 'javascript', 'mailto', 'ws', 'wss', 'ftp', 'filesystem']);
const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;
const IDENT = '[A-Za-z_$][\\w$]*';

const snippetAt = (text: string, index: number, radius = 70): string =>
  text.slice(Math.max(0, index - radius), Math.min(text.length, index + radius)).replace(/\s+/g, ' ').trim();

/**
 * 掃描主行程程式碼中的自訂協定。協定常數（例如 `exports.MCP_APP_VIEW_SCHEME = 'agy-mcp-app'`、
 * `CAPTURE_PAGE_URL = 'agy-browser-stream://capture/'`）會先建立對照表，
 * 再解析 `protocol.handle(模組.常數, …)` 與 `loadURL(常數)` 參照的識別字。
 */
export function findSchemes(files: Record<string, string>, internal: (url: string) => boolean = isInternalUrl): { schemes: SchemeFinding[]; windows: WindowFinding[] } {
  const constants = new Map<string, string>();
  const constRe = new RegExp(`(?:exports\\.|\\b(?:const|let|var)\\s+)(${IDENT})\\s*=\\s*['"\`]([a-z][a-z0-9+.-]*)(:\\/\\/[^'"\`]*)?['"\`]`, 'g');
  for (const text of Object.values(files)) {
    for (const m of text.matchAll(constRe)) {
      const [, name, scheme, url] = m;
      if (!name || !scheme) continue;
      if (url !== undefined || /SCHEME|PROTOCOL/i.test(name)) constants.set(name, scheme);
    }
  }
  const resolve = (literal: string | undefined, ident: string | undefined): string | null => {
    if (literal !== undefined) return SCHEME_RE.test(literal) ? literal : null;
    if (!ident) return null;
    return constants.get(ident.split('.').pop() ?? '') ?? null;
  };

  const found = new Map<string, SchemeFinding>();
  const add = (scheme: string | null, file: string, kind: SchemeSourceKind, text: string, index: number): void => {
    if (!scheme || STANDARD_SCHEMES.has(scheme)) return;
    let f = found.get(scheme);
    if (!f) {
      const injected = internal(`${scheme}://scan/`);
      f = { scheme, injected, needsReview: injected, sources: [] };
      found.set(scheme, f);
    }
    if (f.sources.length < 8) f.sources.push({ file, kind, snippet: snippetAt(text, index) });
  };

  const windows: WindowFinding[] = [];
  const ref = `(?:'([^']*)'|"([^"]*)"|(${IDENT}(?:\\.${IDENT})*))`;
  const protocolRe = new RegExp(`protocol\\.(?:handle|register(?:File|Buffer|String|Http|Stream)Protocol)\\(\\s*${ref}`, 'g');
  const privilegedRe = /registerSchemesAsPrivileged\(\s*\[([\s\S]{0,4000}?)\]\s*\)/g;
  const schemeKeyRe = new RegExp(`scheme\\s*:\\s*${ref}`, 'g');
  const loadUrlRe = new RegExp(`loadURL\\(\\s*(?:['"\`]([a-z][a-z0-9+.-]*):|(${IDENT}(?:\\.${IDENT})*)\\s*[,)])`, 'g');
  const windowRe = /new\s+(?:[\w$]+\.)?(?:BrowserWindow|WebContentsView|BrowserView)\(/g;

  for (const [file, text] of Object.entries(files)) {
    for (const m of text.matchAll(protocolRe)) add(resolve(m[1] ?? m[2], m[3]), file, 'protocol', text, m.index ?? 0);
    for (const m of text.matchAll(privilegedRe)) {
      const body = m[1] ?? '';
      for (const s of body.matchAll(schemeKeyRe)) add(resolve(s[1] ?? s[2], s[3]), file, 'privileged', text, (m.index ?? 0) + (s.index ?? 0));
    }
    for (const m of text.matchAll(loadUrlRe)) add(m[1] ?? resolve(undefined, m[2]), file, 'load-url', text, m.index ?? 0);
    const count = [...text.matchAll(windowRe)].length;
    if (count > 0) windows.push({ file, count });
  }
  const schemes = [...found.values()].sort((a, b) => Number(b.needsReview) - Number(a.needsReview) || a.scheme.localeCompare(b.scheme));
  return { schemes, windows: windows.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file)) };
}

// ── 靜態替換安全檢查 ──────────────────────────────────────

export interface StaticHit {
  key: string;
  file: string;
  count: number;
  /** 原文出現位置的上下文（最多 3 個） */
  contexts: { snippet: string; suspicious: boolean }[];
}

/** 前後文看起來像程式邏輯（比較、switch、物件 key、集合查詢）而不是介面文字 */
export function isSuspiciousContext(before: string, after: string): boolean {
  return (
    // 比較、case、in、集合／字串查詢
    /(?:[!=]==?|\bcase|\bin|\.(?:includes|startsWith|endsWith|indexOf|has|get|test|match)\()\s*$/.test(before) ||
    // 索引存取 obj["key"]（陣列常值 ['a', 'b'] 不算）
    /[\w$)\]]\s*\[\s*$/.test(before) ||
    /^\s*[!=]==?/.test(after) ||
    // 物件 key（{ "Settings": … }）；三元運算的 `? "A" : "B"` 不算
    (/[{,]\s*$/.test(before) && /^\s*:/.test(after))
  );
}

/**
 * 以與 apply 相同的翻譯器試跑每個檔案，列出實際替換的位置與上下文（不寫入任何檔案）。
 * 次數取自翻譯結果，與 apply 的統計一致；`keys` 是不重複的詞條數。上下文只在程式碼模式記錄。
 */
export function staticHits(files: Record<string, string>, dict: Dictionary): { totalHits: number; keys: number; hits: StaticHit[] } {
  const translator = new Translator(dict);
  let totalHits = 0;
  const keys = new Set<string>();
  const hits: StaticHit[] = [];
  for (const [file, text] of Object.entries(files)) {
    const contexts = new Map<string, StaticHit['contexts']>();
    const r = translator.translate(text, {
      filename: file,
      onReplace: (key, offset, literal) => {
        let list = contexts.get(key);
        if (!list) contexts.set(key, (list = []));
        if (list.length >= 3) return;
        const before = text.slice(Math.max(0, offset - 30), offset);
        const after = text.slice(offset + literal.length, offset + literal.length + 10);
        list.push({ snippet: snippetAt(text, offset + literal.length / 2, 60), suspicious: isSuspiciousContext(before, after) });
      },
    });
    totalHits += r.totalHits;
    for (const [key, count] of Object.entries(r.hits)) {
      keys.add(key);
      hits.push({ key, file, count, contexts: contexts.get(key) ?? [] });
    }
  }
  hits.sort((a, b) => Number(b.contexts.some((c) => c.suspicious)) - Number(a.contexts.some((c) => c.suspicious)) || b.count - a.count);
  return { totalHits, keys: keys.size, hits };
}

// ── Hub 前端字串 ──────────────────────────────────────────

const UI_PROPS = [
  'children',
  'label',
  'title',
  'placeholder',
  'tooltip',
  'description',
  'header',
  'heading',
  'subtitle',
  'text',
  'message',
  'emptyText',
  'confirmText',
  'cancelText',
  'ariaLabel',
  'displayName',
  'helperText',
];

function unescapeJs(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\(['"\\])/g, '$1');
  }
}

/** 看起來像介面文字（不是識別字、常數、網址、路徑或 CSS class） */
export function looksLikeUiText(s: string): boolean {
  if (s.length < 2 || s.length > 200 || !/[A-Za-z]/.test(s)) return false;
  if (/^[a-z0-9_.:$-]+$/.test(s)) return false;
  if (/^[A-Z0-9_]+$/.test(s)) return false;
  if (/^(?:https?:|\/|\.\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(s)) return false;
  if (!/\s/.test(s) && /[/\\]/.test(s)) return false;
  if (/^[a-z0-9:_/.[\]%!-]+(?:\s+[a-z0-9:_/.[\]%!-]+)+$/.test(s)) return false;
  if (/[{}<>;=]/.test(s)) return false;
  return /^[A-Z]/.test(s) || /\s/.test(s) || /(?:\.\.\.|…)$/.test(s);
}

/** 從 Hub 前端 bundle 取出介面文字位置的字串與出現次數 */
export function extractUiStrings(bundle: string): Map<string, number> {
  const out = new Map<string, number>();
  const push = (raw: string | undefined): void => {
    if (!raw) return;
    const s = unescapeJs(raw).replace(/\s+/g, ' ').trim();
    if (looksLikeUiText(s)) out.set(s, (out.get(s) ?? 0) + 1);
  };
  const str = `"((?:[^"\\\\\\n]|\\\\.){2,200})"|'((?:[^'\\\\\\n]|\\\\.){2,200})'`;
  const propRe = new RegExp(`(?:\\b(?:${UI_PROPS.join('|')})|"aria-label")\\s*:\\s*(?:${str})`, 'g');
  for (const m of bundle.matchAll(propRe)) push(m[1] ?? m[2]);
  // React.createElement(tag, props, "文字")
  const childRe = new RegExp(`createElement\\([^()]{0,120}?,\\s*(?:null|\\{[^{}]{0,400}\\})\\s*,\\s*(?:${str})`, 'g');
  for (const m of bundle.matchAll(childRe)) push(m[1] ?? m[2]);
  return out;
}

export interface HubComparison {
  /** 介面文字位置的字串總數 */
  candidates: number;
  /** 已在詞庫中的數量 */
  known: number;
  /** 詞庫中沒有的候選字串（依出現次數排序） */
  missing: { text: string; count: number }[];
  /** Hub 相關模組中、bundle 已找不到的 key（可能已移除、改寫，或只用於 IDE） */
  stale: string[];
}

export function compareHubStrings(bundle: string, knownKeys: Iterable<string>, hubKeys: Iterable<string>): HubComparison {
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const known = new Set<string>();
  for (const k of knownKeys) known.add(norm(k));
  const found = extractUiStrings(bundle);
  const missing: HubComparison['missing'] = [];
  let knownCount = 0;
  for (const [text, count] of found) {
    if (known.has(text)) knownCount++;
    else missing.push({ text, count });
  }
  missing.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
  const stale: string[] = [];
  for (const k of hubKeys) {
    // 含佔位符的 key 在 bundle 中是樣板字串，無法逐字比對
    if (/\{[A-Za-z_]\w*\}|%[sd]/.test(k)) continue;
    const quoted = [JSON.stringify(k), `'${k.replace(/'/g, "\\'")}'`, `\`${k}\``];
    if (!quoted.some((q) => bundle.includes(q))) stale.push(k);
  }
  return { candidates: found.size, known: knownCount, missing, stale };
}

// ── 整體流程 ──────────────────────────────────────────────

export interface ScanOptions {
  /** App 安裝路徑、resources 目錄或 app.asar（未指定時自動偵測） */
  path?: string;
  /** 靜態替換與比對使用的語系（預設 zh-TW） */
  lang?: Lang;
  archiver?: AsarArchiver;
  localesDir?: string;
}

export interface ScanReport {
  generatedAt: string;
  app: { installRoot: string; asar: string; version?: string; electron?: string };
  hook: { schemes: SchemeFinding[]; windows: WindowFinding[] };
  static: { lang: Lang; totalHits: number; keys: number; hits: StaticHit[] };
  hub: (HubComparison & { languageServer: string; bundle: string; bytes: number }) | { error: string };
  /** 詞庫沒有的 Hub 字串：可直接貼進詞庫補上譯文的範本 */
  todo: Record<string, string>;
}

export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanError';
  }
}

export function runScan(opts: ScanOptions = {}): ScanReport {
  const target = detectTarget('app', { customPath: opts.path });
  const asarPath = target?.files.find((f) => f.endsWith('.asar'));
  if (!target || !asarPath) throw new ScanError('找不到 Antigravity App（含 app.asar）；請以 --path 指定安裝資料夾、resources 資料夾或 app.asar');
  const archiver = opts.archiver ?? electronAsarArchiver;
  const lang = opts.lang ?? 'zh-TW';
  const localesDir = opts.localesDir ?? defaultLocalesDir();

  // 與 apply 的靜態層相同的檔案範圍（排除 node_modules、__mocks__），命中數才會一致
  const content: Record<string, string> = {};
  const js: Record<string, string> = {};
  let version: string | undefined;
  for (const e of archiver.list(asarPath)) {
    if (e.type !== 'file' || e.unpacked) continue;
    if (e.path === 'package.json') {
      try {
        version = (JSON.parse(archiver.readFile(asarPath, e.path).toString('utf8')) as { version?: string }).version;
      } catch {
        version = undefined;
      }
    } else if (isAsarContent(e.path)) {
      const text = archiver.readFile(asarPath, e.path).toString('utf8');
      content[e.path] = text;
      if (/\.(?:c|m)?js$/.test(e.path)) js[e.path] = text;
    }
  }
  const resourcesDir = path.dirname(asarPath);
  let electron: string | undefined;
  for (const dir of [target.installRoot, path.dirname(resourcesDir)]) {
    try {
      electron = fs.readFileSync(path.join(dir, 'version'), 'utf8').trim() || undefined;
      if (electron) break;
    } catch {
      /* macOS 沒有 version 檔 */
    }
  }

  const dict = loadDictionary(lang, TARGET_MODULES.app, localesDir);
  const hook = findSchemes(js);
  const stat = staticHits(content, dict);

  let hub: ScanReport['hub'];
  const todo: Record<string, string> = {};
  const ls = findLanguageServer(resourcesDir);
  if (!ls) {
    hub = { error: `找不到語言伺服器（${path.join(resourcesDir, 'bin', 'language_server*')}）` };
  } else {
    const bundle = extractHubBundle(fs.readFileSync(ls));
    if (!bundle) {
      hub = { error: `語言伺服器內找不到 Hub 前端（main*.js）：${ls}` };
    } else {
      const hubModules = ['sidebar', 'settings', 'permissions', 'chat'] as const;
      const hubKeys = hubModules.flatMap((m) => Object.keys(loadModule(localesDir, lang, m)));
      const cmp = compareHubStrings(bundle.content, Object.keys(dict), hubKeys);
      hub = { ...cmp, languageServer: ls, bundle: bundle.name, bytes: Buffer.byteLength(bundle.content) };
      for (const m of cmp.missing) todo[m.text] = '';
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    app: { installRoot: target.installRoot, asar: asarPath, version, electron },
    hook,
    static: { lang, totalHits: stat.totalHits, keys: stat.keys, hits: stat.hits },
    hub,
    todo,
  };
}

/** 終端機摘要（完整內容請用 --out 輸出 JSON） */
export function formatScanReport(r: ScanReport, limit = 15): string {
  const lines: string[] = [];
  lines.push(`Antigravity ${r.app.version ?? '?'}${r.app.electron ? `（Electron ${r.app.electron}）` : ''}`);
  lines.push(`  ${r.app.asar}`);
  lines.push('');
  const review = r.hook.schemes.filter((s) => s.needsReview);
  lines.push(`■ 掛鉤相容性：自訂協定 ${r.hook.schemes.length} 個，需確認 ${review.length} 個`);
  for (const s of r.hook.schemes) {
    const tag = s.needsReview ? '⚠ 會注入（請確認是否為介面視窗）' : '✔ 已排除';
    const src = s.sources[0];
    lines.push(`  ${tag}  ${s.scheme}:${src ? `  ← ${src.file}（${src.kind}）` : ''}`);
  }
  if (r.hook.windows.length > 0) {
    lines.push(`  建立視窗的檔案：${r.hook.windows.map((w) => `${w.file} ×${w.count}`).join('、')}`);
  }
  lines.push('');
  const suspicious = r.static.hits.filter((h) => h.contexts.some((c) => c.suspicious));
  lines.push(`■ 靜態替換（${r.static.lang}）：${r.static.keys} 個詞條、${r.static.totalHits} 處，可疑位置 ${suspicious.length} 個`);
  for (const h of suspicious.slice(0, limit)) {
    const c = h.contexts.find((x) => x.suspicious);
    lines.push(`  ⚠ ${JSON.stringify(h.key)} @ ${h.file}：${c?.snippet ?? ''}`);
  }
  lines.push('');
  if ('error' in r.hub) {
    lines.push(`■ Hub 前端：${r.hub.error}`);
  } else {
    const h = r.hub;
    lines.push(`■ Hub 前端（${h.bundle}，${(h.bytes / 1024 / 1024).toFixed(1)} MB）：介面字串 ${h.candidates} 個，詞庫已有 ${h.known} 個`);
    lines.push(`  新增候選 ${h.missing.length} 個${h.missing.length > 0 ? '（依出現次數）' : ''}`);
    for (const m of h.missing.slice(0, limit)) lines.push(`    ${JSON.stringify(m.text)} ×${m.count}`);
    lines.push(`  Hub 前端已找不到的 key ${h.stale.length} 個（可能已移除、改寫，或只用於 IDE）`);
    for (const k of h.stale.slice(0, limit)) lines.push(`    ${JSON.stringify(k)}`);
  }
  return lines.join('\n');
}
