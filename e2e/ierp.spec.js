// iERP 2.0 E2E — runs the real app files against an in-memory Firebase mock.
// Every request to real Firebase/Google endpoints is aborted and counted (must stay 0).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const APP_DIR = process.env.IERP_DIR || path.join(__dirname, '..');
const MOCK = fs.readFileSync(path.join(__dirname, 'mock-firebase.js'), 'utf8');
const BASE = 'http://ierp.test/';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

let realFirebaseHits;

test.beforeEach(async ({ page }) => {
  realFirebaseHits = [];
  // 자동 백업 다운로드가 다른 테스트의 waitForEvent('download')에 끼어들지 않도록
  // 기본은 꺼둔다 (자동 백업 테스트에서만 다시 켠다). 새로고침해도 유지된다.
  await page.addInitScript(() => { if (!sessionStorage.getItem('__autoBackupTest')) localStorage.setItem('iERP_autoBackupOff', '1'); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.includes('gstatic.com/firebasejs/')) {
      return route.fulfill({ contentType: 'application/javascript', body: url.includes('app-compat') ? MOCK : '/* stub */' });
    }
    if (/googleapis\.com|firebaseio\.com|firebaseapp\.com|firebase\.google|cloudfunctions\.net|run\.app|anthropic\.com|claude\.ai/.test(url)) {
      realFirebaseHits.push(url);
      return route.abort();
    }
    if (url.startsWith(BASE)) {
      const rel = decodeURIComponent(new URL(url).pathname.slice(1)) || 'index.html';
      const file = path.join(APP_DIR, rel);
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      let body = fs.readFileSync(file);
      // Firebase SDK는 mock으로 바꿔치기하므로 그 스크립트의 SRI 속성만 뗀다
      // (xlsx·Chart.js는 실제 CDN 파일을 받아 SRI 검증을 그대로 거친다).
      if (rel === 'index.html') {
        body = body.toString('utf8').replace(/(firebasejs\/[^"]+")\s+integrity="[^"]+"\s+crossorigin="anonymous"/g, '$1');
      }
      return route.fulfill({ contentType: MIME[path.extname(file)] || 'application/octet-stream', body });
    }
    return route.continue(); // CDN libs (xlsx, chart.js)
  });
});

test.afterEach(() => {
  expect(realFirebaseHits, 'must never contact the real Firebase project').toEqual([]);
});

async function boot(page) {
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await (d.type() === 'prompt' ? d.dismiss() : d.accept()); });
  await page.goto(BASE);
  await expect(page.locator('#ls-login')).toBeVisible();
  await page.evaluate(async () => {
    await doRegister({ username: 'tester', password: 'secret123', company: '테스트상사' });
    await doLogout();
    LayoutShell.showLoginScreen();
  });
  await page.fill('#ls-login-id', 'tester');
  await page.fill('#ls-login-pw', 'secret123');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-app')).toBeVisible();
  await expect(page.locator('#ls-sync-label')).toHaveText('실시간 동기화 중');
  return dialogs;
}
const nav = (page, id) => page.click(`.ls-menu-item[data-panel="${id}"]`);
const coPath = async (page, col) => page.evaluate((c) => `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/${c}`, col);
const dump = async (page, col) => page.evaluate((p) => window.__mockFb.dump(p), await coPath(page, col));

async function addCustomer(page, name) {
  await nav(page, 'customers');
  await page.click('#cu-add-btn');
  await page.fill('#cu-name', name);
  await page.click('#cu-save-btn');
  await expect(page.locator('#cu-panel-bg')).toBeHidden();
}
async function addProduct(page, { name, spec, price, init }) {
  await nav(page, 'products');
  await page.click('#pr-add-btn');
  await page.fill('#pr-name', name);
  await page.fill('#pr-spec', spec);
  await page.fill('#pr-price', String(price));
  await page.fill('#pr-initstock', String(init));
  await page.click('#pr-save-btn');
  await expect(page.locator('#pr-panel-bg')).toBeHidden();
  // 새 품목 저장 뒤 '바로 전표 작성?' 창 — 기존 시험은 아니오
  await page.click('#pr-quick-no');
  await expect(page.locator('#pr-quick-modal')).toBeHidden();
}
async function fillTxRow(page, prefix, row, { item, qty, price, isReturn }) {
  const r = page.locator(`#${prefix}-items-container .sl-item-row`).nth(row);
  await r.locator('.ri-item').fill(item);
  await r.locator('.ri-item').dispatchEvent('change');
  await r.locator('.ri-qty').fill(String(qty));
  if (price !== undefined) { await r.locator('.ri-price').fill(String(price)); }
  if (isReturn) await r.locator('.ri-return').check();
}
async function addPurchase(page, { vendor, date, item, qty, price }) {
  await nav(page, 'purchase');
  await page.click('#pu-add-btn');
  await page.fill('#pu-date', date);
  await page.fill('#pu-vendor-name', vendor);
  await fillTxRow(page, 'pu', 0, { item, qty, price });
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
}
async function addSale(page, { buyer, date, item, qty, price, isReturn }) {
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-date', date);
  await page.fill('#sl-buyer-name', buyer);
  await fillTxRow(page, 'sl', 0, { item, qty, price, isReturn });
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// ─────────────────────────────────────────────────────────────

test('로그인: 틀린 비밀번호 / 없는 아이디 / 정상 로그인', async ({ page }) => {
  await boot(page);
  await page.click('#ls-logout-btn');
  await expect(page.locator('#ls-login')).toBeVisible();

  await page.fill('#ls-login-id', 'tester');
  await page.fill('#ls-login-pw', 'wrongpw');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-login-err')).toHaveText('비밀번호가 틀렸습니다');

  await page.fill('#ls-login-id', 'nobody');
  await page.fill('#ls-login-pw', 'whatever');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-login-err')).toHaveText('아이디가 존재하지 않습니다');

  await page.fill('#ls-login-id', 'tester');
  await page.fill('#ls-login-pw', 'secret123');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-app')).toBeVisible();
  await expect(page.locator('#ls-company-tabs')).toHaveText('테스트상사');
});

test('메뉴 9개 화면이 모두 열린다', async ({ page }) => {
  await boot(page);
  for (const id of ['dashboard', 'daily', 'sales', 'purchase', 'stock', 'customers', 'products', 'dataimport', 'settings']) {
    await nav(page, id);
    await expect(page.locator(`#panel-${id}`)).toBeVisible();
  }
});

test('거래처: 등록/수정/삭제 + XSS 이스케이프', async ({ page }) => {
  await boot(page);
  const xss = '<img src=x onerror="window.__xss=1">악성';
  await addCustomer(page, xss);
  await expect(page.locator('#cu-list-card tbody')).toContainText(xss);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();

  await page.locator('#cu-list-card button[data-act="edit"]').first().click();
  await page.fill('#cu-name', '(주)정상거래처');
  await page.click('#cu-save-btn');
  await expect(page.locator('#cu-list-card tbody')).toContainText('(주)정상거래처');

  await page.locator('#cu-list-card button[data-act="del"]').first().click();
  await expect(page.locator('#cu-list-card tbody')).toContainText('데이터가 없습니다');
});

test('매입 → 매출 FIFO 원가, 재고현황, 일별현황', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1200 });

  const pur = await dump(page, 'purchases');
  expect(pur).toHaveLength(1);
  expect(pur[0]).toMatchObject({ qty: 5, unitPrice: 1200, subtotal: 6000, vat: 600, total: 6600, remainingQty: 5 });
  expect(pur[0].docNo).toMatch(/^P\d{8}-01$/);

  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 12, price: 2000 });
  const sales = await dump(page, 'sales');
  expect(sales).toHaveLength(1);
  expect(sales[0]).toMatchObject({ qty: 12, subtotal: 24000, vat: 2400, total: 26400, costOfGoods: 12400, costEstimated: false });

  await nav(page, 'stock');
  const row = page.locator('#stock-list-card tbody tr').first();
  await expect(row).toContainText('3');
  await expect(page.locator('#stock-kpis')).toContainText('₩3,600');

  await nav(page, 'daily');
  await expect(page.locator('#daily-kpis')).toContainText('₩26,400');
  await expect(page.locator('#daily-kpis')).toContainText('₩6,600');
  await expect(page.locator('#daily-kpis')).toContainText('₩11,600'); // 24000 - 12400
  await page.locator('#daily-list-card tbody tr', { hasText: '매출' }).first().click();
  await expect(page.locator('#daily-detail-panel')).toBeVisible();
});

test('[회귀] 매출 전표를 수정 없이 다시 저장해도 FIFO 재고가 이중 차감되면 안 된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 4, price: 2000 });
  let prod = (await dump(page, 'products'))[0];
  expect(prod.initStockRemaining).toBe(6);

  await nav(page, 'sales');
  await page.locator('#sl-list-card button[data-act="edit"]').first().click();
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  prod = (await dump(page, 'products'))[0];
  expect(prod.initStockRemaining, '재저장 후에도 남은 초기재고는 6이어야 함').toBe(6);
});

test('[회귀] 매출 삭제 시 FIFO 뱃치가 복원되어야 한다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 4, price: 2000 });
  await nav(page, 'sales');
  await page.locator('#sl-list-card button[data-act="del"]').first().click();
  await expect(page.locator('#sl-list-card tbody')).toContainText('데이터가 없습니다');
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis'), '재고금액은 10 x 1,000').toContainText('₩10,000');
});

test('매입 뱃치까지 걸친 매출: 재저장 시 유지, 선택삭제 시 초기재고·매입 모두 복원', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 2 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1200 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 4, price: 2000 });
  const check = async (init, rem) => {
    expect((await dump(page, 'products'))[0].initStockRemaining).toBe(init);
    expect((await dump(page, 'purchases'))[0].remainingQty).toBe(rem);
  };
  await check(0, 3);
  expect((await dump(page, 'sales'))[0].costOfGoods).toBe(4400);

  await nav(page, 'sales');
  await page.locator('#sl-list-card button[data-act="edit"]').first().click();
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  await check(0, 3);
  expect((await dump(page, 'sales'))[0].costOfGoods).toBe(4400);

  await page.locator('#sl-list-card .te-row-check').first().check();
  await page.click('#sl-list-card [data-role="bulk-delete"]');
  await expect(page.locator('#sl-list-card tbody')).toContainText('데이터가 없습니다');
  await check(2, 5);
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis')).toContainText('₩8,000'); // 2x1000 + 5x1200
});

test('[회귀] 반품(G 전표)을 일별현황에서 클릭하면 상세가 열려야 한다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 2, price: 2000, isReturn: true });
  const s = (await dump(page, 'sales'))[0];
  expect(s.docNo).toMatch(/^G/);
  expect(s.total).toBe(-4400);
  await nav(page, 'daily');
  await page.locator('#daily-list-card tbody tr').first().click();
  await expect(page.locator('#daily-detail-panel')).toBeVisible({ timeout: 2000 });
});

test('여러 품목 한 전표 + 명세서(인쇄 영역) 생성', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addProduct(page, { name: '모터', spec: 'M-1', price: 5000, init: 3 });
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-buyer-name', '고객B');
  await fillTxRow(page, 'sl', 0, { item: '센서 (S-100)', qty: 2 });
  await page.click('#sl-add-row-btn');
  await fillTxRow(page, 'sl', 1, { item: '모터 (M-1)', qty: 1 });
  await expect(page.locator('#sl-doc-totals')).toHaveText('공급가액 7,000 + 부가세(10%) 700 = 합계 7,700');
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  expect(await dump(page, 'sales')).toHaveLength(2);
  await expect(page.locator('#sl-list-card tbody tr')).toHaveCount(1); // grouped by docNo

  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();
  expect(await page.evaluate(() => window.__printed)).toBe(1);
  await expect(page.locator('#invoice-print-area')).toContainText('거 래 명 세 서');
  await expect(page.locator('#invoice-print-area')).toContainText('7,700');
});

test('명세서 PC 인쇄: PDF 기본 파일 이름이 거래처명+전표 날짜-순번이고 끝나면 제목이 돌아온다', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => { window.__printTitle = document.title; }; });
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '유니테크', date: today(), item: '센서 (S-100)', qty: 1 });
  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();
  expect(await page.evaluate(() => window.__printTitle)).toBe(`유니테크${today().replace(/-/g, '')}-01`);
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  expect(await page.title()).toBe('iERP 2.0');
});

test('[회귀] 명세서 8품목(절취선 2단)에서도 합계가 반 장 안에 보인다 (2026-10-23 합계 잘림)', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => {}; });
  await addCustomer(page, '고객C');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 50 });
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-buyer-name', '고객C');
  for (let i = 0; i < 8; i++) {
    if (i) await page.click('#sl-add-row-btn');
    await fillTxRow(page, 'sl', i, { item: '센서 (S-100)', qty: 1 });
  }
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();
  await expect(page.locator('#invoice-print-area .inv-copy')).toHaveCount(2);
  await page.emulateMedia({ media: 'print' });
  const fit = await page.evaluate(() => [...document.querySelectorAll('#invoice-print-area .inv-copy')].map((c) => {
    const t = c.querySelector('.inv-total-final').getBoundingClientRect();
    return t.height > 0 && t.bottom <= c.getBoundingClientRect().bottom + 0.5;
  }));
  await page.emulateMedia({ media: 'screen' });
  expect(fit).toEqual([true, true]);
});

test('명세서에 매출 비고(고객 주문번호·코멘트)가 찍히고, 8품목 반 장에서도 합계가 보인다 (2026-11-17)', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => {}; });
  await addCustomer(page, '고객D');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 50 });
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-buyer-name', '고객D');
  for (let i = 0; i < 8; i++) {
    if (i) await page.click('#sl-add-row-btn');
    await fillTxRow(page, 'sl', i, { item: '센서 (S-100)', qty: 1 });
  }
  await page.fill('#sl-memo', '주문번호 PO-2611-0042 / 오전 납품');
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();
  await expect(page.locator('#invoice-print-area .inv-copy')).toHaveCount(2);
  await expect(page.locator('#invoice-print-area .inv-memo').first()).toContainText('주문번호 PO-2611-0042 / 오전 납품');
  await page.emulateMedia({ media: 'print' });
  const fit = await page.evaluate(() => [...document.querySelectorAll('#invoice-print-area .inv-copy')].map((c) => {
    const box = c.getBoundingClientRect();
    const t = c.querySelector('.inv-total-final').getBoundingClientRect();
    const m = c.querySelector('.inv-memo').getBoundingClientRect();
    return t.height > 0 && m.height > 0 && t.bottom <= box.bottom + 0.5 && m.bottom <= box.bottom + 0.5;
  }));
  await page.emulateMedia({ media: 'screen' });
  expect(fit).toEqual([true, true]);
});

test('[회귀] 모바일에서는 명세서를 미리보기로 띄우고 그 안의 버튼으로 인쇄한다 (iOS Safari 무반응 대응)', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 2 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sl-list-card .te-card-actions button[data-act="invoice"]').first().click();
  expect(await page.evaluate(() => window.__printed)).toBeUndefined();
  await expect(page.locator('#invoice-print-area')).toBeVisible();
  await expect(page.locator('#invoice-print-area')).toContainText('2,200');
  await page.click('#invoice-print-area [data-role="inv-print"]');
  expect(await page.evaluate(() => window.__printed)).toBe(1);
  await page.click('#invoice-print-area [data-role="inv-close"]');
  await expect(page.locator('#invoice-print-area')).toBeHidden();
});

test('[회귀] 모바일 명세서: PDF 저장 버튼으로 PDF 파일이 만들어진다 (홈 화면 앱·앱 안 브라우저 대응)', async ({ page }) => {
  test.setTimeout(60000);
  await boot(page);
  await addCustomer(page, '고객P');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객P', date: today(), item: '센서 (S-100)', qty: 3 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sl-list-card .te-card-actions button[data-act="invoice"]').first().click();
  await expect(page.locator('#invoice-print-area')).toBeVisible();
  // 1) 공유 기능이 없으면 PDF 파일을 내려받는다
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 45000 }),
    page.click('#invoice-print-area [data-role="inv-pdf"]')
  ]);
  expect(dl.suggestedFilename()).toBe(`고객P${today().replace(/-/g, '')}-01.pdf`);
  const buf = fs.readFileSync(await dl.path());
  expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  expect(buf.length).toBeGreaterThan(5000);
  // 명세서는 A4 한 장 — 빈 2쪽이 붙으면 안 된다
  const pageCount = (b) => (b.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  expect(pageCount(buf)).toBe(1);
  // 아이폰처럼 글꼴이 커서 시트가 A4보다 조금 길어져도(아래 빈 여백) 한 장이어야 한다
  await page.addStyleTag({ content: '#invoice-print-area .inv-preview-sheet { min-height: 315mm; }' });
  const [dl2] = await Promise.all([
    page.waitForEvent('download', { timeout: 45000 }),
    page.click('#invoice-print-area [data-role="inv-pdf"]')
  ]);
  expect(pageCount(fs.readFileSync(await dl2.path()))).toBe(1);
  // 2) 공유 기능이 있으면(아이폰) 공유 시트로 PDF 파일을 넘긴다
  await page.evaluate(() => {
    navigator.canShare = (d) => !!(d && d.files && d.files.length);
    navigator.share = async (d) => { window.__shared = d.files.map((f) => [f.name, f.type, f.size]); };
  });
  await page.click('#invoice-print-area [data-role="inv-pdf"]');
  await expect.poll(() => page.evaluate(() => window.__shared), { timeout: 30000 }).toBeTruthy();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared[0][1]).toBe('application/pdf');
  expect(shared[0][2]).toBeGreaterThan(5000);
  await expect(page.locator('#invoice-print-area [data-role="inv-pdf"]')).toBeEnabled();
});

test('[회귀] 모바일 명세서 미리보기: 화면 폭 안에 다 들어오고 합계 줄이 겹치지 않는다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객Q');
  await addProduct(page, { name: '인버터', spec: 'FR-E820-7.5K-1', price: 704000, init: 10 });
  await addSale(page, { buyer: '고객Q', date: today(), item: '인버터 (FR-E820-7.5K-1)', qty: 2 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sl-list-card .te-card-actions button[data-act="invoice"]').first().click();
  await expect(page.locator('#invoice-print-area')).toBeVisible();
  const r = await page.evaluate(() => {
    const sheet = document.querySelector('#invoice-print-area .inv-preview-sheet');
    const sr = sheet.getBoundingClientRect();
    const lines = [...sheet.querySelectorAll('.inv-totals > *')].slice(0, 3).map((el) => el.getBoundingClientRect());
    let overlap = false;
    // 합계는 세로 3줄 또는 (절취선 2단일 때) 가로 한 줄 — 실제로 글자 상자가 겹치는지만 본다
    const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) if (hit(lines[i], lines[j])) overlap = true;
    return { right: sr.right, vw: window.innerWidth, overlap, n: lines.length };
  });
  expect(r.right).toBeLessThanOrEqual(r.vw);
  expect(r.overlap).toBe(false);
});

test('[회귀] 설정 화면에 로그인 아이디가 표시되어야 한다', async ({ page }) => {
  await boot(page);
  await nav(page, 'settings');
  await expect(page.locator('#st-uid')).toHaveValue('tester');
});

test('회사 추가/전환 시 데이터가 분리된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '첫회사거래처');
  await nav(page, 'settings');
  await page.fill('#st-new-co-name', '두번째회사');
  await page.click('#st-add-co');
  await page.click('#st-company-list button[data-act="switch"]');
  await expect(page.locator('#ls-company-tabs')).toHaveText('두번째회사');
  await nav(page, 'customers');
  await expect(page.locator('#cu-list-card tbody')).toContainText('데이터가 없습니다');
});

test('JSON 백업 내보내기 → 데이터 변경 → 복원', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 3, price: 2000 });

  await nav(page, 'settings');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#st-export-btn')]);
  const backupPath = await download.path();
  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  expect(backup.customers).toHaveLength(1);
  expect(backup.sales).toHaveLength(1);

  await addCustomer(page, '나중에추가된거래처');
  expect(await dump(page, 'customers')).toHaveLength(2);

  await nav(page, 'settings');
  // 복원 직전에 현재 데이터(거래처 2개)가 자동으로 먼저 내려받아져야 한다
  const [autoBackup] = await Promise.all([page.waitForEvent('download'), page.setInputFiles('#st-restore-file', backupPath)]);
  expect(autoBackup.suggestedFilename()).toMatch(/^iERP_before_restore_.*\.json$/);
  const before = JSON.parse(fs.readFileSync(await autoBackup.path(), 'utf8'));
  expect(before.customers.map((c) => c.name).sort()).toEqual(['고객B', '나중에추가된거래처']);
  await expect(page.locator('#st-restore-btn')).toHaveText('JSON에서 복원');
  await expect.poll(async () => (await dump(page, 'customers')).length).toBe(1);
  expect(await dump(page, 'sales')).toHaveLength(1);
  await nav(page, 'customers');
  await expect(page.locator('#cu-list-card tbody tr')).toHaveCount(1);
  await expect(page.locator('#cu-list-card tbody')).toContainText('고객B');
});

test('다크모드 토글이 새로고침 후에도 유지된다(localStorage)', async ({ page }) => {
  await boot(page);
  await page.click('#ls-theme-toggle');
  expect(await page.evaluate(() => document.body.getAttribute('data-theme'))).toBe('dark');
  await page.reload();
  expect(await page.evaluate(() => document.body.getAttribute('data-theme'))).toBe('dark');
});

