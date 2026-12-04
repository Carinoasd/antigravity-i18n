import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { RUNTIME_PACK_LIMITS, normalizeRuntimePack, readExternalPack, type ExternalPack, type ExternalPackCache } from '../src/runtime/pack.js';

const valid = {
  schemaVersion: 1,
  updatedAt: '2026-12-04T00:00:00.000Z',
  source: 'github:Carinoasd/antigravity-i18n@abc1234',
  keys: ['Settings', 'Run'],
  langs: { 'zh-TW': ['設定', '執行'], 'zh-CN': ['设置', null], ja: ['設定', '実行'], ko: ['설정', '실행'] },
};

describe('normalizeRuntimePack：外置詞庫格式驗證', () => {
  it('接受合法內容並保留中繼資料', () => {
    const r = normalizeRuntimePack(valid) as ExternalPack;
    expect(typeof r).toBe('object');
    expect(r.keys).toEqual(valid.keys);
    expect(Object.keys(r.langs)).toEqual(['zh-TW', 'zh-CN', 'ja', 'ko']);
    expect(r.updatedAt).toBe(valid.updatedAt);
    expect(r.source).toBe(valid.source);
  });

  it('略過未知語系（向前相容），但至少要有一個支援的語系', () => {
    const r = normalizeRuntimePack({ ...valid, langs: { ...valid.langs, fr: ['Paramètres', 'Exécuter'] } }) as ExternalPack;
    expect(Object.keys(r.langs)).not.toContain('fr');
    expect(normalizeRuntimePack({ ...valid, langs: { fr: ['a', 'b'] } })).toMatch(/至少要有一個/);
  });

  it.each([
    ['根節點不是物件', [], /根節點/],
    ['schemaVersion 不符', { ...valid, schemaVersion: 2 }, /schemaVersion/],
    ['keys 不是陣列', { ...valid, keys: 'Settings' }, /keys/],
    ['keys 為空', { ...valid, keys: [], langs: { 'zh-TW': [] } }, /keys/],
    ['keys 含空字串', { ...valid, keys: ['', 'Run'] }, /keys/],
    ['keys 重複', { ...valid, keys: ['Run', 'Run'] }, /重複/],
    ['langs 不是物件', { ...valid, langs: [] }, /langs/],
    ['語系陣列長度不符', { ...valid, langs: { 'zh-TW': ['設定'] } }, /長度/],
    ['譯文型別錯誤', { ...valid, langs: { 'zh-TW': ['設定', 42] } }, /字串/],
    ['譯文過長', { ...valid, langs: { 'zh-TW': ['設定', 'x'.repeat(RUNTIME_PACK_LIMITS.maxLength + 1)] } }, /字串/],
  ])('拒絕：%s', (_name, raw, re) => {
    expect(normalizeRuntimePack(raw)).toMatch(re);
  });

  it('條數上限與常數一致', () => {
    const make = (n: number): unknown => {
      const keys = Array.from({ length: n }, (_, i) => `Key ${i}`);
      return { schemaVersion: 1, keys, langs: { 'zh-TW': keys.map((k) => `譯 ${k}`) } };
    };
    expect(typeof normalizeRuntimePack(make(RUNTIME_PACK_LIMITS.maxKeys))).toBe('object');
    expect(normalizeRuntimePack(make(RUNTIME_PACK_LIMITS.maxKeys + 1))).toMatch(/超過/);
  });

  it('是自足函式（序列化後在全新的 context 中也能單獨執行）', () => {
    const fn = vm.runInNewContext(`(${normalizeRuntimePack.toString()})`, {}) as typeof normalizeRuntimePack;
    expect(typeof fn(JSON.parse(JSON.stringify(valid)))).toBe('object');
    expect(fn({})).toMatch(/schemaVersion/);
  });
});

describe('readExternalPack：主行程讀取（注入假的 fs）', () => {
  const home = '/home/u/.antigravity-i18n';
  const file = path.posix.join(home, 'runtime-pack.json');
  const os = { homedir: () => '/home/u' };

  function fakeFs(content: string | null, stat: Partial<{ size: number; mtimeMs: number; isFile: boolean }> = {}) {
    const reads: string[] = [];
    return {
      reads,
      existsSync: (p: string) => content !== null && p === file,
      statSync: () => ({ size: stat.size ?? Buffer.byteLength(content ?? ''), mtimeMs: stat.mtimeMs ?? 1, isFile: () => stat.isFile ?? true }),
      readFileSync: (p: string) => {
        reads.push(p);
        return content ?? '';
      },
    };
  }

  it('預設讀取 <家目錄>/.antigravity-i18n/runtime-pack.json，回傳指派敘述', () => {
    const fs = fakeFs(JSON.stringify(valid));
    const js = readExternalPack(fs, path.posix, os, {}, undefined, normalizeRuntimePack);
    expect(js).toMatch(/^globalThis\.__ANTIGRAVITY_I18N_EXTERNAL_PACK__=\{/);
    // 只帶 keys / langs，不帶中繼資料
    expect(js).not.toContain('updatedAt');
    expect(fs.reads).toEqual([file]);
  });

  it('遵守 ANTIGRAVITY_I18N_HOME；檔案不存在時回傳 null 且不警告', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fs = fakeFs(null);
    expect(readExternalPack(fs, path.posix, os, { ANTIGRAVITY_I18N_HOME: '/custom' }, undefined, normalizeRuntimePack)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('mtime／size 未變時使用快取，不重複讀檔', () => {
    const fs = fakeFs(JSON.stringify(valid));
    const cache: ExternalPackCache = {};
    const a = readExternalPack(fs, path.posix, os, {}, cache, normalizeRuntimePack);
    const b = readExternalPack(fs, path.posix, os, {}, cache, normalizeRuntimePack);
    expect(b).toBe(a);
    expect(fs.reads).toHaveLength(1);
  });

  it('超過大小上限、不是檔案或損毀時退回 null，且絕不拋錯', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readExternalPack(fakeFs('{}', { size: RUNTIME_PACK_LIMITS.maxBytes + 1 }), path.posix, os, {}, undefined, normalizeRuntimePack)).toBeNull();
    expect(readExternalPack(fakeFs('{}', { isFile: false }), path.posix, os, {}, undefined, normalizeRuntimePack)).toBeNull();
    expect(readExternalPack(fakeFs('{oops'), path.posix, os, {}, undefined, normalizeRuntimePack)).toBeNull();
    const throwing = { ...fakeFs('{}'), statSync: () => { throw new Error('EACCES'); } };
    expect(readExternalPack(throwing, path.posix, os, {}, undefined, normalizeRuntimePack)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('ANTIGRAVITY_I18N_NO_HOT_LOCALES=1 時不讀取', () => {
    const fs = fakeFs(JSON.stringify(valid));
    expect(readExternalPack(fs, path.posix, os, { ANTIGRAVITY_I18N_NO_HOT_LOCALES: '1' }, undefined, normalizeRuntimePack)).toBeNull();
    expect(fs.reads).toEqual([]);
  });
});
