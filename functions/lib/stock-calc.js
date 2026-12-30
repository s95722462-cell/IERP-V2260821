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
//  · 휴대폰 스캔 입출고(source:'scan' 임시 전표)는 확인·저장 전에도 현재고에 넣는다 — 물건은 이미 움직였다.
//    정식 저장하면 임시 전표가 지워지고 장부 줄이 대신하므로 두 번 세지 않는다. 지우기가 실패해도
//    장부 줄에 남긴 draftId 로 걸러 낸다. 재고금액(FIFO)은 정식 전표만으로 계산한다.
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

  /** 아직 정식 전표가 되지 않은 스캔 입출고. */
  function pendingScans(drafts, purchases, sales) {
    const scans = (drafts || []).filter((d) => d.source === 'scan' && (d.kind === 'purchase' || d.kind === 'sale'));
    if (!scans.length) return [];
    const done = new Set();
    [purchases, sales].forEach((rows) => (rows || []).forEach((r) => { if (r.draftId) done.add(r.draftId); }));
    return scans.filter((d) => !done.has(d.id));
  }

  /** 스캔 임시 전표들에서 이 품목의 수량 합 */
  function scanQty(scans, kind, p) {
    return scans.reduce((s, d) => (d.kind !== kind ? s : s + (d.items || []).reduce((t, it) => (matches(it, p) ? t + Math.abs(rawNum(it.qty)) : t), 0)), 0);
  }

  const latest = (rows) => rows.reduce((m, r) => (r.date && r.date > m ? r.date : m), '');

  /**
   * 품목마다 현재고를 계산한다. 화면의 재고현황 표가 이 결과를 그대로 그린다.
   * @param drafts 임시 전표(aiDrafts) — 스캔 입출고만 센다. 없으면 장부만으로 계산한다.
   * @returns 품목 + { inQty, outQty, scanIn, scanOut, current, stockValue, lastIn, lastOut, low }
   */
  function computeStock(products, purchases, sales, drafts) {
    const pur = purchases || [], sal = sales || [];
    const scans = pendingScans(drafts, pur, sal);
    return (products || []).map((p) => {
      const ins = pur.filter((r) => matches(r, p));
      const outs = sal.filter((r) => matches(r, p));
      const inQty = ins.reduce((s, r) => s + rawNum(r.qty), 0);
      const outQty = outs.reduce((s, r) => s + rawNum(r.qty), 0);
      const scanIn = scanQty(scans, 'purchase', p), scanOut = scanQty(scans, 'sale', p);
      const current = (p.initStock || 0) + inQty - outQty + scanIn - scanOut;
      const lots = lotsOf(p, pur);
      const stockValue = lots.reduce((s, lot) => s + lot.remainingQty * lot.unitPrice, 0);
      const lotQty = lots.reduce((s, lot) => s + lot.remainingQty, 0);
      const row = {
        ...p, inQty, outQty, scanIn, scanOut, current, stockValue,
        // FIFO 평균 단가 = 남은 뱃치의 금액 ÷ 남은 수량 (남은 뱃치가 없으면 null)
        fifoUnitCost: lotQty > 0 ? stockValue / lotQty : null,
        lastIn: latest(ins),
        lastOut: latest(outs.filter((r) => rawNum(r.qty) > 0)) // 반품(음수)은 출고가 아니다
      };
      row.low = isLow(row);
      return row;
    });
  }

  return { rawNum, matches, lotsOf, isLow, pendingScans, computeStock };
});
