// ══════════════════════════════════════════════════════════════
// ai-drafts.js — 「AI 임시 전표」 확인 화면
// iERP 2.0
//
// 임시 전표는 클로드 앱에서 만든다: 클로드에 iERP 커넥터(functions/)를 연결해 두고
// "유니테크에 MR-J4-10B 2대 매출" 처럼 말하면, 커넥터가 이 회사의 aiDrafts 에 넣는다.
// 이 화면은 그것을 보여 주고, 「확인」을 누르면 기존 매출·매입 입력 화면을 그 내용으로 연다.
// 거기서 저장해야 정식 전표가 된다 — 전표번호·FIFO 원가·재고 확인은 전부 기존 save() 가 한다.
//
// 임시 전표는 따로 떨어진 곳(aiDrafts)에 있어 재고·매출 합계·원장·홈택스 엑셀에 들어가지 않는다.
// 휴대폰 입출고 화면(scan.html)이 만든 것(source:'scan')도 여기로 들어온다. 물건이 이미 움직인 것이라
// 재고 수량에는 바로 들어가고(StockCalc), 매출 합계·원장에는 확인·저장한 뒤에 들어간다.
// 임시 전표가 하나도 없으면 이 화면의 단추·띠는 보이지 않는다(커넥터를 안 쓰는 회사는 달라지는 것이 없다).
//
// 데이터 경로: users/{safeId}/companies/{companyId}/aiDrafts/{id}
//   { kind:'sale'|'purchase'|'quote'(견적서 — 확인하면 quote.js 입력 화면), date, partnerId, partnerName, memo, said, source,
//     items:[{ item, spec, qty(매출 반품은 음수), unitPrice(-1 = 말하지 않음), productId, priceFrom:'said'|'auto' }],
//     견적서만(옛 임시 견적에는 없다): due, validUntil(YYYY-MM-DD), place, pay, discount:{ amt, incl(부가세 포함 합계에서 뺌) }|null }
// ══════════════════════════════════════════════════════════════

