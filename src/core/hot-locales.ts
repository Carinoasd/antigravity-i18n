import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNTIME_PACK_FILE, RUNTIME_PACK_LIMITS, normalizeRuntimePack, type ExternalPack } from '../runtime/pack.js';
import { LANGS, TARGET_MODULES, type Lang, type LocaleModule } from '../types.js';
import { atomicWrite } from './backup.js';
import { detectWslContext, mirrorHome, type WslContext } from './background.js';
import { loadRuntimeDicts, readToolVersion, validateLocales } from './locales.js';
import { buildRuntimePack } from './runtime.js';

/**
 * 外置熱詞庫（hot locales）：`antigravity-i18n update-locales`
 *
 * 把詞庫從 app.asar 抽離成工具資料目錄下的 `runtime-pack.json`，主行程掛鉤 v9 在每次 `dom-ready`
 * 讀取並合併（見 src/runtime/pack.ts）。補新詞條、修錯譯只要合併詞庫 PR 到 `main`，
 * 使用者執行一次 `update-locales`（或 `launch --update-locales` 每天自動檢查一次）即可，
 * 不需要升版、重新打包單檔執行檔、關閉 Antigravity 或重新套用 app.asar。
 *
 * - 預設來源：先以 GitHub API 取得 `main` 最新 commit 的 SHA，再從 raw.githubusercontent.com 下載
 *   **同一個 commit** 的 App 模組四語詞庫與保護詞清單（不會混到兩次提交的檔案）；取不到 SHA 時退回分支最新內容
 * - `--source`：https 網址（指向 `locales/` 目錄）或本機 `locales` 目錄（例如先試某個 PR 的詞庫）
 * - 下載後以與 CI 相同的 `validateLocales()` 規則驗證，全部通過才以 `buildRuntimePack()` 組成並原子寫入
 * - WSL：同步鏡像到 Windows 家目錄（Windows 版 Antigravity 讀那一份），沿用背景圖的鏡像機制
 * - `fetch` 可注入：單元測試一律注入假的 fetch，絕不連網
 * - 外置詞庫只影響執行期 DOM 注入層；原生選單、對話框等靜態層仍以 app.asar 內建詞庫為準
 */

export const DEFAULT_LOCALES_REPO = 'Carinoasd/antigravity-i18n';
export const DEFAULT_LOCALES_REF = 'main';
/** 外置熱詞庫只給 App 的執行期注入層使用 */
export const HOT_LOCALES_MODULES: readonly LocaleModule[] = TARGET_MODULES.app;
/** 單一詞庫檔的下載上限 */
export const MAX_LOCALE_FILE_BYTES = 2 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 6;
const SHA_RE = /^[0-9a-f]{40}$/;

export class HotLocalesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HotLocalesError';
  }
}

/** 寫入檔案的完整格式 */
export interface RuntimePackFile extends ExternalPack {
  schemaVersion: 1;
  updatedAt: string;
  source: string;
}

/** fetch 的最小介面（測試注入假實作） */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}
export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<FetchResponseLike>;

export function runtimePackPath(home: string): string {
  return path.join(home, RUNTIME_PACK_FILE);
}

// ── 讀取與狀態 ────────────────────────────────────────────

interface PackRead {
  exists: boolean;
  pack?: ExternalPack;
  error?: string;
  sha256?: string;
}

function readPackFile(file: string): PackRead {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { exists: false };
  }
  if (!st.isFile()) return { exists: true, error: '不是檔案' };
  if (st.size > RUNTIME_PACK_LIMITS.maxBytes) return { exists: true, error: '超過 8 MB' };
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    return { exists: true, error: (e as Error).message };
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  let raw: unknown;
  try {
    raw = JSON.parse(buf.toString('utf8').replace(/^﻿/, ''));
  } catch {
    return { exists: true, error: 'JSON 格式錯誤', sha256 };
  }
  const r = normalizeRuntimePack(raw);
  return typeof r === 'string' ? { exists: true, error: r, sha256 } : { exists: true, pack: r, sha256 };
}

