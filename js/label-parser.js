// label-parser.js — 상자 라벨의 바코드·QR 글자를 풀어 { key, serial, mfgDate, raw } 로 만든다.
//
//  key    : 품목을 알아보는 부분. labelMap(라벨 ↔ 품목 연결표)의 열쇠가 된다.
//  serial : 시리얼(있을 때만). 있으면 같은 물건을 두 번 세지 않는다.
//
// 1) 미쓰비시 상자 QR (QJ71E71-100 두 개를 실제로 풀어 본 모양, 2026-12-22)
//      "31W4256            250317250625446-D20230307074JP"
//       3 + G/C 6자리 / 빈칸 / S/N / 제조일 8자리 / 3자리(뜻 모름) / 원산지 2자
//    모델명은 들어 있지 않다 → G/C 로 품목을 잇는다.
// 2) GS1 (01 + 상품코드 14자리 … 21 + 시리얼)
// 3) 그 밖: 글자 전체를 열쇠로 쓴다 (EAN 상품 바코드 등). 시리얼은 없는 것으로 본다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LabelParser = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const GS = '\x1d';

  function parseGs1(raw) {
    let s = raw.replace(/^\][A-Za-z]\d/, '');
    if (s[0] === GS) s = s.slice(1);
    const m = /^01(\d{14})/.exec(s);
    if (!m) return null;
    let rest = s.slice(16), serial = '', mfg = '';
    while (rest) {
      if (rest[0] === GS) { rest = rest.slice(1); continue; }
      let x;
      if ((x = /^(11|13|15|17)(\d{6})/.exec(rest))) { if (x[1] === '11') mfg = '20' + x[2]; rest = rest.slice(8); continue; }
      if ((x = /^(10|21)([^\x1d]{1,20})/.exec(rest))) { if (x[1] === '21') serial = x[2]; rest = rest.slice(2 + x[2].length); continue; }
      return null; // 모르는 칸 — 억지로 풀지 않는다
    }
    return { key: 'GTIN:' + m[1], serial, mfgDate: mfg };
  }

  function parse(text) {
    const raw = String(text == null ? '' : text).replace(/[\r\n\t]+/g, ' ').trim();
    if (!raw) return null;
    const m = /^3([0-9A-Z]{6})\s+(\S+)((?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))\d{3}[A-Z]{2}$/.exec(raw);
    if (m) return { key: 'GC:' + m[1], serial: m[2], mfgDate: m[3], raw };
    const g = parseGs1(raw);
    if (g) return { ...g, raw };
    return { key: raw, serial: '', mfgDate: '', raw };
  }

  const norm = (s) => String(s || '').toUpperCase().replace(/[\s\-_/.,()·]/g, '');

  /**
   * 라벨에 맞는 품목을 찾는다.
   * @returns {{product:object|null, suggest:object[]}} product = 확실함, suggest = 비슷한 것(사람이 고른다)
   */
  function match(label, products, map) {
    const byId = (id) => products.find((p) => p.id === id) || null;
    const linked = map && map.get(label.key);
    if (linked && byId(linked)) return { product: byId(linked), suggest: [] };
    const n = norm(label.raw);
    const exact = products.filter((p) => [p.code, p.spec, p.name].concat(String(p.alias || '').split(','))
      .some((v) => norm(v).length >= 4 && norm(v) === n));
    if (exact.length === 1) return { product: exact[0], suggest: [] };
    // 라벨 글자 속에 규격이 통째로 들어 있으면 "혹시 이것?" 으로만 내민다 (HG-KR43 ⊂ HG-KR43BJ 같은 착각 방지)
    const inside = products.filter((p) => { const s = norm(p.spec); return s.length >= 5 && n.includes(s); })
      .sort((a, b) => norm(b.spec).length - norm(a.spec).length);
    return { product: null, suggest: (exact.length ? exact : inside).slice(0, 5) };
  }

  return { parse, match, norm };
});
