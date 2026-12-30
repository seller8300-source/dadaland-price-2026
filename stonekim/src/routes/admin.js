'use strict';
const fs = require('node:fs');
const { getDb, getSetting, setSetting, audit } = require('../db');
const http = require('../http');
const auth = require('../auth');
const multipart = require('../multipart');
const photosLib = require('../photos');
const scheduler = require('../scheduler');
const importer = require('../import');
const stats = require('../stats');
const templates = require('../templates');
const rewardTiers = require('../reward');
const messaging = require('../messaging');
const view = require('../views/admin');
const zip = require('../zip');
const { nowIso, normalizePhone, normalizeDate, formatPhone, randomToken, toDateString } = require('../util');

// 관리자만 들어갈 수 있는 화면
const OWNER_ONLY = ['/admin/settings', '/admin/test-send', '/admin/users'];

const PAGE_SIZE = 30;
const MAX_FORM_BYTES = 1024 * 256;
const MAX_UPLOAD_BYTES = Number(process.env.STONEKIM_MAX_UPLOAD_BYTES || 120 * 1024 * 1024);

/** 안전한 플래시 메시지 (임의 문자열을 URL 로 실어 나르지 않는다) */
const FLASH = {
  saved: () => ['ok', '저장했습니다.'],
  saved_token_bad: () => ['err', '다른 설정은 저장했지만, 연결 토큰은 너무 짧거나 띄어쓰기가 있어 넣지 않았습니다. photo_sync.ini 의 token 값을 그대로 붙여넣으세요.'],
  sent: (n) => ['ok', `메시지를 발송했습니다.${n ? ` (${n})` : ''}`],
  send_failed: () => ['err', '발송에 실패했습니다. 발송 로그를 확인해 주세요.'],
  stopped: (n) => ['ok', `예약된 메시지 ${n || 0}건을 중단했습니다.`],
  excluded: () => ['ok', '자동 메시지 발송 제외로 설정했습니다.'],
  included: () => ['ok', '자동 메시지 발송 제외를 해제했습니다.'],
  rescheduled: () => ['ok', '시공예정일을 변경하고 1차 메시지를 다시 예약했습니다.'],
  photo_added: (n) => ['ok', `사진 ${n || 0}장을 등록했습니다.`],
  photo_error: () => ['err', '사진 등록에 실패했습니다. 파일 형식과 용량을 확인해 주세요.'],
  reward_saved: () => ['ok', '리워드 정보를 저장했습니다.'],
  reviewed: () => ['ok', '검수 결과를 반영했습니다.'],
  zip_empty: () => ['err', '받을 사진이 없습니다. 고른 조건(BEST·사용가능, 기간)을 확인해 주세요.'],
  // kind: 1 = 사용불가, 2 = 사용가능 (flashFrom 이 숫자로만 넘겨 준다)
  review_all: (n, kind) => ['ok', `남은 사진 ${n || 0}장을 ${kind === 1 ? '사용불가로' : '사용가능으로'} 정리했습니다.`],
  imported: (created, scheduled) => [
    'ok',
    `${created || 0}건을 등록했습니다. (자동발송 예약 ${scheduled || 0}건)`,
  ],
  imported_with_cancel: (created, canceled) => [
    'ok',
    `${created || 0}건을 등록하고, 취소 전표 ${canceled || 0}건은 자동 발송을 중단했습니다.`,
  ],
  import_hold: (created) => ['ok', `${created || 0}건을 등록했습니다. 자동발송은 보류 상태입니다.`],
  import_error: () => ['err', '엑셀 파일을 읽을 수 없습니다. 형식을 확인해 주세요.'],
  discarded: () => ['info', '업로드를 취소했습니다.'],
  forbidden: () => ['err', '관리자만 들어갈 수 있는 화면입니다.'],
  password_mismatch: () => ['err', '새 비밀번호 두 칸이 서로 다릅니다.'],
  user_bad_name: () => ['err', '아이디는 영문 소문자·숫자·._- 조합 3~30자로 지어주세요.'],
  user_exists: () => ['err', '이미 있는 아이디입니다.'],
  user_missing: () => ['err', '해당 계정을 찾을 수 없습니다.'],
  user_self: () => ['err', '본인 계정은 여기서 바꿀 수 없습니다. 비밀번호 변경 화면을 쓰세요.'],
  user_last_owner: () => ['err', '마지막 관리자 계정은 끌 수 없습니다.'],
  user_now_owner: () => ['ok', '관리자로 바꿨습니다. 다시 로그인하면 설정 메뉴가 보입니다.'],
  user_now_staff: () => ['ok', '직원으로 바꿨습니다. 설정 메뉴가 더 이상 보이지 않습니다.'],
  user_enabled: () => ['ok', '계정을 다시 사용하도록 했습니다.'],
  user_disabled: () => ['ok', '계정 사용을 중지했습니다. 로그인되어 있던 세션도 끊었습니다.'],
  manual_created: () => ['ok', '주문을 등록했습니다.'],
  test_sent: () => ['ok', '테스트 메시지를 발송했습니다.'],
  test_failed: () => ['err', '테스트 발송에 실패했습니다. 번호와 발송 설정을 확인해 주세요.'],
  test_not_allowed: () => [
    'err',
    '발송 허용 번호에 없는 번호입니다. 설정의 발송 허용 번호에 추가하거나 그 번호로 테스트하세요.',
  ],
  password_changed: () => ['ok', '비밀번호를 변경했습니다. 다시 로그인해 주세요.'],
  password_failed: () => ['err', '현재 비밀번호가 올바르지 않거나 새 비밀번호가 너무 짧습니다.'],
  csrf: () => ['err', '요청이 만료되었습니다. 다시 시도해 주세요.'],
  not_found: () => ['err', '대상을 찾을 수 없습니다.'],
  marked: (n, miss) => ['ok', `${n || 0}건을 발송완료로 바로잡았습니다.${miss ? ` (주문번호를 못 찾았거나 실패 상태가 아닌 건 ${miss}건)` : ''}`],
  mark_bad_time: () => ['err', '발송 시각을 2026-12-29 10:01 처럼 적어 주세요.'],
  requeued: (n) => ['ok', `잔액 부족으로 실패한 ${n || 0}건을 다시 예약했습니다. 발송 직전에 사진 등록·제외 명단·중복 번호를 다시 확인합니다.`],
  excluded_blocked: () => ['err', '발송 제외 또는 사진 등록 상태라 발송하지 않았습니다.'],
};

function flashFrom(url) {
  const code = url.searchParams.get('f');
  if (!code || !FLASH[code]) return null;
  const a = url.searchParams.get('a');
  const b = url.searchParams.get('b');
  const [type, message] = FLASH[code](a ? Number(a) : undefined, b ? Number(b) : undefined);
  return { type, message };
}

