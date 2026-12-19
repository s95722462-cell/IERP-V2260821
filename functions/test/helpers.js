'use strict';
const http = require('http');
const crypto = require('crypto');
const { createApp } = require('../app');
const { memoryStore } = require('../store');

const safeIdOf = (u) => Buffer.from(encodeURIComponent(u)).toString('base64').replace(/[^a-zA-Z0-9]/g, '_');

/** 두 계정·세 회사가 든 시험용 서버를 띄운다. 로그인 증표는 'tok:<이메일>' 꼴의 가짜. */
async function start(opts = {}) {
  const A = safeIdOf('gen'), B = safeIdOf('other');
  const seed = {
    users: {
      [A]: { displayId: 'gen', companies: [{ id: 'coA1', company: '겐시스템' }, { id: 'coA2', company: '둘째회사' }] },
      [B]: { displayId: 'other', companies: [{ id: 'coB1', company: '남의회사' }] }
    },
    emailIndex: { [(A + '@ierp.local').toLowerCase()]: { safeId: A }, [(B + '@ierp.local').toLowerCase()]: { safeId: B } },
    customers: {
      [A + '/coA1']: { c1: { name: '유니테크', bizno: '111-11-11111', phone: '010' }, c2: { name: '유니테크 구미', bizno: 'x' }, c3: { name: '오성전기' } },
      [B + '/coB1']: { z1: { name: '비밀거래처' } }
    },
    products: {
      [A + '/coA1']: { p1: { name: 'MR-J4-10B', spec: '100W', price: 350000 }, p2: { name: 'MR-J4-20B', spec: '200W', price: 420000 }, p3: { name: '케이블', spec: '3m', price: 15000 } },
      [B + '/coB1']: { q1: { name: '비밀품목', spec: '', price: 999 } }
    }
  };
  const store = opts.makeStore ? await opts.makeStore(seed) : memoryStore(seed);
  let clock = opts.now || Date.now();
  const app = createApp({
    store, now: () => clock,
    verifyIdToken: opts.verifyIdToken || (async (t) => { if (!String(t).startsWith('tok:')) throw new Error('bad'); return { email: String(t).slice(4) }; }),
    firebaseConfig: { apiKey: 'test', authDomain: 'x', projectId: 'x' }
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, store, A, B, tick: (ms) => { clock += ms; }, close: () => new Promise((r) => server.close(r)), tokA: 'tok:' + A + '@ierp.local', tokB: 'tok:' + B + '@ierp.local' };
}

const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
const jpost = (o, headers) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(headers || {}) }, body: JSON.stringify(o) });
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** 클로드가 하는 순서 그대로: 401 → 안내 문서 → 등록 → 허용 → 코드 → 토큰 */
async function connect(s, idToken, redirect = CALLBACK) {
  const first = await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  const metaUrl = /resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate'))[1];
  const rs = await (await fetch(metaUrl)).json();
  const as = await (await fetch(rs.authorization_servers[0] + '/.well-known/oauth-authorization-server')).json();
  const reg = await (await fetch(as.registration_endpoint, jpost({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }))).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const request = { response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, state: 'st-1', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: rs.resource };
  const page = await fetch(as.authorization_endpoint + '?' + new URLSearchParams(request));
  const ap = await fetch(s.base + '/authorize/approve', jpost({ id_token: idToken, request }));
  const apj = await ap.json();
  if (!ap.ok) return { status: ap.status, error: apj.error, first, rs, as, reg, page, request, verifier };
  const back = new URL(apj.redirect);
  const code = back.searchParams.get('code');
  const tk = await fetch(as.token_endpoint, form({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }));
  return { first, rs, as, reg, page, request, verifier, back, code, tokenRes: tk, tokens: await tk.clone().json() };
}

let rid = 100;
async function call(s, token, name, args) {
  if (token && typeof token === 'object') { args = { company: token.company, ...(args || {}) }; token = token.token; } // { token, company } = 회사를 정해 둔 호출
  const r = await fetch(s.base + '/mcp', jpost({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args || {} } }, { Authorization: 'Bearer ' + token }));
  const j = await r.json();
  const text = j.result && j.result.content[0].text;
  return { status: r.status, raw: j, isError: j.result && j.result.isError, text, data: j.result && !j.result.isError ? JSON.parse(text) : null };
}

module.exports = { start, connect, call, form, jpost, CALLBACK, safeIdOf };