test('품목 엑셀 업로드(대량 등록) — createdAt 포함, 중복 건너뜀', async ({ page }) => {
  const dialogs = await boot(page);
  await nav(page, 'products');
  const xlsxB64 = await page.evaluate(() => {
    const ws = XLSX.utils.aoa_to_sheet([['코드', '품목명', '규격', '기준단가', '초기재고'], ['C1', '볼트', 'M3', 100, 50], ['C1', '볼트', 'M3', 100, 50], ['C2', '너트', 'M3', 50, 20], ['', '', '', '', '']]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
  });
  await page.setInputFiles('#pr-upload-input', { name: 'p.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsxB64, 'base64') });
  await expect.poll(() => dialogs.find((d) => d.includes('엑셀 업로드 완료'))).toBeTruthy();
  expect(dialogs.find((d) => d.includes('엑셀 업로드 완료'))).toContain('새로 등록: 2건');
  await expect(page.locator('#pr-list-card tbody tr')).toHaveCount(2);
});

test('[회귀] 검색·기간이 바뀌면 선택 삭제용 체크가 해제된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addCustomer(page, '고객C');
  await addSale(page, { buyer: '고객B', date: today(), item: '자유품목', qty: 1, price: 100 });
  await addSale(page, { buyer: '고객C', date: today(), item: '자유품목', qty: 1, price: 100 });
  await nav(page, 'sales');
  const bulk = page.locator('#sl-list-card [data-role="bulk-delete"]');
  await page.locator('#sl-list-card tbody .te-row-check').first().check();
  await expect(bulk).toBeVisible();
  await page.fill('#sl-list-card [data-role="search"]', '고객C');
  await expect(bulk).toBeHidden();
  await page.fill('#sl-list-card [data-role="search"]', '');
  await expect(page.locator('#sl-list-card tbody .te-row-check:checked')).toHaveCount(0);

  await page.locator('#sl-list-card tbody .te-row-check').first().check();
  await page.click('#sl-list-card [data-role="query"]');
  await expect(bulk).toBeHidden();
  expect(await dump(page, 'sales')).toHaveLength(2);
});

test('[회귀] 부가세 필드가 없는 옛 매출도 명세서 합계가 NaN이 아니다', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => {}; });
  await addCustomer(page, '고객B');
  await expect.poll(() => page.evaluate(() => CustomersModule.getCache().length)).toBe(1);
  const p = await coPath(page, 'sales');
  await page.evaluate(async ([p, date]) => {
    const buyer = CustomersModule.getCache()[0];
    await setDoc(p, 'legacy1', { docNo: 'S20200101-01', date, buyerId: buyer.id, buyer: buyer.name, item: '옛품목', qty: 1, unitPrice: 100, subtotal: 100, total: 110 });
  }, [p, today()]);
  await nav(page, 'sales');
  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();
  const area = page.locator('#invoice-print-area');
  await expect(area).toContainText('합계: 110');
  await expect(area).not.toContainText('NaN');
});

test('[회귀] 로그아웃하면 이전 계정 데이터가 화면·캐시에서 지워진다', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { window.print = () => {}; });
  await addCustomer(page, '비밀거래처');
  await addSale(page, { buyer: '비밀거래처', date: today(), item: '자유품목', qty: 1, price: 100 });
  await nav(page, 'sales');
  await page.locator('#sl-list-card tbody tr').first().click();
  await expect(page.locator('#sl-detail-panel')).toBeVisible();
  await page.locator('#sl-list-card button[data-act="invoice"]').first().click();

  await page.click('#ls-logout-btn');
  await expect(page.locator('#ls-login')).toBeVisible();
  const state = await page.evaluate(() => ({
    cu: CustomersModule.getCache().length, sl: SalesModule.getCache().length,
    html: document.getElementById('ls-content').innerHTML + (document.getElementById('invoice-print-area')?.innerHTML || '')
  }));
  expect(state.cu).toBe(0);
  expect(state.sl).toBe(0);
  expect(state.html).not.toContain('비밀거래처');
  await expect(page.locator('#sl-detail-panel')).toBeHidden();

  // 다른 계정으로 로그인해도 이전 계정 데이터는 보이지 않는다
  await page.evaluate(async () => { await doRegister({ username: 'other', password: 'secret123', company: '다른회사' }); await doLogout(); });
  await page.fill('#ls-login-id', 'other');
  await page.fill('#ls-login-pw', 'secret123');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-company-tabs')).toHaveText('다른회사');
  expect(await page.evaluate(() => document.getElementById('ls-content').innerHTML)).not.toContain('비밀거래처');
});

// ───────────── 2차 개선 회귀 테스트 ─────────────

test('반품은 가장 최근 출고분 원가로 재고에 복귀하고, 반품 삭제 시 다시 빠진다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1200 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 12, price: 2000 });
  expect((await dump(page, 'purchases'))[0].remainingQty).toBe(3);

  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 2, price: 2000, isReturn: true });
  const ret = (await dump(page, 'sales')).find((s) => s.qty < 0);
  expect(ret.docNo).toMatch(/^G/);
  expect(ret.costOfGoods).toBe(-2400);
  expect((await dump(page, 'purchases'))[0].remainingQty).toBe(5);
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis')).toContainText('₩6,000');

  await nav(page, 'sales');
  await page.locator('#sl-list-card tbody tr', { hasText: '-4,400' }).locator('button[data-act="del"]').click();
  await expect.poll(async () => (await dump(page, 'purchases'))[0].remainingQty).toBe(3);
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis')).toContainText('₩3,600');
});

test('매입 단가를 수정하면 그 매입을 쓴 매출원가·재고금액이 자동 재계산된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 0, init: 0 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1000 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 3, price: 2000 });
  expect((await dump(page, 'sales'))[0].costOfGoods).toBe(3000);

  await nav(page, 'purchase');
  await page.locator('#pu-list-card button[data-act="edit"]').first().click();
  await page.locator('#pu-items-container .ri-price').first().fill('1500');
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  await expect.poll(async () => (await dump(page, 'sales'))[0].costOfGoods).toBe(4500);
  const pur = await dump(page, 'purchases');
  expect(pur).toHaveLength(1);
  expect(pur[0].remainingQty).toBe(2);
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis')).toContainText('₩3,000');
});

test('매입 전표를 고친 직후에도 줄이 두 번 잡히지 않는다 (실시간 알림이 저장 완료보다 먼저 온 경우)', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 0, init: 0 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1000 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 8, price: 2000 }); // 산 것보다 많이 팜

  // 실제 Firestore 처럼: 저장 약속이 끝나기 전에 실시간 알림이 먼저 도착하게 한다
  await page.evaluate(() => {
    const orig = window.batchWrite;
    window.batchWrite = async (ops) => { await orig(ops); await new Promise((r) => setTimeout(r, 200)); };
  });
  await nav(page, 'purchase');
  await page.locator('#pu-list-card button[data-act="edit"]').first().click();
  await page.locator('#pu-items-container .ri-price').first().fill('1500');
  // 저장 뒤 마지막 실시간 알림이 화면을 바로잡기 전의 목록을 잡아 둔다
  await page.evaluate(() => {
    window.__maxDup = 0;
    const orig = FifoEngine.recalcProduct;
    FifoEngine.recalcProduct = async (...a) => {
      const c = PurchaseModule.getCache();
      window.__maxDup = Math.max(window.__maxDup, c.length - new Set(c.map((r) => r.id)).size);
      return orig(...a);
    };
  });
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  expect(await page.evaluate(() => window.__maxDup)).toBe(0);
  const pur = await dump(page, 'purchases');
  expect(pur).toHaveLength(1);
  expect(pur[0].remainingQty).toBe(0);
  const stock = await page.evaluate(() => StockModule.computeStock().find((s) => s.spec === 'S-100').current);
  expect(stock).toBe(-3);
});

test('이미 출고된 매입을 삭제하면 경고 후 매출원가가 추정치로 재계산된다', async ({ page }) => {
  const dialogs = await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 0, init: 0 });
  await addPurchase(page, { vendor: '공급사A', date: today(), item: '센서 (S-100)', qty: 5, price: 1000 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 3, price: 2000 });
  await nav(page, 'purchase');
  await page.locator('#pu-list-card button[data-act="del"]').first().click();
  await expect.poll(() => dialogs.some((d) => d.includes('3개가 이미 매출로 출고'))).toBe(true);
  await expect.poll(async () => (await dump(page, 'sales'))[0].costEstimated).toBe(true);
  expect(await dump(page, 'purchases')).toEqual([]);
});

test('FIFO 재계산은 값이 달라진 문서만 저장한다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  for (let i = 0; i < 3; i++) await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 1, price: 2000 });
  await expect.poll(async () => (await dump(page, 'sales')).length).toBe(3);
  await expect.poll(() => page.evaluate(() => SalesModule.getCache().length)).toBe(3); // 화면 캐시까지 따라온 뒤 재계산 (CI에서 2건만 보고 계산한 적 있음)
  const before = await page.evaluate(() => window.__mockFb.writes);
  const res = await page.evaluate(() => FifoEngine.recalcProduct(ProductsModule.getCache()[0].id, { silent: true }));
  expect(res).toEqual({ sales: 3, changedSales: 0, changedLots: 0 });
  expect(await page.evaluate(() => window.__mockFb.writes)).toBe(before);
});

test('전표번호 100번 이상도 99번 뒤에 정렬된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await expect.poll(() => page.evaluate(() => CustomersModule.getCache().length)).toBe(1);
  const p = await coPath(page, 'sales');
  await page.evaluate(async ([p, date]) => {
    const b = CustomersModule.getCache()[0];
    for (const n of ['100', '99', '101']) {
      await setDoc(p, 'd' + n, { docNo: `S20260926-${n}`, date, buyerId: b.id, buyer: b.name, item: 'x', qty: 1, unitPrice: 1, subtotal: 1, vat: 0, total: 1 });
    }
  }, [p, today()]);
  await nav(page, 'sales');
  await expect(page.locator('#sl-list-card tbody tr')).toHaveCount(3);
  const order = await page.locator('#sl-list-card tbody .sl-docno-link').allTextContents();
  expect(order).toEqual(['S20260926-99', 'S20260926-100', 'S20260926-101']);
});

test('대시보드는 회계연도 매출·매입과 매출총이익을 보여준다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 2, price: 3000 });
  const lastYear = `${new Date().getFullYear() - 1}-06-01`;
  await addSale(page, { buyer: '고객B', date: lastYear, item: '센서 (S-100)', qty: 1, price: 50000 });
  await nav(page, 'dashboard');
  const kpis = page.locator('#dash-kpis');
  await expect(kpis).toContainText('₩6,600');      // 올해 매출합계만 (6000 + VAT)
  await expect(kpis).not.toContainText('₩61,600');
  await expect(kpis).toContainText('매출총이익');
  await expect(kpis).toContainText('₩4,000');      // 6000 - 2x1000
  await expect(page.locator('#dash-fy-label')).toContainText(`${new Date().getFullYear()} 회계연도`);
});

test('숫자 칸에 문자열/HTML이 들어와도 실행되지 않고 이스케이프된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await expect.poll(() => page.evaluate(() => CustomersModule.getCache().length)).toBe(1);
  const p = await coPath(page, 'sales');
  await page.evaluate(async ([p, date]) => {
    const b = CustomersModule.getCache()[0];
    const evil = '<img src=x onerror="window.__xss2=1">';
    await setDoc(p, 'evil', { docNo: 'S20260926-01', date, buyerId: b.id, buyer: b.name, item: 'x', qty: 1, unitPrice: evil, subtotal: evil, vat: 0, total: 1 });
  }, [p, today()]);
  await nav(page, 'sales');
  await expect(page.locator('#sl-list-card tbody')).toContainText('<img src=x');
  await page.locator('#sl-list-card tbody tr').first().click(); // 전표 상세도 렌더
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__xss2)).toBeUndefined();
});

test('인터넷이 끊겨 캐시만 보이면 "오프라인", 다시 연결되면 "실시간 동기화 중"', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await page.evaluate(() => window.__mockFb.setOffline(true));
  await expect(page.locator('#ls-sync-label')).toHaveText('오프라인');
  await expect(page.locator('#cu-list-card tbody')).toContainText('고객B'); // 메타데이터 변화로 목록이 사라지지 않음
  await page.evaluate(() => window.__mockFb.setOffline(false));
  await expect(page.locator('#ls-sync-label')).toHaveText('실시간 동기화 중');
});

test('회사를 삭제하면 전표번호 기록(counters)도 함께 지워진다', async ({ page }) => {
  await boot(page);
  await nav(page, 'settings');
  await page.fill('#st-new-co-name', '지울회사');
  await page.click('#st-add-co');
  await page.click('#st-company-list button[data-act="switch"]');
  await expect(page.locator('#ls-company-tabs')).toHaveText('지울회사');
  await addCustomer(page, '고객B');
  await addSale(page, { buyer: '고객B', date: today(), item: '자유품목', qty: 1, price: 100 });
  const counters = await coPath(page, 'counters');
  expect((await page.evaluate((p) => window.__mockFb.dump(p), counters)).length).toBe(1);
  await nav(page, 'settings');
  await page.locator('.st-co-row', { hasText: '지울회사' }).locator('button[data-act="delete"]').click();
  await expect(page.locator('#ls-company-tabs')).toHaveText('테스트상사');
  await expect.poll(() => page.evaluate((p) => window.__mockFb.dump(p).length, counters)).toBe(0);
});

test('index.html의 CDN SRI 해시가 실제 CDN 파일과 일치한다', async () => {
  const crypto = require('crypto');
  const html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
  const tags = [...html.matchAll(/<script src="(https:[^"]+)" integrity="(sha384-[^"]+)"/g)];
  expect(tags.length).toBe(5);
  for (const [, url, integrity] of tags) {
    const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
    expect(`sha384-${crypto.createHash('sha384').update(buf).digest('base64')}`, url).toBe(integrity);
  }
});

