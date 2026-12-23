'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { useTempData } = require('./helper');
useTempData('sync');

const TOKEN = 'test-sync-token-0123456789abcdef';
process.env.STONEKIM_SYNC_TOKEN = TOKEN;

const { getDb, setSetting } = require('../src/db');
const { createServer, bootstrap } = require('../server');
const { toDateString } = require('../src/util');

let server;
let base;

test.before(async () => {
  bootstrap();
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

// 오늘 기준 상대 날짜 (날짜를 박아두면 그날이 지나 테스트가 깨진다)
const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return toDateString(d); };
const slip = (n, no) => `${plusDays(n).replace(/-/g, '/')} -${no}`;

function csv(lines) {
  return ['일자-No.,거래처명,연락처,품목명,수량,금액합계,담당자', ...lines].join('\n');
}

function post(body, token = TOKEN) {
  return fetch(`${base}/api/ecount-sync`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/csv; charset=utf-8' },
    body,
  });
}

const project = (order) => getDb().prepare('SELECT * FROM projects WHERE order_number = ?').get(order);

test('토큰이 틀리면 401, 없으면 거절', async () => {
  assert.equal((await post(csv([]), 'wrong-token-wrong-token-wrong')).status, 401);
  const res = await fetch(`${base}/api/ecount-sync`, { method: 'POST', body: 'x' });
  assert.equal(res.status, 401);
});

test('미리보기 모드(기본값): 등록하지 않고 미리보기 묶음만 남긴다', async () => {
  const order = slip(-1, 1);
  const res = await post(csv([`${order},미리보기고객,010-3000-0001,[SF]T-A013,2,"100,000",김우금`]));
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.mode, 'preview');
  assert.equal(data.valid, 1);
  assert.equal(project(order), undefined, '미리보기에서는 주문이 생기지 않는다');

  // 다음 날 또 보내면 어제 묶음은 치워지고 하나만 남는다
  const again = await (await post(csv([`${order},미리보기고객,010-3000-0001,[SF]T-A013,2,"100,000",김우금`]))).json();
  const previews = getDb()
    .prepare("SELECT batch_id FROM import_batches WHERE status = 'PREVIEW' AND created_by = 'ecount-sync'")
    .all();
  assert.deepEqual(previews.map((p) => p.batch_id), [again.batch_id]);
});

test('바로 등록 모드: 깨끗한 건은 예약, 연락처가 섞인 건은 발송 보류', async () => {
  setSetting('ecount_sync_mode', 'commit');
  const clean = slip(-2, 11);
  const mixed = slip(-2, 12);
  const noPhone = slip(-2, 13);
  const res = await post(csv([
    `${clean},깨끗한고객,010-3000-0011,[SF]S-K055,4,"968,000",김우금`,
    `${mixed},섞인고객,"홍길동 010-3000-0012 / 010-3000-0099",[SF]T-A072,1,"50,000",유송희`,
    `${noPhone},번호없는고객,031-000-0000,[SF]T-A015,1,"50,000",유송희`,
  ]));
  const data = await res.json();
  assert.equal(data.mode, 'commit');
  assert.equal(data.created, 2);
  assert.equal(data.held, 1);
  assert.equal(data.problems.length, 1, '휴대폰 번호 없는 건은 문제로 보고');
  assert.equal(data.problems[0].order_number, noPhone);

  assert.equal(project(clean).message_excluded, 0);
  const scheduled = getDb()
    .prepare("SELECT COUNT(*) AS c FROM messages WHERE project_id = ? AND status = 'SCHEDULED'")
    .get(project(clean).project_id).c;
  assert.ok(scheduled >= 1, '깨끗한 건은 1차가 예약된다');

  assert.equal(project(mixed).message_excluded, 1);
  assert.match(project(mixed).excluded_reason, /연락처 확인/);
  assert.equal(project(noPhone), undefined);
});

test('같은 기간을 다시 보내도 중복 등록되지 않는다', async () => {
  const order = slip(-2, 11);
  const data = await (await post(csv([`${order},깨끗한고객,010-3000-0011,[SF]S-K055,4,"968,000",김우금`]))).json();
  assert.equal(data.created, 0);
  assert.equal(data.already_registered, 1);
  assert.equal(data.problems.length, 0, '이미 등록된 건은 문제로 보지 않는다');
});

test('제외 명단은 자동 등록에도 그대로 적용된다', async () => {
  setSetting('exclude_list', '대리점');
  const order = slip(-1, 21);
  const data = await (await post(csv([`${order},김포대리점,010-3000-0021,[SF]S-K055,1,"10,000",김우금`]))).json();
  assert.equal(data.excluded_by_list, 1);
  assert.equal(project(order).message_excluded, 1);
  assert.match(project(order).excluded_reason, /제외 명단/);
  setSetting('exclude_list', '');
});

test('마이너스 금액(취소 전표)은 원래 주문의 발송을 막는다', async () => {
  const order = slip(-2, 11);
  const data = await (await post(csv([`${order.replace(/-11$/, '-31')},깨끗한고객,010-3000-0011,[SF]S-K055,-4,"-968,000",김우금`]))).json();
  assert.equal(data.canceled, 1);
  assert.equal(project(order).message_excluded, 1);
});

test('필수 열이 없으면 400', async () => {
  const res = await post('일자-No.,거래처명\n2026/01/01 -1,누구\n');
  assert.equal(res.status, 400);
});

test("후속 열이 '1차만' 이면 1차 뒤 2차를 예약하지 않는다", async () => {
  const scheduler = require('../src/scheduler');
  setSetting('ecount_sync_mode', 'commit');
  setSetting('dedupe_days', '0');
  const oldOrder = slip(-60, 41);
  const newOrder = slip(-3, 42);
  const body = ['일자-No.,거래처명,연락처,품목명,후속',
    `${oldOrder},지난고객,010-3000-0041,[SF]T-A013,1차만`,
    `${newOrder},이번달고객,010-3000-0042,[SF]T-A013,`].join('\n');
  const data = await (await post(body)).json();
  assert.equal(data.created, 2);
  assert.equal(project(oldOrder).followup_off, 1);
  assert.equal(project(newOrder).followup_off, 0);

  // 1차가 나갔다고 치고 후속을 예약해 본다
  const sentAt = new Date().toISOString();
  assert.equal(scheduler.scheduleFollowUp(project(oldOrder).project_id, 'FIRST', sentAt), null);
  assert.ok(scheduler.scheduleFollowUp(project(newOrder).project_id, 'FIRST', sentAt));
});

test('지난 판매분(kind=backfill)은 바로 등록 설정이어도 미리보기로만 남고, 매일 묶음이 치우지 않는다', async () => {
  setSetting('ecount_sync_mode', 'commit');
  const order = slip(-90, 51);
  const res = await fetch(`${base}/api/ecount-sync?kind=backfill`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    body: csv([`${order},일괄고객,010-3000-0051,[SF]T-A013,1,"1,000",김우금`]),
  });
  const data = await res.json();
  assert.equal(data.mode, 'preview');
  assert.equal(project(order), undefined);
  setSetting('ecount_sync_mode', 'preview');
  await post(csv([`${slip(-1, 52)},매일고객,010-3000-0052,[SF]T-A013,1,"1,000",김우금`]));
  const kept = getDb().prepare('SELECT status, file_name FROM import_batches WHERE batch_id = ?').get(data.batch_id);
  assert.equal(kept.status, 'PREVIEW');
  assert.match(kept.file_name, /지난 판매분/);
});
