import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateLocalesCommand } from '../src/commands/update-locales.js';
import type { WslContext } from '../src/core/background.js';
import {
  HOT_LOCALES_MODULES,
  HotLocalesError,
  clearRuntimePack,
  diffPacks,
  hotLocalesStatus,
  runtimePackPath,
  updateLocales,
  writeRuntimePack,
  type FetchLike,
  type RuntimePackFile,
} from '../src/core/hot-locales.js';
import { defaultLocalesDir, loadRuntimeDicts } from '../src/core/locales.js';
import { buildRuntimePack } from '../src/core/runtime.js';
import { LANGS } from '../src/types.js';
import { rm, tmpDir } from './helpers.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const REPO = 'Carinoasd/antigravity-i18n';
const API = `https://api.github.com/repos/${REPO}/commits/main`;
const RAW = `https://raw.githubusercontent.com/${REPO}/`;

interface FakeOpts {
  /** null：API 回應失敗（例如超過速率限制） */
  sha?: string | null;
  calls?: string[];
  /** 指定檔案回傳的 HTTP 狀態 */
  statusFor?: Record<string, number>;
  /** 指定檔案宣告的 content-length */
  lengthFor?: Record<string, number>;
}

/** 假的 fetch：以本機的詞庫目錄回應 GitHub API 與 raw 網址，絕不連網 */
function fakeFetch(localesDir: string, o: FakeOpts = {}): FetchLike {
  return async (url) => {
    o.calls?.push(url);
    if (url === API) {
      if (o.sha === null) return { ok: false, status: 403, text: async () => 'rate limited' };
      return { ok: true, status: 200, text: async () => `${o.sha ?? SHA}\n` };
    }
    if (!url.startsWith(RAW)) return { ok: false, status: 404, text: async () => '' };
    const rel = url.slice(RAW.length).split('/').slice(2).join('/');
    const status = o.statusFor?.[rel];
    if (status) return { ok: false, status, text: async () => '' };
    const file = path.join(localesDir, ...rel.split('/'));
    if (!fs.existsSync(file)) return { ok: false, status: 404, text: async () => '' };
    const length = o.lengthFor?.[rel];
    return {
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-length' && length !== undefined ? String(length) : null) },
      text: async () => fs.readFileSync(file, 'utf8'),
    };
  };
}

const offline: FetchLike = () => Promise.reject(new Error('測試不可連網'));

let dir: string;
let home: string;
let fixture: string;

beforeEach(() => {
  dir = tmpDir();
  home = path.join(dir, 'tool-home');
  fixture = path.join(dir, 'locales');
  fs.cpSync(defaultLocalesDir(), fixture, { recursive: true });
});
afterEach(() => rm(dir));

const patchFixture = (lang: string, mod: string, fn: (d: Record<string, string>) => void): void => {
  const file = path.join(fixture, lang, `${mod}.json`);
  const d = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
  fn(d);
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
};

const builtin = (): ReturnType<typeof buildRuntimePack> => buildRuntimePack(loadRuntimeDicts(HOT_LOCALES_MODULES));

