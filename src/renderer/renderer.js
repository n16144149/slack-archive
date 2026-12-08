'use strict';
/* Slack 訊息存檔 — 畫面與同步邏輯
 * 存檔格式（~/SlackArchive）：
 *   config.json               設定、頻道清單、關鍵字、提醒紀錄
 *   users.json                使用者 ID → 顯示名稱
 *   messages/<頻道ID>.json     訊息陣列
 *   files/index.json          附件 ID → 本機路徑
 *   files/<頻道ID>/<檔案>      下載的附件
 *   exports/                  匯出的檔案
 */
{
const api = window.api;
const $ = (s) => document.querySelector(s);
const DAY = 86400;
const st = {
  cfg: { channels: [], keywords: [], interval: 10, alerts: [], lastSync: 0 },
  msgs: {}, files: {}, users: {}, busy: false, stop: false, flat: null, results: [], me: null,
};
let timer;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
const fmt = (ts) => { const d = new Date(parseFloat(ts) * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtSize = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : b >= 1024 ? (b / 1024).toFixed(1) + ' KB' : (b || 0) + ' B';
const chName = (id) => { const c = st.cfg.channels.find((c) => c.id === id); return c ? c.name : id; };
const setNow = (t) => { $('#sNow').textContent = t; };
const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; };

/* ---------- 本機檔案 ---------- */
async function readJSON(rel, d) { try { const t = await api.fs.read(rel, 'utf8'); return t == null ? d : JSON.parse(t); } catch { return d; } }
const saveCfg = () => api.fs.write('config.json', JSON.stringify(st.cfg, null, 1));
const saveCh = (id) => api.fs.write(`messages/${id}.json`, JSON.stringify(Object.values(st.msgs[id] || {})));
const saveFiles = () => api.fs.write('files/index.json', JSON.stringify(st.files));
const saveUsers = () => api.fs.write('users.json', JSON.stringify(st.users));
// 相容 Claude artifact 版本留下的存檔（路徑以 ~/SlackArchive/ 開頭）
const relPath = (p) => String(p || '').replace(/^~\/SlackArchive\//, '');

async function loadAll() {
  for (const d of ['messages', 'exports', 'files']) await api.fs.mkdir(d);
  st.cfg = { ...st.cfg, ...await readJSON('config.json', {}) };
  st.cfg.dl = { on: false, types: { image: true, pdf: true, office: true, video: false, other: false }, maxMB: 10, ...(st.cfg.dl || {}) };
  st.users = await readJSON('users.json', {});
  for (const c of st.cfg.channels) {
    const arr = await readJSON(`messages/${c.id}.json`, []);
    for (const m of arr) {
      if (!m.files && /^Files:/m.test(m.text || '')) { // 舊版把附件寫在文字裡
        m.files = [];
        m.text = m.text.split('\n').filter((l) => { const f = /^Files:\s*(.*)$/.exec(l); if (f) m.files.push(...parseOldFiles(f[1])); return !f; }).join('\n').trim();
      }
      if (m.uid && m.user && !st.users[m.uid]) st.users[m.uid] = m.user;
    }
    st.msgs[c.id] = Object.fromEntries(arr.map((m) => [m.ts, m]));
  }
  st.files = await readJSON('files/index.json', {});
  for (const k in st.files) if (st.files[k].path) st.files[k].path = relPath(st.files[k].path);
  st.flat = null;
}
function parseOldFiles(s) {
  const out = [], re = /(.+?) \(ID: (F[A-Z0-9]+), ([^,()]+), ([\d.]+)\s*(B|KB|MB|GB)\)(?:,\s*)?/g; let m;
  while ((m = re.exec(s))) out.push({ id: m[2], name: m[1].trim(), mime: m[3].trim(), size: `${m[4]} ${m[5]}`, bytes: Math.round(+m[4] * ({ B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[m[5]])) });
  return out;
}
function flat() {
  if (st.flat) return st.flat;
  const a = [];
  for (const id in st.msgs) for (const ts in st.msgs[id]) a.push(st.msgs[id][ts]);
  a.sort((x, y) => parseFloat(y.ts) - parseFloat(x.ts));
  return (st.flat = a);
}

/* ---------- Slack API ---------- */
const FATAL = {
  not_authed: 'Slack 權杖不見了，請到「設定 → 更換權杖」重新貼上。',
  invalid_auth: 'Slack 權杖無效，請到「設定 → 更換權杖」重新貼上。',
  token_revoked: 'Slack 權杖已被撤銷，請重新安裝 Slack App 並更換權杖。',
  token_expired: 'Slack 權杖已過期，請更換權杖。',
  account_inactive: '這個 Slack 帳號已停用。',
  missing_scope: 'Slack App 缺少權限，請用專案裡的 slack-app-manifest.yml 更新後重新安裝。',
  ratelimited: 'Slack 限速中，稍後會自動再試。',
};
async function slack(method, params) {
  let r;
  try { r = await api.slack(method, params); } catch (e) { throw Object.assign(new Error('連不上 Slack：' + e.message), { code: 'network' }); }
  if (!r.ok) throw Object.assign(new Error(r.error), { code: r.error });
  return r;
}
const uname = (m) => st.users[m.user] || m.user_profile?.display_name || m.user_profile?.real_name || m.username || m.bot_profile?.name || m.user || '(未知)';
const SKIP = new Set(['channel_join', 'channel_leave', 'group_join', 'group_leave', 'channel_purpose', 'channel_topic']);
function toMsg(m, cid, parent) {
  return {
    ts: m.ts, cid, uid: m.user || m.bot_id || '', user: uname(m), text: m.text || '',
    reactions: (m.reactions || []).map((r) => `${r.name} (${r.count})`).join(', '),
    replies: m.reply_count || 0, latest: m.latest_reply || '',
    files: (m.files || []).filter((f) => f.id && f.mode !== 'tombstone' && f.mode !== 'hidden_by_limit').map((f) => ({
      id: f.id, name: f.name || f.title || f.id, mime: f.mimetype || '', size: fmtSize(f.size), bytes: f.size || 0,
      url: f.url_private_download || f.url_private || '',
    })),
    ...(parent ? { parent } : {}),
    ...(m.edited ? { edited: true } : {}),
  };
}
async function syncUsers() {
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const r = await slack('users.list', { limit: 200, cursor });
    for (const u of r.members || []) st.users[u.id] = u.profile?.display_name || u.real_name || u.name;
    cursor = r.response_metadata?.next_cursor; if (!cursor) break; await sleep(1500);
  }
  await saveUsers();
}
function channelName(c) {
  if (c.is_im) return st.users[c.user] || c.user;
  if (c.is_mpim) return (c.name || '').replace(/^mpdm-/, '').replace(/-\d+$/, '').split('--').join('、');
  return '#' + c.name;
}
async function syncChannelList() {
  let cursor = ''; const got = [];
  for (let i = 0; i < 20; i++) {
    const r = await slack('users.conversations', { types: 'public_channel,private_channel,mpim,im', exclude_archived: true, limit: 200, cursor });
    for (const c of r.channels || []) {
      if (c.is_im && c.is_user_deleted) continue;
      got.push({ id: c.id, name: channelName(c), type: c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private ? 'private' : 'public' });
    }
    cursor = r.response_metadata?.next_cursor; if (!cursor) break; await sleep(1200);
  }
  for (const g of got) {
    const c = st.cfg.channels.find((c) => c.id === g.id);
    if (c) { c.name = g.name; c.type = g.type; } else st.cfg.channels.push({ ...g, on: true });
  }
}
// 讀取一段頻道歷史；回傳沒讀完時的游標，讓下次接著讀
async function pageChannel(ch, box, params, fresh, threads, maxPages) {
  let cursor = params.cursor || '', n = 0;
  do {
    if (st.stop) return cursor || null;
    const r = await slack('conversations.history', { channel: ch.id, limit: 200, ...params, cursor });
    for (const raw of r.messages || []) {
      if (SKIP.has(raw.subtype)) continue;
      const m = toMsg(raw, ch.id), old = box[m.ts];
      if (!old) fresh.push(m);
      if (m.replies && (!old || old.thrOk !== m.replies + '|' + m.latest)) threads.push(m);
      box[m.ts] = { ...old, ...m };
    }
    cursor = r.has_more ? r.response_metadata?.next_cursor || '' : '';
    n++; await sleep(1200);
  } while (cursor && n < maxPages);
  return cursor || null;
}
async function syncThread(ch, box, parent, fresh) {
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const r = await slack('conversations.replies', { channel: ch.id, ts: parent.ts, limit: 200, cursor });
    for (const raw of r.messages || []) {
      if (raw.ts === parent.ts || SKIP.has(raw.subtype)) continue;
      const m = toMsg(raw, ch.id, parent.ts);
      if (!box[m.ts]) fresh.push(m);
      box[m.ts] = { ...box[m.ts], ...m };
    }
    cursor = r.has_more ? r.response_metadata?.next_cursor || '' : ''; await sleep(1200);
    if (!cursor) break;
  }
  box[parent.ts].thrOk = parent.replies + '|' + parent.latest;
}
async function syncChannel(ch) {
  const box = st.msgs[ch.id] || (st.msgs[ch.id] = {});
  const first = !Object.keys(box).length; const fresh = [], threads = [];
  try {
    if (first) ch.back = await pageChannel(ch, box, {}, fresh, threads, 50);
    else {
      let newest = 0; for (const ts in box) if (!box[ts].parent) newest = Math.max(newest, parseFloat(ts));
      // 重讀最近 14 天，順便更新編輯、回應數與新的討論串回覆
      await pageChannel(ch, box, { oldest: String(Math.floor(newest - 14 * DAY)) }, fresh, threads, 20);
      if (ch.back && !st.stop) ch.back = await pageChannel(ch, box, { cursor: ch.back }, [], threads, 30);
    }
    for (const m of threads) { if (st.stop) break; await syncThread(ch, box, m, fresh); }
  } finally { await saveCh(ch.id); }
  delete ch.err;
  return { fresh, first };
}
function setBusy(b) {
  st.busy = b; st.stop = false;
  const s = $('#syncBtn'); s.disabled = false; s.textContent = b ? '停止' : '立即同步'; s.className = b ? 'stop' : 'pri';
  $('#dlAll').disabled = b; $('#sNow').className = 'stat' + (b ? ' spin' : '');
}
async function syncAll() {
  if (st.busy) return; setBusy(true);
  try {
    setNow('正在更新成員與頻道清單⋯');
    await syncUsers(); await syncChannelList(); await saveCfg(); renderChannels();
    const list = st.cfg.channels.filter((c) => c.on); let i = 0; const alertable = [], got = [];
    for (const ch of list) {
      if (st.stop) break; i++; setNow(`正在同步 ${ch.name}（${i}/${list.length}）`);
      try { const r = await syncChannel(ch); got.push(...r.fresh); if (!r.first) alertable.push(...r.fresh); }
      catch (e) {
        if (FATAL[e.code] && e.code !== 'ratelimited') throw e;
        if (e.code === 'ratelimited' || e.code === 'network') { ch.err = e.message; break; }
        ch.err = e.code === 'channel_not_found' || e.code === 'not_in_channel' ? '沒有權限讀取這個頻道' : e.message;
      }
    }
    st.flat = null; st.cfg.lastSync = Date.now(); await saveCfg(); checkAlerts(alertable);
    if (st.cfg.dl.on && got.length && !st.stop) await downloadBatch(got, '自動下載');
    setNow(st.stop ? '已停止，目前的進度已存下，下次同步會接著抓' : '');
  } catch (e) { setNow(FATAL[e.code] || '同步失敗：' + e.message); }
  finally { setBusy(false); renderAll(); }
}
function schedule() { clearInterval(timer); timer = setInterval(syncAll, (+st.cfg.interval || 10) * 60000); }

/* ---------- 附件 ---------- */
const kindOf = (f) => /^image\//.test(f.mime) ? 'image' : f.mime === 'application/pdf' ? 'pdf' : /^video\//.test(f.mime) ? 'video'
  : /(officedocument|msword|ms-excel|ms-powerpoint|opendocument|keynote|numbers|pages)/.test(f.mime) ? 'office' : 'other';
const KIND = { image: '圖片', pdf: 'PDF', office: '文件', video: '影片', other: '檔案' };
const maxBytes = () => (+st.cfg.dl.maxMB ? st.cfg.dl.maxMB * 1048576 : Infinity);
const wanted = (f) => st.cfg.dl.types[kindOf(f)] && f.bytes <= maxBytes();
const safe = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
async function downloadFile(m, f) {
  if (st.files[f.id]?.path) return true;
  if (!f.url) { // 舊版存檔沒有下載網址，向 Slack 查一次
    const r = await slack('files.info', { file: f.id });
    f.url = r.file?.url_private_download || r.file?.url_private || '';
    if (!f.url) { st.files[f.id] = { err: '這個檔案沒有下載網址' }; return false; }
    saveCh(m.cid);
  }
  const rel = `files/${m.cid}/${f.id}_${safe(f.name)}`;
  const r = await api.download(f.url, rel);
  if (!r.ok) {
    if (r.error === 'ratelimited' || FATAL[r.error]) throw Object.assign(new Error(r.error), { code: r.error });
    st.files[f.id] = { err: r.error === 'missing_scope_files_read' ? '缺少 files:read 權限' : '下載失敗（' + r.error + '）' };
    return false;
  }
  st.files[f.id] = { path: rel, bytes: r.bytes, cid: m.cid, ts: m.ts }; return true;
}
async function downloadBatch(msgs, label) {
  const todo = []; for (const m of msgs) for (const f of m.files || []) if (!st.files[f.id] && wanted(f)) todo.push([m, f]);
  let n = 0, ok = 0;
  for (const [m, f] of todo) {
    if (st.stop) break; n++; setNow(`${label}：附件 ${n}/${todo.length}`);
    try { if (await downloadFile(m, f)) ok++; }
    catch (e) {
      if (e.code === 'ratelimited' || e.code === 'network') break; if (FATAL[e.code]) throw e;
      st.files[f.id] = { err: e.code === 'file_not_found' || e.code === 'file_deleted' ? '檔案已從 Slack 刪除' : e.message };
    }
    if (n % 5 === 0) await saveFiles(); await sleep(400);
  }
  await saveFiles(); renderDl(); return { ok, total: todo.length };
}
function renderDl() {
  const d = st.cfg.dl; $('#dlOn').checked = d.on; $('#dlSum').textContent = d.on ? '自動下載：開' : '自動下載：關'; $('#dlMax').value = String(d.maxMB);
  document.querySelectorAll('[data-k]').forEach((c) => (c.checked = !!d.types[c.dataset.k]));
  let b = 0, n = 0; for (const k in st.files) if (st.files[k].path) { b += st.files[k].bytes || 0; n++; }
  $('#dlUse').textContent = `已下載 ${n} 個附件，約 ${(b / 1048576).toFixed(1)} MB`;
}
const blobs = new Map();
const lazy = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { lazy.unobserve(e.target); loadImg(e.target); } }, { rootMargin: '300px' });
async function loadImg(img) {
  const p = img.dataset.p;
  try {
    let u = blobs.get(p);
    if (!u) { const buf = await api.fs.read(p); if (!buf) throw new Error('missing'); u = URL.createObjectURL(new Blob([buf], { type: img.dataset.mime })); blobs.set(p, u); }
    img.src = u;
  } catch { img.replaceWith(el('span', { className: 'mini', textContent: '圖片無法讀取' })); }
}
const openP = (p) => api.open(p).catch((e) => setNow('無法開啟檔案：' + e.message));
function fileEl(m, f) {
  const rec = st.files[f.id], k = kindOf(f), w = el('div', { className: 'file' });
  if (rec?.path && k === 'image') {
    const img = el('img', { alt: f.name, title: '點一下用預設程式開啟' });
    img.dataset.p = rec.path; img.dataset.mime = f.mime; img.onclick = () => openP(rec.path); lazy.observe(img); w.append(img);
  }
  const nm = el(rec?.path ? 'button' : 'span', { className: 'fname', textContent: f.name });
  if (rec?.path) { nm.title = '開啟'; nm.onclick = () => openP(rec.path); }
  w.append(el('div', { className: 'fr' }, el('span', { className: 'tag', textContent: KIND[k] }), nm, el('small', { className: 'mini', textContent: f.size })));
  const act = el('div', { className: 'fr' });
  if (rec?.path) act.append(el('button', { textContent: '在資料夾中顯示', onclick: () => api.showInFolder(rec.path) }));
  else {
    if (rec?.err) act.append(el('span', { className: 'mini', textContent: rec.err + '　' }));
    const b = el('button', { textContent: rec?.err ? '重試下載' : '下載' });
    b.onclick = async () => {
      b.disabled = true; b.textContent = '下載中⋯'; delete st.files[f.id];
      try { await downloadFile(m, f); } catch (e) { st.files[f.id] = { err: FATAL[e.code] || e.message }; }
      await saveFiles().catch(() => {}); renderDl(); w.replaceWith(fileEl(m, f));
    };
    act.append(b);
  }
  w.append(act); return w;
}

