/**
 * 外置熱詞庫（`runtime-pack.json`）：驗證規則與主行程讀取函式。
 *
 * `antigravity-i18n update-locales` 會把最新的四語詞庫寫成工具資料目錄下的 `runtime-pack.json`
 * （WSL 另外鏡像到 Windows 家目錄）。主行程掛鉤 v9 在每次 `dom-ready` 時讀取它（以 mtime／size 快取），
 * 驗證通過後在 runtime 腳本前面接上一行
 * `globalThis.__ANTIGRAVITY_I18N_EXTERNAL_PACK__ = {...};`，由 overlay 逐條合併進 app.asar 內建的詞庫。
 * 補新詞條或修錯譯因此不需要重新套用 app.asar，也不需要關閉 Antigravity（重新載入視窗即生效）。
 *
 * ⚠️ 兩個函式都會以 `toString()` 內嵌進主行程掛鉤：
 * - 必須完全自足：不可引用模組層級變數、import 或其他函式（驗證函式以參數傳入讀取函式）
 * - 任何錯誤只能 `console.warn`，絕不可拋出：檔案不存在、損毀或格式不符時一律退回內建詞庫
 */

/** 工具資料目錄下的檔名 */
export const RUNTIME_PACK_FILE = 'runtime-pack.json';
/** 掛鉤傳給 overlay 的全域變數名稱（overlay 讀取後立即刪除） */
export const EXTERNAL_PACK_GLOBAL = '__ANTIGRAVITY_I18N_EXTERNAL_PACK__';
export const RUNTIME_PACK_SCHEMA = 1;
/** 大小上限（normalizeRuntimePack 與 readExternalPack 內各有一份相同的常數，測試會比對） */
export const RUNTIME_PACK_LIMITS = { maxBytes: 8 * 1024 * 1024, maxKeys: 20000, maxLength: 2000 } as const;

/** 驗證後的外置詞庫：與 overlay 的 RuntimePack 相同的共享 key 結構 */
export interface ExternalPack {
  keys: string[];
  langs: Record<string, (string | null)[]>;
  updatedAt?: string;
  source?: string;
}

/**
 * 驗證並整理外置詞庫：合法時回傳整理過的內容，否則回傳原因字串。
 * - `schemaVersion` 必須為 1；`keys` 為不重複的非空字串陣列（≤ 20,000 條、每條 ≤ 2,000 字元）
 * - `langs` 只取 `zh-TW`／`zh-CN`／`ja`／`ko`（其他語系略過，保留向前相容），
 *   每個陣列與 `keys` 等長，元素只能是字串（≤ 2,000 字元）或 null；至少要有一個語系
 *
 * ⚠️ 自足函式：主行程掛鉤與 CLI（src/core/hot-locales.ts）共用這一份。
 */
export function normalizeRuntimePack(raw: unknown): ExternalPack | string {
  const LANGS = ['zh-TW', 'zh-CN', 'ja', 'ko'];
  const MAX_KEYS = 20000;
  const MAX_LEN = 2000;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '根節點必須是物件';
  const o = raw as Record<string, unknown>;
  if (o.schemaVersion !== 1) return `不支援的 schemaVersion：${String(o.schemaVersion)}`;
  const keys = o.keys;
  if (!Array.isArray(keys) || keys.length === 0) return 'keys 必須是非空陣列';
  if (keys.length > MAX_KEYS) return `keys 超過 ${MAX_KEYS} 條`;
  const seen = new Set<string>();
  for (const k of keys) {
    if (typeof k !== 'string' || k === '' || k.length > MAX_LEN) return `keys 只能包含非空字串（長度 ≤ ${MAX_LEN}）`;
    if (seen.has(k)) return `keys 重複：${k}`;
    seen.add(k);
  }
  const langsRaw = o.langs;
  if (!langsRaw || typeof langsRaw !== 'object' || Array.isArray(langsRaw)) return 'langs 必須是物件';
  const langs: Record<string, (string | null)[]> = {};
  for (const l of Object.keys(langsRaw)) {
    if (LANGS.indexOf(l) < 0) continue;
    const vals = (langsRaw as Record<string, unknown>)[l];
    if (!Array.isArray(vals) || vals.length !== keys.length) return `langs.${l} 的長度必須與 keys 相同`;
    for (const v of vals) {
      if (v !== null && (typeof v !== 'string' || v.length > MAX_LEN)) return `langs.${l} 只能包含字串（長度 ≤ ${MAX_LEN}）或 null`;
    }
    langs[l] = vals as (string | null)[];
  }
  if (Object.keys(langs).length === 0) return 'langs 至少要有一個支援的語系';
  const out: ExternalPack = { keys: keys as string[], langs };
  if (typeof o.updatedAt === 'string' && o.updatedAt.length <= 64) out.updatedAt = o.updatedAt;
  if (typeof o.source === 'string' && o.source.length <= 500) out.source = o.source;
  return out;
}

