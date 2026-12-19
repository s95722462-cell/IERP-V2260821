// tools.js — 클로드에게 내주는 기능 6개 (iERP 커넥터)
//
// 원칙
//  · 장부(매출·매입·재고)는 읽지도 쓰지도 않는다. 쓰는 곳은 「AI 임시 전표」(aiDrafts) 뿐이고,
//    사람이 iERP 에서 확인·저장해야 정식 전표가 된다.
//  · 클로드에게 나가는 것은 거래처·품목의 id·이름·규격과 임시 전표 내용뿐이다.
//    단가·원가·재고·사업자번호·연락처는 내보내지 않는다.
//  · 클로드가 준 id 는 실제 목록에 있을 때만 믿는다.
//  · 한 계정에 회사가 여럿이면, 어느 회사인지 정해지지 않은 채로는 아무것도 만들지 않는다.
'use strict';

const MAX_DRAFTS = 100;
const MAX_ITEMS = 50;

const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_/.,()·]/g, '');
const normText = norm;
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

function todayKst(now) {
  return new Date(now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

class ToolError extends Error {}

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    product_id: { type: 'string', description: 'find_products 로 찾은 품목 id. 목록에 없는 품목이면 빈 문자열.' },
    name: { type: 'string', description: '품목명. 목록에서 찾았으면 그 이름 그대로.' },
    spec: { type: 'string', description: '규격. 없으면 빈 문자열.' },
    qty: { type: 'number', description: '수량(양수).' },
    unit_price: { type: 'number', description: '부가세를 뺀 단가(원). 사용자가 단가를 말하지 않았으면 이 칸을 넣지 않는다 — iERP 가 최근 거래 단가로 채운다. 지어내지 않는다.' },
    is_return: { type: 'boolean', description: '매출 반품이면 true.' }
  },
  required: ['name', 'qty']
};

const COMPANY = { type: 'string', description: '어느 회사(내 사업장)의 일인지 — list_companies 가 준 id, 또는 사용자가 말한 회사 이름·부르는 이름 그대로(바꾸거나 풀어 쓰지 않는다). 계정에 회사가 하나뿐이면 넣지 않아도 된다. 회사가 여럿인데 사용자가 말하지 않았으면 짐작하지 말고 사용자에게 물어본다.' };

const DRAFT_PROPS = {
  company: COMPANY,
  kind: { type: 'string', enum: ['sale', 'purchase', 'quote'], description: 'sale = 매출(판 것), purchase = 매입(산 것), quote = 견적서(아직 팔지 않았고 값을 제시하는 것 — "견적", "견적서"라고 말하면 이것).' },
  date: { type: 'string', description: '거래 날짜 YYYY-MM-DD. 사용자가 말하지 않았으면 넣지 않는다(오늘로 들어감).' },
  partner_id: { type: 'string', description: 'find_customers 로 찾은 거래처 id. 목록에 없으면 빈 문자열.' },
  partner_name: { type: 'string', description: '거래처 이름. 목록에서 찾았으면 그 이름 그대로.' },
  items: { type: 'array', minItems: 1, maxItems: MAX_ITEMS, items: ITEM_SCHEMA },
  memo: { type: 'string', description: '비고. 없으면 넣지 않는다. 견적서에서는 사용자가 말한 납기·유효기간·지불조건·참고사항을 여기에 적는다(견적서의 참고사항 칸에 들어간다).' },
  said: { type: 'string', description: '사용자가 한 말을 그대로(확인 화면에 전표와 나란히 보여 준다).' }
};

