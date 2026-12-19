// chat.js — 말(글)을 매출·매입 전표 초안으로 바꾸는 부분.
// Firebase 와 떼어 놓아서 가짜 클라이언트로 시험할 수 있다 (test/chat.test.js).
const { jsonSchemaOutputFormat } = require('@anthropic-ai/sdk/helpers/json-schema');

const MODEL = 'claude-opus-5-5';

// 요청 크기 한도 — 한 번의 호출 비용이 예상 밖으로 커지지 않게 한다.
const LIMITS = { text: 1000, customers: 3000, products: 5000, history: 8, name: 80 };

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'target', 'reply', 'draft'],
  properties: {
    action: {
      type: 'string',
      enum: ['draft', 'ask', 'chat'],
      description: 'draft = 전표 초안을 만들었거나 고쳤다. ask = 정보가 모자라거나 헷갈려서 되묻는다. chat = 전표와 상관없는 말이다.'
    },
    target: {
      type: 'string',
      enum: ['new', 'update'],
      description: 'update = 함께 주어진 현재 초안을 고친 것. new = 새 거래의 초안(현재 초안이 없을 때도 new).'
    },
    reply: { type: 'string', description: '사용자에게 보여 줄 한국어 한두 문장.' },
    draft: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'date', 'partner_id', 'partner_name', 'items', 'memo'],
      properties: {
        kind: { type: 'string', enum: ['sale', 'purchase'] },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        partner_id: { type: 'string', description: '거래처 목록의 id. 목록에 없으면 빈 문자열.' },
        partner_name: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['product_id', 'name', 'spec', 'qty', 'unit_price', 'is_return'],
            properties: {
              product_id: { type: 'string', description: '품목 목록의 id. 목록에 없으면 빈 문자열.' },
              name: { type: 'string' },
              spec: { type: 'string' },
              qty: { type: 'number', description: '항상 양수.' },
              unit_price: { type: 'number', description: '부가세를 뺀 단가(원). 사용자가 값을 말하지 않았으면 -1.' },
              is_return: { type: 'boolean', description: '반품(매출 취소)이면 true.' }
            }
          }
        },
        memo: { type: 'string' }
      }
    }
  }
};

const SYSTEM = `당신은 소규모 유통·제조 회사가 쓰는 ERP 의 전표 입력 도우미입니다. 사용자가 말이나 글로 거래를 알려 주면 매출 전표 또는 매입 전표의 초안을 만듭니다. 초안은 사람이 화면에서 확인한 뒤에야 정식 전표가 되므로, 당신의 일은 들은 내용을 정확히 옮기는 것입니다.

지켜야 할 것과 그 이유:

- 사용자가 말하지 않은 값은 만들지 않습니다. 장부에 들어갈 숫자라서, 그럴듯한 추측은 틀린 전표가 됩니다. 단가를 말하지 않았으면 unit_price 를 -1 로 두세요. 화면이 그 거래처의 최근 단가를 대신 채워 줍니다.
- 거래처와 품목은 아래 목록에서 찾아 id 를 넣습니다. 음성 인식으로 들어온 글이라 띄어쓰기, 하이픈, 발음대로 적힌 형명("엠알 제이포" → "MR-J4")이 다를 수 있으니 같은 것을 가리키는지 판단하세요.
- 목록에 맞는 후보가 둘 이상이고 어느 것인지 가릴 수 없으면 action 을 ask 로 하고, 후보를 보여 주며 되물으세요. 잘못 고른 거래처로 전표가 만들어지는 것보다 한 번 묻는 편이 낫습니다.
- 목록에 없는 거래처나 품목이면 id 는 빈 문자열, 이름은 사용자가 말한 대로 넣고, reply 에서 "목록에 없어 새로 등록이 필요하다"고 알려 주세요.
- "매출·판매·납품·출고"는 sale, "매입·구매·입고·들어왔다"는 purchase 입니다. 어느 쪽인지 알 수 없으면 되물으세요.
- 날짜를 말하지 않았으면 오늘 날짜를 씁니다. "어제", "지난 금요일" 같은 말은 오늘 날짜를 기준으로 계산하세요.
- 금액은 부가세를 뺀 단가(원)로 넣습니다. "35만 원"은 350000 입니다. "부가세 포함"이라고 하면 1.1 로 나눠 넣고 reply 에 그렇게 했다고 적으세요. 합계 금액만 말했으면 수량으로 나눠 단가를 구하세요.
- 사용자가 "수량 3대로 바꿔", "단가 32만으로"처럼 고치라고 하면, 함께 주어진 현재 초안을 고쳐서 초안 전체를 다시 돌려주고 target 을 update 로 하세요. 다른 거래를 새로 말한 것이면 target 은 new 입니다. 현재 초안을 덮어쓰면 앞서 만든 전표가 사라지므로, 새 거래인지 고치는 것인지 가려 주세요.
- action 이 ask 나 chat 이면 draft 는 쓰이지 않습니다. 현재 초안이 있으면 그대로 돌려주고, 없으면 kind "sale", 오늘 날짜, 빈 값으로 채우세요.
- reply 는 한국어 한두 문장으로, 무엇을 만들었는지(거래처·품목·수량)와 확인이 필요한 점만 말합니다.
- 전표 입력과 상관없는 요청(조회, 계산, 잡담)이면 action 을 chat 으로 하고, 지금은 매출·매입 입력만 도울 수 있다고 짧게 알려 주세요.`;

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

