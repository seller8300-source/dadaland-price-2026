'use strict';
const crypto = require('node:crypto');
const { getDb, getSetting, setSetting, audit } = require('../db');
const http = require('../http');
const importer = require('../import');
const { toDateString } = require('../util');

/*
 * 사무실 PC(stonekim-alert/photo_sync.py)가 이카운트 판매 전표를 읽어 이리로 보낸다.
 *
 * 이카운트 오픈 API 에는 판매 "조회"가 없어서, PC 가 크롬으로 판매조회 화면을 읽는다.
 * 여기서는 그 결과를 엑셀 업로드와 똑같은 길(parseUpload → saveBatch → commitBatch)로 넣는다.
 * 발송 안전장치(허용번호·일일한도·제외명단·중복)는 전부 발송 시점에 검사하므로
 * 자동 등록이라고 해서 안전장치를 건너뛰는 일은 없다.
 */

const SYNC_USER = 'ecount-sync';
const SYNC_FILE_PREFIX = '이카운트 자동';
const MAX_SYNC_BYTES = 2 * 1024 * 1024;

// 직원이 미리보기에서 눈으로 거르던 경고들. 자동 등록에서는 이 건들을 발송 보류로 둔다.
const HOLD_WARNINGS = {
  PHONE_EXTRACTED: '자동 등록 · 연락처 확인 필요',
  NAME_IS_PHONE: '자동 등록 · 거래처명이 전화번호',
};

// Render 환경변수가 우선이고, 없으면 관리자 설정 화면에서 넣은 값을 쓴다.
// (Render 계정에 들어갈 수 없는 관리자도 연결을 켜고 끌 수 있게)
function token() {
  return String(process.env.STONEKIM_SYNC_TOKEN || getSetting('ecount_sync_token', '') || '').trim();
}

/** 길이가 달라도 시간 차이로 토큰이 새지 않게 해시끼리 비교한다. */
function tokenOk(req) {
  const expected = token();
  if (expected.length < 24) return false;
  const header = String(req.headers.authorization || '');
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function syncMode() {
  return getSetting('ecount_sync_mode', 'preview') === 'commit' ? 'commit' : 'preview';
}

function holdReason(row) {
  for (const warning of row.warnings || []) {
    if (HOLD_WARNINGS[warning.code]) return HOLD_WARNINGS[warning.code];
  }
  return null;
}

/**
 * 미리보기 모드에서는 매일 새 묶음이 쌓인다. 직원이 아직 안 본 이전 자동 묶음은
 * 오늘 묶음과 내용이 겹치므로 치워서, 엑셀 업로드 화면에 "이어서 확인"이 하나만 남게 한다.
 */
function discardOldPreviews(exceptBatchId) {
  getDb()
    .prepare(
      `UPDATE import_batches SET status = 'DISCARDED'
        WHERE status = 'PREVIEW' AND created_by = ? AND batch_id <> ?
          AND file_name LIKE ?`
    )
    // 지난 판매분 일괄 묶음은 사람이 확인할 때까지 남겨 둔다 — 매일 묶음만 치운다
    .run(SYNC_USER, exceptBatchId, `${SYNC_FILE_PREFIX}%`);
}

function rowProblems(rows) {
  return rows
    .filter((row) => !row.valid && !row.canceled && !(row.errors || []).some((e) => e.code === 'DUP_DB'))
    .slice(0, 30)
    .map((row) => ({
      order_number: row.order_number,
      customer_name: row.customer_name,
      reason: (row.errors || []).map((e) => e.text).join(', '),
    }));
}

async function handleSync(req, res) {
  if (req.method !== 'POST') return http.text(res, 'POST only', 405);
  const buffer = await http.readBody(req, res, MAX_SYNC_BYTES);
  if (!buffer) return true;

  let parsed;
  try {
    parsed = importer.parseUpload(buffer, 'ecount-sync.csv');
  } catch (err) {
    return http.json(res, { ok: false, error: err.message }, 400);
  }
  // 출고일 열은 없어도 된다 — 엑셀 업로드와 같이 '일자-No.' 앞의 날짜를 쓴다.
  const missing = parsed.missingRequired.filter((field) => field !== 'ship_date');
  if (missing.length) {
    return http.json(res, { ok: false, error: `필수 열 없음: ${missing.join(', ')}` }, 400);
  }

  // 지난 판매분을 한꺼번에 보낼 때(?kind=backfill)는 설정과 상관없이 항상 미리보기로만 둔다.
  // 수백 명에게 한 번에 나가는 일이라 사람이 화면에서 보고 '등록'을 눌러야 한다.
  const backfill = new URL(req.url, 'http://x').searchParams.get('kind') === 'backfill';
  const mode = backfill ? 'preview' : syncMode();
  const fileName = backfill
    ? `이카운트 일괄 (지난 판매분) ${toDateString(new Date())}`
    : `${SYNC_FILE_PREFIX} ${toDateString(new Date())}`;
  const batchId = importer.saveBatch({
    fileName, rows: parsed.rows, summary: parsed.summary, username: SYNC_USER,
  });
  const already = parsed.rows.filter((row) => (row.errors || []).some((e) => e.code === 'DUP_DB')).length;
  // 대시보드에서 '등록하지 못한 전표'를 보여주기 위해 마지막 매일 동기화 결과를 남긴다
  // (텔레그램만으로는 놓치기 쉬워서 화면에서도 한 번 더 보이게)
  const problems = rowProblems(parsed.rows);
  if (!backfill) {
    setSetting('ecount_sync_last', JSON.stringify({ at: new Date().toISOString(), problems }));
  }
  const base = {
    ok: true,
    mode,
    batch_id: batchId,
    total: parsed.summary.total,
    valid: parsed.summary.valid,
    already_registered: already,
    canceled_rows: parsed.summary.canceled,
    problems,
  };

  if (mode === 'preview') {
    if (!backfill) discardOldPreviews(batchId);
    audit(null, 'ECOUNT_SYNC', batchId, `preview total=${base.total} valid=${base.valid}`, http.clientIp(req));
    return http.json(res, base);
  }

  const result = importer.commitBatch(batchId, { holdReason });
  if (!result.ok) return http.json(res, { ...base, ok: false, error: result.error }, 500);
  audit(
    null, 'ECOUNT_SYNC', batchId,
    `commit created=${result.created} held=${result.held} scheduled=${result.scheduled}`,
    http.clientIp(req)
  );
  return http.json(res, {
    ...base,
    created: result.created,
    held: result.held,
    excluded_by_list: result.excluded_by_list,
    scheduled: result.scheduled,
    canceled: result.canceled,
  });
}

/**
 * /api/ecount-sync 만 처리한다. 토큰이 설정돼 있지 않으면 이 주소는 없는 것처럼 404 를 준다.
 */
async function handle(req, res, url) {
  if (url.pathname !== '/api/ecount-sync') return false;
  if (!token()) return http.text(res, '페이지를 찾을 수 없습니다.', 404);
  if (!tokenOk(req)) return http.json(res, { ok: false, error: 'unauthorized' }, 401);
  return handleSync(req, res);
}

module.exports = { handle, holdReason, syncMode, token, SYNC_USER, MIN_TOKEN_LENGTH: 24 };
