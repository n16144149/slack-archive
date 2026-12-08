'use strict';
// Slack Web API 的精簡呼叫器（只用到讀取類方法），內建 429 限速重試。
const fs = require('fs/promises');

const SLACK_METHODS = [
  'auth.test',
  'users.list',
  'users.conversations',
  'conversations.history',
  'conversations.replies',
  'files.info',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function slackCall(token, method, params, attempt = 0) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') body.append(k, String(v));
  }
  const res = await fetch('https://slack.com/api/' + method, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
  });
  if (res.status === 429) {
    const ra = res.headers.get('retry-after');
    const wait = Math.min(120, ra !== null && ra !== undefined && Number.isFinite(Number(ra)) ? Number(ra) : 30);
    if (attempt >= 4) return { ok: false, error: 'ratelimited', retryAfter: wait };
    await sleep(wait * 1000 + 500);
    return slackCall(token, method, params, attempt + 1);
  }
  if (!res.ok) return { ok: false, error: 'http_' + res.status };
  return res.json();
}

// 下載 url_private_download；需要 files:read 權限。Slack 在權限不足時會回傳登入頁的 HTML，這裡把它當成錯誤。
async function downloadSlackFile(token, url, destPath) {
  if (!/^https:\/\/([a-z0-9-]+\.)*slack(-edge)?\.com\//i.test(String(url))) return { ok: false, error: 'bad_url' };
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'follow' });
  if (res.status === 429) return { ok: false, error: 'ratelimited', retryAfter: Number(res.headers.get('retry-after')) || 30 };
  if (!res.ok) return { ok: false, error: 'http_' + res.status };
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (/text\/html/i.test(type) && /<html/i.test(buf.subarray(0, 512).toString('utf8'))) {
    return { ok: false, error: 'missing_scope_files_read' };
  }
  const tmp = destPath + '.part';
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, destPath);
  return { ok: true, bytes: buf.length };
}

module.exports = { SLACK_METHODS, slackCall, downloadSlackFile };
