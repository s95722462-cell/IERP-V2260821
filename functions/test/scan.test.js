'use strict';
// 휴대폰 스캔 입출고(source:'scan')와 커넥터: 재고 조회에는 들어가고, 클로드가 고치거나 버리지는 못한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { callTool } = require('../tools');

function fakeStore() {
  const drafts = [{ id: 'd1', source: 'scan', kind: 'purchase', items: [{ productId: 'p1', item: 'A', spec: '', qty: 4 }] }];
  return {
    drafts,
    async listStockSources() { return { products: [{ id: 'p1', name: 'A', spec: '', initStock: 1 }], purchases: [], sales: [], drafts }; },
    async getDraft(a, b, id) { return drafts.find((d) => d.id === id) || null; },
    async deleteDraft() { throw new Error('지우면 안 된다'); }, async updateDraft() { throw new Error('고치면 안 된다'); }
  };
}
const who = { safeId: 's', companies: [{ id: 'c', name: '회사' }] };

test('get_stock 은 스캔 입고를 바로 센다 (화면 재고현황과 같은 숫자)', async () => {
  const r = await callTool(fakeStore(), who, 'get_stock', { query: 'A' }, () => Date.now());
  assert.equal(r.items[0].qty, 5);
});
test('스캔 전표는 클로드에서 버리거나 고칠 수 없다', async () => {
  for (const name of ['discard_draft', 'update_draft'])
    await assert.rejects(callTool(fakeStore(), who, name, { draft_id: 'd1', kind: 'purchase', partner_name: 'x', items: [{ name: 'A', qty: 1 }] }, () => Date.now()), /휴대폰 스캔/);
});