interface PackFsLike {
  existsSync(p: string): boolean;
  readFileSync(p: string, enc: BufferEncoding): string | Buffer;
  statSync(p: string): { size: number; mtimeMs: number; isFile(): boolean };
}
interface PackPathLike {
  join(...parts: string[]): string;
}
interface PackOsLike {
  homedir(): string;
}

/** 讀取快取：檔案的 mtime 與大小都沒變時，不重複讀檔、解析與序列化 */
export interface ExternalPackCache {
  key?: string;
  script?: string | null;
}

/**
 * 主行程：讀取外置熱詞庫，回傳要接在 runtime 腳本前面的指派敘述；沒有可用的外置詞庫時回傳 null。
 * 讀取位置與背景圖相同：`ANTIGRAVITY_I18N_HOME`，否則 `<家目錄>/.antigravity-i18n/`
 * （Windows 版 App 的家目錄即 Windows 家目錄）。設定 `ANTIGRAVITY_I18N_NO_HOT_LOCALES=1` 可臨時停用。
 *
 * ⚠️ 自足函式（內嵌進掛鉤）；驗證函式以參數 `normalize` 傳入。
 */
export function readExternalPack(
  fs: PackFsLike,
  path: PackPathLike,
  os: PackOsLike,
  env: Record<string, string | undefined>,
  cache: ExternalPackCache | undefined,
  normalize: (raw: unknown) => ExternalPack | string,
): string | null {
  const MAX_BYTES = 8 * 1024 * 1024;
  const warn = (msg: string): null => {
    console.warn(`[antigravity-i18n] hot locales: ${msg}`);
    return null;
  };
  try {
    if (env.ANTIGRAVITY_I18N_NO_HOT_LOCALES === '1') return null;
    const override = env.ANTIGRAVITY_I18N_HOME;
    const home = override && override.trim() !== '' ? override : path.join(os.homedir(), '.antigravity-i18n');
    const file = path.join(home, 'runtime-pack.json');
    if (!fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    if (cache && cache.key === key && cache.script !== undefined) return cache.script;
    let script: string | null = null;
    if (!st.isFile()) {
      warn(`不是檔案：${file}`);
    } else if (st.size > MAX_BYTES) {
      warn(`超過 8 MB，改用內建詞庫：${file}`);
    } else {
      let raw: unknown;
      let parsed = false;
      try {
        raw = JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^﻿/, ''));
        parsed = true;
      } catch {
        warn(`無法解析，改用內建詞庫：${file}`);
      }
      if (parsed) {
        const r = normalize(raw);
        if (typeof r === 'string') warn(`${r}，改用內建詞庫：${file}`);
        else script = `globalThis.__ANTIGRAVITY_I18N_EXTERNAL_PACK__=${JSON.stringify({ keys: r.keys, langs: r.langs })};`;
      }
    }
    // 損毀的檔案也記住結果：同一份檔案只警告一次，不在每次 dom-ready 重複解析
    if (cache) {
      cache.key = key;
      cache.script = script;
    }
    return script;
  } catch (e) {
    return warn(e instanceof Error ? e.message : String(e));
  }
}
