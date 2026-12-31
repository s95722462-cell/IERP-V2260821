// 휴대폰 입출고(scan.html) 시험 — 메모리 DB, 가짜 카메라(그림을 비춘 캔버스)로 실제 인식까지 거친다.
const { test, expect, devices } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const LabelParser = require('../js/label-parser.js');
const StockCalc = require('../functions/lib/stock-calc.js');

const APP_DIR = process.env.IERP_DIR || path.join(__dirname, '..');
const MOCK = fs.readFileSync(path.join(__dirname, 'mock-firebase.js'), 'utf8');
const BASE = 'http://localhost/';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const QR1 = '31W4256            250317250625446-D20230307074JP';
const QR2 = '31W4256            250317250665135-D20230308074JP';
const img = (n) => 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'fixtures', n + '.png')).toString('base64');

let realHits, errors;
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function wire(page) {
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('iERP_autoBackupOff', '1'));
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.includes('gstatic.com/firebasejs/')) return route.fulfill({ contentType: 'application/javascript', body: url.includes('app-compat') ? MOCK : '/* stub */' });
    if (/googleapis\.com|firebaseio\.com|firebaseapp\.com|run\.app/.test(url)) { realHits.push(url); return route.abort(); }
    if (url.startsWith(BASE)) {
      const file = path.join(APP_DIR, decodeURIComponent(new URL(url).pathname.slice(1)) || 'index.html');
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      let body = fs.readFileSync(file);
      if (file.endsWith('.html')) body = body.toString('utf8').replace(/(firebasejs\/[^"]+")\s+integrity="[^"]+"\s+crossorigin="anonymous"/g, '$1');
      return route.fulfill({ contentType: MIME[path.extname(file)] || 'application/octet-stream', body });
    }
    return url.startsWith('data:') || url.startsWith('blob:') ? route.continue() : (/cdn\.jsdelivr\.net/.test(url) ? route.continue() : route.abort());
  });
  // 가짜 카메라: window.__show(그림) 으로 비추는 라벨을 바꾼다
  await page.addInitScript(() => {
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
    const g = c.getContext('2d'); let im = null;
    setInterval(() => { g.fillStyle = '#cfc9bd'; g.fillRect(0, 0, 1280, 720); if (im) { const w = im.width, h = im.height; g.fillStyle = '#fff'; g.fillRect(640 - w / 2 - 20, 360 - h / 2 - 20, w + 40, h + 40); g.drawImage(im, 640 - w / 2, 360 - h / 2); } }, 40);
    window.__show = async (src) => { if (!src) { im = null; return; } const i = new Image(); i.src = src; await i.decode(); im = i; };
    window.__camCalls = 0;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { window.__camCalls++; if (window.__camDeny) { const e = new Error('no'); e.name = 'NotAllowedError'; throw e; } return c.captureStream(25); } } });
  });
}
test.beforeEach(async ({ page }) => { realHits = []; errors = []; await wire(page); });
test.afterEach(() => { expect(realHits).toEqual([]); expect(errors).toEqual([]); });

