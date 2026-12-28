// ══════════════════════════════════════════════════════════════
// order.js — 발주서(국내 · 해외) 작성 · 목록 · 인쇄 · 입고(나눠 받기)
// iERP 2.0 / 화면 모듈
//
// 의존성: security.js, db.js, auth.js, layout-shell.js, table-engine.js,
//         customers.js, products.js, entry-ui.js, invoice.js(인쇄·PDF), purchase.js(입고 → 매입)
// 데이터 경로: users/{safeId}/companies/{companyId}/orders/{id}        (발주서 한 장 = 문서 하나)
//             users/{safeId}/companies/{companyId}/counters/{머리글+날짜} (발주번호 채번용)
//
// 발주서는 장부가 아니다. 저장해도 매입·재고는 그대로다. 물건이 들어오면 「입고 잡기」로
// 매입 입력 화면을 열고, 거기서 저장해야 매입 전표(재고·FIFO)가 된다. 들어온 수량만큼만
// 저장하면 나머지는 발주서에 「남은 수량」으로 남아, 다음에 또 입고를 잡을 수 있다(나눠 받기).
//
// 문서 모양:
//   { docNo, kind:'domestic'|'overseas', cur:'KRW'|'USD'|…, date, vendorId, vendor,
//     attn, attnTel, attnFax, attnEmail,
//     items:[{ lid, brand, item, spec, qty, unit, unitPrice, note, productId, received }],
//     subtotal, vat, total, pay, trade, ship, due, place, notes,
//     receipts:[{ rid, date, purchaseDocNo, lines:[{ lid, qty }] }], status:''|'partial'|'done' }
// ══════════════════════════════════════════════════════════════

