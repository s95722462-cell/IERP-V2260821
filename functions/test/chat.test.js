// npm test  — Claude 를 부르지 않고(가짜 클라이언트) 중계 로직만 시험한다.
const test = require('node:test');
const assert = require('node:assert');
const { runChat, sanitize, buildRequest, SCHEMA, MODEL, LIMITS } = require('../chat');

const fake = (parsed, extra = {}) => {
  const calls = [];
  return { calls, messages: { parse: async (req) => { calls.push(req); return { stop_reason: 'end_turn', parsed_output: parsed, usage: { input_tokens: 100, output_tokens: 20 }, ...extra }; } } };
};
const base = { text: '유니테크에 MR-J4-10B 2대 매출', today: '2026-12-19', customers: [{ id: 'c1', name: '유니테크' }], products: [{ id: 'p1', name: 'MR-J4-10B', spec: '100W', price: 777123 }] };
const draft = { kind: 'sale', date: '2026-12-19', partner_id: 'c1', partner_name: '유니테크', items: [{ product_id: 'p1', name: 'MR-J4-10B', spec: '100W', qty: 2, unit_price: -1, is_return: false }], memo: '' };

test('요청 모양: 모델·낮은 노력·구조화 출력·목록·오늘 날짜', async () => {
  const c = fake({ action: 'draft', target: 'update', reply: '만들었습니다', draft });
  const out = await runChat(c, base);
  const req = c.calls[0];
  assert.equal(req.model, MODEL);
  assert.equal(req.output_config.effort, 'low');
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.ok(!('thinking' in req) && !('temperature' in req), 'Opus 5.5 는 thinking 끄기·temperature 를 받지 않는다');
  assert.match(req.system[1].text, /c1\t유니테크/);
  assert.match(req.system[1].text, /p1\tMR-J4-10B\t100W/);
  assert.ok(!/777123/.test(JSON.stringify(req)), '기준단가는 AI 에 보내지 않는다');
  assert.equal(req.system[1].cache_control.type, 'ephemeral');
  const last = req.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.match(last.content, /오늘 날짜: 2026-12-19/);
  assert.match(last.content, /유니테크에 MR-J4-10B 2대 매출/);
  assert.deepEqual(out.draft, draft);
  assert.equal(out.action, 'draft');
  assert.equal(out.target, 'new', '현재 초안이 없으면 update 라고 해도 new');
  assert.deepEqual(out.tokens, { in: 100, out: 20, cacheRead: 0, cacheWrite: 0 });
});

test('되묻기·잡담이면 초안을 돌려주지 않는다', async () => {
  for (const action of ['ask', 'chat']) {
    const out = await runChat(fake({ action, reply: '어느 유니테크인가요?', draft }), base);
    assert.equal(out.draft, null);
    assert.equal(out.action, action);
  }
});

test('고치기: 현재 초안과 앞선 대화가 함께 간다, 대화는 user 로 시작', async () => {
  const c = fake({ action: 'draft', target: 'update', reply: '고쳤습니다', draft });
  const out = await runChat(c, { ...base, text: '수량 3대로 바꿔', draft, history: [{ role: 'assistant', text: '앞 대답' }, { role: 'user', text: '처음 말' }, { role: 'assistant', text: '만들었습니다' }] });
  const m = c.calls[0].messages;
  assert.equal(m[0].role, 'user');
  assert.equal(m.length, 3);
  assert.match(m.at(-1).content, /"partner_id":"c1"/);
  assert.equal(out.target, 'update');
});

test('빈 말은 거절, 긴 입력과 많은 목록은 잘라 낸다', async () => {
  assert.throws(() => sanitize({ text: '   ' }), /비어/);
  const s = sanitize({ text: 'x'.repeat(5000), customers: Array.from({ length: 5000 }, (_, i) => ({ id: 'c' + i, name: 'n'.repeat(300) })), products: [{ id: '', name: 'x' }, { name: 'y' }, null], history: Array.from({ length: 30 }, () => ({ role: 'user', text: 'h' })), today: '내일' });
  assert.equal(s.text.length, LIMITS.text);
  assert.equal(s.customers.length, LIMITS.customers);
  assert.equal(s.customers[0].name.length, LIMITS.name);
  assert.equal(s.products.length, 0);
  assert.equal(s.history.length, LIMITS.history);
  assert.match(s.today, /^\d{4}-\d{2}-\d{2}$/);
});

test('거절·끊김이면 안내문을 돌려주고 초안은 없다', async () => {
  const r = await runChat(fake(null, { stop_reason: 'refusal' }), base);
  assert.equal(r.draft, null); assert.equal(r.action, 'chat');
  const m = await runChat(fake(null, { stop_reason: 'max_tokens' }), base);
  assert.equal(m.draft, null); assert.match(m.reply, /끊겼/);
});

test('출력 틀: 모든 객체가 additionalProperties false 이고 모든 칸이 required', () => {
  const walk = (s) => {
    if (s.type === 'object') { assert.equal(s.additionalProperties, false); assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort()); Object.values(s.properties).forEach(walk); }
    if (s.type === 'array') walk(s.items);
  };
  walk(SCHEMA);
  assert.equal(buildRequest(sanitize(base)).max_tokens, 4000);
});