export interface HotLocalesStatus {
  file: string;
  exists: boolean;
  /** 檔案存在但無效的原因（掛鉤會退回內建詞庫） */
  error?: string;
  entries: number;
  langs: Lang[];
  updatedAt?: string;
  source?: string;
  /** WSL：Windows 側鏡像（Windows 版 Antigravity 讀這一份） */
  mirror?: { file: string; exists: boolean; inSync: boolean };
  /** 在 WSL 中但找不到 Windows 家目錄 */
  mirrorUnavailable?: boolean;
}

export function hotLocalesStatus(home: string, wsl: WslContext | null = detectWslContext()): HotLocalesStatus {
  const file = runtimePackPath(home);
  const r = readPackFile(file);
  const st: HotLocalesStatus = {
    file,
    exists: r.exists,
    entries: r.pack?.keys.length ?? 0,
    langs: r.pack ? LANGS.filter((l) => r.pack!.langs[l] !== undefined) : [],
  };
  if (r.error) st.error = r.error;
  if (r.pack?.updatedAt) st.updatedAt = r.pack.updatedAt;
  if (r.pack?.source) st.source = r.pack.source;
  const mh = mirrorHome(wsl, home);
  if (mh) {
    const mf = runtimePackPath(mh);
    const m = readPackFile(mf);
    // 兩邊都沒有也算同步；只剩 Windows 側時 App 仍會讀到舊檔，視為未同步
    st.mirror = { file: mf, exists: m.exists, inSync: r.exists ? m.exists && m.sha256 === r.sha256 : !m.exists };
  } else if (wsl && !wsl.windowsHome) {
    st.mirrorUnavailable = true;
  }
  return st;
}

// ── 寫入與移除（含 WSL 鏡像） ─────────────────────────────

export interface WritePackResult {
  file: string;
  /** WSL 中同步寫到 Windows 家目錄的鏡像檔 */
  mirror?: string;
  warnings: string[];
}

const NO_WIN_HOME = '偵測到 WSL，但找不到 Windows 家目錄，Windows 版 Antigravity 讀不到外置詞庫；可設定 ANTIGRAVITY_I18N_WIN_HOME 指向你的 Windows 家目錄';

export function writeRuntimePack(home: string, pack: RuntimePackFile, wsl: WslContext | null = detectWslContext()): WritePackResult {
  const check = normalizeRuntimePack(pack);
  if (typeof check === 'string') throw new HotLocalesError(`外置詞庫格式不符：${check}`);
  const text = `${JSON.stringify(pack)}\n`;
  if (Buffer.byteLength(text) > RUNTIME_PACK_LIMITS.maxBytes) throw new HotLocalesError('外置詞庫超過 8 MB 上限');
  const file = runtimePackPath(home);
  atomicWrite(file, text);
  const warnings: string[] = [];
  let mirror: string | undefined;
  const mh = mirrorHome(wsl, home);
  if (mh) {
    try {
      atomicWrite(runtimePackPath(mh), text);
      mirror = runtimePackPath(mh);
    } catch (e) {
      warnings.push(`無法寫入 Windows 側的外置詞庫（${mh}）：${(e as Error).message}`);
    }
  } else if (wsl && !wsl.windowsHome) {
    warnings.push(NO_WIN_HOME);
  }
  return { file, mirror, warnings };
}

export function clearRuntimePack(home: string, wsl: WslContext | null = detectWslContext()): { removed: string[]; warnings: string[] } {
  const removed: string[] = [];
  const warnings: string[] = [];
  const files = [runtimePackPath(home)];
  const mh = mirrorHome(wsl, home);
  if (mh) files.push(runtimePackPath(mh));
  for (const f of files) {
    try {
      if (!fs.existsSync(f)) continue;
      fs.rmSync(f, { force: true });
      removed.push(f);
    } catch (e) {
      warnings.push(`無法刪除 ${f}：${(e as Error).message}`);
    }
  }
  return { removed, warnings };
}

// ── 來源解析與下載 ────────────────────────────────────────