const OrderModule = (() => {
  let cache = [];
  let openDetailId = null;
  let tableInstance = null;
  let editingId = null;
  let editingDocNo = null;
  let lastSaved = null;
  let unsubscribe = null;
  let rowSeq = 0;
  let logoUrl = '';
  let stampUrl = '';

  const CUR = { KRW: '₩', USD: '$', CNY: '¥', JPY: '¥', EUR: '€' };
  const base = () => `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}`;
  const path = () => base() + '/orders';
  const counterPath = () => base() + '/counters';
  const el = (id) => document.getElementById(id);
  const company = () => { const { companies, activeCoIdx } = getAuthState(); return (companies && companies[activeCoIdx]) || {}; };
  const kindNow = () => el('po-kind').value;
  const curNow = () => (kindNow() === 'domestic' ? 'KRW' : el('po-cur').value);
  /** 금액 글자: 원화는 정수, 외화는 소수 둘째 자리 */
  const money = (n, cur) => (cur === 'KRW' || cur === 'JPY'
    ? Math.round(rawNum(n)).toLocaleString()
    : rawNum(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const sym = (cur) => CUR[cur] || '';
  const md = (d) => String(d || '').slice(5);

  /** 발주번호 머리글 — 회사 설정(발주번호 머리글), 없으면 PO. 매출 S·G / 매입 P / 견적 Q 와 겹치면 PO. */
  function prefix() {
    const p = String(company().poPrefix || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return !p || /^(S|G|P|Q)$/.test(p) ? 'PO' : p;
  }

  function init() {
    const panel = LayoutShell.registerPanel('order');
    panel.innerHTML = `
      <div class="card" id="po-list-card">
        <div class="card-title card-title-action" style="display:flex;align-items:center">
          발주서
          <button class="ls-btn-primary" id="po-add-btn" style="margin-left:auto;width:auto">+ 국내 발주서</button>
          <button class="ls-btn-primary" id="po-add-os-btn" style="margin-left:8px;width:auto">+ 해외 발주서</button>
        </div>
      </div>
      <div class="card" id="po-detail-panel" style="margin-top:16px;display:none"></div>

      <div class="side-panel-bg" id="po-panel-bg" style="display:none">
        <div class="side-panel side-panel-wide">
          <div class="card-title" style="display:flex;align-items:center">
            <span id="po-panel-title">새 발주서</span>
            <span id="po-docno-badge" class="badge badge-blue" style="display:none;margin-left:8px"></span>
            <button id="po-panel-close" style="margin-left:auto" aria-label="닫기" title="닫기">✕</button>
          </div>
          <div class="form-grid">
            <div class="form-section">발주 정보</div>
            <div class="fg"><label>종류</label>
              <select id="po-kind"><option value="domestic">국내 (한글 · 원화 · 부가세)</option><option value="overseas">해외 (영문 · 외화 · 부가세 없음)</option></select>
            </div>
            <div class="fg po-os"><label>통화</label>
              <select id="po-cur"><option>USD</option><option>CNY</option><option>JPY</option><option>EUR</option></select>
            </div>
            <div class="fg"><label>발주일 *</label><input id="po-date" type="date"></div>
            <div class="fg"><label>공급업체 * (이름 입력해서 검색)</label>
              <input id="po-vendor-name" list="po-vendor-list" placeholder="공급업체명 입력">
              <datalist id="po-vendor-list"></datalist>
              <input type="hidden" id="po-vendor">
            </div>
            <div class="fg"><label>담당자</label><input id="po-attn" placeholder="받는 분"></div>
            <div class="fg"><label>담당자 전화</label><input id="po-attn-tel"></div>
            <div class="fg po-dm"><label>담당자 팩스</label><input id="po-attn-fax"></div>
            <div class="fg"><label>담당자 이메일</label><input id="po-attn-email"></div>
          </div>
          <div id="po-prev" style="font-size:12.5px;margin:6px 0"></div>

          <table class="sl-items-table po-items-table">
            <thead>
              <tr>
                <th class="c-no">No.</th><th class="c-brand po-os">Brand</th><th class="c-item">품목명</th><th class="c-spec">규격</th>
                <th class="c-qty">수량</th><th class="c-price">단가</th>
                <th class="c-sub">금액</th><th class="c-note">비고</th><th class="c-del"></th>
              </tr>
            </thead>
            <tbody id="po-items-container"></tbody>
          </table>
          <datalist id="po-item-list"></datalist>
          <button type="button" id="po-add-row-btn" class="sl-add-row-btn">+ 품목 추가</button>

          <div class="sl-doc-totals" id="po-doc-totals"></div>

          <div class="form-grid" style="margin-top:14px">
            <div class="form-section">조건 (발주서에 찍힘)</div>
            <div class="fg"><label id="po-pay-label">지불조건</label><input id="po-pay"></div>
            <div class="fg po-os"><label>Trade Terms (거래 조건)</label><input id="po-trade" placeholder="예) EXW Price"></div>
            <div class="fg po-os"><label>Shipping Method (운송)</label><input id="po-ship" placeholder="예) FEDEX"></div>
            <div class="fg po-dm"><label>납기</label><input id="po-due" placeholder="예) 2주 이내"></div>
            <div class="fg" style="grid-column:1/-1"><label id="po-place-label">납품장소</label><input id="po-place"></div>
            <div class="fg po-dm" style="grid-column:1/-1"><label>참고사항</label><textarea id="po-notes" rows="3"></textarea></div>
          </div>

          <div class="btn-row" style="margin-top:10px">
            <button class="ls-btn-primary" id="po-save-btn" style="width:auto">저장</button>
            <button id="po-cancel-btn">취소</button>
          </div>
        </div>
      </div>
    `;

    el('po-date').value = todayStr();
    applyKind();
    addRow();

    el('po-add-btn').addEventListener('click', () => startNew('domestic'));
    el('po-add-os-btn').addEventListener('click', () => startNew('overseas'));
    el('po-kind').addEventListener('change', () => { applyKind(); applyVendorDefaults(true); recalcTotal(); });
    el('po-cur').addEventListener('change', () => { applyKind(); recalcTotal(); });
    CustomersModule.bindSearchableSelect('po-vendor-name', 'po-vendor', 'po-vendor-list');
    el('po-vendor-name').addEventListener('change', () => setTimeout(() => applyVendorDefaults(), 0));
    EntryUI.bindParty('po-vendor-name', 'po-vendor', '공급업체', () => {
      applyVendorDefaults();
      const first = Array.from(document.querySelectorAll('#po-items-container .ri-item')).find((x) => !x.value.trim());
      (first || document.querySelector('#po-items-container .ri-item'))?.focus();
    });
    el('po-panel-close').addEventListener('click', closePanel);
    el('po-panel-bg').addEventListener('click', (e) => { if (e.target.id === 'po-panel-bg') closePanel(); });
    bindSaveButton(el('po-save-btn'), save, () => {
      const saved = lastSaved;
      lastSaved = null;
      closePanel();
      afterSave(saved);
    });
    el('po-cancel-btn').addEventListener('click', closePanel);
    el('po-add-row-btn').addEventListener('click', () => addRow());
    el('po-prev').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-load]');
      if (b) loadPrevious(b.getAttribute('data-load'));
    });

    const items = el('po-items-container');
    items.addEventListener('input', (e) => {
      if (e.target.classList.contains('ri-qty') || e.target.classList.contains('ri-price')) recalcRow(e.target.closest('.sl-item-row'));
    });
    items.addEventListener('change', (e) => {
      const row = e.target.closest('.sl-item-row');
      if (!row) return;
      if (e.target.classList.contains('ri-price')) { e.target.value = money(e.target.value, curNow()); return; }
      if (EntryUI.isFilled(row)) return;
      if (e.target.classList.contains('ri-item') || e.target.classList.contains('ri-spec')) {
        if (e.target.classList.contains('ri-item')) ProductsModule.pickItemName(row); else ProductsModule.pickItemSpec(row);
        const p = ProductsModule.findByNameSpec(row.querySelector('.ri-item').value.trim(), row.querySelector('.ri-spec').value.trim());
        if (p) fillPrice(row, p);
      }
    });
    items.addEventListener('click', (e) => {
      const del = e.target.closest('.ri-del');
      if (del) removeRow(del.closest('.sl-item-row'));
    });

    tableInstance = TableEngine.create('order', {
      container: el('po-list-card'),
      columns: [
        { key: '__no', label: 'No.', align: 'center' },
        { key: 'docNo', label: '발주No.', render: (v) => `<span class="sl-docno-link">${escapeHtml(v || '')}</span>` },
        { key: 'date', label: '발주일' },
        { key: 'kindLabel', label: '종류', align: 'center' },
        { key: 'vendor', label: '공급업체' },
        { key: 'summary', label: '품목' },
        { key: 'totalText', label: '합계', align: 'right' },
        { key: 'progress', label: '입고', align: 'center' },
        { key: 'status', label: '상태', align: 'center', render: (v) => statusBadge(v) }
      ],
      dateFilter: true,
      dateField: 'date',
      searchFields: ['vendor', 'summary', 'docNo'],
      rowId: (row) => row.id,
      onRowClick: (id) => showDetail(id),
      rowActions: (row) => `<button type="button" data-act="print" data-id="${escapeHtml(String(row.id))}">${uiIcon('invoice')}발주서</button>`
        + rowIconBtn('edit', row.id) + rowIconBtn('del', row.id)
    });

    el('po-list-card').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-act');
      if (act === 'print') printOrder(id);
      if (act === 'edit') startEdit(id);
      if (act === 'del') remove(id);
    });
  }

  const statusBadge = (v) => (v === 'done' ? '<span class="badge badge-blue">입고 완료</span>'
    : v === 'partial' ? '<span class="badge badge-amber">일부 입고</span>' : '<span class="badge">미입고</span>');

  function startListening() {
    if (unsubscribe) unsubscribe();
    unsubscribe = DbEngine.listen(path(), {
      orderBy: { field: 'date', direction: 'desc' },
      onData: (docs) => {
        cache = docs.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '')
          || String(b.docNo || '').localeCompare(String(a.docNo || ''), undefined, { numeric: true }));
        tableInstance.render(cache.map(listRow));
        if (openDetailId) showDetail(openDetailId, true);
      }
    });
    refreshVendorOptions();
    refreshItemDatalist();
    loadStamp();
  }

  const lineName = (it) => [it.item, it.spec].filter(Boolean).join(' ');

  function listRow(o) {
    const items = Array.isArray(o.items) ? o.items : [];
    const ordered = items.reduce((s, it) => s + rawNum(it.qty), 0);
    const got = items.reduce((s, it) => s + rawNum(it.received), 0);
    return {
      ...o,
      kindLabel: o.kind === 'overseas' ? '해외' : '국내',
      summary: (items[0] ? lineName(items[0]) : '') + (items.length > 1 ? ` 외 ${items.length - 1}건` : ''),
      totalText: sym(o.cur) + money(o.total, o.cur),
      progress: `${fmtNum(got)} / ${fmtNum(ordered)}`
    };
  }

  async function loadStamp() {
    stampUrl = '';
    logoUrl = '';
    const ok = (d) => (d && /^data:image\/(png|jpeg|webp);base64,/.test(d.dataUrl || '') ? d.dataUrl : '');
    const metaPath = base() + '/meta';
    try {
      const [st, lg] = await Promise.all([getDocOnce(metaPath, 'stamp'), getDocOnce(metaPath, 'logo')]);
      if (metaPath !== base() + '/meta') return;
      stampUrl = ok(st);
      logoUrl = ok(lg);
    } catch (e) { console.error('[도장·CI 읽기 실패]', e); }
  }

  function refreshItemDatalist() {
    const dl = el('po-item-list');
    if (dl) dl.innerHTML = ProductsModule.nameOptionsHtml();
  }
  function refreshVendorOptions() { CustomersModule.refreshSearchableSelectOptions('po-vendor-list'); }

  // ── 종류(국내/해외)에 따라 칸 바꾸기 ──────────────────────

  function applyKind() {
    const os = kindNow() === 'overseas';
    el('po-panel-bg').classList.toggle('po-is-os', os);
    el('po-pay-label').textContent = os ? 'Terms of payment (결제 조건)' : '지불조건';
    el('po-place-label').textContent = os ? '받을 주소 (영문, 발주서 표 위에 찍힘)' : '납품장소';
    el('po-pay').placeholder = os ? '예) T/T IN ADVANCE' : '예) 납품 후 익월 말 현금';
    document.querySelectorAll('#po-items-container .ri-price').forEach((p) => { p.value = money(p.value, curNow()); });
  }

  // ── 지난 단가 ─────────────────────────────────────────────

  /** 같은 통화의 지난 발주에서 이 품목의 단가: { mine: 이 공급업체 최근, others: 다른 공급업체 최근들 } */
  function pastPrices(name, spec, vendorId, cur) {
    let mine = null;
    const others = new Map();
    cache.forEach((o) => {
      if ((o.cur || 'KRW') !== cur || o.id === editingId) return;
      (o.items || []).forEach((it) => {
        if (it.item !== name || (it.spec || '') !== (spec || '') || !rawNum(it.unitPrice)) return;
        const rec = { price: rawNum(it.unitPrice), date: o.date, vendor: o.vendor, brand: it.brand || '' };
        if (o.vendorId === vendorId) { if (!mine) mine = rec; } else if (!others.has(o.vendorId)) others.set(o.vendorId, rec);
      });
    });
    return { mine, others: Array.from(others.values()) };
  }

  /** 품목을 고른 줄에 단가를 채운다: 이 공급업체에 마지막으로 발주한 단가 → (국내만) 최근 매입 단가 → 기준단가. */
  function fillPrice(tr, p) {
    const cur = curNow();
    const vendorId = el('po-vendor').value;
    const { mine, others } = pastPrices(p.name, p.spec || '', vendorId, cur);
    let price = mine ? mine.price : 0;
    let from = mine ? `지난 발주 ${sym(cur)}${money(mine.price, cur)} (${md(mine.date)})` : '';
    if (!price && cur === 'KRW') {
      const last = PurchaseModule.getCache().filter((r) => r.productId === p.id && r.vendorId === vendorId && rawNum(r.qty) > 0)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0];
      price = last ? rawNum(last.unitPrice) : rawNum(p.price);
      from = last ? `최근 매입 단가 (${md(last.date)})` : '기준단가';
    }
    tr.querySelector('.ri-price').value = money(price, cur);
    const brandIn = tr.querySelector('.ri-brand');
    if (brandIn && !brandIn.value.trim()) brandIn.value = (mine && mine.brand) || (others[0] && others[0].brand) || lastBrand();
    const oth = others.slice(0, 2).map((o) => `${escapeHtml(o.vendor || '')} ${sym(cur)}${money(o.price, cur)} (${md(o.date)})`).join(' · ');
    tr.querySelector('.ri-hint').innerHTML = [from ? `<span class="eu-recent">● ${escapeHtml(from)}</span>` : (cur === 'KRW' ? '' : '지난 발주 단가 없음'),
      oth ? `다른 곳: ${oth}` : ''].filter(Boolean).join(' · ');
    recalcRow(tr);
  }

  function lastBrand() {
    const rows = Array.from(document.querySelectorAll('#po-items-container .ri-brand')).map((x) => x.value.trim()).filter(Boolean);
    if (rows.length) return rows[rows.length - 1];
    const o = cache.find((x) => (x.items || []).some((it) => it.brand));
    return o ? o.items.find((it) => it.brand).brand : '';
  }

  // ── 품목 줄 ───────────────────────────────────────────────

  function addRow(data) {
    const key = 'o' + (++rowSeq);
    const container = el('po-items-container');
    const tr = document.createElement('tr');
    tr.className = 'sl-item-row';
    tr.setAttribute('data-rowkey', key);
    tr.dataset.lid = data?.lid || '';
    tr.innerHTML = `
      <td><span class="ri-no"></span></td>
      <td class="po-os"><input class="ri-brand" placeholder="Brand" value="${escapeHtml(data?.brand || '')}"></td>
      <td><input class="ri-item" placeholder="품목명" value="${escapeHtml(data?.item || '')}"></td>
      <td><input class="ri-spec" placeholder="규격" value="${escapeHtml(data?.spec || '')}"><div class="ri-hint"></div></td>
      <td><input class="ri-qty" type="number" value="${rawNum(data?.qty ?? 1)}"></td>
      <td><input class="ri-price" type="text" inputmode="decimal" value="${money(data?.unitPrice ?? 0, curNow())}"></td>
      <td><span class="ri-subtotal">0</span></td>
      <td><input class="ri-note" placeholder="" value="${escapeHtml(data?.note || '')}"></td>
      <td><button type="button" class="ri-del" title="이 줄 삭제" aria-label="이 줄 삭제">✕</button></td>
    `;
    container.appendChild(tr);
    EntryUI.bindItemRow(tr, {
      kind: 'purchase',
      partyHiddenId: 'po-vendor',
      partyName: () => el('po-vendor-name').value.trim(),
      recalcRow,
      onFill: fillPrice,       // 단가·안내는 발주서가 직접 채운다(통화가 다를 수 있어서)
      hidePrice: () => curNow() !== 'KRW',
      nextRow: (rowEl) => {
        let nx = rowEl.nextElementSibling;
        while (nx && !nx.classList.contains('sl-item-row')) nx = nx.nextElementSibling;
        if (nx) nx.querySelector('.ri-item').focus(); else { addRow(); container.lastElementChild.querySelector('.ri-item').focus(); }
      }
    });
    if (data?.item) tr.dataset.filled = `${data.item}|${data.spec || ''}`;
    recalcRow(tr);
    renumberRows();
  }

  function renumberRows() {
    document.querySelectorAll('#po-items-container .sl-item-row').forEach((row, idx) => { row.querySelector('.ri-no').textContent = idx + 1; });
  }

  function removeRow(rowEl) {
    const container = el('po-items-container');
    if (container.querySelectorAll('.sl-item-row').length <= 1) { alert('최소 한 줄은 있어야 합니다'); return; }
    if (rawNum(rowEl.dataset.received) > 0) { alert('이미 입고를 잡은 줄은 지울 수 없습니다'); return; }
    const nf = rowEl.nextElementSibling;
    if (nf && nf.classList.contains('ri-newform-row')) nf.remove();
    rowEl.remove();
    recalcTotal();
    renumberRows();
  }

  function rowValues(rowEl) {
    const qty = rawNum(rowEl.querySelector('.ri-qty').value);
    const price = rawNum(rowEl.querySelector('.ri-price').value);
    return { qty, price };
  }

  /** 국내: 부가세를 줄마다 반올림해 더한다(매입 전표와 같게). 해외: 부가세 없음, 센트까지. */
  function sumOf(items, kind, cur) {
    let subtotal = 0, vat = 0;
    items.forEach((it) => {
      const s = rawNum(it.qty) * rawNum(it.unitPrice);
      subtotal += s;
      if (kind !== 'overseas') vat += Math.round(s * 0.1);
    });
    const r = (n) => (cur === 'KRW' || cur === 'JPY' ? Math.round(n) : Math.round(n * 100) / 100);
    return { subtotal: r(subtotal), vat, total: r(subtotal + vat) };
  }

  function recalcRow(rowEl) {
    const v = rowValues(rowEl);
    rowEl.querySelector('.ri-subtotal').textContent = money(v.qty * v.price, curNow());
    recalcTotal();
  }

  function recalcTotal() {
    const rows = Array.from(document.querySelectorAll('#po-items-container .sl-item-row'))
      .map((r) => { const v = rowValues(r); return { qty: v.qty, unitPrice: v.price }; });
    const cur = curNow();
    const t = sumOf(rows, kindNow(), cur);
    el('po-doc-totals').textContent = kindNow() === 'overseas'
      ? `Amount ${sym(cur)}${money(t.total, cur)} (${cur} · 부가세 없음)`
      : `공급가액 ${t.subtotal.toLocaleString()} + 부가세(10%) ${t.vat.toLocaleString()} = 합계 ${t.total.toLocaleString()}`;
  }

  // ── 입력 폼 ───────────────────────────────────────────────

  function openPanel() {
    el('po-panel-bg').style.display = 'flex';
    EntryUI.setPageMode('po-panel-bg', true, closePanel);
  }

  function closePanel() {
    el('po-panel-bg').style.display = 'none';
    EntryUI.setPageMode('po-panel-bg', false);
    resetForm();
  }

  const TEXT_IDS = ['po-attn', 'po-attn-tel', 'po-attn-fax', 'po-attn-email', 'po-pay', 'po-trade', 'po-ship', 'po-due', 'po-place', 'po-notes'];

  function resetForm() {
    editingId = null;
    editingDocNo = null;
    el('po-kind').value = 'domestic';
    el('po-kind').disabled = false;
    el('po-cur').value = 'USD';
    el('po-date').value = todayStr();
    CustomersModule.setSearchableSelectValue('po-vendor-name', 'po-vendor', '');
    TEXT_IDS.forEach((id) => { el(id).value = ''; el(id).dataset.auto = ''; });
    el('po-prev').innerHTML = '';
    el('po-items-container').innerHTML = '';
    applyKind();
    addRow();
    el('po-panel-title').textContent = '새 발주서';
    el('po-docno-badge').style.display = 'none';
    el('po-save-btn').textContent = '저장';
  }

  function startNew(kind) {
    resetForm();
    el('po-kind').value = kind;
    applyKind();
    applyVendorDefaults(true);
    recalcTotal();
    el('po-panel-title').textContent = kind === 'overseas' ? '새 해외 발주서' : '새 국내 발주서';
    openPanel();
    el('po-vendor-name').focus();
  }

  /** 자동으로 넣은 값만 바꾼다 — 사람이 직접 쓴 값은 건드리지 않는다. */
  function setAuto(id, v) {
    const f = el(id);
    if (f.value.trim() && f.value !== f.dataset.auto) return;
    f.value = v || ''; f.dataset.auto = v || '';
  }

  /** 공급업체를 고르면: 담당자·연락처·조건은 그 업체에 마지막으로 쓴 발주서 것 → 없으면 거래처 정보·회사 설정. */
  function applyVendorDefaults(kindOnly) {
    const kind = kindNow();
    const os = kind === 'overseas';
    const vendorId = el('po-vendor').value;
    const c = vendorId ? CustomersModule.getCache().find((x) => x.id === vendorId) : null;
    const same = cache.filter((o) => (o.kind || 'domestic') === kind && o.id !== editingId);
    const last = (vendorId && same.find((o) => o.vendorId === vendorId)) || null;
    const any = same[0] || null;       // 같은 종류의 가장 최근 발주서(조건의 기본값)
    const co = company();
    if (!kindOnly || vendorId) {
      setAuto('po-attn', last ? last.attn : '');
      setAuto('po-attn-tel', (last && last.attnTel) || (c && c.tel) || '');
      setAuto('po-attn-fax', (last && last.attnFax) || (c && c.fax) || '');
      setAuto('po-attn-email', (last && last.attnEmail) || (c && c.email) || '');
    }
    const src = last || any;
    setAuto('po-pay', src ? src.pay : (os ? '' : (co.terms || '')));
    setAuto('po-trade', os && src ? src.trade : '');
    setAuto('po-ship', os && src ? src.ship : '');
    setAuto('po-due', !os && src ? src.due : '');
    setAuto('po-place', src && src.place ? src.place : (os ? (co.addrEn || '') : (co.addr || '')));
    if (last && os && last.cur && !editingId) { el('po-cur').value = last.cur; applyKind(); }
    renderPrevious();
  }

  /** 그 공급업체의 지난 발주서 — 눌러서 품목을 그대로 불러온다(수량만 고치면 됨). */
  function renderPrevious() {
    const box = el('po-prev');
    const vendorId = el('po-vendor').value;
    const list = vendorId && !editingId ? cache.filter((o) => o.vendorId === vendorId && (o.kind || 'domestic') === kindNow()).slice(0, 3) : [];
    box.innerHTML = list.length
      ? '<span style="color:var(--text2)">지난 발주 불러오기:</span> ' + list.map((o) =>
        `<button type="button" data-load="${escapeHtml(o.id)}" style="width:auto;margin-left:4px">${escapeHtml(o.docNo || '')} · ${(o.items || []).length}품목</button>`).join('')
      : '';
  }

  function loadPrevious(id) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    el('po-items-container').innerHTML = '';
    (o.items || []).forEach((it) => addRow({ ...it, lid: '', received: 0 }));
    recalcTotal();
    document.querySelector('#po-items-container .ri-qty')?.focus();
  }

  function fillForm(o) {
    el('po-kind').value = o.kind === 'overseas' ? 'overseas' : 'domestic';
    if (o.kind === 'overseas' && o.cur) el('po-cur').value = o.cur;
    applyKind();
    el('po-date').value = o.date || todayStr();
    CustomersModule.setSearchableSelectValue('po-vendor-name', 'po-vendor', o.vendorId || '');
    if (!o.vendorId) el('po-vendor-name').value = o.vendor || '';
    const map = { 'po-attn': o.attn, 'po-attn-tel': o.attnTel, 'po-attn-fax': o.attnFax, 'po-attn-email': o.attnEmail,
      'po-pay': o.pay, 'po-trade': o.trade, 'po-ship': o.ship, 'po-due': o.due, 'po-place': o.place, 'po-notes': o.notes };
    TEXT_IDS.forEach((id) => { el(id).value = map[id] || ''; el(id).dataset.auto = ''; });
    el('po-items-container').innerHTML = '';
    (o.items && o.items.length ? o.items : [null]).forEach((it) => {
      addRow(it || undefined);
      if (it) el('po-items-container').lastElementChild.dataset.received = rawNum(it.received);
    });
    recalcTotal();
  }

  function startEdit(id) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    resetForm();
    editingId = o.id;
    editingDocNo = o.docNo || null;
    fillForm(o);
    el('po-kind').disabled = (o.receipts || []).length > 0;   // 입고를 잡은 뒤에는 종류를 못 바꾼다
    el('po-panel-title').textContent = '발주서 수정';
    const badge = el('po-docno-badge');
    if (o.docNo) { badge.textContent = o.docNo; badge.style.display = ''; }
    el('po-save-btn').textContent = '수정 저장';
    openPanel();
  }

  /** 복사 — 공급업체·품목·조건은 그대로, 날짜는 오늘, 번호는 저장할 때 새로, 입고 기록은 따라가지 않는다. */
  function startCopy(id) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    resetForm();
    fillForm({ ...o, date: todayStr(), items: (o.items || []).map((it) => ({ ...it, lid: '', received: 0 })) });
    document.querySelectorAll('#po-items-container .sl-item-row').forEach((r) => { r.dataset.received = 0; });
    el('po-panel-title').textContent = '발주서 복사 (원본 ' + (o.docNo || '') + ')';
    openPanel();
    el('po-date').focus();
  }

  function statusOf(items) {
    const got = items.filter((it) => rawNum(it.received) > 0).length;
    if (!got) return '';
    return items.every((it) => rawNum(it.received) >= rawNum(it.qty)) ? 'done' : 'partial';
  }

  async function save() {
    const date = el('po-date').value;
    const vendorId = el('po-vendor').value;
    if (!date || !vendorId) { alert('발주일, 공급업체는 필수입니다'); return false; }
    const kind = kindNow();
    const cur = curNow();

    const items = Array.from(document.querySelectorAll('#po-items-container .sl-item-row')).map((r) => {
      const item = r.querySelector('.ri-item').value.trim();
      const spec = r.querySelector('.ri-spec').value.trim();
      const v = rowValues(r);
      const product = ProductsModule.findByNameSpec(item, spec);
      return {
        lid: r.dataset.lid || genId(), brand: kind === 'overseas' ? r.querySelector('.ri-brand').value.trim() : '',
        item, spec, qty: v.qty, unit: (product && product.unit) || 'EA', unitPrice: v.price,
        note: r.querySelector('.ri-note').value.trim(), productId: product ? product.id : '',
        received: rawNum(r.dataset.received)
      };
    }).filter((it) => it.item);
    if (!items.length) { alert('품목을 최소 1개 이상 입력하세요'); return false; }
    const short = items.find((it) => it.received > it.qty);
    if (short) { alert(`"${lineName(short)}"은(는) 이미 ${fmtNum(short.received)}개 입고를 잡았습니다. 발주 수량을 그보다 적게 할 수 없습니다.`); return false; }

    const vendor = CustomersModule.getCache().find((c) => c.id === vendorId) || { name: el('po-vendor-name').value.trim() };

    let docNo;
    try {
      docNo = editingDocNo || await genDocNo(counterPath(), prefix(), date);
    } catch (err) {
      alert(err.code === 'resource-exhausted'
        ? '지금 저장 요청이 몰려서 발주번호를 받지 못했습니다. 잠시(1분 정도) 기다렸다가 다시 저장해주세요.'
        : '발주번호 채번 중 오류가 발생했습니다: ' + err.message);
      console.error('[채번 실패]', err);
      return false;
    }

    const prev = editingId ? cache.find((r) => r.id === editingId) : null;
    const v = (id) => el(id).value.trim();
    const os = kind === 'overseas';
    const data = {
      docNo, kind, cur, date, vendorId, vendor: vendor.name || '',
      attn: v('po-attn'), attnTel: v('po-attn-tel'), attnFax: os ? '' : v('po-attn-fax'), attnEmail: v('po-attn-email'),
      items, ...sumOf(items, kind, cur),
      pay: v('po-pay'), trade: os ? v('po-trade') : '', ship: os ? v('po-ship') : '',
      due: os ? '' : v('po-due'), place: v('po-place'), notes: os ? '' : v('po-notes'),
      receipts: prev ? (prev.receipts || []) : [], status: statusOf(items),
      ...AuditLog.stamp()
    };
    const id = editingId || genId();
    try {
      await setDoc(path(), id, data);
    } catch (err) {
      alert('저장 중 오류가 발생했습니다: ' + err.message);
      console.error('[발주서 저장 실패]', err);
      return false;
    }
    lastSaved = { id, ...data };
    AuditLog.add({ kind: '발주서', action: editingId ? '수정' : '등록', docNo, party: data.vendor, date, total: data.total, cur, lines: items.length });
    return true;
  }

  function afterSave(o) {
    if (!o) return;
    if (InvoiceModule.isMobilePrint()) { printOrder(o); return; }
    let tries = 0;
    (function open() {
      if (cache.some((r) => r.id === o.id)) showDetail(o.id);
      else if (++tries < 20) setTimeout(open, 100);
    })();
  }

  async function remove(id) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    const got = (o.receipts || []).length;
    if (!Perm.guardDelete()) return;
    if (!confirm(`발주서 ${o.docNo || ''}(${o.vendor || ''})을(를) 삭제하시겠습니까?`
      + (got ? `\n\n입고를 ${got}번 잡은 발주서입니다. 이미 저장한 매입 전표는 지워지지 않고 그대로 남습니다.` : ''))) return;
    await deleteDoc(path(), id);
    AuditLog.add({ kind: '발주서', action: '삭제', docNo: o.docNo || '', party: o.vendor, date: o.date, total: o.total, cur: o.cur,
      lines: (o.items || []).length, snap: AuditLog.snapRows((o.items || []).map((it) => ({ ...it, total: rawNum(it.qty) * rawNum(it.unitPrice) }))) });
    if (openDetailId === id) hideDetail();
  }

  // ── 상세 · 입고(나눠 받기) ────────────────────────────────

  function hideDetail() {
    const p = el('po-detail-panel');
    p.style.display = 'none';
    p.innerHTML = '';
    openDetailId = null;
  }

  function showDetail(id, keepScroll) {
    const o = cache.find((r) => r.id === id);
    if (!o) { hideDetail(); return; }
    openDetailId = id;
    const cur = o.cur || 'KRW';
    const os = o.kind === 'overseas';
    const p = el('po-detail-panel');
    const terms = (os
      ? [['Terms of payment', o.pay], ['Trade Terms', o.trade], ['Shipping Method', o.ship], ['받을 주소', o.place]]
      : [['납기', o.due], ['납품장소', o.place], ['지불조건', o.pay], ['참고사항', o.notes]])
      .filter(([, v]) => v).map(([k, v]) => `<div><span style="color:var(--text2)">${k}</span> ${escapeHtml(v)}</div>`).join('');
    const left = (o.items || []).some((it) => rawNum(it.qty) > rawNum(it.received));
    const receipts = (o.receipts || []).map((r) => {
      const what = (r.lines || []).map((l) => {
        const it = (o.items || []).find((x) => x.lid === l.lid);
        return `${escapeHtml(it ? lineName(it) : '?')} ${fmtNum(l.qty)}`;
      }).join(', ');
      return `<div class="po-receipt">${escapeHtml(r.date || '')} · 매입 ${escapeHtml(r.purchaseDocNo || '')} · ${what}
        <button type="button" data-undo="${escapeHtml(r.rid)}" style="width:auto;margin-left:6px" title="이 입고 기록만 발주서에서 뺍니다. 매입 전표는 매입관리에서 따로 지워야 합니다.">기록 빼기</button></div>`;
    }).join('');
    p.innerHTML = `
      <div class="card-title" style="display:flex">발주서 ${escapeHtml(o.docNo || '')} 상세${AuditLog.lastHtml(o)}
        <span style="margin-left:8px">${statusBadge(o.status)}</span>
        <button id="po-detail-close" style="margin-left:auto">✕ 닫기</button>
      </div>
      <div style="font-size:12px;color:var(--text2);margin-bottom:8px">
        ${escapeHtml(o.date || '')} · ${os ? '해외' : '국내'} · ${escapeHtml(o.vendor || '')}${o.attn ? ' · ' + escapeHtml(o.attn) : ''}
      </div>
      ${TableEngine.renderStaticTable([
        { key: '__no', label: 'No.', align: 'center' },
        ...(os ? [{ key: 'brand', label: 'Brand' }] : []),
        { key: 'item', label: '품목명' },
        { key: 'spec', label: '규격' },
        { key: 'qty', label: '발주', align: 'right', render: (v) => fmtNum(v) },
        { key: 'received', label: '입고', align: 'right', render: (v) => fmtNum(v) },
        { key: 'remain', label: '남은 수량', align: 'right', render: (v) => (v > 0 ? `<b>${fmtNum(v)}</b>` : '0') },
        { key: 'unitPrice', label: '단가', align: 'right', render: (v) => money(v, cur) },
        { key: 'amount', label: '금액', align: 'right', render: (v) => money(v, cur) },
        { key: 'note', label: '비고' }
      ], (o.items || []).map((it) => ({ ...it, received: rawNum(it.received), remain: Math.max(0, rawNum(it.qty) - rawNum(it.received)), amount: rawNum(it.qty) * rawNum(it.unitPrice) })))}
      <div class="sl-doc-totals" style="margin-top:8px">${os
        ? `Amount ${sym(cur)}${money(o.total, cur)} (${cur})`
        : `공급가액 ${rawNum(o.subtotal).toLocaleString()} + 부가세(10%) ${rawNum(o.vat).toLocaleString()} = 합계 ${rawNum(o.total).toLocaleString()}`}</div>
      ${terms ? `<div style="font-size:12.5px;line-height:1.8;margin-top:8px">${terms}</div>` : ''}
      ${receipts ? `<div style="font-size:12.5px;line-height:2;margin-top:8px"><b>입고 기록</b>${receipts}</div>` : ''}
      <div class="btn-row" style="margin-top:12px;align-items:center">
        <button class="ls-btn-primary" id="po-detail-receive" style="width:auto"${left ? '' : ' disabled'} title="남은 수량이 채워진 매입 입력 화면을 엽니다. 들어온 만큼만 수량을 고쳐 저장하면 나머지는 남습니다.">입고 잡기</button>
        <button id="po-detail-print" style="width:auto">발주서 인쇄 · PDF</button>
        <button id="po-detail-image" style="width:auto" title="발주서를 그림(PNG)으로 저장합니다. 위챗·카톡으로 보낼 때 씁니다.">이미지로 저장</button>
        <button id="po-detail-copy" style="width:auto" title="같은 공급업체·품목으로 오늘 날짜 새 발주서를 엽니다">이 발주서 복사</button>
        ${stampUrl ? '<label style="font-size:12.5px;display:inline-flex;gap:4px;align-items:center"><input type="checkbox" id="po-detail-stamp" checked> 도장 찍기</label>' : ''}
      </div>
    `;
    p.style.display = 'block';
    el('po-detail-receive').addEventListener('click', () => toPurchase(id));
    el('po-detail-print').addEventListener('click', () => printOrder(id));
    el('po-detail-image').addEventListener('click', (e) => saveImage(id, e.currentTarget));
    el('po-detail-copy').addEventListener('click', () => startCopy(id));
    el('po-detail-close').addEventListener('click', hideDetail);
    p.querySelectorAll('button[data-undo]').forEach((b) => b.addEventListener('click', () => undoReceipt(id, b.getAttribute('data-undo'))));
    if (!keepScroll) p.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /** 입고 잡기 — 남은 수량으로 매입 입력 화면을 연다. 저장은 사람이 누른다. */
  function toPurchase(id) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    const lines = (o.items || []).map((it) => ({ ...it, remain: rawNum(it.qty) - rawNum(it.received) })).filter((it) => it.remain > 0);
    if (!lines.length) { alert('남은 수량이 없습니다'); return; }
    LayoutShell.navigate('purchase');
    PurchaseModule.startFromOrder(o, lines);
  }

  function recompute(o, receipts) {
    const got = new Map();
    receipts.forEach((r) => (r.lines || []).forEach((l) => got.set(l.lid, (got.get(l.lid) || 0) + rawNum(l.qty))));
    const items = (o.items || []).map((it) => ({ ...it, received: got.get(it.lid) || 0 }));
    return { items, receipts, status: statusOf(items) };
  }

  /** 매입 화면에서 이 발주서로 만든 매입을 저장한 직후 불린다. receipt = { date, purchaseDocNo, lines:[{ lid, qty }] } */
  async function applyReceipt(id, receipt) {
    const o = cache.find((r) => r.id === id);
    if (!o || !receipt) return;
    const lines = (receipt.lines || []).filter((l) => l.lid && rawNum(l.qty) > 0);
    if (!lines.length) return;
    const receipts = (o.receipts || []).concat([{ rid: genId(), date: receipt.date, purchaseDocNo: receipt.purchaseDocNo, lines }]);
    try { await updateDoc(path(), id, recompute(o, receipts)); }
    catch (e) { console.error('[발주서 입고 표시 실패]', e); alert('매입은 저장됐지만 발주서에 입고 표시를 하지 못했습니다: ' + e.message); }
  }

  async function undoReceipt(id, rid) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    const r = (o.receipts || []).find((x) => x.rid === rid);
    if (!r) return;
    if (!confirm(`${r.date} 입고 기록(매입 ${r.purchaseDocNo || ''})을 발주서에서 뺄까요?\n\n매입 전표는 지워지지 않습니다. 잘못 잡은 입고라면 매입관리에서 그 전표도 지워 주세요.`)) return;
    await updateDoc(path(), id, recompute(o, (o.receipts || []).filter((x) => x.rid !== rid)));
  }

  // ── 발주서 양식 ───────────────────────────────────────────

  /** 영문 발주서의 Specification 칸: 품목명이 한글이면 규격만, 아니면 품목명 + 규격. */
  function specText(it) {
    if (/[가-힣]/.test(it.item || '') && it.spec) return it.spec;
    return lineName(it);
  }

  function buildOverseas(o, co, withStamp) {
    const items = o.items || [];
    const cur = o.cur || 'USD';
    const MIN_ROWS = 20;
    const blank = '<tr><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>'.repeat(Math.max(0, MIN_ROWS - items.length));
    const row = (k, v) => `<span>${k}</span><div>${escapeHtml(v || '')}</div>`;
    const m = (n) => `<span class="po-cur">${sym(cur)}</span>${money(n, cur)}`;
    return `
      <div class="po-doc">
        <h1>PURCHASE ORDER</h1>
        <div class="po-top">
          <div class="po-to">
            <div class="po-kv">${row('No.', o.docNo)}${row('Attn', o.vendor)}${row('Name', o.attn)}${row('Tel', o.attnTel)}${row('e-mail', o.attnEmail)}</div>
            <div class="po-term">Terms of payment : ${escapeHtml(o.pay || '')}</div>
            <div class="po-term">Trade Terms: ${escapeHtml(o.trade || '')}</div>
            <div class="po-term po-ship">Shipping Method: ${escapeHtml(o.ship || '')}</div>
          </div>
          <div class="po-from">
            <div class="po-kv">
              ${row('Date', String(o.date || '').replace(/-/g, '.'))}
              <span>From</span><div class="po-co">${logoUrl ? `<img class="po-logo" alt="" src="${logoUrl}">` : ''}<b>${escapeHtml(co.companyEn || co.company || '')}</b></div>
              ${row('Name', co.ceoEn || co.ceo)}${row('Tel', co.tel)}${row('Fax', co.fax)}${row('e-mail', co.email)}
            </div>
            ${withStamp && stampUrl ? `<img class="po-stamp" alt="" src="${stampUrl}">` : ''}
          </div>
        </div>
        <div class="po-addr">${escapeHtml(o.place || co.addrEn || '')}</div>
        <table class="po-table">
          <colgroup><col style="width:13mm"><col style="width:25mm"><col><col style="width:18mm"><col style="width:23mm"><col style="width:25mm"><col style="width:33mm"></colgroup>
          <thead><tr><th>No.</th><th>Brand</th><th>Specification</th><th>Q'ty</th><th>Unit Price</th><th>Amount</th><th>Note</th></tr></thead>
          <tbody>
            ${items.map((it, i) => `
              <tr>
                <td>${i + 1}</td>
                <td class="l">${escapeHtml(it.brand || '')}</td>
                <td class="l">${escapeHtml(specText(it))}</td>
                <td>${fmtNum(it.qty)}</td>
                <td class="r">${m(it.unitPrice)}</td>
                <td class="r">${m(rawNum(it.qty) * rawNum(it.unitPrice))}</td>
                <td class="l">${escapeHtml(it.note || '')}</td>
              </tr>`).join('')}
            ${blank}
          </tbody>
          <tfoot><tr><td colspan="4"></td><td class="l">Amount</td><td class="r po-total">${m(o.total)}</td><td></td></tr></tfoot>
        </table>
      </div>`;
  }

  /** 국내 발주서 — 견적서와 같은 모양(.qt-doc)에 제목·문구만 발주서로. */
  function buildDomestic(o, co, vendor, withStamp) {
    const items = o.items || [];
    const kv = (k, v) => (v ? `<span>${k}</span><div>${escapeHtml(v)}</div>` : '');
    const MIN_ROWS = 8;
    const filler = items.length < MIN_ROWS
      ? '<tr class="qt-fill"><td></td><td colspan="6">— 이 하 여 백 —</td></tr>' + '<tr class="qt-blank"><td colspan="7"></td></tr>'.repeat(MIN_ROWS - items.length - 1)
      : '';
    const addr = [co.addr, co.tel ? 'Tel ' + co.tel : '', co.fax ? 'Fax ' + co.fax : ''].filter(Boolean).join('  ·  ');
    const kor = typeof QuoteModule !== 'undefined' ? QuoteModule.korAmount(o.subtotal) : '';
    return `
      <div class="qt-doc po-dm-doc">
        <div class="qt-head">
          <h1>발주서</h1>
          <div class="qt-meta"><span>No.</span><b>${escapeHtml(o.docNo || '')}</b><span>Date</span><b>${escapeHtml(o.date || '')}</b></div>
        </div>
        <div class="qt-parties">
          <div class="qt-party">
            <h2>수 신</h2>
            <div class="qt-who">${escapeHtml(vendor.name || o.vendor || '')}<small>귀중</small></div>
            <div class="qt-kv">${kv('Attn', o.attn)}${kv('Tel', o.attnTel || vendor.tel)}${kv('Fax', o.attnFax || vendor.fax)}${kv('e-mail', o.attnEmail)}</div>
          </div>
          <div class="qt-party qt-sup">
            <h2>발 주 자</h2>
            <div class="qt-who">${logoUrl ? `<img class="qt-logo" alt="" src="${logoUrl}">` : ''}${escapeHtml(co.company || '')}${withStamp && stampUrl ? `<img class="qt-stamp" alt="" src="${stampUrl}">` : ''}</div>
            <div class="qt-kv">${kv('등록번호', co.bizno)}${kv('대표', co.ceo)}${kv('Tel', co.tel)}${kv('Fax', co.fax)}${kv('e-mail', co.email)}</div>
          </div>
        </div>
        <div class="qt-greet">아래와 같이 발주합니다.</div>
        <div class="qt-amount">
          <span class="qt-lb">발주 금액</span>
          <span class="qt-kor">일금 ${kor} 원정</span>
          <span class="qt-vatnote">(부가세 별도)</span>
          <span class="qt-num">₩${rawNum(o.subtotal).toLocaleString()}</span>
        </div>
        <table class="qt-table">
          <colgroup><col style="width:9mm"><col style="width:42mm"><col><col style="width:14mm"><col style="width:24mm"><col style="width:27mm"><col style="width:26mm"></colgroup>
          <thead><tr><th>No.</th><th>품명</th><th>규격</th><th>수량</th><th>단가</th><th>금액</th><th>비고</th></tr></thead>
          <tbody>
            ${items.map((it, i) => `
              <tr>
                <td class="qt-no">${i + 1}</td>
                <td class="l">${escapeHtml(it.item || '')}</td>
                <td class="l">${escapeHtml(it.spec || '')}</td>
                <td>${fmtNum(it.qty)}</td>
                <td class="r">${fmtNum(it.unitPrice)}</td>
                <td class="r">${fmtNum(rawNum(it.qty) * rawNum(it.unitPrice))}</td>
                <td class="l">${escapeHtml(it.note || '')}</td>
              </tr>`).join('')}
            ${filler}
          </tbody>
          <tfoot>
            <tr><td colspan="5" class="qt-lb">공급가액</td><td class="r" colspan="2">${rawNum(o.subtotal).toLocaleString()}</td></tr>
            <tr class="qt-sub"><td colspan="5" class="qt-lb">부가세</td><td class="r" colspan="2">${rawNum(o.vat).toLocaleString()}</td></tr>
            <tr class="qt-sub"><td colspan="5" class="qt-lb">합계 (부가세 포함)</td><td class="r" colspan="2">${rawNum(o.total).toLocaleString()}</td></tr>
          </tfoot>
        </table>
        <div class="qt-boxes">
          <div class="qt-box">
            <h3>납품 및 지불조건</h3>
            <div class="qt-kv qt-kv-wide">
              <span>납 기</span><div>${escapeHtml(o.due || '')}</div>
              <span>납품장소</span><div>${escapeHtml(o.place || '')}</div>
              <span>지불조건</span><div>${escapeHtml(o.pay || '')}</div>
            </div>
          </div>
          <div class="qt-box"><h3>참고사항</h3><div class="qt-notes">${escapeHtml(o.notes || '')}</div></div>
        </div>
        ${addr ? `<div class="qt-foot">${escapeHtml(addr)}</div>` : ''}
      </div>`;
  }

  /** 발주서 한 장의 양식과 파일 이름. 인쇄·PDF 와 이미지 저장이 같은 것을 쓴다. */
  function docOf(o) {
    const co = company();
    const vendor = CustomersModule.getCache().find((c) => c.id === o.vendorId) || { name: o.vendor };
    const box = el('po-detail-stamp');
    const withStamp = !(box && openDetailId === o.id && !box.checked);
    return {
      html: o.kind === 'overseas' ? buildOverseas(o, co, withStamp) : buildDomestic(o, co, vendor, withStamp),
      // 파일 이름: 공급업체_PO_GS20261222-01 / 공급업체_발주서GS20261222-01
      name: `${o.vendor || ''}_${o.kind === 'overseas' ? 'PO_' : '발주서'}${o.docNo || ''}`
    };
  }

  function printOrder(idOrOrder) {
    const o = typeof idOrOrder === 'string' ? cache.find((r) => r.id === idOrOrder) : idOrOrder;
    if (!o) return;
    const d = docOf(o);
    InvoiceModule.presentDoc(d.html, d.name);
  }

  async function saveImage(id, btn) {
    const o = cache.find((r) => r.id === id);
    if (!o) return;
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = '이미지 만드는 중…';
    try { const d = docOf(o); await InvoiceModule.exportImage(d.html, d.name); }
    catch (e) { alert('이미지를 만들지 못했습니다: ' + (e && e.message ? e.message : e) + '\n인터넷 연결을 확인한 뒤 다시 눌러 주세요.'); }
    finally { btn.disabled = false; btn.textContent = label; }
  }

  function getCache() { return cache; }

  function clearData() {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    closePanel();
    cache = [];
    stampUrl = '';
    logoUrl = '';
    hideDetail();
    tableInstance.render(cache);
  }

  return { init, startListening, clearData, getCache, applyReceipt, refreshItemDatalist, refreshVendorOptions, reloadStamp: loadStamp };
})();

window.OrderModule = OrderModule;
