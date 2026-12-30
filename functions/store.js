// store.js — 저장소 두 가지: 시험용(메모리)과 운영용(Firestore)
// 두 저장소는 같은 함수를 갖는다. 시험은 메모리 저장소로 돌린다.
'use strict';

function memoryStore(seed) {
  const s = Object.assign({ users: {}, emailIndex: {}, customers: {}, products: {}, purchases: {}, sales: {}, drafts: {}, clients: {}, codes: {}, tokens: {} }, seed || {});
  const key = (a, b) => a + '/' + b;
  const col = (root, a, b) => (root[key(a, b)] = root[key(a, b)] || {});
  let n = 0;
  return {
    _state: s,
    async getUser(safeId) { return s.users[safeId] || null; },
    async getEmailIndex(emailLower) { return s.emailIndex[emailLower] || null; },
    async listCustomers(a, b) { return Object.entries(col(s.customers, a, b)).map(([id, d]) => ({ id, ...d })); },
    async listProducts(a, b) { return Object.entries(col(s.products, a, b)).map(([id, d]) => ({ id, ...d })); },
    async listStockSources(a, b) {
      const all = (root) => Object.entries(col(root, a, b)).map(([id, d]) => ({ id, ...d }));
      return { products: all(s.products), purchases: all(s.purchases), sales: all(s.sales), drafts: all(s.drafts) };
    },
    async listDrafts(a, b) { return Object.entries(col(s.drafts, a, b)).map(([id, d]) => ({ id, ...d })).sort((x, y) => y.createdAt - x.createdAt); },
    async getDraft(a, b, id) { const d = col(s.drafts, a, b)[id]; return d ? { id, ...d } : null; },
    async addDraft(a, b, d) { const id = 'd' + (++n); col(s.drafts, a, b)[id] = { ...d, createdAt: Date.now() + n }; return id; },
    async updateDraft(a, b, id, d) { Object.assign(col(s.drafts, a, b)[id], d); },
    async deleteDraft(a, b, id) { delete col(s.drafts, a, b)[id]; },
    async putClient(id, d) { s.clients[id] = d; },
    async getClient(id) { return s.clients[id] || null; },
    async putCode(h, d) { s.codes[h] = d; },
    async takeCode(h) { const d = s.codes[h] || null; delete s.codes[h]; return d; },
    async putToken(h, d) { s.tokens[h] = d; },
    async getToken(h) { return s.tokens[h] || null; },
    async takeToken(h) { const d = s.tokens[h] || null; delete s.tokens[h]; return d; },
    async deleteTokensOf(familyId) { for (const [h, d] of Object.entries(s.tokens)) if (d.family === familyId) delete s.tokens[h]; }
  };
}

// 재고 계산에 필요한 칸만 읽는다 (functions/lib/stock-calc.js 가 쓰는 칸). 거래처·금액·메모 칸은 가져오지 않는다.
const STOCK_FIELDS = {
  products: ['code', 'name', 'spec', 'alias', 'unit', 'initStock', 'initStockRemaining', 'safeStock', 'price'],
  lines: ['productId', 'item', 'spec', 'qty', 'date', 'legacy', 'remainingQty', 'unitPrice', 'draftId']
};

/** 운영용. iERP 자료는 읽기만(거래처·품목·재고 계산용 매입·매출 줄), 쓰기는 aiDrafts 와 연결 정보(mcp*)뿐이다. */
function firestoreStore(db, FieldValue) {
  const co = (safeId, cid, name) => db.collection(`users/${safeId}/companies/${cid}/${name}`);
  const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const one = async (ref) => { const s = await ref.get(); return s.exists ? s.data() : null; };
  const take = (ref) => db.runTransaction(async (tx) => { const s = await tx.get(ref); if (!s.exists) return null; tx.delete(ref); return s.data(); });
  const withTtl = (d) => ({ ...d, expireAt: new Date(d.exp) }); // Firestore TTL 정책을 expireAt 에 걸면 지난 것이 저절로 지워진다
  return {
    async getUser(safeId) { return one(db.collection('users').doc(safeId)); },
    async getEmailIndex(emailLower) { return one(db.collection('emailIndex').doc(emailLower)); },
    async listCustomers(a, b) { return rows(await co(a, b, 'customers').select('name').get()); },
    async listProducts(a, b) { return rows(await co(a, b, 'products').select('name', 'spec', 'alias').get()); },
    async listStockSources(a, b) {
      const [p, pu, sa, dr] = await Promise.all([
        co(a, b, 'products').select(...STOCK_FIELDS.products).get(),
        co(a, b, 'purchases').select(...STOCK_FIELDS.lines).get(),
        co(a, b, 'sales').select(...STOCK_FIELDS.lines.filter((f) => f !== 'remainingQty' && f !== 'unitPrice')).get(),
        co(a, b, 'aiDrafts').select('source', 'kind', 'items').get() // 휴대폰 스캔 입출고
      ]);
      return { products: rows(p), purchases: rows(pu), sales: rows(sa), drafts: rows(dr) };
    },
    async listDrafts(a, b) { return rows(await co(a, b, 'aiDrafts').orderBy('createdAt', 'desc').get()); },
    async getDraft(a, b, id) { const d = await one(co(a, b, 'aiDrafts').doc(id)); return d ? { id, ...d } : null; },
    async addDraft(a, b, d) { const ref = await co(a, b, 'aiDrafts').add({ ...d, createdAt: FieldValue.serverTimestamp() }); return ref.id; },
    async updateDraft(a, b, id, d) { await co(a, b, 'aiDrafts').doc(id).update(d); },
    async deleteDraft(a, b, id) { await co(a, b, 'aiDrafts').doc(id).delete(); },
    async putClient(id, d) { await db.collection('mcpClients').doc(id).set(d); },
    async getClient(id) { return one(db.collection('mcpClients').doc(id)); },
    async putCode(h, d) { await db.collection('mcpCodes').doc(h).set(withTtl(d)); },
    async takeCode(h) { return take(db.collection('mcpCodes').doc(h)); },
    async putToken(h, d) { await db.collection('mcpTokens').doc(h).set(withTtl(d)); },
    async getToken(h) { return one(db.collection('mcpTokens').doc(h)); },
    async takeToken(h) { return take(db.collection('mcpTokens').doc(h)); },
    async deleteTokensOf(familyId) {
      const snap = await db.collection('mcpTokens').where('family', '==', familyId).get();
      const batch = db.batch(); snap.docs.forEach((d) => batch.delete(d.ref)); await batch.commit();
    }
  };
}

module.exports = { memoryStore, firestoreStore };
