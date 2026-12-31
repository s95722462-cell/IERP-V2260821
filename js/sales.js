// ══════════════════════════════════════════════════════════════
// sales.js — 매출 등록 · 목록 · 수정
// iERP 2.0 / 화면 모듈
//
// 의존성: security.js, db.js, auth.js, layout-shell.js, table-engine.js,
//         customers.js, products.js, invoice.js
// 데이터 경로: users/{safeId}/companies/{companyId}/sales/{id}
//             users/{safeId}/companies/{companyId}/counters/{S+날짜}  (전표번호 채번용)
//
// 설계 원칙 (1.0에서 배운 것 + 이번 개편):
//   - 부가세는 모든 매출에 항상 10% 자동 계산 (통화 구분 없음 — 요구사항
//     정의서 확정 사항).
//   - 품목 자동완성으로 선택하면 반드시 productId를 저장해 재고 계산이
//     정확히 매칭되게 한다 (이름 문자열만 비교하지 않음).
//   - "전표(docNo) = 품목 여러 줄" 구조: 실제 저장은 여전히 sales 컬렉션에
//     품목 한 줄 = 문서 한 개(예전 그대로, 대시보드·재고현황·일별현황
//     코드를 안 건드리기 위함)지만, 같은 전표에 속한 줄은 전부 같은
//     docNo를 공유한다. docNo는 db.js의 genDocNo()로 트랜잭션 채번해
//     동시 저장해도 번호가 안 겹친다. 수정/삭제/명세서 발행은 docNo
//     단위로 그룹째 처리한다. docNo가 없는(개편 이전) 옛 데이터는
//     낱개 레코드로 계속 정상 동작한다 (하위호환, 마이그레이션 불필요).
// ══════════════════════════════════════════════════════════════