const SEED = {
  customers: { c1: { name: '유니테크', createdAt: { seconds: 1, nanoseconds: 0 } }, c2: { name: '오성전기', createdAt: { seconds: 2, nanoseconds: 0 } } },
  products: {
    p1: { code: '', name: 'QJ71E71-100', spec: '이더넷', price: 300000, initStock: 2, safeStock: 0, createdAt: { seconds: 1, nanoseconds: 0 } },
    p2: { code: '', name: '서보모터', spec: 'HG-KR43', price: 200000, initStock: 1, safeStock: 0, createdAt: { seconds: 2, nanoseconds: 0 } }
  }
};
async function login(page, file, { seed = SEED, store, staff } = {}) {
  await page.goto(BASE + file);
  await page.waitForFunction(() => typeof doRegister === 'function' && document.querySelector('#lid, #ls-login'));
  await page.evaluate(async ({ seed, store }) => {
    await doRegister({ username: 'tester', password: 'secret123', company: '테스트상사' });
    const s = window.__mockFb.store;
    if (store) { s.clear(); Object.entries(store).forEach(([p, m]) => s.set(p, new Map(Object.entries(m)))); }
    else Object.entries(seed).forEach(([c, m]) => s.set(`users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/${c}`, new Map(Object.entries(m))));
    await doLogout();
  }, { seed, store });
  if (staff) await page.evaluate(async (staff) => {
    const owner = computeSafeId('tester'), me = computeSafeId('jik');
    const mail = authEmailOf(me).toLowerCase(), s = window.__mockFb.store;
    await firebase.auth().createUserWithEmailAndPassword(mail, 'secret123'); await firebase.auth().signOut();
    s.get('users').set(me, { displayId: 'jik', memberOf: owner });
    s.set(`users/${owner}/staff`, new Map([[mail, { active: true, name: '김대리', ...staff }]]));
  }, staff);
  const u = staff ? 'jik' : 'tester';
  if (file.startsWith('scan')) { await page.fill('#lid', u); await page.fill('#lpw', 'secret123'); await page.click('#lbtn'); await expect(page.locator('#look')).toBeEnabled(); }
  else { await page.evaluate(() => LayoutShell.showLoginScreen()); await page.fill('#ls-login-id', u); await page.fill('#ls-login-pw', 'secret123'); await page.click('#ls-login-btn'); await expect(page.locator('#ls-app')).toBeVisible(); }
}
const exportStore = (page) => page.evaluate(() => Object.fromEntries(Array.from(window.__mockFb.store.entries()).map(([p, m]) => [p, Object.fromEntries(m)])));
const col = (page, c) => page.evaluate((c) => window.__mockFb.dump(`users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/${c}`), c);
const dialogs = (page, answer = () => true) => { const seen = []; page.on('dialog', async (d) => { seen.push(d.message()); await (answer(d.message()) ? d.accept() : d.dismiss()); }); return seen; };
async function start(page, kind, partner) { await page.click(`[data-kind="${kind}"]`); await page.fill('#pq', partner); await page.click('#plist [data-id]'); await expect(page.locator('#done')).toBeVisible(); }
/** 블루투스 리더처럼 글자를 빠르게 치고 Enter */
async function reader(page, text) { await page.evaluate((t) => { document.activeElement && document.activeElement.blur(); for (const ch of t) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true })); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); }, text); }
const pick = async (page, q) => { await page.fill('#sq', q); await page.click('#sl [data-id]'); };

test('라벨 풀기: 미쓰비시 QR · GS1 · 상품 바코드 · 형명', () => {
  expect(LabelParser.parse(QR1)).toMatchObject({ key: 'GC:1W4256', serial: '250317250625446-D', mfgDate: '20230307' });
  expect(LabelParser.parse(QR2).serial).toBe('250317250665135-D');
  expect(LabelParser.parse('0104902778123454112301012112AB\x1d10L7')).toMatchObject({ key: 'GTIN:04902778123454', serial: '12AB' });
  expect(LabelParser.parse('4902778123454')).toMatchObject({ key: '4902778123454', serial: '' });
  expect(LabelParser.parse('  ')).toBeNull();
  const ps = [{ id: 'a', name: '서보', spec: 'HG-KR43' }];
  expect(LabelParser.match(LabelParser.parse('hg-kr43'), ps, new Map()).product.id).toBe('a');
  const near = LabelParser.match(LabelParser.parse('HG-KR43BJ'), ps, new Map()); // 비슷할 뿐이면 저절로 잡지 않는다
  expect(near.product).toBeNull(); expect(near.suggest[0].id).toBe('a');
});

test('재고 계산: 스캔 대기분은 더하고, 정식 전표가 되면 한 번만 센다', () => {
  const p = [{ id: 'p1', name: 'A', spec: '', initStock: 10 }];
  const d = [{ id: 'd1', source: 'scan', kind: 'purchase', items: [{ productId: 'p1', qty: 5 }] }, { id: 'd2', source: 'scan', kind: 'sale', items: [{ productId: 'p1', qty: 2 }] }, { id: 'd3', source: 'claude', kind: 'purchase', items: [{ productId: 'p1', qty: 100 }] }];
  expect(StockCalc.computeStock(p, [], [], d)[0]).toMatchObject({ current: 13, scanIn: 5, scanOut: 2, inQty: 0 });
  expect(StockCalc.computeStock(p, [], [])[0].current).toBe(10);
  const pur = [{ id: 'x', productId: 'p1', qty: 5, date: '2026-12-30', draftId: 'd1' }]; // 임시 전표 지우기가 실패해 남아 있어도
  expect(StockCalc.computeStock(p, pur, [], d)[0].current).toBe(13);
});