test('일별현황은 기본으로 이번 달 1일~오늘만 보여준다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  const d = new Date();
  const monthStart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  const prev = new Date(d.getFullYear(), d.getMonth(), 0); // 지난달 말일
  const prevStr = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}-${String(prev.getDate()).padStart(2, '0')}`;
  await addSale(page, { buyer: '고객B', date: today(), item: '이번달품목', qty: 1, price: 1000 });
  await addSale(page, { buyer: '고객B', date: prevStr, item: '지난달품목', qty: 1, price: 50000 });

  await nav(page, 'daily');
  await expect(page.locator('#daily-list-card [data-role="date-from"]')).toHaveValue(monthStart);
  await expect(page.locator('#daily-list-card [data-role="date-to"]')).toHaveValue(today());
  await expect(page.locator('#daily-list-card tbody')).toContainText('이번달품목');
  await expect(page.locator('#daily-list-card tbody')).not.toContainText('지난달품목');
  await expect(page.locator('#daily-kpis')).toContainText('₩1,100');
  // 이번달 수금예정 = 지난달 매출 공급가액(부가세 별도) 합계 — 표 기간 필터와 무관
  await expect(page.locator('#daily-collect-due')).toContainText('₩50,000');
  await expect(page.locator('#daily-collect-due')).toContainText(`${prev.getMonth() + 1}월분`);

  // 연도 선택으로 넓혀 보면 지난달 데이터도 나온다
  await page.selectOption('#daily-list-card [data-role="year"]', '__all__');
  await expect(page.locator('#daily-list-card tbody')).toContainText('지난달품목');
});

test('[회귀] 저장이 느릴 때 저장 버튼을 연달아 눌러도 매출이 한 번만 저장된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객C');
  // 네트워크 지연 흉내: 트랜잭션(전표번호 채번·매출 저장)을 1.5초씩 늦춘다
  await page.evaluate(() => {
    const fs = firebase.firestore();
    const origTx = fs.runTransaction.bind(fs);
    fs.runTransaction = async (fn) => { await new Promise((r) => setTimeout(r, 1500)); return origTx(fn); };
  });
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-date', today());
  await page.fill('#sl-buyer-name', '고객C');
  await fillTxRow(page, 'sl', 0, { item: '중복방지품목', qty: 1, price: 1000 });
  await page.evaluate(() => { const b = document.getElementById('sl-save-btn'); b.click(); b.click(); b.click(); });
  await expect(page.locator('#sl-save-btn')).toBeDisabled();
  await expect(page.locator('#sl-save-btn')).toHaveText('저장 중…');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  await expect(page.locator('#sl-save-btn')).toBeEnabled();
  const sales = await dump(page, 'sales');
  expect(sales.filter((s) => s.item === '중복방지품목')).toHaveLength(1);
});

test('[회귀] 다른 기기가 같은 재고를 먼저 팔면, 서버 최신 수량으로 다시 계산해 이중 차감하지 않는다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  // 이 기기가 저장을 커밋하기 직전에, 다른 기기가 같은 초기재고에서 3개를 팔았다고 흉내낸다
  await page.evaluate((p) => {
    window.__mockFb.beforeTxCommit = async (keys) => {
      if (!keys.some((k) => k.startsWith(p + '/'))) return false; // 전표번호 채번 트랜잭션은 건너뜀
      const id = window.__mockFb.dump(p)[0].id;
      await firebase.firestore().collection(p).doc(id).set({ initStockRemaining: 7 }, { merge: true });
    };
  }, await coPath(page, 'products'));
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 4, price: 2000 });
  expect(await page.evaluate(() => window.__mockFb.txRetries)).toBeGreaterThan(0);
  expect((await dump(page, 'products'))[0].initStockRemaining, '10 - 3(다른 기기) - 4(이 기기)').toBe(3);
  expect((await dump(page, 'sales'))[0]).toMatchObject({ costOfGoods: 4000, costEstimated: false });
});

test('[회귀] 다른 기기가 이미 지운 매출을 또 지워도 재고가 이중 복원되지 않는다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addSale(page, { buyer: '고객B', date: today(), item: '센서 (S-100)', qty: 4, price: 2000 });
  expect((await dump(page, 'products'))[0].initStockRemaining).toBe(6);
  // 삭제를 커밋하기 직전: 다른 기기가 이 매출을 지워 4개를 되돌린 뒤(10) 5개를 새로 팔았다(5)
  await page.evaluate(([sp, pp]) => {
    window.__mockFb.beforeTxCommit = async () => {
      const fs = firebase.firestore();
      await fs.collection(sp).doc(window.__mockFb.dump(sp)[0].id).delete();
      await fs.collection(pp).doc(window.__mockFb.dump(pp)[0].id).set({ initStockRemaining: 5 }, { merge: true });
    };
  }, [await coPath(page, 'sales'), await coPath(page, 'products')]);
  await nav(page, 'sales');
  await page.locator('#sl-list-card button[data-act="del"]').first().click();
  await expect(page.locator('#sl-list-card tbody')).toContainText('데이터가 없습니다');
  expect((await dump(page, 'products'))[0].initStockRemaining, '이미 복원된 4개를 또 더하면 9가 됨').toBe(5);
});

test('하루 첫 접속 시 백업 파일을 자동으로 받고, 같은 날 다시 접속하면 받지 않는다', async ({ page }) => {
  test.setTimeout(60000); // 기다림이 15초쯤 걸려 CI(느린 서버)에서 기본 20초를 넘길 수 있음
  await boot(page);
  // 로그인 상태 유지를 켜고 로그인한 PC(= 내 PC)로 만든다
  await page.evaluate(() => { sessionStorage.setItem('__autoBackupTest', '1'); localStorage.removeItem('iERP_autoBackupOff'); localStorage.setItem('iERP_keepLoggedIn', '1'); });
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });

  // 회사 전환·재연결처럼 데이터 연결을 다시 건 뒤에도 자동 백업이 동작해야 한다
  // (main.js의 restartAllListeners가 리스너를 다시 걸고 자동 백업을 예약한다)
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.evaluate(() => window.onCompanySwitched())
  ]);
  expect(download.suggestedFilename()).toBe(`iERP_auto_테스트상사_${today()}.json`);
  const backup = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  expect(backup.customers.map((c) => c.name)).toEqual(['고객B']);
  expect(backup.products).toHaveLength(1);
  await nav(page, 'settings');
  await expect(page.locator('#st-auto-backup-info')).toContainText(today());

  // 같은 날 또 접속하면 받지 않는다
  let again = false;
  page.on('download', () => { again = true; });
  await page.evaluate(() => SettingsModule.scheduleAutoBackup());
  await page.waitForTimeout(5000);
  expect(again).toBe(false);

  // 설정에서 끄면 다음 날이 되어도 받지 않는다
  await page.locator('#st-auto-backup').uncheck();
  await page.evaluate(() => { Object.keys(localStorage).filter((k) => k.startsWith('iERP_autoBackup_')).forEach((k) => localStorage.removeItem(k)); });
  await page.evaluate(() => SettingsModule.scheduleAutoBackup());
  await page.waitForTimeout(5000);
  expect(again).toBe(false);
});

test('로그인 상태 유지를 켜지 않고 로그인한 PC(공용 PC)에서는 자동 백업 파일을 받지 않는다', async ({ page }) => {
  test.setTimeout(60000);
  await boot(page); // 로그인 화면에서 「로그인 상태 유지」를 켜지 않고 로그인
  expect(await page.evaluate(() => localStorage.getItem('iERP_keepLoggedIn'))).toBe('0');
  await page.evaluate(() => { sessionStorage.setItem('__autoBackupTest', '1'); localStorage.removeItem('iERP_autoBackupOff'); });
  await addCustomer(page, '고객C');
  let got = false;
  page.on('download', () => { got = true; });
  await page.evaluate(() => window.onCompanySwitched());
  await page.waitForTimeout(8000);
  expect(got, '공용 PC 에 장부 파일이 남으면 안 됨').toBe(false);
  await nav(page, 'settings');
  await expect(page.locator('#st-auto-backup-info')).toContainText('자동 백업을 하지 않습니다');

  // 같은 PC 에서 로그인 상태 유지를 켜고 다시 로그인하면 받는다
  await page.evaluate(async () => { await doLogout(); LayoutShell.showLoginScreen(); });
  await page.fill('#ls-login-id', 'tester');
  await page.fill('#ls-login-pw', 'secret123');
  await page.check('#ls-login-keep');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    page.click('#ls-login-btn')
  ]);
  expect(await page.evaluate(() => localStorage.getItem('iERP_keepLoggedIn'))).toBe('1');
  expect(download.suggestedFilename()).toBe(`iERP_auto_테스트상사_${today()}.json`);
});

test('이 기능 전에 로그인해 둔 브라우저(기억 값 없음)는 예전처럼 자동 백업한다', async ({ page }) => {
  await boot(page);
  expect(await page.evaluate(() => { localStorage.removeItem('iERP_keepLoggedIn'); return isKeepLoggedInPc(); })).toBe(true);
  expect(await page.evaluate(() => { localStorage.setItem('iERP_keepLoggedIn', '0'); return isKeepLoggedInPc(); })).toBe(false);
});

// ── 디자인 v2 (A/B 테마 · 아이폰 화면) ─────────────────────────────

test('테마 A/B 선택이 새로고침 후에도 유지되고, 다크 모드와 함께 조합된다', async ({ page }) => {
  await boot(page);
  const accent = () => page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--accent').trim().toUpperCase());
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('a');
  expect(await accent()).toBe('#4F46E5');
  await nav(page, 'settings');
  await page.click('#st-palette-b');
  await expect(page.locator('#st-palette-b')).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('b');
  expect(await accent()).toBe('#0F766E');
  await page.reload(); // mock DB는 새로고침하면 비므로 로그인 화면에서 확인한 뒤 다시 로그인
  await expect(page.locator('#ls-login')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('b');
  expect(await accent()).toBe('#0F766E');
  await boot(page);
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-palette'))).toBe('b');
  await page.click('#ls-theme-toggle'); // B + 다크
  expect(await accent()).toBe('#2DD4BF');
  await nav(page, 'settings');
  await page.click('#st-palette-a'); // A + 다크
  expect(await accent()).toBe('#8B8AF5');
});

test('[아이폰] 매출 기간 날짜칸이 찌그러지지 않는다(폭 100px 이상)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page);
  await page.evaluate(() => document.querySelector('.ls-menu-item[data-panel="sales"]').click());
  const widths = await page.locator('#sl-list-card .te-date').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  expect(widths).toHaveLength(3); // 월 선택 + 시작일 + 종료일
  for (const w of widths) expect(w).toBeGreaterThan(100);
  // 페이지가 옆으로 넘치지 않는다 (대시보드 차트 넘침 회귀 포함)
  await page.evaluate(() => document.querySelector('.ls-menu-item[data-panel="dashboard"]').click());
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.getElementById('ls-content').scrollWidth)).toBeLessThanOrEqual(390);
});

test('[아이폰] 메뉴 시트는 뒤 배경을 누르면 닫힌다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page);
  await page.click('#ls-mobile-fab');
  await expect(page.locator('#ls-sidebar')).toHaveClass(/mobile-open/);
  await expect(page.locator('#ls-mobile-backdrop')).toBeVisible();
  await page.locator('#ls-mobile-backdrop').click({ position: { x: 195, y: 80 } });
  await expect(page.locator('#ls-sidebar')).not.toHaveClass(/mobile-open/);
  await expect(page.locator('#ls-mobile-fab')).toHaveAttribute('aria-expanded', 'false');
});

test('표의 수정·삭제 아이콘 버튼은 접근 가능한 이름을 가진다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '아이콘거래처');
  await expect(page.locator('#cu-list-card button[data-act="edit"]').first()).toHaveAttribute('aria-label', '수정');
  await expect(page.locator('#cu-list-card button[data-act="del"]').first()).toHaveAttribute('aria-label', '삭제');
});

test('전표번호 날짜는 저장한 날이 아니라 입력한 거래일', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '공급사A');
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  const d = new Date(); d.setDate(d.getDate() - 8);
  const past = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ymd = past.replace(/-/g, '');
  await addPurchase(page, { vendor: '공급사A', date: past, item: '센서 (S-100)', qty: 2, price: 1200 });
  await addSale(page, { buyer: '고객B', date: past, item: '센서 (S-100)', qty: 1, price: 2000 });
  expect((await dump(page, 'purchases'))[0].docNo).toBe(`P${ymd}-01`);
  expect((await dump(page, 'sales'))[0].docNo).toBe(`S${ymd}-01`);
});

test('[회귀] KPI 카드 금액이 길어도 "..."로 잘리지 않고 글자가 줄어 전부 보인다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  await nav(page, 'daily');
  await page.evaluate(() => {
    document.getElementById('daily-kpis').innerHTML = ['₩29,024,600', '₩5,049,000', '₩1,234,567,890', '100.0%', '6건', '10줄']
      .map((v) => `<div class="kpi"><div class="kpi-label">x</div><div class="kpi-val">${v}</div></div>`).join('');
  });
  await expect.poll(() => page.$$eval('#daily-kpis .kpi-val', (els) => els.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
  await page.locator('#daily-kpis').screenshot({ path: 'test-results/kpi-fit.png' });
});

test('매출 내역 표 맨 아래에 지금 보이는 행의 금액 합계 줄이 나온다(검색·기간 필터 반영)', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '합계고객');
  const d = new Date();
  const prev = new Date(d.getFullYear(), d.getMonth(), 0);
  const prevStr = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}-${String(prev.getDate()).padStart(2, '0')}`;
  await addSale(page, { buyer: '합계고객', date: today(), item: '합계A', qty: 1, price: 1000 });
  await addSale(page, { buyer: '합계고객', date: today(), item: '합계B', qty: 2, price: 2500 });
  await addSale(page, { buyer: '합계고객', date: prevStr, item: '지난달C', qty: 1, price: 50000 });

  await nav(page, 'sales');
  const foot = page.locator('#sl-list-card tfoot');
  await expect(foot).toContainText('합계 (2건)');
  await expect(foot).toContainText('6,000');
  await expect(foot).toContainText('600');
  await expect(foot).toContainText('₩6,600');

  await page.fill('#sl-list-card [data-role="search"]', '합계B');
  await expect(foot).toContainText('합계 (1건)');
  await expect(foot).toContainText('₩5,500');

  await page.fill('#sl-list-card [data-role="search"]', '');
  await page.selectOption('#sl-list-card [data-role="year"]', '__all__');
  await expect(foot).toContainText('합계 (3건)');
  await expect(foot).toContainText('₩61,600');
});
test('매출 내역: 월 선택은 그 달 1일~말일로 바로 조회하고, 업체별 탭은 거래처별 합계를 보여 준다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '가나상사');
  await addCustomer(page, '다라전기');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const prevLast = new Date(d.getFullYear(), d.getMonth(), 0);
  const prevYm = `${prevLast.getFullYear()}-${pad(prevLast.getMonth() + 1)}`;
  const curYm = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  await addSale(page, { buyer: '가나상사', date: `${prevYm}-01`, item: '월A', qty: 1, price: 1000 });
  await addSale(page, { buyer: '가나상사', date: `${prevYm}-${pad(prevLast.getDate())}`, item: '월B', qty: 2, price: 2000 });
  await addSale(page, { buyer: '다라전기', date: `${prevYm}-15`, item: '월C', qty: 1, price: 30000 });
  await addSale(page, { buyer: '다라전기', date: today(), item: '이번달D', qty: 1, price: 700 });

  await nav(page, 'sales');
  const card = page.locator('#sl-list-card');
  // 처음엔 이번 달 → 월 선택 칸에 이번 달이 보인다
  await expect(card.locator('[data-role="month"]')).toHaveValue(curYm);
  await expect(card.locator('tfoot').first()).toContainText('합계 (1건)');

  // 지난달을 고르면 1일~말일이 채워지고 조회 단추 없이 바로 걸린다
  await card.locator('[data-role="month"]').fill(prevYm);
  await expect(card.locator('[data-role="date-from"]')).toHaveValue(`${prevYm}-01`);
  await expect(card.locator('[data-role="date-to"]')).toHaveValue(`${prevYm}-${pad(prevLast.getDate())}`);
  await expect(card.locator('.te-table tfoot').first()).toContainText('합계 (3건)');

  // 업체별 탭: 거래처 2곳, 가나상사 2건 5,000 / 다라전기 1건 30,000
  await card.locator('.sl-view-tab[data-view="buyer"]').click();
  await expect(card.locator('.te-scroll')).toBeHidden();
  const bb = page.locator('#sl-by-buyer');
  await expect(bb.locator('tr.sl-bb-row')).toHaveCount(2);
  const gana = bb.locator('tr.sl-bb-row', { hasText: '가나상사' });
  await expect(gana.locator('td').nth(4)).toHaveText('2');
  await expect(gana).toContainText('5,000');
  await expect(gana).toContainText('₩5,500');
  await expect(bb.locator('tr.sl-bb-row', { hasText: '다라전기' })).toContainText('₩33,000');
  await expect(bb.locator('tfoot')).toContainText('합계 (2곳)');
  await expect(bb.locator('tfoot')).toContainText('₩38,500');

  // 줄을 누르면 그 거래처 전표가 펼쳐진다
  await gana.click();
  await expect(bb.locator('.sl-bb-docs tbody tr')).toHaveCount(2);
  await expect(bb.locator('.sl-bb-docs')).toContainText('월B');
  await expect(bb.locator('button[data-bb-act="pdf"]')).toBeVisible();

  // 검색은 업체별 표에도 걸린다
  await page.fill('#sl-list-card [data-role="search"]', '다라');
  await expect(bb.locator('tr.sl-bb-row')).toHaveCount(1);

  await page.screenshot({ path: 'test-results/sales-by-buyer.png', fullPage: true });
  // 날짜별로 돌아오면 원래 표가 다시 보인다
  await page.fill('#sl-list-card [data-role="search"]', '');
  await card.locator('.sl-view-tab[data-view="date"]').click();
  await expect(card.locator('.te-scroll')).toBeVisible();
  await expect(bb.locator('tr.sl-bb-row')).toHaveCount(0);
});
test('업체별 탭: 체크한 거래처로 홈택스 일괄발급 엑셀을 만든다(양식 59칸·7행부터, 사업자번호 없는 곳은 뺀다)', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => Object.assign(companies[activeCoIdx], {
    bizno: '123-45-67890', ceo: '김대표', addr: '구미시 시험로 1', biztype: '도소매', bizitem: '자동화', email: 'me@test.kr'
  }));
  const addCust = async (name, bizno, ceo, email) => {
    await nav(page, 'customers');
    await page.click('#cu-add-btn');
    await page.fill('#cu-name', name);
    if (bizno) await page.fill('#cu-bizno', bizno);
    if (ceo) await page.fill('#cu-ceo', ceo);
    if (email) await page.fill('#cu-email', email);
    await page.click('#cu-save-btn');
    await expect(page.locator('#cu-panel-bg')).toBeHidden();
  };
  await addCust('가나상사', '111-22-33333', '이가나', 'a@gana.kr');
  await addCust('다라전기', '', '', '');
  await addCust('마바기계', '444-55-66666', '박마바', '');
  const ym = today().slice(0, 7);
  await addSale(page, { buyer: '가나상사', date: `${ym}-01`, item: '품A', qty: 2, price: 1000 });
  await addSale(page, { buyer: '가나상사', date: today(), item: '품B', qty: 1, price: 3000 });
  await addSale(page, { buyer: '다라전기', date: today(), item: '품C', qty: 1, price: 500 });
  for (const n of [1, 2, 3, 4, 5]) await addSale(page, { buyer: '마바기계', date: today(), item: `여럿${n}`, qty: 1, price: 100 * n });

  await nav(page, 'sales');
  await page.locator('#sl-list-card .sl-view-tab[data-view="buyer"]').click();
  const bb = page.locator('#sl-by-buyer');
  const d = new Date();
  const lastDay = String(new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()).padStart(2, '0');
  await expect(bb.locator('#sl-bb-date')).toHaveValue(`${ym}-${lastDay}`); // 기본 = 그 달 말일
  await expect(bb.locator('#sl-bb-hometax')).toContainText('체크한 3곳');

  const [dl] = await Promise.all([page.waitForEvent('download'), bb.locator('#sl-bb-hometax').click()]);
  expect(dl.suggestedFilename()).toBe(`홈택스_일괄발급_${ym.replace('-', '')}${lastDay}.xlsx`);
  const b64 = fs.readFileSync(await dl.path()).toString('base64');
  const { aoa, name, types } = await page.evaluate((s) => {
    const wb = XLSX.read(s, { type: 'base64' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return { name: wb.SheetNames[0], aoa: XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }), types: [ws.A7.t, ws.T7.t, ws.C7.t] };
  }, b64);
  expect(name).toBe('엑셀업로드양식');
  expect(types).toEqual(['s', 's', 's']); // 숫자도 글자 형식
  expect(aoa[5]).toHaveLength(59);
  expect(aoa[5][1]).toBe('작성일자');
  expect(aoa[5][58]).toContain('영수(01)');
  expect(aoa).toHaveLength(8); // 머리글 6행 + 2곳 (다라전기는 사업자번호가 없어 빠짐)

  const gana = aoa[6];
  expect(gana[0]).toBe('01');
  expect(gana[1]).toBe(`${ym.replace('-', '')}${lastDay}`);
  expect(gana[2]).toBe('1234567890');
  expect(gana[4]).toBe('테스트상사');
  expect(gana[5]).toBe('김대표');
  expect(gana[10]).toBe('1112233333');
  expect(gana[12]).toBe('가나상사');
  expect(gana[13]).toBe('이가나');
  expect(gana[17]).toBe('a@gana.kr');
  expect(gana[19]).toBe('5000');
  expect(gana[20]).toBe('500');
  expect(gana.slice(22, 29)).toEqual(['01', '품A', '', '2', '1000', '2000', '200']); // 품목 2줄 그대로
  expect(gana[31]).toBe('품B');
  expect(gana[38]).toBe('');
  expect(gana[58]).toBe('02'); // 기본 청구

  const maba = aoa[7];
  expect(maba[12]).toBe('마바기계');
  expect(maba[19]).toBe('1500');
  expect(maba[23]).toBe('여럿1 외 4건'); // 5줄 → 한 줄로
  expect(maba[27]).toBe('1500');
  expect(maba[28]).toBe('150');
  expect(maba[31]).toBe('');

  await expect(bb.locator('#sl-bb-msg')).toContainText('2곳 파일을 만들었습니다');
  await expect(bb.locator('#sl-bb-msg')).toContainText('다라전기: 사업자번호 없음');
  await expect(bb.locator('#sl-bb-msg')).toContainText('마바기계: 이메일이 비어 있습니다');
  await page.screenshot({ path: 'test-results/hometax.png', fullPage: true });

  // 체크를 풀면 그 거래처는 빠지고, 영수로 바꾸면 01
  await bb.locator('tr.sl-bb-row', { hasText: '마바기계' }).locator('.sl-bb-check').uncheck();
  await bb.locator('tr.sl-bb-row', { hasText: '다라전기' }).locator('.sl-bb-check').uncheck();
  await expect(bb.locator('#sl-bb-hometax')).toContainText('체크한 1곳');
  await bb.locator('#sl-bb-receipt').selectOption('01');
  const [dl2] = await Promise.all([page.waitForEvent('download'), bb.locator('#sl-bb-hometax').click()]);
  const aoa2 = await page.evaluate((s) => {
    const wb = XLSX.read(s, { type: 'base64' });
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
  }, fs.readFileSync(await dl2.path()).toString('base64'));
  expect(aoa2).toHaveLength(7);
  expect(aoa2[6][12]).toBe('가나상사');
  expect(aoa2[6][58]).toBe('01');
});

test('홈택스 파일: 우리 회사 사업자번호가 없으면 만들지 않고 알려 준다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '아무상사');
  await addSale(page, { buyer: '아무상사', date: today(), item: '품Z', qty: 1, price: 1000 });
  await nav(page, 'sales');
  await page.locator('#sl-list-card .sl-view-tab[data-view="buyer"]').click();
  await page.locator('#sl-bb-hometax').click();
  await expect(page.locator('#sl-bb-msg')).toContainText('파일을 만들지 못했습니다');
  await expect(page.locator('#sl-bb-msg')).toContainText('우리 회사 사업자번호');
});
test('매입 내역 표 맨 아래에도 지금 보이는 행의 금액 합계 줄이 나온다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '합계공급사');
  await addPurchase(page, { vendor: '합계공급사', date: today(), item: '매입A', qty: 1, price: 1000 });
  await addPurchase(page, { vendor: '합계공급사', date: today(), item: '매입B', qty: 3, price: 2000 });

  await nav(page, 'purchase');
  const foot = page.locator('#pu-list-card tfoot');
  await expect(foot).toContainText('합계 (2건)');
  await expect(foot).toContainText('7,000');
  await expect(foot).toContainText('₩7,700');

  await page.fill('#pu-list-card [data-role="search"]', '매입B');
  await expect(foot).toContainText('합계 (1건)');
  await expect(foot).toContainText('₩6,600');
});
test('품목명 창은 이름만(중복 없이), 규격 창은 고른 이름의 규격만 — 키보드로 끝까지 입력된다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '키보드고객');
  await addProduct(page, { name: 'PLC', spec: 'QJ61BT11N', price: 155000, init: 5 });
  await addProduct(page, { name: 'PLC', spec: 'Q03UDVCPU', price: 300000, init: 5 });
  await addProduct(page, { name: 'SERVO', spec: 'HG-KR13', price: 250000, init: 5 });

  for (const prefix of ['sl', 'pu']) {
    await nav(page, prefix === 'sl' ? 'sales' : 'purchase');
    await page.click(`#${prefix}-add-btn`);
    const dd = page.locator('#eu-dd');
    const r = page.locator(`#${prefix}-items-container .sl-item-row`).nth(0);

    await r.locator('.ri-item').click();
    await expect(dd).toBeVisible();
    expect(await dd.locator('.eu-opt-name .eu-strong').allTextContents()).toEqual(['PLC', 'SERVO']);
    await page.keyboard.type('pl');
    await page.keyboard.press('Enter');                       // PLC → 규격 칸으로
    await expect(r.locator('.ri-item')).toHaveValue('PLC');
    await expect(r.locator('.ri-spec')).toBeFocused();
    await expect(dd).toBeVisible();
    await expect(dd.locator('.eu-opt-spec')).toHaveCount(2);  // PLC 규격만
    await expect(dd).not.toContainText('HG-KR13');
    await page.keyboard.type('q03');
    await page.keyboard.press('Enter');
    await expect(r.locator('.ri-spec')).toHaveValue('Q03UDVCPU');
    await expect(r.locator('.ri-price')).toHaveValue('300,000');
    await expect(r.locator('.ri-qty')).toBeFocused();
    await page.keyboard.type('2');
    await page.keyboard.press('Enter');                       // 수량 → 단가
    await expect(r.locator('.ri-price')).toBeFocused();
    await page.keyboard.press('Enter');                       // 단가 → 새 줄
    const r2 = page.locator(`#${prefix}-items-container .sl-item-row`).nth(1);
    await expect(r2.locator('.ri-item')).toBeFocused();
    await page.keyboard.type('servo');
    await page.keyboard.press('Enter');                       // 규격 1개 → 바로 채움
    await expect(r2.locator('.ri-spec')).toHaveValue('HG-KR13');
    await expect(r2.locator('.ri-price')).toHaveValue('250,000');
    await page.click(`#${prefix}-cancel-btn`);
  }
});

test('거래처별 최근 단가가 채워지고, 전표 안에서 새 규격·새 거래처를 바로 등록할 수 있다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '단골고객');
  await addProduct(page, { name: 'PLC', spec: 'QJ61BT11N', price: 155000, init: 10 });
  await addSale(page, { buyer: '단골고객', date: today(), item: 'PLC (QJ61BT11N)', qty: 1, price: 160000 });

  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.click('#sl-buyer-name');
  await page.keyboard.type('단골');
  await page.keyboard.press('Enter');
  await expect(page.locator('#sl-buyer-name')).toHaveValue('단골고객');
  const r = page.locator('#sl-items-container .sl-item-row').nth(0);
  await expect(r.locator('.ri-item')).toBeFocused();
  await expect(page.locator('#eu-dd')).toContainText('단골고객 최근 거래');
  await page.keyboard.press('Enter');                         // PLC (규격 1개) → 최근 단가
  await expect(r.locator('.ri-price')).toHaveValue('160,000');
  await expect(r.locator('.ri-hint')).toContainText('최근 단가');

  // 새 규격: PLC 고른 상태에서 규격 칸에 없는 규격 → 그 자리 등록
  await r.locator('.ri-spec').fill('');
  await r.locator('.ri-spec').click();
  await page.keyboard.type('q04udv');
  await page.locator('#eu-dd .eu-add').click();
  await expect(page.locator('.ri-newform-row')).toBeVisible();
  await expect(page.locator('.ri-newform-row .nf-name')).toHaveValue('PLC');
  await expect(page.locator('.ri-newform-row .nf-spec')).toHaveValue('Q04UDV');
  await page.fill('.ri-newform-row .nf-price', '350000');
  await page.keyboard.press('Enter');
  await expect(page.locator('.ri-newform-row')).toHaveCount(0);
  await expect(r.locator('.ri-spec')).toHaveValue('Q04UDV');
  await expect(r.locator('.ri-price')).toHaveValue('350,000');
  const products = await dump(page, 'products');
  const np = products.find((p) => p.spec === 'Q04UDV');
  expect(np && np.name).toBe('PLC');
  expect(np.initStock).toBe(0);

  // 새 거래처: 없는 이름 → 확인 후 등록, 저장까지
  await page.fill('#sl-buyer-name', '');
  await page.click('#sl-buyer-name');
  await page.keyboard.type('처음보는상사');
  await page.locator('#eu-dd .eu-add').click();
  await expect(page.locator('#sl-buyer-name')).toHaveValue('처음보는상사');
  await expect(page.locator('#sl-buyer')).not.toHaveValue('');
  await page.keyboard.press('Control+s');                     // Ctrl+S 저장 (재고 0 확인창은 boot 가 수락)
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  const customers = await dump(page, 'customers');
  expect(customers.some((c) => c.name === '처음보는상사')).toBe(true);
  const sales = await dump(page, 'sales');
  expect(sales.some((s) => s.buyer === '처음보는상사' && s.spec === 'Q04UDV')).toBe(true);
});

test('재고보다 많이 팔면 저장 전에 확인을 묻는다', async ({ page }) => {
  const dialogs = await boot(page);
  await addCustomer(page, '재고고객');
  await addProduct(page, { name: '센서', spec: 'S-1', price: 1000, init: 2 });
  await addSale(page, { buyer: '재고고객', date: today(), item: '센서 (S-1)', qty: 5, price: 1000 });
  expect(dialogs.join('\n')).toContain('재고가 부족한 품목');
  expect(dialogs.join('\n')).toContain('재고 2개, 이번 출고 5개');
});

test('사이드 메뉴 「＋ 새로 등록」과 Alt+1/2/3 으로 어느 화면에서든 새 전표·품목 창이 열린다', async ({ page }) => {
  await boot(page);
  await nav(page, 'stock');
  await page.click('#eu-new-btn');
  await page.click('#eu-new-menu [data-new="purchase"]');
  await expect(page.locator('#pu-panel-bg')).toBeVisible();
  await page.click('#pu-cancel-btn');
  await nav(page, 'daily');
  await page.keyboard.press('Alt+1');
  await expect(page.locator('#sl-panel-bg')).toBeVisible();
  await page.click('#sl-cancel-btn');
  await page.keyboard.press('Alt+3');
  await expect(page.locator('#pr-panel-bg')).toBeVisible();
});
test('새 품목 저장 뒤 "매출 등록"을 고르면 새 매출 창이 그 품목으로 채워져 열린다', async ({ page }) => {
  await boot(page);
  await nav(page, 'products');
  await page.click('#pr-add-btn');
  await page.fill('#pr-name', 'PLC');
  await page.fill('#pr-spec', 'Q04UDVCPU');
  await page.fill('#pr-price', '350000');
  await page.click('#pr-save-btn');
  await expect(page.locator('#pr-quick-modal')).toBeVisible();
  await expect(page.locator('#pr-quick-msg')).toContainText('PLC (Q04UDVCPU)');
  await page.click('#pr-quick-sale');
  await expect(page.locator('#pr-quick-modal')).toBeHidden();
  await expect(page.locator('#sl-panel-bg')).toBeVisible();
  const r = page.locator('#sl-items-container .sl-item-row').nth(0);
  await expect(r.locator('.ri-item')).toHaveValue('PLC');
  await expect(r.locator('.ri-spec')).toHaveValue('Q04UDVCPU');
  await expect(r.locator('.ri-price')).toHaveValue('350,000');
});

