'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, connect, call, form, jpost, CALLBACK } = require('./helpers');
const { redirectKey, sha } = require('../app');
const { pickCompany } = require('../tools');

test('연결: 401 안내 → 등록 → 허용 → 토큰, 그리고 기능 목록', async () => {
  const s = await start();
  try {
    const c = await connect(s, s.tokA);
    assert.equal(c.first.status, 401);
    assert.match(c.first.headers.get('www-authenticate'), /^Bearer resource_metadata="http.*\/\.well-known\/oauth-protected-resource"/);
    assert.equal(c.rs.resource, s.base + '/mcp');
    assert.deepEqual(c.as.code_challenge_methods_supported, ['S256']);
    assert.ok(c.as.token_endpoint_auth_methods_supported.includes('none'));
    assert.equal(c.page.status, 200);
    const html = await c.page.text();
    assert.match(html, /iERP 를 클로드에 연결/);
    assert.match(c.page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(c.back.origin + c.back.pathname, CALLBACK);
    assert.equal(c.back.searchParams.get('state'), 'st-1');
    assert.equal(c.tokens.token_type, 'Bearer');
    assert.equal(c.tokens.expires_in, 3600);
    assert.ok(c.tokens.refresh_token);
    assert.equal(c.tokenRes.headers.get('cache-control'), 'no-store');

    const h = { Authorization: 'Bearer ' + c.tokens.access_token };
    const init = await (await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } } }, h))).json();
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.match(init.result.instructions, /임시 전표/);
    const note = await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', method: 'notifications/initialized' }, h));
    assert.equal(note.status, 202);
    const list = await (await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, h))).json();
    assert.deepEqual(list.result.tools.map((t) => t.name), ['list_companies', 'find_customers', 'find_products', 'get_stock', 'list_low_stock', 'list_drafts', 'create_draft', 'update_draft', 'discard_draft']);
    for (const t of list.result.tools) {
      assert.ok(t.title && t.description && t.inputSchema.type === 'object', t.name);
      assert.ok(t.annotations.readOnlyHint === true || typeof t.annotations.destructiveHint === 'boolean', t.name);
      assert.ok(t.name.length <= 64);
    }
    assert.equal((await fetch(s.base + '/mcp', { headers: h })).status, 405); // 서버가 먼저 말 거는 통로는 없음
    const unk = await (await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 3, method: 'nope' }, h))).json();
    assert.equal(unk.error.code, -32601);
  } finally { await s.close(); }
});

