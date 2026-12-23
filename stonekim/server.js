'use strict';
const nodeHttp = require('node:http');
const { getDb } = require('./src/db');
const auth = require('./src/auth');
const http = require('./src/http');
const scheduler = require('./src/scheduler');
const customerRoutes = require('./src/routes/customer');
const adminRoutes = require('./src/routes/admin');
const syncRoutes = require('./src/routes/sync');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

async function router(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health') return http.json(res, { ok: true, time: new Date().toISOString() });
  if (url.pathname === '/') return http.redirect(res, '/admin');
  if (url.pathname === '/favicon.ico') return http.text(res, '', 204);

  if (url.pathname.startsWith('/project/upload/')) {
    const handled = await customerRoutes.handle(req, res, url);
    if (handled !== false) return handled;
  }
  // 사무실 PC 가 이카운트 판매를 보내는 입구 (관리자 세션이 아니라 토큰으로만 열린다)
  if (url.pathname.startsWith('/api/')) {
    const handled = await syncRoutes.handle(req, res, url);
    if (handled !== false) return handled;
  }
  if (url.pathname.startsWith('/admin')) {
    const handled = await adminRoutes.handle(req, res, url);
    if (handled !== false) return handled;
  }
  return http.text(res, '페이지를 찾을 수 없습니다.', 404);
}

function createServer() {
  return nodeHttp.createServer((req, res) => {
    const started = Date.now();
    res.on('finish', () => {
      if (process.env.STONEKIM_QUIET) return;
      console.log(`${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - started}ms`);
    });
    router(req, res).catch((err) => {
      console.error('[server] 처리 중 오류:', err);
      if (!res.headersSent) http.text(res, '일시적인 오류가 발생했습니다.', 500);
      else res.end();
    });
  });
}

function bootstrap() {
  getDb();
  const created = auth.ensureBootstrapUser();
  if (created) {
    console.log('─'.repeat(58));
    console.log(' 최초 관리자 계정이 생성되었습니다.');
    console.log(`   아이디   : ${created.username}`);
    if (created.generated) {
      // 임시 비밀번호는 알려줄 방법이 로그뿐이다. 로그는 나중에도 조회되므로 즉시 변경을 안내한다.
      console.log(`   비밀번호 : ${created.password}   ← 임시`);
      console.log('   ※ 이 값은 서버 로그에 남습니다. 로그인 후 설정 화면에서 반드시 변경하세요.');
    } else {
      // 운영자가 지정한 비밀번호는 로그에 남기지 않는다.
      console.log('   비밀번호 : 환경변수 STONEKIM_ADMIN_PASSWORD 에 지정한 값');
    }
    console.log('─'.repeat(58));
  }

  const reset = auth.resetBootstrapPassword();
  if (reset) {
    console.log('─'.repeat(58));
    if (reset.error) {
      console.log(` 관리자 비밀번호 복구 실패 · ${reset.error}`);
    } else {
      console.log(' 관리자 비밀번호를 환경변수 값으로 되돌렸습니다.');
      console.log(`   아이디   : ${reset.username}${reset.created ? '  (계정을 새로 만들었습니다)' : ''}`);
      console.log('   비밀번호 : 환경변수 STONEKIM_ADMIN_PASSWORD 에 지정한 값');
      console.log('   ※ 로그인한 뒤 STONEKIM_ADMIN_RESET 환경변수를 반드시 삭제하세요.');
      console.log('     남겨두면 재배포할 때마다 비밀번호가 이 값으로 되돌아갑니다.');
    }
    console.log('─'.repeat(58));
  }

  auth.purgeExpiredSessions();
}

if (require.main === module) {
  bootstrap();
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`STONEKIM 시공사진 수집 시스템 · http://localhost:${PORT}/admin`);
    console.log(`업로드 링크 기준 주소: ${scheduler.baseUrl()}`);
    console.log(`발송 채널: ${require('./src/messaging').provider()}`);
  });
  const interval = Number(process.env.STONEKIM_TICK_MS || 60000);
  scheduler.startScheduler(interval);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      console.log('\n종료 중...');
      scheduler.stopScheduler();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
}

module.exports = { createServer, router, bootstrap };
