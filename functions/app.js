// app.js — iERP 커넥터 본체: 로그인 연결(OAuth 2.1 + PKCE) + MCP(Streamable HTTP, 상태 없음)
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   이 서버를 지키는 인증 서버가 어디인지
//   GET  /.well-known/oauth-authorization-server       인증 서버 안내
//   POST /register                                     클로드가 자기를 등록 (RFC 7591)
//   GET  /authorize                                    iERP 로그인·허용 화면
//   POST /authorize/companies, /authorize/approve      그 화면이 부르는 것
//   POST /token                                        코드 → 토큰, 토큰 새로 받기
//   POST /mcp                                          클로드의 기능 호출
//
// 토큰은 iERP 계정 하나에 묶인다. 그 계정의 회사들만 열리고(회사는 호출마다 이름으로 고른다),
// 다른 계정의 자료는 어떤 호출로도 열리지 않는다.
'use strict';

const express = require('express');
const crypto = require('crypto');
const { TOOLS, INSTRUCTIONS, callTool, ToolError } = require('./tools');
const { loginPage } = require('./login-page');

const ACCESS_TTL = 60 * 60 * 1000;            // 1시간
const REFRESH_TTL = 60 * 24 * 60 * 60 * 1000; // 60일 (쓸 때마다 새것으로 바뀜)
const CODE_TTL = 5 * 60 * 1000;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SCOPE = 'drafts';

/** "겐, 개인" → ['겐', '개인'] */
const aliasList = (v) => String(v || '').split(/[,，、\/]/).map((x) => x.trim()).filter(Boolean).slice(0, 10);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

/** 클로드가 돌아갈 주소만 받는다 — 다른 곳으로 코드가 새지 않게. */
function redirectKey(u) {
  try {
    const x = new URL(u);
    if (x.hash || x.username || x.password) return null;
    if (x.protocol === 'https:' && (x.host === 'claude.ai' || x.host === 'claude.com') && x.pathname === '/api/mcp/auth_callback' && !x.search) return x.origin + x.pathname;
    // Claude Code 는 내 PC 의 임시 포트로 돌아온다 — 포트는 매번 달라서 비교에서 뺀다
    if (x.protocol === 'http:' && (x.hostname === 'localhost' || x.hostname === '127.0.0.1')) return 'loopback:' + x.hostname + x.pathname;
  } catch (e) { /* 주소가 아님 */ }
  return null;
}