const SalesModule = (() => {
  let cache = [];
  let openDetailDocNo = null; // 지금 펼쳐져 있는 전표 상세의 docNo (실시간 갱신 시 다시 그리기 위함)
  let tableInstance = null;
  let listView = 'date'; // 매출 내역 보기: 'date' 날짜별 | 'buyer' 업체별
  let openBuyerKey = null; // 업체별 표에서 펼쳐 둔 거래처
  const bbUnchecked = new Set(); // 업체별 표에서 체크를 푼 거래처 (기본은 전부 체크)
  let bbWriteDate = ''; // 홈택스 파일 작성일자 (비어 있으면 기간 끝 달의 말일)
  let bbReceipt = '02'; // 영수(01)/청구(02)
  let bbMessage = ''; // 홈택스 파일을 만든 뒤 보여 줄 결과
  let editingDocNo = null;   // 수정 중인 전표번호 (null이면 신규 입력)
  let editingIds = [];       // 저장 시 지울 기존 문서 id들 (docNo 그룹 전체 또는 옛 낱개 레코드 1개)
  let unsubscribe = null;
  let updateListeners = [];
  let rowSeq = 0;

  function path() {
    const { currentUser } = getAuthState();
    return `users/${currentUser.safeId}/companies/${curCompanyId()}/sales`;
  }
  function counterPath() {
    const { currentUser } = getAuthState();
    return `users/${currentUser.safeId}/companies/${curCompanyId()}/counters`;
  }

  function init() {
    const panel = LayoutShell.registerPanel('sales');
    panel.innerHTML = `
      <div class="card" id="sl-list-card">
        <div class="card-title card-title-action" style="display:flex;align-items:center">
          매출 내역
          <button class="ls-btn-primary" id="sl-add-btn" style="margin-left:auto;width:auto">+ 새 매출 등록</button>
        </div>
        <div class="sl-view-tabs" role="tablist">
          <button type="button" class="sl-view-tab active" data-view="date" role="tab">날짜별</button>
          <button type="button" class="sl-view-tab" data-view="buyer" role="tab">업체별</button>
        </div>
      </div>
      <div class="card" id="sl-detail-panel" style="margin-top:16px;display:none"></div>
      <details class="card" style="margin-top:16px">
        <summary class="card-title" style="cursor:pointer">거래처·기간별 매출 원장 (세금계산서 발행용 자료)</summary>
        <div class="form-grid" style="margin-top:10px">
          <div class="fg"><label>거래처 (이름 입력해서 검색)</label>
            <input id="sl-inv-buyer-name" list="sl-inv-buyer-list" placeholder="거래처명 입력">
            <datalist id="sl-inv-buyer-list"></datalist>
            <input type="hidden" id="sl-inv-buyer">
          </div>
          <div class="fg"><label>월 선택 (1일~말일 자동 채움)</label><input id="sl-inv-month" type="month"></div>
          <div class="fg"><label>시작일</label><input id="sl-inv-from" type="date"></div>
          <div class="fg"><label>종료일</label><input id="sl-inv-to" type="date"></div>
        </div>
        <div class="btn-row" style="margin-top:8px">
          <button id="sl-inv-query-btn" style="width:auto">${uiIcon('search')}조회</button>
          <button class="ls-btn-primary" id="sl-inv-btn" style="width:auto">PDF 생성</button>
          <button id="sl-inv-excel-btn" style="width:auto">${uiIcon('dataimport')}엑셀로 내보내기</button>
        </div>
        <div id="sl-inv-preview" style="margin-top:10px;font-size:13px;color:var(--text2)"></div>
      </details>

      <div class="side-panel-bg" id="sl-panel-bg" style="display:none">
        <div class="side-panel side-panel-wide">
          <div class="card-title" style="display:flex;align-items:center">
            <span id="sl-panel-title">새 매출 등록</span>
            <span id="sl-docno-badge" class="badge badge-blue" style="display:none;margin-left:8px"></span>
            <button id="sl-panel-close" style="margin-left:auto" aria-label="닫기" title="닫기">✕</button>
          </div>
          <div class="form-grid">
            <div class="form-section">전표 정보</div>
            <div class="fg"><label>날짜 *</label><input id="sl-date" type="date"></div>
            <div class="fg"><label>거래처 * (이름 입력해서 검색)</label>
              <input id="sl-buyer-name" list="sl-buyer-list" placeholder="거래처명 입력">
              <datalist id="sl-buyer-list"></datalist>
              <input type="hidden" id="sl-buyer">
            </div>
            <div class="fg"><label>인보이스No.</label><input id="sl-invno"></div>
            <div class="fg" style="grid-column:1/-1"><label>비고</label><input id="sl-memo"></div>
          </div>

          <table class="sl-items-table">
            <thead>
              <tr>
                <th class="c-no">No.</th><th class="c-item">품목명</th><th class="c-spec">규격</th>
                <th class="c-qty">수량</th><th class="c-price">단가</th>
                <th class="c-sub">공급가액</th><th class="c-ret">반품</th><th class="c-del"></th>
              </tr>
            </thead>
            <tbody id="sl-items-container"></tbody>
          </table>
          <datalist id="sl-item-list"></datalist>
          <div class="sl-row-btns">
          <button type="button" id="sl-add-row-btn" class="sl-add-row-btn">+ 품목 추가</button>
          <button type="button" id="sl-add-disc-btn" class="sl-add-row-btn" title="전표에서 깎아 줄 금액을 한 줄로 넣습니다">− 할인</button>
          </div>

          <div class="sl-doc-totals" id="sl-doc-totals">공급가액 0 + 부가세(10%) 0 = 합계 0</div>
          <div class="btn-row" style="margin-top:10px">
            <button class="ls-btn-primary" id="sl-save-btn" style="width:auto">저장</button>
            <button id="sl-cancel-btn">취소</button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('sl-date').value = todayStr();
    addRow(); // 처음엔 빈 줄 1개로 시작

    document.getElementById('sl-add-btn').addEventListener('click', () => { resetForm(); openPanel(); });
    document.getElementById('sl-panel-close').addEventListener('click', closePanel);
    document.getElementById('sl-panel-bg').addEventListener('click', (e) => {
      if (e.target.id === 'sl-panel-bg') closePanel();
    });
    // AI 임시 전표를 확인하던 중이면, 정식 저장에 성공한 뒤 그 임시 전표를 지운다
    bindSaveButton(document.getElementById('sl-save-btn'), save, () => {
      const draftId = pendingDraftId;
      const quoteId = pendingQuoteId;
      closePanel();
      if (draftId && typeof AiDrafts !== "undefined") AiDrafts.draftConfirmed(draftId);
      if (quoteId && typeof QuoteModule !== "undefined") QuoteModule.markOrdered(quoteId); // 견적서에 「수주」 표시
    });
    document.getElementById('sl-cancel-btn').addEventListener('click', closePanel);
    document.getElementById('sl-add-row-btn').addEventListener('click', () => addRow());
    document.getElementById('sl-add-disc-btn').addEventListener('click', () => {
      addDiscountRow().querySelector('.ri-price').select();
    });

    const itemsContainer = document.getElementById('sl-items-container');
    itemsContainer.addEventListener('input', (e) => {
      if (e.target.classList.contains('ri-qty') || e.target.classList.contains('ri-price')) {
        recalcRow(e.target.closest('.sl-item-row'));
      }
    });
    itemsContainer.addEventListener('change', (e) => {
      const discRow = e.target.closest('.sl-item-discount');
      if (discRow) { recalcRow(discRow); return; } // 할인 줄은 품목 찾기·반품 처리를 하지 않는다
      // 목록 창(EntryUI)으로 이미 채운 줄은 건드리지 않는다 — "이름 (규격)" 직접 입력만 여기서 처리
      if (e.target.classList.contains('ri-item') && !EntryUI.isFilled(e.target.closest('.sl-item-row'))) onItemPick(e.target.closest('.sl-item-row'));
      if (e.target.classList.contains('ri-spec') && !EntryUI.isFilled(e.target.closest('.sl-item-row'))) { const r = e.target.closest('.sl-item-row'); ProductsModule.pickItemSpec(r); recalcRow(r); }
      if (e.target.classList.contains('ri-return')) {
        const rowEl = e.target.closest('.sl-item-row');
        rowEl.classList.toggle('sl-item-return', e.target.checked);
        recalcRow(rowEl);
      }
    });
    itemsContainer.addEventListener('click', (e) => {
      const delBtn = e.target.closest('.ri-del');
      if (delBtn) removeRow(delBtn.closest('.sl-item-row'));
    });

    CustomersModule.bindSearchableSelect('sl-buyer-name', 'sl-buyer', 'sl-buyer-list');
    EntryUI.bindParty('sl-buyer-name', 'sl-buyer', '거래처', () => {
      const first = Array.from(document.querySelectorAll('#sl-items-container .ri-item')).find((x) => !x.value.trim());
      (first || document.querySelector('#sl-items-container .ri-item'))?.focus();
    });
    CustomersModule.bindSearchableSelect('sl-inv-buyer-name', 'sl-inv-buyer', 'sl-inv-buyer-list');

    document.getElementById('sl-inv-month').addEventListener('change', (e) => {
      if (!e.target.value) return; // "YYYY-MM"
      const [y, m] = e.target.value.split('-').map(Number);
      const first = new Date(y, m - 1, 1);
      const last = new Date(y, m, 0); // 다음 달 0일 = 이번 달 마지막날
      const toStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      document.getElementById('sl-inv-from').value = toStr(first);
      document.getElementById('sl-inv-to').value = toStr(last);
    });

    document.getElementById('sl-inv-query-btn').addEventListener('click', () => {
      const buyerId = document.getElementById('sl-inv-buyer').value;
      const dateFrom = document.getElementById('sl-inv-from').value;
      const dateTo = document.getElementById('sl-inv-to').value;
      const preview = document.getElementById('sl-inv-preview');
      const buyer = CustomersModule.getCache().find((c) => c.id === buyerId);
      if (!buyer) { preview.innerHTML = '거래처를 먼저 선택하세요.'; return; }

      const items = cache
        .filter((r) => r.buyerId === buyerId && (!dateFrom || r.date >= dateFrom) && (!dateTo || r.date <= dateTo))
        .sort((a, b) => (a.date || '').localeCompare(b.date || ''));

      if (!items.length) { preview.innerHTML = `${escapeHtml(buyer.name)} — 해당 기간에 매출 내역이 없습니다.`; return; }

      const totals = items.reduce((acc, r) => ({
        subtotal: acc.subtotal + rawNum(r.subtotal),
        vat: acc.vat + rawNum(r.vat),
        total: acc.total + rawNum(r.total)
      }), { subtotal: 0, vat: 0, total: 0 });

      preview.innerHTML = `
        <div style="font-weight:700;margin-bottom:6px">
          ${escapeHtml(buyer.name)} 매출 원장 — ${escapeHtml(dateFrom || '전체')} ~ ${escapeHtml(dateTo || '전체')} (${items.length}건)
        </div>
        <div class="te-scroll" style="max-height:none">
          <table class="te-table">
            <thead><tr>
              <th>날짜</th><th>품목명</th><th>규격</th><th style="text-align:right">수량</th>
              <th style="text-align:right">단가</th><th style="text-align:right">공급가액</th>
              <th style="text-align:right">부가세</th><th style="text-align:right">합계</th><th>비고</th>
            </tr></thead>
            <tbody>
              ${items.map((r) => `
                <tr>
                  <td>${escapeHtml(r.date || '')}</td>
                  <td>${escapeHtml(r.item || '')}</td>
                  <td>${escapeHtml(r.spec || '')}</td>
                  <td style="text-align:right">${fmtNum(r.qty)}</td>
                  <td style="text-align:right">${fmtNum(r.unitPrice)}</td>
                  <td style="text-align:right">${fmtNum(r.subtotal)}</td>
                  <td style="text-align:right">${fmtNum(r.vat)}</td>
                  <td style="text-align:right">${fmtNum(r.total)}</td>
                  <td>${escapeHtml(r.memo || '')}</td>
                </tr>`).join('')}
            </tbody>
            <tfoot>
              <tr style="font-weight:700;background:var(--surface2)">
                <td colspan="5">합계</td>
                <td style="text-align:right">${totals.subtotal.toLocaleString()}</td>
                <td style="text-align:right">${totals.vat.toLocaleString()}</td>
                <td style="text-align:right">${totals.total.toLocaleString()}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>`;
    });

    document.getElementById('sl-inv-btn').addEventListener('click', () => {
      InvoiceModule.generate({
        buyerId: document.getElementById('sl-inv-buyer').value,
        dateFrom: document.getElementById('sl-inv-from').value,
        dateTo: document.getElementById('sl-inv-to').value
      });
    });
    document.getElementById('sl-inv-excel-btn').addEventListener('click', () => {
      InvoiceModule.exportExcel({
        buyerId: document.getElementById('sl-inv-buyer').value,
        dateFrom: document.getElementById('sl-inv-from').value,
        dateTo: document.getElementById('sl-inv-to').value
      });
    });

    tableInstance = TableEngine.create('sales', {
      container: document.getElementById('sl-list-card'),
      columns: [
        { key: '__no', label: 'No.', align: 'center' },
        { key: 'docNo', label: '전표No.', render: (v) => v ? `<span class="sl-docno-link">${escapeHtml(v)}</span>` : '' },
        { key: 'date', label: '날짜' },
        { key: 'buyer', label: '거래처' },
        { key: 'item', label: '품목명' },
        { key: 'spec', label: '규격' },
        { key: 'qty', label: '수량', align: 'right' },
        { key: 'unitPrice', label: '단가', align: 'right', render: (v) => fmtNum(v, '') },
        { key: 'subtotal', label: '공급가액', align: 'right', render: (v) => fmtNum(v) },
        { key: 'vat', label: '부가세', align: 'right', render: (v) => fmtNum(v) },
        { key: 'total', label: '합계', align: 'right', render: (v) => '₩' + fmtNum(v) },
        { key: 'invNo', label: '인보이스No.' },
        { key: 'memo', label: '비고' }
      ],
      // 인보이스No.·비고는 대부분 비어 있어 표가 옆으로 넘치므로 처음엔 숨긴다
      // (이미 항목 설정을 저장한 사용자는 그대로이고, 언제든 "항목 설정"에서 다시 켤 수 있음)
      defaultActiveCols: ['__no', 'docNo', 'date', 'buyer', 'item', 'spec', 'qty', 'unitPrice', 'subtotal', 'vat', 'total'],
      dateFilter: true,
      dateField: 'date',
      monthPick: true, // 달을 고르면 1일~말일로 바로 조회
      excelExport: { title: '매출내역' }, // 조회 옆 「엑셀받기」 — 조회된 줄(품목·단가 포함) 그대로
      onFilterChange: () => { bbMessage = ''; bbWriteDate = ''; renderByBuyer(); }, // 검색·기간이 바뀌면 업체별 표도 같이 (작성일자는 새 기간의 말일로)
      totalCols: ['subtotal', 'vat', 'total'], // 표 맨 아래 합계 줄 (검색·기간 필터 결과 기준)
      searchFields: ['buyer', 'item', 'docNo'],
      rowId: (row) => row.docNo || row.id, // 전표 있으면 전표No., 없으면(옛 데이터) 그 줄 자체의 id
      onRowClick: (key) => showDetailPanel(key),
      selectable: true,
      onBulkDelete: bulkDelete,
      rowActions: (row) => `<button type="button" data-act="invoice" data-id="${escapeHtml(String(row.id))}">${uiIcon('invoice')}명세서</button>`
        + rowIconBtn('edit', row.id) + rowIconBtn('del', row.id)
    });

    // 업체별 표는 날짜별 표(te-wrap) 바로 아래에 두고, 탭으로 둘 중 하나만 보인다
    const byBuyer = document.createElement('div');
    byBuyer.id = 'sl-by-buyer';
    document.getElementById('sl-list-card').appendChild(byBuyer);
    document.querySelectorAll('#sl-list-card .sl-view-tab').forEach((tab) => {
      tab.addEventListener('click', () => setView(tab.getAttribute('data-view')));
    });
    byBuyer.addEventListener('change', (e) => {
      const t = e.target;
      if (t.id === 'sl-bb-date') { bbWriteDate = t.value; return; }
      if (t.id === 'sl-bb-receipt') { bbReceipt = t.value; return; }
      if (t.classList.contains('sl-bb-check')) {
        const key = t.getAttribute('data-key');
        if (t.checked) bbUnchecked.delete(key); else bbUnchecked.add(key);
        renderByBuyer();
      }
      if (t.id === 'sl-bb-check-all') {
        byBuyerGroups().forEach((g) => { if (t.checked) bbUnchecked.delete(g.key); else bbUnchecked.add(g.key); });
        renderByBuyer();
      }
    });
    byBuyer.addEventListener('click', (e) => {
      if (e.target.closest('.sl-bb-checkcol')) return; // 체크박스 칸은 펼치기로 치지 않는다
      if (e.target.closest('#sl-bb-hometax')) { exportHometax(); return; }
      const act = e.target.closest('button[data-bb-act]');
      if (act) {
        const range = tableInstance.getRange();
        const arg = { buyerId: act.getAttribute('data-buyer'), dateFrom: range.dateFrom, dateTo: range.dateTo };
        if (act.getAttribute('data-bb-act') === 'pdf') InvoiceModule.generate(arg);
        else InvoiceModule.exportExcel(arg);
        return;
      }
      const doc = e.target.closest('.sl-docno-link');
      if (doc) { showDetailPanel(doc.textContent.trim()); return; }
      const tr = e.target.closest('tr.sl-bb-row');
      if (!tr) return;
      const key = tr.getAttribute('data-key');
      openBuyerKey = openBuyerKey === key ? null : key;
      renderByBuyer();
    });

    document.getElementById('sl-list-card').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      if (btn.getAttribute('data-act') === 'edit') startEdit(id);
      if (btn.getAttribute('data-act') === 'del') remove(id);
      if (btn.getAttribute('data-act') === 'invoice') printSingleInvoice(id);
    });
  }

  function startListening() {
    if (unsubscribe) unsubscribe();
    unsubscribe = DbEngine.listen(path(), {
      orderBy: { field: 'date', direction: 'desc' },
      onData: (docs) => {
        cache = sortByDateThenDoc(docs);
        tableInstance.render(groupRows(cache));
        if (openDetailDocNo) showDetailPanel(openDetailDocNo); // 열려있는 전표 상세도 최신 내용으로 갱신
        updateListeners.forEach((cb) => cb(cache));
      }
    });
    refreshBuyerOptions();
    refreshItemDatalist();
  }

  /** 날짜로 정렬한 뒤, 같은 전표(docNo)의 품목 줄들이 표에서 서로 떨어지지
   * 않고 붙어서 보이도록 전표No.를 2차 정렬 기준으로 쓴다. Firestore
   * 복합 색인 없이 화면단에서만 처리해 안전하게 구현한다. */
  function sortByDateThenDoc(docs) {
    return docs.slice().sort((a, b) => {
      const d = (b.date || '').localeCompare(a.date || '');
      if (d !== 0) return d;
      return (a.docNo || a.id).localeCompare(b.docNo || b.id, undefined, { numeric: true }); // numeric: 'S…-100'이 'S…-99' 뒤로 가도록
    });
  }

  /** 거래처 목록이 바뀔 때(CustomersModule 갱신 시) 다시 호출해 드롭다운을 최신화합니다. */
  function refreshBuyerOptions() {
    CustomersModule.refreshSearchableSelectOptions('sl-buyer-list');
    CustomersModule.refreshSearchableSelectOptions('sl-inv-buyer-list');
  }

  /** 품목 목록이 바뀔 때(ProductsModule 갱신 시) 다시 호출해 자동완성을 최신화합니다. */
  function refreshItemDatalist() {
    // 품목명 목록은 이름만(중복 없이) — 규격은 이름을 고른 뒤 규격 칸에서 고른다
    document.getElementById('sl-item-list').innerHTML = ProductsModule.nameOptionsHtml();
    document.querySelectorAll('#sl-items-container .sl-item-row').forEach((r) =>
      ProductsModule.fillSpecList(r, r.querySelector('.ri-item').value.trim()));
  }

  // ── 품목 줄(행) 관리 ──────────────────────────────────────

  /** 품목 입력 줄을 하나 추가합니다. data가 있으면 그 값으로 채워 넣습니다(수정 시 사용). */
  function addRow(data) {
    if (data?.isDiscount) return addDiscountRow(data);
    const key = 'r' + (++rowSeq);
    const container = document.getElementById('sl-items-container');
    const tr = document.createElement('tr');
    tr.className = 'sl-item-row' + (data?.qty < 0 ? ' sl-item-return' : '');
    tr.setAttribute('data-rowkey', key);
    tr.innerHTML = `
      <td><span class="ri-no"></span></td>
      <td><input class="ri-item" placeholder="품목명" value="${escapeHtml(data?.item || '')}"></td>
      <td><input class="ri-spec" placeholder="규격" value="${escapeHtml(data?.spec || '')}"><div class="ri-hint"></div></td>
      <td><input class="ri-qty" type="number" value="${Math.abs(rawNum(data?.qty ?? 1))}"></td>
      <td><input class="ri-price" type="text" inputmode="numeric" value="${fmtNum(data?.unitPrice ?? 0)}"></td>
      <td><span class="ri-subtotal">0</span></td>
      <td style="text-align:center"><input type="checkbox" class="ri-return" title="반품(매출취소) — 체크하면 수량·금액이 마이너스로 저장됩니다" ${data?.qty < 0 ? 'checked' : ''}></td>
      <td><button type="button" class="ri-del" title="이 줄 삭제" aria-label="이 줄 삭제">✕</button></td>
    `;
    container.appendChild(tr);
    EntryUI.bindItemRow(tr, {
      kind: 'sale',
      partyHiddenId: 'sl-buyer',
      partyName: () => document.getElementById('sl-buyer-name').value.trim(),
      recalcRow,
      // 단가에서 Enter → 다음 줄 품목명, 마지막 줄이면 새 줄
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

  /** 할인 줄: 깎아 줄 금액 하나만 적는다. 품목·재고와 연결하지 않고, 전표번호도 반품(G)이 아니라 S 그대로다.
   *  「부가세 포함」이면 적은 금액만큼 합계가, 「공급가액」이면 적은 금액만큼 공급가액이 줄어든다. */
  function addDiscountRow(data) {
    const container = document.getElementById('sl-items-container');
    const tr = document.createElement('tr');
    tr.className = 'sl-item-row sl-item-return sl-item-discount';
    tr.setAttribute('data-rowkey', 'r' + (++rowSeq));
    const incl = data ? data.discountIncl !== false : true;
    tr.innerHTML = `
      <td><span class="ri-no"></span></td>
      <td><input class="ri-item" aria-label="할인 이름" value="${escapeHtml(data?.item || '할인')}"></td>
      <td><input type="hidden" class="ri-spec" value="${escapeHtml(data?.spec || '')}"><select class="ri-disc-mode" aria-label="할인 기준">
        <option value="incl"${incl ? ' selected' : ''}>합계에서 빼기 (부가세 포함)</option>
        <option value="excl"${incl ? '' : ' selected'}>공급가액에서 빼기 (부가세 별도)</option></select></td>
      <td><input class="ri-qty" type="number" value="-1" readonly tabindex="-1" aria-label="수량"></td>
      <td><input class="ri-price" type="text" inputmode="numeric" placeholder="깎을 금액" aria-label="깎을 금액" value="${data ? fmtNum(data.discountAmt ?? Math.abs(rawNum(data.unitPrice))) : ''}"></td>
      <td><span class="ri-subtotal">0</span></td>
      <td><span class="ri-disc-tag">할인</span></td>
      <td><button type="button" class="ri-del" title="이 줄 삭제" aria-label="이 줄 삭제">✕</button></td>
    `;
    container.appendChild(tr);
    bindCommaInput(tr.querySelector('.ri-price'));
    recalcRow(tr);
    renumberRows();
    return tr;
  }

  /** 품목 줄의 No.(1, 2, 3...)를 화면에 다시 매긴다. 줄 추가/삭제 시마다 호출. */
  function renumberRows() {
    document.querySelectorAll('#sl-items-container .sl-item-row').forEach((row, idx) => {
      const noEl = row.querySelector('.ri-no');
      if (noEl) noEl.textContent = idx + 1;
    });
  }

  function removeRow(rowEl) {
    const container = document.getElementById('sl-items-container');
    if (container.querySelectorAll('.sl-item-row').length <= 1) { alert('최소 한 줄은 있어야 합니다'); return; }
    const nf = rowEl.nextElementSibling;
    if (nf && nf.classList.contains('ri-newform-row')) nf.remove();
    rowEl.remove();
    recalcTotal();
    renumberRows();
  }

  /** 자동완성에서 "품목명 (규격)"을 고르면 이름/규격/단가를 그 줄에 정확히 채운다. */
  function onItemPick(rowEl) {
    ProductsModule.pickItemName(rowEl);
    recalcRow(rowEl);
  }

  function rowValues(rowEl) {
    if (rowEl.classList.contains('sl-item-discount')) {
      const amt = Math.abs(rawNum(rowEl.querySelector('.ri-price').value));
      const incl = rowEl.querySelector('.ri-disc-mode').value === 'incl';
      const net = incl ? Math.round(amt / 1.1) : amt;
      const tax = incl ? amt - net : Math.round(amt * 0.1); // 포함이면 적은 금액과 1원도 어긋나지 않게 나머지를 부가세로
      return { qty: -1, price: net, subtotal: 0 - net, vat: 0 - tax, total: 0 - net - tax, isReturn: false, isDiscount: true, discountAmt: amt, discountIncl: incl };
    }
    const isReturn = rowEl.querySelector('.ri-return')?.checked;
    const rawQty = rawNum(rowEl.querySelector('.ri-qty').value);
    const qty = isReturn ? -Math.abs(rawQty) : Math.abs(rawQty);
    const price = rawNum(rowEl.querySelector('.ri-price').value);
    const subtotal = qty * price;
    const vat = Math.round(subtotal * 0.1); // 항상 10% (통화 구분 없음 — 요구사항 확정 사항)
    const total = subtotal + vat;
    return { qty, price, subtotal, vat, total, isReturn: !!isReturn };
  }

  function recalcRow(rowEl) {
    const { subtotal } = rowValues(rowEl);
    rowEl.querySelector('.ri-subtotal').textContent = subtotal.toLocaleString();
    recalcTotal();
  }

  function recalcTotal() {
    const rows = document.querySelectorAll('#sl-items-container .sl-item-row');
    let subtotal = 0, vat = 0, total = 0;
    rows.forEach((r) => {
      const v = rowValues(r);
      subtotal += v.subtotal; vat += v.vat; total += v.total;
    });
    document.getElementById('sl-doc-totals').textContent =
      `공급가액 ${subtotal.toLocaleString()} + 부가세(10%) ${vat.toLocaleString()} = 합계 ${total.toLocaleString()}`;
  }

  // ── 등록/수정 폼 전체 ──────────────────────────────────────

  /** 오른쪽 슬라이드 패널을 연다 (새 매출 등록 / 수정 공용). */
  function openPanel() {
    document.getElementById('sl-panel-bg').style.display = 'flex';
    EntryUI.setPageMode('sl-panel-bg', true, closePanel); // 팝업 대신 본문 화면으로
  }

  /** 패널을 닫고 폼을 비운다. */
  function closePanel() {
    document.getElementById('sl-panel-bg').style.display = 'none';
    EntryUI.setPageMode('sl-panel-bg', false);
    resetForm();
  }

  function resetForm() {
    pendingDraftId = null;
    pendingQuoteId = null;
    document.getElementById('sl-date').value = todayStr();
    CustomersModule.setSearchableSelectValue('sl-buyer-name', 'sl-buyer', '');
    document.getElementById('sl-invno').value = '';
    document.getElementById('sl-memo').value = '';
    document.getElementById('sl-items-container').innerHTML = '';
    addRow();
    editingDocNo = null;
    editingIds = [];
    document.getElementById('sl-panel-title').textContent = '새 매출 등록';
    document.getElementById('sl-docno-badge').style.display = 'none';
    document.getElementById('sl-save-btn').textContent = '저장';
  }

  /** AI 임시 전표(ai-drafts.js)를 입력 화면에 채워 연다. 여기서 저장해야 정식 전표가 된다 —
   * 전표번호·FIFO 원가·재고 확인은 평소 저장과 똑같이 거친다. */
  let pendingDraftId = null;
  function startFromDraft(d) {
    resetForm();
    document.getElementById('sl-date').value = d.date || todayStr();
    CustomersModule.setSearchableSelectValue('sl-buyer-name', 'sl-buyer', d.partnerId || '');
    if (!d.partnerId) document.getElementById('sl-buyer-name').value = d.partnerName || ''; // 등록 안 된 거래처 — 이름만 넣어 두고 사람이 고른다
    document.getElementById('sl-memo').value = d.memo || '';
    document.getElementById('sl-items-container').innerHTML = '';
    (d.items || []).forEach((it) => addRow(it));
    document.getElementById('sl-panel-title').textContent = d.scan ? '스캔 출고 확인 (매출)' : 'AI 임시 전표 확인 (매출)';
    pendingDraftId = d.id;
    document.querySelectorAll('#sl-items-container .sl-item-row').forEach((r) => recalcRow(r));
    recalcTotal();
    openPanel();
    document.getElementById(d.partnerId ? 'sl-date' : 'sl-buyer-name').focus();
  }

  /** 견적서(quote.js)의 「매출로 넘기기」 — 견적 내용으로 새 매출 입력 화면을 연다.
   * 날짜는 오늘, 전표번호·재고·원가는 저장할 때 기존 매출 저장이 그대로 한다. */
  let pendingQuoteId = null;
  function startFromQuote(q) {
    resetForm();
    CustomersModule.setSearchableSelectValue('sl-buyer-name', 'sl-buyer', q.buyerId || '');
    if (!q.buyerId) document.getElementById('sl-buyer-name').value = q.buyer || '';
    document.getElementById('sl-memo').value = q.docNo ? '견적 ' + q.docNo : '';
    document.getElementById('sl-items-container').innerHTML = '';
    (q.items || []).forEach((it) => addRow(it));
    document.getElementById('sl-panel-title').textContent = '견적 → 매출 (' + (q.docNo || '') + ')';
    pendingQuoteId = q.id;
    document.querySelectorAll('#sl-items-container .sl-item-row').forEach((r) => recalcRow(r));
    recalcTotal();
    openPanel();
    document.getElementById('sl-date').focus();
  }

  /** 품목 화면에서 새 품목 저장 직후 "매출 등록"을 고르면 호출 — 새 전표 창을 열고
   * 첫 줄에 그 품목(이름·규격·기준단가)을 채운다. 거래처·수량만 넣고 저장하면 된다. */
  function startNewWithItem(product) {
    resetForm();
    const row = document.querySelector('#sl-items-container .sl-item-row');
    row.querySelector('.ri-item').value = product.name || '';
    row.querySelector('.ri-spec').value = product.spec || '';
    row.querySelector('.ri-price').value = (rawNum(product.price) || 0).toLocaleString();
    ProductsModule.fillSpecList(row, product.name || '');
    recalcRow(row);
    openPanel();
    document.getElementById('sl-buyer-name').focus();
  }

  /** 전표번호(또는 전표번호 없는 옛 낱개 레코드)를 폼에 통째로 불러와 수정 상태로 만든다. */
  function startEdit(id) {
    const row = cache.find((r) => r.id === id);
    if (!row) return;
    const group = row.docNo ? cache.filter((r) => r.docNo === row.docNo) : [row];

    document.getElementById('sl-date').value = row.date || '';
    CustomersModule.setSearchableSelectValue('sl-buyer-name', 'sl-buyer', row.buyerId || '');
    document.getElementById('sl-invno').value = row.invNo || '';
    document.getElementById('sl-memo').value = row.memo || '';

    document.getElementById('sl-items-container').innerHTML = '';
    group.forEach((r) => addRow(r));

    editingDocNo = row.docNo || null;
    editingIds = group.map((r) => r.id);

    document.getElementById('sl-panel-title').textContent = '매출 수정';
    AuditLog.showLast('sl-panel-title', row);
    const badge = document.getElementById('sl-docno-badge');
    if (row.docNo) { badge.textContent = row.docNo; badge.style.display = ''; }
    else badge.style.display = 'none';

    document.getElementById('sl-save-btn').textContent = '수정 저장';
    recalcTotal();
    openPanel();
  }

  async function save() {
    const date = document.getElementById('sl-date').value;
    const buyerId = document.getElementById('sl-buyer').value;
    if (!date || !buyerId) { alert('날짜, 거래처는 필수입니다'); return false; }

    const rowEls = Array.from(document.querySelectorAll('#sl-items-container .sl-item-row'));
    const itemRows = rowEls
      .map((el) => ({
        item: el.querySelector('.ri-item').value.trim(),
        spec: el.querySelector('.ri-spec').value.trim(),
        ...rowValues(el)
      }))
      .filter((r) => r.item); // 품목명 없는 빈 줄은 저장하지 않음

    if (!itemRows.length) { alert('품목을 최소 1개 이상 입력하세요'); return false; }
    if (itemRows.some((r) => r.isDiscount && !r.discountAmt)) { alert('할인 금액을 입력하세요 (할인이 없으면 그 줄을 지워 주세요)'); return false; }
    // 재고보다 많이 출고하면 한 번 확인 (수정 중이면 이 전표가 이미 뺀 수량은 되돌려서 계산)
    if (!EntryUI.confirmStock(itemRows, cache.filter((r) => editingIds.includes(r.id)), pendingDraftId)) return false;

    const buyer = CustomersModule.getCache().find((c) => c.id === buyerId)
      || { name: document.getElementById('sl-buyer-name').value.trim() }; // 방금 새로 등록한 거래처(목록 갱신 전)
    const invNo = document.getElementById('sl-invno').value;
    const memo = document.getElementById('sl-memo').value;

    // 수정 중이면 기존 전표번호를 그대로 쓰고, 신규면 새로 채번한다
    // (옛 낱개 레코드를 수정하는 경우도 이번에 새 전표번호를 받아 정식 전표로 승격된다).
    // 반품(매출취소) 줄이 하나라도 있으면 전표 전체를 G로 채번해 구분한다.
    const isReturnDoc = itemRows.some((r) => r.isReturn);
    let docNo;
    try {
      docNo = editingDocNo || await genDocNo(counterPath(), isReturnDoc ? 'G' : 'S', date); // 번호 날짜 = 입력한 거래일
    } catch (err) {
      if (err.code === 'resource-exhausted') {
        alert('지금 저장 요청이 몰려서 전표번호를 받지 못했습니다. 자동으로 몇 차례 다시 시도했지만 실패했어요 — 잠시(1분 정도) 기다렸다가 다시 저장해주세요.');
      } else {
        alert('전표번호 채번 중 오류가 발생했습니다: ' + err.message);
      }
      console.error('[채번 실패]', err);
      return false;
    }

    // FIFO 계산과 저장을 하나의 트랜잭션으로 묶는다 — 다른 기기에서 같은 품목을
    // 거의 동시에 팔아도, 서버의 최신 뱃치 수량을 보고 계산하도록
    // (FifoEngine.commitTransaction 주석 참고). build()는 트랜잭션이 재시도될
    // 때마다 다시 불려서 서버 값 기준으로 처음부터 다시 계산한다.
    const lines = itemRows.map((r) => ({ r, product: r.isDiscount ? null : ProductsModule.findByNameSpec(r.item, r.spec) }));
    const build = (freshEditingRows) => {
      const ops = [];
      editingIds.forEach((id) => ops.push({ type: 'delete', path: path(), id }));
      // 수정이면 기존 줄들이 소진했던 뱃치를 먼저 되돌려 놓는다 — 안 그러면
      // 아래에서 같은 수량을 또 소진해서 재고가 이중으로 차감된다.
      // 로컬 캐시에도 즉시 반영해야 바로 아래 consume()이 복원된 수량을 본다.
      const releaseOps = FifoEngine.release(freshEditingRows);
      FifoEngine.applyOpsToLocalCache(releaseOps);
      ops.push(...releaseOps);
      lines.forEach(({ r, product }) => {
        const saleId = genId();
        const saleData = {
          docNo, date, buyerId,
          buyer: buyer ? buyer.name : '',
          item: r.item, spec: r.spec,
          productId: product ? product.id : '',
          qty: r.qty, unitPrice: r.price,
          subtotal: r.subtotal, vat: r.vat, total: r.total,
          isReturn: r.isReturn,
          ...(r.isDiscount ? { isDiscount: true, discountAmt: r.discountAmt, discountIncl: r.discountIncl } : {}),
          invNo, memo, ...(pendingDraftId ? { draftId: pendingDraftId } : {}), ...AuditLog.stamp()
        };

        // 등록된 품목과 정확히 매칭되면 FIFO로 매출원가를 계산해 같이
        // 저장한다 (자유 입력 품목명이라 매칭 안 되면 원가 계산 생략).
        // 반품(qty가 음수)이면 FifoEngine.consume이 가장 최근에 출고된
        // 뱃치로 수량을 되돌리고(나갈 때의 원가 그대로), 매출원가는
        // 마이너스로 기록된다 — 재고 수량과 재고금액이 함께 복귀한다.
        if (product) {
          const fifo = FifoEngine.consume(product.id, r.qty);
          saleData.costOfGoods = fifo.costOfGoods;
          saleData.costLots = fifo.costLots;
          saleData.costEstimated = fifo.estimated;
          ops.push(...fifo.ops);
          // 한 전표 안에 같은 품목이 여러 줄로 나뉘어 있을 때, 다음 줄
          // 계산에서 이번 줄이 방금 깎은 재고가 바로 반영되도록 로컬
          // 캐시에도 즉시 적용해둔다.
          FifoEngine.applyOpsToLocalCache(fifo.ops);
        }

        ops.push({ type: 'set', path: path(), id: saleId, data: saleData });
      });
      return ops;
    };

    try {
      await FifoEngine.commitTransaction({
        releaseSaleIds: editingIds,
        products: lines.filter((l) => l.product).map((l) => ({ id: l.product.id, allLots: l.r.qty < 0 })),
        build
      });
      AuditLog.add({ kind: '매출', action: editingIds.length ? '수정' : '등록', docNo, party: buyer.name, date,
        total: itemRows.reduce((s, r) => s + rawNum(r.total), 0), lines: itemRows.length });
      return true;
    } catch (err) {
      alert('저장 중 오류가 발생했습니다: ' + err.message);
      console.error('[저장 실패]', err);
      return false;
    }
  }

  /** 지운 전표를 수정 기록에 남긴다 (무엇이 지워졌는지 줄 내용까지). */
  function logDeleted(group) {
    if (!group || !group.length) return;
    AuditLog.add({ kind: '매출', action: '삭제', docNo: group[0].docNo || '', party: group[0].buyer, date: group[0].date,
      total: group.reduce((s, r) => s + rawNum(r.total), 0), lines: group.length, snap: AuditLog.snapRows(group) });
  }
  /** 이미 캐시에서 사라졌을 수 있으므로, 지우기 전에 모아 둔 줄에서 전표별로 다시 묶는다. */
  const resolveGroupByKeyFrom = (rows) => (key) => {
    const byDoc = rows.filter((r) => r.docNo === key);
    return byDoc.length ? byDoc : rows.filter((r) => r.id === key);
  };

  /** 전표번호가 있으면 그 전표 전체(품목 여러 줄)를, 없으면(옛 데이터) 그 한 줄만 삭제한다. */
  async function remove(id) {
    const row = cache.find((r) => r.id === id);
    if (!row) return;
    const group = row.docNo ? cache.filter((r) => r.docNo === row.docNo) : [row];
    const label = row.docNo ? `전표 ${row.docNo}(품목 ${group.length}개)` : '이 매출 내역';
    if (!Perm.guardDelete()) return;
    if (!confirm(`${label}을(를) 삭제하시겠습니까?`)) return;
    try {
      await deleteRowsReleasingFifo(group);
      logDeleted(group);
    } catch (err) {
      alert('삭제 중 오류가 발생했습니다: ' + err.message);
      console.error('[삭제 실패]', err);
    }
  }

  /** 매출 줄들을 삭제하면서, 그 줄들이 소진했던 FIFO 뱃치(매입 남은 수량·
   * 초기재고)도 같은 트랜잭션으로 되돌린다 (재고금액이 삭제 후에도 빠진 채로
   * 남는 문제 방지). 서버의 최신 뱃치 수량 기준으로 되돌리고, 다른 기기에서
   * 이미 지운 매출은 되돌리지 않는다 (이중 복원 방지).
   * 트랜잭션은 문서 500개 한도가 있어서, 대량 선택삭제는 매출 100줄씩 나눠 커밋한다. */
  async function deleteRowsReleasingFifo(rows) {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const ids = rows.slice(i, i + CHUNK_SIZE).map((r) => r.id);
      await FifoEngine.commitTransaction({
        releaseSaleIds: ids,
        build: (freshRows) => {
          const releaseOps = FifoEngine.release(freshRows);
          FifoEngine.applyOpsToLocalCache(releaseOps);
          return ids.map((id) => ({ type: 'delete', path: path(), id })).concat(releaseOps);
        }
      });
    }
  }

  /** 전표 키(전표No. 또는 옛 낱개 레코드의 id) 하나를 실제 문서 묶음으로
   * 되돌린다. docNo로 먼저 찾아보고, 없으면(옛 데이터) 그 id 자체를
   * 단일 문서로 취급한다 — docNo 문자열과 Firestore 문서 id는 형식이
   * 겹칠 일이 없어서 순서대로 시도해도 안전하다. */
  function resolveGroupByKey(key) {
    const byDoc = cache.filter((r) => r.docNo === key);
    if (byDoc.length) return byDoc;
    const single = cache.find((r) => r.id === key);
    return single ? [single] : [];
  }

  /** 표 체크박스로 여러 전표(또는 옛 낱개 레코드)를 한 번에 삭제한다. */
  async function bulkDelete(selectedKeys) {
    if (!selectedKeys.length) return;
    const allRows = selectedKeys.flatMap(resolveGroupByKey);
    if (!allRows.length) return;
    if (!Perm.guardDelete()) return;
    if (!confirm(`선택한 ${selectedKeys.length}건(품목 ${allRows.length}줄)을 삭제하시겠습니까?`)) return;
    try {
      await deleteRowsReleasingFifo(allRows);
      selectedKeys.map(resolveGroupByKeyFrom(allRows)).forEach(logDeleted);
    } catch (err) {
      alert('삭제 중 오류가 발생했습니다: ' + err.message);
      console.error('[일괄삭제 실패]', err);
    }
  }

  /** 같은 전표(docNo)로 묶인 여러 품목 줄을 표에서 한 줄로 요약한다.
   * 전표번호가 없는(개편 이전) 옛 낱개 레코드는 원래 값 그대로 한 줄로 둔다.
   * 실제 계산(재고·대시보드 등)에 쓰이는 flat한 cache 자체는 안 건드리고,
   * 표시용으로만 별도 배열을 만든다. */
  function groupRows(rawRows) {
    const groups = {};
    const order = [];
    rawRows.forEach((r) => {
      const key = r.docNo || ('__single_' + r.id);
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(r);
    });
    return order.map((key) => {
      const group = groups[key];
      if (group.length === 1) return group[0];
      const first = group[0];
      const totals = group.reduce((acc, r) => ({
        subtotal: acc.subtotal + rawNum(r.subtotal), vat: acc.vat + rawNum(r.vat), total: acc.total + rawNum(r.total)
      }), { subtotal: 0, vat: 0, total: 0 });
      return {
        id: first.id, docNo: first.docNo, date: first.date, buyer: first.buyer, buyerId: first.buyerId,
        item: first.item, spec: first.spec, itemCount: group.length,
        qty: first.qty, unitPrice: first.unitPrice,
        subtotal: totals.subtotal, vat: totals.vat, total: totals.total,
        invNo: first.invNo, memo: first.memo
      };
    });
  }

  /** 매출 내역 보기 전환: 'date' = 날짜별(전표 줄), 'buyer' = 업체별 합계 */
  function setView(view) {
    listView = view === 'buyer' ? 'buyer' : 'date';
    const card = document.getElementById('sl-list-card');
    card.classList.toggle('sl-view-buyer', listView === 'buyer');
    card.querySelectorAll('.sl-view-tab').forEach((t) => {
      const on = t.getAttribute('data-view') === listView;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderByBuyer();
  }

  /** 지금 검색·기간에 걸린 전표를 거래처별로 묶는다 (이름 순). */
  function byBuyerGroups() {
    const groups = {};
    tableInstance.getFiltered().forEach((r) => {
      const key = r.buyerId || ('__name_' + (r.buyer || ''));
      const g = groups[key] || (groups[key] = { key, buyerId: r.buyerId || '', name: r.buyer || '(거래처 없음)', docs: [], subtotal: 0, vat: 0, total: 0 });
      g.docs.push(r);
      g.subtotal += rawNum(r.subtotal); g.vat += rawNum(r.vat); g.total += rawNum(r.total);
    });
    return Object.values(groups).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  }

  /** 홈택스 파일의 기본 작성일자: 조회 기간 끝 달의 말일 (기간이 없으면 오늘이 든 달의 말일) */
  function defaultWriteDate() {
    const range = tableInstance.getRange();
    const base = /^\d{4}-\d{2}/.test(range.dateTo || '') ? range.dateTo : todayStr();
    const y = Number(base.slice(0, 4)), m = Number(base.slice(5, 7));
    return `${base.slice(0, 7)}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  }

  /** 체크한 거래처로 홈택스 일괄발급 엑셀을 만들어 내려받는다. 발급은 사용자가 홈택스에서 직접 한다. */
  function exportHometax() {
    const customers = CustomersModule.getCache();
    const picked = byBuyerGroups().filter((g) => !bbUnchecked.has(g.key));
    if (!picked.length) { bbMessage = '<div class="sl-bb-msg-err">체크한 거래처가 없습니다.</div>'; renderByBuyer(); return; }
    const groups = picked.map((g) => {
      const docNos = new Set(g.docs.map((d) => d.docNo).filter(Boolean));
      const singles = new Set(g.docs.filter((d) => !d.docNo).map((d) => d.id));
      return {
        buyer: customers.find((c) => c.id === g.buyerId) || null,
        name: g.name,
        lines: cache.filter((r) => (r.docNo ? docNos.has(r.docNo) : singles.has(r.id)))
      };
    });
    const writeDate = bbWriteDate || defaultWriteDate();
    const res = HometaxExport.build({ company: companies[activeCoIdx] || {}, groups, writeDate, receipt: bbReceipt });
    const li = (arr) => arr.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
    let html = '';
    if (res.errors.length) {
      html = `<div class="sl-bb-msg-err"><b>파일을 만들지 못했습니다.</b><ul>${li(res.errors)}</ul></div>`;
    } else {
      let files = [];
      if (res.rows.length) files = HometaxExport.download(res.rows, `홈택스_일괄발급_${writeDate.replace(/-/g, '')}`);
      const sum = res.included.reduce((a, x) => ({ s: a.s + x.subtotal, v: a.v + x.vat }), { s: 0, v: 0 });
      html = res.rows.length
        ? `<div class="sl-bb-msg-ok"><b>${res.rows.length}곳 파일을 만들었습니다</b> — 작성일자 ${escapeHtml(writeDate)}, ${bbReceipt === '01' ? '영수' : '청구'}, 공급가액 ${sum.s.toLocaleString()} + 세액 ${sum.v.toLocaleString()}. 파일: ${escapeHtml(files.join(', '))}<br>홈택스 → 전자(세금)계산서 → 일괄발급에서 이 파일을 올리면 됩니다. 발급 전에 홈택스가 보여 주는 내용을 꼭 확인하세요.</div>`
        : '<div class="sl-bb-msg-err"><b>넣을 수 있는 거래처가 없습니다.</b></div>';
      if (res.skipped.length) html += `<div class="sl-bb-msg-err"><b>뺀 거래처 ${res.skipped.length}곳</b><ul>${li(res.skipped.map((x) => `${x.name}: ${x.reason}`))}</ul></div>`;
      if (res.warnings.length) html += `<div class="sl-bb-msg-warn"><b>확인할 것</b><ul>${li(res.warnings)}</ul></div>`;
    }
    bbMessage = html;
    renderByBuyer();
  }

  /** 업체별 표 — 지금 검색·기간에 걸린 전표를 거래처별로 묶어 건수·공급가액·부가세·합계를
   * 보여 준다(세금계산서 발행용). 줄을 누르면 그 거래처의 전표가 아래로 펼쳐진다. */
  function renderByBuyer() {
    const box = document.getElementById('sl-by-buyer');
    if (!box || !tableInstance) return;
    if (listView !== 'buyer') { box.innerHTML = ''; return; }
    const range = tableInstance.getRange();
    const list = byBuyerGroups();
    const periodText = `${range.dateFrom || '처음'} ~ ${range.dateTo || '끝'}`;
    if (!list.length) {
      box.innerHTML = `<div class="te-card-empty">${escapeHtml(periodText)} 기간에 해당하는 매출이 없습니다.</div>`;
      return;
    }
    const customers = CustomersModule.getCache();
    const sum = list.reduce((a, g) => ({ docs: a.docs + g.docs.length, subtotal: a.subtotal + g.subtotal, vat: a.vat + g.vat, total: a.total + g.total }),
      { docs: 0, subtotal: 0, vat: 0, total: 0 });
    const num = (v) => Number(v || 0).toLocaleString();
    const body = list.map((g, i) => {
      const cust = customers.find((c) => c.id === g.buyerId);
      const open = openBuyerKey === g.key;
      let html = `
        <tr class="sl-bb-row${open ? ' open' : ''}" data-key="${escapeHtml(g.key)}">
          <td class="sl-bb-checkcol"><input type="checkbox" class="sl-bb-check" data-key="${escapeHtml(g.key)}"${bbUnchecked.has(g.key) ? '' : ' checked'} aria-label="${escapeHtml(g.name)} 발행 대상"></td>
          <td style="text-align:center">${i + 1}</td>
          <td class="sl-bb-name"><span class="sl-bb-caret">${open ? '▾' : '▸'}</span>${escapeHtml(g.name)}</td>
          <td>${escapeHtml((cust && cust.bizno) || '')}</td>
          <td style="text-align:right">${g.docs.length}</td>
          <td style="text-align:right">${num(g.subtotal)}</td>
          <td style="text-align:right">${num(g.vat)}</td>
          <td style="text-align:right;font-weight:700">₩${num(g.total)}</td>
        </tr>`;
      if (open) {
        const docs = g.docs.slice().sort((a, b) => (a.date || '').localeCompare(b.date || '') || String(a.docNo || '').localeCompare(String(b.docNo || '')));
        html += `
        <tr class="sl-bb-detail"><td></td><td></td><td colspan="6">
          <table class="sl-bb-docs">
            <thead><tr><th>날짜</th><th>전표No.</th><th>품목</th><th style="text-align:right">공급가액</th><th style="text-align:right">부가세</th><th style="text-align:right">합계</th></tr></thead>
            <tbody>
              ${docs.map((d) => `
              <tr>
                <td>${escapeHtml(d.date || '')}</td>
                <td>${d.docNo ? `<span class="sl-docno-link">${escapeHtml(d.docNo)}</span>` : ''}</td>
                <td>${escapeHtml(d.item || '')}${d.itemCount > 1 ? ` 외 ${d.itemCount - 1}건` : ''}</td>
                <td style="text-align:right">${num(d.subtotal)}</td>
                <td style="text-align:right">${num(d.vat)}</td>
                <td style="text-align:right">${num(d.total)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
          ${g.buyerId ? `<div class="btn-row" style="margin-top:8px">
            <button type="button" data-bb-act="pdf" data-buyer="${escapeHtml(g.buyerId)}" style="width:auto">이 기간 원장 PDF</button>
            <button type="button" data-bb-act="excel" data-buyer="${escapeHtml(g.buyerId)}" style="width:auto">엑셀로 내보내기</button>
          </div>` : ''}
        </td></tr>`;
      }
      return html;
    }).join('');
    const checkedCount = list.filter((g) => !bbUnchecked.has(g.key)).length;
    box.innerHTML = `
      <div class="sl-bb-hometax">
        <span class="sl-bb-hometax-title">홈택스 일괄발급</span>
        <label>작성일자 <input type="date" class="te-date" id="sl-bb-date" value="${escapeHtml(bbWriteDate || defaultWriteDate())}"></label>
        <label>구분 <select class="te-year" id="sl-bb-receipt">
          <option value="02"${bbReceipt === '02' ? ' selected' : ''}>청구 (아직 안 받음)</option>
          <option value="01"${bbReceipt === '01' ? ' selected' : ''}>영수 (받음)</option>
        </select></label>
        <button type="button" class="ls-btn-primary" id="sl-bb-hometax" style="width:auto">체크한 ${checkedCount}곳 홈택스 파일 만들기</button>
      </div>
      <div id="sl-bb-msg">${bbMessage}</div>
      <div class="sl-bb-caption">${escapeHtml(periodText)} · 거래처 ${list.length}곳 · 전표 ${sum.docs}건 — 줄을 누르면 그 거래처의 전표가 펼쳐집니다</div>
      <div class="sl-bb-scroll">
        <table class="te-table sl-bb-table">
          <thead><tr>
            <th class="sl-bb-checkcol"><input type="checkbox" id="sl-bb-check-all"${list.every((g) => !bbUnchecked.has(g.key)) ? ' checked' : ''} aria-label="전체 선택"></th>
            <th style="text-align:center">No.</th><th>거래처</th><th>사업자번호</th><th style="text-align:right">전표 수</th>
            <th style="text-align:right">공급가액</th><th style="text-align:right">부가세</th><th style="text-align:right">합계</th>
          </tr></thead>
          <tbody>${body}</tbody>
          <tfoot><tr class="te-total-row">
            <td></td><td></td><td>합계 (${list.length}곳)</td><td></td>
            <td style="text-align:right">${sum.docs}</td>
            <td style="text-align:right">${num(sum.subtotal)}</td>
            <td style="text-align:right">${num(sum.vat)}</td>
            <td style="text-align:right">₩${num(sum.total)}</td>
          </tr></tfoot>
        </table>
      </div>`;
  }

  /** 표에서 전표(행)를 클릭하면 표 바로 아래 카드에 상세 내역을 펼쳐 보여준다
   * (모달 대신 인라인 표시 — 여러 화면 사이를 오가는 daily.js에서 부르는
   * openDetailModal과는 별개 함수다). */
  /** 전표를 복사해 새 전표로 연다 — 거래처·품목·수량·단가는 그대로, 날짜는 오늘,
   * 전표번호는 저장할 때 새로 붙는다. 매달 같은 거래를 다시 넣을 때 쓴다. */
  function startCopy(docNo) {
    const group = cache.filter((r) => r.docNo === docNo);
    if (!group.length) return;
    resetForm();
    CustomersModule.setSearchableSelectValue('sl-buyer-name', 'sl-buyer', group[0].buyerId || '');
    document.getElementById('sl-memo').value = group[0].memo || '';
    document.getElementById('sl-items-container').innerHTML = '';
    group.forEach((r) => addRow(r));
    document.getElementById('sl-panel-title').textContent = '매출 복사 등록 (원본 ' + docNo + ')';
    recalcTotal();
    openPanel();
    document.getElementById('sl-date').focus();
  }

  function showDetailPanel(docNo) {
    if (!docNo) return;
    const group = cache.filter((r) => r.docNo === docNo);
    if (!group.length) return;
    openDetailDocNo = docNo;
    const totals = group.reduce((acc, r) => ({
      subtotal: acc.subtotal + rawNum(r.subtotal), vat: acc.vat + rawNum(r.vat), total: acc.total + rawNum(r.total)
    }), { subtotal: 0, vat: 0, total: 0 });

    const panel = document.getElementById('sl-detail-panel');
    panel.innerHTML = `
      <div class="card-title" style="display:flex">전표 ${escapeHtml(docNo)} 상세
        <button id="sl-detail-close" style="margin-left:auto">✕ 닫기</button>
      </div>
      <div style="font-size:12px;color:var(--text2);margin-bottom:8px">
        ${escapeHtml(group[0].date)} · ${escapeHtml(group[0].buyer)}
      </div>
      ${TableEngine.renderStaticTable([
        { key: '__no', label: 'No.', align: 'center' },
        { key: 'item', label: '품목명' },
        { key: 'spec', label: '규격' },
        { key: 'qty', label: '수량', align: 'right', render: (v) => fmtNum(v) },
        { key: 'unitPrice', label: '단가', align: 'right', render: (v) => fmtNum(v) },
        { key: 'subtotal', label: '공급가액', align: 'right', render: (v) => fmtNum(v) }
      ], group)}
      <div class="sl-doc-totals" style="margin-top:8px">
        공급가액 ${totals.subtotal.toLocaleString()} + 부가세(10%) ${totals.vat.toLocaleString()} = 합계 ${totals.total.toLocaleString()}
      </div>
      <div class="btn-row" style="margin-top:12px">
        <button class="ls-btn-primary" id="sl-detail-print" style="width:auto">이 전표 명세서 발행</button>
        <button id="sl-detail-copy" style="width:auto" title="같은 거래처·품목으로 오늘 날짜 새 전표를 엽니다">이 전표 복사</button>
      </div>
    `;
    panel.style.display = 'block';
    document.getElementById('sl-detail-close').addEventListener('click', () => { panel.style.display = 'none'; openDetailDocNo = null; });
    document.getElementById('sl-detail-print').addEventListener('click', () => InvoiceModule.generate({ docNo }));
    document.getElementById('sl-detail-copy').addEventListener('click', () => startCopy(docNo));
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /** 재고(stock.js)·일별현황(daily.js)·대시보드에서 매출 데이터를 참조할 때 사용합니다. */
  function getCache() { return cache; }

  /** 매출 데이터가 바뀔 때마다 호출될 콜백을 등록합니다. */
  function onUpdate(cb) { updateListeners.push(cb); }

  /** 매출 내역 표의 "명세서" 버튼 — 전표번호가 있으면 그 전표 전체를, 없으면(옛 데이터)
   * 그 거래처·그 날짜로 근사 발행한다. */
  function printSingleInvoice(id) {
    const row = cache.find((r) => r.id === id);
    if (!row) return;
    if (row.docNo) InvoiceModule.generate({ docNo: row.docNo });
    else InvoiceModule.generate({ buyerId: row.buyerId, dateFrom: row.date, dateTo: row.date });
  }

  /** 로그아웃 시 호출 — 이전 계정의 매출 목록·펼쳐둔 전표 상세가 남아 보이지 않도록 비운다. */
  function clearData() {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    closePanel();
    cache = [];
    openDetailDocNo = null;
    const detail = document.getElementById('sl-detail-panel');
    detail.style.display = 'none';
    detail.innerHTML = '';
    document.getElementById('sl-inv-preview').innerHTML = '';
    tableInstance.render(cache);
    updateListeners.forEach((cb) => cb(cache));
  }

  return { init, startListening, getCache, onUpdate, refreshBuyerOptions, refreshItemDatalist, showDetailPanel, clearData, startNewWithItem, startFromDraft, startFromQuote };
})();

window.SalesModule = SalesModule;
