// ══════════════════════════════════════════════════════════════
// quote.js — 견적서 작성 · 목록 · 인쇄 · 매출로 넘기기
// iERP 2.0 / 화면 모듈
//
// 의존성: security.js, db.js, auth.js, layout-shell.js, table-engine.js,
//         customers.js, products.js, entry-ui.js, invoice.js(인쇄·PDF), sales.js(매출로 넘기기)
// 데이터 경로: users/{safeId}/companies/{companyId}/quotes/{id}      (견적서 한 장 = 문서 하나)
//             users/{safeId}/companies/{companyId}/counters/{Q+날짜}  (견적번호 채번용)
//             users/{safeId}/companies/{companyId}/meta/stamp         (도장 그림 — 설정 화면에서 올림)
//
// 견적은 장부가 아니다. 매출·매입(sales/purchases)과 떨어진 곳에 있어 재고·합계·원장·
// 홈택스 엑셀에 들어가지 않는다. 수주가 되면 「매출로 넘기기」로 매출 입력 화면을 열고,
// 거기서 저장해야 매출 전표가 된다(전표번호·FIFO·재고는 기존 매출 저장이 한다).
//
// 문서 모양:
//   { docNo, date, buyerId, buyer, attn, attnTel, attnFax, items:[{ item, spec, qty, unit, unitPrice, productId }],
//     subtotal, vat, total, due, place, pay, validUntil, notes, status:''|'ordered', orderedAt }
// ══════════════════════════════════════════════════════════════