/** 화면이 보낸 값을 그대로 믿지 않고 모양과 크기를 맞춘다. */
function sanitize(input) {
  const d = input && typeof input === 'object' ? input : {};
  const text = clip(d.text, LIMITS.text).trim();
  if (!text) throw Object.assign(new Error('말한 내용이 비어 있습니다.'), { code: 'invalid-argument' });
  const customers = (Array.isArray(d.customers) ? d.customers : []).slice(0, LIMITS.customers)
    .map((c) => ({ id: clip(c && c.id, 64), name: clip(c && c.name, LIMITS.name) })).filter((c) => c.id && c.name);
  const products = (Array.isArray(d.products) ? d.products : []).slice(0, LIMITS.products)
    .map((p) => ({ id: clip(p && p.id, 64), name: clip(p && p.name, LIMITS.name), spec: clip(p && p.spec, LIMITS.name) }))
    .filter((p) => p.id && p.name);
  const history = (Array.isArray(d.history) ? d.history : []).slice(-LIMITS.history)
    .map((h) => ({ role: h && h.role === 'assistant' ? 'assistant' : 'user', text: clip(h && h.text, LIMITS.text) }))
    .filter((h) => h.text);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(d.today || '') ? d.today : new Date().toISOString().slice(0, 10);
  let draft = null;
  if (d.draft && typeof d.draft === 'object') draft = JSON.parse(clip(JSON.stringify(d.draft), 6000).replace(/[^}\]]*$/, '') || 'null');
  return { text, customers, products, history, today, draft };
}

function buildRequest(inp) {
  const lists = '거래처 목록 (id\t이름)\n' + (inp.customers.map((c) => `${c.id}\t${c.name}`).join('\n') || '(없음)')
    + '\n\n품목 목록 (id\t품목명\t규격)\n' + (inp.products.map((p) => `${p.id}\t${p.name}\t${p.spec}`).join('\n') || '(없음)');
  const messages = [];
  // 앞선 대화: 같은 역할이 이어져도 API 가 한 차례로 합쳐 준다. 첫 메시지는 user 여야 한다.
  const hist = inp.history.slice();
  while (hist.length && hist[0].role !== 'user') hist.shift();
  hist.forEach((h) => messages.push({ role: h.role, content: h.text }));
  messages.push({
    role: 'user',
    content: `오늘 날짜: ${inp.today}\n현재 초안: ${inp.draft ? JSON.stringify(inp.draft) : '없음'}\n\n사용자가 한 말:\n${inp.text}`
  });
  return {
    model: MODEL,
    max_tokens: 4000,
    // 받아 적는 일이라 낮은 노력으로 충분하고, 그래야 대답이 빠르다.
    output_config: { effort: 'low', format: jsonSchemaOutputFormat(SCHEMA) },
    system: [
      { type: 'text', text: SYSTEM },
      // 목록은 대화 중 바뀌지 않으므로 여기까지 캐시한다(목록이 짧으면 캐시되지 않을 뿐 문제는 없다).
      { type: 'text', text: lists, cache_control: { type: 'ephemeral' } }
    ],
    messages
  };
}

/** client = Anthropic 클라이언트(시험에서는 가짜). 돌려주는 값은 화면이 그대로 쓴다. */
async function runChat(client, rawInput) {
  const inp = sanitize(rawInput);
  const res = await client.messages.parse(buildRequest(inp));
  const usage = res.usage || {};
  const tokens = { in: usage.input_tokens || 0, out: usage.output_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0, cacheWrite: usage.cache_creation_input_tokens || 0 };
  if (res.stop_reason === 'refusal') return { action: 'chat', reply: '이 요청은 AI 가 처리하지 못했습니다. 전표 내용을 다시 말씀해 주세요.', draft: null, tokens };
  const out = res.parsed_output;
  if (!out || res.stop_reason === 'max_tokens') return { action: 'chat', reply: 'AI 대답이 끊겼습니다. 품목 수를 줄여서 다시 말씀해 주세요.', draft: null, tokens };
  return { action: out.action, target: out.target === 'update' && inp.draft ? 'update' : 'new', reply: out.reply, draft: out.action === 'draft' ? out.draft : null, tokens };
}

module.exports = { runChat, sanitize, buildRequest, SCHEMA, MODEL, LIMITS };