test('카메라: QR 을 실제로 읽어 처음 한 번 품목을 고르고, 두 번째부터 자동 · 같은 물건은 한 번만', async ({ page }) => {
  dialogs(page);
  await login(page, 'scan.html');
  await start(page, 'purchase', '오성');
  await expect(page.locator('#cam')).toHaveClass(/on/);
  await page.evaluate((s) => window.__show(s), img('qr1'));
  await expect(page.locator('#sheet h2').first()).toHaveText('처음 보는 라벨입니다');
  await pick(page, 'QJ71E71');
  await expect(page.locator('.line input')).toHaveValue('1');
  await page.waitForTimeout(2200);                        // 계속 비추고 있어도 늘지 않는다
  await expect(page.locator('.line input')).toHaveValue('1');
  await page.evaluate(() => window.__show(null)); await page.waitForTimeout(1700);
  await page.evaluate((s) => window.__show(s), img('qr1')); // 같은 상자를 다시 비춤
  await expect(page.locator('#toast')).toContainText('이미 찍은 물건');
  await expect(page.locator('.line input')).toHaveValue('1');
  await page.evaluate((s) => window.__show(s), img('qr2')); // 다른 상자 → 묻지 않고 바로
  await expect(page.locator('.line input')).toHaveValue('2');
  await expect(page.locator('.line .sub')).toContainText('시리얼 2개');
  expect(await col(page, 'labelMap')).toMatchObject([{ key: 'GC:1W4256', productId: 'p1' }]);
});

test('카메라: 바코드(EAN·Code128)를 실제로 읽는다', async ({ page }) => {
  dialogs(page);
  await login(page, 'scan.html');
  await start(page, 'sale', '유니');
  await page.evaluate((s) => window.__show(s), img('c128')); // 규격과 똑같은 바코드 → 바로
  await expect(page.locator('.line')).toContainText('HG-KR43');
  await page.evaluate((s) => window.__show(s), img('ean'));
  await expect(page.locator('#sheet .raw')).toHaveText('4902778123454');
  await page.click('#sig'); await page.waitForTimeout(1900);  // 무시한 코드는 다시 묻지 않는다
  await expect(page.locator('#sheet')).toHaveCount(0);
  await expect(page.locator('.line')).toHaveCount(1);
});

test('카메라가 막혀도 리더·손 입력으로 찍을 수 있고, 나가면 카메라를 끈다', async ({ page }) => {
  dialogs(page);
  await login(page, 'scan.html');
  await page.evaluate(() => { window.__camDeny = true; });
  await start(page, 'purchase', '오성');
  await expect(page.locator('#camMsg')).toContainText('카메라가 막혀');
  await reader(page, QR1); await pick(page, 'QJ71E71');
  await reader(page, QR2);
  await expect(page.locator('.line input')).toHaveValue('2');
  // 한글 자판 상태의 리더: e.key 가 한글이어도 글쇠 위치로 읽는다
  await page.evaluate(() => { const k = (key, code, shiftKey) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, code, shiftKey: !!shiftKey, bubbles: true, cancelable: true })); k('ㅗ', 'KeyH', true); k('ㅎ', 'KeyG', true); k('-', 'Minus'); k('ㅏ', 'KeyK', true); k('ㄲ', 'KeyR', true); k('4', 'Digit4'); k('3', 'Digit3'); k('Enter', 'Enter'); });
  await expect(page.locator('.line')).toHaveCount(2);
  await page.fill('#ti', 'hg-kr43'); await page.click('.typed button');
  await expect(page.locator('.line', { hasText: 'HG-KR43' }).locator('input')).toHaveValue('2');
  await page.evaluate(() => { window.__camDeny = false; });
  await page.click('#camBtn'); await expect(page.locator('#cam')).toHaveClass(/on/);
  await page.click('#back');
  await expect(page.locator('[data-kind="purchase"]')).toContainText('찍던 것 4개');
  await page.click('[data-kind="purchase"]');
  await expect(page.locator('.line')).toHaveCount(2);
});