/* ---------- 關鍵字提醒 ---------- */
function checkAlerts(fresh) {
  const kws = st.cfg.keywords; if (!kws.length || !fresh.length) return;
  for (const m of fresh) {
    const t = (m.text + ' ' + (m.files || []).map((f) => f.name).join(' ')).toLowerCase();
    const kw = kws.find((k) => t.includes(k.toLowerCase())); if (!kw) continue;
    st.cfg.alerts.unshift({ ts: m.ts, cid: m.cid, kw, seen: false });
    api.notify(`「${kw}」${chName(m.cid)}・${m.user}：${m.text.slice(0, 200)}`);
  }
  st.cfg.alerts = st.cfg.alerts.slice(0, 300); saveCfg();
}
function renderKw() {
  const box = $('#kwChips'); box.replaceChildren();
  for (const k of st.cfg.keywords) {
    box.append(el('span', { className: 'chip' }, k, el('button', { textContent: '×', ariaLabel: '移除 ' + k, onclick: () => { st.cfg.keywords = st.cfg.keywords.filter((x) => x !== k); saveCfg(); renderKw(); } })));
  }
  if (!st.cfg.keywords.length) box.append(el('p', { className: 'mini', textContent: '還沒有關鍵字。' }));
  const unseen = st.cfg.alerts.filter((a) => !a.seen).length;
  $('#kwBadge').textContent = unseen ? `(${unseen})` : ''; api.badge(unseen);
  const hits = $('#kwHits'); hits.replaceChildren();
  const ms = st.cfg.alerts.map((a) => ({ a, m: st.msgs[a.cid]?.[a.ts] })).filter((x) => x.m);
  if (!ms.length) hits.append(el('p', { className: 'empty', textContent: '目前沒有提醒。' }));
  for (const { a, m } of ms.slice(0, 100)) hits.append(msgEl(m, [a.kw], a.seen ? '' : '新'));
}