const TOOLS = [
  {
    name: 'list_companies',
    title: '내 회사 목록',
    description: '이 iERP 계정에 있는 회사(내 사업장)의 id·이름·부르는 이름(alias)을 보여 준다. 회사가 여럿일 때 어느 회사에 전표를 넣을지 정하는 데 쓴다. 부르는 이름은 사용자가 그 회사를 가리킬 때 쓰기로 정한 말이며, 다른 회사의 정식 이름과 같아 보여도 부르는 이름이 먼저다.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'find_customers',
    title: '거래처 찾기',
    description: 'iERP 에 등록된 거래처를 이름으로 찾는다. id 와 이름만 돌려준다. 임시 전표를 만들기 전에 거래처 id 를 찾을 때 쓴다.',
    inputSchema: { type: 'object', properties: { company: COMPANY, query: { type: 'string', description: '거래처 이름의 일부. 예: "유니테크"' } }, required: ['query'] },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'find_products',
    title: '품목 찾기',
    description: 'iERP 에 등록된 품목을 품목명·규격·부르는 이름으로 찾는다. id·이름·규격(있으면 부르는 이름)만 돌려준다(단가·재고는 없음). 임시 전표를 만들기 전에 품목 id 를 찾을 때 쓴다.',
    inputSchema: { type: 'object', properties: { company: COMPANY, query: { type: 'string', description: '품목명이나 규격의 일부. 띄어 쓰면 모두 들어 있는 것만. 예: "MR-J4 10B"' } }, required: ['query'] },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'list_drafts',
    title: '임시 전표 목록',
    description: 'iERP 에서 사람의 확인을 기다리는 AI 임시 전표·임시 견적을 보여 준다. company 를 넣지 않으면 모든 회사의 것을 보여 준다. 정식 전표(장부)는 여기에 없다.',
    inputSchema: { type: 'object', properties: { company: COMPANY } },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'create_draft',
    title: '임시 전표 만들기',
    description: '매출·매입의 AI 임시 전표, 또는 견적서의 임시 견적을 하나 만든다. 장부·재고에는 들어가지 않으며, 사용자가 iERP 에서 「확인」을 눌러 저장해야 정식 전표(견적서)가 된다. 견적서의 인쇄·PDF 는 iERP 화면에서 한다.',
    inputSchema: { type: 'object', properties: DRAFT_PROPS, required: ['kind', 'partner_name', 'items'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'update_draft',
    title: '임시 전표 고치기',
    description: '아직 확인하지 않은 AI 임시 전표·임시 견적을 고친다. 고친 뒤의 전표 전체를 다시 보낸다(보낸 내용으로 바뀐다). 정식 전표는 고칠 수 없다.',
    inputSchema: { type: 'object', properties: { draft_id: { type: 'string', description: 'create_draft 나 list_drafts 가 준 id.' }, ...DRAFT_PROPS }, required: ['draft_id', 'kind', 'partner_name', 'items'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'discard_draft',
    title: '임시 전표 버리기',
    description: '아직 확인하지 않은 AI 임시 전표·임시 견적을 버린다. 장부에는 영향이 없다. 정식 전표는 지울 수 없다.',
    inputSchema: { type: 'object', properties: { company: COMPANY, draft_id: { type: 'string' } }, required: ['draft_id'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }
];

const INSTRUCTIONS = [
  'iERP(매출·매입 관리)의 「AI 임시 전표」와 견적서의 임시 견적을 만드는 커넥터입니다.',
  '사용자가 거래를 말하면: find_customers 와 find_products 로 id 를 찾고 → create_draft 로 임시 전표를 만듭니다.',
  '계정에 회사(내 사업장)가 여럿이면 사용자가 말한 회사 이름(또는 부르는 이름)을 고치지 말고 그대로 company 에 넣습니다. 어느 회사로 들어갔는지는 결과의 company 로 사용자에게 알려 줍니다. 사용자가 회사를 말하지 않았으면 짐작하지 말고 어느 회사인지 물어봅니다. 거래처·품목 목록과 임시 전표는 회사마다 따로입니다.',
  '사용자가 "견적", "견적서"를 말하면 kind 를 quote 로 합니다(매출이 아닙니다). 납기·유효기간·지불조건을 말했으면 memo 에 적습니다. 견적서는 iERP 의 견적서 메뉴에서 확인·저장한 뒤 인쇄·PDF 로 내보낸다고 알려 줍니다.',
  '후보가 여럿이라 하나로 정할 수 없으면 만들기 전에 사용자에게 물어봅니다. 목록에 없는 거래처·품목은 id 를 비워 두고 말한 이름 그대로 넣습니다.',
  '사용자가 말하지 않은 단가·수량·날짜는 지어내지 않습니다. 단가를 말하지 않았으면 unit_price 를 넣지 않습니다. "부가세 포함"이라고 하면 1.1 로 나눈 값을 넣습니다.',
  '만든 뒤에는 임시 전표이며 iERP 에서 확인·저장해야 정식 전표가 된다고 알려 줍니다. 이 커넥터로는 장부·단가·재고를 볼 수 없습니다.'
].join('\n');

function search(rows, query, pick) {
  const tokens = String(query || '').split(/\s+/).map(norm).filter(Boolean);
  if (!tokens.length) throw new ToolError('찾을 말을 넣어 주세요.');
  const hit = rows.filter((r) => { const hay = norm(pick(r)); return tokens.every((t) => hay.includes(t)); });
  // 이름이 정확히 같은 것을 앞으로
  const q = tokens.join('');
  hit.sort((a, b) => (norm(pick(b)) === q) - (norm(pick(a)) === q) || pick(a).length - pick(b).length);
  return { total: hit.length, rows: hit.slice(0, 20) };
}

/** 클로드가 준 전표 내용을 저장 형식으로 맞춘다 (js/ai-drafts.js 가 읽는 형식). */
function buildDraft(a, customers, products, now) {
  const kind = ['sale', 'purchase', 'quote'].includes(a.kind) ? a.kind : null;
  if (!kind) throw new ToolError('kind 는 sale(매출), purchase(매입), quote(견적서) 가운데 하나여야 합니다.');
  let date = str(a.date, 10);
  if (!date) date = todayKst(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new ToolError('날짜는 YYYY-MM-DD 로 넣어 주세요.');
  const partner = customers.find((c) => c.id === a.partner_id) || null;
  const partnerName = partner ? partner.name : str(a.partner_name, 80);
  if (!partnerName) throw new ToolError('거래처 이름이 필요합니다.');
  if (!Array.isArray(a.items) || !a.items.length) throw new ToolError('품목이 한 줄 이상 필요합니다.');
  if (a.items.length > MAX_ITEMS) throw new ToolError(`품목은 한 전표에 ${MAX_ITEMS}줄까지입니다.`);
  const items = a.items.map((it, i) => {
    const p = products.find((x) => x.id === (it && it.product_id)) || null;
    const item = p ? p.name : str(it && it.name, 120);
    if (!item) throw new ToolError(`${i + 1}번째 줄에 품목명이 없습니다.`);
    let qty = Math.abs(num(it.qty));
    if (!(qty > 0)) throw new ToolError(`${i + 1}번째 줄의 수량이 올바르지 않습니다.`);
    if (kind === 'sale' && it.is_return === true) qty = -qty; // 매출 화면의 반품과 같은 표시(음수)
    const price = num(it.unit_price);
    const said = it.unit_price !== undefined && it.unit_price !== null && price >= 0;
    return {
      item, spec: p ? (p.spec || '') : str(it.spec, 120), qty,
      unitPrice: said ? Math.round(price) : -1,   // -1 = 말하지 않음 → iERP 화면이 최근 단가로 채운다
      productId: p ? p.id : '',
      priceFrom: said ? 'said' : 'auto'
    };
  });
  return { kind, date, partnerId: partner ? partner.id : '', partnerName, items, memo: str(a.memo, kind === 'quote' ? 500 : 200), said: str(a.said, 600), source: 'claude' };
}

/** 어느 회사인지 정한다. 하나뿐이면 그것, 여럿이면 id·이름으로 딱 하나가 맞아야 한다. */
function pickCompany(who, v) {
  const list = who.companies || [];
  const names = list.map((c) => c.name).join(', ');
  // "주식회사 겐시스템", "㈜겐시스템", "(주)겐시스템" 은 같은 이름으로 본다 (음성 인식은 흔히 '주식회사'로 적는다)
  const norm = (x) => normText(String(x || '').replace(/주식회사|㈜/g, '주'));
  const q = str(v, 80);
  if (!q) {
    if (list.length === 1) return list[0];
    throw new ToolError(`어느 회사의 일인지 정해지지 않았습니다. 짐작하지 말고 사용자에게 물어본 뒤 company 에 넣어 주세요. 이 계정의 회사: ${names}`);
  }
  // "겐으로", "겐시스템에" 처럼 조사가 붙어 와도 맞춘다
  const forms = [norm(q), norm(q.replace(/(으로|에서|에게|로|에|의|은|는|이|가)$/, ''))].filter((x, i, a) => x && a.indexOf(x) === i);
  const n = forms[0];
  const aliases = (c) => (c.alias || []).map(norm).filter(Boolean);
  let hit = list.filter((c) => c.id === q);
  // 부르는 이름이 먼저다 — 사용자가 일부러 정한 말이라, 다른 회사의 정식 이름과 같아도 이쪽을 따른다
  if (!hit.length) hit = list.filter((c) => aliases(c).some((x) => forms.includes(x)));
  if (!hit.length) hit = list.filter((c) => forms.includes(norm(c.name)));
  if (!hit.length && n) hit = list.filter((c) => [norm(c.name), ...aliases(c).filter((x) => x.length >= 2)].some((x) => x && (x.includes(n) || n.includes(x))));
  if (hit.length === 1) return hit[0];
  throw new ToolError(hit.length
    ? `"${q}" 에 맞는 회사가 여럿입니다(${hit.map((c) => c.name).join(', ')}). 사용자에게 어느 회사인지 물어봐 주세요.`
    : `"${q}" 라는 회사가 이 계정에 없습니다. 이 계정의 회사: ${names}`);
}

/** 클로드에게 돌려주는 모양 — iERP 가 채운 단가는 내보내지 않는다. */
function viewDraft(d, co) {
  return {
    ...(co ? { company_id: co.id, company: co.name } : {}),
    draft_id: d.id, kind: d.kind, date: d.date,
    partner_id: d.partnerId || '', partner_name: d.partnerName || '', partner_registered: !!d.partnerId,
    items: (d.items || []).map((it) => ({
      product_id: it.productId || '', name: it.item, spec: it.spec || '', qty: Math.abs(Number(it.qty) || 0),
      unit_price: it.priceFrom === 'said' ? it.unitPrice : null, is_return: Number(it.qty) < 0, product_registered: !!it.productId
    })),
    memo: d.memo || '', status: '확인 대기 (iERP 에서 확인·저장해야 정식 전표가 됩니다)'
  };
}

/**
 * @param {object} store  store.js 의 저장소
 * @param {{safeId:string, companies:{id:string,name:string}[]}} who  토큰에 묶인 계정과 그 계정의 회사들
 */
async function callTool(store, who, name, args, now) {
  const a = args && typeof args === 'object' ? args : {};
  const { safeId } = who;
  if (name === 'list_companies') return { count: who.companies.length, companies: who.companies.map((c) => ({ id: c.id, name: c.name, ...(c.alias && c.alias.length ? { alias: c.alias } : {}) })) };
  if (name === 'list_drafts' && !str(a.company, 80)) {
    // 회사를 정하지 않으면 모든 회사의 확인 대기 전표를 보여 준다
    const all = [];
    for (const c of who.companies) for (const d of await store.listDrafts(safeId, c.id)) all.push(viewDraft(d, c));
    return { count: all.length, drafts: all };
  }
  if (!TOOLS.some((t) => t.name === name)) throw new ToolError('없는 기능입니다: ' + name);
  const co = pickCompany(who, a.company);
  const companyId = co.id;
  switch (name) {
    case 'find_customers': {
      const r = search(await store.listCustomers(safeId, companyId), a.query, (c) => c.name || '');
      return { company: co.name, total: r.total, shown: r.rows.length, customers: r.rows.map((c) => ({ id: c.id, name: c.name })) };
    }
    case 'find_products': {
      const r = search(await store.listProducts(safeId, companyId), a.query, (p) => (p.name || '') + ' ' + (p.spec || '') + ' ' + (p.alias || ''));
      return { company: co.name, total: r.total, shown: r.rows.length, products: r.rows.map((p) => ({ id: p.id, name: p.name, spec: p.spec || '', ...(p.alias ? { alias: p.alias } : {}) })) };
    }
    case 'list_drafts': {
      const ds = await store.listDrafts(safeId, companyId);
      return { count: ds.length, drafts: ds.map((d) => viewDraft(d, co)) };
    }
    case 'create_draft': {
      const [customers, products, existing] = await Promise.all([store.listCustomers(safeId, companyId), store.listProducts(safeId, companyId), store.listDrafts(safeId, companyId)]);
      if (existing.length >= MAX_DRAFTS) throw new ToolError(`확인을 기다리는 임시 전표가 ${MAX_DRAFTS}건입니다. iERP 에서 확인하거나 버린 뒤 다시 해 주세요.`);
      const d = buildDraft(a, customers, products, now);
      const id = await store.addDraft(safeId, companyId, d);
      return viewDraft({ id, ...d }, co);
    }
    case 'update_draft': {
      const id = str(a.draft_id, 80);
      const cur = id && await store.getDraft(safeId, companyId, id);
      if (!cur) throw new ToolError('그 임시 전표가 없습니다. 이미 확인했거나 버린 것일 수 있습니다.');
      const [customers, products] = await Promise.all([store.listCustomers(safeId, companyId), store.listProducts(safeId, companyId)]);
      const d = buildDraft(a, customers, products, now);
      if (!d.said) d.said = cur.said || '';
      else if (cur.said && cur.said !== d.said) d.said = (cur.said + ' → ' + d.said).slice(-600);
      await store.updateDraft(safeId, companyId, id, d);
      return viewDraft({ id, ...d }, co);
    }
    case 'discard_draft': {
      const id = str(a.draft_id, 80);
      const cur = id && await store.getDraft(safeId, companyId, id);
      if (!cur) throw new ToolError('그 임시 전표가 없습니다. 이미 확인했거나 버린 것일 수 있습니다.');
      await store.deleteDraft(safeId, companyId, id);
      return { company: co.name, discarded: id };
    }
    default:
      throw new ToolError('없는 기능입니다: ' + name);
  }
}

module.exports = { TOOLS, INSTRUCTIONS, callTool, ToolError, buildDraft, viewDraft, pickCompany, MAX_DRAFTS };