test('새 품목 저장 뒤 "매입 등록": 초기재고가 있으면 한 번 더 묻고, 예면 새 매입 창이 채워져 열린다', async ({ page }) => {
  const dialogs = await boot(page);
  await nav(page, 'products');
  await page.click('#pr-add-btn');
  await page.fill('#pr-name', 'SERVO');
  await page.fill('#pr-spec', 'HG-KR23');
  await page.fill('#pr-price', '280000');
  await page.fill('#pr-initstock', '5');
  await page.click('#pr-save-btn');
  await expect(page.locator('#pr-quick-modal')).toBeVisible();
  await page.click('#pr-quick-purchase');
  await expect(page.locator('#pu-panel-bg')).toBeVisible();
  expect(dialogs.join('\n')).toContain('초기재고 5개');
  const r = page.locator('#pu-items-container .sl-item-row').nth(0);
  await expect(r.locator('.ri-item')).toHaveValue('SERVO');
  await expect(r.locator('.ri-spec')).toHaveValue('HG-KR23');
  await expect(r.locator('.ri-price')).toHaveValue('280,000');
});

test('품목을 수정 저장할 때는 "바로 전표 작성" 창이 뜨지 않는다', async ({ page }) => {
  await boot(page);
  await addProduct(page, { name: '수정품', spec: 'A', price: 100, init: 0 });
  await page.locator('#pr-list-card button[data-act="edit"]').first().click();
  await page.fill('#pr-price', '200');
  await page.click('#pr-save-btn');
  await expect(page.locator('#pr-panel-bg')).toBeHidden();
  await expect(page.locator('#pr-quick-modal')).toBeHidden();
});
test('새 매출·매입·품목·거래처 등록은 팝업이 아니라 본문 화면으로 열리고, 「← 목록」으로 돌아간다', async ({ page }) => {
  await boot(page);
  for (const [panel, prefix] of [['sales', 'sl'], ['purchase', 'pu'], ['products', 'pr'], ['customers', 'cu']]) {
    await nav(page, panel);
    await expect(page.locator(`#${prefix}-list-card`)).toBeVisible();
    await page.click(`#${prefix}-add-btn`);
    await expect(page.locator(`#${prefix}-panel-bg`)).toHaveClass(/as-page/);
    await expect(page.locator(`#${prefix}-list-card`)).toBeHidden();
    const box = await page.locator(`#${prefix}-panel-bg .side-panel`).boundingBox();
    expect(box.width).toBeGreaterThan(900); // 본문 폭 전체
    await page.locator(`#${prefix}-panel-bg .eu-back`).click();
    await expect(page.locator(`#${prefix}-panel-bg`)).toBeHidden();
    await expect(page.locator(`#${prefix}-list-card`)).toBeVisible();
  }
});
test('과거 원장(기간별 구매·판매명세서 상세) 가져오기: 재고 그대로, 날짜·거래처별 전표 묶음, 파일 부가세 그대로, 다시 올려도 중복 없음 (2026-11-17)', async ({ page }) => {
  const dialogs = await boot(page);
  await addCustomer(page, '공급사A');
  await addProduct(page, { name: 'PLC', spec: 'Q61P', price: 1000, init: 5 });
  await addProduct(page, { name: '배송비', spec: '', price: 0, init: 0 });
  await nav(page, 'dataimport');
  const mk = (kind, rows) => page.evaluate(({ kind, rows }) => {
    const aoa = [[`기간별 ${kind}명세서 상세`], ['조회기간 : 2017-11-01 ~ 2026-11-30'], [`${kind}처 : 전체`], ['품목명 : 전체'], [], [],
      ['거래일자', '거래처명', '품목명/규격', '상세규격', '수량', '단위', '단가', '공급가액', '부가세', '합계', '비고', '담당자'], ...rows,
      ['합계', '', '', '', 0, '', '', 0, 0, 0, '', '']];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    return XLSX.write(wb, { type: 'base64', bookType: 'xls' });
  }, { kind, rows });
  const up = async (kind, b64) => {
    const before = dialogs.length;
    await page.setInputFiles(`#di-${kind}-file`, { name: `${kind}.xls`, mimeType: 'application/vnd.ms-excel', buffer: Buffer.from(b64, 'base64') });
    await page.click(`#di-${kind}-btn`);
    await expect.poll(() => dialogs.slice(before).find((d) => d.includes('가져오기 완료'))).toBeTruthy();
    return dialogs.slice(before).find((d) => d.includes('가져오기 완료'));
  };
  const buy = await mk('구매', [
    ['2021-03-15', '공급사A', 'Q61P', '', 2, '', 34000, 68000, 6800, 74800, '', '기본직원'],
    ['2021-03-15', '공급사A', '배송비', '', 1, '', 5000, 5000, 500, 5500, '', '기본직원'],
    ['2021-03-15', '해외공급', 'Q61P', '', 3, '', 30000, 90000, 0, 90000, '수입', '기본직원'],
  ]);
  expect(await up('purchases', buy)).toContain('새로 등록: 3건');
  const pur = await dump(page, 'purchases');
  expect(pur).toHaveLength(3);
  expect(pur.every((r) => r.legacy === true && r.productId === '' && r.remainingQty === 0)).toBe(true);
  const a = pur.filter((r) => r.vendor === '공급사A');
  expect(new Set(a.map((r) => r.docNo))).toEqual(new Set(['P20210315-01']));
  expect(pur.find((r) => r.vendor === '해외공급')).toMatchObject({ docNo: 'P20210315-02', vat: 0, total: 90000, memo: '수입' });
  expect((await dump(page, 'customers')).map((c) => c.name)).toContain('해외공급');

  const sell = await mk('판매', [
    ['2022-01-10', '고객Z', 'Q61P', '', 4, '', 80000, 320000, 32000, 352000, '입금완료', '기본직원'],
    ['2022-01-10', '고객Z', 'D/C', '', -1, '', 2000, -2000, -200, -2200, '', '기본직원'],
  ]);
  expect(await up('sales', sell)).toContain('새로 등록: 2건');
  const sales = await dump(page, 'sales');
  expect(sales).toHaveLength(2);
  expect(sales.every((r) => r.docNo === 'S20220110-01' && r.legacy && r.productId === '')).toBe(true);
  expect(sales.find((r) => r.qty === -1)).toMatchObject({ isReturn: true, total: -2200 });

  // 지금 재고는 그대로 (PLC Q61P 초기 5, 배송비 0)
  await nav(page, 'stock');
  const rowQ = page.locator('#stock-list-card tbody tr', { hasText: 'Q61P' });
  await expect(rowQ.locator('td').nth(6)).toHaveText('0'); // 입고(매입)
  await expect(rowQ.locator('td').nth(7)).toHaveText('0'); // 출고(매출)
  await expect(rowQ.locator('td').nth(8)).toHaveText('5'); // 현재고
  const rowD = page.locator('#stock-list-card tbody tr', { hasText: '배송비' });
  await expect(rowD.locator('td').nth(6)).toHaveText('0');

  // 같은 파일 다시 → 0건
  await nav(page, 'dataimport');
  expect(await up('purchases', buy)).toContain('새로 등록: 0건');
  expect(await up('sales', sell)).toContain('새로 등록: 0건');
  expect(await dump(page, 'purchases')).toHaveLength(3);
  expect(await dump(page, 'sales')).toHaveLength(2);
});

test('매출원장 엑셀: 표 위와 파일 이름에 공급자(우리 회사) 상호가 들어간다, 품목 목록은 머리글이 첫 줄 그대로 (2026-11-18)', async ({ page }) => {
  await boot(page);
  // 회사 정보에 사업자번호를 넣어 둔다 (공급자 줄에 같이 찍히는지)
  await page.evaluate(() => { companies[activeCoIdx].bizno = '123-45-67890'; });
  await addCustomer(page, '고객L');
  await addProduct(page, { name: '분기유닛', spec: 'T891', price: 24000, init: 100 });
  await addSale(page, { buyer: '고객L', date: today(), item: '분기유닛 (T891)', qty: 2 });
  await nav(page, 'sales');
  await page.click('summary:has-text("거래처·기간별 매출 원장")'); // 접혀 있는 원장 칸 펼치기
  await page.fill('#sl-inv-buyer-name', '고객L');
  await page.locator('#sl-inv-buyer-name').dispatchEvent('change');
  await page.fill('#sl-inv-from', today());
  await page.fill('#sl-inv-to', today());
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#sl-inv-excel-btn')]);
  expect(dl.suggestedFilename()).toBe(`매출원장_테스트상사→고객L_${today()}~${today()}.xlsx`);
  const b64 = fs.readFileSync(await dl.path()).toString('base64');
  const aoa = await page.evaluate((s) => {
    const wb = XLSX.read(s, { type: 'base64' });
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
  }, b64);
  expect(aoa[0][0]).toBe('매출원장');
  expect(aoa[1][0]).toBe('공급자: 테스트상사 (사업자번호 123-45-67890)');
  expect(aoa[2][0]).toBe('공급받는자: 고객L');
  expect(aoa[3][0]).toBe(`기간: ${today()} ~ ${today()}`);
  expect(aoa[5].slice(0, 9)).toEqual(['No.', '날짜', '품목명', '규격', '수량', '단가', '공급가액', '부가세', '합계']);
  expect(aoa[6].slice(0, 9)).toEqual([1, today(), '분기유닛', 'T891', 2, 24000, 48000, 4800, 52800]);
  expect(aoa[7][6]).toBe(48000); // 합계 줄

  // 품목 목록: 파일 이름에 회사명, 표는 첫 줄이 머리글 (다시 올리는 양식이라 제목 줄을 넣지 않는다)
  await nav(page, 'products');
  await page.click('summary:has-text("엑셀 대량 업로드 / 관리")');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#pr-export-btn')]);
  expect(dl2.suggestedFilename()).toBe('품목_목록_테스트상사.xlsx');
  const aoa2 = await page.evaluate((s) => {
    const wb = XLSX.read(s, { type: 'base64' });
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
  }, fs.readFileSync(await dl2.path()).toString('base64'));
  expect(aoa2[0][0]).toBe('코드');
});

test('거래처 가져오기: 이미 있는 거래처는 빈 칸만 채우고(있는 값은 그대로), 없는 거래처만 새로 만든다 (2026-11-18)', async ({ page }) => {
  const dialogs = await boot(page);
  await addCustomer(page, '(주)엘에스이엔지');            // 이름만 있는 거래처
  await addCustomer(page, '유니테크');
  await page.waitForFunction(() => CustomersModule.getCache().some((x) => x.name === '유니테크'));
  await page.evaluate(async () => {                      // 유니테크는 전화번호가 이미 있다 → 덮어쓰면 안 됨
    const c = CustomersModule.getCache().find((x) => x.name === '유니테크');
    c.tel = '054-000-0000';
    await db.collection(`users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/customers`).doc(c.id).set({ tel: '054-000-0000' }, { merge: true });
  });
  await nav(page, 'dataimport');
  const b64 = await page.evaluate(() => {
    const H = ['거래처 코드', '거래처명', '거래처분류', '거래처구분', '대표자명', '사업자번호', '전화번호', '팩스국가번호', '팩스번호', '홈페이지', '업태', '종목', '우편번호', '주소1', '주소2'];
    const aoa = [['거래처 정보'], [], [], H,
      ['00040', '(주)엘에스이엔지', '매입매출처', '', '이상구', '513-81-81492', '010-6680-0239', '', '', '', '제조업', '자동화장비', '39452', '경상북도 구미시 장천면 강동로 289', ''],
      ['00002', '유니테크', '매입매출처', '', '김승환', '286-68-00055', '054-462-8053', '', '054-462-8054', 'http://', '제조.도매', '자동화장비외', '', '경상북도 구미시 3공단1로 275-7', ''],
      ['00030', '우성에스이(주)', '매입매출처', '', '조우철', '514-81-95155', '', '', '', 'http://', '', '', '', '', ''],
      [37]];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    return XLSX.write(wb, { type: 'base64', bookType: 'xls' });
  });
  const up = async () => {
    const before = dialogs.length;
    await page.setInputFiles('#di-customers-file', { name: '거래처정보.xls', mimeType: 'application/vnd.ms-excel', buffer: Buffer.from(b64, 'base64') });
    await page.click('#di-customers-btn');
    await expect.poll(() => dialogs.slice(before).find((d) => d.includes('가져오기 완료'))).toBeTruthy();
    return dialogs.slice(before).find((d) => d.includes('가져오기 완료'));
  };
  const msg = await up();
  expect(msg).toContain('새로 등록: 1건');
  expect(msg).toContain('빈 칸 채움: 2건');
  const cus = await dump(page, 'customers');
  expect(cus).toHaveLength(3);
  const ls = cus.find((c) => c.name === '(주)엘에스이엔지');
  expect(ls).toMatchObject({ bizno: '513-81-81492', ceo: '이상구', tel: '010-6680-0239', addr: '경상북도 구미시 장천면 강동로 289', biztype: '제조업' });
  const un = cus.find((c) => c.name === '유니테크');
  expect(un.tel).toBe('054-000-0000');                    // 있던 값은 그대로
  expect(un).toMatchObject({ bizno: '286-68-00055', fax: '054-462-8054', ceo: '김승환' });
  expect(cus.find((c) => c.name === '우성에스이(주)')).toMatchObject({ bizno: '514-81-95155', ceo: '조우철' });
  // 다시 올려도 바뀌는 것 없음
  const msg2 = await up();
  expect(msg2).toContain('새로 등록: 0건');
  expect(msg2).not.toContain('빈 칸 채움');
  expect(await dump(page, 'customers')).toHaveLength(3);
});

test('대시보드·일별현황은 메뉴 옆 스위치로 끄면 화면 내용만 가려지고, 같은 스위치로 다시 켠다 (계정에 저장)', async ({ page }) => {
  await boot(page);
  const item = (id) => page.locator(`.ls-menu-item[data-panel="${id}"]`);
  const sw = (id) => item(id).locator('.ls-menu-switch');
  await expect(sw('dashboard')).toHaveAttribute('aria-checked', 'true');
  await expect(sw('daily')).toBeVisible();
  await expect(item('sales').locator('.ls-menu-switch')).toHaveCount(0);

  // 끄면 메뉴는 그대로 있고, 그 화면의 내용만 안 보인다
  await nav(page, 'dashboard');
  await expect(page.locator('#panel-dashboard .kpi-grid, #panel-dashboard .card').first()).toBeVisible();
  await sw('dashboard').click();
  await expect(item('dashboard')).toBeVisible();
  await expect(sw('dashboard')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#panel-dashboard')).toHaveClass(/active/);
  await expect(page.locator('#panel-dashboard')).toHaveClass(/ls-panel-off/);
  await expect(page.locator('#panel-dashboard .card').first()).toBeHidden();
  expect(await page.evaluate(() => getHiddenMenus())).toEqual(['dashboard']);

  // 다른 화면은 그대로 보이고, 꺼 둔 메뉴를 눌러도 내용은 안 나온다
  await nav(page, 'daily');
  await expect(page.locator('#daily-list-card')).toBeVisible();
  await item('dashboard').click();
  await expect(page.locator('#panel-dashboard .card').first()).toBeHidden();

  // 같은 스위치로 다시 켠다
  await sw('dashboard').click();
  await expect(sw('dashboard')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#panel-dashboard .card').first()).toBeVisible();

  // 설정 화면의 체크 칸도 같은 값이다
  await nav(page, 'settings');
  await expect(page.locator('[data-menu-toggle="dashboard"]')).toBeChecked();
  await page.locator('[data-menu-toggle="daily"]').uncheck();
  await expect(sw('daily')).toHaveAttribute('aria-checked', 'false');
  await nav(page, 'daily');
  await expect(page.locator('#daily-list-card')).toBeHidden();

  // 계정 문서에 저장돼 있어 다시 로그인해도 그대로다
  const saved = await page.evaluate(async () => {
    const { currentUser } = getAuthState();
    const doc = await getDocOnce('users', currentUser.safeId);
    return doc.hiddenMenus;
  });
  expect(saved).toEqual(['daily']);
});

test('전표 복사: 상세의 「이 전표 복사」가 같은 거래처·품목으로 오늘 날짜 새 전표를 연다 (매출·매입)', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '단골상사');
  await addPurchase(page, { vendor: '단골상사', date: '2026-11-03', item: '복사품목', qty: 10, price: 500 });
  await addSale(page, { buyer: '단골상사', date: '2026-11-05', item: '복사품목', qty: 3, price: 1000 });

  // 매출: 지난달 전표를 열어 복사
  await nav(page, 'sales');
  await page.selectOption('#sl-list-card [data-role="year"]', '__all__');
  await page.locator('#sl-list-card tbody tr td', { hasText: '단골상사' }).first().click();
  await page.click('#sl-detail-copy');
  await expect(page.locator('#sl-panel-title')).toContainText('매출 복사 등록');
  await expect(page.locator('#sl-date')).toHaveValue(today());
  await expect(page.locator('#sl-buyer-name')).toHaveValue('단골상사');
  await expect(page.locator('#sl-items-container .ri-item').first()).toHaveValue('복사품목');
  await expect(page.locator('#sl-items-container .ri-qty').first()).toHaveValue('3');
  await expect(page.locator('#sl-save-btn')).toHaveText('저장');
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  // 원본은 그대로, 새 전표가 하나 더 생긴다
  await expect(page.locator('#sl-list-card tbody tr')).toHaveCount(2);
  const sales = await page.evaluate(() => SalesModule.getCache().map((r) => [r.date, r.qty, r.unitPrice, r.docNo]));
  expect(sales.map((s) => s[0]).sort()).toEqual(['2026-11-05', today()].sort());
  expect(new Set(sales.map((s) => s[3])).size).toBe(2);

  // 매입도 같다
  await nav(page, 'purchase');
  await page.selectOption('#pu-list-card [data-role="year"]', '__all__');
  await page.locator('#pu-list-card tbody tr td', { hasText: '단골상사' }).first().click();
  await page.click('#pu-detail-copy');
  await expect(page.locator('#pu-panel-title')).toContainText('매입 복사 등록');
  await expect(page.locator('#pu-date')).toHaveValue(today());
  await expect(page.locator('#pu-items-container .ri-qty').first()).toHaveValue('10');
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  await expect(page.locator('#pu-list-card tbody tr')).toHaveCount(2);
});

test('매출·매입 내역: 조회 옆 엑셀받기는 조회된 줄을 품목·단가와 함께 내려받는다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '엑셀고객');
  await addCustomer(page, '엑셀공급');
  await addSale(page, { buyer: '엑셀고객', date: today(), item: '엑셀품A', qty: 2, price: 1500 });
  await addSale(page, { buyer: '엑셀고객', date: today(), item: '다른품B', qty: 1, price: 9000 });
  await nav(page, 'sales');
  const read = async (dl) => {
    const b64 = fs.readFileSync(await dl.path()).toString('base64');
    return page.evaluate((s) => {
      const wb = XLSX.read(s, { type: 'base64' });
      return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
    }, b64);
  };
  const card = page.locator('#sl-list-card');
  await card.locator('[data-role="search"]').fill('엑셀품');
  await expect(card.locator('.te-table tfoot').first()).toContainText('합계 (1건)');
  const [dl] = await Promise.all([page.waitForEvent('download'), card.locator('[data-role="excel"]').click()]);
  expect(dl.suggestedFilename()).toMatch(/^매출내역_테스트상사_.*\.xlsx$/);
  const aoa = await read(dl);
  expect(aoa[0][0]).toBe('매출내역');
  expect(aoa[1][0]).toContain('기간: ');
  expect(aoa[2][0]).toBe('검색: 엑셀품');
  const head = aoa[4];
  expect(head.slice(0, 2)).toEqual(['No.', '전표No.']);
  const col = (name) => head.indexOf(name);
  expect(aoa[5][col('거래처')]).toBe('엑셀고객');
  expect(aoa[5][col('품목명')]).toBe('엑셀품A');
  expect(aoa[5][col('수량')]).toBe(2);
  expect(aoa[5][col('단가')]).toBe(1500);
  expect(aoa[5][col('공급가액')]).toBe(3000);
  expect(aoa[6][col('공급가액')]).toBe(3000); // 합계 줄 (검색에 걸린 1건만)
  expect(aoa.length).toBe(7);

  await addPurchase(page, { vendor: '엑셀공급', date: today(), item: '매입품C', qty: 4, price: 700 });
  await nav(page, 'purchase');
  const pcard = page.locator('#pu-list-card');
  const [dl2] = await Promise.all([page.waitForEvent('download'), pcard.locator('[data-role="excel"]').click()]);
  expect(dl2.suggestedFilename()).toMatch(/^매입내역_테스트상사_.*\.xlsx$/);
  const p = await read(dl2);
  expect(p[0][0]).toBe('매입내역');
  const ph = p[3];
  expect(p[4][ph.indexOf('공급업체')]).toBe('엑셀공급');
  expect(p[4][ph.indexOf('품목명')]).toBe('매입품C');
  expect(p[4][ph.indexOf('단가')]).toBe(700);
  expect(p[5][ph.indexOf('공급가액')]).toBe(2800);
});