const AiDrafts = (function () {
  const KIND_LABEL = { sale: '매출', purchase: '매입', quote: '견적' };
  const kindOf = (d) => (d.kind === 'purchase' ? 'purchase' : d.kind === 'quote' ? 'quote' : 'sale');
  const PRICE_NOTE = { recent: '최근 거래 단가', base: '품목 기준단가', none: '단가 없음 — 확인 때 넣어 주세요' };

  let drafts = [];
  const updateCbs = [];
  const isScan = (d) => d.source === 'scan';
  let unsubscribe = null;
  // 한 계정에 회사가 여럿이면 클로드에 말한 회사에 들어간다. 지금 보고 있는 회사가 아닌 곳에
  // 들어간 임시 전표는 건수만 알려 준다(내용은 그 회사로 바꿔야 보인다 — 자료가 섞이지 않게).
  let others = [];        // [{ name, count }]
  let otherUnsubs = [];

  function path(companyId) {
    const { currentUser } = getAuthState();
    return `users/${currentUser.safeId}/companies/${companyId || curCompanyId()}/aiDrafts`;
  }

  function init() {
    if (document.getElementById('ai-root')) return;
    const wrap = document.createElement('div');
    wrap.id = 'ai-root';
    wrap.hidden = true; // 임시 전표가 있을 때만 보인다
    wrap.innerHTML = `
      <button type="button" class="ai-fab" id="ai-fab" title="확인을 기다리는 AI 임시 전표" aria-label="AI 임시 전표 보기">
        <span>AI</span><span class="ai-fab-badge" id="ai-fab-badge">0</span>
      </button>
      <div class="ai-panel" id="ai-panel" hidden role="dialog" aria-label="AI 임시 전표">
        <div class="ai-head">
          <b>AI 임시 전표</b>
          <span class="ai-head-sub" id="ai-head-sub"></span>
          <button type="button" class="ai-x" id="ai-close" aria-label="닫기">✕</button>
        </div>
        <div class="ai-body" id="ai-body"></div>
      </div>`;
    document.body.appendChild(wrap);
    document.getElementById('ai-fab').addEventListener('click', () => toggle());
    document.getElementById('ai-close').addEventListener('click', () => toggle(false));
  }

  function toggle(open) {
    const p = document.getElementById('ai-panel');
    const show = open === undefined ? p.hidden : open;
    p.hidden = !show;
    document.body.classList.toggle('ai-open', show);
  }

  // ── 단가 채우기 ───────────────────────────────────────────
  // 클로드에게는 단가를 내주지 않는다. 말하지 않은 단가는 여기(로그인한 화면)에서 채운다:
  // 그 거래처의 최근 단가 → (매출만) 품목 기준단가 → 없음.
  function recentPrices(kind, partyId) {
    const m = new Map();
    if (!partyId) return m;
    const rows = kind === 'sale'
      ? SalesModule.getCache().filter((r) => r.buyerId === partyId && rawNum(r.qty) > 0)
      : PurchaseModule.getCache().filter((r) => r.vendorId === partyId && rawNum(r.qty) > 0);
    rows.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .forEach((r) => { const k = (r.item || '') + '|' + (r.spec || ''); if (!m.has(k)) m.set(k, rawNum(r.unitPrice)); });
    return m;
  }

  /** 저장된 임시 전표를 화면·입력 폼에 쓸 모양으로 맞춘다. 지워진 거래처·품목의 id 는 버린다. */
  function resolve(d) {
    const kind = kindOf(d);
    const partner = CustomersModule.getCache().find((c) => c.id === d.partnerId) || null;
    const products = ProductsModule.getCache();
    const recent = recentPrices(kind === 'purchase' ? 'purchase' : 'sale', partner && partner.id); // 견적 단가는 매출과 같은 순서로 채운다
    const items = (Array.isArray(d.items) ? d.items : []).map((it) => {
      const p = products.find((x) => x.id === it.productId) || null;
      const item = p ? p.name : String(it.item || '');
      const spec = p ? (p.spec || '') : String(it.spec || '');
      let qty = rawNum(it.qty) || 1;
      if (kind !== 'sale') qty = Math.abs(qty);
      let unitPrice = rawNum(it.unitPrice);
      let priceFrom = 'said';
      if (it.priceFrom !== 'said' || !(unitPrice >= 0)) {
        const r = recent.get(item + '|' + spec);
        if (r !== undefined) { unitPrice = r; priceFrom = 'recent'; }
        else if (kind !== 'purchase' && p && rawNum(p.price) > 0) { unitPrice = rawNum(p.price); priceFrom = 'base'; }
        else { unitPrice = 0; priceFrom = 'none'; }
      }
      return { item, spec, qty, unitPrice, productId: p ? p.id : '', priceFrom };
    }).filter((it) => it.item);
    const q = kind === 'quote';
    const amt = q && d.discount ? Math.abs(rawNum(d.discount.amt)) : 0;
    return {
      id: d.id, kind, items,
      due: q ? String(d.due || '') : '', place: q ? String(d.place || '') : '', pay: q ? String(d.pay || '') : '',
      validUntil: q && /^\d{4}-\d{2}-\d{2}$/.test(d.validUntil || '') ? d.validUntil : '',
      discount: amt > 0 ? { amt, incl: !!d.discount.incl } : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : todayStr(),
      partnerId: partner ? partner.id : '',
      partnerName: partner ? partner.name : String(d.partnerName || ''),
      memo: String(d.memo || ''), said: String(d.said || ''),
      scan: isScan(d), by: String(d.by || ''),
      serials: isScan(d) ? (d.items || []).flatMap((it) => it.serials || []) : []
    };
  }

  // ── 확인 / 버리기 ─────────────────────────────────────────
  /** 「확인」 — 기존 입력 화면을 이 내용으로 연다. 거기서 저장을 눌러야 정식 전표가 된다. */
  function confirmDraft(id) {
    const raw = drafts.find((x) => x.id === id);
    if (!raw) return;
    const d = resolve(raw);
    toggle(false);
    LayoutShell.navigate({ sale: 'sales', purchase: 'purchase', quote: 'quote' }[d.kind]);
    ({ sale: SalesModule, purchase: PurchaseModule, quote: QuoteModule })[d.kind].startFromDraft(d);
  }

  async function discard(id) {
    const d = drafts.find((x) => x.id === id);
    if (d && isScan(d)) {
      if (!confirm('이 스캔 전표를 버릴까요?\n스캔한 수량이 재고에서 취소되고, 시리얼 기록도 지워집니다.')) return;
      const sp = path().replace(/aiDrafts$/, 'serialMoves');
      const n = (d.items || []).reduce((s, it) => s + (it.serials || []).length, 0);
      await batchWrite([{ type: 'delete', path: path(), id }]
        .concat(Array.from({ length: n }, (_, i) => ({ type: 'delete', path: sp, id: `${id}_${i}` }))));
      return;
    }
    if (!confirm('이 임시 전표를 버릴까요? (장부에는 아무것도 들어가지 않았습니다)')) return;
    await deleteDoc(path(), id);
  }

  /** 매출·매입 화면에서 임시 전표를 정식 저장한 직후 불린다. */
  async function draftConfirmed(id) {
    try { await deleteDoc(path(), id); } catch (e) { console.error('[AI 임시 전표 지우기 실패]', e); }
  }

  // ── 그리기 ────────────────────────────────────────────────
  function cardHtml(raw) {
    const d = resolve(raw);
    const disc = d.discount ? EntryUI.discountSums(d.discount.amt, d.discount.incl) : { subtotal: 0, vat: 0 };
    const goods = d.items.reduce((s, it) => s + rawNum(it.qty) * rawNum(it.unitPrice), 0);
    const sub = goods + disc.subtotal;
    const vat = Math.round(goods * 0.1) + disc.vat;
    const terms = [['납기', d.due], ['유효기간', d.validUntil], ['납품장소', d.place], ['지불조건', d.pay]].filter(([, v]) => v);
    const rows = d.items.map((it) => `
      <tr>
        <td>${escapeHtml(it.item)}${it.spec ? ` <span class="ai-dim">${escapeHtml(it.spec)}</span>` : ''}${it.productId ? '' : ' <span class="ai-warn">새 품목</span>'}</td>
        <td class="r">${fmtNum(it.qty)}</td>
        <td class="r">${fmtNum(it.unitPrice)}${PRICE_NOTE[it.priceFrom] ? `<div class="ai-note">${PRICE_NOTE[it.priceFrom]}</div>` : ''}</td>
      </tr>`).join('');
    return `
      <div class="ai-card" data-draft="${escapeHtml(d.id)}">
        <div class="ai-card-top"><span class="ai-tag ai-tag-${d.kind}">${d.scan ? '휴대폰 스캔' : 'AI 임시'} · ${KIND_LABEL[d.kind]}</span><span class="ai-dim">${escapeHtml(d.date)}</span></div>
        ${d.said ? `<div class="ai-said"><span class="ai-dim">내가 한 말</span> ${escapeHtml(d.said)}</div>` : ''}
        <div class="ai-partner">${escapeHtml(d.partnerName || '(거래처 없음)')}${d.partnerId ? '' : ' <span class="ai-warn">등록 안 된 거래처</span>'}</div>
        <table class="ai-items"><thead><tr><th>품목</th><th class="r">수량</th><th class="r">단가</th></tr></thead><tbody>${rows}</tbody></table>
        ${d.discount ? `<div class="ai-dim">할인: ${fmtNum(d.discount.amt)}원 (${d.discount.incl ? '부가세 포함 합계에서 빼기' : '공급가액에서 빼기'})</div>` : ''}
        <div class="ai-total">공급가액 ${fmtNum(sub)} + 부가세 ${fmtNum(vat)} = <b>${fmtNum(sub + vat)}</b></div>
        ${terms.map(([k, v]) => `<div class="ai-dim">${k}: ${escapeHtml(v)}</div>`).join('')}
        ${d.memo ? `<div class="ai-dim">비고: ${escapeHtml(d.memo)}</div>` : ''}
        ${d.scan ? `<div class="ai-dim">${d.by ? '스캔한 사람: ' + escapeHtml(d.by) + ' · ' : ''}재고 수량에는 이미 반영됨</div>` : ''}
        ${d.serials.length ? `<details class="ai-serials"><summary>시리얼 ${d.serials.length}개 (내부용 — 명세서에 안 나감)</summary>${d.serials.map(escapeHtml).join('<br>')}</details>` : ''}
        <div class="ai-actions">
          <button type="button" class="ls-btn-primary" data-act="confirm">확인</button>
          <button type="button" data-act="discard">버리기</button>
        </div>
      </div>`;
  }

  function render() {
    const root = document.getElementById('ai-root');
    if (!root) return;
    const n = drafts.length;
    const loggedIn = !!unsubscribe;
    const elsewhere = others.filter((o) => o.count > 0);
    const nOther = elsewhere.reduce((s, o) => s + o.count, 0);
    root.hidden = !(loggedIn && (n || nOther));
    if (!n && !nOther) toggle(false);
    document.getElementById('ai-fab-badge').textContent = String(n + nOther);
    document.getElementById('ai-head-sub').textContent = n ? `${n}건 확인 대기` : '';
    const b = document.getElementById('ai-body');
    const otherNote = nOther
      ? `<div class="ai-other" id="ai-other">다른 회사에도 확인을 기다리는 임시 전표가 있습니다: ${elsewhere.map((o) => `<b>${escapeHtml(o.name)}</b> ${o.count}건`).join(', ')}<br><span class="ai-dim">회사를 바꾸면 그 회사의 임시 전표가 보입니다.</span></div>`
      : '';
    b.innerHTML = (n
      ? `<div class="ai-note ai-lead">클로드나 휴대폰 스캔으로 만든 임시 전표·견적입니다. 「확인」을 누르면 입력 화면이 열리고, 거기서 저장해야 정식 전표(견적서)가 됩니다. 그 전에는 재고·합계에 들어가지 않습니다.${drafts.some(isScan) ? ' 다만 휴대폰으로 스캔한 것은 재고 수량에 바로 반영됩니다.' : ''}</div>` + drafts.map(cardHtml).join('')
      : (nOther ? `<div class="ai-note ai-lead">지금 보고 있는 회사에는 확인을 기다리는 임시 전표가 없습니다.</div>` : '')) + otherNote;
    b.querySelectorAll('.ai-card').forEach((card) => {
      const id = card.getAttribute('data-draft');
      card.querySelector('[data-act="confirm"]').addEventListener('click', () => confirmDraft(id));
      card.querySelector('[data-act="discard"]').addEventListener('click', () => discard(id));
    });
    renderBanners();
  }

  /** 매출·매입 화면 맨 위에 "확인을 기다리는 임시 전표"를 알린다 (목록 표에는 섞지 않는다). */
  function renderBanners() {
    [['sales', 'sale'], ['purchase', 'purchase'], ['quote', 'quote']].forEach(([panel, kind]) => {
      const host = document.getElementById('panel-' + panel);
      if (!host) return;
      let el = host.querySelector(':scope > .ai-banner');
      const mine = unsubscribe ? drafts.filter((d) => kindOf(d) === kind) : [];
      const n = mine.length, nScan = mine.filter(isScan).length;
      if (!n) { if (el) el.remove(); return; }
      if (!el) {
        el = document.createElement('button');
        el.type = 'button';
        el.className = 'ai-banner';
        el.addEventListener('click', () => toggle(true));
        host.insertBefore(el, host.firstChild);
      }
      el.textContent = kind === 'quote'
        ? `AI 임시 견적 ${n}건이 확인을 기다립니다 — 눌러서 보기 (확인·저장해야 견적서가 됩니다)`
        : nScan ? `임시 ${KIND_LABEL[kind]} 전표 ${n}건(휴대폰 스캔 ${nScan}건)이 확인을 기다립니다 — 눌러서 보기 (스캔분은 재고 수량에 이미 반영, 합계에는 확인·저장한 뒤 들어갑니다)`
        : `AI 임시 ${KIND_LABEL[kind]} 전표 ${n}건이 확인을 기다립니다 — 눌러서 보기 (확인 전에는 아래 목록·재고·합계에 들어가지 않습니다)`;
    });
  }

  // ── 구독 / 정리 ───────────────────────────────────────────
  function startListening() {
    stopAll();
    unsubscribe = DbEngine.listen(path(), {
      orderBy: { field: 'createdAt', direction: 'desc' },
      onData: (docs) => { drafts = docs; render(); updateCbs.forEach((cb) => cb()); }
    });
    const cur = curCompanyId();
    (getAuthState().companies || []).filter((c) => c.id && c.id !== cur).slice(0, 20).forEach((c) => {
      const slot = { name: c.company || '(이름 없음)', count: 0 };
      others.push(slot);
      otherUnsubs.push(DbEngine.listen(path(c.id), { orderBy: { field: 'createdAt', direction: 'desc' }, onData: (docs) => { slot.count = docs.length; render(); } }));
    });
    render();
    // 단가·이름은 매출·매입·거래처·품목 자료로 채우므로, 그 자료가 바뀌면 다시 그린다
    [SalesModule, PurchaseModule].forEach((m) => { if (m.onUpdate && !m.__aiHooked) { m.__aiHooked = true; m.onUpdate(() => render()); } });
  }

  function stopAll() {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    otherUnsubs.forEach((u) => u());
    otherUnsubs = []; others = []; drafts = [];
  }

  function clearData() {
    stopAll();
    render();
  }

  return { init, startListening, clearData, draftConfirmed, toggle, getDrafts: () => drafts, onUpdate: (cb) => updateCbs.push(cb) };
})();
