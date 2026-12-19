// 커넥터의 「iERP 로그인·허용」 화면을 진짜 브라우저로 본다.
// 진짜 Firebase 로그인 도구(gstatic)를 그대로 불러오고(무결성 검사·보안 정책 포함),
// 구글 로그인 서버의 응답만 가짜로 바꾼다 — 실제 계정·실제 자료는 건드리지 않는다.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const { start, jpost, form, call, CALLBACK, safeIdOf } = require('../functions/test/helpers');

const jwt = (payload) => ['{"alg":"none"}', JSON.stringify(payload), 'sig'].map((x, i) => (i < 2 ? Buffer.from(x).toString('base64url') : x)).join('.');
let s;
test.beforeAll(async () => {
  s = await start({ verifyIdToken: async (t) => { const p = JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString()); if (!p.ok) throw new Error('bad'); return p; } });
});
test.afterAll(async () => { await s.close(); });

async function open(page, { password = 'right' } = {}) {
  const calls = { signIn: [], outside: [] };
  await page.route(/identitytoolkit\.googleapis\.com/, async (route) => {
    const url = route.request().url();
    const body = JSON.parse(route.request().postData() || '{}');
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.includes('signInWithPassword')) {
      calls.signIn.push(body.email);
      if (body.password === 'blocked') return route.fulfill({ status: 403, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { code: 403, message: 'Requests from referer https://x/ are blocked.', status: 'PERMISSION_DENIED' } }) });
      if (body.password !== password) return route.fulfill({ status: 400, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'INVALID_LOGIN_CREDENTIALS' } }) });
      const idToken = jwt({ ok: true, email: body.email, sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) });
      return route.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify({ idToken, refreshToken: 'r', expiresIn: '3600', localId: 'u1', email: body.email, registered: true }) });
    }
    return route.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify({ users: [{ localId: 'u1', email: body.email || 'x', emailVerified: false }] }) });
  });
  let landed = null;
  await page.route(/^https:\/\/claude\.ai\//, (route) => { landed = new URL(route.request().url()); return route.fulfill({ contentType: 'text/html', body: '<h1>claude</h1>' }); });
  const reg = await (await fetch(s.base + '/register', jpost({ client_name: 'Claude', redirect_uris: [CALLBACK] }))).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, state: 'state-xyz', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/400|403|favicon/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(s.base + '/authorize?' + new URLSearchParams(q));
  return { calls, reg, verifier, errors, landed: () => landed };
}

test('커넥터 로그인: 아이디·비밀번호 → 회사 고르기 → 허용 → 클로드로 돌아가고, 그 코드로 토큰을 받아 기능을 쓴다', async ({ page }) => {
  const o = await open(page);
  await expect(page.locator('h1')).toHaveText('iERP 를 클로드에 연결');
  await expect(page.locator('#f-allow')).toBeHidden();

  await page.fill('#uid', 'gen');
  await page.fill('#pw', 'wrong');
  await page.click('#b-login');
  await expect(page.locator('#err')).toHaveText('아이디 또는 비밀번호가 맞지 않습니다.');
  await expect(page.locator('#f-allow')).toBeHidden();

  // 접속 제한으로 거절된 것을 '비밀번호가 틀렸다'고 말하면 안 된다 (12-19 실제로 겪은 일)
  await page.fill('#pw', 'blocked');
  await page.click('#b-login');
  await expect(page.locator('#err')).toContainText('로그인 서버에 연결하지 못했습니다');

  await page.fill('#pw', 'right');
  await page.click('#b-login');
  await expect(page.locator('#f-allow')).toBeVisible();
  expect(o.calls.signIn.at(-1)).toBe(safeIdOf('gen') + '@ierp.local'); // iERP 와 같은 방식으로 아이디를 바꿔 로그인
  await expect(page.locator('#who')).toHaveText('gen');
  await expect(page.locator('#co option')).toHaveText(['겐시스템', '둘째회사']);
  await expect(page.locator('#f-allow')).toContainText('정식 전표 쓰기·고치기·지우기');
  await expect(page.locator('#pw')).toHaveValue('');
  if (process.env.IERP_SHOT2) await page.screenshot({ path: process.env.IERP_SHOT2 });

  await page.selectOption('#co', { label: '겐시스템' });
  await page.click('#b-allow');
  await expect(page.locator('h1')).toHaveText('claude');
  const back = o.landed();
  expect(back.pathname).toBe('/api/mcp/auth_callback');
  expect(back.searchParams.get('state')).toBe('state-xyz');
  const tk = await (await fetch(s.base + '/token', form({ grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: o.reg.client_id, redirect_uri: CALLBACK, code_verifier: o.verifier }))).json();
  const found = await call(s, tk.access_token, 'find_customers', { query: '오성' });
  expect(found.data.customers).toEqual([{ id: 'c3', name: '오성전기' }]);
  expect(o.errors).toEqual([]); // 보안 정책(CSP)·무결성 검사에 걸린 것이 없다
});

test('커넥터 로그인: 취소하면 거절로 돌아가고, 틀린 요청에는 로그인 칸이 없다. 휴대폰 너비에서도 넘치지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const o = await open(page);
  await page.fill('#uid', 'other');
  await page.fill('#pw', 'right');
  await page.click('#b-login');
  await expect(page.locator('#co option')).toHaveText(['남의회사']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.click('#b-cancel');
  await expect(page.locator('h1')).toHaveText('claude');
  expect(o.landed().searchParams.get('error')).toBe('access_denied');
  expect(o.landed().searchParams.get('code')).toBeNull();

  await page.goto(s.base + '/authorize?client_id=nope&redirect_uri=https://evil.example/cb&response_type=code');
  await expect(page.locator('#problem')).toContainText('등록되지 않은 연결');
  await expect(page.locator('#uid')).toHaveCount(0);
});
