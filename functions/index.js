// iERP AI 대화 입력 — 중계 서버.
// 화면(깃허브 페이지)은 공개라서 Claude API 열쇠를 둘 수 없다. 열쇠는 Secret Manager 에만 있고,
// 로그인한 iERP 사용자의 요청만 받아 Claude 에 전달한다. 전표 저장은 하지 않는다(화면이 초안으로 저장).
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const Anthropic = require('@anthropic-ai/sdk');
const { runChat } = require('./chat');

admin.initializeApp();
const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const DAILY_LIMIT = 200; // 한 계정이 하루에 부를 수 있는 횟수

/** 하루 사용 횟수를 올리고, 한도를 넘으면 막는다. 화면에서는 이 문서를 읽거나 쓸 수 없다(보안 규칙에 없음). */
async function countUse(uid) {
  const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // 한국 날짜
  const ref = admin.firestore().doc(`aiUsage/${uid}/days/${day}`);
  await admin.firestore().runTransaction(async (tx) => {
    const n = ((await tx.get(ref)).data() || {}).count || 0;
    if (n >= DAILY_LIMIT) throw new HttpsError('resource-exhausted', `오늘 AI 사용 한도(${DAILY_LIMIT}번)를 다 썼습니다. 내일 다시 쓸 수 있습니다.`);
    tx.set(ref, { count: n + 1, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  });
  return ref;
}

exports.aiChat = onCall(
  {
    region: 'asia-northeast3',
    secrets: [ANTHROPIC_API_KEY],
    timeoutSeconds: 60,
    memory: '256MiB',
    maxInstances: 5,
    cors: ['https://s95722462-cell.github.io', /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/]
  },
  async (request) => {
    const email = String((request.auth && request.auth.token && request.auth.token.email) || '').toLowerCase();
    if (!request.auth || !email.endsWith('@ierp.local')) throw new HttpsError('unauthenticated', '로그인한 뒤에 쓸 수 있습니다.');
    const useRef = await countUse(request.auth.uid);
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value(), timeout: 45 * 1000, maxRetries: 1 });
    try {
      const out = await runChat(client, request.data);
      await useRef.set({
        tokensIn: admin.firestore.FieldValue.increment(out.tokens.in + out.tokens.cacheRead + out.tokens.cacheWrite),
        tokensOut: admin.firestore.FieldValue.increment(out.tokens.out)
      }, { merge: true });
      return out;
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      if (e && e.code === 'invalid-argument') throw new HttpsError('invalid-argument', e.message);
      console.error('[aiChat]', e && e.status, e && e.message);
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new HttpsError('failed-precondition', 'AI 열쇠가 맞지 않습니다. 관리자에게 알려 주세요.');
      if (e instanceof Anthropic.RateLimitError) throw new HttpsError('resource-exhausted', 'AI 요청이 몰렸습니다. 잠시 뒤에 다시 해 주세요.');
      if (e instanceof Anthropic.APIConnectionError) throw new HttpsError('unavailable', 'AI 서버에 연결하지 못했습니다. 잠시 뒤에 다시 해 주세요.');
      if (e instanceof Anthropic.APIError && e.status === 400 && /credit balance/i.test(e.message || '')) throw new HttpsError('failed-precondition', 'AI 사용 요금 잔액이 없습니다. 관리자에게 알려 주세요.');
      throw new HttpsError('internal', 'AI 처리 중 오류가 났습니다. 잠시 뒤에 다시 해 주세요.');
    }
  }
);