export interface LocalesSource {
  kind: 'github' | 'url' | 'dir';
  /** 下載用的基底網址；kind 為 dir 時是本機目錄 */
  base: string;
  /** 寫進 runtime-pack.json 的來源標記（GitHub 為 github:<repo>@<commit SHA>） */
  label: string;
  /** GitHub 來源是否已固定在單一 commit */
  pinned: boolean;
  warnings: string[];
}

interface SourceDeps {
  fetch?: FetchLike;
  signal?: AbortSignal;
  repo?: string;
  ref?: string;
  userAgent: string;
}

/** 解析 `--source`：https 網址、本機目錄，或預設的 GitHub 分支（固定到最新 commit SHA） */
export async function resolveLocalesSource(source: string | undefined, deps: SourceDeps): Promise<LocalesSource> {
  const s = source?.trim() ?? '';
  if (s !== '') {
    if (/^https:\/\//i.test(s)) {
      const base = s.replace(/\/+$/, '');
      return { kind: 'url', base, label: base, pinned: false, warnings: [] };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw new HotLocalesError(`--source 只接受 https 網址或本機目錄：${s}`);
    const dir = path.resolve(s);
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HotLocalesError(`找不到詞庫目錄：${dir}`);
    return { kind: 'dir', base: dir, label: `dir:${dir}`, pinned: false, warnings: [] };
  }
  const repo = deps.repo ?? DEFAULT_LOCALES_REPO;
  const ref = deps.ref ?? DEFAULT_LOCALES_REF;
  if (!deps.fetch) throw new HotLocalesError('目前的 Node.js 沒有內建 fetch，請改用 Node.js 20 以上或單檔執行檔');
  const warnings: string[] = [];
  let sha: string | null = null;
  try {
    const res = await deps.fetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`, {
      headers: { Accept: 'application/vnd.github.sha', 'User-Agent': deps.userAgent },
      signal: deps.signal,
    });
    const text = (await res.text()).trim();
    if (res.ok && SHA_RE.test(text)) sha = text;
    else warnings.push(`無法取得 ${repo}@${ref} 的最新 commit（HTTP ${res.status}），改用分支目前的內容`);
  } catch (e) {
    if (deps.signal?.aborted) throw new HotLocalesError('連線逾時，未更新外置詞庫');
    warnings.push(`無法取得 ${repo}@${ref} 的最新 commit（${(e as Error).message}），改用分支目前的內容`);
  }
  const at = sha ?? ref;
  return { kind: 'github', base: `https://raw.githubusercontent.com/${repo}/${at}/locales`, label: `github:${repo}@${at}`, pinned: sha !== null, warnings };
}

/** 下載 App 模組的四語詞庫與保護詞清單到暫存目錄（同時最多 6 個連線） */
async function downloadLocales(base: string, fetchFn: FetchLike, signal: AbortSignal | undefined, userAgent: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agi18n-locales-'));
  const files = ['protected-terms.json', ...LANGS.flatMap((l) => HOT_LOCALES_MODULES.map((m) => `${l}/${m}.json`))];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const rel = files[next++]!;
      const url = `${base}/${rel}`;
      let res: FetchResponseLike;
      try {
        res = await fetchFn(url, { headers: { 'User-Agent': userAgent }, signal });
      } catch (e) {
        throw new HotLocalesError(signal?.aborted ? '連線逾時，未更新外置詞庫' : `無法下載 ${url}：${(e as Error).message}`);
      }
      if (!res.ok) throw new HotLocalesError(`下載失敗（HTTP ${res.status}）：${url}`);
      const declared = Number(res.headers?.get('content-length') ?? NaN);
      if (Number.isFinite(declared) && declared > MAX_LOCALE_FILE_BYTES) throw new HotLocalesError(`檔案超過 2 MB：${url}`);
      const text = await res.text();
      if (Buffer.byteLength(text) > MAX_LOCALE_FILE_BYTES) throw new HotLocalesError(`檔案超過 2 MB：${url}`);
      const dest = path.join(dir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, () => worker()));
    return dir;
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** 與內建詞庫比較：新增的 key 數、任一語系譯文不同的 key 數 */
export function diffPacks(next: ExternalPack, base: ExternalPack): { added: number; changed: number } {
  const index = new Map(base.keys.map((k, i) => [k, i] as const));
  let added = 0;
  let changed = 0;
  next.keys.forEach((k, i) => {
    const j = index.get(k);
    if (j === undefined) {
      added++;
      return;
    }
    if (Object.keys(next.langs).some((l) => (next.langs[l]?.[i] ?? null) !== (base.langs[l]?.[j] ?? null))) changed++;
  });
  return { added, changed };
}

// ── 整體流程 ──────────────────────────────────────────────

export interface UpdateLocalesOptions {
  /** https 網址（指向 locales/ 目錄）或本機目錄；未指定時為 GitHub main 最新 commit */
  source?: string;
  fetch?: FetchLike;
  /** 整體逾時（毫秒），預設 30 秒；launch 自動更新使用 3 秒 */
  timeoutMs?: number;
  /** undefined：自動偵測；null：非 WSL */
  wsl?: WslContext | null;
  now?: Date;
  /** 目前外置詞庫的來源：解析出相同的 commit 時略過下載（launch 自動更新用） */
  skipIfSource?: string;
  repo?: string;
  ref?: string;
  /** 用來比較差異的內建詞庫目錄（預設為套件內建 locales/） */
  builtinDir?: string;
}

export interface UpdateLocalesResult {
  status: 'updated' | 'up-to-date';
  source: string;
  entries: number;
  langs: Lang[];
  /** 相較內建詞庫新增與修正的條數 */
  added: number;
  changed: number;
  builtin: number;
  write?: WritePackResult;
  warnings: string[];
}

export async function updateLocales(home: string, opts: UpdateLocalesOptions = {}): Promise<UpdateLocalesResult> {
  const fetchFn = opts.fetch ?? (typeof globalThis.fetch === 'function' ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike) : undefined);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const userAgent = `antigravity-i18n/${readToolVersion()}`;
  const src = await resolveLocalesSource(opts.source, { fetch: fetchFn, signal, repo: opts.repo, ref: opts.ref, userAgent });
  const wsl = opts.wsl === undefined ? detectWslContext() : opts.wsl;

  if (opts.skipIfSource && src.pinned && src.label === opts.skipIfSource) {
    const st = hotLocalesStatus(home, wsl);
    if (st.exists && !st.error) {
      return { status: 'up-to-date', source: src.label, entries: st.entries, langs: st.langs, added: 0, changed: 0, builtin: 0, warnings: src.warnings };
    }
  }

  let tmp: string | null = null;
  try {
    let dir = src.base;
    if (src.kind !== 'dir') {
      if (!fetchFn) throw new HotLocalesError('目前的 Node.js 沒有內建 fetch，請改用 Node.js 20 以上或單檔執行檔');
      tmp = await downloadLocales(src.base, fetchFn, signal, userAgent);
      dir = tmp;
    }
    const report = validateLocales(dir, { modules: HOT_LOCALES_MODULES });
    if (!report.ok) {
      const errors = report.issues.filter((i) => i.level === 'error');
      const lines = errors.slice(0, 5).map((i) => `${i.file}${i.key ? `「${i.key}」` : ''}：${i.message}`);
      throw new HotLocalesError(`詞庫驗證失敗（${errors.length} 個錯誤），未更新外置詞庫：\n  ${lines.join('\n  ')}`);
    }
    const built = buildRuntimePack(loadRuntimeDicts(HOT_LOCALES_MODULES, dir));
    const pack: RuntimePackFile = {
      schemaVersion: 1,
      updatedAt: (opts.now ?? new Date()).toISOString(),
      source: src.label.slice(0, 500),
      keys: built.keys,
      langs: built.langs,
    };
    const builtin = buildRuntimePack(loadRuntimeDicts(HOT_LOCALES_MODULES, opts.builtinDir));
    const diff = diffPacks(pack, builtin);
    const write = writeRuntimePack(home, pack, wsl);
    return {
      status: 'updated',
      source: pack.source,
      entries: pack.keys.length,
      langs: LANGS.filter((l) => pack.langs[l] !== undefined),
      added: diff.added,
      changed: diff.changed,
      builtin: builtin.keys.length,
      write,
      warnings: [...src.warnings, ...write.warnings],
    };
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