test('매출 내역 조회 줄: 휴대폰 세로·가로·좁은 창에서 조회·엑셀받기가 카드 밖으로 나가지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await boot(page);
  await nav(page, 'sales');
  for (const vp of [{ width: 844, height: 390 }, { width: 1000, height: 700 }, { width: 1100, height: 700 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    const r = await page.evaluate(() => {
      const card = document.getElementById('sl-list-card').getBoundingClientRect();
      const box = (sel) => document.querySelector('#sl-list-card ' + sel).getBoundingClientRect();
      const q = box('[data-role="query"]'), x = box('[data-role="excel"]'), to = box('[data-role="date-to"]');
      return { cardRight: card.right, cardLeft: card.left, q: q.right, x: x.right, to: to.right, qh: q.height, doc: document.documentElement.scrollWidth, win: window.innerWidth };
    });
    expect(r.x, `엑셀받기 ${vp.width}`).toBeLessThanOrEqual(r.cardRight + 0.5);
    expect(r.q, `조회 ${vp.width}`).toBeLessThanOrEqual(r.cardRight + 0.5);
    expect(r.to, `종료일 ${vp.width}`).toBeLessThanOrEqual(r.cardRight + 0.5);
    expect(r.cardRight, `카드 ${vp.width}`).toBeLessThanOrEqual(r.win + 0.5);
    expect(r.qh, `조회 글자 한 줄 ${vp.width}`).toBeLessThan(50);
  }
});

// ── AI 임시 전표 (ai-drafts.js) ─────────────────────────────────
// 임시 전표는 클로드 커넥터(functions/)가 넣는다. 여기서는 커넥터가 넣는 것과 같은 모양의
// 문서를 직접 넣고, 화면이 그것을 확인·저장으로 잇는지 본다. (커넥터 자체의 시험은 functions/test)
const seedDraft = async (page, d) => page.evaluate(async ([p, doc]) => (await addDoc(p, doc)).id, [await coPath(page, 'aiDrafts'), { memo: '', said: '', source: 'claude', ...d }]);
const idOf = async (page, col, name) => (await dump(page, col)).find((x) => x.name === name).id;
const stockOf = (page, name) => page.evaluate((n) => StockModule.computeStock().find((s) => s.name === n).current, name);

test('AI 임시 전표: 없으면 아무것도 안 보이고, 생기면 장부 밖에 보인다 → 확인·저장하면 정식 전표가 되고 임시 전표는 사라진다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'MR-J4-10B', spec: '100W', price: 350000, init: 10 });
  const cid = await idOf(page, 'customers', '유니테크');
  const pid = await idOf(page, 'products', 'MR-J4-10B');
  await expect(page.locator('#ai-fab')).toBeHidden();              // 커넥터를 안 쓰는 회사는 달라지는 것이 없다
  await nav(page, 'sales');
  await expect(page.locator('#panel-sales > .ai-banner')).toHaveCount(0);

  const did = await seedDraft(page, { kind: 'sale', date: '2026-12-18', partnerId: cid, partnerName: '유니테크', said: '유니테크에 제이포 2대 매출, 어제',
    items: [{ item: 'MR-J4-10B', spec: '100W', qty: 2, unitPrice: -1, productId: pid, priceFrom: 'auto' }] });
  await expect(page.locator('#ai-fab')).toBeVisible();
  await expect(page.locator('#ai-fab-badge')).toHaveText('1');
  await expect(page.locator('#panel-sales > .ai-banner')).toContainText('1건');
  expect((await dump(page, 'sales')).length).toBe(0);              // 장부에는 없다
  expect(await stockOf(page, 'MR-J4-10B')).toBe(10);

  await page.click('#panel-sales > .ai-banner');
  const card = page.locator('#ai-body .ai-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('내가 한 말');
  await expect(card).toContainText('유니테크에 제이포 2대 매출');
  await expect(card).toContainText('품목 기준단가');               // 단가를 말하지 않아 기준단가 350,000 을 채움
  await expect(card).toContainText('770,000');                     // 2 × 350,000 + 부가세
  if (process.env.IERP_SHOT) await page.screenshot({ path: process.env.IERP_SHOT });

  // 커넥터가 고치면(클로드에 "3대로, 32만") 화면도 따라 바뀐다
  await page.evaluate(async ([p, id, pid2]) => updateDoc(p, id, { items: [{ item: 'MR-J4-10B', spec: '100W', qty: 3, unitPrice: 320000, productId: pid2, priceFrom: 'said' }] }), [await coPath(page, 'aiDrafts'), did, pid]);
  await expect(card).toContainText('320,000');
  await expect(card).not.toContainText('품목 기준단가');

  await card.locator('[data-act="confirm"]').click();
  await expect(page.locator('#sl-panel-bg')).toBeVisible();
  await expect(page.locator('#sl-panel-title')).toContainText('AI 임시 전표 확인');
  await expect(page.locator('#sl-date')).toHaveValue('2026-12-18');
  await expect(page.locator('#sl-buyer-name')).toHaveValue('유니테크');
  const row = page.locator('#sl-items-container .sl-item-row').first();
  await expect(row.locator('.ri-item')).toHaveValue('MR-J4-10B');
  await expect(row.locator('.ri-qty')).toHaveValue('3');
  await expect(row.locator('.ri-price')).toHaveValue('320,000');
  expect((await dump(page, 'sales')).length).toBe(0);              // 아직 저장 전
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();

  const sales = await dump(page, 'sales');
  expect(sales.length).toBe(1);
  expect(sales[0].docNo).toMatch(/^S20261218-/);
  expect(sales[0].qty).toBe(3);
  expect(sales[0].unitPrice).toBe(320000);
  expect(sales[0].productId).toBe(pid);
  expect(sales[0].costOfGoods).toBeDefined();                      // FIFO 를 평소처럼 거쳤다
  await expect.poll(async () => (await dump(page, 'aiDrafts')).length).toBe(0);
  expect(await stockOf(page, 'MR-J4-10B')).toBe(7);
  await expect(page.locator('#panel-sales > .ai-banner')).toHaveCount(0);
  await expect(page.locator('#ai-fab')).toBeHidden();
});

test('AI 임시 전표: 매입은 최근 거래 단가 · 등록 안 된 거래처/품목 표시 · 버리기 · 지워진 id 는 버린다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '오성전기');
  await addProduct(page, { name: '케이블', spec: '3m', price: 15000, init: 0 });
  await addPurchase(page, { vendor: '오성전기', date: '2026-12-01', item: '케이블', qty: 5, price: 11000 });
  const cid = await idOf(page, 'customers', '오성전기');
  const pid = await idOf(page, 'products', '케이블');
  await seedDraft(page, { kind: 'purchase', date: today(), partnerId: cid, partnerName: '오성전기', items: [{ item: '케이블', spec: '3m', qty: 10, unitPrice: -1, productId: pid, priceFrom: 'auto' }] });
  await seedDraft(page, { kind: 'purchase', date: today(), partnerId: 'gone-id', partnerName: '처음상사', items: [{ item: '새부품', spec: '', qty: 4, unitPrice: 5000, productId: 'gone', priceFrom: 'said' }, { item: '값모름', spec: '', qty: 1, unitPrice: -1, productId: '', priceFrom: 'auto' }] });
  await expect(page.locator('#ai-fab-badge')).toHaveText('2');
  await nav(page, 'purchase');
  await expect(page.locator('#panel-purchase > .ai-banner')).toContainText('2건');
  await nav(page, 'sales');
  await expect(page.locator('#panel-sales > .ai-banner')).toHaveCount(0); // 매입 전표는 매출 화면에 알리지 않는다

  await page.click('#ai-fab');
  const cards = page.locator('#ai-body .ai-card');
  await expect(cards).toHaveCount(2);
  const osung = cards.filter({ hasText: '오성전기' });
  await expect(osung).toContainText('최근 거래 단가');             // 이 공급처에서 마지막으로 산 값(기준단가 15,000 이 아님)
  await expect(osung).toContainText('11,000');
  const first = cards.filter({ hasText: '처음상사' });
  await expect(first).toContainText('등록 안 된 거래처');
  await expect(first).toContainText('새 품목');
  await expect(first).toContainText('단가 없음');
  expect((await dump(page, 'purchases')).length).toBe(1);

  await first.locator('[data-act="discard"]').click();
  await expect(cards).toHaveCount(1);

  await cards.locator('[data-act="confirm"]').click();
  await expect(page.locator('#pu-panel-title')).toContainText('AI 임시 전표 확인');
  await expect(page.locator('#pu-vendor-name')).toHaveValue('오성전기');
  await expect(page.locator('#pu-items-container .sl-item-row .ri-qty').first()).toHaveValue('10');
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  const pu = await dump(page, 'purchases');
  expect(pu.length).toBe(2);
  expect(pu.some((r) => r.qty === 10 && r.unitPrice === 11000 && /^P/.test(r.docNo))).toBe(true);
  await expect.poll(async () => (await dump(page, 'aiDrafts')).length).toBe(0);
});

test('AI 임시 전표: 확인 화면을 저장하지 않고 닫으면 남아 있고, 그 뒤 손으로 넣은 전표는 임시 전표를 지우지 않는다. 반품은 반품으로 열린다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: '부품A', spec: '', price: 1000, init: 5 });
  const cid = await idOf(page, 'customers', '유니테크');
  await seedDraft(page, { kind: 'sale', date: today(), partnerId: cid, partnerName: '유니테크', items: [{ item: '출장비', spec: '', qty: -1, unitPrice: 100000, productId: '', priceFrom: 'said' }] });
  await page.click('#ai-fab');
  await expect(page.locator('#ai-body .ai-card')).toContainText('-1');
  await page.locator('#ai-body .ai-card [data-act="confirm"]').click();
  await expect(page.locator('#sl-items-container .sl-item-row .ri-return').first()).toBeChecked();
  await page.click('#sl-cancel-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  expect((await dump(page, 'aiDrafts')).length).toBe(1);
  expect((await dump(page, 'sales')).length).toBe(0);
  // 평소처럼 새 매출을 넣는다 — 앞서 열어 본 임시 전표가 지워지면 안 된다
  await addSale(page, { buyer: '유니테크', date: today(), item: '부품A', qty: 1, price: 1000 });
  expect((await dump(page, 'sales')).length).toBe(1);
  await page.waitForTimeout(300);
  expect((await dump(page, 'aiDrafts')).length).toBe(1);
  await expect(page.locator('#ai-fab-badge')).toHaveText('1');
});

test('AI 임시 전표: 로그인 화면·로그아웃 뒤에는 안 보이고, 휴대폰에서는 전체 화면으로 열린다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(BASE);
  await expect(page.locator('#ls-login')).toBeVisible();
  await expect(page.locator('#ai-fab')).toBeHidden();
  await boot(page);
  await seedDraft(page, { kind: 'sale', date: today(), partnerId: '', partnerName: '<img src=x onerror=window.__xss=1>', said: '<b>굵게</b>', items: [{ item: '<i>x</i>', spec: '', qty: 1, unitPrice: 10, productId: '', priceFrom: 'said' }] });
  await page.click('#ai-fab');
  const box = await page.locator('#ai-panel').boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(388);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await expect(page.locator('#ai-body .ai-card')).toContainText('<b>굵게</b>'); // 글자 그대로 보인다(실행되지 않는다)
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await page.click('#ai-close');
  await page.evaluate(async () => { await doLogout(); clearAllModuleData(); LayoutShell.showLoginScreen(); });
  await expect(page.locator('#ai-fab')).toBeHidden();
  expect(await page.evaluate(() => document.querySelectorAll('.ai-card, .ai-banner').length)).toBe(0);
});

test('AI 임시 전표: 회사가 여럿이면 다른 회사에 들어간 것은 건수만 알려 주고, 회사를 바꾸면 그 회사 것만 보인다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '첫회사거래처');
  await nav(page, 'settings');
  await page.fill('#st-new-co-name', '두번째회사');
  await page.click('#st-add-co');
  await page.evaluate(() => restartAllListeners()); // 새 회사를 감시 대상에 넣는다(회사 전환·새로 고침 때와 같음)
  const second = await page.evaluate(() => getAuthState().companies.find((c) => c.company === '두번째회사').id);
  const secondPath = await page.evaluate((id) => `users/${getAuthState().currentUser.safeId}/companies/${id}/aiDrafts`, second);
  await expect(page.locator('#ai-fab')).toBeHidden();

  // 클로드에 "두번째회사로 …" 라고 말해 그 회사에 들어간 경우
  await page.evaluate(async (p) => addDoc(p, { kind: 'sale', date: '2026-12-19', partnerId: '', partnerName: '남의거래처', memo: '', said: '두번째회사로 매출', source: 'claude', items: [{ item: '비밀품목', spec: '', qty: 1, unitPrice: 777, productId: '', priceFrom: 'said' }] }), secondPath);
  await expect(page.locator('#ai-fab-badge')).toHaveText('1');
  await page.click('#ai-fab');
  await expect(page.locator('#ai-other')).toContainText('두번째회사 1건');
  await expect(page.locator('#ai-body .ai-card')).toHaveCount(0);            // 내용은 지금 회사 화면에 섞이지 않는다
  await expect(page.locator('#ai-body')).not.toContainText('비밀품목');
  await nav(page, 'sales');
  await expect(page.locator('#panel-sales > .ai-banner')).toHaveCount(0);

  // 지금 회사에도 하나 — 카드와 다른 회사 안내가 함께 보인다
  await seedDraft(page, { kind: 'sale', date: today(), partnerId: '', partnerName: '첫회사거래처', items: [{ item: '첫회사품목', spec: '', qty: 2, unitPrice: 100, productId: '', priceFrom: 'said' }] });
  await expect(page.locator('#ai-fab-badge')).toHaveText('2'); // 창은 열어 둔 채로 따라 바뀐다
  await expect(page.locator('#ai-body .ai-card')).toHaveCount(1);
  await expect(page.locator('#ai-other')).toContainText('두번째회사 1건');
  await page.click('#ai-close');

  // 회사를 바꾸면 반대로 보인다
  await nav(page, 'settings');
  await page.click('#st-company-list button[data-act="switch"]');
  await expect(page.locator('#ls-company-tabs')).toHaveText('두번째회사');
  await page.click('#ai-fab');
  await expect(page.locator('#ai-body .ai-card')).toHaveCount(1);
  await expect(page.locator('#ai-body .ai-card')).toContainText('비밀품목');
  await expect(page.locator('#ai-body .ai-card')).not.toContainText('첫회사품목');
  await expect(page.locator('#ai-other')).toContainText('1건');
  await expect(page.locator('#ai-other')).not.toContainText('두번째회사');
});

test('부르는 이름: 회사와 품목에 붙여 저장한다 (클로드 커넥터가 읽는 값)', async ({ page }) => {
  await boot(page);
  await nav(page, 'settings');
  await page.locator('#st-company-list button[data-act="edit"]').first().click();
  await page.fill('#stc-alias', '겐, 개인');
  await page.click('#st-company-list button[data-act="save-co"]');
  expect(await page.evaluate(() => getAuthState().companies[0].alias)).toBe('겐, 개인');
  await expect(page.locator('#st-company-list .st-co-alias')).toHaveText('부르는 이름: 겐, 개인');
  const saved = await page.evaluate(() => window.__mockFb.dump('users')[0].companies[0].alias);
  expect(saved).toBe('겐, 개인');

  await addProduct(page, { name: 'HG-KR43', spec: '리퍼', price: 200000, init: 3 });
  await nav(page, 'products');
  await page.locator('#pr-list-card button[data-act="edit"]').first().click();
  await expect(page.locator('#pr-alias')).toHaveValue('');
  await page.fill('#pr-alias', '사백와트 리퍼');
  await page.click('#pr-save-btn');
  await expect.poll(async () => (await dump(page, 'products'))[0].alias).toBe('사백와트 리퍼');
  const p = (await dump(page, 'products'))[0];
  expect(p.name).toBe('HG-KR43');           // 다른 값은 그대로
  expect(p.price).toBe(200000);
  await page.locator('#pr-list-card button[data-act="edit"]').first().click();
  await expect(page.locator('#pr-alias')).toHaveValue('사백와트 리퍼');
});

// ── 견적서 ─────────────────────────────────────────────────────
// 견적은 장부 밖이다: 저장해도 매출·재고가 그대로이고, 「매출로 넘기기」로 연 매출을 저장해야 장부에 들어간다.
async function addQuote(page, { buyer, item, qty, price, notes }) {
  await nav(page, 'quote');
  await page.click('#qt-add-btn');
  await page.fill('#qt-buyer-name', buyer);
  await fillTxRow(page, 'qt', 0, { item, qty, price });
  if (notes) await page.fill('#qt-notes', notes);
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  // PC 에서는 저장하면 방금 만든 견적서의 상세(인쇄·매출로 넘기기 단추)가 바로 열린다. 인쇄 창은 뜨지 않는다
  await expect(page.locator('#qt-detail-print')).toBeVisible();
}

test('견적서: 만들면 장부 밖에 남고, 견적서 양식이 그려지며, 매출로 넘겨 저장해야 매출·재고가 바뀐다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'HG-KR43', spec: '리퍼', price: 200000, init: 5 });
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });

  await nav(page, 'quote');
  await page.click('#qt-add-btn');
  await page.fill('#qt-buyer-name', '유니테크');
  await fillTxRow(page, 'qt', 0, { item: 'HG-KR43', qty: 2 });
  await expect(page.locator('#qt-items-container .ri-price').first()).toHaveValue('200,000');   // 기준단가가 채워진다
  await page.click('#qt-add-row-btn');
  await fillTxRow(page, 'qt', 1, { item: '출장 설치', qty: 1, price: 150000 });
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 550,000 + 부가세(10%) 55,000 = 합계 605,000');
  await page.fill('#qt-due', '발주 후 2주');
  await page.fill('#qt-pay', '납품 후 익월 말');
  await page.fill('#qt-notes', '운임 별도');
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();

  const q = (await dump(page, 'quotes'))[0];
  expect(q.docNo).toBe('Q' + today().replace(/-/g, '') + '-01');
  expect([q.subtotal, q.vat, q.total]).toEqual([550000, 55000, 605000]);
  expect(q.items.map((x) => [x.item, x.spec, x.qty, x.unitPrice, !!x.productId])).toEqual([['HG-KR43', '리퍼', 2, 200000, true], ['출장 설치', '', 1, 150000, false]]);
  expect((await dump(page, 'sales')).length).toBe(0);            // 장부에는 아무것도 없다
  expect(await stockOf(page, 'HG-KR43')).toBe(5);
  await expect(page.locator('#qt-list-card')).toContainText('HG-KR43 리퍼 외 1건');

  // 견적서 양식
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  expect(await page.evaluate(() => window.__printed)).toBe(1);
  const doc = page.locator('#invoice-print-area .qt-doc');
  await expect(doc.locator('h1')).toHaveText('견적서');
  await expect(doc.locator('.qt-kor')).toHaveText('일금 오십오만 원정');
  await expect(doc.locator('.qt-num')).toHaveText('₩550,000');
  await expect(doc.locator('.qt-who').first()).toContainText('유니테크');
  await expect(doc.locator('.qt-sup .qt-who')).toContainText('테스트상사');
  await expect(doc.locator('tfoot')).toContainText('605,000');
  await expect(doc.locator('.qt-boxes')).toContainText('발주 후 2주');
  await expect(doc.locator('.qt-notes')).toHaveText('운임 별도');
  await expect(doc.locator('.qt-stamp')).toHaveCount(0);          // 도장을 안 올렸으면 안 찍힌다
  expect(await page.evaluate(() => QuoteModule.korAmount(123456789))).toBe('일억 이천삼백사십오만 육천칠백팔십구');

  // 고치기: 번호는 그대로, 합계는 다시
  await page.locator('#qt-list-card button[data-act="edit"]').first().click();
  await expect(page.locator('#qt-docno-badge')).toHaveText(q.docNo);
  await page.locator('#qt-items-container .ri-qty').first().fill('3');
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  const q2 = (await dump(page, 'quotes'))[0];
  expect([q2.id, q2.docNo, q2.subtotal, q2.total]).toEqual([q.id, q.docNo, 750000, 825000]);
  expect((await dump(page, 'quotes')).length).toBe(1);

  // 매출로 넘기기 — 입력 화면만 열린다. 저장해야 매출이 된다
  await page.locator('#qt-list-card .sl-docno-link').first().click();
  await page.click('#qt-detail-sale');
  await expect(page.locator('#sl-panel-title')).toHaveText('견적 → 매출 (' + q.docNo + ')');
  await expect(page.locator('#sl-memo')).toHaveValue('견적 ' + q.docNo);
  await expect(page.locator('#sl-items-container .sl-item-row')).toHaveCount(2);
  expect((await dump(page, 'sales')).length).toBe(0);
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  const sales = await dump(page, 'sales');
  expect(sales.length).toBe(2);
  expect(sales.reduce((s, r) => s + r.total, 0)).toBe(825000);   // 견적서 합계와 1원도 다르지 않다
  expect(await stockOf(page, 'HG-KR43')).toBe(2);
  await expect.poll(async () => (await dump(page, 'quotes'))[0].status).toBe('ordered');
  await nav(page, 'quote');
  await expect(page.locator('#qt-list-card')).toContainText('수주');

  // 복사: 새 번호, 수주 표시는 따라가지 않는다
  await page.locator('#qt-list-card .sl-docno-link').first().click();
  await page.click('#qt-detail-copy');
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  const all = await dump(page, 'quotes');
  expect(all.map((x) => x.docNo).sort()).toEqual([q.docNo, q.docNo.replace(/-01$/, '-02')]);
  expect(all.find((x) => x.docNo.endsWith('-02')).status).toBe('');

  // 지우기 — 매출은 그대로
  await page.locator('#qt-list-card button[data-act="del"]').first().click();
  await expect.poll(async () => (await dump(page, 'quotes')).length).toBe(1);
  expect((await dump(page, 'sales')).length).toBe(2);
});

test('견적서: 담당자 전화·팩스 — 거래처 번호가 먼저 들어가고, 고쳐 쓴 번호가 견적서에 찍힌다', async ({ page }) => {
  await boot(page);
  await nav(page, 'customers');
  await page.click('#cu-add-btn');
  await page.fill('#cu-name', '비에이치다온');
  await page.fill('#cu-tel', '054-475-4114');
  await page.fill('#cu-fax', '054-475-0032');
  await page.click('#cu-save-btn');
  await expect(page.locator('#cu-panel-bg')).toBeHidden();
  await addCustomer(page, '번호없는상사');
  await page.evaluate(() => { window.print = () => {}; });

  await nav(page, 'quote');
  await page.click('#qt-add-btn');
  await page.fill('#qt-buyer-name', '비에이치다온');
  await page.locator('#qt-buyer-name').dispatchEvent('change');
  await expect(page.locator('#qt-attn-tel')).toHaveValue('054-475-4114');
  await expect(page.locator('#qt-attn-fax')).toHaveValue('054-475-0032');
  // 다른 거래처로 바꾸면 자동으로 넣은 번호는 따라 바뀐다(없으면 비움)
  await page.fill('#qt-buyer-name', '번호없는상사');
  await page.locator('#qt-buyer-name').dispatchEvent('change');
  await expect(page.locator('#qt-attn-tel')).toHaveValue('');
  await page.fill('#qt-buyer-name', '비에이치다온');
  await page.locator('#qt-buyer-name').dispatchEvent('change');
  await page.fill('#qt-attn', '송승목 차장님');
  await page.fill('#qt-attn-tel', '010-1234-5678');           // 담당자 직통으로 고침
  // 손으로 고친 번호는 거래처를 다시 골라도 지워지지 않는다
  await page.locator('#qt-buyer-name').dispatchEvent('change');
  await expect(page.locator('#qt-attn-tel')).toHaveValue('010-1234-5678');
  await fillTxRow(page, 'qt', 0, { item: 'QJ61BT11N', qty: 1, price: 165000 });
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();

  const q = (await dump(page, 'quotes'))[0];
  expect([q.attn, q.attnTel, q.attnFax]).toEqual(['송승목 차장님', '010-1234-5678', '054-475-0032']);
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  const kv = page.locator('#invoice-print-area .qt-party').first().locator('.qt-kv');
  await expect(kv).toContainText('송승목 차장님');
  await expect(kv).toContainText('010-1234-5678');
  await expect(kv).toContainText('054-475-0032');
  await expect(kv).not.toContainText('054-475-4114');

  // 고치기 화면에 그대로 다시 나온다
  await nav(page, 'quote');
  await page.locator('#qt-list-card button[data-act="edit"]').first().click();
  await expect(page.locator('#qt-attn-tel')).toHaveValue('010-1234-5678');
  await expect(page.locator('#qt-attn-fax')).toHaveValue('054-475-0032');
});