describe('updateLocales：下載、驗證並寫入外置熱詞庫', () => {
  it('預設固定到 GitHub main 最新 commit，下載同一個 commit 的 App 詞庫並鏡像到 Windows 家目錄', async () => {
    const calls: string[] = [];
    const wsl: WslContext = { windowsHome: path.join(dir, 'win') };
    const r = await updateLocales(home, { fetch: fakeFetch(fixture, { calls }), wsl, now: new Date('2026-12-04T00:00:00Z') });
    expect(r.status).toBe('updated');
    expect(r.source).toBe(`github:${REPO}@${SHA}`);
    expect([r.added, r.changed]).toEqual([0, 0]);
    expect(r.entries).toBe(builtin().keys.length);
    expect(r.langs).toEqual([...LANGS]);
    // 1 次 API + 保護詞清單 + 5 個模組 × 4 語系，全部指向同一個 commit
    expect(calls[0]).toBe(API);
    expect(calls).toHaveLength(1 + 1 + HOT_LOCALES_MODULES.length * LANGS.length);
    expect(calls.slice(1).every((u) => u.startsWith(`${RAW}${SHA}/locales/`))).toBe(true);

    const pack = JSON.parse(fs.readFileSync(runtimePackPath(home), 'utf8')) as RuntimePackFile;
    expect(pack.schemaVersion).toBe(1);
    expect(pack.updatedAt).toBe('2026-12-04T00:00:00.000Z');
    expect(pack.keys).toEqual(builtin().keys);
    const mirror = runtimePackPath(path.join(dir, 'win', '.antigravity-i18n'));
    expect(r.write?.mirror).toBe(mirror);
    expect(fs.readFileSync(mirror, 'utf8')).toBe(fs.readFileSync(runtimePackPath(home), 'utf8'));

    const st = hotLocalesStatus(home, wsl);
    expect(st).toMatchObject({ exists: true, entries: pack.keys.length, source: r.source, mirror: { exists: true, inSync: true } });
    expect(st.error).toBeUndefined();
  });

  it('新增與修正的詞條反映在差異統計，並寫進外置詞庫', async () => {
    for (const l of LANGS) patchFixture(l, 'sidebar', (d) => (d['Hot New Key'] = `熱 ${l}`));
    patchFixture('zh-TW', 'settings', (d) => (d['Usage'] = '用量（熱）'));
    const r = await updateLocales(home, { fetch: fakeFetch(fixture), wsl: null });
    expect([r.added, r.changed]).toEqual([1, 1]);
    const pack = JSON.parse(fs.readFileSync(runtimePackPath(home), 'utf8')) as RuntimePackFile;
    const i = pack.keys.indexOf('Hot New Key');
    expect(pack.langs['ko']![i]).toBe('熱 ko');
    expect(pack.langs['zh-TW']![pack.keys.indexOf('Usage')]).toBe('用量（熱）');
  });

  it('詞庫驗證失敗時不寫入任何檔案', async () => {
    patchFixture('zh-CN', 'chat', (d) => delete d['Reply']);
    await expect(updateLocales(home, { fetch: fakeFetch(fixture), wsl: null })).rejects.toThrow(/驗證失敗.*\n.*zh-CN 沒有/);
    expect(fs.existsSync(runtimePackPath(home))).toBe(false);
  });

  it('取不到 commit SHA 時改用分支目前的內容並提出警告', async () => {
    const r = await updateLocales(home, { fetch: fakeFetch(fixture, { sha: null }), wsl: null });
    expect(r.source).toBe(`github:${REPO}@main`);
    expect(r.warnings.some((w) => w.includes('HTTP 403'))).toBe(true);
  });

  it('來源 commit 與現有外置詞庫相同時略過下載（launch 自動更新）', async () => {
    const first = await updateLocales(home, { fetch: fakeFetch(fixture), wsl: null });
    const calls: string[] = [];
    const again = await updateLocales(home, { fetch: fakeFetch(fixture, { calls }), wsl: null, skipIfSource: first.source });
    expect(again.status).toBe('up-to-date');
    expect(calls).toEqual([API]);
    // 未固定 commit（SHA 取不到）時不略過
    const unpinned = await updateLocales(home, { fetch: fakeFetch(fixture, { sha: null }), wsl: null, skipIfSource: `github:${REPO}@main` });
    expect(unpinned.status).toBe('updated');
  });

  it('--source 本機目錄：不需要網路', async () => {
    const r = await updateLocales(home, { source: fixture, fetch: offline, wsl: null });
    expect(r.status).toBe('updated');
    expect(r.source).toBe(`dir:${path.resolve(fixture)}`);
  });

  it('--source 只接受 https 網址或本機目錄', async () => {
    await expect(updateLocales(home, { source: 'http://example.com/locales', fetch: offline, wsl: null })).rejects.toThrow(HotLocalesError);
    await expect(updateLocales(home, { source: path.join(dir, 'missing'), fetch: offline, wsl: null })).rejects.toThrow(/找不到詞庫目錄/);
  });

  it('--source https 網址：直接下載該目錄下的檔案', async () => {
    const calls: string[] = [];
    const base = `${RAW}${SHA}/locales`;
    const r = await updateLocales(home, { source: `${base}/`, fetch: fakeFetch(fixture, { calls }), wsl: null });
    expect(r.source).toBe(base);
    expect(calls.every((u) => u.startsWith(`${base}/`))).toBe(true);
  });

  it('連線逾時、HTTP 錯誤與超過大小上限時回報錯誤，不寫入', async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    await expect(updateLocales(home, { fetch: hang, wsl: null, timeoutMs: 30 })).rejects.toThrow(/逾時/);
    await expect(updateLocales(home, { fetch: fakeFetch(fixture, { statusFor: { 'ja/chat.json': 500 } }), wsl: null })).rejects.toThrow(/HTTP 500/);
    await expect(updateLocales(home, { fetch: fakeFetch(fixture, { lengthFor: { 'ko/menu.json': 3 * 1024 * 1024 } }), wsl: null })).rejects.toThrow(/2 MB/);
    expect(fs.existsSync(runtimePackPath(home))).toBe(false);
  });
});

