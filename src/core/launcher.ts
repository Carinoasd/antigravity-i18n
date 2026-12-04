import { execFile, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findWslWindowsTool } from '../config/paths.js';
import type { ApplyLang, DetectedTarget, Dictionary, Manifest } from '../types.js';
import type { AsarArchiver } from './asar.js';
import { listManifests, manifestPathFor, readManifest, sha256File } from './backup.js';
import { wslToWindowsPath } from './background.js';
import { FileLockError, formatFsError } from './errors.js';
import { hotLocalesStatus, updateLocales, type UpdateLocalesResult } from './hot-locales.js';
import { applyTarget, type ApplyResult } from './patcher.js';
import { HOOK_VERSION, type RuntimeDicts } from './runtime.js';

/**
 * 智慧啟動器：`antigravity-i18n launch`。
 *
 * 解決 Antigravity 自動更新覆蓋 `app.asar` 的問題，但**不常駐任何背景行程**：
 * 只在使用者透過捷徑啟動 Antigravity 的那一刻檢查一次，必要時重新套用，
 * 接著以 detached 方式啟動 Antigravity 並立即結束自身行程。
 *
 * 1. 讀取 manifest（readManifest），比對目前 `app.asar` 的 SHA-256 與 `patchedSha256`
 *    - 為了毫秒級跳過，以 `launch-state.json` 快取「大小＋修改時間＋inode → SHA-256」，
 *      只有檔案的 stat 改變時才重新計算雜湊
 * 2. SHA-256 不同（官方剛自動更新）、掛鉤版本過舊或指定了不同語系 → 重新 `applyTarget`
 *    （以新版檔案為原始檔重新備份後套用）
 * 3. 遇到 FileLockError（Antigravity 已在執行中）不中斷，只提示並略過本次重套用；
 *    加上 `--restart` 時改為先優雅地結束執行中的 Antigravity（逾時才強制結束），等待解鎖後重新套用
 * 4. 以平台對應的方式啟動 Antigravity（spawn 可注入，方便單元測試）
 *
 * `--update-locales`：啟動前更新外置熱詞庫（每天最多一次、逾時 3 秒，失敗不影響啟動）。
 * 兩者都只在啟動當下執行一次，不常駐任何背景行程。
 */

export const LAUNCH_STATE_FILE = 'launch-state.json';

// ── 平台啟動指令（純函式） ─────────────────────────────────

export interface LaunchCommand {
  cmd: string;
  args: string[];
  /** 子行程的工作目錄（WSL 呼叫 cmd.exe 時切到 /mnt/c，避免 UNC 路徑警告） */
  cwd?: string;
  /** 給使用者看的說明 */
  display: string;
  /**
   * 啟動指令本身是短命包裝程式（WSL `cmd.exe /d /c start`、macOS `open -a`）時設為 true：
   * 等待包裝程式結束（數十至兩百毫秒，已把 GUI App 獨立拉起）再離開，
   * 避免 WSL 桌面捷徑中 `wsl.exe` 在 `node` 瞬間結束時拆掉 `WSL_INTEROP` socket、
   * 導致 Windows 端還沒來得及啟動 `cmd.exe` 就被中斷。
   */
  waitForExit?: boolean;
}

export interface LaunchEnv {
  platform: NodeJS.Platform;
  /** 是否在 WSL 中執行 */
  wsl: boolean;
  exists: (p: string) => boolean;
}

export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchError';
  }
}