test('입고 전체: 휴대폰 → PC 재고에 바로 반영 → 확인·저장 → 두 번 세지 않음, 시리얼은 명세서에 없음', async ({ page, context }) => {
  dialogs(page);
  await login(page, 'scan.html');
  await start(page, 'purchase', '오성');
  await reader(page, QR1); await pick(page, 'QJ71E71'); await reader(page, QR2);
  await page.locator('.line [data-a="plus"]').click();
  await expect(page.locator('.line .sub')).toContainText('재고 2 → 5');
  await page.click('#done');
  await expect(page.locator('#toast')).toContainText('입고 3개 완료');
  const [d] = await col(page, 'aiDrafts');
  expect(d).toMatchObject({ kind: 'purchase', source: 'scan', partnerId: 'c2', partnerName: '오성전기', memo: '', by: 'tester' });
  expect(d.items).toMatchObject([{ productId: 'p1', qty: 3, unitPrice: -1, serials: ['250317250625446-D', '250317250665135-D'] }]);
  expect(await col(page, 'serialMoves')).toHaveLength(2);
  await expect(page.locator('.note a')).toBeVisible();

  const pc = await context.newPage(); await pc.setViewportSize({ width: 1280, height: 900 });
  await wire(pc); const asked = dialogs(pc);
  await login(pc, 'index.html', { store: await exportStore(page) });
  await pc.click('.ls-menu-item[data-panel="stock"]');
  const row = pc.locator('#stock-list-card tr', { hasText: 'QJ71E71-100' });
  await expect(row).toContainText('스캔 대기 입고 3');
  const cur = () => pc.evaluate(() => StockModule.computeStock().find((s) => s.id === 'p1').current);
  expect(await cur()).toBe(5);
  await pc.click('#ai-fab');
  await expect(pc.locator('.ai-card')).toContainText('휴대폰 스캔 · 매입');
  await pc.click('.ai-card [data-act="confirm"]');
  await expect(pc.locator('#pu-panel-title')).toHaveText('스캔 입고 확인 (매입)');
  await expect(pc.locator('#pu-memo')).toHaveValue('');
  await pc.locator('#pu-items-container .ri-price').first().fill('250000');
  await pc.click('#pu-save-btn');
  await expect(pc.locator('#pu-panel-bg')).toBeHidden();
  await expect.poll(async () => (await col(pc, 'aiDrafts')).length).toBe(0);
  const rows = await col(pc, 'purchases');
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ qty: 3, unitPrice: 250000, draftId: d.id });
  expect(JSON.stringify(rows)).not.toContain('250317250625446');
  expect(await cur()).toBe(5);
  await expect(row).not.toContainText('스캔 대기');
  expect(asked.filter((m) => /부족|단가가 0/.test(m))).toEqual([]);
});

test('출고 전체: 있는 만큼 나가면 PC 확인 때 재고 부족을 묻지 않는다 · 시리얼 조회', async ({ page, context }) => {
  const asked = dialogs(page);
  await login(page, 'scan.html');
  await start(page, 'sale', '유니');
  await reader(page, QR1); await pick(page, 'QJ71E71'); await reader(page, QR2);
  await page.click('#done'); await expect(page.locator('#toast')).toContainText('출고 2개 완료');
  expect(asked.at(-1)).not.toContain('재고보다');
  await page.click('#look'); await page.fill('#ti', '250317250625446-D'); await page.click('.typed button');
  await expect(page.locator('.hist')).toContainText('출고'); await expect(page.locator('.hist')).toContainText('유니테크');
  await expect(page.locator('.stk strong')).toContainText('0');
  const store = await exportStore(page);

  const pc = await context.newPage(); await pc.setViewportSize({ width: 1280, height: 900 });
  await wire(pc); const pcAsked = dialogs(pc);
  await login(pc, 'index.html', { store });
  await pc.click('#ai-fab'); await pc.click('.ai-card [data-act="confirm"]');
  await pc.click('#sl-save-btn');
  await expect(pc.locator('#sl-panel-bg')).toBeHidden();
  await expect.poll(async () => (await col(pc, 'aiDrafts')).length).toBe(0);
  expect(pcAsked).toEqual([]);
  expect(await pc.evaluate(() => StockModule.computeStock().find((s) => s.id === 'p1').current)).toBe(0);

  // 버리기: 재고·시리얼 원상 복구
  const pc2 = await context.newPage(); await pc2.setViewportSize({ width: 1280, height: 900 });
  await wire(pc2); dialogs(pc2);
  await login(pc2, 'index.html', { store });
  await pc2.click('#ai-fab'); await pc2.click('.ai-card [data-act="discard"]');
  await expect.poll(async () => (await col(pc2, 'serialMoves')).length + (await col(pc2, 'aiDrafts')).length).toBe(0);
  expect(await pc2.evaluate(() => StockModule.computeStock().find((s) => s.id === 'p1').current)).toBe(2);
});