function flashUrl(path, code, a, b) {
  const params = new URLSearchParams({ f: code });
  if (a !== undefined && a !== null) params.set('a', String(a));
  if (b !== undefined && b !== null) params.set('b', String(b));
  return `${path}?${params.toString()}`;
}

function requireSession(req) {
  const cookies = http.parseCookies(req);
  return auth.sessionFromToken(cookies.sk_admin);
}

async function readFormBody(req, res) {
  const buffer = await http.readBody(req, res, MAX_FORM_BYTES);
  if (buffer === null) return null;
  return http.parseForm(buffer);
}

function csrfOk(session, fields) {
  return auth.checkCsrf(session, fields && fields.csrf);
}

/* ---------------------------------------------------------------- 로그인 */

async function handleLogin(req, res, url) {
  if (req.method === 'GET') {
    const notice = url.searchParams.get('bootstrap')
      ? '최초 관리자 계정이 생성되었습니다. 서버 로그의 비밀번호로 로그인하세요.'
      : null;
    return http.html(res, view.loginPage({ error: null, notice }));
  }
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  const session = auth.login(String(fields.username || '').trim(), String(fields.password || ''), http.clientIp(req));
  if (!session) {
    return http.html(res, view.loginPage({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' }), 401);
  }
  http.setCookie(res, 'sk_admin', session.token, {
    maxAge: auth.SESSION_HOURS * 3600,
    secure: !!process.env.STONEKIM_SECURE_COOKIE,
  });
  return http.redirect(res, '/admin');
}

/* ------------------------------------------------------------ 목록 조회 */

const LIST_SELECT = `
  SELECT p.*, c.name AS customer_name, c.phone,
    (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.project_id) AS photo_count,
    (SELECT r.status FROM rewards r WHERE r.project_id = p.project_id) AS reward_status,
    (SELECT m.scheduled_at FROM messages m WHERE m.project_id = p.project_id AND m.status='SCHEDULED'
      ORDER BY m.scheduled_at LIMIT 1) AS next_scheduled_at,
    (SELECT m.message_type FROM messages m WHERE m.project_id = p.project_id AND m.status='SCHEDULED'
      ORDER BY m.scheduled_at LIMIT 1) AS next_type
   FROM projects p JOIN customers c ON c.customer_id = p.customer_id`;

const FILTER_SQL = {
  all: '1=1',
  scheduled: "p.status = 'READY'",
  sent1: "p.status = 'SENT_1'",
  sent2: "p.status = 'SENT_2'",
  sentfinal: "p.status = 'SENT_FINAL'",
  photo: "p.status = 'PHOTO_SUBMITTED'",
  reward_review: "EXISTS (SELECT 1 FROM rewards r WHERE r.project_id = p.project_id AND r.status = 'PENDING')",
  reward_done: "EXISTS (SELECT 1 FROM rewards r WHERE r.project_id = p.project_id AND r.status = 'PAID')",
  excluded: 'p.message_excluded = 1',
  phone_check: "p.message_excluded = 1 AND p.excluded_reason LIKE '자동 등록%' AND p.status <> 'PHOTO_SUBMITTED'",
};

function listProjects({ filter = 'all', query = '', page = 1 }) {
  const db = getDb();
  const where = [FILTER_SQL[filter] || FILTER_SQL.all];
  const args = [];
  if (query) {
    const like = `%${query}%`;
    const digits = query.replace(/[^0-9]/g, '');
    where.push(
      '(p.order_number LIKE ? OR c.name LIKE ? OR p.site_name LIKE ? OR p.product LIKE ?' +
        (digits ? ' OR c.phone LIKE ?' : '') + ')'
    );
    args.push(like, like, like, like);
    if (digits) args.push(`%${digits}%`);
  }
  const whereSql = where.join(' AND ');
  const total = db
    .prepare(`SELECT COUNT(*) AS c FROM projects p JOIN customers c ON c.customer_id = p.customer_id WHERE ${whereSql}`)
    .get(...args).c;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const rows = db
    .prepare(`${LIST_SELECT} WHERE ${whereSql} ORDER BY p.ship_date DESC, p.project_id DESC LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (current - 1) * PAGE_SIZE);
  return { rows, total, pages, page: current };
}

/* ------------------------------------------------------------- 핸들러들 */

function dashboard(req, res, url, session) {
  const recent = getDb()
    .prepare(
      `SELECT p.project_id, p.order_number, p.site_name, p.photo_submitted_at, c.name AS customer_name,
              (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.project_id) AS photo_count,
              (SELECT r.status FROM rewards r WHERE r.project_id = p.project_id) AS reward_status
         FROM projects p JOIN customers c ON c.customer_id = p.customer_id
        WHERE p.photo_submitted_at IS NOT NULL
        ORDER BY p.photo_submitted_at DESC LIMIT 8`
    )
    .all();
  return http.html(
    res,
    view.dashboardPage({
      stats: stats.dashboard(),
      kpi: stats.kpi(),
      balanceFailed: scheduler.balanceFailures(),
      syncLast: (() => {
        try { return JSON.parse(getSetting('ecount_sync_last', '') || 'null'); } catch { return null; }
      })(),
      recent,
      session,
      flash: flashFrom(url),
    })
  );
}

function projectsList(req, res, url, session) {
  const filter = url.searchParams.get('filter') || 'all';
  const query = (url.searchParams.get('q') || '').trim();
  const page = Number(url.searchParams.get('page') || 1) || 1;
  const result = listProjects({ filter, query, page });
  return http.html(
    res,
    view.projectsPage({ ...result, filter, query, session, flash: flashFrom(url) })
  );
}

function loadProject(projectId) {
  const db = getDb();
  const project = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
  if (!project) return null;
  const customer = db.prepare('SELECT * FROM customers WHERE customer_id = ?').get(project.customer_id);
  return { project, customer };
}

function projectDetail(req, res, url, session, projectId) {
  const found = loadProject(projectId);
  if (!found) return http.redirect(res, flashUrl('/admin/projects', 'not_found'));
  const db = getDb();
  const messages = db
    .prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY message_id DESC')
    .all(projectId);
  const reward = db.prepare('SELECT * FROM rewards WHERE project_id = ?').get(projectId);
  return http.html(
    res,
    view.projectDetailPage({
      project: { ...found.project, upload_url: scheduler.uploadUrl(found.project.upload_token) },
      customer: found.customer,
      photos: photosLib.listPhotos(projectId),
      messages,
      reward,
      rewardTiers: rewardTiers.current(),
      session,
      flash: flashFrom(url),
    })
  );
}

function reviewQueue(req, res, url, session) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT p.project_id, p.order_number, p.site_name, p.product, p.region, p.photo_submitted_at,
              c.name AS customer_name,
              (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.project_id) AS photo_count,
              (SELECT r.status FROM rewards r WHERE r.project_id = p.project_id) AS reward_status
         FROM projects p JOIN customers c ON c.customer_id = p.customer_id
        WHERE p.photo_submitted_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM photos ph WHERE ph.project_id = p.project_id AND ph.review_status = 'PENDING')
        ORDER BY p.photo_submitted_at ASC LIMIT 40`
    )
    .all()
    .map((row) => ({ ...row, photos: photosLib.listPhotos(row.project_id) }));
  return http.html(res, view.reviewPage({ rows, session, flash: flashFrom(url) }));
}

function rewardsList(req, res, url, session) {
  const db = getDb();
  const filter = url.searchParams.get('filter') || 'all';
  const where = filter === 'all' ? '1=1' : 'r.status = ?';
  const args = filter === 'all' ? [] : [filter];
  const rows = db
    .prepare(
      `SELECT r.*, p.order_number, p.site_name, p.contractor, p.reward_phone,
              c.name AS customer_name, c.phone AS customer_phone,
              (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.project_id) AS photo_count
         FROM rewards r
         JOIN projects p ON p.project_id = r.project_id
         JOIN customers c ON c.customer_id = p.customer_id
        WHERE ${where}
        ORDER BY r.updated_at DESC LIMIT 200`
    )
    .all(...args);
  const totals = db
    .prepare(
      `SELECT
        SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='SCHEDULED' THEN 1 ELSE 0 END) AS scheduled,
        SUM(CASE WHEN status='PAID' THEN 1 ELSE 0 END) AS paid,
        COALESCE(SUM(CASE WHEN status='PAID' THEN amount ELSE 0 END),0) AS paid_amount
       FROM rewards`
    )
    .get();
  return http.html(
    res,
    view.rewardsPage({
      rows,
      filter,
      totals: {
        pending: totals.pending || 0,
        scheduled: totals.scheduled || 0,
        paid: totals.paid || 0,
        paid_amount: totals.paid_amount || 0,
      },
      session,
      flash: flashFrom(url),
    })
  );
}

async function markDeliveredAction(req, res, session) {
  if (!auth.isOwner(session)) return http.text(res, '권한이 없습니다. 관리자에게 문의하세요.', 403);
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/messages', 'csrf'));
  const m = String(fields.sent_at || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (!m) return http.redirect(res, flashUrl('/admin/messages', 'mark_bad_time'));
  const sentAt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5])).toISOString();
  const orders = String(fields.orders || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  const r = scheduler.markDelivered(orders, sentAt, { followUp: fields.no_followup !== '1' });
  audit(session, 'MARK_DELIVERED', null, `${r.fixed}건 정정 · 2차 예약 ${r.followups}건 · 못 찾음 ${r.not_found.length}건 (${r.not_found.slice(0, 20).join(' / ')})`, http.clientIp(req));
  return http.redirect(res, flashUrl('/admin/messages', 'marked', r.fixed, r.not_found.length));
}

async function requeueFailed(req, res, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/messages', 'csrf'));
  const at = fields.when === 'now' ? new Date().toISOString() : scheduler.nextTenAm();
  const n = scheduler.requeueBalanceFailures(at);
  audit(session, 'REQUEUE_FAILED', null, `${n}건 · ${fields.when === 'now' ? '지금' : '다음 10시'}`, http.clientIp(req));
  return http.redirect(res, `${flashUrl('/admin/messages', 'requeued', n)}&filter=SCHEDULED`);
}

function messagesLog(req, res, url, session) {
  const db = getDb();
  const filter = url.searchParams.get('filter') || 'all';
  const page = Math.max(1, Number(url.searchParams.get('page') || 1) || 1);
  const where = filter === 'all' ? '1=1' : 'm.status = ?';
  const args = filter === 'all' ? [] : [filter];
  const total = db.prepare(`SELECT COUNT(*) AS c FROM messages m WHERE ${where}`).get(...args).c;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(page, pages);
  const rows = db
    .prepare(
      `SELECT m.*, p.order_number, COALESCE(c.name, '테스트 발송') AS customer_name,
              COALESCE(c.phone, m.to_phone) AS phone,
              (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.project_id) AS photo_count
         FROM messages m
         LEFT JOIN projects p ON p.project_id = m.project_id
         LEFT JOIN customers c ON c.customer_id = p.customer_id
        WHERE ${where}
        ORDER BY COALESCE(m.sent_at, m.scheduled_at) DESC, m.message_id DESC
        LIMIT ? OFFSET ?`
    )
    .all(...args, PAGE_SIZE, (current - 1) * PAGE_SIZE);
  return http.html(
    res,
    view.messagesPage({
      rows, filter, page: current, pages, session, flash: flashFrom(url), stats: stats.kpi(),
      balanceFailed: scheduler.balanceFailures(),
    })
  );
}

/* ---------------------------------------------------------- 사진 ZIP 다운로드 */

const REVIEW_LABEL = { USABLE: '사용가능', UNUSABLE: '사용불가', PENDING: '검수전' };

function photoExt(photo) {
  const m = String(photo.file_url || '').match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : 'jpg';
}

/** 한 현장의 사진들을 '현장폴더/01_BEST.jpg' 같은 이름으로 만든다. */
function zipEntriesFor(project, photos, folder) {
  return photos.map((p, i) => {
    const label = p.is_best ? 'BEST' : REVIEW_LABEL[p.review_status] || '';
    const name = `${String(i + 1).padStart(2, '0')}${label ? `_${label}` : ''}.${photoExt(p)}`;
    let full = null;
    try { full = photosLib.absolutePath(p); } catch { full = '/nonexistent'; }
    return { name: folder ? `${folder}/${name}` : name, path: full, date: new Date(p.created_at) };
  });
}

function projectFolderName(row) {
  const day = row.photo_submitted_at ? toDateString(new Date(row.photo_submitted_at)) : '';
  const order = String(row.order_number || '').replace(/\//g, '-').replace(/\s+/g, '');
  return zip.safeName([day, row.customer_name, order].filter(Boolean).join('_'));
}

async function downloadProjectPhotos(req, res, session, projectId) {
  const row = getDb()
    .prepare(`SELECT p.*, c.name AS customer_name FROM projects p JOIN customers c ON c.customer_id = p.customer_id
               WHERE p.project_id = ?`)
    .get(projectId);
  if (!row) return http.text(res, '주문을 찾을 수 없습니다.', 404);
  const photos = photosLib.listPhotos(projectId);
  if (!photos.length) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'zip_empty'));
  const folder = projectFolderName(row);
  audit(session, 'PHOTO_ZIP', projectId, `${photos.length}장`, http.clientIp(req));
  await zip.streamZip(res, zipEntriesFor(row, photos, folder), `스톤킴_시공사진_${folder}.zip`);
  return true;
}

/**
 * 여러 현장 사진을 한 번에 받는다.
 * scope: best = BEST 만, usable = BEST·사용가능 (기본), all = 사용불가 빼고 전부(검수 전 포함)
 * from/to: 사진 등록일(YYYY-MM-DD, 한국 날짜) — 비우면 전체 기간
 */
async function downloadPhotosBulk(req, res, url, session) {
  const scope = ['best', 'usable', 'all'].includes(url.searchParams.get('scope')) ? url.searchParams.get('scope') : 'usable';
  const from = normalizeDate(url.searchParams.get('from') || '');
  const to = normalizeDate(url.searchParams.get('to') || '');
  const photoWhere = {
    best: 'ph.is_best = 1',
    usable: "(ph.is_best = 1 OR ph.review_status = 'USABLE')",
    all: "ph.review_status <> 'UNUSABLE'",
  }[scope];
  const args = [];
  let dateWhere = '';
  // 등록 시각은 UTC 로 저장돼 있으므로 한국 날짜 경계(-9시간)로 바꿔 비교한다
  if (from) { dateWhere += ' AND p.photo_submitted_at >= ?'; args.push(new Date(`${from}T00:00:00+09:00`).toISOString()); }
  if (to) { dateWhere += ' AND p.photo_submitted_at < ?'; args.push(new Date(new Date(`${to}T00:00:00+09:00`).getTime() + 86400000).toISOString()); }
  const rows = getDb()
    .prepare(
      `SELECT ph.*, p.order_number, p.photo_submitted_at, c.name AS customer_name
         FROM photos ph
         JOIN projects p ON p.project_id = ph.project_id
         JOIN customers c ON c.customer_id = p.customer_id
        WHERE p.photo_submitted_at IS NOT NULL AND p.order_number NOT LIKE 'TEST-%' AND ${photoWhere} ${dateWhere}
        ORDER BY p.photo_submitted_at ASC, ph.project_id, ph.is_best DESC, ph.photo_id`
    )
    .all(...args);
  if (!rows.length) return http.redirect(res, flashUrl('/admin/review', 'zip_empty'));
  const byProject = new Map();
  for (const r of rows) {
    if (!byProject.has(r.project_id)) byProject.set(r.project_id, []);
    byProject.get(r.project_id).push(r);
  }
  const entries = [];
  for (const list of byProject.values()) entries.push(...zipEntriesFor(list[0], list, projectFolderName(list[0])));
  const label = { best: 'BEST', usable: 'BEST_사용가능', all: '전체' }[scope];
  const range = from || to ? `_${from || '처음'}~${to || '오늘'}` : '';
  audit(session, 'PHOTO_ZIP_BULK', null, `${scope} ${from || '-'}~${to || '-'} · 현장 ${byProject.size}곳 · ${entries.length}장`, http.clientIp(req));
  await zip.streamZip(res, entries, `스톤킴_시공사진_${label}${range}.zip`);
  return true;
}

function serveMedia(req, res, photoId) {
  const photo = photosLib.getPhoto(photoId);
  if (!photo) return http.text(res, 'not found', 404);
  let full;
  try {
    full = photosLib.absolutePath(photo);
  } catch {
    return http.text(res, 'not found', 404);
  }
  if (!fs.existsSync(full)) return http.text(res, 'not found', 404);
  const stat = fs.statSync(full);
  res.writeHead(200, {
    'Content-Type': photo.mime_type || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'private, max-age=600',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
  });
  fs.createReadStream(full).pipe(res);
  return true;
}

/* ----------------------------------------------------------- 액션(POST) */

async function actionSend(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'csrf'));
  const type = ['GUIDE', 'FIRST', 'SECOND', 'FINAL'].includes(fields.type) ? fields.type : 'FIRST';
  const result = await scheduler.sendNow(projectId, type);
  audit(session, 'MANUAL_SEND', projectId, type, http.clientIp(req));
  if (!result.ok) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'excluded_blocked'));
  if (result.skipped) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'excluded_blocked'));
  const code = result.sent === 'FAILED' ? 'send_failed' : 'sent';
  return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, code));
}