/* ---------- 搜尋與訊息顯示 ---------- */
function rich(node, text, terms) {
  const hl = terms.filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const hre = hl.length ? new RegExp('(' + hl.join('|') + ')', 'gi') : null;
  const add = (s) => {
    if (!s) return;
    s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    if (!hre) { node.append(s); return; }
    s.split(hre).forEach((p, i) => { if (p) node.append(i % 2 ? el('mark', { textContent: p }) : p); });
  };
  const re = /<(https?:\/\/[^|>\s]+)(?:\|([^>]+))?>|<mailto:([^|>]+)(?:\|([^>]+))?>|<@([A-Z0-9]+)(?:\|([^>]*))?>|<#([A-Z0-9]+)(?:\|([^>]*))?>|<!(here|channel|everyone)[^>]*>/g;
  let i = 0, m;
  while ((m = re.exec(text))) {
    add(text.slice(i, m.index));
    if (m[1]) { if (m[1].startsWith('https://')) node.append(el('a', { href: m[1], target: '_blank', rel: 'noopener', textContent: m[2] || m[1] })); else add(m[2] || m[1]); }
    else if (m[3]) add(m[4] || m[3]);
    else if (m[5]) add('@' + (st.users[m[5]] || m[6] || m[5]));
    else if (m[7]) add('#' + (m[8] || chName(m[7]).replace(/^#/, '')));
    else add('@' + m[9]);
    i = re.lastIndex;
  }
  add(text.slice(i));
}
function msgEl(m, terms, tag) {
  const d = el('div', { className: 'msg' + (m.parent ? ' reply' : '') });
  const meta = el('div', { className: 'meta' });
  const parts = [['b', m.user], ['span', chName(m.cid)], ['span', fmt(m.ts)]];
  if (m.parent) parts.push(['span', '↳ 討論串回覆']); if (m.replies) parts.push(['span', `${m.replies} 則回覆`]);
  if (m.edited) parts.push(['span', '（已編輯）']); if (m.reactions) parts.push(['span', m.reactions]); if (tag) parts.push(['b', tag]);
  for (const [t, v] of parts) { const e = el(t, { textContent: v }); if (v === '新') e.style.color = 'var(--acc)'; meta.append(e); }
  const body = el('div', { className: 'body' }); rich(body, m.text, terms);
  d.append(meta, body);
  if (m.files?.length) d.append(el('div', { className: 'files' }, ...m.files.map((f) => fileEl(m, f))));
  return d;
}
function runSearch(jump) {
  const terms = $('#q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const ch = $('#fCh').value, u = $('#fUser').value;
  const from = $('#fFrom').value ? new Date($('#fFrom').value + 'T00:00').getTime() / 1000 : 0;
  const to = $('#fTo').value ? new Date($('#fTo').value + 'T23:59:59').getTime() / 1000 : Infinity;
  st.results = flat().filter((m) => {
    const t = parseFloat(m.ts); if (t < from || t > to) return false; if (ch && m.cid !== ch) return false; if (u && m.uid !== u) return false;
    if (!terms.length) return true;
    const s = (m.text + ' ' + m.user + ' ' + (m.files || []).map((f) => f.name).join(' ')).toLowerCase();
    return terms.every((x) => s.includes(x));
  });
  const box = $('#results'); box.replaceChildren();
  const conv = ch && !terms.length && !u, key = (m) => parseFloat(m.parent || m.ts);
  const show = conv ? [...st.results].sort((a, b) => key(a) - key(b) || parseFloat(a.ts) - parseFloat(b.ts)).slice(-300) : st.results.slice(0, 300);
  $('#resInfo').textContent = (conv ? '對話模式・依時間順序・' : '') + `找到 ${st.results.length.toLocaleString()} 則` + (st.results.length > 300 ? '，顯示最新 300 則（匯出會包含全部）' : '');
  if (!st.results.length) { box.append(el('p', { className: 'empty', textContent: flat().length ? '沒有符合的訊息。' : '存檔還是空的，按上方「立即同步」開始記錄。' })); return; }
  for (const m of show) box.append(msgEl(m, terms));
  if (conv && jump) box.lastElementChild.scrollIntoView({ block: 'end' });
}

/* ---------- 匯出 ---------- */
async function exportResults() {
  const f = $('#expFmt').value, rows = st.results;
  if (!rows.length) { $('#resInfo').textContent = '沒有可匯出的訊息。'; return; }
  const d = new Date(), stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const fileList = (m) => (m.files || []).map((x) => x.name + (st.files[x.id]?.path ? ' → ' + st.files[x.id].path : ''));
  let out;
  if (f === 'csv') {
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    out = '﻿' + [['時間', '頻道', '發言人', '內容', '附件', '討論串回覆', '回應'],
      ...rows.map((m) => [fmt(m.ts), chName(m.cid), m.user, m.text, fileList(m).join('\n'), m.parent ? '是' : '', m.reactions])]
      .map((r) => r.map(q).join(',')).join('\r\n');
  } else if (f === 'md') {
    out = `# Slack 訊息匯出（${fmt(d.getTime() / 1000)}）\n\n共 ${rows.length} 則\n\n` + rows.map((m) =>
      `**${m.user}** · ${chName(m.cid)} · ${fmt(m.ts)}${m.parent ? ' · 討論串回覆' : ''}\n\n${m.text.split('\n').map((l) => '> ' + l).join('\n')}${fileList(m).map((x) => `\n> 附件：${x}`).join('')}\n`).join('\n');
  } else out = JSON.stringify(rows.map((m) => ({ ...m, channel: chName(m.cid), time: fmt(m.ts) })), null, 1);
  const rel = `exports/slack-${stamp}.${f}`;
  try { await api.fs.write(rel, out); $('#resInfo').textContent = `已匯出 ${rows.length} 則到 SlackArchive/${rel}`; api.showInFolder(rel); }
  catch (e) { $('#resInfo').textContent = '匯出失敗：' + e.message; }
}

/* ---------- 畫面 ---------- */
function opts(sel, items, first) { const v = sel.value; sel.replaceChildren(new Option(first, '')); for (const [val, txt] of items) sel.append(new Option(txt, val)); sel.value = v; }
const cnt = (c) => Object.keys(st.msgs[c.id] || {}).length;
const isCh = (c) => c.type === 'public' || c.type === 'private' || /channel/i.test(c.type || '') || (c.name || '').startsWith('#');
function sortedChannels() {
  return [...st.cfg.channels].sort((a, b) => (isCh(b) - isCh(a)) || (isCh(a) ? a.name.localeCompare(b.name) : cnt(b) - cnt(a) || a.name.localeCompare(b.name)));
}
function renderChannels() {
  const box = $('#chList'); box.replaceChildren(); const cs = st.cfg.channels, er = cs.filter((c) => c.err).length;
  $('#chSum').textContent = cs.length ? `${cs.filter((c) => c.on).length}/${cs.length} 個` + (er ? `・${er} 個有錯誤` : '') : '';
  if (!cs.length) { box.textContent = '尚未同步頻道清單。'; return; }
  const sorted = sortedChannels();
  for (const c of sorted) {
    const cb = el('input', { type: 'checkbox', checked: !!c.on }); cb.onchange = () => { c.on = cb.checked; saveCfg(); renderChannels(); };
    box.append(el('label', { className: 'ch' + (c.err ? ' err' : ''), title: c.err || '' }, cb, el('span', { textContent: c.name }), el('small', { textContent: cnt(c) })));
  }
  const chs = sorted.filter((c) => isCh(c) || cnt(c) > 0).map((c) => [c.id, isCh(c) ? c.name : `${c.name}（${cnt(c)}）`]);
  opts($('#fCh'), chs, '所有頻道');
}
function renderAll() {
  const a = flat(); $('#sCount').textContent = a.length.toLocaleString();
  $('#sLast').textContent = st.cfg.lastSync ? fmt(st.cfg.lastSync / 1000).slice(5) : '—';
  renderChannels();
  const seen = {}; for (const m of a) if (m.uid && !seen[m.uid]) seen[m.uid] = m.user;
  opts($('#fUser'), Object.entries(seen).sort((x, y) => x[1].localeCompare(y[1])), '所有人');
  runSearch(); renderKw(); renderDl();
}
function show(id) { for (const x of ['#gate', '#setup', '#app']) $(x).classList.toggle('hide', x !== id); }

/* ---------- 啟動與事件 ---------- */
const TOKEN_ERR = { not_a_token: '這不是 Slack 權杖，應該是 xoxp- 開頭。', invalid_auth: '權杖無效，請確認整串都有複製到。', token_revoked: '這個權杖已被撤銷。', account_inactive: '這個帳號已停用。' };
async function connected(info) {
  st.me = info; $('#who').textContent = `${info.team}・${info.user}`; $('#teamName').textContent = `${info.team}（${info.user}）`;
  show('#app'); renderAll(); schedule();
  if (st.cfg.channels.length) syncAll(); else setNow('按「立即同步」建立第一份存檔');
}
async function start() {
  const root = await api.root(); $('#rootPath').textContent = root; $('#rootPath2').textContent = root;
  try { await loadAll(); } catch (e) { $('#gateMsg').textContent = '無法讀寫存檔資料夾：' + e.message; return; }
  $('#interval').value = String(st.cfg.interval || 10);
  $('#loginOn').checked = await api.login.get();
  const s = await api.token.status();
  if (s.ok) connected(s);
  else if (s.offline && st.cfg.channels.length) { show('#app'); renderAll(); schedule(); setNow('目前連不上 Slack，會在下次排程時再試。'); }
  else { show('#setup'); if (s.error) $('#tokenErr').textContent = TOKEN_ERR[s.error] || FATAL[s.error] || ''; }
}
$('#tokenForm').onsubmit = async (e) => {
  e.preventDefault(); const b = $('#tokenBtn'); b.disabled = true; $('#tokenErr').textContent = '';
  try {
    const r = await api.token.set($('#tokenIn').value);
    if (r.ok) { $('#tokenIn').value = ''; connected(r); } else $('#tokenErr').textContent = TOKEN_ERR[r.error] || FATAL[r.error] || '連接失敗：' + r.error;
  } catch (err) { $('#tokenErr').textContent = '連不上 Slack：' + err.message; }
  finally { b.disabled = false; }
};
$('#changeToken').onclick = () => { $('#tokenCancel').classList.remove('hide'); show('#setup'); };
$('#tokenCancel').onclick = () => show('#app');
$('#syncBtn').onclick = () => { if (st.busy) { st.stop = true; const s = $('#syncBtn'); s.disabled = true; s.textContent = '正在停止⋯'; } else syncAll(); };
api.onTraySync(() => syncAll());
$('#interval').onchange = (e) => { st.cfg.interval = +e.target.value; saveCfg(); schedule(); };
$('#loginOn').onchange = async (e) => { e.target.checked = await api.login.set(e.target.checked); };
$('#toggleAll').onclick = () => { const on = !st.cfg.channels.every((c) => c.on); st.cfg.channels.forEach((c) => (c.on = on)); saveCfg(); renderChannels(); };
$('#openDir').onclick = () => api.showInFolder('config.json');
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', x === b));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'p-' + b.dataset.t));
}));
let qt; $('#q').oninput = () => { clearTimeout(qt); qt = setTimeout(() => runSearch(), 200); };
for (const id of ['#fUser', '#fFrom', '#fTo']) $(id).onchange = () => runSearch();
$('#fCh').onchange = () => runSearch(true);
$('#expBtn').onclick = exportResults;
$('#dlOn').onchange = (e) => { st.cfg.dl.on = e.target.checked; saveCfg(); renderDl(); };
$('#dlMax').onchange = (e) => { st.cfg.dl.maxMB = +e.target.value; saveCfg(); };
document.querySelectorAll('[data-k]').forEach((c) => (c.onchange = () => { st.cfg.dl.types[c.dataset.k] = c.checked; saveCfg(); }));
$('#dlAll').onclick = async () => {
  if (st.busy) return; setBusy(true);
  try { const r = await downloadBatch(flat(), '下載現有附件'); setNow(st.stop ? `已停止：下載了 ${r.ok}/${r.total} 個附件` : r.total ? `下載完成：${r.ok}/${r.total} 個附件` : '沒有符合設定、尚未下載的附件'); }
  catch (e) { setNow(FATAL[e.code] || '下載失敗：' + e.message); }
  finally { setBusy(false); runSearch(); }
};
$('#kwForm').onsubmit = (e) => { e.preventDefault(); const v = $('#kwIn').value.trim(); if (v && !st.cfg.keywords.includes(v)) { st.cfg.keywords.push(v); saveCfg(); renderKw(); } $('#kwIn').value = ''; };
$('#kwTest').onclick = async () => { const ok = await api.notify('測試通知：關鍵字提醒運作正常。'); if (!ok) setNow('這台電腦不支援桌面通知，請檢查系統通知設定。'); };
$('#kwClear').onclick = () => { st.cfg.alerts.forEach((a) => (a.seen = true)); saveCfg(); renderKw(); };

start();
}