const WINDOWS_EXE_NAMES = ['Antigravity.exe', 'Antigravity App.exe'];
const LINUX_EXE_NAMES = ['antigravity', 'Antigravity', 'antigravity-app'];
/** cmd.exe 會解讀的特殊字元：WSL 經 cmd.exe 啟動時一律拒絕，避免指令注入 */
const CMD_META_RE = /["&|<>^%!\r\n]/;

/**
 * 安裝根目錄的候選位置：以 `--path` 指向 `app.asar` 時 installRoot 會是 `resources/`，
 * 執行檔在上一層。
 */
function rootCandidates(installRoot: string, lib: path.PlatformPath): string[] {
  const out = [installRoot];
  if (lib.basename(installRoot).toLowerCase() === 'resources') out.push(lib.dirname(installRoot));
  return out;
}

/** 找出 Windows 版 Antigravity 的執行檔；找不到時回傳 `<installRoot>\Antigravity.exe` 與 found=false */
export function findWindowsExe(installRoot: string, exists: (p: string) => boolean, lib: path.PlatformPath = path.win32): { exe: string; found: boolean } {
  for (const root of rootCandidates(installRoot, lib)) {
    for (const name of WINDOWS_EXE_NAMES) {
      const exe = lib.join(root, name);
      if (exists(exe)) return { exe, found: true };
    }
  }
  return { exe: lib.join(installRoot, WINDOWS_EXE_NAMES[0]!), found: false };
}

/** WSL 的 Windows 系統磁碟路徑（/mnt/<drive>/...） */
export function isWslWindowsPath(p: string): boolean {
  return /^\/mnt\/[a-zA-Z](?:\/|$)/.test(p);
}

/** 依平台產生啟動 Antigravity 的指令 */
export function launchCommandFor(installRoot: string, env: LaunchEnv): LaunchCommand {
  if (env.platform === 'win32') {
    const { exe, found } = findWindowsExe(installRoot, env.exists);
    if (!found) throw new LaunchError(`找不到 Antigravity 執行檔：${exe}`);
    return { cmd: exe, args: [], display: exe };
  }
  if (env.platform === 'darwin') {
    return { cmd: 'open', args: ['-a', installRoot], display: `open -a "${installRoot}"`, waitForExit: true };
  }
  if (env.platform === 'linux' && env.wsl && isWslWindowsPath(installRoot)) {
    // WSL + Windows 側安裝：轉成 Windows 路徑，交給 cmd.exe 的 start 啟動（脫離 WSL 工作階段）
    const { exe, found } = findWindowsExe(installRoot, env.exists, path.posix);
    if (!found) throw new LaunchError(`找不到 Windows 側的 Antigravity 執行檔：${exe}`);
    const winExe = wslToWindowsPath(exe);
    if (!winExe) throw new LaunchError(`無法把 ${exe} 轉換為 Windows 路徑`);
    if (CMD_META_RE.test(winExe)) throw new LaunchError(`Antigravity 的安裝路徑含有 cmd.exe 特殊字元，無法安全啟動：${winExe}`);
    // 依序在各磁碟尋找 cmd.exe（不假設 Windows 裝在 C 槽）；找不到時交給 PATH
    const tool = findWslWindowsTool('cmd.exe', env.exists);
    return {
      cmd: tool ? tool.path : 'cmd.exe',
      args: ['/d', '/c', 'start', '', winExe],
      cwd: tool ? tool.drive : undefined,
      display: `cmd.exe /c start "" "${winExe}"`,
      waitForExit: true,
    };
  }
  for (const root of rootCandidates(installRoot, path.posix)) {
    for (const name of LINUX_EXE_NAMES) {
      const exe = path.posix.join(root, name);
      if (env.exists(exe)) return { cmd: exe, args: [], display: exe };
    }
  }
  throw new LaunchError(`在 ${installRoot} 下找不到 antigravity 執行檔`);
}

// ── 啟動子行程（spawn 可注入） ───────────────────────────

export interface ChildLike {
  once(event: 'spawn', fn: () => void): unknown;
  once(event: 'exit', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', fn: (e: Error) => void): unknown;
  unref(): void;
}

export interface SpawnOptionsLike {
  detached: boolean;
  stdio: 'ignore';
  cwd?: string;
  windowsHide?: boolean;
}

export type Spawn = (cmd: string, args: string[], opts: SpawnOptionsLike) => ChildLike;

export const defaultSpawn: Spawn = (cmd, args, opts) => nodeSpawn(cmd, args, opts);

/**
 * 啟動 Antigravity：
 * - 直接執行本體（Windows / Linux）：以 detached + `unref()` 啟動，收到 `spawn` 即結束。
 * - 短命包裝程式（WSL `cmd.exe /d /c start`、macOS `open -a`）：等待包裝程式退出（`exit`），
 *   確保 GUI App 確實已經交給作業系統啟動，再結束本工具（特別防止 WSL 提前拆掉 interop socket）。
 */
export function spawnDetached(c: LaunchCommand, spawn: Spawn = defaultSpawn): Promise<void> {
  return new Promise((resolve, reject) => {
    const wait = c.waitForExit === true;
    let child: ChildLike;
    try {
      child = spawn(c.cmd, c.args, {
        detached: !wait,
        stdio: 'ignore',
        ...(c.cwd ? { cwd: c.cwd } : {}),
        windowsHide: wait,
      });
    } catch (e) {
      reject(e);
      return;
    }
    let done = false;
    const finish = (err?: unknown): void => {
      if (done) return;
      done = true;
      if (err !== undefined) reject(err);
      else resolve();
    };
    if (wait) {
      child.once('exit', (code, signal) => {
        if (code === 0) finish();
        else finish(new LaunchError(`啟動 Antigravity 失敗（${c.display || c.cmd} 結束狀態：${code ?? signal ?? 'unknown'}）`));
      });
    } else {
      child.once('spawn', () => {
        child.unref();
        finish();
      });
    }
    child.once('error', (e) => finish(e));
  });
}

// ── 檢查是否需要重新套用 ──────────────────────────────────

interface StatStamp {
  size: number;
  mtimeMs: number;
  ino: number;
}

interface LaunchState {
  /** asar 路徑 → stat 與 SHA-256 */
  hashes: Record<string, StatStamp & { sha256: string }>;
  /** launch --update-locales 上次檢查外置熱詞庫的時間（ISO 8601） */
  localesCheckedAt?: string;
}

function readLaunchState(toolHome: string): LaunchState {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(toolHome, LAUNCH_STATE_FILE), 'utf8')) as Partial<LaunchState>;
    if (v && typeof v === 'object' && v.hashes && typeof v.hashes === 'object') {
      const state: LaunchState = { hashes: v.hashes };
      if (typeof v.localesCheckedAt === 'string') state.localesCheckedAt = v.localesCheckedAt;
      return state;
    }
  } catch {
    /* 沒有或損毀的快取一律重新計算 */
  }
  return { hashes: {} };
}

