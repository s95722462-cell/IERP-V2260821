// stock-calc.js — 재고 계산 (화면과 커넥터가 함께 쓰는 하나뿐인 계산)
//
// 화면: index.html 이 <script> 로 불러 window.StockCalc 로 쓴다 (stock.js · fifo.js · dashboard.js).
// 커넥터: functions/tools.js 가 require 로 쓴다 (get_stock · list_low_stock).
// Firebase Functions 는 functions/ 폴더만 올리므로 파일을 이곳에 두고, 화면도 이 파일을 그대로 불러온다
// — 복사본이 없으니 화면과 커넥터의 숫자가 어긋날 수 없다.
//
// 규칙 (2026-12-22 까지 stock.js 안에 있던 것 그대로)
//  · 현재고 = 초기재고 + 매입 수량 합 − 매출 수량 합 (매출 반품은 음수 수량이라 저절로 더해진다)
//  · 줄 맞추기: productId 가 있으면 productId 로, 없으면 품목명 + 규격이 정확히 같은 품목에
//  · legacy(과거 원장 가져오기) 줄은 재고에서 뺀다
//  · 재고 부족 = 현재고 0 이하, 또는 안전재고가 있고 현재고가 안전재고 이하 (대시보드 기준)
//  · 재고금액 = FIFO 로 남은 매입 뱃치(+초기재고)의 수량 × 단가 합
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StockCalc = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** security.js 의 rawNum 과 같다 ("1,200" → 1200, 숫자가 아니면 0). */
  function rawNum(value) {
    const n = parseFloat(String(value == null ? '' : value).replace(/,/g, ''));
    return isNaN(n) ? 0 : n;
  }

  /** 매입·매출 한 줄이 이 품목의 것인가. */
  function matches(row, p) {
    if (row.legacy) return false;
    if (row.productId) return row.productId === p.id;
    return row.item === p.name && (row.spec || '') === (p.spec || '');
  }

  /** 남은 수량이 있는 FIFO 뱃치(초기재고 가상 뱃치 포함)를 오래된 순으로. fifo.js getLots 와 같다. */
  function lotsOf(product, purchases) {
    const lots = [];
    if (product) {
      const initRemaining = product.initStockRemaining !== undefined ? product.initStockRemaining : (product.initStock || 0);
      if (initRemaining > 0) lots.push({ type: 'init', id: product.id, date: '0000-00-00', unitPrice: product.price || 0, remainingQty: initRemaining });
    }
    const pid = product && product.id;
    (purchases || [])
      .filter((r) => r.productId === pid && (r.remainingQty !== undefined ? r.remainingQty : r.qty) > 0)
      .forEach((r) => lots.push({
        type: 'purchase', id: r.id, date: r.date, unitPrice: r.unitPrice || 0,
        remainingQty: r.remainingQty !== undefined ? r.remainingQty : r.qty
      }));
    lots.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.id).localeCompare(String(b.id))));
    return lots;
  }

  /** 재고 부족(대시보드의 「재고부족 품목」과 같은 기준). */
  function isLow(row) {
    return row.current <= 0 || (row.safeStock > 0 && row.current <= row.safeStock);
  }

  const latest = (rows) => rows.reduce((m, r) => (r.date && r.date > m ? r.date : m), '');

  /**
   * 품목마다 현재고를 계산한다. 화면의 재고현황 표가 이 결과를 그대로 그린다.
   * @returns 품목 + { inQty, outQty, current, stockValue, lastIn, lastOut, low }
   */
  function computeStock(products, purchases, sales) {
    const pur = purchases || [], sal = sales || [];
    return (products || []).map((p) => {
      const ins = pur.filter((r) => matches(r, p));
      const outs = sal.filter((r) => matches(r, p));
      const inQty = ins.reduce((s, r) => s + rawNum(r.qty), 0);
      const outQty = outs.reduce((s, r) => s + rawNum(r.qty), 0);
      const current = (p.initStock || 0) + inQty - outQty;
      const lots = lotsOf(p, pur);
      const stockValue = lots.reduce((s, lot) => s + lot.remainingQty * lot.unitPrice, 0);
      const lotQty = lots.reduce((s, lot) => s + lot.remainingQty, 0);
      const row = {
        ...p, inQty, outQty, current, stockValue,
        // FIFO 평균 단가 = 남은 뱃치의 금액 ÷ 남은 수량 (남은 뱃치가 없으면 null)
        fifoUnitCost: lotQty > 0 ? stockValue / lotQty : null,
        lastIn: latest(ins),
        lastOut: latest(outs.filter((r) => rawNum(r.qty) > 0)) // 반품(음수)은 출고가 아니다
      };
      row.low = isLow(row);
      return row;
    });
  }

  return { rawNum, matches, lotsOf, isLow, computeStock };
});
