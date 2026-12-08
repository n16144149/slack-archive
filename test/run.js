'use strict';
// 不需要 Slack 帳號也能跑的基本測試：檢查程式語法、Slack 呼叫器的限速重試與附件下載判斷。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

let passed = 0;
const ok = (name) => { passed++; console.log('✓', name); };

(async () => {
  // 1. 語法檢查
  for (const f of ['src/main.js', 'src/preload.js', 'src/slack.js', 'src/renderer/renderer.js']) {
    new vm.Script(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
  }
  ok('所有程式檔語法正確');

  const { slackCall, downloadSlackFile, SLACK_METHODS } = require('../src/slack');
  assert(!SLACK_METHODS.some((m) => /post|delete|update|set|create|invite|kick/i.test(m)));
  ok('只開放讀取類 Slack 方法');

  // 2. 參數組裝與一般回應
  global.fetch = async (url, opt) => {
    assert.strictEqual(url, 'https://slack.com/api/conversations.history');
    assert.strictEqual(opt.headers.Authorization, 'Bearer xoxp-test');
    const body = new URLSearchParams(opt.body);
    assert.strictEqual(body.get('channel'), 'C1');
    assert.strictEqual(body.has('cursor'), false, '空字串參數不應送出');
    return { status: 200, ok: true, headers: new Map(), json: async () => ({ ok: true, messages: [] }) };
  };
  assert.deepStrictEqual(await slackCall('xoxp-test', 'conversations.history', { channel: 'C1', cursor: '' }), { ok: true, messages: [] });
  ok('Slack API 呼叫參數正確');

  // 3. 429 限速會等待後重試
  let calls = 0;
  global.fetch = async () => {
    calls++;
    if (calls === 1) return { status: 429, ok: false, headers: new Map([['retry-after', '0']]) };
    return { status: 200, ok: true, headers: new Map(), json: async () => ({ ok: true }) };
  };
  const r = await slackCall('xoxp-test', 'auth.test', {});
  assert.strictEqual(r.ok, true); assert.strictEqual(calls, 2);
  ok('遇到 429 會自動重試');

  // 4. 附件下載：正常檔案寫入、HTML 登入頁視為權限不足、拒絕非 Slack 網址
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
  const bin = Buffer.from([0x25, 0x50, 0x44, 0x46, 1, 2, 3]);
  global.fetch = async () => ({ status: 200, ok: true, headers: new Map([['content-type', 'application/pdf']]), arrayBuffer: async () => bin });
  const d1 = await downloadSlackFile('xoxp-test', 'https://files.slack.com/files-pri/T1-F1/download/a.pdf', path.join(dir, 'a.pdf'));
  assert.deepStrictEqual(d1, { ok: true, bytes: bin.length });
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'a.pdf')), bin);
  ok('附件下載並寫入檔案');

  global.fetch = async () => ({ status: 200, ok: true, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => Buffer.from('<!DOCTYPE html><html>login') });
  const d2 = await downloadSlackFile('xoxp-test', 'https://files.slack.com/x', path.join(dir, 'b.pdf'));
  assert.strictEqual(d2.error, 'missing_scope_files_read');
  assert(!fs.existsSync(path.join(dir, 'b.pdf')));
  ok('權限不足時不會存下登入頁');

  const d3 = await downloadSlackFile('xoxp-test', 'https://evil.example.com/x', path.join(dir, 'c'));
  assert.strictEqual(d3.error, 'bad_url');
  ok('拒絕下載非 Slack 網址');

  console.log(`\n全部 ${passed} 項測試通過`);
})().catch((e) => { console.error('✗ 測試失敗：', e); process.exit(1); });