function writeLaunchState(toolHome: string, state: LaunchState): void {
  try {
    fs.mkdirSync(toolHome, { recursive: true });
    const file = path.join(toolHome, LAUNCH_STATE_FILE);
    const tmp = `${file}.agi18n-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    /* 快取寫入失敗只影響下次速度 */
  }
}

/**
 * 取得檔案 SHA-256：stat（大小、修改時間、inode）與快取相同時直接使用快取，
 * 否則重新計算並更新快取。回傳值中的 cached 表示是否命中快取。
 */
export async function cachedSha256(file: string, toolHome: string): Promise<{ sha256: string; cached: boolean }> {
  const st = fs.statSync(file);
  const stamp: StatStamp = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  const state = readLaunchState(toolHome);
  const hit = state.hashes[file];
  if (hit && hit.size === stamp.size && hit.mtimeMs === stamp.mtimeMs && hit.ino === stamp.ino && typeof hit.sha256 === 'string') {
    return { sha256: hit.sha256, cached: true };
  }
  const sha256 = await sha256File(file);
  state.hashes[file] = { ...stamp, sha256 };
  writeLaunchState(toolHome, state);
  return { sha256, cached: false };
}

/** 記住剛寫入檔案的 SHA-256（已由 patcher 計算過），避免下次啟動重新計算 */
export function rememberSha256(file: string, sha256: string, toolHome: string): void {
  try {
    const st = fs.statSync(file);
    const state = readLaunchState(toolHome);
    state.hashes[file] = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256 };
    writeLaunchState(toolHome, state);
  } catch {
    /* 只影響下次速度 */
  }
}

export type ReapplyReason = 'updated' | 'old-hook' | 'lang-changed';

export interface ReapplyCheck {
  needed: boolean;
  reasons: ReapplyReason[];
  /** 重新套用時使用的語系（--lang 優先，否則沿用 manifest） */
  lang: ApplyLang;
}

/** 純函式：依 manifest 與目前 asar 的 SHA-256 判斷是否需要重新套用 */
export function checkReapply(manifest: Manifest, asarPath: string, currentSha256: string, langOverride?: ApplyLang): ReapplyCheck {
  const reasons: ReapplyReason[] = [];
  const mf = manifest.files.find((f) => f.path === asarPath) ?? manifest.files.find((f) => f.role === 'content');
  if (!mf || mf.patchedSha256 !== currentSha256) reasons.push('updated');
  // --no-runtime 套用的 manifest 沒有掛鉤，不視為舊版掛鉤
  if (manifest.runtime && (manifest.runtime.hookVersion ?? 1) < HOOK_VERSION) reasons.push('old-hook');
  if (langOverride !== undefined && langOverride !== manifest.lang) reasons.push('lang-changed');
  return { needed: reasons.length > 0, reasons, lang: langOverride ?? manifest.lang };
}

// ── 結束執行中的 Antigravity（launch --restart） ───────────────

export interface ProcessRunResult {
  /** 結束狀態碼；無法執行（例如找不到指令）時為 null */
  status: number | null;
  stdout: string;
}

/** 執行外部指令並取得結果（可注入：測試一律使用假實作，絕不可真的結束本機程式） */
export type ProcessRunner = (cmd: string, args: string[]) => Promise<ProcessRunResult>;

export const defaultProcessRunner: ProcessRunner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 15_000, windowsHide: true }, (err, stdout) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve({ status: err ? (typeof code === 'number' ? code : null) : 0, stdout: typeof stdout === 'string' ? stdout : '' });
    });
  });

export interface StopResult {
  /** 是否已全部結束 */
  stopped: boolean;
  /** 是否動用了強制結束 */
  forced: boolean;
}

export interface AppProcess {
  /** 比對用的行程／App 名稱（取自實際偵測到的執行檔或 .app，不寫死） */
  name: string;
  isRunning(): Promise<boolean>;
  /** 先正常結束，逾時仍在執行才強制結束 */
  stop(): Promise<StopResult>;
}

export interface ProcessControlOptions {
  run: ProcessRunner;
  sleep: (ms: number) => Promise<void>;
  /** 正常結束的等待時間（預設 10 秒） */
  gracefulMs?: number;
  /** 強制結束後的等待時間（預設 5 秒） */
  forceMs?: number;
  /** 輪詢間隔（預設 500 毫秒） */
  pollMs?: number;
}

/** 行程名稱只允許安全字元（會出現在指令參數中） */
const SAFE_PROCESS_NAME_RE = /^[A-Za-z0-9 ._()-]{1,64}$/;

/**
 * 依平台與安裝位置產生「偵測／結束 Antigravity」的操作；不支援或找不到執行檔時回傳 null。
 * - Windows／WSL（Windows 側安裝）：tasklist／taskkill（WSL 依序在各磁碟尋找 System32，不假設 C 槽）
 * - macOS：pgrep 偵測；osascript 請 App 自行結束（名稱以參數傳入，不拼接進腳本），逾時才 pkill
 * - Linux：pgrep 偵測；pkill -TERM，逾時才 pkill -KILL
 */
export function appProcessFor(installRoot: string, env: LaunchEnv, o: ProcessControlOptions): AppProcess | null {
  const poll = o.pollMs ?? 500;
  const build = (name: string, isRunning: () => Promise<boolean>, graceful: () => Promise<unknown>, force: () => Promise<unknown>): AppProcess => {
    const waitGone = async (ms: number): Promise<boolean> => {
      for (let i = 0, n = Math.max(1, Math.ceil(ms / poll)); i < n; i++) {
        if (!(await isRunning())) return true;
        await o.sleep(poll);
      }
      return !(await isRunning());
    };
    return {
      name,
      isRunning,
      stop: async () => {
        if (!(await isRunning())) return { stopped: true, forced: false };
        await graceful();
        if (await waitGone(o.gracefulMs ?? 10_000)) return { stopped: true, forced: false };
        await force();
        return { stopped: await waitGone(o.forceMs ?? 5_000), forced: true };
      },
    };
  };

  if (env.platform === 'win32' || (env.platform === 'linux' && env.wsl && isWslWindowsPath(installRoot))) {
    const lib = env.platform === 'win32' ? path.win32 : path.posix;
    const { exe, found } = findWindowsExe(installRoot, env.exists, lib);
    const name = lib.basename(exe);
    if (!found || !SAFE_PROCESS_NAME_RE.test(name)) return null;
    const tool = (t: string): string => (env.platform === 'win32' ? t : (findWslWindowsTool(t, env.exists)?.path ?? t));
    const tasklist = tool('tasklist.exe');
    const taskkill = tool('taskkill.exe');
    const isRunning = async (): Promise<boolean> => {
      const r = await o.run(tasklist, ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH']);
      return r.status === 0 && r.stdout.toLowerCase().includes(`"${name.toLowerCase()}"`);
    };
    return build(name, isRunning, () => o.run(taskkill, ['/IM', name, '/T']), () => o.run(taskkill, ['/IM', name, '/T', '/F']));
  }
  if (env.platform === 'darwin') {
    const name = path.posix.basename(installRoot).replace(/\.app$/i, '');
    if (!SAFE_PROCESS_NAME_RE.test(name)) return null;
    const isRunning = async (): Promise<boolean> => (await o.run('pgrep', ['-x', name])).status === 0;
    const quit = (): Promise<unknown> => o.run('osascript', ['-e', 'on run argv', '-e', 'tell application (item 1 of argv) to quit', '-e', 'end run', name]);
    const force = async (): Promise<void> => {
      await o.run('pkill', ['-x', name]);
      await o.sleep(poll);
      if (await isRunning()) await o.run('pkill', ['-9', '-x', name]);
    };
    return build(name, isRunning, quit, force);
  }
  if (env.platform === 'linux') {
    for (const root of rootCandidates(installRoot, path.posix)) {
      for (const exeName of LINUX_EXE_NAMES) {
        if (!env.exists(path.posix.join(root, exeName))) continue;
        // pgrep／pkill -x 比對的是行程名稱（Linux 最多 15 個字元）
        const name = exeName.slice(0, 15);
        const isRunning = async (): Promise<boolean> => (await o.run('pgrep', ['-x', name])).status === 0;
        return build(name, isRunning, () => o.run('pkill', ['-TERM', '-x', name]), () => o.run('pkill', ['-KILL', '-x', name]));
      }
    }
  }
  return null;
}

/** 檔案仍被鎖定時每隔一段時間重試（每次重試都是完整的重新套用，所以間隔至少 1 秒） */
async function retryWhileLocked<T>(fn: () => Promise<T>, totalMs: number, pollMs: number, sleep: (ms: number) => Promise<void>): Promise<T> {
  const interval = Math.max(pollMs, 1000);
  let last: unknown = new Error('檔案仍被鎖定');
  for (let i = 0, n = Math.max(1, Math.ceil(totalMs / interval)); i < n; i++) {
    await sleep(interval);
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof FileLockError)) throw e;
      last = e;
    }
  }
  throw last;
}

// ── 啟動時更新外置熱詞庫（launch --update-locales） ─────────────

/** 每天最多檢查一次 */
export const LOCALES_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 整體逾時：網路不好時最多讓啟動多等 3 秒 */
export const LOCALES_TIMEOUT_MS = 3000;

export interface LaunchLocalesResult {
  /** skipped：距離上次檢查未滿 24 小時 */
  status: 'updated' | 'up-to-date' | 'skipped' | 'failed';
  entries?: number;
  source?: string;
  error?: string;
}

async function autoUpdateLocales(deps: LaunchDeps): Promise<LaunchLocalesResult> {
  const now = (deps.now ?? (() => new Date()))();
  const state = readLaunchState(deps.toolHome);
  const last = state.localesCheckedAt ? Date.parse(state.localesCheckedAt) : NaN;
  const elapsed = now.getTime() - last;
  if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < LOCALES_CHECK_INTERVAL_MS) return { status: 'skipped' };
  // 先記下檢查時間：離線時也不會每次啟動都等到逾時
  state.localesCheckedAt = now.toISOString();
  writeLaunchState(deps.toolHome, state);
  try {
    // 只需要目前外置詞庫的來源（相同 commit 時略過下載），不必偵測 Windows 側鏡像
    const current = hotLocalesStatus(deps.toolHome, null);
    const skip = current.exists && !current.error ? current.source : undefined;
    const update = deps.updateLocales ?? ((s) => updateLocales(deps.toolHome, { timeoutMs: LOCALES_TIMEOUT_MS, skipIfSource: s }));
    const r = await update(skip);
    return { status: r.status, entries: r.entries, source: r.source };
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

// ── 整體流程 ──────────────────────────────────────────────

export interface LaunchOptions {
  lang?: ApplyLang;
  /** --path：手動指定 App 安裝路徑 */
  path?: string;
  /** false：只啟動，不檢查、不重新套用（--no-reapply） */
  reapply?: boolean;
  /** --restart：需要重新套用而 Antigravity 正在執行時，先結束它、等待解鎖後重新套用（預設關閉） */
  restart?: boolean;
  /** --update-locales：啟動前更新外置熱詞庫（每天最多一次、逾時 3 秒，失敗不影響啟動） */
  updateLocales?: boolean;
}

export interface LaunchDeps {
  toolHome: string;
  toolVersion: string;
  detect: (customPath?: string) => DetectedTarget | null;
  loadDict: (lang: Exclude<ApplyLang, 'none'>) => Dictionary;
  /** 打包進多語系 runtime 的四語詞庫（未提供時 runtime 只含重新套用的語系） */
  loadRuntimeDicts?: () => RuntimeDicts;
  env: LaunchEnv;
  spawn?: Spawn;
  archiver?: AsarArchiver;
  /** 測試用：取代 applyTarget */
  apply?: typeof applyTarget;
  /** --restart 用的指令執行器（測試注入假實作，絕不可真的結束本機程式） */
  run?: ProcessRunner;
  /** 等待用（測試注入立即完成的版本） */
  sleep?: (ms: number) => Promise<void>;
  /** --restart 的等待時間：正常結束、強制結束、等待解鎖與輪詢間隔（毫秒） */
  restartTimeouts?: { gracefulMs?: number; forceMs?: number; unlockMs?: number; pollMs?: number };
  /** --update-locales 用：更新外置熱詞庫（測試注入假實作，絕不連網） */
  updateLocales?: (skipIfSource: string | undefined) => Promise<Pick<UpdateLocalesResult, 'status' | 'entries' | 'source'>>;
  now?: () => Date;
}

export type LaunchReapplyStatus =
  /** 已是最新修補狀態，直接啟動 */
  | 'up-to-date'
  /** 偵測到更新或舊版掛鉤，已重新套用 */
  | 'reapplied'
  /** Antigravity 執行中，檔案被鎖定，略過本次重套用 */
  | 'locked'
  /** 重新套用失敗（仍會啟動） */
  | 'failed'
  /** 尚未套用過（沒有 manifest） */
  | 'not-applied'
  /** --no-reapply */
  | 'disabled';

export interface LaunchResult {
  installRoot: string;
  status: LaunchReapplyStatus;
  reasons: ReapplyReason[];
  lang?: ApplyLang;
  /** asar SHA-256 是否命中 stat 快取（毫秒級跳過） */
  cached?: boolean;
  apply?: ApplyResult;
  error?: string;
  /** FileLockError 的處理步驟 */
  steps?: string[];
  /** --restart：結束執行中 Antigravity 的結果（沒有需要結束的程式時不設定） */
  restart?: StopResult;
  /** --update-locales 的結果 */
  locales?: LaunchLocalesResult;
  command: LaunchCommand;
  launched: boolean;
}

/** 找出 App：先依 --path / 自動偵測，偵測不到時改用先前套用紀錄（例如以 --path 套用過）的安裝路徑 */
export function resolveLaunchTarget(deps: Pick<LaunchDeps, 'detect' | 'toolHome'>, customPath?: string): DetectedTarget | null {
  const t = deps.detect(customPath);
  if (t || customPath) return t;
  for (const { manifest } of listManifests(deps.toolHome, 'app')) {
    const fromManifest = deps.detect(manifest.installRoot);
    if (fromManifest) return fromManifest;
  }
  return null;
}

export async function smartLaunch(opts: LaunchOptions, deps: LaunchDeps): Promise<LaunchResult> {
  const target = resolveLaunchTarget(deps, opts.path);
  if (!target) throw new LaunchError('找不到 Antigravity App 的安裝位置，請以 --path 手動指定');
  // 先確認能啟動，再決定要不要修補（找不到執行檔時不做任何寫入）
  const command = launchCommandFor(target.installRoot, deps.env);
  const result: LaunchResult = { installRoot: target.installRoot, status: 'disabled', reasons: [], command, launched: false };

  if (opts.updateLocales) result.locales = await autoUpdateLocales(deps);

  if (opts.reapply !== false) {
    const manifest = readManifest(manifestPathFor(deps.toolHome, target));
    const asarPath = target.files[0];
    if (!manifest || !asarPath) {
      result.status = 'not-applied';
      result.lang = opts.lang;
    } else {
      const { sha256, cached } = await cachedSha256(asarPath, deps.toolHome);
      result.cached = cached;
      const check = checkReapply(manifest, asarPath, sha256, opts.lang);
      result.reasons = check.reasons;
      result.lang = check.lang;
      if (!check.needed) {
        result.status = 'up-to-date';
      } else {
        try {
          const lang = check.lang;
          const attempt = (): Promise<ApplyResult> =>
            (deps.apply ?? applyTarget)(target, {
              lang,
              dict: lang === 'none' ? {} : deps.loadDict(lang),
              toolHome: deps.toolHome,
              force: true,
              toolVersion: deps.toolVersion,
              // 沿用上次的選擇：以 --no-runtime / --no-panel 套用過的維持相同模式
              runtime: lang === 'none' || manifest.runtime !== undefined,
              panel: lang === 'none' || manifest.runtime?.panel !== false,
              runtimeDicts: lang !== 'none' && manifest.runtime !== undefined ? deps.loadRuntimeDicts?.() : undefined,
              archiver: deps.archiver,
            });
          const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
          const timeouts = deps.restartTimeouts ?? {};
          // --restart：只有在需要重新套用時才會結束 Antigravity
          const proc = opts.restart
            ? appProcessFor(target.installRoot, deps.env, { run: deps.run ?? defaultProcessRunner, sleep, gracefulMs: timeouts.gracefulMs, forceMs: timeouts.forceMs, pollMs: timeouts.pollMs })
            : null;
          if (proc && (await proc.isRunning())) result.restart = await proc.stop();
          let r: ApplyResult;
          try {
            r = await attempt();
          } catch (e) {
            if (!(e instanceof FileLockError) || !proc) throw e;
            // 仍被鎖定（例如更新程式又把 Antigravity 拉起來，或檔案尚未釋放）：仍在執行就再結束一次，並等待解鎖後重試
            if (await proc.isRunning()) result.restart = await proc.stop();
            r = await retryWhileLocked(attempt, timeouts.unlockMs ?? 15_000, timeouts.pollMs ?? 500, sleep);
          }
          result.apply = r;
          result.status = r.status === 'applied' || r.status === 'already-applied' ? 'reapplied' : 'failed';
          if (result.status === 'failed') result.error = r.warnings.join('；') || `重新套用結果：${r.status}`;
          if (r.status === 'applied') {
            // 新版 asar 的雜湊（patcher 已計算並寫進 manifest）直接記進快取，下次啟動即可毫秒級跳過
            const patched = readManifest(r.manifestPath)?.files.find((f) => f.path === asarPath)?.patchedSha256;
            if (patched) rememberSha256(asarPath, patched, deps.toolHome);
          }
        } catch (e) {
          if (e instanceof FileLockError) {
            result.status = 'locked';
            result.error = e.message;
            result.steps = e.steps;
          } else {
            result.status = 'failed';
            result.error = formatFsError(e);
          }
        }
      }
    }
  }

  await spawnDetached(command, deps.spawn);
  result.launched = true;
  return result;
}
