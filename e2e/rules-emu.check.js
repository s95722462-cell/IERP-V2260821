// firestore.rules 를 PC 안의 모의 Firestore 에서 시험한다.  (e2e 폴더에서) npm run test:rules   — 이름에 .test/.spec 을 넣지 않는다(Playwright 가 집어 가지 않게)
// 진짜 프로젝트에는 닿지 않는다 (프로젝트 이름 demo-…, 모의 서버 주소가 없으면 바로 멈춤).
// 규칙을 고치면 반드시 이 시험을 돌린다 — e2e/mock-firebase.js 의 checkPerm 은 규칙을 손으로 옮긴 것이라
// 진짜 규칙 문법이 맞는지는 여기서만 확인된다.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('모의 Firestore 안에서만 돌립니다: npm run test:rules');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');

const OWNER = 'T3duZXI_';                 // 대소문자가 섞인 safeId (실제와 같은 모양)
const OTHER = 'T3RoZXI_';
const mail = (safeId) => (safeId + '@ierp.local').toLowerCase();
const ED = 'RWRpdG9y', VW = 'Vmlld2Vy', OFF = 'U3RvcHBlZA__', NOBODY = 'Tm9ib2R5';
const CO = `users/${OWNER}/companies/c1`;

let env;
const as = (safeId) => env.authenticatedContext('uid_' + safeId, { email: mail(safeId) }).firestore();
const anon = () => env.unauthenticatedContext().firestore();

test.before(async () => {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  env = await initializeTestEnvironment({
    projectId: 'demo-ierp',
    firestore: { host, port: Number(port), rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') }
  });
});
test.after(async () => { await env.cleanup(); });
test.beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc(`users/${OWNER}`).set({ displayId: 'owner', companies: [{ id: 'c1', company: '가' }] });
    await db.doc(`users/${OTHER}`).set({ displayId: 'other', companies: [{ id: 'c9', company: '나' }] });
    await db.doc(`users/${OWNER}/staff/${mail(ED)}`).set({ role: 'editor', active: true });
    await db.doc(`users/${OWNER}/staff/${mail(VW)}`).set({ role: 'viewer', active: true });
    await db.doc(`users/${OWNER}/staff/${mail(OFF)}`).set({ role: 'editor', active: false });
    await db.doc(`${CO}/sales/s1`).set({ qty: 1 });
    await db.doc(`${CO}/logs/l1`).set({ by: 'owner' });
    await db.doc(`${CO}/meta/stamp`).set({ dataUrl: 'x' });
    await db.doc(`users/${OTHER}/companies/c9/sales/s9`).set({ qty: 9 });
  });
});

test('대표: 자기 것은 전부, 남의 것은 아무것도', async () => {
  const db = as(OWNER);
  await assertSucceeds(db.doc(`users/${OWNER}`).get());
  await assertSucceeds(db.doc(`users/${OWNER}`).update({ navPos: 'top' }));
  await assertSucceeds(db.collection(`${CO}/sales`).get());
  await assertSucceeds(db.doc(`${CO}/sales/s2`).set({ qty: 2 }));
  await assertSucceeds(db.doc(`${CO}/sales/s1`).delete());
  await assertSucceeds(db.doc(`${CO}/meta/stamp`).set({ dataUrl: 'y' }));
  await assertSucceeds(db.doc(`${CO}/logs/l1`).delete());
  await assertSucceeds(db.collection(`users/${OWNER}/staff`).get());
  await assertSucceeds(db.doc(`users/${OWNER}/staff/${mail(NOBODY)}`).set({ role: 'viewer', active: true }));
  await assertFails(db.doc(`users/${OTHER}`).get());
  await assertFails(db.collection(`users/${OTHER}/companies/c9/sales`).get());
  await assertFails(db.doc(`users/${OTHER}/companies/c9/sales/x`).set({ qty: 1 }));
  await assertFails(db.doc(`users/${OTHER}/staff/${mail(OWNER)}`).set({ role: 'editor', active: true })); // 남의 회사 직원으로 나를 넣기
  await assertFails(db.collection('users').get());                                                         // 계정 목록 훑기
});