async function actionStop(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'csrf'));
  const canceled = scheduler.cancelScheduled(projectId, 'CANCELED_ADMIN', '관리자 중단');
  audit(session, 'STOP_MESSAGES', projectId, `${canceled}건`, http.clientIp(req));
  return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'stopped', canceled));
}

async function actionExclude(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'csrf'));
  const exclude = fields.value === '1';
  const db = getDb();
  db.prepare('UPDATE projects SET message_excluded = ?, excluded_reason = ?, updated_at = ? WHERE project_id = ?')
    .run(exclude ? 1 : 0, exclude ? '관리자 지정' : null, nowIso(), projectId);
  if (exclude) {
    scheduler.cancelScheduled(projectId, 'CANCELED_ADMIN', '발송 제외 지정');
  } else {
    scheduler.scheduleFirstMessage(projectId);
  }
  audit(session, exclude ? 'EXCLUDE' : 'INCLUDE', projectId, null, http.clientIp(req));
  return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, exclude ? 'excluded' : 'included'));
}

async function actionSchedule(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'csrf'));
  const db = getDb();
  const date = normalizeDate(fields.installation_date);
  db.prepare('UPDATE projects SET installation_date = ?, updated_at = ? WHERE project_id = ?')
    .run(date, nowIso(), projectId);
  // 아직 발송 전인 1차 메시지는 새 일정으로 다시 예약한다.
  const pending = db
    .prepare("SELECT * FROM messages WHERE project_id = ? AND status = 'SCHEDULED' AND message_type = 'FIRST'")
    .get(projectId);
  const project = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
  if (pending) {
    const at = scheduler.computeFirstScheduleAt(project, scheduler.sendHour());
    db.prepare('UPDATE messages SET scheduled_at = ? WHERE message_id = ?').run(at, pending.message_id);
  } else if (project.status === 'READY' && !project.message_excluded) {
    scheduler.scheduleFirstMessage(projectId);
  }
  audit(session, 'CHANGE_INSTALL_DATE', projectId, date, http.clientIp(req));
  return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'rescheduled'));
}

