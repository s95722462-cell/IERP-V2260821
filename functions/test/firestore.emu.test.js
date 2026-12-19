// 운영용 저장소(Firestore)를 PC 안의 모의 Firestore 로 시험한다.  npm run test:emu
// 진짜 프로젝트에는 닿지 않는다(프로젝트 이름 demo-…, 모의 서버 주소가 없으면 바로 멈춤).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('모의 Firestore 안에서만 돌립니다: npm run test:emu');
const admin = require('firebase-admin');
const { firestoreStore } = require('../store');
const { start, connect, call, form } = require('./helpers');

admin.initializeApp({ projectId: 'demo-ierp' });
const db = admin.firestore();

async function makeStore(seed) {
  await db.recursiveDelete(db.collection('users'));
  for (const c of ['emailIndex', 'mcpClients', 'mcpCodes', 'mcpTokens']) await db.recursiveDelete(db.collection(c));
  for (const [id, d] of Object.entries(seed.users)) await db.collection('users').doc(id).set(d);
  for (const [id, d] of Object.entries(seed.emailIndex)) await db.collection('emailIndex').doc(id).set(d);
  for (const kind of ['customers', 'products']) for (const [k, docs] of Object.entries(seed[kind])) {
    const [safeId, cid] = k.split('/');
    for (const [id, d] of Object.entries(docs)) await db.collection(`users/${safeId}/companies/${cid}/${kind}`).doc(id).set(d);
  }
  return firestoreStore(db, admin.firestore.FieldValue);
}

test('Firestore 저장소: 연결 → 찾기 → 임시 전표 만들기·고치기·버리기, 회사 사이의 벽, 토큰 바꿔치기', async () => {
  const s = await start({ makeStore });
  try {
    const c = await connect(s, s.tokA);
    assert.ok(c.tokens.access_token);
    const t = { token: c.tokens.access_token, company: '겐시스템' };
    assert.deepEqual((await call(s, t, 'find_customers', { query: '오성' })).data.customers, [{ id: 'c3', name: '오성전기' }]);
    assert.deepEqual((await call(s, t, 'find_products', { query: '케이블' })).data.products, [{ id: 'p3', name: '케이블', spec: '3m' }]);

    const mk = await call(s, t, 'create_draft', { kind: 'sale', date: '2026-12-18', partner_id: 'c1', partner_name: '유니테크', said: '두 대', items: [{ product_id: 'p1', name: 'x', qty: 2 }] });
    assert.equal(mk.isError, false, mk.text);
    const path = `users/${s.A}/companies/coA1/aiDrafts`;
    const doc = (await db.collection(path).doc(mk.data.draft_id).get()).data();
    assert.equal(typeof doc.createdAt.toMillis, 'function', 'iERP 화면이 정렬에 쓰는 시각이 서버 시각으로 들어간다');
    assert.deepEqual(doc.items, [{ item: 'MR-J4-10B', spec: '100W', qty: 2, unitPrice: -1, productId: 'p1', priceFrom: 'auto' }]);
    assert.equal(doc.partnerId, 'c1');

    const mk2 = await call(s, t, 'create_draft', { kind: 'purchase', partner_name: '처음상사', items: [{ name: '새부품', qty: 1, unit_price: 500 }] });
    const list = await call(s, t, 'list_drafts');
    assert.deepEqual(list.data.drafts.map((d) => d.draft_id), [mk2.data.draft_id, mk.data.draft_id]); // 새것이 앞
    assert.equal((await call(s, c.tokens.access_token, 'list_drafts')).data.drafts[0].company, '겐시스템'); // 회사를 안 정하면 전부, 회사 이름과 함께
    const up = await call(s, t, 'update_draft', { draft_id: mk.data.draft_id, kind: 'sale', date: '2026-12-18', partner_id: 'c1', partner_name: '유니테크', said: '세 대', items: [{ product_id: 'p1', name: 'x', qty: 3, unit_price: 320000 }] });
    assert.equal(up.isError, false, up.text);
    const doc2 = (await db.collection(path).doc(mk.data.draft_id).get()).data();
    assert.equal(doc2.items[0].qty, 3);
    assert.equal(doc2.said, '두 대 → 세 대');
    assert.ok(doc2.createdAt, '고쳐도 만든 시각은 남는다');
    await call(s, t, 'discard_draft', { draft_id: mk2.data.draft_id });
    assert.equal((await db.collection(path).get()).size, 1);

    // 장부 쪽 컬렉션에는 아무것도 쓰지 않았다
    for (const col of ['sales', 'purchases', 'counters']) assert.equal((await db.collection(`users/${s.A}/companies/coA1/${col}`).get()).size, 0, col);

    // 다른 계정의 토큰으로는 보이지 않는다
    const tB = (await connect(s, s.tokB)).tokens.access_token;
    assert.equal((await call(s, tB, 'list_drafts')).data.count, 0);
    assert.equal((await call(s, tB, 'discard_draft', { draft_id: mk.data.draft_id })).isError, true);
    assert.equal((await call(s, tB, 'find_customers', { query: '유니' })).data.total, 0);

    // 코드는 한 번만, 새로 받기 토큰은 쓰면 바뀐다
    const again = await fetch(s.base + '/token', form({ grant_type: 'authorization_code', code: c.code, client_id: c.reg.client_id, redirect_uri: c.request.redirect_uri, code_verifier: c.verifier }));
    assert.equal(again.status, 400);
    const r2 = await (await fetch(s.base + '/token', form({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token }))).json();
    assert.ok(r2.access_token);
    assert.equal((await fetch(s.base + '/token', form({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token }))).status, 400);
    assert.equal((await call(s, r2.access_token, 'list_drafts')).data.count, 1);
    // 토큰은 원문이 아니라 해시로만 저장된다
    const stored = await db.collection('mcpTokens').get();
    assert.ok(stored.size >= 3);
    stored.forEach((d) => { assert.match(d.id, /^[0-9a-f]{64}$/); assert.ok(!JSON.stringify(d.data()).includes(r2.access_token)); assert.ok(d.data().expireAt); });
  } finally { await s.close(); }
});