test('기능: 찾기는 이름만, 임시 전표 만들기·고치기·버리기', async () => {
  const s = await start();
  try {
    const t0 = (await connect(s, s.tokA)).tokens.access_token;
    const t = { token: t0, company: '겐시스템' }; // 아래 호출은 모두 이 회사로
    const fc = await call(s, t, 'find_customers', { query: '유니' });
    assert.equal(fc.data.total, 2);
    assert.deepEqual(fc.data.customers[0], { id: 'c1', name: '유니테크' });
    assert.equal(fc.data.company, '겐시스템'); // 정확히 같은 이름이 앞, 사업자번호·전화는 나가지 않음
    assert.ok(!fc.text.includes('111-11'));
    const fp = await call(s, t, 'find_products', { query: 'mrj4 10b' });
    assert.deepEqual(fp.data.products, [{ id: 'p1', name: 'MR-J4-10B', spec: '100W' }]);
    assert.ok(!fp.text.includes('350000'), '단가는 나가지 않는다');
    assert.equal((await call(s, t, 'find_products', { query: '  ' })).isError, true);

    const mk = await call(s, t, 'create_draft', { kind: 'sale', date: '2026-12-18', partner_id: 'c1', partner_name: '유니텍', said: '유니테크에 제이포 2대',
      items: [{ product_id: 'p1', name: '제이포', qty: 2 }, { product_id: 'ghost', name: '새부품', spec: 'A', qty: 1, unit_price: 5000 }, { name: '반품건', qty: 3, unit_price: 100, is_return: true }] });
    assert.equal(mk.isError, false);
    assert.equal(mk.data.partner_name, '유니테크');           // 목록의 이름으로 바로잡음
    assert.equal(mk.data.items[0].name, 'MR-J4-10B');
    assert.equal(mk.data.items[0].unit_price, null);           // 말하지 않은 단가는 비어 있음
    assert.equal(mk.data.items[1].product_id, '');             // 없는 id 는 믿지 않음
    assert.equal(mk.data.items[1].product_registered, false);
    const saved = (await s.store.listDrafts(s.A, 'coA1'))[0];
    assert.deepEqual(saved.items[0], { item: 'MR-J4-10B', spec: '100W', qty: 2, unitPrice: -1, productId: 'p1', priceFrom: 'auto' });
    assert.equal(saved.items[2].qty, -3);                      // 매출 반품 = 음수
    assert.equal(saved.partnerId, 'c1');
    assert.equal(saved.source, 'claude');

    const up = await call(s, t, 'update_draft', { draft_id: mk.data.draft_id, kind: 'sale', date: '2026-12-18', partner_id: 'c1', partner_name: '유니테크', said: '3대로 바꾸고 32만',
      items: [{ product_id: 'p1', name: 'MR-J4-10B', qty: 3, unit_price: 320000 }] });
    assert.equal(up.data.items[0].unit_price, 320000);
    const after = await s.store.listDrafts(s.A, 'coA1');
    assert.equal(after.length, 1);
    assert.equal(after[0].items[0].qty, 3);
    assert.equal(after[0].said, '유니테크에 제이포 2대 → 3대로 바꾸고 32만');

    // 견적서: kind quote — 반품 표시는 무시(견적에 반품은 없다), 참고사항(memo)은 길게 받는다
    const qt = await call(s, t, 'create_draft', { kind: 'quote', partner_id: 'c1', partner_name: '유니테크', memo: '납기 2주, 유효기간 한 달', said: '유니테크에 견적, 제이포 두 대',
      items: [{ product_id: 'p1', name: 'MR-J4-10B', qty: 2, is_return: true }, { name: '설치비', qty: 1, unit_price: 300000 }] });
    assert.equal(qt.isError, false, qt.text);
    assert.equal(qt.data.kind, 'quote');
    const savedQt = s.store._state.drafts[s.A + '/coA1'][qt.data.draft_id];
    assert.equal(savedQt.kind, 'quote');
    assert.deepEqual(savedQt.items.map((x) => [x.item, x.qty, x.unitPrice, x.priceFrom]), [['MR-J4-10B', 2, -1, 'auto'], ['설치비', 1, 300000, 'said']]);
    assert.equal(savedQt.memo, '납기 2주, 유효기간 한 달');
    assert.equal(JSON.stringify(qt.data).includes('350000'), false);   // 등록된 기준단가는 클로드에게 나가지 않는다
    assert.equal((await call(s, t, 'discard_draft', { draft_id: qt.data.draft_id })).isError, false);

    // 견적 조건은 제 칸에: 유효기간 날수는 견적일부터 세고, 고치면 뺀 칸은 비워진다
    const qBase = { kind: 'quote', date: '2026-12-20', partner_id: 'c1', partner_name: '유니테크', items: [{ name: '설치비', qty: 1, unit_price: 300000 }] };
    const q2 = await call(s, t, 'create_draft', { ...qBase, due: '발주 후 2주', valid_days: 30, place: '구미 공장', pay: '월말 현금', discount_amount: 50000 });
    assert.equal(q2.isError, false, q2.text);
    const q2Saved = () => { const d = s.store._state.drafts[s.A + '/coA1'][q2.data.draft_id]; return [d.due, d.validUntil, d.place, d.pay, d.discount, d.memo]; };
    assert.deepEqual(q2Saved(), ['발주 후 2주', '2027-01-19', '구미 공장', '월말 현금', { amt: 50000, incl: false }, '']);
    assert.deepEqual([q2.data.due, q2.data.valid_until, q2.data.place, q2.data.pay, q2.data.discount_amount, q2.data.discount_vat_included], ['발주 후 2주', '2027-01-19', '구미 공장', '월말 현금', 50000, false]);
    assert.equal((await call(s, t, 'update_draft', { ...qBase, draft_id: q2.data.draft_id, valid_until: '2027-02-28', discount_amount: 33000, discount_vat_included: true })).isError, false);
    assert.deepEqual(q2Saved(), ['', '2027-02-28', '', '', { amt: 33000, incl: true }, '']);
    assert.equal((await call(s, t, 'update_draft', { ...qBase, draft_id: q2.data.draft_id })).isError, false);
    assert.deepEqual(q2Saved(), ['', '', '', '', null, '']);
    for (const bad of [{ valid_until: '한 달' }, { valid_until: '2026-12-01' }, { valid_days: 0 }, { valid_days: 1.5 }, { discount_amount: '조금' }, { kind: 'sale', discount_amount: 50000 }]) {
      assert.equal((await call(s, t, 'create_draft', { ...qBase, ...bad })).isError, true, JSON.stringify(bad));
    }
    assert.equal((await call(s, t, 'discard_draft', { draft_id: q2.data.draft_id })).isError, false);

    const pu = await call(s, t, 'create_draft', { kind: 'purchase', partner_name: '처음상사', items: [{ name: '케이블', qty: 10, is_return: true }] });
    assert.equal(pu.data.partner_registered, false);
    assert.match(pu.data.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(pu.data.items[0].is_return, false);           // 매입에는 반품 표시가 없다
    assert.equal((await call(s, t, 'list_drafts')).data.count, 2);
    assert.deepEqual((await call(s, t, 'discard_draft', { draft_id: pu.data.draft_id })).data, { company: '겐시스템', discarded: pu.data.draft_id });
    assert.equal((await call(s, t, 'discard_draft', { draft_id: pu.data.draft_id })).isError, true);

    for (const bad of [{ kind: 'order', partner_name: 'x', items: [{ name: 'a', qty: 1 }] }, { kind: 'sale', partner_name: '', items: [{ name: 'a', qty: 1 }] },
      { kind: 'sale', partner_name: 'x', items: [] }, { kind: 'sale', partner_name: 'x', items: [{ name: 'a', qty: 0 }] }, { kind: 'sale', partner_name: 'x', date: '12월 18일', items: [{ name: 'a', qty: 1 }] }]) {
      assert.equal((await call(s, t, 'create_draft', bad)).isError, true, JSON.stringify(bad));
    }
    assert.equal((await s.store.listDrafts(s.A, 'coA1')).length, 1);
    const unk = await call(s, t, 'delete_sale', {});
    assert.equal(unk.raw.error.code, -32602); // 정식 전표를 건드리는 기능은 없다
  } finally { await s.close(); }
});

test('회사 고르기와 계정 사이의 벽: 내 회사들만, 말한 회사에만', async () => {
  const s = await start();
  try {
    const tA = (await connect(s, s.tokA)).tokens.access_token;
    const tB = (await connect(s, s.tokB)).tokens.access_token;
    assert.deepEqual((await call(s, tA, 'list_companies')).data, { count: 2, companies: [{ id: 'coA1', name: '겐시스템' }, { id: 'coA2', name: '둘째회사' }] });
    assert.deepEqual((await call(s, tB, 'list_companies')).data.companies, [{ id: 'coB1', name: '남의회사' }]);

    // 회사가 여럿인데 정하지 않으면 아무것도 하지 않고, 사용자에게 물어보라고 답한다
    const noCo = await call(s, tA, 'create_draft', { kind: 'sale', partner_name: '유니테크', items: [{ name: 'a', qty: 1 }] });
    assert.equal(noCo.isError, true);
    assert.match(noCo.text, /사용자에게 물어/);
    assert.match(noCo.text, /겐시스템, 둘째회사/);
    assert.equal((await call(s, tA, 'find_customers', { query: '유니' })).isError, true);
    assert.equal((await s.store.listDrafts(s.A, 'coA1')).length + (await s.store.listDrafts(s.A, 'coA2')).length, 0);

    // 이름·id·이름의 일부로 고른다. 회사마다 거래처·품목·임시 전표는 따로
    assert.equal((await call(s, tA, 'find_customers', { company: '겐시스템', query: '유니' })).data.total, 2);
    assert.equal((await call(s, tA, 'find_customers', { company: 'coA1', query: '유니' })).data.company, '겐시스템');
    assert.equal((await call(s, tA, 'find_customers', { company: '겐 시스템', query: '유니' })).data.total, 2);
    assert.equal((await call(s, tA, 'find_customers', { company: '둘째', query: '유니' })).data.total, 0);
    const d1 = await call(s, tA, 'create_draft', { company: '겐시스템으로', kind: 'sale', partner_id: 'c1', partner_name: '유니테크', items: [{ product_id: 'p1', name: 'x', qty: 1 }] });
    assert.equal(d1.data.company, '겐시스템');
    assert.equal(d1.data.partner_id, 'c1');
    const d2 = await call(s, tA, 'create_draft', { company: '둘째회사', kind: 'purchase', partner_id: 'c1', partner_name: '유니테크', items: [{ product_id: 'p1', name: 'MR-J4-10B', qty: 1 }] });
    assert.equal(d2.data.company_id, 'coA2');
    assert.equal(d2.data.partner_id, '', '다른 회사의 거래처 id 는 통하지 않는다');
    assert.equal(d2.data.items[0].product_id, '');
    assert.equal((await s.store.listDrafts(s.A, 'coA1')).length, 1);
    assert.equal((await s.store.listDrafts(s.A, 'coA2')).length, 1);
    const all = await call(s, tA, 'list_drafts');
    assert.deepEqual(all.data.drafts.map((d) => d.company).sort(), ['겐시스템', '둘째회사']);
    assert.equal((await call(s, tA, 'list_drafts', { company: '둘째회사' })).data.count, 1);
    // 임시 전표 번호만 알아도 회사가 틀리면 고치거나 버릴 수 없다
    assert.equal((await call(s, tA, 'discard_draft', { company: '둘째회사', draft_id: d1.data.draft_id })).isError, true);
    assert.equal((await call(s, tA, 'discard_draft', { draft_id: d1.data.draft_id })).isError, true);

    // 남의 계정 것은 이름을 대도, id 를 대도 열리지 않는다
    for (const co of ['남의회사', 'coB1']) {
      const r = await call(s, tA, 'find_customers', { company: co, query: '비밀' });
      assert.equal(r.isError, true);
      assert.match(r.text, /이 계정에 없습니다/);
    }
    assert.equal((await call(s, tB, 'find_products', { query: 'MR' })).data.total, 0);       // 회사가 하나면 말하지 않아도 된다
    assert.equal((await call(s, tB, 'find_customers', { company: '겐시스템', query: '유니' })).isError, true);
    assert.equal((await call(s, tB, 'discard_draft', { draft_id: d1.data.draft_id })).isError, true);
    assert.equal((await call(s, tB, 'list_drafts')).data.count, 0);

    // 이름이 겹쳐 하나로 못 정하면 되묻는다
    const who = { companies: [{ id: 'a', name: '겐시스템 본점' }, { id: 'b', name: '겐시스템 구미' }] };
    assert.throws(() => pickCompany(who, '겐시스템'), /여럿입니다/);
    assert.equal(pickCompany(who, '겐시스템 구미').id, 'b');
    assert.equal(pickCompany(who, '구미').id, 'b');

    // 부르는 이름: 사용자가 정한 말이 먼저 — 다른 회사의 정식 이름과 같아도 그쪽이 아니라 이쪽
    const gen = { companies: [{ id: 'g1', name: '겐시스템', alias: ['겐', '개인'] }, { id: 'g2', name: '(주)겐시스템', alias: ['겐시스템'] }, { id: 'g3', name: '에스케이원', alias: [] }] };
    assert.equal(pickCompany(gen, '겐').id, 'g1');
    assert.equal(pickCompany(gen, '겐으로').id, 'g1');
    assert.equal(pickCompany(gen, '개인').id, 'g1');
    assert.equal(pickCompany(gen, '겐시스템').id, 'g2');
    assert.equal(pickCompany(gen, '겐시스템으로').id, 'g2');
    assert.equal(pickCompany(gen, '(주)겐시스템').id, 'g2');
    assert.equal(pickCompany(gen, '주식회사 겐시스템').id, 'g2');
    assert.equal(pickCompany(gen, 'g1').id, 'g1');
    assert.equal(pickCompany(gen, '에스케이원에').id, 'g3');
    assert.equal(pickCompany(gen, '에스케이').id, 'g3');
    assert.throws(() => pickCompany(gen, '시스템'), /여럿입니다/);       // 애매하면 되묻는다
    assert.throws(() => pickCompany(gen, '레이'), /이 계정에 없습니다/);
    assert.throws(() => pickCompany({ companies: [{ id: 'a', name: 'A', alias: ['본점'] }, { id: 'b', name: 'B', alias: ['본점'] }] }, '본점'), /여럿입니다/);
    s.store._state.users[s.A].companies = [{ id: 'coA1', company: '겐시스템', alias: '겐, 개인' }, { id: 'coA2', company: '둘째회사', alias: '겐시스템' }];
    assert.deepEqual((await call(s, tA, 'list_companies')).data.companies, [{ id: 'coA1', name: '겐시스템', alias: ['겐', '개인'] }, { id: 'coA2', name: '둘째회사', alias: ['겐시스템'] }]);
    assert.equal((await call(s, tA, 'find_customers', { company: '겐', query: '유니' })).data.company, '겐시스템');
    assert.equal((await call(s, tA, 'find_customers', { company: '겐시스템', query: '유니' })).data.company, '둘째회사');
    s.store._state.users[s.A].companies = [{ id: 'coA1', company: '겐시스템' }, { id: 'coA2', company: '둘째회사' }];
    // 품목의 부르는 이름으로도 찾는다
    s.store._state.products[s.A + '/coA1'].p1.alias = '제이포 백와트';
    const byAlias = await call(s, tA, 'find_products', { company: '겐시스템', query: '제이포 백와트' });
    assert.deepEqual(byAlias.data.products, [{ id: 'p1', name: 'MR-J4-10B', spec: '100W', alias: '제이포 백와트' }]);

    // iERP 계정이 아닌 로그인은 받지 않는다
    assert.equal((await connect(s, 'tok:someone@gmail.com')).status, 401);
    assert.equal((await connect(s, 'garbage')).status, 401);

    // 회사 하나에 묶던 옛 연결은 그 회사만 연다
    await s.store.putToken(sha('legacy-token-legacy-token-legacy'), { kind: 'access', safeId: s.A, companyId: 'coA2', clientId: 'x', family: 'f', exp: Date.now() + 1e9 });
    assert.deepEqual((await call(s, 'legacy-token-legacy-token-legacy', 'list_companies')).data.companies, [{ id: 'coA2', name: '둘째회사' }]);
    assert.equal((await call(s, 'legacy-token-legacy-token-legacy', 'find_customers', { company: '겐시스템', query: '유니' })).isError, true);

    // 회사를 지우면 바로 못 쓰고, 새로 만들면 다시 연결하지 않아도 쓴다
    s.store._state.users[s.A].companies = [{ id: 'coA1', company: '겐시스템' }, { id: 'coA9', company: '새회사' }];
    assert.equal((await call(s, tA, 'find_customers', { company: '둘째회사', query: '유니' })).isError, true);
    assert.equal((await call(s, tA, 'find_customers', { company: '새회사', query: '유니' })).data.total, 0);
    assert.equal((await call(s, 'legacy-token-legacy-token-legacy', 'list_companies')).status, 401);
    s.store._state.users[s.A].companies = [];
    assert.equal((await call(s, tA, 'list_companies')).status, 401);
  } finally { await s.close(); }
});

test('토큰: 틀린 것은 모두 거절, 코드는 한 번만, 새로 받기는 바꿔치기', async () => {
  const s = await start();
  try {
    const c = await connect(s, s.tokA);
    const bad = async (o) => { const r = await fetch(s.base + '/token', form(o)); return [r.status, (await r.json()).error]; };
    // 같은 코드를 다시 쓰면 안 된다
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: c.code, client_id: c.reg.client_id, redirect_uri: CALLBACK, code_verifier: c.verifier }), [400, 'invalid_grant']);
    // PKCE 가 틀리면 안 된다 / 다른 클라이언트·주소면 안 된다
    const fresh = async () => { const r = await (await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, request: c.request }))).json(); return new URL(r.redirect).searchParams.get('code'); };
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: await fresh(), client_id: c.reg.client_id, redirect_uri: CALLBACK, code_verifier: 'x'.repeat(50) }), [400, 'invalid_grant']);
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: await fresh(), client_id: 'c_other', redirect_uri: CALLBACK, code_verifier: c.verifier }), [400, 'invalid_grant']);
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: await fresh(), client_id: c.reg.client_id, redirect_uri: CALLBACK + '/x', code_verifier: c.verifier }), [400, 'invalid_grant']);
    const late = await fresh(); s.tick(6 * 60 * 1000);
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: late, client_id: c.reg.client_id, redirect_uri: CALLBACK, code_verifier: c.verifier }), [400, 'invalid_grant']);
    assert.deepEqual(await bad({ grant_type: 'client_credentials' }), [400, 'unsupported_grant_type']);

    // 1시간이 지나면 접근 토큰은 끝, 새로 받으면 다시 된다
    assert.equal((await call(s, c.tokens.access_token, 'list_drafts')).status, 200);
    s.tick(61 * 60 * 1000);
    assert.equal((await call(s, c.tokens.access_token, 'list_drafts')).status, 401);
    assert.equal((await call(s, c.tokens.refresh_token, 'list_drafts')).status, 401); // 새로 받기용 토큰으로는 기능을 못 부른다
    const r2 = await (await fetch(s.base + '/token', form({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.reg.client_id }))).json();
    assert.ok(r2.access_token && r2.refresh_token && r2.refresh_token !== c.tokens.refresh_token);
    assert.equal((await call(s, r2.access_token, 'list_drafts')).status, 200);
    assert.deepEqual(await bad({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token }), [400, 'invalid_grant']); // 옛것은 죽었다
    assert.deepEqual(await bad({ grant_type: 'refresh_token', refresh_token: r2.access_token }), [400, 'invalid_grant']);

    for (const h of [{}, { Authorization: 'Bearer nope-nope-nope-nope-nope-nope' }, { Authorization: 'Basic abc' }]) {
      const r = await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, h));
      assert.equal(r.status, 401);
      assert.ok(r.headers.get('www-authenticate'));
    }
  } finally { await s.close(); }
});