async function actionReward(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'csrf'));
  const db = getDb();
  let amount = 0;
  if (fields.amount_preset === 'custom') amount = Math.max(0, Math.round(Number(fields.amount_custom || 0)));
  else amount = Math.max(0, Math.round(Number(fields.amount_preset || 0)));
  const status = ['PENDING', 'SCHEDULED', 'PAID', 'EXCLUDED'].includes(fields.status) ? fields.status : 'PENDING';
  const memo = String(fields.memo || '').slice(0, 1000);
  const existing = db.prepare('SELECT * FROM rewards WHERE project_id = ?').get(projectId);
  const paidAt = status === 'PAID' ? (existing && existing.paid_at) || nowIso() : null;
  if (existing) {
    db.prepare('UPDATE rewards SET amount = ?, status = ?, paid_at = ?, memo = ?, updated_at = ? WHERE project_id = ?')
      .run(amount, status, paidAt, memo, nowIso(), projectId);
  } else {
    db.prepare(
      'INSERT INTO rewards (project_id, amount, status, paid_at, memo, created_at, updated_at) VALUES (?,?,?,?,?,?,?)'
    ).run(projectId, amount, status, paidAt, memo, nowIso(), nowIso());
  }
  audit(session, 'REWARD_UPDATE', projectId, `${amount}/${status}`, http.clientIp(req));
  return http.redirect(res, flashUrl(`/admin/projects/${projectId}`, 'reward_saved'));
}

