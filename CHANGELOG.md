# 更新紀錄 / Changelog

本專案的重大變更都會記錄在這裡。格式依循 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)，
版本號遵循 [語意化版本](https://semver.org/lang/zh-TW/)。

> All notable changes to this project are documented here (in Traditional Chinese).
> The format is based on Keep a Changelog, and this project adheres to Semantic Versioning.

<!--
  版本標題的比較連結（例如 [0.2.0]: https://github.com/Carinoasd/antigravity-i18n/compare/v0.1.0...v0.2.0）
  請在對應的 v* tag 推送後再補上，避免連到尚不存在的 tag。
-->

## [Unreleased]

## [0.3.0] - 2026-12-04

讓 Antigravity 頻繁更新不再拖累維護與使用：補新詞條、修錯譯**不必升版、不必重新打包三平台執行檔、不必重新套用 `app.asar`、不必關閉 Antigravity**；被系統匣鎖住的檔案可以自動處理；新版的相容性檢查一行指令完成。同時適配 **Antigravity v2.38.0**。

> **升級提醒**：App 的主行程掛鉤從 v8 升級為 **v9**（讀取外置熱詞庫）。升級後以 `antigravity-i18n launch`（桌面捷徑）開啟一次會自動重新套用，
> 或手動執行 `antigravity-i18n apply --target app --lang <語系> --force`。想讓捷徑自動處理鎖檔與每日更新詞庫，請重新建立捷徑並加上
> `--restart --update-locales`（捷徑放在自訂位置時一併加上 `--dir`）。

### 新增

- **外置熱詞庫與 `update-locales`（掛鉤 v9）**：詞庫從 app.asar 抽離成工具資料目錄下的 `runtime-pack.json`（WSL 同步鏡像到 Windows 家目錄）。
  - 預設先以 GitHub API 取得 `main` 最新 commit，再下載同一個 commit 的 App 模組四語詞庫與保護詞清單；`--source` 可改用 https 網址或本機 `locales` 目錄，`--clear` 移除外置詞庫。
  - 以與 CI 相同的 `validateLocales()` 規則驗證全部通過才寫入；單檔 2 MB、整體 8 MB 上限，原子寫入。
  - 主行程掛鉤在每次 `dom-ready` 讀取（以 mtime／size 快取），把外置詞庫接在 runtime 前一起注入；overlay 逐條覆蓋內建譯文、外置沒有的沿用內建。檔案不存在、損毀或格式不符時靜默退回內建詞庫，絕不影響 App 啟動；`ANTIGRAVITY_I18N_NO_HOT_LOCALES=1` 可臨時停用。
  - `status` 新增「外置熱詞庫」區塊（條數、更新時間、來源 commit、Windows 側同步狀態與掛鉤版本提示）；圖形控制台新增「更新線上詞庫」與「還原內建詞庫」。
- **`launch --update-locales`**：啟動前更新外置熱詞庫，每天最多一次、逾時 3 秒，已是同一個 commit 時略過下載，失敗不影響啟動。
- **`launch --restart`（預設關閉）**：需要重新套用、且 Antigravity 正在執行（含系統匣）時，先正常結束（Windows／WSL `taskkill`、macOS `osascript`、Linux `pkill -TERM`，逾時才強制結束），等待 `app.asar` 解鎖後重新套用並重新開啟。`shortcut install --restart --update-locales` 可把兩個旗標寫進捷徑。
- **新版掃描 `npm run scan:antigravity`**（維護者工具，唯讀）：讀取 App 版本；解析主行程的自訂協定並對照 `isInternalUrl()`，標出需要確認的協定；試跑靜態替換並列出實際替換的上下文與可疑位置；從語言伺服器內嵌的 ZIP 抽出 Hub 前端，列出新增候選與已找不到的 key，`--out` 另外輸出待翻譯範本。
- **Antigravity v2.38.0 四語詞庫擴充（+76 條，四語各 1,308 條；App 執行期詞庫 1,154 → 1,230 條）**，已核對 v2.38.0 與掛鉤相容：
  - `menu`（+3）：電腦操作系統匣選單（`Review in Hub`、`Deny && Stop`、`Stop all agents`；實機 `app.asar` 靜態層共 65 處替換）。
  - `sidebar`（+11）：個人／團隊代理、技能新增／取代、自動化重複對話模式、`Live browser` 與狀態標籤。
  - `settings`（+26）：Chrome Cookie 匯入（設定檔選擇、遠端偵錯提示）、Gemini API 金鑰管理、保留重置次數（Banked Resets）、隱藏姓名與電子郵件、節慶裝飾與 `/feedback` 提示。
  - `permissions`（+20）：電腦操作應用程式權限、敏感動作確認、網站存取權、瀏覽器檔案下載與腳本執行規則。
  - `chat`（+16）：佇列傳送狀態、語音輸入錯誤與語音回饋標籤。

### 修正

- **不再假設 Windows 裝在 C 槽**：WSL 中呼叫 cmd.exe、PowerShell、tasklist、taskkill 時依序在各磁碟尋找 Windows 系統程式；WSL 桌面捷徑的 `wsl.exe` 目標找不到時改由 Windows 端展開 `%SystemRoot%`。

### 開發

- `validateLocales()` 新增 `modules` 選項（只驗證指定模組）；`translateContent()` 新增只觀察、不影響結果的 `onReplace` 回呼。
- 測試全域禁止連網：`tests/setup.ts` 讓全域 `fetch` 直接報錯，需要網路的功能一律注入假的 fetch。

## [0.2.3] - 2026-12-04

適配 **Antigravity v2.37.0**（新增 MCP App 視圖與自訂視窗按鈕，大幅補齊四語介面詞庫）。

> **升級提醒**：App 的主行程掛鉤從 v7 升級為 **v8**。升級後可透過 `antigravity-i18n launch`（桌面捷徑）
> 開啟 Antigravity 自動重套，或手動執行 `antigravity-i18n apply --target app --lang <語系> --force`。

### 修正

- **主行程掛鉤升級為 v8（相容 Antigravity v2.37+）**：`isInternalUrl()` 新增排除 `agy-mcp-app:`（v2.37.0 MCP App 視圖協定）、`agy-browser-stream:`（WebRTC 隱藏擷取視窗）與 `agy-favicon:`（快取圖示協定），避免將翻譯 runtime 或 `Ctrl+Alt+B` 面板誤注入非介面視窗；`bg status` 提示同步補上 v7 → v8 說明。
- **App 模型選單的「Usage」改譯為「用量」**：v2.37 的「Usage」是模型選單裡的使用量檢視，原本受跨模組一致規則限制，被迫與 `agy` 說明的「Usage」同譯為「用法」。App 改為「用量／用量／使用量／사용량」（與既有的「Models & Usage」一致），`agy` 維持「用法」。
- **`validate` 跨模組一致性改依目標檢查**：同名 key 只在會合併進同一目標（`TARGET_MODULES`：`app`／`ide`／`cli`）的模組之間必須譯文一致，不同目標的模組可依各自介面翻譯；同一組衝突只回報一次。

### 新增與改進

- **Antigravity v2.37.0 四語詞庫大幅擴充（+600 條，四語各 1,232 條；App 執行期詞庫 554 → 1,154 條）**：
  - `menu`（+23）：自訂視窗控制（`Maximize`／`Restore`）、SSH 遠端連線／重啟／停止伺服器對話框、麥克風權限、連線資訊等 Electron 原生對話框（`app.asar` 靜態命中由 32 處增至 57 處）。
  - `sidebar`（+214）：代理／終端機／掛鉤／外掛市集／自動化排程／側邊問題／群組與工作區管理、狀態標籤、Git 變更狀態與命令選擇區動作。
  - `settings`（+148）：輸入框與終端機設定、瀏覽器代理與 JavaScript 政策、遠端控制、瀏覽資料與 Cookie 管理、模型配額／授權驗證、MCP 伺服器設定與首次使用導覽。
  - `permissions`（+66）：工具／檔案／網路／瀏覽器／GitHub 權限卡片、沙盒設定與審核層級說明。
  - `chat`（+149）：步驟核准／分支對話（Fork）／復原／子代理控制、留言討論串、PDF 與內建瀏覽器右鍵選單、錯誤與環境暫停提示。

## [0.2.2] - 2026-12-01

### 修正

- **Windows / WSL 桌面捷徑動態偵測桌面路徑**：改用 `[Environment]::GetFolderPath('Desktop')`（UTF-8 輸出）向系統查詢真實桌面資料夾，不再寫死 `%USERPROFILE%\Desktop`，完整支援使用者把桌面搬到 `D:\Desktop`、其他磁碟或 OneDrive 的情況。
- **圖形控制台捷徑區新增「存放資料夾（選填）」**：可手動指定捷徑建立目錄（對應 CLI `--dir`）。

### 新增與改進

- **純翻譯模式（`--no-panel` 與控制台勾選框）**：
  - 控制台主按鈕改為簡潔的「套用繁體中文 / 应用简体中文 / 日本語を適用 / 한국어 적용」，避免誤以為會強制套用背景圖。
  - 新增「同時啟用 `Ctrl+Alt+B` 背景面板（預設不加背景圖）」勾選框與 CLI `--no-panel` 選項，取消勾選即可只套用純翻譯、完全不注入背景與面板（`launch` 自動重套用也會保留此選擇）。

## [0.2.1] - 2026-11-28

### 修正

- **WSL / macOS 智慧啟動器桌面捷徑**（[#16](https://github.com/Carinoasd/antigravity-i18n/pull/16)）：修正從 Windows 桌面點擊 WSL 建立的 `Antigravity (i18n).lnk` 捷徑時，`wsl.exe` 提前拆掉 `WSL_INTEROP` socket 導致 Antigravity 沒有啟動的問題；短命包裝程式（WSL `cmd.exe /d /c start` 與 macOS `open -a`）改為等待退出後再結束並檢查狀態碼。
- **`Ctrl + Alt + B` 面板按鈕排版**：面板寬度微調為 `320px` 並加上 `white-space: nowrap` 與 `flex-wrap: wrap`，避免「加入目前圖片」「下一張」等五語按鈕被擠成兩行。

## [0.2.0] - 2026-11-28

第一個正式發佈版本：推送 `v0.2.0` tag 後，GitHub Actions 會在三平台打包單檔執行檔，並建立附有 `SHA256SUMS.txt` 的 Release。

> **升級提醒**：App 的主行程掛鉤從 v4 升級為 **v7**。升級本工具後請執行一次
> `antigravity-i18n apply --target app --lang <語系> --force`；或直接透過 `antigravity-i18n launch`（桌面捷徑）
> 開啟 Antigravity，偵測到舊版掛鉤時會自動重新套用。

### 新增

- **智慧啟動器 `launch`**（[#8](https://github.com/Carinoasd/antigravity-i18n/pull/8)）：開啟 Antigravity 的當下比對 `app.asar` 的 SHA-256，
  偵測到官方自動更新覆蓋了在地化、或掛鉤為舊版時，先備份新版原始檔再自動重新套用，接著啟動 Antigravity 並立即結束。
  **不常駐任何背景程式（0 MB 記憶體）**；雜湊以檔案大小與修改時間快取，未變更時毫秒級跳過。
  Antigravity 執行中導致檔案被鎖定時，只提示並略過本次重新套用，不影響啟動。
- **桌面捷徑 `shortcut install | remove | status`**（#8）：Windows `.lnk`（Antigravity 圖示、最小化執行）、
  WSL（在 Windows 桌面建立 `.lnk`，透過 `wsl.exe` 執行）、macOS `.command`、Linux `.desktop`。
  PowerShell 腳本為固定字串，路徑與參數一律透過環境變數傳入，防止字串注入；只覆蓋或移除本工具建立的捷徑。
  圖形控制台新增「桌面捷徑」區塊與對應的 API。
- **`Ctrl + Alt + B` 面板：掃描本頁未翻譯英文**（#8）：列出畫面上仍是英文、詞庫沒有對應的介面字串
  （跳過程式碼、編輯器、終端機、Markdown 正文與表單內容），可一鍵複製成 `{ "Original Text": "" }` JSON，或前往 GitHub 回報。
- **桌布收藏夾與自動輪播**（[#9](https://github.com/Carinoasd/antigravity-i18n/pull/9)）：把目前的背景圖加入收藏、點縮圖一鍵切換；
  單張 ≤ 10 MB、最多 12 張、總容量 ≤ 30 MB 的低記憶體硬上限；輪播可選關閉／每次開啟視窗／每 15、30、60 分鐘。
- **外觀微調**（#9）：CJK 介面字型最佳化（不影響程式碼等寬字型）與毛玻璃卡片模式，預設關閉、開關立即生效。
- **五語免重整即時切換**（#9）：面板內切換繁體中文／简体中文／日本語／한국어／English 原文，不必重新整理頁面。
  四語詞庫以共享 key 的精簡格式一起打包進 runtime（約為四份獨立詞庫的一半大小）。
- **面板自身五語系化**：`Ctrl + Alt + B` 面板與右下角「背景設定」小按鈕的所有文字（標題、按鈕、選單選項、內建漸層名稱、
  狀態與錯誤訊息、容量配額、`aria-label`、快捷鍵說明）都支援繁體中文／简体中文／日本語／한국어／English。
  有翻譯 runtime 時跟隨目前顯示的語系，在「介面語言」切換時面板同步切換；僅背景模式依 `navigator.language` 自動選擇。
  文案表的唯一來源為 `src/core/panel-i18n.ts`，由掛鉤內嵌傳入面板。
- **詞庫**：補齊 Antigravity v2.36.0 首頁的 7 條高頻字串（`Workspace`、`No Project`、首頁輸入框與建議卡片等），四語各 632 條（#8）。
- **文件**：新增日文 [`README.ja.md`](./README.ja.md) 與韓文 [`README.ko.md`](./README.ko.md)，五份 README 頂部加上五語導覽列，
  並預留「實機展示」截圖區塊（檔名約定見 [`docs/images/README.md`](./docs/images/README.md)）。
- 新增 `.github/FUNDING.yml` 贊助設定範本（預設全部註解，不會顯示 Sponsor 按鈕）與本更新紀錄。

### 變更

- 主行程掛鉤 `HOOK_VERSION` 4 → 7：v5 加上未翻譯掃描，v6 加上桌布收藏夾、外觀微調與五語切換，v7 讓面板本身支援五語。
- 面板原本的「中文介面」勾選框改為五語選單；偏好改存於 `localStorage` 的 `antigravity-i18n:lang`，
  舊的 `antigravity-i18n:i18n-disabled` 旗標仍然有效。以其他語系重新 `apply` 後，舊的介面語言選擇不再生效。
- 面板的 IndexedDB `antigravity-i18n` 升級為版本 2（新增 `gallery` store，既有的 `settings` 完整保留）。
- `apply`、圖形控制台與 `launch` 會把四語詞庫一併打包進 App 的翻譯 runtime；靜態層（原生選單、系統匣）仍只使用 `apply` 指定的語系，
  `--lang none` 仍不寫入翻譯 runtime。
- 翻譯 runtime 的 `stop()` 現在會同時把已翻譯的文字還原成英文原文。
- 文件：修正 README 中 `apply --lang` 與 `rules` 只列出繁簡中文的說明（實際支援 `zh-TW`、`zh-CN`、`ja`、`ko`）。

## [0.1.0] - 2026-11-28

開發期間的初始版本（未建立 tag 與 Release）。

### 新增

- **CLI**：`status`（別名 `doctor`）、`apply`、`restore`、`rules`、`validate`，支援 Antigravity **App**（`app.asar`）、
  **IDE**（VS Code 系列結構）與 **CLI**（Node.js 版 `agy`）三個目標，以及 Linux / macOS / Windows / WSL 的安裝路徑偵測
  （WSL 會一併偵測裝在 Windows 側的 Antigravity）。
- **安全備份與無損還原**：寫入前計算 SHA-256、備份原始檔並回讀校驗，記錄於 Manifest；`restore` 逐位元組還原；
  `--dry-run` 只預覽、不寫入任何檔案；寫入失敗自動回滾。IDE 同步更新 `product.json` 的 `checksums`，
  macOS App 同步更新 `Info.plist` 的 `ElectronAsarIntegrity`。
- **App 雙層機制**：靜態層翻譯主行程的原生選單、系統匣與更新提示；執行期注入層以 `MutationObserver` 即時翻譯 React UI，
  只注入 App 內部頁面，並嚴格排除程式碼、編輯器、終端機、可編輯區域、表單內容與 AI 回覆的 Markdown 正文。
- **自訂背景 `bg`**：使用自己的圖片或 5 款內建純 CSS 漸層預設，支援可讀性遮罩 `--tint`；換圖不需重新套用 `app.asar`，
  WSL 會自動把設定鏡像到 Windows 家目錄。
- **`Ctrl + Alt + B` 介面內背景面板**：在 Antigravity 裡直接選圖、換預設、調整參數，設定存於 IndexedDB，0 秒生效、免重開。
- **本機圖形控制台**：不帶參數執行即開啟，只監聽 `127.0.0.1`，每次啟動產生新的存取 Token，並檢查 `Host` 與 `Origin`。
- **僅背景模式 `--lang none`**：維持英文介面，只掛載背景與 `Ctrl + Alt + B` 面板。
- **零侵入模式 `rules`**：只安裝 `~/.gemini/config/rules` 全域規則，讓 AI 以指定語言回覆，不修改任何安裝檔。
- **友善的檔案鎖定錯誤**：`EBUSY` / `EPERM` / `EACCES` 會附上具體處理步驟，控制台另有重試按鈕。
- **三平台單檔執行檔**（Node.js SEA）：Windows x64、macOS Apple 晶片、Linux x64，免安裝 Node.js；
  推送 `v*` tag 時自動打包、冒煙測試並產生 `SHA256SUMS.txt`。
- **四語詞庫**：繁體中文、簡體中文、日文、韓文各 625 條，內建 CI 詞庫驗證（key 一致、佔位符、保護詞、繁簡用語）。
- 繁中／簡中／英文 README、Issue 與 PR 範本、`AGENTS.md` 協作規範。
