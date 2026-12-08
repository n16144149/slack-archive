'use strict';
// Slack 訊息存檔 — Electron 主程序
// 負責：視窗、選單列/系統匣圖示、通知、存檔資料夾讀寫、呼叫 Slack Web API、加密保存權杖。
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, safeStorage, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const os = require('os');
const { SLACK_METHODS, slackCall, downloadSlackFile } = require('./slack');

const ROOT = path.join(os.homedir(), 'SlackArchive');
const TOKEN_FILE = () => path.join(app.getPath('userData'), 'slack-token.bin');

let win = null;
let tray = null;
let quitting = false;
let token = null;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWindow());

/* ---------- 路徑安全：只允許存取存檔資料夾內的檔案 ---------- */
function inRoot(rel) {
  const p = path.resolve(ROOT, String(rel || ''));
  if (p !== ROOT && !p.startsWith(ROOT + path.sep)) throw new Error('EPERM: 路徑超出存檔資料夾');
  return p;
}

/* ---------- 權杖 ---------- */
async function loadToken() {
  try {
    const buf = await fs.readFile(TOKEN_FILE());
    token = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
  } catch { token = null; }
}
async function saveToken(t) {
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t) : Buffer.from(t, 'utf8');
  await fs.mkdir(path.dirname(TOKEN_FILE()), { recursive: true });
  await fs.writeFile(TOKEN_FILE(), data, { mode: 0o600 });
  token = t;
}

/* ---------- 視窗與系統匣 ---------- */
function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 380,
    minHeight: 480,
    title: 'Slack 訊息存檔',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    show: !process.argv.includes('--hidden'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 關閉視窗時只是藏起來，讓背景同步繼續；從系統匣選「結束」才會真的關閉。
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
  // 連結一律用預設瀏覽器開啟
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });
}
function createTray() {
  const file = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const img = nativeImage.createFromPath(path.join(__dirname, '..', 'build', file));
  if (process.platform === 'darwin') img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip('Slack 訊息存檔');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '顯示視窗', click: showWindow },
    { label: '立即同步', click: () => win && win.webContents.send('tray:sync') },
    { type: 'separator' },
    { label: '結束', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

app.on('before-quit', () => { quitting = true; });
app.on('activate', showWindow);
app.on('window-all-closed', () => { /* 留在系統匣繼續同步 */ });

app.whenReady().then(async () => {
  await fs.mkdir(ROOT, { recursive: true });
  await loadToken();
  registerIpc();
  createWindow();
  createTray();
});

/* ---------- IPC ---------- */
function registerIpc() {
  ipcMain.handle('root', () => ROOT);

  // 檔案（全部限制在 ~/SlackArchive 內）
  ipcMain.handle('fs:read', async (_e, rel, enc) => {
    const p = inRoot(rel);
    try {
      return enc ? await fs.readFile(p, enc) : new Uint8Array(await fs.readFile(p));
    } catch (e) {
      if (e.code === 'ENOENT') return null; // 檔案還不存在（例如第一次啟動）
      throw e;
    }
  });
  ipcMain.handle('fs:write', async (_e, rel, data, enc) => {
    const p = inRoot(rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    await fs.writeFile(tmp, data, enc || 'utf8');
    await fs.rename(tmp, p); // 先寫暫存檔再改名，避免寫到一半當機把存檔弄壞
  });
  ipcMain.handle('fs:mkdir', (_e, rel) => fs.mkdir(inRoot(rel), { recursive: true }));
  ipcMain.handle('fs:exists', async (_e, rel) => { try { await fs.access(inRoot(rel)); return true; } catch { return false; } });
  ipcMain.handle('shell:open', async (_e, rel) => {
    const err = await shell.openPath(inRoot(rel));
    if (err) throw new Error(err);
  });
  ipcMain.handle('shell:show', (_e, rel) => shell.showItemInFolder(inRoot(rel)));

  // 通知與徽章
  ipcMain.handle('notify', (_e, body) => {
    if (!Notification.isSupported()) return false;
    const n = new Notification({ title: 'Slack 訊息存檔', body: String(body).slice(0, 300) });
    n.on('click', showWindow);
    n.show();
    return true;
  });
  ipcMain.handle('badge', (_e, count) => { try { app.setBadgeCount(count || 0); } catch { /* Windows 不支援 */ } });

  // 開機自動啟動
  ipcMain.handle('login:get', () => app.getLoginItemSettings().openAtLogin);
  ipcMain.handle('login:set', (_e, on) => {
    app.setLoginItemSettings({ openAtLogin: !!on, openAsHidden: true, args: ['--hidden'] });
    return app.getLoginItemSettings().openAtLogin;
  });

  // Slack 權杖
  ipcMain.handle('token:status', async () => {
    if (!token) return { ok: false };
    try {
      const r = await slackCall(token, 'auth.test', {});
      return r.ok ? { ok: true, team: r.team, user: r.user, userId: r.user_id, url: r.url } : { ok: false, error: r.error };
    } catch (e) { return { ok: false, error: e.message, offline: true }; }
  });
  ipcMain.handle('token:set', async (_e, t) => {
    t = String(t || '').trim();
    if (!/^xox[pb]-/.test(t)) return { ok: false, error: 'not_a_token' };
    const r = await slackCall(t, 'auth.test', {});
    if (!r.ok) return { ok: false, error: r.error };
    await saveToken(t);
    return { ok: true, team: r.team, user: r.user, userId: r.user_id };
  });
  ipcMain.handle('token:clear', async () => {
    token = null;
    await fs.rm(TOKEN_FILE(), { force: true });
  });

  // Slack API（只允許讀取用的方法）
  ipcMain.handle('slack', async (_e, method, params) => {
    if (!SLACK_METHODS.includes(method)) throw new Error('不允許的 Slack 方法：' + method);
    if (!token) return { ok: false, error: 'not_authed' };
    return slackCall(token, method, params || {});
  });
  ipcMain.handle('slack:download', async (_e, url, rel) => {
    if (!token) return { ok: false, error: 'not_authed' };
    const p = inRoot(rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    return downloadSlackFile(token, url, p);
  });
}