async function actionPhotoReview(req, res, session, photoId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  const photo = photosLib.getPhoto(photoId);
  if (!photo) return http.redirect(res, flashUrl('/admin/projects', 'not_found'));
  const back = `/admin/projects/${photo.project_id}`;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(back, 'csrf'));
  if (fields.action === 'best') photosLib.setBest(photoId, !photo.is_best);
  else if (fields.action === 'usable') photosLib.setReview(photoId, photo.review_status === 'USABLE' ? 'PENDING' : 'USABLE');
  else if (fields.action === 'unusable') photosLib.setReview(photoId, photo.review_status === 'UNUSABLE' ? 'PENDING' : 'UNUSABLE');
  audit(session, 'PHOTO_REVIEW', photoId, fields.action, http.clientIp(req));
  return http.redirect(res, flashUrl(back, 'reviewed'));
}

async function actionReviewAll(req, res, session, projectId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  // 주문 상세 화면에서 눌렀으면 그 화면으로, 검수 목록에서 눌렀으면 검수 목록으로 돌아간다
  const back = fields.back === 'project' ? `/admin/projects/${projectId}` : '/admin/review';
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl(back, 'csrf'));
  const status = fields.action === 'unusable' ? 'UNUSABLE' : fields.action === 'usable' ? 'USABLE' : null;
  if (!status) return http.redirect(res, back);
  const n = photosLib.reviewRemaining(projectId, status);
  audit(session, 'PHOTO_REVIEW_ALL', projectId, `${status} ${n}장`, http.clientIp(req));
  return http.redirect(res, flashUrl(back, 'review_all', n, status === 'UNUSABLE' ? 1 : 2));
}

async function actionAdminPhotoUpload(req, res, session, projectId) {
  const body = await http.readBody(req, res, MAX_UPLOAD_BYTES);
  if (body === null) return true;
  const back = `/admin/projects/${projectId}`;
  let parsed;
  try {
    parsed = multipart.parse(body, req.headers['content-type']);
  } catch {
    return http.redirect(res, flashUrl(back, 'photo_error'));
  }
  if (!csrfOk(session, parsed.fields)) return http.redirect(res, flashUrl(back, 'csrf'));
  const existing = photosLib.listPhotos(projectId).length;
  const files = parsed.files.filter((f) => f.field === 'photos');
  const validation = photosLib.validateFiles(files, { existingCount: existing, enforceMin: false });
  if (!validation.ok) return http.redirect(res, flashUrl(back, 'photo_error'));
  photosLib.storePhotos(projectId, validation.accepted, 'ADMIN');
  const project = getDb().prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
  if (project && project.status !== 'PHOTO_SUBMITTED') scheduler.onPhotoSubmitted(projectId);
  audit(session, 'ADMIN_PHOTO_UPLOAD', projectId, `${validation.accepted.length}장`, http.clientIp(req));
  return http.redirect(res, flashUrl(back, 'photo_added', validation.accepted.length));
}

/* ------------------------------------------------------------ 엑셀 업로드 */

function importHome(req, res, url, session) {
  const recent = getDb()
    .prepare('SELECT * FROM import_batches ORDER BY batch_id DESC LIMIT 10')
    .all();
  return http.html(res, view.importPage({ session, flash: flashFrom(url), recent }));
}

async function importUpload(req, res, session) {
  const body = await http.readBody(req, res, 25 * 1024 * 1024);
  if (body === null) return true;
  let parsed;
  try {
    parsed = multipart.parse(body, req.headers['content-type']);
  } catch {
    return http.redirect(res, flashUrl('/admin/import', 'import_error'));
  }
  if (!csrfOk(session, parsed.fields)) return http.redirect(res, flashUrl('/admin/import', 'csrf'));
  const file = parsed.files.find((f) => f.field === 'file');
  if (!file) return http.redirect(res, flashUrl('/admin/import', 'import_error'));
  let result;
  try {
    result = importer.parseUpload(file.data, file.filename);
  } catch (err) {
    console.error('[import]', err.message);
    return http.redirect(res, flashUrl('/admin/import', 'import_error'));
  }
  const batchId = importer.saveBatch({
    fileName: file.filename,
    rows: result.rows,
    summary: result.summary,
    username: session.username,
  });
  audit(session, 'IMPORT_PREVIEW', batchId, file.filename, http.clientIp(req));
  return http.redirect(res, `/admin/import/${batchId}`);
}

function importPreview(req, res, url, session, batchId) {
  const batch = importer.getBatch(batchId);
  if (!batch) return http.redirect(res, flashUrl('/admin/import', 'not_found'));
  if (batch.status !== 'PREVIEW') return http.redirect(res, flashUrl('/admin/import', 'discarded'));
  return http.html(
    res,
    view.importPreviewPage({
      batch,
      rows: batch.rows,
      summary: importer.summarize(batch.rows),
      session,
      flash: flashFrom(url),
    })
  );
}

async function importCommit(req, res, session, batchId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/import', 'csrf'));
  const hold = fields.mode === 'hold';
  const result = importer.commitBatch(batchId, { hold });
  if (!result.ok) return http.redirect(res, flashUrl('/admin/import', 'import_error'));
  audit(session, 'IMPORT_COMMIT', batchId, `${result.created}건 / 예약 ${result.scheduled}`, http.clientIp(req));
  if (hold) return http.redirect(res, flashUrl('/admin/projects', 'import_hold', result.created));
  if (result.canceled) {
    return http.redirect(res, flashUrl('/admin/projects', 'imported_with_cancel', result.created, result.canceled));
  }
  return http.redirect(res, flashUrl('/admin/projects', 'imported', result.created, result.scheduled));
}

function importDiscard(req, res, session, batchId) {
  importer.discardBatch(batchId);
  audit(session, 'IMPORT_DISCARD', batchId, null, http.clientIp(req));
  return http.redirect(res, flashUrl('/admin/import', 'discarded'));
}

/* ----------------------------------------------------------------- 설정 */

/** 설정 화면에 실제 발송될 1차 메시지를 그대로 보여준다 */
function previewFirstMessage() {
  const body = templates.buildBody('FIRST', `${scheduler.baseUrl()}/project/upload/SAMPLE-TOKEN`);
  const bytes = messaging.smsByteLength(body);
  const variant = templates.currentVariant() === 'info' ? '정보성 문구' : '리워드 기준 명시';
  return { body, meta: `${variant} · ${bytes}바이트 · 대체발송 시 ${messaging.smsChannel(body)}` };
}