test('허용 요청: 클로드 주소가 아니면 등록·허용이 안 된다', async () => {
  const s = await start();
  try {
    assert.ok(redirectKey('https://claude.ai/api/mcp/auth_callback'));
    assert.ok(redirectKey('https://claude.com/api/mcp/auth_callback'));
    assert.equal(redirectKey('http://localhost:3118/callback'), redirectKey('http://localhost:50123/callback'));
    for (const u of ['https://evil.example/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai/other', 'http://claude.ai/api/mcp/auth_callback', 'https://user@claude.ai/api/mcp/auth_callback', 'javascript:alert(1)', 'https://claude.ai/api/mcp/auth_callback#x', 'http://192.168.0.5/callback']) {
      assert.equal(redirectKey(u), null, u);
      const r = await fetch(s.base + '/register', jpost({ redirect_uris: [u] }));
      assert.equal(r.status, 400, u);
    }
    const reg = await (await fetch(s.base + '/register', jpost({ client_name: '<b>x</b>', redirect_uris: [CALLBACK] }))).json();
    const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, state: '"><script>alert(1)</script>', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' };
    const page = async (o) => { const r = await fetch(s.base + '/authorize?' + new URLSearchParams({ ...q, ...o })); return [r.status, await r.text()]; };
    const [okS, okH] = await page({});
    assert.equal(okS, 200);
    assert.ok(!okH.includes('<script>alert(1)') && !okH.includes('<b>x</b>'), '넘어온 글자가 화면에서 실행되면 안 된다');
    assert.equal((await page({ client_id: 'c_none' }))[0], 400);
    assert.equal((await page({ redirect_uri: 'https://evil.example/cb' }))[0], 400);
    assert.equal((await page({ code_challenge_method: 'plain' }))[0], 400);
    assert.equal((await page({ response_type: 'token' }))[0], 400);
    const [, badH] = await page({ redirect_uri: 'https://evil.example/cb' });
    assert.ok(!badH.includes('evil.example') && !badH.includes('firebase-auth-compat'), '틀린 요청에는 로그인 칸을 보이지 않는다');
    const ap = await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, request: { ...q, redirect_uri: 'https://evil.example/cb' } }));
    assert.equal(ap.status, 400);
    // 허용 화면에 심긴 요청 묶음을 그대로 되돌려 보내면 통과해야 한다 (화면이 하는 일)
    const embedded = JSON.parse(/var REQ = (\{.*?\}), CFG/.exec(okH)[1]);
    const viaPage = await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, request: embedded }));
    assert.equal(viaPage.status, 200);
    const co = await (await fetch(s.base + '/authorize/companies', jpost({ id_token: s.tokA }))).json();
    assert.deepEqual(co, { id: 'gen', companies: [{ id: 'coA1', name: '겐시스템' }, { id: 'coA2', name: '둘째회사' }] });
    assert.equal((await fetch(s.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' })).status, 400);
  } finally { await s.close(); }
});