const QuoteModule = (() => {
  let cache = [];
  let openDetailId = null;
  let tableInstance = null;
  let editingId = null;
  let lastSaved = null;   // 방금 저장한 견적서(저장 뒤 바로 보여 주려고)
  let editingDocNo = null;
  let pendingDraftId = null; // AI 임시 견적을 확인하던 중이면 그 id
  let unsubscribe = null;
  let rowSeq = 0;
  let logoUrl = '';          // 지금 회사의 CI(로고) 그림(data URL). 없으면 빈 문자열
  let stampUrl = '';         // 지금 회사의 도장 그림(data URL). 없으면 빈 문자열

  const base = () => `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}`;
  const path = () => base() + '/quotes';
  const counterPath = () => base() + '/counters';
  const el = (id) => document.getElementById(id);

  function init() {
    const panel = LayoutShell.registerPanel('quote');
    panel.innerHTML = `
      <div class="card" id="qt-list-card">
        <div class="card-title card-title-action" style="display:flex;align-items:center">
          견적서
          <button class="ls-btn-primary" id="qt-add-btn" style="margin-left:auto;width:auto">+ 새 견적서</button>
        </div>
      </div>
      <div class="card" id="qt-detail-panel" style="margin-top:16px;display:none"></div>

      <div class="side-panel-bg" id="qt-panel-bg" style="display:none">
        <div class="side-panel side-panel-wide">
          <div class="card-title" style="display:flex;align-items:center">
            <span id="qt-panel-title">새 견적서</span>
            <span id="qt-docno-badge" class="badge badge-blue" style="display:none;margin-left:8px"></span>
            <button id="qt-panel-close" style="margin-left:auto" aria-label="닫기" title="닫기">✕</button>
          </div>
          <div class="form-grid">
            <div class="form-section">견적 정보</div>
            <div class="fg"><label>견적일 *</label><input id="qt-date" type="date"></div>
            <div class="fg"><label>거래처 * (이름 입력해서 검색)</label>
              <input id="qt-buyer-name" list="qt-buyer-list" placeholder="거래처명 입력">
              <datalist id="qt-buyer-list"></datalist>
              <input type="hidden" id="qt-buyer">
            </div>
            <div class="fg"><label>담당자 (Attn)</label><input id="qt-attn" placeholder="받는 분"></div>
            <div class="fg"><label>담당자 전화</label><input id="qt-attn-tel" placeholder="비우면 거래처 전화번호"></div>
            <div class="fg"><label>담당자 팩스</label><input id="qt-attn-fax" placeholder="비우면 거래처 팩스번호"></div>
            <div class="fg"><label>유효기간</label><input id="qt-valid" type="date"></div>
          </div>

          <table class="sl-items-table">
            <thead>
              <tr>
                <th class="c-no">No.</th><th class="c-item">품목명</th><th class="c-spec">규격</th>
                <th class="c-qty">수량</th><th class="c-price">단가</th>
                <th class="c-sub">금액</th><th class="c-del"></th>
              </tr>
            </thead>
            <tbody id="qt-items-container"></tbody>
          </table>
          <datalist id="qt-item-list"></datalist>
          <div class="sl-row-btns">
          <button type="button" id="qt-add-row-btn" class="sl-add-row-btn">+ 품목 추가</button>
          <button type="button" id="qt-add-disc-btn" class="sl-add-row-btn sl-add-disc-btn" title="견적에서 깎아 줄 금액을 한 줄로 넣습니다">− 할인</button>
          </div>

          <div class="sl-doc-totals" id="qt-doc-totals">공급가액 0 + 부가세(10%) 0 = 합계 0</div>

          <div class="form-grid" style="margin-top:14px">
            <div class="form-section">계약 및 지불조건 (견적서에 찍힘)</div>
            <div class="fg"><label>납기</label><input id="qt-due" placeholder="예) 발주 후 2주"></div>
            <div class="fg"><label>납품장소</label><input id="qt-place" placeholder="예) 귀사 지정 장소"></div>
            <div class="fg" style="grid-column:1/-1"><label>지불조건</label><input id="qt-pay" placeholder="예) 납품 후 익월 말 현금"></div>
            <div class="fg" style="grid-column:1/-1"><label>참고사항</label><textarea id="qt-notes" rows="3" placeholder="견적서 아래에 찍을 내용"></textarea></div>
          </div>

          <div class="btn-row" style="margin-top:10px">
            <button class="ls-btn-primary" id="qt-save-btn" style="width:auto">저장</button>
            <button id="qt-cancel-btn">취소</button>
          </div>
        </div>
      </div>
    `;

    el('qt-date').value = todayStr();
    addRow();

    el('qt-add-btn').addEventListener('click', () => { resetForm(); applyLastTerms(); openPanel(); el('qt-buyer-name').focus(); });
    CustomersModule.bindSearchableSelect('qt-buyer-name', 'qt-buyer', 'qt-buyer-list');
    el('qt-buyer-name').addEventListener('change', () => setTimeout(fillBuyerContact, 0));
    EntryUI.bindParty('qt-buyer-name', 'qt-buyer', '거래처', () => {
      fillBuyerContact();
      const first = Array.from(document.querySelectorAll('#qt-items-container .ri-item')).find((x) => !x.value.trim());
      (first || document.querySelector('#qt-items-container .ri-item'))?.focus();
    });
    el('qt-panel-close').addEventListener('click', closePanel);
    el('qt-panel-bg').addEventListener('click', (e) => { if (e.target.id === 'qt-panel-bg') closePanel(); });
    bindSaveButton(el('qt-save-btn'), save, () => {
      const draftId = pendingDraftId;
      const saved = lastSaved;
      lastSaved = null;
      closePanel();
      if (draftId && typeof AiDrafts !== 'undefined') AiDrafts.draftConfirmed(draftId);
      afterSave(saved);
    });
    el('qt-cancel-btn').addEventListener('click', closePanel);
    el('qt-add-row-btn').addEventListener('click', () => addRow());
    el('qt-add-disc-btn').addEventListener('click', () => { addDiscountRow().querySelector('.ri-price').select(); });

    const items = el('qt-items-container');
    items.addEventListener('input', (e) => {
      if (e.target.classList.contains('ri-qty') || e.target.classList.contains('ri-price')) recalcRow(e.target.closest('.sl-item-row'));
    });
    items.addEventListener('change', (e) => {
      const row = e.target.closest('.sl-item-row');
      if (row && EntryUI.isDiscountRow(row)) { recalcRow(row); return; } // 할인 줄은 품목 찾기를 하지 않는다
      if (!row || EntryUI.isFilled(row)) return; // 목록 창(EntryUI)으로 이미 채운 줄은 건드리지 않는다
      if (e.target.classList.contains('ri-item')) { ProductsModule.pickItemName(row); recalcRow(row); }
      if (e.target.classList.contains('ri-spec')) { ProductsModule.pickItemSpec(row); recalcRow(row); }
    });
    items.addEventListener('click', (e) => {
      const del = e.target.closest('.ri-del');
      if (del) removeRow(del.closest('.sl-item-row'));
    });

    tableInstance = TableEngine.create('quote', {
      container: el('qt-list-card'),
      columns: [
        { key: '__no', label: 'No.', align: 'center' },
        { key: 'docNo', label: '견적No.', render: (v) => `<span class="sl-docno-link">${escapeHtml(v || '')}</span>` },
        { key: 'date', label: '견적일' },
        { key: 'buyer', label: '거래처' },
        { key: 'summary', label: '품목' },
        { key: 'subtotal', label: '공급가액', align: 'right', render: (v) => fmtNum(v) },
        { key: 'vat', label: '부가세', align: 'right', render: (v) => fmtNum(v) },
        { key: 'total', label: '합계', align: 'right', render: (v) => '₩' + fmtNum(v) },
        { key: 'validUntil', label: '유효기간' },
        { key: 'status', label: '상태', align: 'center', render: (v) => v === 'ordered' ? '<span class="badge badge-blue">수주</span>' : '' }
      ],
      dateFilter: true,
      dateField: 'date',
      searchFields: ['buyer', 'summary', 'docNo'],
      rowId: (row) => row.id,
      onRowClick: (id) => showDetail(id),
      rowActions: (row) => `<button type="button" data-act="print" data-id="${escapeHtml(String(row.id))}">${uiIcon('invoice')}견적서</button>`
        + rowIconBtn('edit', row.id) + rowIconBtn('del', row.id)
    });

    el('qt-list-card').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-act');
      if (act === 'print') printQuote(id);
      if (act === 'edit') startEdit(id);
      if (act === 'del') remove(id);
    });
  }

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
    CustomersModule.refreshSearchableSelectOptions('qt-buyer-list');
    refreshItemDatalist();
    loadStamp();
  }

  function listRow(q) {
    const items = Array.isArray(q.items) ? q.items : [];
    const first = items[0] ? items[0].item + (items[0].spec ? ` ${items[0].spec}` : '') : '';
    return { ...q, summary: first + (items.length > 1 ? ` 외 ${items.length - 1}건` : '') };
  }

  /** 도장은 저장소(코드)에 넣지 않고, 로그인 안쪽 자료에서 읽는다. */
  async function loadStamp() {
    stampUrl = '';
    logoUrl = '';
    const ok = (d) => (d && /^data:image\/(png|jpeg|webp);base64,/.test(d.dataUrl || '') ? d.dataUrl : '');
    const metaPath = base() + '/meta';
    try {
      const [st, lg] = await Promise.all([getDocOnce(metaPath, 'stamp'), getDocOnce(metaPath, 'logo')]);
      if (metaPath !== base() + '/meta') return;   // 읽는 사이 회사가 바뀌었으면 버린다
      stampUrl = ok(st);
      logoUrl = ok(lg);
    } catch (e) { console.error('[도장·CI 읽기 실패]', e); }
  }

  function refreshItemDatalist() {
    const dl = el('qt-item-list');
    if (!dl) return;
    dl.innerHTML = ProductsModule.nameOptionsHtml();
    document.querySelectorAll('#qt-items-container .sl-item-row').forEach((r) =>
      ProductsModule.fillSpecList(r, r.querySelector('.ri-item').value.trim()));
  }
  function refreshBuyerOptions() { CustomersModule.refreshSearchableSelectOptions('qt-buyer-list'); }

  // ── 품목 줄 ───────────────────────────────────────────────

  /** 할인 줄. 견적서는 「부가세 별도」 금액이 크게 찍히므로 새 줄은 공급가액에서 빼는 것이 기본이다. */
  function addDiscountRow(data) {
    const tr = EntryUI.makeDiscountRow(data, { incl: false });
    tr.setAttribute('data-rowkey', 'q' + (++rowSeq));
    el('qt-items-container').appendChild(tr);
    recalcRow(tr);
    renumberRows();
    return tr;
  }

  function addRow(data) {
    if (data?.isDiscount) return addDiscountRow(data);
    const key = 'q' + (++rowSeq);
    const container = el('qt-items-container');
    const tr = document.createElement('tr');
    tr.className = 'sl-item-row';
    tr.setAttribute('data-rowkey', key);
    tr.innerHTML = `
      <td><span class="ri-no"></span></td>
      <td><input class="ri-item" placeholder="품목명" value="${escapeHtml(data?.item || '')}"></td>
      <td><input class="ri-spec" placeholder="규격" value="${escapeHtml(data?.spec || '')}"><div class="ri-hint"></div></td>
      <td><input class="ri-qty" type="number" value="${rawNum(data?.qty ?? 1)}"></td>
      <td><input class="ri-price" type="text" inputmode="numeric" value="${fmtNum(data?.unitPrice ?? 0)}"></td>
      <td><span class="ri-subtotal">0</span></td>
      <td><button type="button" class="ri-del" title="이 줄 삭제" aria-label="이 줄 삭제">✕</button></td>
    `;
    container.appendChild(tr);
    EntryUI.bindItemRow(tr, {
      kind: 'sale', // 단가 채우기는 매출과 같다: 그 거래처의 최근 매출 단가 → 품목 기준단가
      partyHiddenId: 'qt-buyer',
      partyName: () => el('qt-buyer-name').value.trim(),
      recalcRow,
      nextRow: (rowEl) => {
        let nx = rowEl.nextElementSibling;
        while (nx && !nx.classList.contains('sl-item-row')) nx = nx.nextElementSibling;
        if (nx) nx.querySelector('.ri-item').focus(); else { addRow(); container.lastElementChild.querySelector('.ri-item').focus(); }
      }
    });
    if (data?.item) tr.dataset.filled = `${data.item}|${data.spec || ''}`;
    bindCommaInput(tr.querySelector('.ri-price'));
    recalcRow(tr);
    renumberRows();
  }

  function renumberRows() {
    document.querySelectorAll('#qt-items-container .sl-item-row').forEach((row, idx) => {
      const no = row.querySelector('.ri-no');
      if (no) no.textContent = idx + 1;
    });
  }

  function removeRow(rowEl) {
    const container = el('qt-items-container');
    if (container.querySelectorAll('.sl-item-row').length <= 1) { alert('최소 한 줄은 있어야 합니다'); return; }
    const nf = rowEl.nextElementSibling;
    if (nf && nf.classList.contains('ri-newform-row')) nf.remove();
    rowEl.remove();
    recalcTotal();
    renumberRows();
  }

  function rowValues(rowEl) {
    if (EntryUI.isDiscountRow(rowEl)) return EntryUI.discountValues(rowEl);
    const qty = rawNum(rowEl.querySelector('.ri-qty').value);
    const price = rawNum(rowEl.querySelector('.ri-price').value);
    return { qty, price, subtotal: qty * price };
  }

  function recalcRow(rowEl) {
    rowEl.querySelector('.ri-subtotal').textContent = rowValues(rowEl).subtotal.toLocaleString();
    recalcTotal();
  }

  /** 부가세는 줄마다 반올림해 더한다 — 「매출로 넘기기」 뒤의 매출 전표 합계와 1원도 다르지 않게. */
  function sumOf(items) {
    let subtotal = 0, vat = 0;
    items.forEach((it) => {
      if (it.isDiscount) { const d = EntryUI.discountSums(rawNum(it.discountAmt), it.discountIncl); subtotal += d.subtotal; vat += d.vat; return; }
      const s = rawNum(it.qty) * rawNum(it.unitPrice); subtotal += s; vat += Math.round(s * 0.1);
    });
    return { subtotal, vat, total: subtotal + vat };
  }

  function recalcTotal() {
    const rows = Array.from(document.querySelectorAll('#qt-items-container .sl-item-row'))
      .map((r) => { const v = rowValues(r); return { ...v, unitPrice: v.price }; });
    const t = sumOf(rows);
    el('qt-doc-totals').textContent =
      `공급가액 ${t.subtotal.toLocaleString()} + 부가세(10%) ${t.vat.toLocaleString()} = 합계 ${t.total.toLocaleString()}`;
  }

  // ── 입력 폼 ───────────────────────────────────────────────

  function openPanel() {
    el('qt-panel-bg').style.display = 'flex';
    EntryUI.setPageMode('qt-panel-bg', true, closePanel);
  }

  function closePanel() {
    el('qt-panel-bg').style.display = 'none';
    EntryUI.setPageMode('qt-panel-bg', false);
    resetForm();
  }

  function resetForm() {
    pendingDraftId = null;
    editingId = null;
    editingDocNo = null;
    el('qt-date').value = todayStr();
    CustomersModule.setSearchableSelectValue('qt-buyer-name', 'qt-buyer', '');
    ['qt-attn', 'qt-attn-tel', 'qt-attn-fax', 'qt-valid', 'qt-due', 'qt-place', 'qt-pay', 'qt-notes'].forEach((id) => { el(id).value = ''; });
    el('qt-attn-tel').dataset.auto = ''; el('qt-attn-fax').dataset.auto = '';
    el('qt-items-container').innerHTML = '';
    addRow();
    el('qt-panel-title').textContent = '새 견적서';
    el('qt-docno-badge').style.display = 'none';
    el('qt-save-btn').textContent = '저장';
  }

  /** 새 견적서의 조건 칸은 바로 앞 견적서의 것을 미리 넣어 둔다 (없으면 회사 정보의 결제조건). */
  function applyLastTerms() {
    const last = cache[0];
    const { companies, activeCoIdx } = getAuthState();
    const co = (companies && companies[activeCoIdx]) || {};
    el('qt-due').value = last ? (last.due || '') : '';
    el('qt-place').value = last ? (last.place || '') : '';
    el('qt-pay').value = last ? (last.pay || '') : (co.terms || '');
    el('qt-notes').value = last ? (last.notes || '') : '';
  }

  /** 거래처를 고르면 담당자 전화·팩스 칸에 거래처 번호를 넣어 둔다.
   *  사람이 직접 쓴 번호는 건드리지 않고, 앞서 자동으로 넣은 번호만 새 거래처 것으로 바꾼다. */
  function fillBuyerContact() {
    const id = el('qt-buyer').value;
    const c = id ? CustomersModule.getCache().find((x) => x.id === id) : null;
    [['qt-attn-tel', 'tel'], ['qt-attn-fax', 'fax']].forEach(([fid, key]) => {
      const f = el(fid);
      if (f.value.trim() && f.value !== f.dataset.auto) return;
      const v = (c && c[key]) || '';
      f.value = v; f.dataset.auto = v;
    });
  }

  function fillForm(q) {
    el('qt-date').value = q.date || todayStr();
    CustomersModule.setSearchableSelectValue('qt-buyer-name', 'qt-buyer', q.buyerId || '');
    if (!q.buyerId) el('qt-buyer-name').value = q.buyer || '';
    el('qt-attn').value = q.attn || '';
    el('qt-attn-tel').value = q.attnTel || ''; el('qt-attn-tel').dataset.auto = '';
    el('qt-attn-fax').value = q.attnFax || ''; el('qt-attn-fax').dataset.auto = '';
    el('qt-valid').value = q.validUntil || '';
    el('qt-due').value = q.due || '';
    el('qt-place').value = q.place || '';
    el('qt-pay').value = q.pay || '';
    el('qt-notes').value = q.notes || '';
    el('qt-items-container').innerHTML = '';
    (q.items && q.items.length ? q.items : [null]).forEach((it) => addRow(it || undefined));
    recalcTotal();
  }

  function startEdit(id) {
    const q = cache.find((r) => r.id === id);
    if (!q) return;
    resetForm();
    fillForm(q);
    editingId = q.id;
    editingDocNo = q.docNo || null;
    el('qt-panel-title').textContent = '견적서 수정';
    const badge = el('qt-docno-badge');
    if (q.docNo) { badge.textContent = q.docNo; badge.style.display = ''; }
    el('qt-save-btn').textContent = '수정 저장';
    openPanel();
  }

  /** 복사 — 거래처·품목·조건은 그대로, 날짜는 오늘, 번호는 저장할 때 새로. */
  function startCopy(id) {
    const q = cache.find((r) => r.id === id);
    if (!q) return;
    resetForm();
    fillForm({ ...q, date: todayStr(), validUntil: '' });
    el('qt-panel-title').textContent = '견적서 복사 (원본 ' + (q.docNo || '') + ')';
    openPanel();
    el('qt-date').focus();
  }

  /** AI 임시 견적(ai-drafts.js)을 입력 화면에 채워 연다. 여기서 저장해야 견적서가 된다. */
  function startFromDraft(d) {
    resetForm();
    applyLastTerms();
    el('qt-date').value = d.date || todayStr();
    CustomersModule.setSearchableSelectValue('qt-buyer-name', 'qt-buyer', d.partnerId || '');
    if (!d.partnerId) el('qt-buyer-name').value = d.partnerName || '';
    fillBuyerContact();
    // 말한 조건은 제 칸에. 말하지 않은 칸은 새 견적서처럼 앞 견적서의 것이 남는다
    [['qt-due', d.due], ['qt-valid', d.validUntil], ['qt-place', d.place], ['qt-pay', d.pay], ['qt-notes', d.memo]]
      .forEach(([id, v]) => { if (v) el(id).value = v; });
    el('qt-items-container').innerHTML = '';
    (d.items || []).forEach((it) => addRow({ ...it, qty: Math.abs(rawNum(it.qty)) || 1 }));
    if (!(d.items || []).length) addRow();
    if (d.discount) addDiscountRow({ discountAmt: d.discount.amt, discountIncl: d.discount.incl });
    el('qt-panel-title').textContent = 'AI 임시 견적 확인';
    pendingDraftId = d.id;
    recalcTotal();
    openPanel();
    el(d.partnerId ? 'qt-date' : 'qt-buyer-name').focus();
  }

  async function save() {
    const date = el('qt-date').value;
    const buyerId = el('qt-buyer').value;
    if (!date || !buyerId) { alert('견적일, 거래처는 필수입니다'); return false; }

    const items = Array.from(document.querySelectorAll('#qt-items-container .sl-item-row')).map((r) => {
      const item = r.querySelector('.ri-item').value.trim();
      const spec = r.querySelector('.ri-spec').value.trim();
      const v = rowValues(r);
      if (v.isDiscount) return { item: item || '할인', spec, qty: -1, unit: '', unitPrice: v.price, productId: '', isDiscount: true, discountAmt: v.discountAmt, discountIncl: v.discountIncl };
      const product = ProductsModule.findByNameSpec(item, spec);
      return { item, spec, qty: v.qty, unit: (product && product.unit) || 'EA', unitPrice: v.price, productId: product ? product.id : '' };
    }).filter((it) => it.item);
    if (!items.some((it) => !it.isDiscount)) { alert('품목을 최소 1개 이상 입력하세요'); return false; }
    if (items.some((it) => it.isDiscount && !it.discountAmt)) { alert('할인 금액을 입력하세요 (할인이 없으면 그 줄을 지워 주세요)'); return false; }

    const buyer = CustomersModule.getCache().find((c) => c.id === buyerId)
      || { name: el('qt-buyer-name').value.trim() };

    let docNo;
    try {
      docNo = editingDocNo || await genDocNo(counterPath(), 'Q', date);
    } catch (err) {
      alert(err.code === 'resource-exhausted'
        ? '지금 저장 요청이 몰려서 견적번호를 받지 못했습니다. 잠시(1분 정도) 기다렸다가 다시 저장해주세요.'
        : '견적번호 채번 중 오류가 발생했습니다: ' + err.message);
      console.error('[채번 실패]', err);
      return false;
    }

    const prev = editingId ? cache.find((r) => r.id === editingId) : null;
    const data = {
      docNo, date, buyerId, buyer: buyer.name || '',
      attn: el('qt-attn').value.trim(),
      attnTel: el('qt-attn-tel').value.trim(), attnFax: el('qt-attn-fax').value.trim(),
      validUntil: el('qt-valid').value,
      items, ...sumOf(items),
      due: el('qt-due').value.trim(), place: el('qt-place').value.trim(),
      pay: el('qt-pay').value.trim(), notes: el('qt-notes').value.trim(),
      status: prev ? (prev.status || '') : '', orderedAt: prev ? (prev.orderedAt || '') : '',
      ...AuditLog.stamp()
    };
    const id = editingId || genId();
    try {
      await setDoc(path(), id, data);
    } catch (err) {
      alert('저장 중 오류가 발생했습니다: ' + err.message);
      console.error('[견적 저장 실패]', err);
      return false;
    }
    lastSaved = { id, ...data };
    AuditLog.add({ kind: '견적서', action: editingId ? '수정' : '등록', docNo, party: data.buyer, date, total: data.total, lines: items.length });
    return true;
  }

  /** 저장한 견적서를 바로 보여 준다: 휴대폰은 미리보기(PDF 저장 / 공유 단추), PC 는 상세(인쇄·매출로 넘기기 단추). */
  function afterSave(q) {
    if (!q) return;
    if (InvoiceModule.isMobilePrint()) { printQuote(q); return; }
    let tries = 0;
    (function open() {
      if (cache.some((r) => r.id === q.id)) showDetail(q.id);
      else if (++tries < 20) setTimeout(open, 100);
    })();
  }

  async function remove(id) {
    const q = cache.find((r) => r.id === id);
    if (!q) return;
    if (!Perm.guardDelete()) return;
    if (!confirm(`견적서 ${q.docNo || ''}(${q.buyer || ''})을(를) 삭제하시겠습니까?`)) return;
    await deleteDoc(path(), id);
    AuditLog.add({ kind: '견적서', action: '삭제', docNo: q.docNo || '', party: q.buyer, date: q.date, total: q.total,
      lines: (q.items || []).length, snap: AuditLog.snapRows((q.items || []).map((it) => ({ ...it, total: rawNum(it.qty) * rawNum(it.unitPrice) }))) });
    if (openDetailId === id) hideDetail();
  }

  // ── 상세 · 매출로 넘기기 ──────────────────────────────────

  function hideDetail() {
    const p = el('qt-detail-panel');
    p.style.display = 'none';
    p.innerHTML = '';
    openDetailId = null;
  }

  function showDetail(id, keepScroll) {
    const q = cache.find((r) => r.id === id);
    if (!q) { hideDetail(); return; }
    openDetailId = id;
    const p = el('qt-detail-panel');
    const terms = [['납기', q.due], ['납품장소', q.place], ['지불조건', q.pay], ['유효기간', q.validUntil], ['참고사항', q.notes]]
      .filter(([, v]) => v).map(([k, v]) => `<div><span style="color:var(--text2)">${k}</span> ${escapeHtml(v)}</div>`).join('');
    p.innerHTML = `
      <div class="card-title" style="display:flex">견적서 ${escapeHtml(q.docNo || '')} 상세${AuditLog.lastHtml(q)}
        ${q.status === 'ordered' ? `<span class="badge badge-blue" style="margin-left:8px">수주 ${escapeHtml(q.orderedAt || '')}</span>` : ''}
        <button id="qt-detail-close" style="margin-left:auto">✕ 닫기</button>
      </div>
      <div style="font-size:12px;color:var(--text2);margin-bottom:8px">
        ${escapeHtml(q.date || '')} · ${escapeHtml(q.buyer || '')}${q.attn ? ' · ' + escapeHtml(q.attn) : ''}
      </div>
      ${TableEngine.renderStaticTable([
        { key: '__no', label: 'No.', align: 'center' },
        { key: 'item', label: '품목명' },
        { key: 'spec', label: '규격' },
        { key: 'qty', label: '수량', align: 'right', render: (v) => fmtNum(v) },
        { key: 'unitPrice', label: '단가', align: 'right', render: (v) => fmtNum(v) },
        { key: 'amount', label: '금액', align: 'right', render: (v) => fmtNum(v) }
      ], (q.items || []).map((it) => ({ ...it, amount: rawNum(it.qty) * rawNum(it.unitPrice) })))}
      <div class="sl-doc-totals" style="margin-top:8px">
        공급가액 ${rawNum(q.subtotal).toLocaleString()} + 부가세(10%) ${rawNum(q.vat).toLocaleString()} = 합계 ${rawNum(q.total).toLocaleString()}
      </div>
      ${terms ? `<div style="font-size:12.5px;line-height:1.8;margin-top:8px">${terms}</div>` : ''}
      <div class="btn-row" style="margin-top:12px;align-items:center">
        <button class="ls-btn-primary" id="qt-detail-print" style="width:auto">견적서 인쇄 · PDF</button>
        <button id="qt-detail-sale" style="width:auto" title="이 견적 내용으로 매출 입력 화면을 엽니다. 거기서 저장해야 매출 전표가 됩니다.">매출로 넘기기</button>
        <button id="qt-detail-copy" style="width:auto" title="같은 거래처·품목으로 오늘 날짜 새 견적서를 엽니다">이 견적서 복사</button>
        ${stampUrl ? '<label style="font-size:12.5px;display:inline-flex;gap:4px;align-items:center"><input type="checkbox" id="qt-detail-stamp" checked> 도장 찍기</label>' : ''}
      </div>
    `;
    p.style.display = 'block';
    el('qt-detail-print').addEventListener('click', () => printQuote(id));
    el('qt-detail-sale').addEventListener('click', () => toSale(id));
    el('qt-detail-copy').addEventListener('click', () => startCopy(id));
    el('qt-detail-close').addEventListener('click', hideDetail);
    if (!keepScroll) p.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /** 수주가 되면 — 견적 내용으로 매출 입력 화면을 연다. 저장은 사람이 누른다. */
  function toSale(id) {
    const q = cache.find((r) => r.id === id);
    if (!q) return;
    if (q.status === 'ordered' && !confirm('이미 매출로 넘긴 견적서입니다. 한 번 더 넘길까요?')) return;
    LayoutShell.navigate('sales');
    SalesModule.startFromQuote(q);
  }

  /** 매출 화면에서 이 견적으로 만든 매출을 저장한 직후 불린다. */
  async function markOrdered(id) {
    try { await updateDoc(path(), id, { status: 'ordered', orderedAt: todayStr() }); }
    catch (e) { console.error('[견적 수주 표시 실패]', e); }
  }

  // ── 견적서 양식 ───────────────────────────────────────────

  /** 750000 → "칠십오만" */
  function korAmount(n) {
    n = Math.round(Math.abs(n));
    if (!n) return '영';
    const D = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'], U = ['', '십', '백', '천'], G = ['', '만', '억', '조'];
    let out = '', g = 0;
    while (n > 0) {
      const part = n % 10000;
      let s = '';
      for (let i = 0, p = part; p > 0; i++, p = Math.floor(p / 10)) { const d = p % 10; if (d) s = D[d] + U[i] + s; }
      if (s) out = s + G[g] + (out ? ' ' + out : '');
      n = Math.floor(n / 10000); g++;
    }
    return out;
  }

  function buildHtml(q, company, buyer, withStamp) {
    const items = q.items || [];
    const kv = (k, v) => v ? `<span>${k}</span><div>${escapeHtml(v)}</div>` : '';
    const MIN_ROWS = 8; // 품목이 적어도 표가 허전하지 않게 빈 줄을 채운다 (A4 한 장에 들어가는 만큼만)
    const filler = items.length < MIN_ROWS
      ? `<tr class="qt-fill"><td></td><td colspan="6">— 이 하 여 백 —</td></tr>` + '<tr class="qt-blank"><td colspan="7"></td></tr>'.repeat(MIN_ROWS - items.length - 1)
      : '';
    const addr = [company.addr, company.tel ? 'Tel ' + company.tel : '', company.fax ? 'Fax ' + company.fax : ''].filter(Boolean).join('  ·  ');
    return `
      <div class="qt-doc">
        <div class="qt-head">
          <h1>견적서</h1>
          <div class="qt-meta">
            <span>No.</span><b>${escapeHtml(q.docNo || '')}</b>
            <span>Date</span><b>${escapeHtml(q.date || '')}</b>
          </div>
        </div>

        <div class="qt-parties">
          <div class="qt-party">
            <h2>수 신</h2>
            <div class="qt-who">${escapeHtml(buyer.name || q.buyer || '')}<small>귀중</small></div>
            <div class="qt-kv">${kv('Attn', q.attn)}${kv('Tel', q.attnTel || buyer.tel)}${kv('Fax', q.attnFax || buyer.fax)}</div>
          </div>
          <div class="qt-party qt-sup">
            <h2>공 급 자</h2>
            <div class="qt-who">${logoUrl ? `<img class="qt-logo" alt="" src="${logoUrl}">` : ''}${escapeHtml(company.company || '')}${withStamp && stampUrl ? `<img class="qt-stamp" alt="" src="${stampUrl}">` : ''}</div>
            <div class="qt-kv">${kv('등록번호', company.bizno)}${kv('대표', company.ceo)}${kv('Tel', company.tel)}${kv('Fax', company.fax)}${kv('e-mail', company.email)}</div>
          </div>
        </div>

        <div class="qt-greet">아래와 같이 견적합니다.</div>

        <div class="qt-amount">
          <span class="qt-lb">견적 금액</span>
          <span class="qt-kor">일금 ${korAmount(q.subtotal)} 원정</span>
          <span class="qt-vatnote">(부가세 별도)</span>
          <span class="qt-num">₩${rawNum(q.subtotal).toLocaleString()}</span>
        </div>

        <table class="qt-table">
          <colgroup><col style="width:9mm"><col style="width:46mm"><col><col style="width:14mm"><col style="width:13mm"><col style="width:26mm"><col style="width:29mm"></colgroup>
          <thead><tr><th>No.</th><th>품명</th><th>규격</th><th>수량</th><th>단위</th><th>단가</th><th>금액</th></tr></thead>
          <tbody>
            ${items.map((it, i) => `
              <tr>
                <td class="qt-no">${i + 1}</td>
                <td class="l">${escapeHtml(it.item || '')}</td>
                <td class="l">${escapeHtml(it.spec || '')}</td>
                <td>${it.isDiscount ? '' : fmtNum(it.qty)}</td>
                <td>${it.isDiscount ? '' : escapeHtml(it.unit || 'EA')}</td>
                <td class="r">${it.isDiscount ? '' : fmtNum(it.unitPrice)}</td>
                <td class="r">${fmtNum(rawNum(it.qty) * rawNum(it.unitPrice))}</td>
              </tr>`).join('')}
            ${filler}
          </tbody>
          <tfoot>
            <tr><td colspan="6" class="qt-lb">공급가액</td><td class="r">${rawNum(q.subtotal).toLocaleString()}</td></tr>
            <tr class="qt-sub"><td colspan="6" class="qt-lb">부가세</td><td class="r">${rawNum(q.vat).toLocaleString()}</td></tr>
            <tr class="qt-sub"><td colspan="6" class="qt-lb">합계 (부가세 포함)</td><td class="r">${rawNum(q.total).toLocaleString()}</td></tr>
          </tfoot>
        </table>

        <div class="qt-boxes">
          <div class="qt-box">
            <h3>계약 및 지불조건</h3>
            <div class="qt-kv qt-kv-wide">
              <span>납 기</span><div>${escapeHtml(q.due || '')}</div>
              <span>납품장소</span><div>${escapeHtml(q.place || '')}</div>
              <span>지불조건</span><div>${escapeHtml(q.pay || '')}</div>
              <span>유효기간</span><div>${escapeHtml(q.validUntil || '')}</div>
            </div>
          </div>
          <div class="qt-box">
            <h3>참고사항</h3>
            <div class="qt-notes">${escapeHtml(q.notes || '')}</div>
          </div>
        </div>
        ${addr ? `<div class="qt-foot">${escapeHtml(addr)}</div>` : ''}
      </div>`;
  }

  function printQuote(idOrQuote) {
    const q = typeof idOrQuote === 'string' ? cache.find((r) => r.id === idOrQuote) : idOrQuote;
    if (!q) return;
    const id = q.id;
    const { companies, activeCoIdx } = getAuthState();
    const company = (companies && companies[activeCoIdx]) || {};
    const buyer = CustomersModule.getCache().find((c) => c.id === q.buyerId) || { name: q.buyer };
    const box = el('qt-detail-stamp');
    const withStamp = !(box && openDetailId === id && !box.checked);
    // 파일 이름: 거래처_견적서20261219-01
    const fileBase = `${q.buyer || ''}_견적서${String(q.docNo || '').replace(/^[A-Za-z]+/, '')}`;
    InvoiceModule.presentDoc(buildHtml(q, company, buyer, withStamp), fileBase);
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

  return { init, startListening, clearData, getCache, startFromDraft, markOrdered, refreshItemDatalist, refreshBuyerOptions, reloadStamp: loadStamp, korAmount };
})();

window.QuoteModule = QuoteModule;