function settingsPage(req, res, url, session) {
  const audits = getDb().prepare('SELECT * FROM audit_logs ORDER BY log_id DESC LIMIT 30').all();
  return http.html(
    res,
    view.settingsPage({
      session,
      flash: flashFrom(url),
      settings: {
        consent_text: getSetting('consent_text'),
        privacy_text: getSetting('privacy_text'),
        reward_headline: getSetting('reward_headline'),
        reward_benefits: getSetting('reward_benefits'),
        reward_criteria_text: getSetting('reward_criteria_text'),
        done_notice: getSetting('done_notice'),
        brand_logo_url: getSetting('brand_logo_url'),
        daily_send_limit: getSetting('daily_send_limit'),
        ecount_sync_mode: getSetting('ecount_sync_mode'),
        ecount_sync_ready: require('./sync').token().length >= 24,
        ecount_sync_token_source: String(process.env.STONEKIM_SYNC_TOKEN || '').trim() ? 'env'
          : (getSetting('ecount_sync_token') ? 'setting' : ''),
        send_stages: String(scheduler.stageLimit()),
        send_allowlist: scheduler.allowlist().map(formatPhone).join(', '),
        message_variant: templates.currentVariant(),
        min_photos: getSetting('min_photos'),
        max_photos: getSetting('max_photos'),
        send_hour_kst: getSetting('send_hour_kst'),
        first_delay_days: getSetting('first_delay_days'),
        test_phone: getSetting('test_phone'),
        exclude_list: getSetting('exclude_list'),
        dedupe_days: getSetting('dedupe_days'),
        spec_enabled: getSetting('spec_enabled'),
        spec_link: getSetting('spec_link'),
        spec_groups: getSetting('spec_groups'),
        spec_place: getSetting('spec_place'),
        openchat_link: getSetting('openchat_link'),
        openchat_label: getSetting('openchat_label'),
        openchat_pitch: getSetting('openchat_pitch'),
      },
      audits,
      provider: messaging.providerLabel(),
      templates: messaging.templateStatus(),
      baseUrl: scheduler.baseUrl(),
      rewardTiers: rewardTiers.current(),
      sentToday: scheduler.sentToday(),
      messagePreview: previewFirstMessage(),
    })
  );
}

async function settingsSave(req, res, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/settings', 'csrf'));
  const textKeys = ['consent_text', 'privacy_text', 'reward_criteria_text', 'reward_headline', 'reward_benefits', 'done_notice'];
  for (const key of textKeys) {
    if (fields[key] !== undefined) setSetting(key, String(fields[key]).slice(0, 2000));
  }
  const min = Math.max(1, Math.min(20, Number(fields.min_photos) || 3));
  const max = Math.max(min, Math.min(20, Number(fields.max_photos) || 10));
  setSetting('min_photos', min);
  setSetting('max_photos', max);
  const hour = Math.max(0, Math.min(23, Number(fields.send_hour_kst)));
  setSetting('send_hour_kst', Number.isFinite(hour) ? hour : 10);
  if (fields.first_delay_days !== undefined && String(fields.first_delay_days).trim() !== '') {
    const delay = Math.round(Number(fields.first_delay_days));
    if (Number.isFinite(delay)) setSetting('first_delay_days', Math.min(60, Math.max(0, delay)));
  }
  setSetting('test_phone', normalizePhone(fields.test_phone) || '');
  setSetting('brand_logo_url', String(fields.brand_logo_url || '').trim().slice(0, 500));
  setSetting('daily_send_limit', Math.max(0, Math.round(Number(fields.daily_send_limit) || 0)));
  // 화면에 칸이 없던 예전 폼으로 저장돼도 바뀌지 않게, 값이 올 때만 바꾼다
  if (fields.ecount_sync_mode !== undefined) {
    setSetting('ecount_sync_mode', fields.ecount_sync_mode === 'commit' ? 'commit' : 'preview');
  }
  // 토큰은 화면에 다시 보여주지 않는다. 칸이 비어 있으면 기존 값을 그대로 둔다.
  let tokenRejected = false;
  if (fields.ecount_sync_token_clear === '1') {
    setSetting('ecount_sync_token', '');
  } else if (String(fields.ecount_sync_token || '').trim()) {
    const value = String(fields.ecount_sync_token).trim();
    // 다른 설정까지 날아가지 않게, 토큰만 넣지 않고 나머지는 계속 저장한다
    if (value.length < 24 || /\s/.test(value)) tokenRejected = true;
    else setSetting('ecount_sync_token', value);
  }
  setSetting('message_variant', templates.variantOf(fields.message_variant));
  const stages = Math.min(3, Math.max(1, Math.round(Number(fields.send_stages) || 3)));
  setSetting('send_stages', stages);
  const allowed = String(fields.send_allowlist || '')
    .split(/[,\s]+/)
    .map((value) => normalizePhone(value))
    .filter(Boolean);
  setSetting('send_allowlist', allowed.join(','));
  // 발송 제외 명단은 번호와 업체명이 섞여 있으므로 줄 단위로만 정리한다
  const excludes = String(fields.exclude_list || '')
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  setSetting('exclude_list', excludes.join('\n'));
  setSetting('dedupe_days', Math.max(0, Math.min(365, Math.round(Number(fields.dedupe_days) || 0))));
  setSetting('spec_enabled', fields.spec_enabled ? '1' : '0');
  setSetting('spec_link', String(fields.spec_link || '').trim().slice(0, 500));
  setSetting('spec_place', fields.spec_place === 'openchat' ? 'openchat' : 'link');
  setSetting('openchat_link', String(fields.openchat_link || '').trim().slice(0, 500));
  setSetting('openchat_label', String(fields.openchat_label || '').trim().slice(0, 80));
  setSetting('openchat_pitch', String(fields.openchat_pitch || '').trim().slice(0, 200));
  setSetting('spec_groups', String(fields.spec_groups || '')
    .split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).join('\n'));
  audit(session, 'SETTINGS_UPDATE', null, null, http.clientIp(req));
  return http.redirect(res, flashUrl('/admin/settings', tokenRejected ? 'saved_token_bad' : 'saved'));
}

/**
 * 테스트 발송용 주문을 확보한다 (번호당 1건 재사용).
 * 자동 발송에서는 제외해 두므로 스케줄러가 이 주문으로 메시지를 보내지 않는다.
 */