test('견적서: 도장은 설정에서 올린 것만 찍히고, 끄면 안 찍힌다. 거래처 없이·품목 없이는 저장되지 않는다', async ({ page }) => {
  const dialogs = [];
  page.on('dialog', (d) => dialogs.push(d.message()));
  await boot(page);
  await addCustomer(page, '유니테크');
  await page.evaluate(() => { window.print = () => {}; });
  // 꼭 필요한 값
  await nav(page, 'quote');
  await page.click('#qt-add-btn');
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeVisible();
  expect(dialogs.some((m) => m.includes('견적일, 거래처는 필수'))).toBe(true);
  await page.fill('#qt-buyer-name', '유니테크');
  await page.locator('#qt-buyer-name').dispatchEvent('change');
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeVisible();
  expect(dialogs.some((m) => m.includes('품목을 최소 1개'))).toBe(true);
  expect((await dump(page, 'quotes')).length).toBe(0);
  await page.click('#qt-cancel-btn');

  // 도장 올리기 (1×1 빨간 점 PNG)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
  await nav(page, 'settings');
  await page.locator('#st-company-list button[data-act="edit"]').first().click();
  await expect(page.locator('#stc-stamp-none')).toBeVisible();
  await page.setInputFiles('#stc-stamp-file', { name: 'stamp.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('#stc-stamp-img')).toBeVisible();
  const meta = await dump(page, 'meta');
  expect(meta.length).toBe(1);
  expect(meta[0].dataUrl.startsWith('data:image/png;base64,')).toBe(true);

  await addQuote(page, { buyer: '유니테크', item: '출장비', qty: 1, price: 100000 });
  await page.locator('#qt-list-card .sl-docno-link').first().click();
  await page.click('#qt-detail-print');
  await expect(page.locator('#invoice-print-area .qt-stamp')).toHaveCount(1);
  await expect(page.locator('#invoice-print-area .qt-logo')).toHaveCount(0);     // CI 는 아직 안 올렸다
  await page.uncheck('#qt-detail-stamp');
  await page.click('#qt-detail-print');
  await expect(page.locator('#invoice-print-area .qt-stamp')).toHaveCount(0);

  // 도장 지우기
  await nav(page, 'settings');
  await page.click('#stc-stamp-del');
  await expect(page.locator('#stc-stamp-none')).toBeVisible();
  expect((await dump(page, 'meta')).length).toBe(0);
  await nav(page, 'quote');
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  await expect(page.locator('#invoice-print-area .qt-stamp')).toHaveCount(0);

  // 회사 CI(로고) 올리기 → 견적서의 공급자 회사 이름 앞에 들어간다. 도장과 따로 저장되고, 지우면 빠진다
  await nav(page, 'settings');
  await expect(page.locator('#stc-logo-none')).toBeVisible();
  await page.setInputFiles('#stc-logo-file', { name: 'ci.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('#stc-logo-img')).toBeVisible();
  await expect(page.locator('#stc-stamp-none')).toBeVisible();                   // 도장 칸은 그대로 비어 있다
  const meta2 = await dump(page, 'meta');
  expect(meta2.length).toBe(1);
  expect(meta2[0].dataUrl.startsWith('data:image/png;base64,')).toBe(true);
  await nav(page, 'quote');
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  await expect(page.locator('#invoice-print-area .qt-who .qt-logo')).toHaveCount(1);
  await expect(page.locator('#invoice-print-area .qt-stamp')).toHaveCount(0);
  await nav(page, 'settings');
  await page.click('#stc-logo-del');
  await expect(page.locator('#stc-logo-none')).toBeVisible();
  expect((await dump(page, 'meta')).length).toBe(0);
  await nav(page, 'quote');
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  await expect(page.locator('#invoice-print-area .qt-logo')).toHaveCount(0);
});

test('견적서: 클로드가 만든 임시 견적은 견적 화면으로 열리고, 저장하면 견적서가 되며 임시 견적은 사라진다(매출은 안 생긴다)', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'MR-J4-10B', spec: '100W', price: 350000, init: 4 });
  const cid = await idOf(page, 'customers', '유니테크');
  const pid = await idOf(page, 'products', 'MR-J4-10B');
  await seedDraft(page, { kind: 'quote', date: today(), partnerId: cid, partnerName: '유니테크', memo: '납기 2주', said: '유니테크에 견적, 제이포 두 대',
    items: [{ item: 'MR-J4-10B', spec: '100W', qty: 2, unitPrice: -1, productId: pid, priceFrom: 'auto' }] });
  await nav(page, 'quote');
  await expect(page.locator('#panel-quote > .ai-banner')).toContainText('AI 임시 견적 1건');
  await nav(page, 'sales');
  await expect(page.locator('#panel-sales > .ai-banner')).toHaveCount(0);      // 매출 쪽에는 알리지 않는다
  await page.click('#ai-fab');
  const card = page.locator('#ai-body .ai-card');
  await expect(card.locator('.ai-tag')).toHaveText('AI 임시 · 견적');
  await expect(card).toContainText('350,000');                               // 말하지 않은 단가는 화면이 기준단가로 채운다
  await card.locator('[data-act="confirm"]').click();
  await expect(page.locator('#qt-panel-title')).toHaveText('AI 임시 견적 확인');
  await expect(page.locator('#qt-notes')).toHaveValue('납기 2주');
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 700,000 + 부가세(10%) 70,000 = 합계 770,000');
  expect((await dump(page, 'quotes')).length).toBe(0);
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  await expect.poll(async () => (await dump(page, 'aiDrafts')).length).toBe(0);
  const q = (await dump(page, 'quotes'))[0];
  expect([q.buyer, q.total, q.notes]).toEqual(['유니테크', 770000, '납기 2주']);
  expect((await dump(page, 'sales')).length).toBe(0);
  expect(await stockOf(page, 'MR-J4-10B')).toBe(4);
  await expect(page.locator('#ai-fab')).toBeHidden();
});

test('견적서: 클로드로 말한 납기·유효기간·지불조건·할인은 제 칸에 들어가고, 앞 견적서의 조건을 이긴다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  const cid = await idOf(page, 'customers', '유니테크');
  const draft = { kind: 'quote', date: today(), partnerId: cid, partnerName: '유니테크',
    items: [{ item: '설치비', spec: '', qty: 2, unitPrice: 350000, productId: '', priceFrom: 'said' }] };
  const open = async (d) => {
    await seedDraft(page, { ...draft, ...d });
    await page.click('#ai-fab');
    await page.locator('#ai-body .ai-card [data-act="confirm"]').click();
    await expect(page.locator('#qt-panel-title')).toHaveText('AI 임시 견적 확인');
  };
  const save = async () => {
    await page.click('#qt-save-btn');
    await expect(page.locator('#qt-panel-bg')).toBeHidden();
    await expect.poll(async () => (await dump(page, 'aiDrafts')).length).toBe(0);
  };
  // 앞 견적서: 부가세 포함 할인
  await open({ due: '4주', place: '구미 공장', pay: '선불', discount: { amt: 10000, incl: true } });
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 690,909 + 부가세(10%) 69,091 = 합계 760,000');
  await save();

  // 이번 견적서: 말한 것은 바뀌고, 말하지 않은 납품장소는 앞 견적서의 것이 남는다
  await seedDraft(page, { ...draft, due: '발주 후 2주', validUntil: '2099-01-31', place: '', pay: '월말 현금', discount: { amt: 50000, incl: false } });
  await page.click('#ai-fab');
  const card = page.locator('#ai-body .ai-card');
  for (const t of ['납기: 발주 후 2주', '유효기간: 2099-01-31', '지불조건: 월말 현금', '할인: 50,000원 (공급가액에서 빼기)', '공급가액 650,000 + 부가세 65,000 = 715,000']) await expect(card).toContainText(t);
  await card.locator('[data-act="confirm"]').click();
  await expect(page.locator('#qt-due')).toHaveValue('발주 후 2주');
  await expect(page.locator('#qt-valid')).toHaveValue('2099-01-31');
  await expect(page.locator('#qt-place')).toHaveValue('구미 공장');
  await expect(page.locator('#qt-pay')).toHaveValue('월말 현금');
  await expect(page.locator('#qt-notes')).toHaveValue('');
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 650,000 + 부가세(10%) 65,000 = 합계 715,000');
  if (process.env.QT_SHOT) await page.screenshot({ path: process.env.QT_SHOT });
  await save();
  const q = (await dump(page, 'quotes')).find((x) => x.pay === '월말 현금');
  expect([q.due, q.validUntil, q.place, q.notes, q.total]).toEqual(['발주 후 2주', '2099-01-31', '구미 공장', '', 715000]);
  expect(q.items[1]).toMatchObject({ item: '할인', isDiscount: true, discountAmt: 50000, discountIncl: false });
});

test('견적서: 휴대폰에서는 미리보기로 열리고 화면 폭에 맞으며, PDF 파일은 거래처_견적서번호 이름의 한 장으로 나온다', async ({ page }) => {
  test.setTimeout(60000);
  await boot(page);
  await addCustomer(page, '유니테크');
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });
  await addQuote(page, { buyer: '유니테크', item: '출장 설치', qty: 1, price: 350000, notes: '운임 별도' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#qt-list-card .te-card-actions button[data-act="print"]').first().click();
  expect(await page.evaluate(() => window.__printed)).toBeUndefined();          // 휴대폰은 바로 인쇄하지 않고 미리보기
  await expect(page.locator('#invoice-print-area .qt-doc')).toBeVisible();
  await expect(page.locator('#invoice-print-area .qt-kor')).toHaveText('일금 삼십오만 원정');
  const box = await page.locator('#invoice-print-area .inv-preview-sheet').boundingBox();
  expect(box.width).toBeLessThanOrEqual(390);
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 45000 }),
    page.click('#invoice-print-area [data-role="inv-pdf"]')
  ]);
  expect(dl.suggestedFilename()).toBe(`유니테크_견적서${today().replace(/-/g, '')}-01.pdf`);
  const buf = fs.readFileSync(await dl.path());
  expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  expect((buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length).toBe(1);
  await page.click('#invoice-print-area [data-role="inv-close"]');
  await expect(page.locator('#invoice-print-area')).toBeHidden();

  // 휴대폰에서 저장하면 미리보기가 바로 열려 「PDF 저장 / 공유」를 누를 수 있다
  await page.click('#qt-add-btn');
  await page.fill('#qt-buyer-name', '유니테크');
  await fillTxRow(page, 'qt', 0, { item: '점검', qty: 1, price: 120000 });
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  await expect(page.locator('#invoice-print-area .qt-doc')).toBeVisible();
  await expect(page.locator('#invoice-print-area .qt-kor')).toHaveText('일금 일십이만 원정');
  await expect(page.locator('#invoice-print-area .qt-doc')).toContainText(`Q${today().replace(/-/g, '')}-02`);
  await expect(page.locator('#invoice-print-area [data-role="inv-pdf"]')).toBeVisible();
  expect(await page.evaluate(() => window.__printed)).toBeUndefined();
});

// ─────────────────────────────────────────────────────────────
// 클로드 커넥터 get_stock 이 재고현황 화면과 같은 숫자를 내는지 — 품목 13개를 화면 표와 하나씩 맞대어 본다.
// 화면은 진짜 앱 파일(가짜 Firebase), 커넥터는 functions/tools.js 를 그 자료 그대로 넣은 메모리 저장소로 부른다.
test('재고 조회 커넥터: 재고현황 화면 숫자와 get_stock 결과가 품목 13개 모두 같다', async ({ page }) => {
  const { memoryStore } = require('../functions/store');
  const { callTool } = require('../functions/tools');
  await boot(page);
  const P = [
    ['k01', 'SV-043', 'HG-KR43', '신품', 2, 3], ['k02', 'SV-043R', 'HG-KR43', '리퍼', 0, 0], ['k03', 'J4-10', 'MR-J4-10B', '100W', 5, 2],
    ['k04', 'J4-20', 'MR-J4-20B', '200W', 0, 1], ['k05', 'CB-3', '케이블', '3m', 10, 0], ['k06', 'CB-5', '케이블', '5m', 0, 0],
    ['k07', 'Q03', 'Q03UDECPU', '', 1, 0], ['k08', 'R4', 'QJ71C24N-R4', '', 0, 1], ['k09', 'KR13', 'HG-KR13', '', 3, 0],
    ['k10', 'FX5U', 'FX5U-32MT/ES', '', 0, 0], ['k11', 'GT25', 'GT2510-VTBA', '', 2, 2], ['k12', '64AD', 'AJ65SBT-64AD', '', 0, 0],
    ['k13', 'J5-40G', 'MR-J5-40G-N1', '', 0, 0]
  ];
  const pur = [
    ['b01', 'k01', 'HG-KR43', '신품', 5, '2026-12-01', 3], ['b02', '', 'HG-KR43', '리퍼', 4, '2026-12-05', 4],
    ['b03', 'k03', 'MR-J4-10B', '100W', 6, '2026-11-20', 6], ['b04', 'k04', 'MR-J4-20B', '200W', 2, '2026-12-03', 0],
    ['b05', '', '케이블', '5m', 20, '2026-12-08', 20], ['b06', 'k07', 'Q03UDECPU', '', 100, '2024-05-01', 100, true],
    ['b07', 'k09', 'HG-KR13', '', 7, '2026-10-01', 7], ['b08', 'k11', 'GT2510-VTBA', '', 1, '2026-12-11', 1], ['b09', 'k12', 'AJ65SBT-64AD', '', 3, '2026-09-09', 3]
  ];
  const sal = [
    ['s01', 'k01', 'HG-KR43', '신품', 4, '2026-12-10'], ['s02', 'k01', 'HG-KR43', '신품', -1, '2026-12-15'], ['s03', '', 'HG-KR43', '리퍼', 1, '2026-12-12'],
    ['s04', 'k04', 'MR-J4-20B', '200W', 2, '2026-12-04'], ['s05', '', '케이블', '3m', 4, '2026-12-02'], ['s06', '', '케이블', '5m', 15, '2026-12-09'],
    ['s07', 'k07', 'Q03UDECPU', '', 50, '2024-06-01', true], ['s08', 'k10', 'FX5U-32MT/ES', '', 2, '2026-12-18'], ['s09', 'k11', 'GT2510-VTBA', '', 1, '2026-12-19'],
    ['s10', 'k12', 'AJ65SBT-64AD', '', 3, '2026-12-20'], ['s11', 'k12', 'AJ65SBT-64AD', '', -1, '2026-12-21']
  ];
  await page.evaluate(async ([P, pur, sal]) => {
    const base = `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/`;
    const fs = firebase.firestore();
    const at = () => ({ createdAt: firebase.firestore.FieldValue.serverTimestamp() }); // 화면 목록은 createdAt 순으로 구독한다
    for (const [id, code, name, spec, init, safe] of P) await fs.collection(base + 'products').doc(id).set({ code, name, spec, unit: 'EA', price: 1000, initStock: init, safeStock: safe, memo: '', ...at() });
    for (const [id, productId, item, spec, qty, date, rem, legacy] of pur) await fs.collection(base + 'purchases').doc(id).set({ productId, item, spec, qty, date, unitPrice: 1000, remainingQty: rem, vendor: '시험매입처', ...at(), ...(legacy ? { legacy: true } : {}) });
    for (const [id, productId, item, spec, qty, date, legacy] of sal) await fs.collection(base + 'sales').doc(id).set({ productId, item, spec, qty, date, unitPrice: 2000, buyer: '시험거래처', ...at(), ...(legacy ? { legacy: true } : {}) });
  }, [P, pur, sal]);
  // 진짜 화면 입력으로도 한 건씩 (FIFO 를 타는 경로)
  await addCustomer(page, '유니테크');
  await addSale(page, { buyer: '유니테크', date: '2026-12-22', item: 'MR-J4-10B', qty: 1, price: 400000 });
  await addCustomer(page, '오성');
  await addPurchase(page, { vendor: '오성', date: '2026-12-22', item: 'QJ71C24N-R4', qty: 2, price: 500000 });

  await nav(page, 'stock');
  const rows = page.locator('#stock-list-card table.te-table tbody tr:not(.te-empty):not(.te-total-row)');
  await expect(rows).toHaveCount(P.length);
  const heads = await page.locator('#stock-list-card table.te-table thead th').allInnerTexts();
  const col = (label) => { const i = heads.findIndex((h) => h.trim() === label); expect(i, label + ' 칸').toBeGreaterThanOrEqual(0); return i; };
  const idOfCode = Object.fromEntries(P.map(([id, code]) => [code, id]));
  const screen = {};
  for (const tr of await rows.all()) {
    const td = await tr.locator('td').allInnerTexts();
    screen[idOfCode[td[col('품목코드')].trim()]] = { qty: Number(td[col('현재고')].replace(/,/g, '')), status: td[col('상태')].trim() };
  }
  expect(Object.keys(screen).sort()).toEqual(P.map((x) => x[0]).sort());

  // 커넥터: 화면이 쓰던 자료를 그대로 메모리 저장소에 넣고 get_stock 을 부른다
  const key = 'u/c1';
  const byId = (arr) => Object.fromEntries(arr.map(({ id, ...d }) => [id, d]));
  const store = memoryStore({ products: { [key]: byId(await dump(page, 'products')) }, purchases: { [key]: byId(await dump(page, 'purchases')) }, sales: { [key]: byId(await dump(page, 'sales')) } });
  const who = { safeId: 'u', companies: [{ id: 'c1', name: '테스트상사' }] };
  const conn = {};
  for (const [id, code, name, spec] of P) {
    const r = await callTool(store, who, 'get_stock', { query: code, limit: 50 });
    const hit = r.items.find((x) => x.product_id === id);
    expect(hit, `${code} 를 코드로 찾는다`).toBeTruthy();
    expect([hit.name, hit.spec]).toEqual([name, spec]);
    conn[id] = hit;
  }
  const table = P.map(([id, code, name, spec]) => ({ code, name, spec, screen: screen[id].qty, connector: conn[id].qty, status: screen[id].status, low: conn[id].low_stock, same: screen[id].qty === conn[id].qty }));
  for (const t of table) {
    expect(t.connector, `${t.code} ${t.name} ${t.spec}`).toBe(t.screen);
    expect(t.low, `${t.code} 재고 부족 표시`).toBe(t.status !== '정상');
  }
  // 이름이 같고 규격이 다른 품목은 따로 나온다
  const kr43 = await callTool(store, who, 'get_stock', { query: 'HGKR43' });
  expect(kr43.items.map((x) => [x.spec, x.qty]).sort()).toEqual([['리퍼', screen.k02.qty], ['신품', screen.k01.qty]]);
  // 없는 품목
  const none = await callTool(store, who, 'get_stock', { query: 'NOPE-999' });
  expect(none.items).toEqual([]);
  expect(none.message).toMatch(/없습니다/);
  // 대시보드 재고부족 수 = list_low_stock 수
  const low = await callTool(store, who, 'list_low_stock', { limit: 50 });
  expect(low.total).toBe(table.filter((t) => t.status !== '정상').length);
  if (process.env.STOCK_COMPARE_OUT) fs.writeFileSync(process.env.STOCK_COMPARE_OUT, JSON.stringify(table, null, 1));
});