describe('外置熱詞庫檔案：寫入、狀態與移除', () => {
  const pack = (): RuntimePackFile => ({ schemaVersion: 1, updatedAt: '2026-12-04T00:00:00.000Z', source: 'test', keys: ['Run'], langs: { 'zh-TW': ['執行'] } });

  it('格式不符的內容拒絕寫入', () => {
    expect(() => writeRuntimePack(home, { ...pack(), langs: { 'zh-TW': [] } }, null)).toThrow(HotLocalesError);
    expect(fs.existsSync(runtimePackPath(home))).toBe(false);
  });

  it('clearRuntimePack 同時移除 WSL 與 Windows 側；只剩 Windows 側時標示為未同步', () => {
    const wsl: WslContext = { windowsHome: path.join(dir, 'win') };
    writeRuntimePack(home, pack(), wsl);
    fs.rmSync(runtimePackPath(home));
    const stale = hotLocalesStatus(home, wsl);
    expect(stale.exists).toBe(false);
    expect(stale.mirror).toMatchObject({ exists: true, inSync: false });
    const r = clearRuntimePack(home, wsl);
    expect(r.removed).toEqual([runtimePackPath(path.join(dir, 'win', '.antigravity-i18n'))]);
    expect(hotLocalesStatus(home, wsl).mirror).toMatchObject({ exists: false, inSync: true });
  });

  it('損毀的檔案回報原因（掛鉤會退回內建詞庫）', () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(runtimePackPath(home), '{broken');
    expect(hotLocalesStatus(home, null)).toMatchObject({ exists: true, error: 'JSON 格式錯誤', entries: 0 });
  });

  it('WSL 找不到 Windows 家目錄時提出警告', () => {
    const r = writeRuntimePack(home, pack(), { windowsHome: null });
    expect(r.mirror).toBeUndefined();
    expect(r.warnings[0]).toMatch(/ANTIGRAVITY_I18N_WIN_HOME/);
  });

  it('diffPacks 統計新增與修正', () => {
    const base = { keys: ['A', 'B'], langs: { 'zh-TW': ['甲', '乙'] } };
    expect(diffPacks({ keys: ['A', 'B', 'C'], langs: { 'zh-TW': ['甲', '乙２', '丙'] } }, base)).toEqual({ added: 1, changed: 1 });
  });
});

describe('update-locales 指令', () => {
  it('更新與移除外置熱詞庫', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await updateLocalesCommand({}, { home, fetch: fakeFetch(fixture), wsl: null })).toBe(0);
    expect(log.mock.calls.some((c) => String(c[0]).includes('已更新外置熱詞庫'))).toBe(true);
    expect(fs.existsSync(runtimePackPath(home))).toBe(true);
    expect(await updateLocalesCommand({ clear: true }, { home, wsl: null })).toBe(0);
    expect(fs.existsSync(runtimePackPath(home))).toBe(false);
    expect(log.mock.calls.some((c) => String(c[0]).includes('已移除外置熱詞庫'))).toBe(true);
    log.mockRestore();
    warn.mockRestore();
  });

  it('下載失敗時以 CliError 回報', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(updateLocalesCommand({ source: 'ftp://example.com' }, { home, fetch: offline, wsl: null })).rejects.toThrow(/https/);
    log.mockRestore();
  });
});
