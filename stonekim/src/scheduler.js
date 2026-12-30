'use strict';
const { getDb, getSetting } = require('./db');
const { deliver } = require('./messaging');
const templates = require('./templates');
const rewardTiers = require('./reward');
const spec = require('./spec');
const { dateStringPlusDays, isoPlusDaysAtHour, nowIso, toDateString, normalizePhone } = require('./util');

/** 발송 단계 전이: 1차 → (+7일) 2차 → (+14일) 최종 → 종료 */
const NEXT_TYPE = { GUIDE: null, FIRST: 'SECOND', SECOND: 'FINAL', FINAL: null };
const FOLLOWUP_DAYS = { SECOND: 7, FINAL: 14 };
const SENT_STATUS = { FIRST: 'SENT_1', SECOND: 'SENT_2', FINAL: 'SENT_FINAL' };
const STAGE_ORDER = { FIRST: 1, SECOND: 2, FINAL: 3 };

/** 자동 발송이 더 이상 필요 없는 상태 */
const STOP_STATUSES = new Set(['PHOTO_SUBMITTED']);

/**
 * 자동 발송 단계 수 (1~3).
 * 알림톡 템플릿이 1·2차만 승인된 경우 2로 두면 최종 메시지를 예약하지 않는다.
 */
function stageLimit() {
  const value = Number(getSetting('send_stages', '3'));
  if (!Number.isFinite(value)) return 3;
  return Math.min(3, Math.max(1, Math.round(value)));
}

function stageEnabled(messageType) {
  return (STAGE_ORDER[messageType] || 1) <= stageLimit();
}

function sendHour() {
  const h = Number(getSetting('send_hour_kst', '10'));
  return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 10;
}