function createApp({ store, verifyIdToken, now = Date.now, firebaseConfig = {} }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: '200kb' }));
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));
  app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next(); });
  app.use((err, req, res, next) => { if (err) return res.status(400).json({ error: 'invalid_request', error_description: 'bad body' }); next(); });

  const base = (req) => process.env.MCP_BASE_URL || `${req.protocol}://${req.get('host')}`;
  const oauthErr = (res, code, error, desc) => res.status(code).json({ error, error_description: desc });

  // ── 안내 문서 ────────────────────────────────────────────
  const resourceMeta = (req, res) => res.json({
    resource: base(req) + '/mcp',
    authorization_servers: [base(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'iERP'
  });
  app.get('/.well-known/oauth-protected-resource', resourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMeta);
  const asMeta = (req, res) => res.json({
    issuer: base(req),
    authorization_endpoint: base(req) + '/authorize',
    token_endpoint: base(req) + '/token',
    registration_endpoint: base(req) + '/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE]
  });
  app.get('/.well-known/oauth-authorization-server', asMeta);
  app.get('/.well-known/oauth-authorization-server/mcp', asMeta);
  app.get('/.well-known/openid-configuration', asMeta);

  // ── 클로드 등록 ──────────────────────────────────────────
  app.post('/register', async (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 5 || !uris.every(redirectKey)) return oauthErr(res, 400, 'invalid_redirect_uri', 'only Claude callback URLs are accepted');
    const clientId = 'c_' + rand(18);
    const client = { redirectUris: uris, name: String(b.client_name || '').slice(0, 80), createdAt: now() };
    await store.putClient(clientId, client);
    res.status(201).json({
      client_id: clientId, client_id_issued_at: Math.floor(now() / 1000), client_name: client.name,
      redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none'
    });
  });

  /** 허용 요청이 올바른지 본다. 틀리면 글자로 까닭을 돌려준다(돌아갈 주소를 믿을 수 없으므로 화면에 보임). */
  async function checkAuthRequest(q) {
    const client = q.client_id && await store.getClient(String(q.client_id));
    if (!client) return { bad: '등록되지 않은 연결입니다. 클로드에서 커넥터를 지우고 다시 추가해 주세요.' };
    const key = redirectKey(String(q.redirect_uri || ''));
    if (!key || !client.redirectUris.some((u) => redirectKey(u) === key)) return { bad: '돌아갈 주소가 등록된 것과 다릅니다.' };
    if (q.response_type !== 'code') return { bad: '지원하지 않는 요청입니다 (response_type).' };
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge || ''))) return { bad: '지원하지 않는 요청입니다 (PKCE S256 필요).' };
    return {
      ok: {
        response_type: 'code', code_challenge_method: 'S256', // 허용 화면이 이 묶음을 그대로 되돌려 보내 다시 검사받는다
        client_id: String(q.client_id), redirect_uri: String(q.redirect_uri), state: String(q.state || '').slice(0, 2000),
        code_challenge: String(q.code_challenge), resource: String(q.resource || '').slice(0, 300), client_name: client.name
      }
    };
  }

  // ── 로그인·허용 화면 ─────────────────────────────────────
  app.get('/authorize', async (req, res) => {
    const r = await checkAuthRequest(req.query);
    const nonce = rand(16);
    res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}' https://www.gstatic.com; style-src 'nonce-${nonce}'; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.status(r.ok ? 200 : 400).type('html').send(loginPage({ nonce, request: r.ok || null, problem: r.bad || '', firebaseConfig }));
  });

  /** 로그인 화면이 보낸 Firebase 로그인 증표 → iERP 계정. iERP 계정(@ierp.local)만 받는다. */
  async function userOf(idToken) {
    let t;
    try { t = await verifyIdToken(String(idToken || '')); } catch (e) { return null; }
    const email = String((t && t.email) || '').toLowerCase();
    if (!email.endsWith('@ierp.local')) return null;
    const idx = await store.getEmailIndex(email); // safeId 는 대소문자가 섞여 있어 색인에서 원래 값을 찾는다 (auth.js 와 같음)
    const safeId = (idx && idx.safeId) || null;
    if (!safeId || (safeId + '@ierp.local').toLowerCase() !== email) return null;
    const doc = await store.getUser(safeId);
    if (!doc) return null;
    return { safeId, displayId: doc.displayId || safeId, companies: (doc.companies || []).map((c) => ({ id: c.id, name: c.company || '(이름 없음)' })) };
  }

  app.post('/authorize/companies', async (req, res) => {
    const u = await userOf(req.body && req.body.id_token);
    if (!u) return res.status(401).json({ error: 'iERP 계정을 확인하지 못했습니다.' });
    res.json({ id: u.displayId, companies: u.companies });
  });

  app.post('/authorize/approve', async (req, res) => {
    const b = req.body || {};
    const u = await userOf(b.id_token);
    if (!u) return res.status(401).json({ error: 'iERP 계정을 확인하지 못했습니다.' });
    const r = await checkAuthRequest(b.request || {});
    if (!r.ok) return res.status(400).json({ error: r.bad });
    if (!u.companies.length) return res.status(403).json({ error: '이 계정에 회사가 없습니다.' });
    const code = rand();
    await store.putCode(sha(code), {
      clientId: r.ok.client_id, redirectUri: r.ok.redirect_uri, challenge: r.ok.code_challenge,
      safeId: u.safeId, exp: now() + CODE_TTL
    });
    const back = new URL(r.ok.redirect_uri);
    back.searchParams.set('code', code);
    if (r.ok.state) back.searchParams.set('state', r.ok.state);
    res.json({ redirect: back.toString() });
  });

  // ── 토큰 ─────────────────────────────────────────────────
  async function issue(res, { safeId, companyId, clientId, family }) {
    const access = rand(), refresh = rand();
    const common = { safeId, clientId, family, ...(companyId ? { companyId } : {}) }; // companyId 는 회사 하나에 묶던 옛 연결에만 있다
    await store.putToken(sha(access), { ...common, kind: 'access', exp: now() + ACCESS_TTL });
    await store.putToken(sha(refresh), { ...common, kind: 'refresh', exp: now() + REFRESH_TTL });
    res.json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: SCOPE });
  }

  app.post('/token', async (req, res) => {
    const b = req.body || {};
    if (b.grant_type === 'authorization_code') {
      const c = b.code && await store.takeCode(sha(b.code)); // 한 번만 쓸 수 있다
      if (!c || c.exp < now()) return oauthErr(res, 400, 'invalid_grant', 'code is invalid or expired');
      if (c.clientId !== b.client_id || c.redirectUri !== b.redirect_uri) return oauthErr(res, 400, 'invalid_grant', 'client or redirect_uri mismatch');
      const v = String(b.code_verifier || '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || crypto.createHash('sha256').update(v).digest('base64url') !== c.challenge) return oauthErr(res, 400, 'invalid_grant', 'PKCE verification failed');
      return issue(res, { safeId: c.safeId, clientId: c.clientId, family: rand(12) });
    }
    if (b.grant_type === 'refresh_token') {
      const t = b.refresh_token && await store.takeToken(sha(b.refresh_token)); // 쓰면 사라지고 새것을 준다
      if (!t || t.kind !== 'refresh' || t.exp < now() || (b.client_id && b.client_id !== t.clientId)) return oauthErr(res, 400, 'invalid_grant', 'refresh token is invalid or expired');
      return issue(res, t);
    }
    return oauthErr(res, 400, 'unsupported_grant_type', 'authorization_code or refresh_token');
  });

  // ── MCP ──────────────────────────────────────────────────
  async function who(req) {
    const m = /^Bearer\s+([A-Za-z0-9_-]{20,})$/i.exec(req.get('authorization') || '');
    const t = m && await store.getToken(sha(m[1]));
    if (!t || t.kind !== 'access' || t.exp < now()) return null;
    // 회사 목록은 호출할 때마다 계정에서 새로 읽는다 — 회사를 만들거나 지우면 바로 따라간다
    const doc = await store.getUser(t.safeId);
    let companies = ((doc && doc.companies) || []).map((c) => ({ id: c.id, name: c.company || '(이름 없음)', alias: aliasList(c.alias) }));
    if (t.companyId) companies = companies.filter((c) => c.id === t.companyId); // 옛 연결은 그때 고른 회사 하나만
    if (!companies.length) return null;
    return { safeId: t.safeId, companies };
  }
  const deny = (req, res) => res.status(401)
    .set('WWW-Authenticate', `Bearer resource_metadata="${base(req)}/.well-known/oauth-protected-resource", scope="${SCOPE}"`)
    .json({ error: 'invalid_token', error_description: 'sign in to iERP' });

  async function rpc(msg, user) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id === undefined ? null : msg.id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
    if (msg.id === undefined || msg.id === null) return null; // 알림(notifications/…)에는 답하지 않는다
    const p = msg.params || {};
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ierp', title: 'iERP', version: '1.0.0' },
          instructions: INSTRUCTIONS
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        if (!TOOLS.some((t) => t.name === p.name)) return fail(-32602, 'Unknown tool: ' + p.name);
        try {
          const out = await callTool(store, user, p.name, p.arguments, now);
          return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], isError: false });
        } catch (e) {
          if (!(e instanceof ToolError)) console.error('[tool]', p.name, e);
          const text = e instanceof ToolError ? e.message : 'iERP 에서 처리하지 못했습니다. 잠시 뒤에 다시 해 주세요.';
          return reply({ content: [{ type: 'text', text }], isError: true });
        }
      }
      case 'resources/list': return reply({ resources: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default: return fail(-32601, 'Method not found: ' + msg.method);
    }
  }

  app.post('/mcp', async (req, res) => {
    const user = await who(req);
    if (!user) return deny(req, res);
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.slice(0, 20).map((m) => rpc(m, user)))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const out = await rpc(body, user);
    return out ? res.json(out) : res.status(202).end();
  });
  // 서버가 먼저 말을 거는 통로(SSE)와 세션은 쓰지 않는다
  app.all('/mcp', async (req, res) => { if (!(await who(req))) return deny(req, res); res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } }); });

  app.get('/', (req, res) => res.type('text').send('iERP connector for Claude. Add ' + base(req) + '/mcp as a custom connector.'));
  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err, req, res, next) => { console.error('[app]', err); res.status(500).json({ error: 'server_error' }); }); // eslint-disable-line no-unused-vars
  return app;
}

module.exports = { createApp, redirectKey, sha };