function ensureTestProject(phone) {
  const db = getDb();
  const orderNumber = `TEST-${phone}`;
  const existing = db.prepare('SELECT * FROM projects WHERE order_number = ?').get(orderNumber);
  if (existing) return existing;

  let customer = db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);
  if (!customer) {
    db.prepare('INSERT INTO customers (name, phone, created_at) VALUES (?,?,?)')
      .run('테스트', phone, nowIso());
    customer = db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);
  }
  db.prepare(
    `INSERT INTO projects
       (order_number, customer_id, product, quantity, ship_date, installation_date,
        site_name, region, sales_manager, upload_token, status, message_excluded,
        excluded_reason, created_at, updated_at)
     VALUES (?,?,?,?,?,NULL,?,'','',?,'READY',1,'테스트 발송용',?,?)`
  ).run(
    orderNumber,
    customer.customer_id,
    '테스트 주문',
    '1',
    toDateString(new Date()),
    '테스트 현장',
    randomToken(24),
    nowIso(),
    nowIso()
  );
  return db.prepare('SELECT * FROM projects WHERE order_number = ?').get(orderNumber);
}

async function testSend(req, res, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/settings', 'csrf'));
  const phone = normalizePhone(fields.phone);
  if (!phone) return http.redirect(res, flashUrl('/admin/settings', 'test_failed'));
  // 허용 번호 목록이 걸려 있으면 테스트 발송도 그 번호로만 나간다 (배너 문구와 동작을 일치시킨다)
  if (!scheduler.isAllowed(phone)) {
    return http.redirect(res, flashUrl('/admin/settings', 'test_not_allowed'));
  }
  const type = ['GUIDE', 'FIRST', 'SECOND', 'FINAL'].includes(fields.type) ? fields.type : 'FIRST';
  // 테스트 발송도 실제로 열리는 링크를 보낸다. 존재하지 않는 토큰을 보내면
  // 고객 화면이 '유효하지 않은 링크'로 뜨기 때문에 테스트 의미가 없다.
  const project = ensureTestProject(phone);
  const sampleUrl = scheduler.uploadUrl(project.upload_token);
  const tiers = rewardTiers.current();
  const body = templates.buildBody(type, sampleUrl, tiers);
  const result = await messaging.deliver({
    phone,
    body,
    messageType: type,
    variables: {
      '#{고객명}': '테스트',
      '#{토큰}': project.upload_token,
      '#{링크}': sampleUrl,
      '#{최대리워드}': tiers.maxWords,
    },
  });
  getDb()
    .prepare(
      `INSERT INTO messages (project_id, to_phone, message_type, scheduled_at, sent_at, channel, status, failure_reason, body, provider_ref, created_at)
       VALUES (?, ?, 'TEST', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(project.project_id, phone, nowIso(), nowIso(), result.channel, result.status, result.error, body, result.ref, nowIso());
  setSetting('test_phone', phone);
  audit(session, 'TEST_SEND', phone, result.status, http.clientIp(req));
  return http.redirect(
    res,
    flashUrl('/admin/settings', result.status === 'FAILED' ? 'test_failed' : 'test_sent')
  );
}

function passwordPage(req, res, url, session) {
  return http.html(res, view.passwordPage({
    session,
    flash: flashFrom(url),
    forced: !!session.must_change_password,
  }));
}

async function changePassword(req, res, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/password', 'csrf'));
  const user = auth.findUser(session.username);
  const next = String(fields.next || '');
  if (fields.confirm !== undefined && String(fields.confirm) !== next) {
    return http.redirect(res, flashUrl('/admin/password', 'password_mismatch'));
  }
  if (!user || !auth.verifyPassword(String(fields.current || ''), user.password_hash) || next.length < 8) {
    return http.redirect(res, flashUrl('/admin/password', 'password_failed'));
  }
  auth.changePassword(user.user_id, next);
  audit(session, 'PASSWORD_CHANGE', user.username, null, http.clientIp(req));
  http.setCookie(res, 'sk_admin', '', { maxAge: 0 });
  return http.redirect(res, '/admin/login?f=password_changed');
}


/* ------------------------------------------------------------- 계정 관리 */

function usersPage(req, res, url, session, newAccount) {
  return http.html(res, view.usersPage({
    users: auth.listUsers(),
    session,
    flash: flashFrom(url),
    newAccount,
  }));
}

async function usersCreate(req, res, url, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/users', 'csrf'));
  const username = String(fields.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
    return http.redirect(res, flashUrl('/admin/users', 'user_bad_name'));
  }
  if (auth.findUser(username)) return http.redirect(res, flashUrl('/admin/users', 'user_exists'));
  // 임시 비밀번호는 시스템이 만든다. 직원은 첫 로그인에서 반드시 바꾼다.
  const password = randomToken(6);
  const role = fields.role === 'OWNER' ? 'OWNER' : 'STAFF';
  auth.createUser(username, password, String(fields.display_name || '').trim() || username, {
    role,
    mustChangePassword: true,
  });
  audit(session, 'USER_CREATE', username, role, http.clientIp(req));
  return usersPage(req, res, url, session, { username, password });
}

async function usersSetActive(req, res, session, userId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/users', 'csrf'));
  const target = auth.getUser(userId);
  if (!target) return http.redirect(res, flashUrl('/admin/users', 'user_missing'));
  if (target.user_id === session.user_id) return http.redirect(res, flashUrl('/admin/users', 'user_self'));
  const active = fields.value === '1';
  // 마지막 관리자까지 끄면 아무도 설정에 못 들어간다.
  if (!active && target.role === 'OWNER' && auth.countOwners() <= 1) {
    return http.redirect(res, flashUrl('/admin/users', 'user_last_owner'));
  }
  auth.setActive(userId, active);
  audit(session, active ? 'USER_ENABLE' : 'USER_DISABLE', target.username, null, http.clientIp(req));
  return http.redirect(res, flashUrl('/admin/users', active ? 'user_enabled' : 'user_disabled'));
}

/**
 * 직원 ↔ 관리자 전환.
 * 관리자는 설정까지 볼 수 있으므로 발송을 켜고 끄는 권한이 같이 넘어간다.
 */
async function usersSetRole(req, res, session, userId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/users', 'csrf'));
  const target = auth.getUser(userId);
  if (!target) return http.redirect(res, flashUrl('/admin/users', 'user_missing'));
  if (target.user_id === session.user_id) return http.redirect(res, flashUrl('/admin/users', 'user_self'));
  const role = fields.value === 'OWNER' ? 'OWNER' : 'STAFF';
  // 마지막 관리자를 직원으로 내리면 아무도 설정에 못 들어간다.
  if (role === 'STAFF' && target.role === 'OWNER' && auth.countOwners() <= 1) {
    return http.redirect(res, flashUrl('/admin/users', 'user_last_owner'));
  }
  auth.setRole(userId, role);
  audit(session, 'USER_ROLE', target.username, role, http.clientIp(req));
  return http.redirect(res, flashUrl('/admin/users', role === 'OWNER' ? 'user_now_owner' : 'user_now_staff'));
}

async function usersReset(req, res, url, session, userId) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/users', 'csrf'));
  const target = auth.getUser(userId);
  if (!target) return http.redirect(res, flashUrl('/admin/users', 'user_missing'));
  if (target.user_id === session.user_id) return http.redirect(res, flashUrl('/admin/users', 'user_self'));
  const password = auth.resetPassword(userId);
  audit(session, 'USER_PASSWORD_RESET', target.username, null, http.clientIp(req));
  return usersPage(req, res, url, session, { username: target.username, password });
}


/* ----------------------------------------------------- 주문 수기 등록 */

function newProjectPage(req, res, url, session, values, error) {
  return http.html(res, view.newProjectPage({
    session,
    flash: error ? { type: 'err', message: error } : flashFrom(url),
    today: toDateString(new Date()),
    values,
  }));
}

async function newProjectCreate(req, res, url, session) {
  const fields = await readFormBody(req, res);
  if (!fields) return true;
  if (!csrfOk(session, fields)) return http.redirect(res, flashUrl('/admin/projects/new', 'csrf'));
  const result = importer.createManualProject(fields, { hold: fields.mode === 'hold' });
  if (!result.ok) {
    // 입력값을 그대로 돌려줘서 다시 치지 않게 한다
    return newProjectPage(req, res, url, session, fields, result.error);
  }
  audit(session, 'PROJECT_CREATE_MANUAL', result.order_number, null, http.clientIp(req));
  return http.redirect(res, flashUrl(`/admin/projects/${result.project_id}`, 'manual_created'));
}

/* --------------------------------------------------------------- 라우터 */

async function handle(req, res, url) {
  const { pathname } = url;
  if (!pathname.startsWith('/admin')) return false;

  if (pathname === '/admin/login') return handleLogin(req, res, url);

  const session = requireSession(req);
  if (!session) {
    if (req.method === 'GET') return http.redirect(res, '/admin/login');
    return http.text(res, '로그인이 필요합니다.', 401);
  }

  if (pathname === '/admin/logout' && req.method === 'POST') {
    const fields = await readFormBody(req, res);
    if (fields && csrfOk(session, fields)) {
      auth.logout(session.token);
      audit(session, 'LOGOUT', session.username, null, http.clientIp(req));
    }
    http.setCookie(res, 'sk_admin', '', { maxAge: 0 });
    return http.redirect(res, '/admin/login');
  }

  // 임시 비밀번호로 들어온 계정은 비밀번호를 바꾸기 전까지 다른 화면으로 못 간다.
  if (session.must_change_password && pathname !== '/admin/password') {
    if (req.method === 'GET') return http.redirect(res, '/admin/password');
    return http.text(res, '비밀번호를 먼저 변경해 주세요.', 403);
  }

  if (pathname === '/admin/password') {
    if (req.method === 'GET') return passwordPage(req, res, url, session);
    if (req.method === 'POST') return changePassword(req, res, session);
  }

  // 설정과 계정 관리는 관리자(OWNER)만. 직원이 발송 허용 번호를 풀어버리는 사고를 막는다.
  if (OWNER_ONLY.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)) && !auth.isOwner(session)) {
    if (req.method === 'GET') return http.redirect(res, flashUrl('/admin', 'forbidden'));
    return http.text(res, '권한이 없습니다. 관리자에게 문의하세요.', 403);
  }

  if (pathname === '/admin/users') {
    if (req.method === 'GET') return usersPage(req, res, url, session);
    if (req.method === 'POST') return usersCreate(req, res, url, session);
  }

  if (pathname === '/admin' && req.method === 'GET') return dashboard(req, res, url, session);
  if (pathname === '/admin/projects' && req.method === 'GET') return projectsList(req, res, url, session);
  if (pathname === '/admin/review' && req.method === 'GET') return reviewQueue(req, res, url, session);
  if (pathname === '/admin/photos/download' && req.method === 'GET') return downloadPhotosBulk(req, res, url, session);
  if (pathname === '/admin/rewards' && req.method === 'GET') return rewardsList(req, res, url, session);
  if (pathname === '/admin/messages' && req.method === 'GET') return messagesLog(req, res, url, session);
  if (pathname === '/admin/messages/requeue' && req.method === 'POST') return requeueFailed(req, res, session);
  if (pathname === '/admin/messages/mark-delivered' && req.method === 'POST') return markDeliveredAction(req, res, session);
  if (pathname === '/admin/settings') {
    if (req.method === 'GET') return settingsPage(req, res, url, session);
    if (req.method === 'POST') return settingsSave(req, res, session);
  }
  if (pathname === '/admin/test-send' && req.method === 'POST') return testSend(req, res, session);

  if (pathname === '/admin/import') {
    if (req.method === 'GET') return importHome(req, res, url, session);
    if (req.method === 'POST') return importUpload(req, res, session);
  }

  let params;
  if ((params = http.match('/admin/users/:id/active', pathname)) && req.method === 'POST')
    return usersSetActive(req, res, session, Number(params.id));
  if ((params = http.match('/admin/users/:id/role', pathname)) && req.method === 'POST')
    return usersSetRole(req, res, session, Number(params.id));
  if ((params = http.match('/admin/users/:id/reset', pathname)) && req.method === 'POST')
    return usersReset(req, res, url, session, Number(params.id));

  if ((params = http.match('/admin/import/:id', pathname)) && req.method === 'GET')
    return importPreview(req, res, url, session, Number(params.id));
  if ((params = http.match('/admin/import/:id/commit', pathname)) && req.method === 'POST')
    return importCommit(req, res, session, Number(params.id));
  if ((params = http.match('/admin/import/:id/discard', pathname)) && req.method === 'GET')
    return importDiscard(req, res, session, Number(params.id));

  if (pathname === '/admin/projects/new') {
    if (req.method === 'GET') return newProjectPage(req, res, url, session);
    if (req.method === 'POST') return newProjectCreate(req, res, url, session);
  }
  if ((params = http.match('/admin/projects/:id', pathname)) && req.method === 'GET')
    return projectDetail(req, res, url, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/send', pathname)) && req.method === 'POST')
    return actionSend(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/stop', pathname)) && req.method === 'POST')
    return actionStop(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/exclude', pathname)) && req.method === 'POST')
    return actionExclude(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/schedule', pathname)) && req.method === 'POST')
    return actionSchedule(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/reward', pathname)) && req.method === 'POST')
    return actionReward(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/photos', pathname)) && req.method === 'POST')
    return actionAdminPhotoUpload(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/photos.zip', pathname)) && req.method === 'GET')
    return downloadProjectPhotos(req, res, session, Number(params.id));
  if ((params = http.match('/admin/projects/:id/review-all', pathname)) && req.method === 'POST')
    return actionReviewAll(req, res, session, Number(params.id));
  if ((params = http.match('/admin/photos/:id/review', pathname)) && req.method === 'POST')
    return actionPhotoReview(req, res, session, Number(params.id));
  if ((params = http.match('/admin/media/:id', pathname)) && req.method === 'GET')
    return serveMedia(req, res, Number(params.id));

  return false;
}

module.exports = { handle, listProjects, FLASH };