function baseUrl() {
  return (process.env.STONEKIM_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

function uploadUrl(token) {
  return `${baseUrl()}/project/upload/${token}`;
}

/**
 * 1차 메시지 발송 예정 시각.
 * - 시공예정일이 있으면 시공예정일 +2일
 * - 없으면 출고일 + first_delay_days (기본 7일, 설정에서 변경)
 */
function firstDelayDays() {
  const value = Math.round(Number(getSetting('first_delay_days', '7')));
  return Number.isFinite(value) ? Math.min(60, Math.max(0, value)) : 7;
}

function computeFirstScheduleAt(project, hour = 10) {
  if (project.installation_date) return dateStringPlusDays(project.installation_date, 2, hour);
  return dateStringPlusDays(project.ship_date, firstDelayDays(), hour);
}

/** 후속 메시지 발송 예정 시각 (직전 발송 시각 기준) */
function computeFollowUpAt(nextType, prevSentAtIso, hour = 10) {
  const days = FOLLOWUP_DAYS[nextType];
  if (!days) return null;
  return isoPlusDaysAtHour(prevSentAtIso, days, hour);
}

/**
 * 발송 허용 번호 목록.
 * 값이 있으면 이 번호들에만 발송한다(대표 번호 실전 테스트 중 고객 오발송 방지).
 * @returns {string[]} 빈 배열이면 제한 없음
 */
function allowlist() {
  return String(getSetting('send_allowlist', ''))
    .split(/[,\s]+/)
    .map((value) => normalizePhone(value))
    .filter(Boolean);
}

function isAllowed(phone) {
  const allowed = allowlist();
  if (!allowed.length) return true;
  return allowed.includes(normalizePhone(phone));
}


/**
 * 발송 제외 명단 (대리점·파트너 등).
 * 한 줄에 하나씩, 휴대폰번호 또는 거래처명 일부를 적는다.
 */
function excludeList() {
  return String(getSetting('exclude_list', ''))
    .split(/[\r\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * 이 고객이 제외 대상인지 본다.
 * @returns {string|null} 제외 사유 (걸린 항목), 해당 없으면 null
 */
function excludedReasonFor({ phone, customer_name, site_name }) {
  const entries = excludeList();
  if (!entries.length) return null;
  const normalized = normalizePhone(phone);
  const haystack = `${customer_name || ''} ${site_name || ''}`.toLowerCase();
  for (const entry of entries) {
    const asPhone = normalizePhone(entry);
    if (asPhone && normalized && asPhone === normalized) return `발송 제외 명단 (${entry})`;
    // 번호가 아니면 거래처명·현장명에 그 말이 들어 있는지로 본다
    if (!asPhone && entry.length >= 2 && haystack.includes(entry.toLowerCase())) {
      return `발송 제외 명단 (${entry})`;
    }
  }
  return null;
}

function dedupeDays() {
  const value = Number(getSetting('dedupe_days', '30'));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 같은 번호로 최근에 이미 보냈는지 본다 (한 업체가 여러 건 주문해도 반복 발송하지 않는다).
 * @returns {{project_id:number, sent_at:string}|null} 최근 발송 건
 */
function recentSendTo(phone, exceptProjectId = null, messageType = 'FIRST') {
  const days = dedupeDays();
  if (!days || !phone) return null;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  // 시방서는 시방서끼리, 사진 요청은 사진 요청끼리 센다.
  // 시방서를 받았다고 사진 요청까지 막으면 안 된다.
  const types = messageType === 'GUIDE' ? ['GUIDE'] : ['FIRST', 'SECOND', 'FINAL'];
  const placeholders = types.map(() => '?').join(',');
  return (
    getDb()
      .prepare(
        `SELECT m.project_id, m.sent_at, m.message_type FROM messages m
           JOIN projects p ON p.project_id = m.project_id
           JOIN customers c ON c.customer_id = p.customer_id
          WHERE c.phone = ? AND m.status IN ('SENT','SENT_SMS')
            AND m.message_type IN (${placeholders})
            AND m.sent_at >= ?
            AND (? IS NULL OR m.project_id != ?)
          ORDER BY m.sent_at DESC LIMIT 1`
      )
      .get(normalizePhone(phone), ...types, since, exceptProjectId, exceptProjectId) || null
  );
}

function getProject(projectId) {
  return getDb().prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
}

function hasPhotos(projectId) {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS c FROM photos WHERE project_id = ?')
    .get(projectId);
  return row.c > 0;
}

/** 해당 주문에 예약된 메시지가 있는지 */
function pendingMessage(projectId) {
  return getDb()
    .prepare("SELECT * FROM messages WHERE project_id = ? AND status = 'SCHEDULED' ORDER BY scheduled_at LIMIT 1")
    .get(projectId);
}

function insertScheduled(projectId, messageType, scheduledAt) {
  const db = getDb();
  db.prepare(
    `INSERT INTO messages (project_id, message_type, scheduled_at, status, created_at)
     VALUES (?, ?, ?, 'SCHEDULED', ?)`
  ).run(projectId, messageType, scheduledAt, nowIso());
  return db.prepare('SELECT last_insert_rowid() AS id').get().id;
}

/**
 * 1차 메시지를 예약한다. 이미 예약/발송 이력이 있거나 발송 제외·사진등록 상태면 예약하지 않는다.
 * @returns {number|null} message_id
 */
function scheduleFirstMessage(projectId) {
  const project = getProject(projectId);
  if (!project) return null;
  if (project.message_excluded) return null;
  if (STOP_STATUSES.has(project.status)) return null;

  const existing = getDb()
    .prepare("SELECT COUNT(*) AS c FROM messages WHERE project_id = ? AND message_type = 'FIRST'")
    .get(projectId);
  if (existing.c > 0) return null;

  const at = computeFirstScheduleAt(project, sendHour());
  if (!at) return null;
  return insertScheduled(projectId, 'FIRST', at);
}


/**
 * 시방서 안내 예약 (주문 등록 직후).
 * 이미 출고된 과거 건에 "시공 전 확인하세요" 를 보내면 안 되므로
 * 출고(예정)일이 오늘 이후인 주문에만 예약한다.
 */
function scheduleSpecGuide(projectId, now = new Date()) {
  if (!spec.enabled()) return null;
  const project = getProject(projectId);
  if (!project) return null;
  if (project.message_excluded) return null;
  if (STOP_STATUSES.has(project.status)) return null;
  // 앞으로 출고될 건만. 지난 출고건은 이미 시공이 끝났을 수 있다.
  if (!project.ship_date || project.ship_date < toDateString(now)) return null;

  const existing = getDb()
    .prepare("SELECT COUNT(*) AS c FROM messages WHERE project_id = ? AND message_type = 'GUIDE'")
    .get(projectId);
  if (existing.c > 0) return null;

  // 자재를 받자마자 봐야 하므로 다음 발송창에 바로 내보낸다.
  return insertScheduled(projectId, 'GUIDE', nowIso());
}

/** 다음 단계 메시지 예약 (직전 발송 완료 직후 호출) */
function scheduleFollowUp(projectId, prevType, prevSentAt) {
  const nextType = NEXT_TYPE[prevType];
  if (!nextType) return null;
  if (!stageEnabled(nextType)) return null; // 설정한 단계까지만 자동 발송
  const project = getProject(projectId);
  if (!project || project.message_excluded || STOP_STATUSES.has(project.status)) return null;
  if (project.followup_off) return null; // '1차만' 으로 등록된 지난 주문
  const at = computeFollowUpAt(nextType, prevSentAt, sendHour());
  if (!at) return null;
  return insertScheduled(projectId, nextType, at);
}

/**
 * 예약된 자동 메시지를 모두 취소한다.
 * 사진 등록 시(CANCELED_PHOTO) 또는 관리자 중단 시(CANCELED_ADMIN) 호출.
 * @returns {number} 취소된 건수
 */
/**
 * 예약된 메시지를 취소한다.
 * onlyType 을 주면 그 단계만 취소한다. 시방서를 건너뛸 때 사진 요청까지
 * 같이 꺼지면 안 되므로 단계를 구분해야 한다.
 */
function cancelScheduled(projectId, reason = 'CANCELED_PHOTO', note = null, onlyType = null) {
  const db = getDb();
  const res = onlyType
    ? db
        .prepare(
          `UPDATE messages SET status = ?, failure_reason = COALESCE(?, failure_reason)
           WHERE project_id = ? AND status = 'SCHEDULED' AND message_type = ?`
        )
        .run(reason, note, projectId, onlyType)
    : db
        .prepare(
          `UPDATE messages SET status = ?, failure_reason = COALESCE(?, failure_reason)
           WHERE project_id = ? AND status = 'SCHEDULED'`
        )
        .run(reason, note, projectId);
  return res.changes;
}

/** 발송 대상 조회: 예약시각이 지났고 발송제외/사진등록이 아닌 메시지 */
function dueMessages(now = new Date()) {
  return getDb()
    .prepare(
      `SELECT m.*, p.status AS project_status, p.message_excluded, p.upload_token,
              c.phone AS phone, c.name AS customer_name
         FROM messages m
         JOIN projects  p ON p.project_id = m.project_id
         JOIN customers c ON c.customer_id = p.customer_id
        WHERE m.status = 'SCHEDULED' AND m.scheduled_at <= ?
        ORDER BY m.scheduled_at ASC`
    )
    .all(now.toISOString());
}

function markMessage(messageId, result, body, sentAt, toPhone = null) {
  getDb()
    .prepare(
      `UPDATE messages SET status = ?, channel = ?, sent_at = ?, failure_reason = ?, body = ?, provider_ref = ?,
              to_phone = COALESCE(?, to_phone)
       WHERE message_id = ?`
    )
    .run(result.status, result.channel, sentAt, result.error, body, result.ref, toPhone, messageId);
}

function setProjectStatus(projectId, status) {
  getDb()
    .prepare('UPDATE projects SET status = ?, updated_at = ? WHERE project_id = ?')
    .run(status, nowIso(), projectId);
}

/**
 * 예약 메시지 1건 발송.
 * 발송 직전에 사진 등록·발송제외 여부를 다시 확인한다 (절대 조건).
 */
async function sendScheduledMessage(row) {
  const project = getProject(row.project_id);
  if (!project) return { skipped: 'NO_PROJECT' };

  if (STOP_STATUSES.has(project.status) || hasPhotos(project.project_id)) {
    cancelScheduled(project.project_id, 'CANCELED_PHOTO', '사진 등록으로 자동 취소');
    return { skipped: 'PHOTO_SUBMITTED' };
  }
  if (project.message_excluded) {
    cancelScheduled(project.project_id, 'CANCELED_ADMIN', '발송 제외 대상');
    return { skipped: 'EXCLUDED' };
  }
  // 등록 뒤에 제외 명단에 추가한 업체도 자동 발송 직전에 한 번 더 거른다.
  const listedBy = excludedReasonFor({ phone: row.phone, customer_name: row.customer_name, site_name: project.site_name });
  if (listedBy) {
    getDb().prepare('UPDATE projects SET message_excluded = 1, updated_at = ? WHERE project_id = ?').run(nowIso(), project.project_id);
    cancelScheduled(project.project_id, 'CANCELED_ADMIN', listedBy);
    return { skipped: 'EXCLUDED_LIST' };
  }
  // 허용 번호 목록이 설정된 동안에는 그 외 번호로 나가지 않는다. 예약은 취소하지 않고 그대로 둔다.
  if (!isAllowed(row.phone)) {
    return { skipped: 'NOT_ALLOWLISTED' };
  }
  // 같은 업체가 여러 건 주문했다고 똑같은 메시지를 여러 번 받게 하지 않는다.
  // 시방서도 매번 같은 링크라서 반복해 보낼 이유가 없다.
  if (row.message_type === 'FIRST' || row.message_type === 'GUIDE') {
    const recent = recentSendTo(row.phone, row.project_id, row.message_type);
    if (recent) {
      cancelScheduled(
        project.project_id,
        'CANCELED_ADMIN',
        `최근 ${dedupeDays()}일 내 같은 번호로 발송한 건이 있어 생략`,
        row.message_type
      );
      return { skipped: 'DUPLICATE_RECENT' };
    }
  }

  const isGuide = row.message_type === 'GUIDE';
  const productGroup = isGuide ? spec.groupFor(project.product) : null;
  const link = isGuide ? spec.link() : uploadUrl(project.upload_token);
  const tiers = rewardTiers.current();
  const body = isGuide
    ? templates.guide(link, productGroup)
    : templates.buildBody(row.message_type, link, tiers);
  // 승인된 알림톡 템플릿의 치환변수 (템플릿 등록 시 아래 이름으로 신청한다)
  const variables = {
    '#{고객명}': row.customer_name || '고객',
    '#{토큰}': project.upload_token, // 버튼 URL 이 .../project/upload/#{토큰} 형태인 템플릿용
    '#{링크}': link,
    '#{최대리워드}': tiers.maxWords,
  };
  // 시방서 템플릿은 제품군만 쓴다. 빈 값으로 보내면 카카오가 발송을 거부한다.
  // 오픈채팅방 공지로 안내할 때는 문구에 제품군이 없으니 변수도 보내지 않는다.
  if (isGuide && !spec.viaChat()) variables['#{제품군}'] = productGroup || spec.FALLBACK;
  // 같은 메시지를 두 번 보내지 않도록, 보내기 직전에 '발송 중'으로 잡는다.
  // 이미 다른 처리가 잡아 갔으면(상태가 SCHEDULED 가 아니면) 건너뛴다.
  const claimed = getDb()
    .prepare("UPDATE messages SET status = 'SENDING' WHERE message_id = ? AND status = 'SCHEDULED'")
    .run(row.message_id).changes;
  if (!claimed) return { skipped: 'ALREADY_TAKEN', message_id: row.message_id };
  const result = await deliver({ phone: row.phone, body, messageType: row.message_type, variables });
  const sentAt = nowIso();
  markMessage(row.message_id, result, body, sentAt, row.phone);

  if (result.status === 'SENT' || result.status === 'SENT_SMS') {
    const nextStatus = SENT_STATUS[row.message_type];
    if (nextStatus) setProjectStatus(project.project_id, nextStatus);
    scheduleFollowUp(project.project_id, row.message_type, sentAt);
  }
  return { sent: result.status, message_id: row.message_id };
}

/** 오늘(KST) 실제로 발송된 건수 */
function sentToday(now = new Date()) {
  const today = toDateString(now);
  const start = dateStringPlusDays(today, 0, 0);
  const end = dateStringPlusDays(today, 1, 0);
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS c FROM messages
        WHERE status IN ('SENT','SENT_SMS') AND sent_at >= ? AND sent_at < ?`
    )
    .get(start, end).c;
}

/** 일일 발송 한도 (0 = 무제한). 소규모 오픈·대량발송 사고 방지용 안전장치. */
function dailyLimit() {
  const value = Number(getSetting('daily_send_limit', '0'));
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * 예약 시각이 지난 메시지를 처리한다.
 * 일일 한도가 설정되어 있으면 남은 건수만 발송하고 나머지는 예약 상태로 남긴다.
 */
async function processDue(now = new Date()) {
  let rows = dueMessages(now);
  const limit = dailyLimit();
  if (limit) {
    const remaining = Math.max(0, limit - sentToday(now));
    if (rows.length > remaining) {
      console.log(`[scheduler] 일일 한도(${limit}건) 도달 · ${rows.length - remaining}건은 다음 처리로 미룸`);
      rows = rows.slice(0, remaining);
    }
  }
  const results = [];
  for (const row of rows) {
    try {
      results.push(await sendScheduledMessage(row));
    } catch (err) {
      markMessage(
        row.message_id,
        { status: 'FAILED', channel: null, error: `처리 오류: ${err.message}`, ref: null },
        null,
        nowIso()
      );
      results.push({ error: err.message, message_id: row.message_id });
    }
  }
  return results;
}

/* --------------------------------------------- 잔액 부족으로 실패한 건 다시 보내기 */

// 솔라피 충전금이 바닥나서 실패한 메시지. 번호나 문구 문제가 아니라 다시 보내면 나간다.
const BALANCE_FAIL_SQL = `m.status = 'FAILED' AND m.project_id IS NOT NULL
  AND (m.failure_reason LIKE '%NotEnoughBalance%' OR m.failure_reason LIKE '%잔액이 부족%')`;

function balanceFailures() {
  return getDb().prepare(`SELECT COUNT(*) AS c FROM messages m WHERE ${BALANCE_FAIL_SQL}`).get().c;
}

/**
 * 잔액 부족으로 실패한 건을 다시 예약한다. at 은 ISO 시각(지금 또는 다음 10시).
 * 발송 직전 확인(사진 등록·발송 제외·같은 번호 30일)은 그대로 다시 거친다.
 * 같은 주문에 이미 같은 종류의 예약이 있으면 건드리지 않는다.
 */
function requeueBalanceFailures(at) {
  const db = getDb();
  const rows = db.prepare(`SELECT m.message_id, m.project_id, m.message_type FROM messages m WHERE ${BALANCE_FAIL_SQL}`).all();
  const hasPending = db.prepare(
    "SELECT 1 FROM messages WHERE project_id = ? AND message_type = ? AND status = 'SCHEDULED' LIMIT 1"
  );
  const update = db.prepare(
    `UPDATE messages SET status = 'SCHEDULED', scheduled_at = ?, sent_at = NULL, channel = NULL,
            failure_reason = NULL, provider_ref = NULL
      WHERE message_id = ? AND status = 'FAILED'`
  );
  let n = 0;
  for (const r of rows) {
    if (hasPending.get(r.project_id, r.message_type)) continue;
    n += update.run(at, r.message_id).changes;
  }
  return n;
}

/**
 * 서버에는 실패로 남았지만 솔라피 발송내역에서 실제 도착이 확인된 1차를 '발송완료'로 바로잡는다.
 * 2차가 켜져 있는 주문은 그 발송 시각 기준으로 2차를 예약한다.
 * @param {string[]} orderNumbers 주문번호 (예: '2026/12/22 -39')
 * @param {string} sentAt 실제 발송 시각 ISO
 * @param {{followUp?: boolean}} [opts] followUp=false 면 2차를 예약하지 않고 그 주문의 후속을 끈다
 */
function markDelivered(orderNumbers, sentAt, { followUp = true } = {}) {
  const db = getDb();
  const result = { fixed: 0, followups: 0, not_found: [] };
  const findMsg = db.prepare(
    `SELECT m.message_id, m.project_id, m.message_type FROM messages m
       JOIN projects p ON p.project_id = m.project_id
      WHERE p.order_number = ? AND m.status = 'FAILED' AND m.message_type IN ('FIRST','SECOND','FINAL')
      ORDER BY m.message_id DESC LIMIT 1`
  );
  const fix = db.prepare(
    `UPDATE messages SET status = 'SENT', channel = 'ALIMTALK', sent_at = ?,
            failure_reason = '솔라피 발송내역으로 실제 도착 확인 (서버 기록 정정)'
      WHERE message_id = ? AND status = 'FAILED'`
  );
  for (const raw of orderNumbers) {
    const order = String(raw || '').trim();
    if (!order) continue;
    const m = findMsg.get(order);
    if (!m) { result.not_found.push(order); continue; }
    if (!fix.run(sentAt, m.message_id).changes) { result.not_found.push(order); continue; }
    result.fixed++;
    const project = getProject(m.project_id);
    if (project && !STOP_STATUSES.has(project.status)) setProjectStatus(m.project_id, SENT_STATUS[m.message_type]);
    if (!followUp) {
      // 이미 여러 통을 받은 고객이라 후속 안내는 보내지 않는다.
      db.prepare('UPDATE projects SET followup_off = 1, updated_at = ? WHERE project_id = ?').run(nowIso(), m.project_id);
      continue;
    }
    if (scheduleFollowUp(m.project_id, m.message_type, sentAt)) result.followups++;
  }
  return result;
}

/** 다음 오전 10시(KST). 지금이 10시 전이면 오늘 10시. */
function nextTenAm(now = new Date()) {
  const today = toDateString(now);
  const todayTen = dateStringPlusDays(today, 0, 10);
  return new Date(todayTen) > now ? todayTen : dateStringPlusDays(today, 1, 10);
}

/** 관리자 수동 발송 (지금 1차 발송 / 지금 재발송) */
async function sendNow(projectId, messageType = 'FIRST') {
  const project = getProject(projectId);
  if (!project) return { ok: false, error: '주문을 찾을 수 없습니다.' };
  if (project.message_excluded) return { ok: false, error: '발송 제외 대상입니다.' };
  if (STOP_STATUSES.has(project.status)) return { ok: false, error: '이미 사진이 등록된 주문입니다.' };

  const customerRow = getDb()
    .prepare('SELECT phone FROM customers WHERE customer_id = ?')
    .get(project.customer_id);
  if (!isAllowed(customerRow.phone)) {
    return { ok: false, error: '발송 허용 번호 목록에 없는 번호입니다. (설정 > 발송 허용 번호)' };
  }

  const customer = getDb()
    .prepare('SELECT * FROM customers WHERE customer_id = ?')
    .get(project.customer_id);

  // 예약되어 있던 동일 단계 메시지는 지금 발송으로 대체한다.
  const pending = getDb()
    .prepare("SELECT * FROM messages WHERE project_id = ? AND status = 'SCHEDULED' AND message_type = ?")
    .get(projectId, messageType);
  const messageId = pending
    ? pending.message_id
    : insertScheduled(projectId, messageType, nowIso());

  const row = {
    message_id: messageId,
    project_id: projectId,
    message_type: messageType,
    phone: customer.phone,
    customer_name: customer.name,
  };
  const res = await sendScheduledMessage(row);
  return { ok: true, ...res };
}

/** 사진 등록 시 호출: 상태 변경 + 예약 메시지 전부 취소 */
function onPhotoSubmitted(projectId) {
  setProjectStatus(projectId, 'PHOTO_SUBMITTED');
  getDb()
    .prepare('UPDATE projects SET photo_submitted_at = COALESCE(photo_submitted_at, ?), updated_at = ? WHERE project_id = ?')
    .run(nowIso(), nowIso(), projectId);
  const canceled = cancelScheduled(projectId, 'CANCELED_PHOTO', '사진 등록으로 자동 취소');
  // 리워드 검토 대기 행 생성
  getDb()
    .prepare(
      `INSERT INTO rewards (project_id, amount, status, created_at, updated_at)
       VALUES (?, 0, 'PENDING', ?, ?) ON CONFLICT(project_id) DO NOTHING`
    )
    .run(projectId, nowIso(), nowIso());
  return canceled;
}

let timer = null;

function startScheduler(intervalMs = 60000) {
  if (timer) return timer;
  // 2026-12-29: 400건을 한 번에 보내는 동안 1분 뒤 다음 처리가 겹쳐 돌아 같은 고객에게 두 번씩 나갔다.
  // 앞 처리가 끝나기 전에는 다음 처리를 시작하지 않는다.
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const res = await processDue(new Date());
      const sent = res.filter((r) => r.sent).length;
      if (sent > 0) console.log(`[scheduler] ${sent}건 발송 처리`);
    } catch (err) {
      console.error('[scheduler] 오류:', err.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  return timer;
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  NEXT_TYPE,
  FOLLOWUP_DAYS,
  SENT_STATUS,
  baseUrl,
  uploadUrl,
  computeFirstScheduleAt,
  firstDelayDays,
  computeFollowUpAt,
  scheduleFirstMessage,
  scheduleSpecGuide,
  scheduleFollowUp,
  cancelScheduled,
  dueMessages,
  pendingMessage,
  processDue,
  sendScheduledMessage,
  sendNow,
  balanceFailures,
  requeueBalanceFailures,
  markDelivered,
  nextTenAm,
  onPhotoSubmitted,
  startScheduler,
  stopScheduler,
  sendHour,
  excludeList,
  excludedReasonFor,
  dedupeDays,
  recentSendTo,
  sentToday,
  dailyLimit,
  allowlist,
  isAllowed,
  stageLimit,
  stageEnabled,
  STAGE_ORDER,
};