test('담당자: 장부는 읽고 쓰지만 직원 명단·대표 계정·도장은 못 고치고 기록은 못 지운다', async () => {
  const db = as(ED);
  await assertSucceeds(db.doc(`users/${OWNER}`).get());                    // 회사 목록을 보려고
  await assertSucceeds(db.doc(`users/${OWNER}/staff/${mail(ED)}`).get());  // 내 권한 확인
  await assertSucceeds(db.collection(`${CO}/sales`).get());
  await assertSucceeds(db.doc(`${CO}/sales/s2`).set({ qty: 2 }));
  await assertSucceeds(db.doc(`${CO}/sales/s1`).update({ qty: 3 }));
  await assertSucceeds(db.doc(`${CO}/sales/s1`).delete());                 // 전표 수정 = 줄 삭제 + 다시 쓰기
  await assertSucceeds(db.doc(`${CO}/counters/S20261225`).set({ seq: 1 }));
  await assertSucceeds(db.doc(`${CO}/logs/l2`).set({ by: 'ed' }));
  await assertSucceeds(db.doc(`${CO}/meta/stamp`).get());                  // 견적서에 도장을 찍으려면 읽기는 된다
  await assertFails(db.doc(`${CO}/logs/l1`).update({ by: 'x' }));
  await assertFails(db.doc(`${CO}/logs/l1`).delete());
  await assertFails(db.doc(`${CO}/meta/stamp`).set({ dataUrl: 'z' }));
  await assertFails(db.doc(`users/${OWNER}`).update({ companies: [] }));
  await assertFails(db.doc(`users/${OWNER}/staff/${mail(ED)}`).update({ role: 'editor', canDelete: true })); // 자기 권한 올리기
  await assertFails(db.doc(`users/${OWNER}/staff/${mail(VW)}`).get());     // 남의 줄
  await assertFails(db.collection(`users/${OWNER}/staff`).get());
  await assertFails(db.doc(`users/${OWNER}/staff/${mail(NOBODY)}`).set({ role: 'editor', active: true }));
  await assertFails(db.collection(`users/${OTHER}/companies/c9/sales`).get());                               // 다른 회사
});

test('보기 전용: 읽기만 된다', async () => {
  const db = as(VW);
  await assertSucceeds(db.doc(`users/${OWNER}`).get());
  await assertSucceeds(db.collection(`${CO}/sales`).get());
  await assertSucceeds(db.collection(`${CO}/logs`).get());
  await assertFails(db.doc(`${CO}/sales/s2`).set({ qty: 2 }));
  await assertFails(db.doc(`${CO}/sales/s1`).update({ qty: 3 }));
  await assertFails(db.doc(`${CO}/sales/s1`).delete());
  await assertFails(db.doc(`${CO}/logs/l2`).set({ by: 'vw' }));
  await assertFails(db.doc(`${CO}/counters/S20261225`).set({ seq: 1 }));
});

test('사용 중지된 직원·명단에 없는 사람·로그인 안 한 사람: 아무것도 못 본다', async () => {
  for (const db of [as(OFF), as(NOBODY), anon()]) {
    await assertFails(db.doc(`users/${OWNER}`).get());
    await assertFails(db.collection(`${CO}/sales`).get());
    await assertFails(db.doc(`${CO}/sales/s1`).get());
    await assertFails(db.doc(`${CO}/sales/s2`).set({ qty: 2 }));
    await assertFails(db.collection(`users/${OWNER}/staff`).get());
  }
  await assertSucceeds(as(OFF).doc(`users/${OWNER}/staff/${mail(OFF)}`).get()); // 자기 줄은 읽는다 → "사용 중지" 안내
});

test('계정 만들기·로그인에 쓰는 길은 그대로다', async () => {
  await assertSucceeds(anon().doc('users/Tm9TdWNo').get());                 // 없는 아이디 확인 (가입 중복 검사)
  const db = as(NOBODY);
  await assertSucceeds(db.doc(`users/${NOBODY}`).set({ displayId: 'nobody', memberOf: OWNER, mustChangePw: true })); // 자기 계정 문서
  await assertSucceeds(db.doc(`emailIndex/${mail(NOBODY)}`).set({ safeId: NOBODY }));
  await assertSucceeds(db.doc(`emailIndex/${mail(NOBODY)}`).get());
  await assertFails(db.doc(`emailIndex/${mail(OWNER)}`).get());
  await assertFails(db.doc(`users/${OWNER}`).set({ displayId: 'hack' }));
  await assertFails(db.doc('mcpTokens/t1').get());                           // 규칙에 없는 곳은 닫혀 있다
  await assertFails(db.doc(`users/${NOBODY}/mcp/x`).set({ a: 1 }));
});