test('재고보다 많은 출고는 묻고, 거절하면 아무것도 안 들어간다 · 품목 바꾸기 · 새 품목', async ({ page }) => {
  let ok = false;
  const asked = dialogs(page, (m) => (/재고보다/.test(m) ? ok : true));
  await login(page, 'scan.html');
  await start(page, 'sale', '유니');
  await reader(page, 'HG-KR43');
  await page.locator('.line input').fill('3'); await page.locator('.line input').blur();
  await expect(page.locator('.line')).toHaveClass(/short/);
  await page.click('#done');
  expect(asked.at(-1)).toContain('재고 1, 출고 3');
  expect(await col(page, 'aiDrafts')).toHaveLength(0);
  await expect(page.locator('.line input')).toHaveValue('3');
  await page.locator('[data-a="remap"]').click(); await pick(page, 'QJ71');
  await expect(page.locator('.line')).toContainText('QJ71E71-100');
  await reader(page, '8801234567890');
  await page.click('#snew'); await page.fill('#nn', '차단기'); await page.fill('#ns', 'BW32'); await page.click('#nf button');
  await expect(page.locator('.line')).toHaveCount(2);
  // 등록 창이 닫히고 라벨 연결이 저장된 다음에 다시 찍는다 (사람은 이보다 빨리 찍을 수 없다)
  await expect(page.locator('#sheet')).toHaveCount(0);
  await expect.poll(async () => (await col(page, 'labelMap')).some((m) => m.key === '8801234567890')).toBe(true);
  await reader(page, '8801234567890');
  await expect(page.locator('.line', { hasText: 'BW32' }).locator('input')).toHaveValue('2');
  ok = true; await page.click('#done'); await expect(page.locator('#toast')).toContainText('완료');
  expect((await col(page, 'aiDrafts'))[0].items).toHaveLength(2);
});

test('저장이 실패하면 목록이 남고, 다시 누르면 한 장만 생긴다', async ({ page }) => {
  dialogs(page);
  await login(page, 'scan.html');
  await start(page, 'purchase', '오성');
  await reader(page, 'HG-KR43');
  await page.evaluate(() => { window.__bw = batchWrite; batchWrite = async (ops) => { await window.__bw(ops.slice(0, 0)); throw new Error('끊김'); }; });
  await page.click('#done'); await expect(page.locator('#toast')).toContainText('목록은 그대로');
  await expect(page.locator('.line')).toHaveCount(1);
  await page.evaluate(() => { batchWrite = window.__bw; });
  await page.click('#done'); await expect(page.locator('#toast')).toContainText('입고 1개 완료');
  expect(await col(page, 'aiDrafts')).toHaveLength(1);
});

test('직원 권한: 보기 전용은 조회만, 영업 담당은 출고만', async ({ page, context }) => {
  await login(page, 'scan.html', { staff: { role: 'viewer', menus: ['sales', 'purchase', 'stock'] } });
  await expect(page.locator('[data-kind="purchase"]')).toBeDisabled(); await expect(page.locator('[data-kind="sale"]')).toBeDisabled();
  const p2 = await context.newPage(); await wire(p2);
  await login(p2, 'scan.html', { staff: { role: 'editor', menus: ['sales', 'stock'] } });
  await expect(p2.locator('[data-kind="purchase"]')).toBeDisabled(); await expect(p2.locator('[data-kind="sale"]')).toBeEnabled();
});