// ── 발주서 ─────────────────────────────────────────────────────
// 발주서는 장부 밖이다: 저장해도 매입·재고는 그대로이고, 「입고 잡기」로 연 매입을 저장해야 재고가 는다.
// 들어온 만큼만 저장하면 나머지는 발주서에 남는다(나눠 받기).
test('해외 발주서: 영문 양식·외화 소수 단가, 나눠 입고하면 남은 수량이 줄고 다 받으면 입고 완료', async ({ page }) => {
  test.setTimeout(90000);
  await boot(page);
  await addCustomer(page, 'PEAK INDUSTRY LIMITED');
  await addCustomer(page, 'Lanen Electronic');
  await addProduct(page, { name: 'MR-J4', spec: '70B', price: 300000, init: 0 });
  await addProduct(page, { name: '서보모터', spec: 'HG-KR43', price: 200000, init: 0 });
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });
  // 회사 설정의 발주번호 머리글·영문 정보
  await page.evaluate(async () => {
    const { companies, activeCoIdx } = getAuthState();
    Object.assign(companies[activeCoIdx], { poPrefix: 'GS', companyEn: 'TEST TRADING CO.,Ltd', ceoEn: 'Tester Kim', addrEn: '#1, Test-ro, Gumi-si, Republic of Korea' });
  });

  await nav(page, 'order');
  await page.click('#po-add-os-btn');
  await expect(page.locator('#po-kind')).toHaveValue('overseas');
  await expect(page.locator('#po-place')).toHaveValue('#1, Test-ro, Gumi-si, Republic of Korea');
  await page.fill('#po-vendor-name', 'PEAK INDUSTRY LIMITED');
  await page.locator('#po-vendor-name').dispatchEvent('change');
  await page.fill('#po-attn', 'Sue Lau');
  await page.fill('#po-pay', 'T/T IN ADVANCE');
  await page.fill('#po-trade', 'EXW Price');
  await page.fill('#po-ship', 'FEDEX');
  let r = page.locator('#po-items-container .sl-item-row').nth(0);
  await expect(page.locator('#po-items-container .ri-brand')).toHaveCount(0);     // Brand 칸은 없고 품목명 칸을 쓴다
  await fillTxRow(page, 'po', 0, { item: 'MR-J4', qty: 13, price: '191.5' });
  await page.click('#po-add-row-btn');
  await fillTxRow(page, 'po', 1, { item: '서보모터', qty: 10, price: 117 });
  await expect(page.locator('#po-items-container .ri-spec').nth(1)).toHaveValue('HG-KR43');
  await expect(page.locator('#po-doc-totals')).toHaveText('Amount $3,659.50 (USD · 부가세 없음)');
  await page.click('#po-save-btn');
  await expect(page.locator('#po-panel-bg')).toBeHidden();
  await expect(page.locator('#po-detail-receive')).toBeVisible();

  let o = (await dump(page, 'orders'))[0];
  expect(o.docNo).toBe('GS' + today().replace(/-/g, '') + '-01');
  expect([o.kind, o.cur, o.subtotal, o.vat, o.total, o.status]).toEqual(['overseas', 'USD', 3659.5, 0, 3659.5, '']);
  expect(o.items.map((x) => [x.brand, x.item, x.spec, x.qty, x.unitPrice, !!x.productId])).toEqual(
    [['', 'MR-J4', '70B', 13, 191.5, true], ['', '서보모터', 'HG-KR43', 10, 117, true]]);
  expect((await dump(page, 'purchases')).length).toBe(0);     // 장부에는 아무것도 없다
  expect(await stockOf(page, 'MR-J4')).toBe(0);

  // 영문 양식
  await page.click('#po-detail-print');
  expect(await page.evaluate(() => window.__printed)).toBe(1);
  const doc = page.locator('#invoice-print-area .po-doc');
  await expect(doc.locator('h1')).toHaveText('PURCHASE ORDER');
  await expect(doc.locator('.po-to')).toContainText('PEAK INDUSTRY LIMITED');
  await expect(doc.locator('.po-to')).toContainText('Terms of payment : T/T IN ADVANCE');
  await expect(doc.locator('.po-from')).toContainText('TEST TRADING CO.,Ltd');
  await expect(doc.locator('.po-from')).toContainText('Tester Kim');
  await expect(doc.locator('.po-addr')).toHaveText('#1, Test-ro, Gumi-si, Republic of Korea');
  await expect(doc.locator('thead th').nth(1)).toHaveText('Item');
  await expect(doc.locator('tbody tr').nth(0).locator('td').nth(1)).toHaveText('MR-J4');   // 품목명과 규격은 칸을 나눠 찍는다
  await expect(doc.locator('tbody tr').nth(0).locator('td').nth(2)).toHaveText('70B');
  await expect(doc.locator('tbody tr').nth(1)).toContainText('HG-KR43');           // 품목명이 한글이면 규격만 찍힌다
  await expect(doc.locator('tbody tr').nth(1)).not.toContainText('서보모터');
  await expect(doc.locator('.po-total')).toHaveText('$3,659.50');
  await expect(doc.locator('tbody tr')).toHaveCount(20);

  // 1차 입고: 13개 중 5개만, 둘째 줄은 아직 안 들어와서 지운다
  await page.click('#po-detail-receive');
  await expect(page.locator('#pu-panel-title')).toHaveText('발주 → 입고 (' + o.docNo + ')');
  await expect(page.locator('#pu-memo')).toHaveValue('발주 ' + o.docNo);
  await expect(page.locator('#pu-items-container .sl-item-row')).toHaveCount(2);
  await expect(page.locator('#pu-items-container .ri-qty').first()).toHaveValue('13');
  await expect(page.locator('#pu-items-container .ri-price').first()).toHaveValue('0');   // 외화 단가는 원화로 바꾸지 않는다
  await page.locator('#pu-items-container .ri-qty').first().fill('5');
  await page.locator('#pu-items-container .ri-price').first().fill('280000');
  await page.locator('#pu-items-container .ri-del').nth(1).click();
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  await expect.poll(async () => (await dump(page, 'orders'))[0].status).toBe('partial');
  o = (await dump(page, 'orders'))[0];
  expect(o.items.map((x) => x.received)).toEqual([5, 0]);
  expect(o.receipts.length).toBe(1);
  expect(await stockOf(page, 'MR-J4')).toBe(5);
  await nav(page, 'order');
  await expect(page.locator('#po-list-card')).toContainText('일부 입고');
  await expect(page.locator('#po-list-card')).toContainText('5 / 23');

  // 2차 입고: 남은 8개와 10개가 채워져 나온다 → 그대로 저장하면 입고 완료
  await page.locator('#po-list-card .sl-docno-link').first().click();
  await page.click('#po-detail-receive');
  await expect(page.locator('#pu-items-container .ri-qty').nth(0)).toHaveValue('8');
  await expect(page.locator('#pu-items-container .ri-qty').nth(1)).toHaveValue('10');
  await page.locator('#pu-items-container .ri-price').nth(0).fill('280000');
  await page.locator('#pu-items-container .ri-price').nth(1).fill('170000');
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  await expect.poll(async () => (await dump(page, 'orders'))[0].status).toBe('done');
  expect(await stockOf(page, 'MR-J4')).toBe(13);
  expect(await stockOf(page, '서보모터')).toBe(10);
  await nav(page, 'order');
  await page.locator('#po-list-card .sl-docno-link').first().click();
  await expect(page.locator('#po-detail-receive')).toBeDisabled();

  // 입고 기록 빼기 — 발주서만 되돌아가고 매입 전표는 그대로
  await page.locator('#po-detail-panel button[data-undo]').nth(1).click();
  await expect.poll(async () => (await dump(page, 'orders'))[0].status).toBe('partial');
  expect((await dump(page, 'orders'))[0].items.map((x) => x.received)).toEqual([5, 0]);
  expect((await dump(page, 'purchases')).length).toBe(3);

  // 다른 공급업체로 새 발주: 그 업체 단가는 없고, 다른 곳 단가가 안내에 보인다. 번호는 -02
  await page.click('#po-add-os-btn');
  await page.fill('#po-vendor-name', 'Lanen Electronic');
  await page.locator('#po-vendor-name').dispatchEvent('change');
  await expect(page.locator('#po-pay')).toHaveValue('T/T IN ADVANCE');             // 조건은 지난 해외 발주서 것
  await fillTxRow(page, 'po', 0, { item: 'MR-J4', qty: 2 });
  await expect(page.locator('#po-items-container .ri-hint').first()).toContainText('다른 곳: PEAK INDUSTRY LIMITED $191.50');
  await expect(page.locator('#po-items-container .ri-item').first()).toHaveValue('MR-J4');
  await page.locator('#po-items-container .ri-price').first().fill('300');
  await page.click('#po-save-btn');
  await expect(page.locator('#po-panel-bg')).toBeHidden();
  expect((await dump(page, 'orders')).map((x) => x.docNo).sort()).toEqual([o.docNo, o.docNo.replace(/-01$/, '-02')]);

  // 같은 업체로 다시: 지난 단가가 채워지고, 지난 발주 불러오기 단추가 나온다
  await page.click('#po-add-os-btn');
  await page.fill('#po-vendor-name', 'PEAK INDUSTRY LIMITED');
  await page.locator('#po-vendor-name').dispatchEvent('change');
  await expect(page.locator('#po-attn')).toHaveValue('Sue Lau');
  await fillTxRow(page, 'po', 0, { item: 'MR-J4', qty: 1 });
  await expect(page.locator('#po-items-container .ri-price').first()).toHaveValue('191.50');
  await page.locator('#po-prev button[data-load]').first().click();
  await expect(page.locator('#po-items-container .sl-item-row')).toHaveCount(2);
  await expect(page.locator('#po-items-container .ri-qty').first()).toHaveValue('13');
});

test('국내 발주서: 한글 양식·원화·부가세, 입고 잡으면 발주 단가 그대로 매입이 된다', async ({ page }) => {
  test.setTimeout(60000);
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'HG-KR43', spec: '리퍼', price: 200000, init: 1 });
  await page.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });

  await nav(page, 'order');
  await page.click('#po-add-btn');
  await expect(page.locator('#po-kind')).toHaveValue('domestic');
  await expect(page.locator('#po-trade')).toBeHidden();
  await page.fill('#po-vendor-name', '유니테크');
  await page.locator('#po-vendor-name').dispatchEvent('change');
  await fillTxRow(page, 'po', 0, { item: 'HG-KR43', qty: 4 });
  await expect(page.locator('#po-items-container .ri-price').first()).toHaveValue('200,000');   // 기준단가
  await expect(page.locator('#po-doc-totals')).toHaveText('공급가액 800,000 + 부가세(10%) 80,000 = 합계 880,000');
  await page.fill('#po-due', '2주 이내');
  await page.click('#po-save-btn');
  await expect(page.locator('#po-panel-bg')).toBeHidden();
  const o = (await dump(page, 'orders'))[0];
  expect(o.docNo).toBe('PO' + today().replace(/-/g, '') + '-01');   // 머리글을 안 정했으면 PO
  expect([o.kind, o.cur, o.subtotal, o.vat, o.total]).toEqual(['domestic', 'KRW', 800000, 80000, 880000]);
  expect(await stockOf(page, 'HG-KR43')).toBe(1);

  await page.click('#po-detail-print');
  const doc = page.locator('#invoice-print-area .po-dm-doc');
  await expect(doc.locator('h1')).toHaveText('발주서');
  await expect(doc.locator('.qt-kor')).toHaveText('일금 팔십만 원정');
  await expect(doc.locator('.qt-boxes')).toContainText('2주 이내');
  await expect(doc.locator('tfoot')).toContainText('880,000');

  await page.click('#po-detail-receive');
  await expect(page.locator('#pu-items-container .ri-price').first()).toHaveValue('200,000');
  await page.click('#pu-save-btn');
  await expect(page.locator('#pu-panel-bg')).toBeHidden();
  await expect.poll(async () => (await dump(page, 'orders'))[0].status).toBe('done');
  expect(await stockOf(page, 'HG-KR43')).toBe(5);
  const pu = await dump(page, 'purchases');
  expect(pu.map((x) => [x.qty, x.unitPrice, x.memo])).toContainEqual([4, 200000, '발주 ' + o.docNo]);

  // 입고를 잡은 수량보다 적게는 못 고친다
  await nav(page, 'order');
  await page.locator('#po-list-card button[data-act="edit"]').first().click();
  await page.locator('#po-items-container .ri-qty').first().fill('3');
  await page.click('#po-save-btn');
  await expect(page.locator('#po-panel-bg')).toBeVisible();
  expect((await dump(page, 'orders'))[0].items[0].qty).toBe(4);
});

// ── 메뉴 위치 (왼쪽 / 위쪽) ────────────────────────────────────
test('메뉴 위치: 설정에서 위쪽으로 바꾸면 한 줄 메뉴가 되고 계정에 저장되며, 좁으면 더보기로 접히고, 휴대폰 폭에는 적용되지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 800 });
  await boot(page);
  const side = page.locator('#ls-sidebar');
  const leftW = (await page.locator('#ls-content').boundingBox()).width;
  await expect(page.locator('#ls-app')).not.toHaveClass(/ls-nav-top/);

  await nav(page, 'settings');
  await page.locator('#st-nav-pos .st-nav-opt').nth(1).click();
  await expect(page.locator('#ls-app')).toHaveClass(/ls-nav-top/);
  const box = await side.boundingBox();
  expect(box.width).toBeGreaterThan(1400);                 // 메뉴가 화면 위쪽 한 줄
  expect(box.height).toBeLessThan(70);
  expect((await page.locator('#ls-content').boundingBox()).width).toBeGreaterThan(leftW + 200);   // 본문이 넓어진다
  await expect(page.locator('.ls-main > .ls-topbar')).toBeHidden();
  await expect(side.locator('#ls-company-tabs')).toBeVisible();     // 회사 배지·동기화 표시는 메뉴 줄로 옮겨 온다
  await expect(side.locator('#ls-sync-label')).toBeVisible();
  await expect(page.locator('#ls-menu-more-wrap')).toBeHidden();    // 넓으면 다 보인다
  expect((await page.evaluate(() => window.__mockFb.dump('users')))[0].navPos).toBe('top');

  // 메뉴는 그대로 눌린다
  await nav(page, 'order');
  await expect(page.locator('#po-add-btn')).toBeVisible();
  await page.click('#eu-new-btn');
  await expect(page.locator('#eu-new-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.click('#ls-page-title', { force: true }).catch(() => {});

  // 좁은 창: 넘치는 메뉴는 「더보기」 안으로
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator('#ls-menu-more-wrap')).toBeVisible();
  const overCount = await page.locator('#ls-menu .ls-menu-item.ls-menu-over').count();
  expect(overCount).toBeGreaterThan(0);
  await expect(page.locator('#ls-menu-more-pop button')).toHaveCount(0 + overCount, { timeout: 2000 }).catch(() => {});
  await page.click('#ls-menu-more');
  await page.locator('#ls-menu-more-pop button', { hasText: '설정' }).click();
  await expect(page.locator('#panel-settings')).toHaveClass(/active/);
  await expect(page.locator('#ls-menu-more')).toHaveClass(/active/);
  expect((await side.boundingBox()).height).toBeLessThan(70);       // 두 줄로 넘치지 않는다

  // 휴대폰 폭에는 적용되지 않는다(☰ 방식 그대로), 다시 넓히면 위쪽으로 돌아온다
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator('#ls-app')).not.toHaveClass(/ls-nav-top/);
  await expect(page.locator('#ls-mobile-fab')).toBeVisible();
  await page.setViewportSize({ width: 1500, height: 800 });
  await expect(page.locator('#ls-app')).toHaveClass(/ls-nav-top/);

  // 왼쪽으로 되돌리기
  await nav(page, 'settings');
  await page.locator('#st-nav-pos .st-nav-opt').nth(0).click();
  await expect(page.locator('#ls-app')).not.toHaveClass(/ls-nav-top/);
  await expect(page.locator('.ls-main > .ls-topbar')).toBeVisible();
  await expect(page.locator('.ls-main > .ls-topbar #ls-sync-label')).toBeVisible();
  await expect.poll(async () => (await side.boundingBox()).width).toBeLessThan(300);   // 폭이 줄어드는 움직임(0.15초)이 끝난 뒤
  expect((await page.evaluate(() => window.__mockFb.dump('users')))[0].navPos).toBe('left');
});

// ── 판매(서비스 운영): 고객 계정 · 첫 로그인 · 이용 조건 · 자료 내려받기 ──
test('고객 계정: 운영자가 만들면 내 로그인은 그대로이고, 고객은 첫 로그인 때 비밀번호를 바꾸고 동의해야 쓸 수 있다', async ({ page }) => {
  test.setTimeout(60000);
  const dialogs = await boot(page);
  await nav(page, 'settings');
  await expect(page.locator('#sv-op-card')).toBeHidden();          // 보통 계정에는 운영자 화면이 없다
  await expect(page.locator('#sv-support-card')).toContainText('gst0210@hotmail.com');
  await page.click('#sv-open-terms');
  await expect(page.locator('#sv-doc-body')).toContainText('월 30,000원(부가세 별도)');
  await expect(page.locator('#sv-doc-body')).toContainText('고객이 넣은 자료는 고객의 것입니다');
  await page.click('#sv-doc-close');
  await page.click('#sv-open-privacy');
  await expect(page.locator('#sv-doc-body')).toContainText('단가와 원가는 보내지 않습니다');
  await page.click('#sv-doc-close');

  // 운영자로 켜기
  await page.evaluate(async () => { await saveSvcState({ operator: true }); ServiceModule.onLogin(); });
  await expect(page.locator('#sv-op-card')).toBeVisible();
  const tmpPw = await page.inputValue('#sv-new-pw');
  expect(tmpPw).toMatch(/^[a-z]{4}-[2-9]{4}-[a-z]{2}$/);                 // 헷갈리는 글자 없는 임시 비밀번호가 미리 들어 있다
  await page.fill('#sv-new-id', 'peak01');
  await page.fill('#sv-new-co', '피크상사');
  await page.fill('#sv-new-memo', '김과장 010');
  await page.click('#sv-create');
  await expect(page.locator('#sv-created'), dialogs.join(' | ')).toContainText('피크상사 계정을 만들었습니다');
  await expect(page.locator('#sv-note')).toContainText('아이디: peak01');
  await expect(page.locator('#sv-note')).toContainText('임시 비밀번호: ' + tmpPw);
  await expect(page.locator('#sv-note')).toContainText('월 30,000원 (부가세 별도)');
  await expect(page.locator('#sv-cust-list')).toContainText('고객 계정 1곳 · 쓰는 중 1곳 · 월 요금 합계 30,000원');
  // 내 로그인은 그대로 (운영자 그대로, 두 번째 앱은 지워짐)
  expect(await page.evaluate(() => getAuthState().currentUser.id)).toBe('tester');
  expect(await page.evaluate(() => [window.__mockFb.secondaryCreates, window.__mockFb.secondaryDeleted])).toEqual([1, 1]);
  const users = await page.evaluate(() => window.__mockFb.dump('users'));
  const cust = users.find((u) => u.displayId === 'peak01');
  expect([cust.mustChangePw, cust.companies.length, cust.companies[0].company]).toEqual([true, 1, '피크상사']);
  expect(users.find((u) => u.displayId === 'tester').svcCustomers.map((c) => [c.username, c.company, c.fee, c.status])).toEqual([['peak01', '피크상사', 30000, 'active']]);

  // 같은 아이디로는 또 못 만든다
  await page.fill('#sv-new-id', 'peak01');
  await page.fill('#sv-new-co', '또');
  await page.click('#sv-create');
  expect((await page.evaluate(() => window.__mockFb.dump('users'))).length).toBe(2);

  // 해지 표시
  await page.locator('#sv-cust-list button[data-sv="stop"]').click();
  await expect(page.locator('#sv-cust-list')).toContainText('쓰는 중 0곳 · 월 요금 합계 0원');

  // 고객이 임시 비밀번호로 처음 들어온다
  await page.click('#ls-logout-btn');
  await expect(page.locator('#ls-login')).toBeVisible();
  await expect(page.locator('#sv-login-links')).toContainText('이용 조건');
  await page.fill('#ls-login-id', 'peak01');
  await page.fill('#ls-login-pw', tmpPw);
  await page.click('#ls-login-btn');
  await expect(page.locator('#sv-first-bg')).toBeVisible();
  await expect(page.locator('#sv-op-card')).toBeHidden();          // 고객에게는 운영자 화면이 없다
  await page.fill('#sv-first-pw', 'short');
  await page.fill('#sv-first-pw2', 'short');
  await page.click('#sv-first-save');
  await expect(page.locator('#sv-first-err')).toContainText('8자 이상');
  await page.fill('#sv-first-pw', 'newpass-2026');
  await page.fill('#sv-first-pw2', 'newpass-2027');
  await page.click('#sv-first-save');
  await expect(page.locator('#sv-first-err')).toContainText('서로 다릅니다');
  await page.fill('#sv-first-pw2', 'newpass-2026');
  await page.click('#sv-first-save');
  await expect(page.locator('#sv-first-err')).toContainText('동의해 주세요');
  await page.check('#sv-first-agree');
  await page.click('#sv-first-save');
  await expect(page.locator('#sv-first-bg')).toHaveCount(0);
  const after = (await page.evaluate(() => window.__mockFb.dump('users'))).find((u) => u.displayId === 'peak01');
  expect(after.mustChangePw).toBe(false);
  expect(after.agreedAt).toContain('v2026-12-24');
  expect(await page.evaluate(() => window.__mockFb.pwChanges)).toBe(1);

  // 고객은 자기 빈 장부만 본다. 다시 들어오면 창이 뜨지 않고, 임시 비밀번호는 더 안 된다
  await nav(page, 'customers');
  await expect(page.locator('#ls-company-tabs')).toContainText('피크상사');
  await page.click('#ls-logout-btn');
  await page.fill('#ls-login-id', 'peak01');
  await page.fill('#ls-login-pw', tmpPw);
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-login-err')).not.toHaveText('');
  await page.fill('#ls-login-pw', 'newpass-2026');
  await page.click('#ls-login-btn');
  await expect(page.locator('#ls-app')).toBeVisible();
  await expect(page.locator('#sv-first-bg')).toHaveCount(0);
});

test('내 자료 한 번에 내려받기: 거래처·품목·매출·매입·견적서·발주서가 시트 6장으로 나온다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'HG-KR43', spec: '리퍼', price: 200000, init: 5 });
  await addSale(page, { buyer: '유니테크', date: today(), item: 'HG-KR43', qty: 2, price: 250000 });
  const sheets = await page.evaluate(() => ServiceModule.exportSheets());
  expect(Object.keys(sheets)).toEqual(['거래처', '품목', '매출', '매입', '견적서', '발주서']);
  expect(sheets['거래처'][0]['회사명']).toBe('유니테크');
  expect([sheets['품목'][0]['품목명'], sheets['품목'][0]['초기재고']]).toEqual(['HG-KR43', 5]);
  expect([sheets['매출'][0]['수량'], sheets['매출'][0]['합계']]).toEqual([2, 550000]);
  await nav(page, 'settings');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#sv-export-xlsx')]);
  expect(dl.suggestedFilename()).toBe(`iERP_전체자료_테스트상사_${today()}.xlsx`);
});

test('비밀번호 보기: 눈 모양을 누르면 글자가 보이고, 로그인하면 다시 가려진다', async ({ page }) => {
  await boot(page);
  await page.click('#ls-logout-btn');
  await expect(page.locator('#ls-login')).toBeVisible();
  const pw = page.locator('#ls-login-pw');
  const eye = page.locator('.pw-eye-wrap:has(#ls-login-pw) .pw-eye');
  await page.fill('#ls-login-id', 'tester');
  await pw.fill('secret123');
  await expect(pw).toHaveAttribute('type', 'password');
  await eye.click();
  await expect(pw).toHaveAttribute('type', 'text');
  await expect(eye).toHaveAttribute('aria-label', '비밀번호 가리기');
  expect(await pw.inputValue()).toBe('secret123');                  // 눌러도 넣은 글자는 그대로
  await eye.click();
  await expect(pw).toHaveAttribute('type', 'password');
  await eye.click();
  await page.click('#ls-login-btn');                                // 보이는 채로 로그인해도
  await expect(page.locator('#ls-app')).toBeVisible();
  await expect(pw).toHaveAttribute('type', 'password');             // 다시 가려진다
  await nav(page, 'settings');
  await page.fill('#st-newpw', 'abcdef12');
  await page.locator('.pw-eye-wrap:has(#st-newpw) .pw-eye').click();
  await expect(page.locator('#st-newpw')).toHaveAttribute('type', 'text');
});

