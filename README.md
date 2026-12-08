# Slack 訊息存檔

把 Slack 訊息與附件保存到自己的電腦。Slack 免費方案只能看最近 90 天的訊息，這個 App 會在背景定期同步，存下來的訊息之後就算在 Slack 上看不到了，在 App 裡還是能搜尋、瀏覽與匯出。

- 訊息存檔：公開頻道、私人頻道、私訊、群組私訊與討論串回覆，全部存在 `~/SlackArchive`
- 完整搜尋：依關鍵字（含附件檔名）、頻道、發言人、日期篩選；選一個頻道就變成依時間順序的對話模式
- 附件下載：可開關，預設關閉；可選檔案類型與大小上限；圖片直接顯示在對話裡，點 PDF 等檔案用預設程式開啟
- 關鍵字提醒：新訊息出現指定關鍵字時跳出桌面通知
- 資料匯出：CSV（Excel 可直接開）、Markdown、JSON
- 背景執行：關閉視窗後留在系統匣／選單列繼續同步，可設定開機自動啟動

> 只能從安裝那天開始保存。已經超過 90 天、被 Slack 隱藏的舊訊息，透過 API 也拿不到。

---

## 一、安裝

到本專案的 [Releases](../../releases) 頁面下載對應的安裝檔：

| 系統 | 檔案 |
| --- | --- |
| Windows | `SlackArchive-x.x.x-win-x64.exe` |
| macOS（Apple 晶片，M1 之後） | `SlackArchive-x.x.x-mac-arm64.dmg` |
| macOS（Intel） | `SlackArchive-x.x.x-mac-x64.dmg` |
| Linux | `SlackArchive-x.x.x-linux-x86_64.AppImage` |

安裝檔沒有付費簽章，第一次開啟時系統會警告：

- **Windows**：出現「Windows 已保護您的電腦」時，按「其他資訊」→「仍要執行」。
- **macOS**：把 App 拖進「應用程式」後，如果出現「已損毀」或「無法打開」，打開「終端機」執行下面這行，再重新開啟：
  ```bash
  xattr -cr "/Applications/Slack Archive.app"
  ```
  若仍無法開啟，再執行 `codesign --force --deep -s - "/Applications/Slack Archive.app"`。
- **Linux**：`chmod +x SlackArchive-*.AppImage` 後執行。

## 二、建立你自己的 Slack App（約 5 分鐘）

每個人（或每個工作區）都要建立自己的 Slack App。這樣它算是工作區的「內部 App」，讀取速度不受 Slack 對外部 App 的限速影響（外部 App 每分鐘只能讀 1 次、每次 15 則）。

1. 打開 <https://api.slack.com/apps?new_app=1>，選 **From a manifest**，選你的工作區。
2. 把本專案的 [`slack-app-manifest.yml`](slack-app-manifest.yml) 整份貼上，按 **Next** → **Create**。
3. 左側選 **OAuth & Permissions**，按 **Install to Workspace**，再按 **允許**。
   - 如果顯示需要管理員核准，請工作區管理員同意這個 App。
4. 複製 **User OAuth Token**（`xoxp-` 開頭）。
5. 打開「Slack 訊息存檔」，把權杖貼上，按「連接」。

這個 Slack App 只有讀取權限，不會發訊息，也沒有機器人。它看得到的內容和你本人在 Slack 上看得到的一樣。

權杖會用作業系統的加密功能（macOS 鑰匙圈、Windows DPAPI、Linux libsecret）存在本機，不會上傳到任何地方。

## 三、使用

- 第一次按「立即同步」會抓取目前看得到的所有訊息，訊息多的話要幾分鐘。之後每隔設定的時間（預設 10 分鐘）自動同步。
- 同步或下載時，「立即同步」會變成「停止」；停止後已抓到的進度會保存，下次會接著抓。
- 左側「記錄的頻道」可勾選要保存哪些頻道；「附件下載」設定要下載哪些檔案；「設定」裡可以改同步間隔、開機自動啟動、更換權杖。
- 關閉視窗不會結束 App。要完全結束，請在系統匣／選單列圖示上選「結束」。
- 想要長期保存，請讓 App 至少每隔幾十天開著同步一次（建議開啟「開機時自動在背景啟動」）。

### 存檔資料夾

```
~/SlackArchive/
├── config.json          設定、頻道清單、關鍵字、提醒紀錄
├── users.json           成員名稱
├── messages/<頻道ID>.json
├── files/index.json     附件清單
├── files/<頻道ID>/      下載的附件
└── exports/             匯出的檔案
```

這個資料夾就是全部的資料；要備份或換電腦，複製整個資料夾即可。若你之前用過 Claude artifact 版本，App 會直接沿用同一個資料夾裡的存檔。

> 注意：存檔裡是工作區的原始訊息，如果有人在 Slack 上貼過密碼或其他敏感資訊，也會被存下來。請妥善保管這個資料夾。

### 已知限制

- 討論串的新回覆，只會在主訊息發出後 14 天內被偵測到；對更早訊息的回覆可能會漏掉。
- 免費版 Slack 已經隱藏的訊息與附件無法取回。
- Slack Connect（和外部公司共用的頻道）中，對方上傳的附件可能因權限無法下載。

---

## 開發

需要 Node.js 20 以上。

```bash
npm install
npm start          # 開發模式執行
npm test           # 基本測試
npm run dist       # 在本機編譯目前系統的安裝檔，輸出在 dist/
```

### 專案結構

```
src/main.js              主程序：視窗、系統匣、通知、檔案存取、權杖加密
src/slack.js             Slack Web API 呼叫（只允許讀取類方法，含限速重試）
src/preload.js           開放給畫面的安全介面
src/renderer/            畫面（index.html、renderer.js、style.css）
build/                   App 與系統匣圖示
slack-app-manifest.yml   Slack App 設定檔
.github/workflows/       自動編譯安裝檔
```

### 用 GitHub Actions 發佈新版本

1. 把專案推到 GitHub。
2. 修改 `package.json` 的 `version`（例如 `1.0.1`），提交後打上同名標籤並推送：
   ```bash
   git tag v1.0.1
   git push origin main --tags
   ```
3. Actions 會在 Windows、macOS、Linux 上分別編譯，完成後自動建立 Release 並附上安裝檔。

只想試編譯、不發佈：到 **Actions → Build installers → Run workflow**，完成後在該次執行頁面的 **Artifacts** 下載安裝檔。

如果 Release 建立失敗，請到 repo 的 **Settings → Actions → General → Workflow permissions** 選 **Read and write permissions**。

### 程式碼簽章（選用）

要消除 macOS／Windows 的安全性警告，需要付費憑證（Apple Developer Program 每年 99 美元；Windows 需要程式碼簽章憑證）。取得後依 [electron-builder 文件](https://www.electron.build/code-signing) 在 repo Secrets 設定 `CSC_LINK`、`CSC_KEY_PASSWORD`（macOS 另需 `APPLE_ID` 等公證資訊），並把 workflow 裡的 `CSC_IDENTITY_AUTO_DISCOVERY: false` 移除、`package.json` 裡 `mac.identity: null` 刪掉。

## 授權

MIT
