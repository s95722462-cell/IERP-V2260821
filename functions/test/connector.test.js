'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, connect, call, form, jpost, CALLBACK } = require('./helpers');
const { redirectKey } = require('../app');

test('연결: 401 안내 → 등록 → 허용 → 토큰, 그리고 기능 목록', async () => {
  const s = await start();
  try {
    const c = await connect(s, s.tokA, 'coA1');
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
    assert.deepEqual(list.result.tools.map((t) => t.name), ['find_customers', 'find_products', 'list_drafts', 'create_draft', 'update_draft', 'discard_draft']);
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
    const t = (await connect(s, s.tokA, 'coA1')).tokens.access_token;
    const fc = await call(s, t, 'find_customers', { query: '유니' });
    assert.equal(fc.data.total, 2);
    assert.deepEqual(fc.data.customers[0], { id: 'c1', name: '유니테크' }); // 정확히 같은 이름이 앞, 사업자번호·전화는 나가지 않음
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

    const pu = await call(s, t, 'create_draft', { kind: 'purchase', partner_name: '처음상사', items: [{ name: '케이블', qty: 10, is_return: true }] });
    assert.equal(pu.data.partner_registered, false);
    assert.match(pu.data.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(pu.data.items[0].is_return, false);           // 매입에는 반품 표시가 없다
    assert.equal((await call(s, t, 'list_drafts')).data.count, 2);
    assert.deepEqual((await call(s, t, 'discard_draft', { draft_id: pu.data.draft_id })).data, { discarded: pu.data.draft_id });
    assert.equal((await call(s, t, 'discard_draft', { draft_id: pu.data.draft_id })).isError, true);

    for (const bad of [{ kind: 'quote', partner_name: 'x', items: [{ name: 'a', qty: 1 }] }, { kind: 'sale', partner_name: '', items: [{ name: 'a', qty: 1 }] },
      { kind: 'sale', partner_name: 'x', items: [] }, { kind: 'sale', partner_name: 'x', items: [{ name: 'a', qty: 0 }] }, { kind: 'sale', partner_name: 'x', date: '12월 18일', items: [{ name: 'a', qty: 1 }] }]) {
      assert.equal((await call(s, t, 'create_draft', bad)).isError, true, JSON.stringify(bad));
    }
    assert.equal((await s.store.listDrafts(s.A, 'coA1')).length, 1);
    const unk = await call(s, t, 'delete_sale', {});
    assert.equal(unk.raw.error.code, -32602); // 정식 전표를 건드리는 기능은 없다
  } finally { await s.close(); }
});

test('회사 사이의 벽: 토큰은 허용한 회사 하나만 연다', async () => {
  const s = await start();
  try {
    const tA = (await connect(s, s.tokA, 'coA1')).tokens.access_token;
    const tA2 = (await connect(s, s.tokA, 'coA2')).tokens.access_token;
    const tB = (await connect(s, s.tokB, 'coB1')).tokens.access_token;
    assert.equal((await call(s, tA, 'find_customers', { query: '비밀' })).data.total, 0);
    assert.equal((await call(s, tA2, 'find_customers', { query: '유니' })).data.total, 0); // 같은 계정의 다른 회사도 따로
    assert.equal((await call(s, tB, 'find_products', { query: 'MR' })).data.total, 0);
    const d = await call(s, tA, 'create_draft', { kind: 'sale', partner_id: 'z1', partner_name: '비밀거래처', items: [{ product_id: 'q1', name: '비밀품목', qty: 1 }] });
    assert.equal(d.data.partner_id, ''); // 남의 회사 id 는 통하지 않는다
    assert.equal(d.data.items[0].product_id, '');
    assert.equal((await call(s, tB, 'update_draft', { draft_id: d.data.draft_id, kind: 'sale', partner_name: 'x', items: [{ name: 'a', qty: 1 }] })).isError, true);
    assert.equal((await call(s, tB, 'discard_draft', { draft_id: d.data.draft_id })).isError, true);
    assert.equal((await call(s, tB, 'list_drafts')).data.count, 0);
    assert.equal((await s.store.listDrafts(s.A, 'coA1')).length, 1);
    // 남의 회사를 골라 허용할 수 없다
    assert.equal((await connect(s, s.tokA, 'coB1')).status, 403);
    // iERP 계정이 아닌 로그인(다른 Firebase 사용자)은 받지 않는다
    assert.equal((await connect(s, 'tok:someone@gmail.com', 'coA1')).status, 401);
    assert.equal((await connect(s, 'garbage', 'coA1')).status, 401);
    // 회사가 계정에서 없어지면 토큰도 더는 통하지 않는다
    s.store._state.users[s.A].companies = [{ id: 'coA2', company: '둘째회사' }];
    assert.equal((await call(s, tA, 'list_drafts')).status, 401);
    assert.equal((await call(s, tA2, 'list_drafts')).status, 200);
  } finally { await s.close(); }
});

test('토큰: 틀린 것은 모두 거절, 코드는 한 번만, 새로 받기는 바꿔치기', async () => {
  const s = await start();
  try {
    const c = await connect(s, s.tokA, 'coA1');
    const bad = async (o) => { const r = await fetch(s.base + '/token', form(o)); return [r.status, (await r.json()).error]; };
    // 같은 코드를 다시 쓰면 안 된다
    assert.deepEqual(await bad({ grant_type: 'authorization_code', code: c.code, client_id: c.reg.client_id, redirect_uri: CALLBACK, code_verifier: c.verifier }), [400, 'invalid_grant']);
    // PKCE 가 틀리면 안 된다 / 다른 클라이언트·주소면 안 된다
    const fresh = async () => { const r = await (await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, company_id: 'coA1', request: c.request }))).json(); return new URL(r.redirect).searchParams.get('code'); };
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
    const ap = await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, company_id: 'coA1', request: { ...q, redirect_uri: 'https://evil.example/cb' } }));
    assert.equal(ap.status, 400);
    // 허용 화면에 심긴 요청 묶음을 그대로 되돌려 보내면 통과해야 한다 (화면이 하는 일)
    const embedded = JSON.parse(/var REQ = (\{.*?\}), CFG/.exec(okH)[1]);
    const viaPage = await fetch(s.base + '/authorize/approve', jpost({ id_token: s.tokA, company_id: 'coA1', request: embedded }));
    assert.equal(viaPage.status, 200);
    const co = await (await fetch(s.base + '/authorize/companies', jpost({ id_token: s.tokA }))).json();
    assert.deepEqual(co, { id: 'gen', companies: [{ id: 'coA1', name: '겐시스템' }, { id: 'coA2', name: '둘째회사' }] });
    assert.equal((await fetch(s.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' })).status, 400);
  } finally { await s.close(); }
});

test('공식 MCP 클라이언트(SDK)로도 붙는다', async () => {
  const s = await start();
  try {
    const t = (await connect(s, s.tokA, 'coA1')).tokens.access_token;
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + t } } }));
    assert.equal(client.getServerVersion().name, 'ierp');
    assert.match(client.getInstructions(), /임시 전표/);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 6);
    const r = await client.callTool({ name: 'create_draft', arguments: { kind: 'sale', partner_id: 'c3', partner_name: '오성전기', items: [{ product_id: 'p3', name: '케이블', qty: 4, unit_price: 12000 }] } });
    assert.equal(r.isError, false);
    assert.equal(JSON.parse(r.content[0].text).items[0].unit_price, 12000);
    const e = await client.callTool({ name: 'discard_draft', arguments: { draft_id: 'nope' } });
    assert.equal(e.isError, true);
    await client.close();
  } finally { await s.close(); }
});