test('공식 MCP 클라이언트(SDK)로도 붙는다', async () => {
  const s = await start();
  try {
    const t = (await connect(s, s.tokA)).tokens.access_token;
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + t } } }));
    assert.equal(client.getServerVersion().name, 'ierp');
    assert.match(client.getInstructions(), /임시 전표/);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 9);
    const r = await client.callTool({ name: 'create_draft', arguments: { company: '겐시스템', kind: 'sale', partner_id: 'c3', partner_name: '오성전기', items: [{ product_id: 'p3', name: '케이블', qty: 4, unit_price: 12000 }] } });
    assert.equal(r.isError, false);
    assert.equal(JSON.parse(r.content[0].text).items[0].unit_price, 12000);
    const e = await client.callTool({ name: 'discard_draft', arguments: { company: '겐시스템', draft_id: 'nope' } });
    assert.equal(e.isError, true);
    await client.close();
  } finally { await s.close(); }
});

test('재고 조회: 화면과 같은 계산, 회사·계정 분리, 이름이 같아도 규격별로, 없는 품목은 빈 결과, 고치는 길 없음', async () => {
  const s = await start({ makeStore: async (seed) => {
    const { memoryStore } = require('../store');
    const A = Object.keys(seed.users)[0], B = Object.keys(seed.users)[1];
    seed.products[A + '/coA1'] = {
      k1: { code: 'SV-043', name: 'HG-KR43', spec: '신품', initStock: 2, safeStock: 3, price: 100, unit: 'EA' },
      k2: { code: 'SV-043R', name: 'HG-KR43', spec: '리퍼', initStock: 0, safeStock: 0, price: 50 },
      k3: { code: 'CB-3', name: '케이블', spec: '3m', initStock: 10, safeStock: 0, price: 10 }
    };
    seed.products[A + '/coA2'] = { m1: { code: 'X', name: 'HG-KR43', spec: '둘째회사것', initStock: 99 } };
    seed.products[B + '/coB1'] = { q9: { name: 'HG-KR43', spec: '남의것', initStock: 77 } };
    seed.purchases = { [A + '/coA1']: {
      b1: { productId: 'k1', item: 'HG-KR43', spec: '신품', qty: 5, date: '2026-12-01', unitPrice: 300000, remainingQty: 3 },
      b2: { productId: '', item: 'HG-KR43', spec: '리퍼', qty: 4, date: '2026-12-05', unitPrice: 120000 },   // 미등록 줄 = 이름+규격으로 맞춘다
      b3: { productId: 'k3', item: '케이블', spec: '3m', qty: 100, date: '2025-01-01', legacy: true }         // 과거 원장 = 재고에서 뺀다
    } };
    seed.sales = { [A + '/coA1']: {
      s1: { productId: 'k1', item: 'HG-KR43', spec: '신품', qty: 4, date: '2026-12-10', total: 1, costOfGoods: 1 },
      s2: { productId: 'k1', item: 'HG-KR43', spec: '신품', qty: -1, date: '2026-12-15' },                      // 반품 = 재고가 늘고 출고일이 아니다
      s3: { productId: 'k2', item: 'HG-KR43', spec: '리퍼', qty: 1, date: '2026-12-12' }
    } };
    return memoryStore(seed);
  } });
  try {
    const tA = (await connect(s, s.tokA)).tokens.access_token;
    const tB = (await connect(s, s.tokB)).tokens.access_token;
    const r = await call(s, tA, 'get_stock', { company: '겐시스템', query: 'HGKR43' });
    assert.equal(r.isError, false);
    assert.equal(r.data.company, '겐시스템');
    const by = Object.fromEntries(r.data.items.map((x) => [x.spec, x]));
    assert.deepEqual(Object.keys(by).sort(), ['리퍼', '신품']);                 // 같은 이름, 규격별로 따로. 다른 회사 것 없음
    assert.deepEqual(by['신품'], { product_id: 'k1', code: 'SV-043', name: 'HG-KR43', spec: '신품', unit: 'EA', qty: 4, safety_qty: 3, low_stock: false, last_in: '2026-12-01', last_out: '2026-12-10' });
    assert.deepEqual(by['리퍼'], { product_id: 'k2', code: 'SV-043R', name: 'HG-KR43', spec: '리퍼', qty: 3, low_stock: false, last_in: '2026-12-05', last_out: '2026-12-12' });
    // 단가·원가·금액은 나가지 않는다
    assert.doesNotMatch(r.text, /300000|120000|unit_price|fifo_unit_cost|stockValue|costOfGoods/);
    // 코드로도, 띄어 쓴 여러 말로도
    assert.equal((await call(s, tA, 'get_stock', { company: '겐시스템', query: 'sv-043r' })).data.items[0].product_id, 'k2');
    assert.equal((await call(s, tA, 'get_stock', { company: '겐시스템', query: 'kr43 리퍼' })).data.total, 1);
    // legacy 매입은 빠진다
    assert.equal((await call(s, tA, 'get_stock', { company: '겐시스템', query: '케이블' })).data.items[0].qty, 10);
    // 없는 품목 = 빈 결과 + 안내
    const none = await call(s, tA, 'get_stock', { company: '겐시스템', query: 'MR-J5' });
    assert.equal(none.isError, false);
    assert.deepEqual([none.data.total, none.data.items], [0, []]);
    assert.match(none.data.message, /없습니다/);
    // 회사·계정 분리
    assert.equal((await call(s, tA, 'get_stock', { company: '둘째회사', query: 'HG-KR43' })).data.items[0].qty, 99);
    const other = await call(s, tB, 'get_stock', { query: 'HG-KR43' });
    assert.deepEqual(other.data.items.map((x) => [x.product_id, x.qty]), [['q9', 77]]);
    assert.equal((await call(s, tB, 'get_stock', { company: '겐시스템', query: 'HG' })).isError, true);
    assert.equal((await call(s, tA, 'get_stock', { query: 'HG' })).isError, true);   // 회사가 여럿인데 안 정하면 묻는다
    // limit
    assert.equal((await call(s, tA, 'get_stock', { company: '겐시스템', query: 'HG', limit: 1 })).data.shown, 1);
    // 재고 부족 목록 = 대시보드 기준 (0 이하 또는 안전재고 이하)
    const low = await call(s, tA, 'list_low_stock', { company: '겐시스템' });
    assert.deepEqual(low.data.items.map((x) => x.product_id), []);
    // 고치는 길 없음: 재고·장부를 바꾸는 도구가 목록에 없고, 두 도구 모두 읽기 전용 표시
    const list = await (await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, { Authorization: 'Bearer ' + tA }))).json();
    for (const n of ['get_stock', 'list_low_stock']) {
      const t = list.result.tools.find((x) => x.name === n);
      assert.equal(t.annotations.readOnlyHint, true);
      assert.match(t.description, /읽기 전용/);
    }
    const writers = list.result.tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort();
    assert.deepEqual(writers, ['create_draft', 'discard_draft', 'update_draft']);   // 임시 전표만 쓴다
    const before = JSON.stringify([s.store._state.products, s.store._state.purchases, s.store._state.sales]);
    await call(s, tA, 'get_stock', { company: '겐시스템', query: 'HG' });
    await call(s, tA, 'list_low_stock', { company: '겐시스템' });
    assert.equal(JSON.stringify([s.store._state.products, s.store._state.purchases, s.store._state.sales]), before);
  } finally { await s.close(); }
});

test('재고 부족 목록: 0 이하·안전재고 이하만, 적은 순', async () => {
  const s = await start({ makeStore: async (seed) => {
    const { memoryStore } = require('../store');
    const A = Object.keys(seed.users)[0];
    seed.products[A + '/coA1'] = {
      a: { name: '가', spec: '', initStock: 5, safeStock: 5 },   // 안전재고와 같음 → 부족
      b: { name: '나', spec: '', initStock: 0, safeStock: 0 },   // 0 → 부족
      c: { name: '다', spec: '', initStock: 9, safeStock: 2 },   // 정상
      d: { name: '라', spec: '', initStock: 1, safeStock: 0 }    // 안전재고 없음 → 정상
    };
    seed.sales = { [A + '/coA1']: { s: { productId: 'b', item: '나', qty: 2, date: '2026-12-01' } } };
    return memoryStore(seed);
  } });
  try {
    const t = (await connect(s, s.tokA)).tokens.access_token;
    const low = await call(s, t, 'list_low_stock', { company: '겐시스템' });
    assert.deepEqual(low.data.items.map((x) => [x.name, x.qty, x.low_stock]), [['나', -2, true], ['가', 5, true]]);
  } finally { await s.close(); }
});