// ── 직원 계정 · 권한 · 수정 기록 (staff.js, firestore.rules) ──
async function loginAs(page, id, pw) {
  await page.fill('#ls-login-id', id);
  await page.fill('#ls-login-pw', pw);
  await page.click('#ls-login-btn');
}
async function firstLogin(page, newPw) {
  await expect(page.locator('#sv-first-bg')).toBeVisible();
  await page.fill('#sv-first-pw', newPw);
  await page.fill('#sv-first-pw2', newPw);
  await page.check('#sv-first-agree');
  await page.click('#sv-first-save');
  // 창이 닫히거나 오류 문구가 뜰 때까지 기다린다 — 오류면 그 문구가 실패 이유로 보이게
  const err = await page.waitForFunction(() => {
    if (!document.getElementById('sv-first-bg')) return 'closed';
    return document.getElementById('sv-first-err').textContent || false;
  }, null, { timeout: 15000 });
  expect(await err.jsonValue()).toBe('closed');
}
async function makeStaff(page, { id, name, role, preset, canDelete }) {
  const pw = await page.inputValue('#sf-new-pw');
  await page.fill('#sf-new-id', id);
  await page.fill('#sf-new-name', name);
  await page.selectOption('#sf-new-role', role);
  await page.selectOption('#sf-new-preset', preset || 'all');
  await page.setChecked('#sf-new-candelete', !!canDelete);
  await page.click('#sf-create');
  await expect(page.locator('#sf-note')).toContainText('아이디: ' + id);
  await expect(page.locator('#sf-note')).toContainText('임시 비밀번호: ' + pw);
  return pw;
}
// 화면을 거치지 않고 서버(규칙)에 바로 써 본다 — 화면이 막아 주지 않아도 막히는지 보려고
const rawWrite = (page, path, id, data) => page.evaluate(async ([p, i, d]) => {
  try { await firebase.firestore().collection(p).doc(i).set(d); return 'ok'; } catch (e) { return e.code; }
}, [path, id, data]);
const rawList = (page, path) => page.evaluate(async (p) => {
  try { return (await firebase.firestore().collection(p).get()).size; } catch (e) { return e.code; }
}, path);

test('직원 계정: 담당자는 같은 장부를 쓰고 기록이 남으며, 보기 전용·사용 중지·다른 회사는 서버에서 막힌다', async ({ page }) => {
  test.setTimeout(120000);
  const dialogs = await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: 'MR-J4', spec: '70B', price: 300000, init: 10 });
  await addSale(page, { buyer: '유니테크', date: today(), item: 'MR-J4', qty: 1, price: 350000 });
  const ownerId = await page.evaluate(() => getAuthState().currentUser.safeId);
  const coId = await page.evaluate(() => curCompanyId());
  const base = `users/${ownerId}/companies/${coId}`;

  // 기본 요금제에는 직원 기능이 없다 → 요금제를 바꾸면 열린다
  await nav(page, 'settings');
  await expect(page.locator('#sf-locked')).toContainText('월 50,000원 요금제');
  await expect(page.locator('#sf-body')).toBeHidden();
  await page.evaluate(async () => { await saveSvcState({ staffMax: 2 }); StaffModule.onLogin(); });
  await expect(page.locator('#sf-body')).toBeVisible();

  const kimPw = await makeStaff(page, { id: 'kim', name: '김담당', role: 'editor', preset: 'sales', canDelete: false });
  const leePw = await makeStaff(page, { id: 'lee', name: '이조회', role: 'viewer' });
  await expect(page.locator('#sf-count')).toHaveText('(쓰는 중 2명 / 2명까지)');
  expect(await page.evaluate(() => getAuthState().currentUser.id)).toBe('tester');     // 내 로그인은 그대로
  // 요금제 인원을 넘겨서는 못 만든다
  await page.fill('#sf-new-id', 'park'); await page.fill('#sf-new-name', '박');
  await page.click('#sf-create');
  expect(dialogs.some((d) => d.includes('직원은 2명까지'))).toBe(true);
  const staffDocs = await page.evaluate((p) => window.__mockFb.dump(p), `users/${ownerId}/staff`);
  expect(staffDocs.map((s) => [s.username, s.role, s.menus.join(' '), s.hideValue, s.canDelete, s.active]).sort()).toEqual(
    [['kim', 'editor', 'sales quote stock customers products', true, false, true],
      ['lee', 'viewer', 'sales purchase quote order stock customers products dashboard daily', false, false, true]]);
  const kimDoc = (await page.evaluate(() => window.__mockFb.dump('users'))).find((u) => u.displayId === 'kim');
  expect([kimDoc.memberOf, kimDoc.mustChangePw, kimDoc.companies]).toEqual([ownerId, true, undefined]);

  // ── 담당자(원가 가림, 삭제 불가) ──
  await page.click('#ls-logout-btn');
  await loginAs(page, 'kim', kimPw);
  await firstLogin(page, 'kim-pass-2026');
  await expect(page.locator('#ls-company-tabs')).toContainText('테스트상사');            // 대표의 회사를 본다
  await expect(page.locator('.ls-menu-item[data-panel="sales"]')).toHaveClass(/active/);  // 대시보드 대신 매출에서 시작
  for (const m of ['purchase', 'order', 'dashboard', 'daily', 'dataimport']) await expect(page.locator(`.ls-menu-item[data-panel="${m}"]`)).toBeHidden();
  await expect(page.locator('#panel-sales')).toContainText('유니테크');    // 대표가 넣은 매출이 보인다
  await addSale(page, { buyer: '유니테크', date: today(), item: 'MR-J4', qty: 2, price: 360000 });
  const sales = await page.evaluate((p) => window.__mockFb.dump(p), base + '/sales');
  expect(sales.map((s) => [s.qty, s.uBy]).sort()).toEqual([[1, 'tester'], [2, '김담당']]);
  await nav(page, 'stock');
  await expect(page.locator('#panel-stock')).toContainText('MR-J4');
  await expect(page.locator('#stock-kpis')).not.toContainText('재고금액');
  await nav(page, 'customers');
  await expect(page.locator('#panel-customers button[data-act="del"]').first()).toBeHidden();
  expect(await page.evaluate(() => Perm.guardDelete())).toBe(false);
  expect(dialogs.some((d) => d.includes('삭제 권한이 없습니다'))).toBe(true);
  await nav(page, 'settings');
  await expect(page.locator('#sf-card')).toBeHidden();
  await expect(page.locator('#sf-log-card')).toBeHidden();
  await expect(page.locator('#st-company-list')).toBeHidden();
  await expect(page.locator('#st-newpw')).toBeVisible();                                  // 자기 비밀번호는 바꿀 수 있다
  // 서버: 담당자도 직원 명단·대표 계정·도장은 못 고치고, 기록은 못 지운다
  expect(await rawWrite(page, `users/${ownerId}/staff`, 'kim@x', { role: 'editor', active: true })).toBe('permission-denied');
  expect(await rawWrite(page, 'users', ownerId, { companies: [] })).toBe('permission-denied');
  expect(await rawWrite(page, base + '/meta', 'stamp', { dataUrl: 'x' })).toBe('permission-denied');
  expect(await rawList(page, `users/${ownerId}/staff`)).toBe('permission-denied');
  const logs1 = await page.evaluate((p) => window.__mockFb.dump(p), base + '/logs');
  const kimLog = logs1.find((l) => l.by === '김담당');
  expect([kimLog.kind, kimLog.action, kimLog.party, kimLog.total]).toEqual(['매출', '등록', '유니테크', 792000]);
  expect(await page.evaluate(async ([p, i]) => { try { await firebase.firestore().collection(p).doc(i).delete(); return 'ok'; } catch (e) { return e.code; } },
    [base + '/logs', kimLog.id])).toBe('permission-denied');

  // ── 보기 전용 ──
  await page.click('#ls-logout-btn');
  await loginAs(page, 'lee', leePw);
  await firstLogin(page, 'lee-pass-2026');
  await nav(page, 'sales');
  await expect(page.locator('#panel-sales')).toContainText('유니테크');
  await expect(page.locator('#sl-add-btn')).toBeHidden();
  await expect(page.locator('.ls-menu-item[data-panel="purchase"]')).toBeVisible();        // 원가를 가리지 않은 직원은 매입도 본다
  expect(await page.evaluate(async (p) => { try { await setDoc(p, 'x1', { name: 'x' }); return 'ok'; } catch (e) { return e.message; } },
    base + '/customers')).toBe('보기 전용 계정이라 저장할 수 없습니다');
  expect(await rawWrite(page, base + '/customers', 'x1', { name: 'x' })).toBe('permission-denied');   // 화면을 건너뛰어도 서버가 막는다
  expect(await rawWrite(page, base + '/logs', 'x1', { by: '가짜' })).toBe('permission-denied');

  // ── 대표: 기록 보기, 사용 중지 ──
  await page.click('#ls-logout-btn');
  await loginAs(page, 'tester', 'secret123');
  await expect(page.locator('#ls-app')).toBeVisible();
  await nav(page, 'settings');
  await page.click('#sf-log-load');
  await expect(page.locator('#sf-log-list tbody tr').first()).toContainText('김담당');     // 새것부터
  await expect(page.locator('#sf-log-list')).toContainText('792,000');
  await page.selectOption('#sf-log-who', 'tester');
  await expect(page.locator('#sf-log-list')).not.toContainText('김담당');
  await expect(page.locator('#sf-log-list')).toContainText('거래처');
  await page.locator('#sf-list tr[data-id] >> text=김담당').first().waitFor();
  await page.locator('#sf-list tr', { hasText: '김담당' }).locator('button[data-sf="stop"]').click();
  await expect(page.locator('#sf-list tr', { hasText: '김담당' })).toContainText('중지');
  await expect(page.locator('#sf-count')).toHaveText('(쓰는 중 1명 / 2명까지)');
  // 대표가 지우면 지운 내용이 기록에 남는다
  await nav(page, 'customers');
  await addCustomer(page, '지울거래처');
  await page.locator('#panel-customers tr', { hasText: '지울거래처' }).locator('button[data-act="del"]').click();
  await expect(page.locator('#panel-customers')).not.toContainText('지울거래처');
  const logs2 = await page.evaluate((p) => window.__mockFb.dump(p), base + '/logs');
  expect(logs2.filter((l) => l.action === '삭제').map((l) => [l.kind, l.party, l.by, l.snap[0].item])).toEqual([['거래처', '지울거래처', 'tester', '지울거래처']]);

  await page.click('#ls-logout-btn');
  await loginAs(page, 'kim', 'kim-pass-2026');
  await expect(page.locator('#ls-login-err')).toContainText('사용이 중지된 계정입니다');
  await expect(page.locator('#ls-login')).toBeVisible();
  expect(await rawList(page, base + '/sales')).toBe('permission-denied');                  // 로그인 화면을 건너뛰어도 못 읽는다

  // ── 다른 회사 사람 ──
  await page.evaluate(async () => { await doRegister({ username: 'other', password: 'secret123', company: '남의회사' }); });
  expect(await rawList(page, base + '/sales')).toBe('permission-denied');
  expect(await rawWrite(page, base + '/sales', 'x', { qty: 1 })).toBe('permission-denied');
  expect(await rawWrite(page, `users/${ownerId}/staff`, 'whoever@ierp.local', { role: 'editor', active: true })).toBe('permission-denied'); // 남의 회사 직원으로 자기를 넣을 수 없다
});

test('직원별 메뉴: 업무별 묶음으로 만들고 고칠 수 있으며, 안 보이는 화면은 단축키로도 못 들어간다. 옛 직원(원가 가리기)은 그대로 옮겨진다', async ({ page }) => {
  test.setTimeout(90000);
  await boot(page);
  await addProduct(page, { name: 'MR-J4', spec: '70B', price: 300000, init: 10 });
  const ownerId = await page.evaluate(() => getAuthState().currentUser.safeId);
  await nav(page, 'settings');
  await page.evaluate(async () => { await saveSvcState({ staffMax: 5 }); StaffModule.onLogin(); });

  // 묶음을 고르면 체크가 바뀌고, 체크를 고치면 「직접 고르기」가 된다
  await page.selectOption('#sf-new-preset', 'buy');
  const checked = () => page.$$eval('#sf-new-menus input[data-menu]:checked', (els) => els.map((e) => e.getAttribute('data-menu')).join(' '));
  expect(await checked()).toBe('purchase order stock customers products');
  await page.uncheck('#sf-new-menus input[data-menu="order"]');
  await expect(page.locator('#sf-new-preset')).toHaveValue('custom');
  const buyPw = await makeStaffKeep(page, { id: 'buy1', name: '구매담당' });
  const acctPw = await (async () => { await page.selectOption('#sf-new-preset', 'acct'); return makeStaffKeep(page, { id: 'acct1', name: '경리' }); })();
  const staff = await page.evaluate((p) => window.__mockFb.dump(p), `users/${ownerId}/staff`);
  expect(staff.map((s) => [s.username, s.menus.join(' '), s.hideValue]).sort()).toEqual([
    ['acct1', 'sales purchase customers dashboard daily', false], ['buy1', 'purchase stock customers products', false]]);

  // 대표가 표에서 메뉴를 고친다: 구매담당에게 발주서를 다시 주고 재고금액은 가린다
  const row = page.locator('#sf-list tr.sf-menu-row').nth(0);
  await row.locator('input[data-menu="order"]').check();
  await expect.poll(async () => (await page.evaluate((p) => window.__mockFb.dump(p), `users/${ownerId}/staff`)).find((s) => s.username === 'buy1').menus.join(' '))
    .toBe('purchase order stock customers products');
  await page.locator('#sf-list tr.sf-menu-row').nth(0).locator('input[data-hidevalue]').check();
  await expect.poll(async () => (await page.evaluate((p) => window.__mockFb.dump(p), `users/${ownerId}/staff`)).find((s) => s.username === 'buy1').hideValue).toBe(true);

  // 구매담당: 매입에서 시작하고, 매출·견적·대시보드는 없다
  await page.click('#ls-logout-btn');
  await loginAs(page, 'buy1', buyPw);
  await firstLogin(page, 'buy-pass-2026');
  await expect(page.locator('.ls-menu-item[data-panel="purchase"]')).toHaveClass(/active/);
  const visible = () => page.$$eval('.ls-menu-item', (els) => els.filter((e) => e.offsetParent !== null).map((e) => e.getAttribute('data-panel')).join(' '));
  expect(await visible()).toBe('purchase order stock customers products settings');
  await page.keyboard.press('Alt+1');                                                   // 새 매출 단축키
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  await expect(page.locator('.ls-menu-item[data-panel="purchase"]')).toHaveClass(/active/);
  await page.evaluate(() => LayoutShell.navigate('dashboard'));
  await expect(page.locator('#panel-dashboard')).not.toHaveClass(/active/);
  await page.click('#eu-new-btn');
  await expect(page.locator('#eu-new-menu [data-new="sale"]')).toBeHidden();
  await expect(page.locator('#eu-new-menu [data-new="purchase"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await nav(page, 'stock');
  await expect(page.locator('#stock-kpis')).not.toContainText('재고금액');

  // 경리: 대시보드에서 시작(볼 수 있으니 그대로), 재고·견적·발주·품목은 없다
  await page.click('#ls-logout-btn');
  await loginAs(page, 'acct1', acctPw);
  await firstLogin(page, 'acct-pass-2026');
  expect(await visible()).toBe('dashboard daily sales purchase customers settings');
  await expect(page.locator('.ls-menu-item[data-panel="dashboard"]')).toHaveClass(/active/); // 앞사람이 보던 재고 화면이 남아 있지 않다
  await expect(page.locator('#panel-stock')).not.toHaveClass(/active/);

  // 대표로 돌아오면 가린 것이 남지 않는다
  await page.click('#ls-logout-btn');
  await loginAs(page, 'tester', 'secret123');
  await expect(page.locator('#ls-app')).toBeVisible();
  expect(await visible()).toBe('dashboard daily sales purchase quote order stock customers products dataimport settings');

  // 옛 직원 줄(menus 없이 hideCost 만): 예전과 똑같이 보인다
  expect(await page.evaluate(() => [Perm.menusOf({ hideCost: true }).join(' '), Perm.hideValueOf({ hideCost: true }), Perm.menusOf({}).length, Perm.hideValueOf({})]))
    .toEqual(['sales quote stock customers products', true, 9, false]);
});
// 지금 골라 둔 메뉴 체크를 그대로 두고 직원을 만든다
async function makeStaffKeep(page, { id, name }) {
  const pw = await page.inputValue('#sf-new-pw');
  await page.fill('#sf-new-id', id);
  await page.fill('#sf-new-name', name);
  await page.click('#sf-create');
  await expect(page.locator('#sf-note')).toContainText('아이디: ' + id);
  return pw;
}

test('할인 단추: 적은 금액만큼 합계가 줄고, 재고·전표번호는 그대로이며, 다시 열어 고칠 수 있다', async ({ page }) => {
  const dialogs = await boot(page);
  await addCustomer(page, '고객B');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 1000, init: 10 });
  await addProduct(page, { name: '할인', spec: '', price: 500, init: 7 }); // 같은 이름의 품목이 있어도 연결하지 않는다
  await nav(page, 'sales');
  await page.click('#sl-add-btn');
  await page.fill('#sl-buyer-name', '고객B');
  await fillTxRow(page, 'sl', 0, { item: '센서 (S-100)', qty: 2, price: 50000 });
  await page.click('#sl-add-disc-btn');
  const disc = page.locator('.sl-item-discount');
  // 금액 없이 저장하면 막는다
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeVisible();
  expect(await dump(page, 'sales')).toHaveLength(0);
  await disc.locator('.ri-price').fill('10000');
  await expect(page.locator('#sl-doc-totals')).toContainText('공급가액 90,909 + 부가세(10%) 9,091 = 합계 100,000');
  if (process.env.SHOT) { await page.screenshot({ path: process.env.SHOT + '_pc.png' }); await page.setViewportSize({ width: 390, height: 844 }); await disc.scrollIntoViewIfNeeded(); await page.screenshot({ path: process.env.SHOT + '_m.png' }); await page.setViewportSize({ width: 1280, height: 720 }); }
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  let rows = await dump(page, 'sales');
  let d = rows.find((r) => r.isDiscount);
  expect(d).toMatchObject({ qty: -1, unitPrice: 9091, subtotal: -9091, vat: -909, total: -10000, productId: '', isReturn: false, discountAmt: 10000, discountIncl: true });
  expect(d.docNo).toMatch(/^S/);
  expect(d.costOfGoods).toBeUndefined();
  expect(new Set(rows.map((r) => r.docNo)).size).toBe(1);

  // 다시 열면 적었던 금액 그대로, 별도로 바꾸면 공급가액에서 10,000
  await page.locator('#sl-list-card button[data-act="edit"]').first().click();
  await expect(disc.locator('.ri-price')).toHaveValue('10,000');
  await disc.locator('.ri-disc-mode').selectOption('excl');
  await expect(page.locator('#sl-doc-totals')).toContainText('공급가액 90,000 + 부가세(10%) 9,000 = 합계 99,000');
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  rows = await dump(page, 'sales');
  expect(rows).toHaveLength(2);
  d = rows.find((r) => r.isDiscount);
  expect(d).toMatchObject({ subtotal: -10000, vat: -1000, total: -11000, discountIncl: false });

  // 모든 금액에서 「부가세 포함」 할인이 1원도 어긋나지 않는다
  await page.click('#sl-add-btn');
  await page.click('#sl-add-disc-btn');
  for (const a of ['1', '333', '9999', '12345', '1000007']) {
    await disc.locator('.ri-price').fill(a);
    await expect(page.locator('#sl-doc-totals')).toContainText('= 합계 -' + Number(a).toLocaleString());
  }
});

test('견적서 할인: 견적서에 할인 줄로 찍히고, 매출로 넘겨도 합계가 1원도 다르지 않다', async ({ page }) => {
  await boot(page);
  await addCustomer(page, '유니테크');
  await addProduct(page, { name: '센서', spec: 'S-100', price: 50000, init: 5 });
  await page.evaluate(() => { window.print = () => {}; });
  await nav(page, 'quote');
  await page.click('#qt-add-btn');
  await page.fill('#qt-buyer-name', '유니테크');
  await fillTxRow(page, 'qt', 0, { item: '센서', qty: 2 });
  await page.click('#qt-add-disc-btn');
  const disc = page.locator('#qt-items-container .sl-item-discount');
  await page.click('#qt-save-btn');                                    // 금액이 없으면 막는다
  await expect(page.locator('#qt-panel-bg')).toBeVisible();
  expect(await dump(page, 'quotes')).toHaveLength(0);
  await disc.locator('.ri-price').fill('10000');                       // 기본 = 공급가액에서
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 90,000 + 부가세(10%) 9,000 = 합계 99,000');
  await disc.locator('.ri-disc-mode').selectOption('incl');            // 바꾸면 합계에서
  await expect(page.locator('#qt-doc-totals')).toHaveText('공급가액 90,909 + 부가세(10%) 9,091 = 합계 100,000');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '_form.png' });
  await page.click('#qt-save-btn');
  await expect(page.locator('#qt-panel-bg')).toBeHidden();
  const q = (await dump(page, 'quotes'))[0];
  expect([q.subtotal, q.vat, q.total]).toEqual([90909, 9091, 100000]);
  expect(q.items[1]).toMatchObject({ item: '할인', qty: -1, unitPrice: 9091, productId: '', isDiscount: true, discountAmt: 10000, discountIncl: true });

  // 견적서 양식: 수량·단위·단가 칸은 비우고 금액만
  await page.locator('#qt-list-card button[data-act="print"]').first().click();
  const doc = page.locator('#invoice-print-area .qt-doc');
  await expect(doc.locator('.qt-num')).toHaveText('₩90,909');
  await expect(doc.locator('tfoot')).toContainText('100,000');
  expect((await doc.locator('tbody tr').nth(1).locator('td').allTextContents()).map((x) => x.trim())).toEqual(['2', '할인', '', '', '', '', '-9,091']);
  if (process.env.SHOT) { const h = await page.evaluate(() => document.querySelector('#invoice-print-area').outerHTML); const p2 = await page.context().newPage(); await p2.setContent('<style>' + fs.readFileSync(path.join(APP_DIR, 'invoice.css'), 'utf8') + '</style>' + h); await p2.addStyleTag({ content: '#invoice-print-area{display:block!important;visibility:visible!important}#invoice-print-area *{visibility:visible!important}' }); await p2.setViewportSize({ width: 820, height: 1150 }); await p2.screenshot({ path: process.env.SHOT + '_doc.png' }); await p2.close(); }

  // 다시 열어도 적은 금액·기준 그대로
  await page.locator('#qt-list-card button[data-act="edit"]').first().click();
  await expect(disc.locator('.ri-price')).toHaveValue('10,000');
  await expect(disc.locator('.ri-disc-mode')).toHaveValue('incl');
  await page.click('#qt-cancel-btn');

  // 매출로 넘기기
  await page.locator('#qt-list-card .sl-docno-link').first().click();
  await page.click('#qt-detail-sale');
  await expect(page.locator('#sl-items-container .sl-item-discount')).toHaveCount(1);
  await page.click('#sl-save-btn');
  await expect(page.locator('#sl-panel-bg')).toBeHidden();
  const sales = await dump(page, 'sales');
  expect(sales).toHaveLength(2);
  expect(sales.reduce((s, r) => s + r.total, 0)).toBe(100000);
  expect(sales.every((r) => /^S/.test(r.docNo) && !r.isReturn)).toBe(true);
  expect(await stockOf(page, '센서')).toBe(3);
});
