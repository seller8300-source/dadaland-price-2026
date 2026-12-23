'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { useTempData } = require('./helper');
useTempData('sync-setting');
// Render 환경변수를 못 만지는 관리자 상황: 토큰을 설정 화면에서 넣는다
delete process.env.STONEKIM_SYNC_TOKEN;
process.env.STONEKIM_ADMIN_USER = 'admin';
process.env.STONEKIM_ADMIN_PASSWORD = 'test-password-1234';

const { getSetting } = require('../src/db');
const { createServer, bootstrap } = require('../server');

const TOKEN = 'setting-token-abcdefghijklmnop0123';
let server;
let base;

test.before(async () => {
  bootstrap();
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function login() {
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'test-password-1234' }),
    redirect: 'manual',
  });
  const cookie = res.headers.getSetCookie()[0].split(';')[0];
  const html = await (await fetch(`${base}/admin/settings`, { headers: { cookie } })).text();
  return { cookie, csrf: /name="csrf" value="([^"]+)"/.exec(html)[1], html };
}

async function saveSettings(session, extra) {
  const body = new URLSearchParams({
    csrf: session.csrf, min_photos: '3', max_photos: '10', send_hour_kst: '10', send_stages: '3',
    ecount_sync_mode: 'preview', ...extra,
  });
  return fetch(`${base}/admin/settings`, {
    method: 'POST', body, redirect: 'manual',
    headers: { cookie: session.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
}

const post = (token) => fetch(`${base}/api/ecount-sync`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}` },
  body: '일자-No.,거래처명,연락처,품목명\n2026/12/01 -1,고객,010-4000-0001,[SF]T-A013\n',
});

test('토큰이 없으면 입구는 닫혀 있다(404)', async () => {
  assert.equal((await post(TOKEN)).status, 404);
});

test('너무 짧은 토큰은 넣지 않고, 다른 설정은 저장된다', async () => {
  const session = await login();
  const res = await saveSettings(session, { ecount_sync_token: 'short', daily_send_limit: '7' });
  assert.match(res.headers.get('location'), /f=saved_token_bad/);
  assert.equal(getSetting('ecount_sync_token'), '');
  assert.equal(getSetting('daily_send_limit'), '7');
});

test('설정 화면에서 넣은 토큰으로 입구가 열리고, 화면에는 다시 보이지 않는다', async () => {
  const session = await login();
  const res = await saveSettings(session, { ecount_sync_token: `  ${TOKEN}  ` });
  assert.match(res.headers.get('location'), /f=saved$/);
  assert.equal((await post(TOKEN)).status, 200);
  assert.equal((await post('wrong-token-wrong-token-wrong')).status, 401);

  const { html } = await login();
  assert.ok(!html.includes(TOKEN), '토큰 값이 화면에 노출되면 안 된다');
  assert.match(html, /연결 준비됨/);
});

test('빈 칸으로 저장하면 기존 토큰이 유지되고, 지우기를 체크하면 닫힌다', async () => {
  const session = await login();
  await saveSettings(session, {});
  assert.equal((await post(TOKEN)).status, 200);
  await saveSettings(session, { ecount_sync_token_clear: '1' });
  assert.equal((await post(TOKEN)).status, 404);
});

test('대시보드에 연락처 확인 필요 건과 등록하지 못한 전표가 같이 보인다', async () => {
  const { setSetting } = require('../src/db');
  const session = await login();
  await saveSettings(session, { ecount_sync_token: TOKEN, ecount_sync_mode: 'commit' });
  const body = ['일자-No.,거래처명,연락처,품목명',
    '2026/12/02 -1,섞인고객,김소장 010-4000-0011,[SF]T-A013',
    '2026/12/02 -2,번호없는고객,031-000-0000,[SF]T-A013'].join('\n');
  const data = await (await fetch(`${base}/api/ecount-sync`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body,
  })).json();
  assert.equal(data.held, 1);
  assert.equal(data.problems.length, 1);

  const dash = await (await fetch(`${base}/admin`, { headers: { cookie: session.cookie } })).text();
  assert.match(dash, /연락처 확인이 필요한 주문이 <b>1건/);
  assert.match(dash, /등록하지 못한 전표 1건/);
  assert.match(dash, /번호없는고객/);

  const list = await (await fetch(`${base}/admin/projects?filter=phone_check`, { headers: { cookie: session.cookie } })).text();
  assert.match(list, /2026\/12\/02 -1/);
  assert.doesNotMatch(list, /2026\/12\/02 -2/);
  setSetting('ecount_sync_mode', 'preview');
});
