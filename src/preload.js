'use strict';
// 只把需要的功能開放給畫面，畫面本身沒有 Node.js 權限。
const { contextBridge, ipcRenderer } = require('electron');

const inv = (ch, ...a) => ipcRenderer.invoke(ch, ...a);

contextBridge.exposeInMainWorld('api', {
  root: () => inv('root'),
  fs: {
    read: (rel, enc) => inv('fs:read', rel, enc),
    write: (rel, data, enc) => inv('fs:write', rel, data, enc),
    mkdir: (rel) => inv('fs:mkdir', rel),
    exists: (rel) => inv('fs:exists', rel),
  },
  open: (rel) => inv('shell:open', rel),
  showInFolder: (rel) => inv('shell:show', rel),
  notify: (body) => inv('notify', body),
  badge: (n) => inv('badge', n),
  login: { get: () => inv('login:get'), set: (on) => inv('login:set', on) },
  token: { status: () => inv('token:status'), set: (t) => inv('token:set', t), clear: () => inv('token:clear') },
  slack: (method, params) => inv('slack', method, params),
  download: (url, rel) => inv('slack:download', url, rel),
  onTraySync: (cb) => ipcRenderer.on('tray:sync', () => cb()),
});
