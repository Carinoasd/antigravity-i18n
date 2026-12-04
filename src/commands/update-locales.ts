import pc from 'picocolors';
import type { WslContext } from '../core/background.js';
import { HotLocalesError, clearRuntimePack, hotLocalesStatus, updateLocales, type FetchLike, type HotLocalesStatus } from '../core/hot-locales.js';
import { HOOK_VERSION } from '../core/runtime.js';
import { hookHintInfo } from './bg.js';
import { CliError, getToolHome, sym, warn } from './common.js';

export interface UpdateLocalesCommandOptions {
  /** https 網址（指向 locales/ 目錄）或本機 locales 目錄 */
  source?: string;
  /** 移除外置熱詞庫，改回 app.asar 內建詞庫 */
  clear?: boolean;
}

export interface UpdateLocalesCommandDeps {
  home?: string;
  fetch?: FetchLike;
  /** undefined：自動偵測；測試注入 null 或暫存的 Windows 家目錄，避免寫入真實的 Windows 家目錄 */
  wsl?: WslContext | null;
}

const num = (n: number): string => n.toLocaleString('en-US');
const RELOAD_HINT = '  重新開啟 Antigravity 視窗（或按 Ctrl+R 重新載入）後生效，不需要重新套用 app.asar。';

/** 印出外置熱詞庫狀態（status 與 update-locales 共用） */
export function printHotLocalesStatus(home: string, indent = '  ', st: HotLocalesStatus = hotLocalesStatus(home)): void {
  if (st.exists && !st.error) {
    console.log(`${indent}${sym.ok} 外置熱詞庫：已啟用（${num(st.entries)} 條，${st.langs.join('／')}）`);
    if (st.updatedAt) console.log(`${indent}  ${sym.dot} 更新時間：${st.updatedAt}`);
    if (st.source) console.log(`${indent}  ${sym.dot} 來源：${st.source}`);
    console.log(`${indent}  ${sym.dot} 檔案：${pc.dim(st.file)}`);
  } else if (st.exists) {
    console.log(`${indent}${sym.warn} ${pc.yellow(`外置熱詞庫無效（${st.error}），App 會改用 app.asar 內建詞庫`)}`);
    console.log(`${indent}  ${sym.dot} 檔案：${pc.dim(st.file)}`);
  } else {
    console.log(`${indent}${sym.dot} 外置熱詞庫：${pc.dim('未使用（App 使用 app.asar 內建詞庫）')}`);
  }
  if (st.mirror) {
    const label = st.mirror.inSync
      ? pc.green(st.exists ? '已同步' : '無')
      : !st.exists && st.mirror.exists
        ? pc.yellow('仍有舊的外置詞庫，Windows 版 App 會使用它（可執行 update-locales --clear 移除）')
        : pc.yellow('未同步（請重新執行 update-locales）');
    console.log(`${indent}  ${sym.dot} Windows 側：${label}  ${pc.dim(st.mirror.file)}`);
  } else if (st.mirrorUnavailable && st.exists) {
    console.log(`${indent}  ${sym.warn} ${pc.yellow('偵測到 WSL，但找不到 Windows 家目錄；可設定 ANTIGRAVITY_I18N_WIN_HOME')}`);
  }
  const info = hookHintInfo(home);
  if ((st.exists || st.mirror?.exists) && info?.code === 'old-hook') {
    console.log(
      `${indent}${sym.warn} ${pc.yellow(`App 的主行程掛鉤為 v${info.current}，需要 v${HOOK_VERSION} 才會讀取外置熱詞庫：以 launch（桌面捷徑）開啟一次，或執行 apply --target app --force`)}`,
    );
  }
}

export async function updateLocalesCommand(opts: UpdateLocalesCommandOptions = {}, deps: UpdateLocalesCommandDeps = {}): Promise<number> {
  const home = deps.home ?? getToolHome();
  if (opts.clear) {
    const r = clearRuntimePack(home, deps.wsl);
    if (r.removed.length > 0) {
      console.log(`${sym.ok} 已移除外置熱詞庫，App 改回 app.asar 內建詞庫`);
      for (const f of r.removed) console.log(`  ${sym.dot} ${pc.dim(f)}`);
      console.log(pc.dim(RELOAD_HINT));
    } else {
      console.log(`${sym.info} 沒有外置熱詞庫，App 已經在使用 app.asar 內建詞庫`);
    }
    for (const w of r.warnings) warn(w);
    return r.warnings.length > 0 ? 1 : 0;
  }

  console.log(`${sym.dot} 下載詞庫：${opts.source ? opts.source : 'GitHub main 最新 commit'}`);
  let r: Awaited<ReturnType<typeof updateLocales>>;
  try {
    r = await updateLocales(home, { source: opts.source, fetch: deps.fetch, wsl: deps.wsl });
  } catch (e) {
    if (e instanceof HotLocalesError) throw new CliError(e.message);
    throw e;
  }
  for (const w of r.warnings.filter((x) => !r.write?.warnings.includes(x))) warn(w);
  console.log(
    `${sym.ok} ${pc.green('已更新外置熱詞庫')}：${num(r.entries)} 條（${r.langs.join('／')}；比內建新增 ${num(r.added)} 條、修正 ${num(r.changed)} 條）`,
  );
  console.log(`  ${sym.dot} 來源：${r.source}`);
  if (r.write) {
    console.log(`  ${sym.dot} 檔案：${pc.dim(r.write.file)}`);
    if (r.write.mirror) console.log(`  ${sym.dot} Windows 側：${pc.dim(r.write.mirror)}`);
    for (const w of r.write.warnings) warn(w);
  }
  console.log(pc.dim(RELOAD_HINT));
  const info = hookHintInfo(home);
  if (info?.code === 'old-hook') {
    warn(`App 的主行程掛鉤為 v${info.current}，需要 v${HOOK_VERSION} 才會讀取外置熱詞庫：以 launch（桌面捷徑）開啟一次，或執行 apply --target app --force`);
  } else if (info?.code === 'not-applied') {
    warn('尚未對 App 套用在地化：先執行 apply --target app（或 launch），外置熱詞庫才會生效');
  }
  return 0;
}
