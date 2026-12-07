// ============================================================================
// hometax-export.js — 홈택스 전자세금계산서 「일괄발급」 엑셀 파일 만들기
// ----------------------------------------------------------------------------
// 홈택스의 「엑셀 업로드 양식(전자세금계산서-일반(영세율)) - 100건 이하」와 같은 칸
// 배치(59칸, 머리글 6행, 자료는 7행부터, 모든 칸 글자 형식)로 파일을 만든다.
// 한 줄 = 세금계산서 1장 = 거래처 1곳의 기간 합계.
// 발급 자체는 사용자가 홈택스에서 직접 한다 — 여기서는 올릴 파일만 만든다.
// 의존성: SheetJS(XLSX)
// ============================================================================
const HometaxExport = (() => {
  const MAX_PER_FILE = 100; // 양식 한 파일에 넣을 수 있는 건수
  const COLS = 59;

  const HEADERS = (() => {
    const h = [
      '전자(세금)계산서 종류\n(01:일반, 02:영세율)', '작성일자', '공급자 등록번호\n("-" 없이 입력)', '공급자\n 종사업장번호',
      '공급자 상호', '공급자 성명', '공급자 사업장주소', '공급자 업태', '공급자 종목', '공급자 이메일',
      '공급받는자 등록번호\n("-" 없이 입력)', '공급받는자 \n종사업장번호', '공급받는자 상호 ', '공급받는자 성명',
      '공급받는자 사업장주소', '공급받는자 업태', '공급받는자 종목', '공급받는자 이메일1', '공급받는자 이메일2',
      '공급가액\n합계', '세액\n합계', '비고'
    ];
    for (let i = 1; i <= 4; i++) {
      h.push(`일자${i}\n(2자리, 작성년월 제외)`, `품목${i}`, `규격${i}`, `수량${i}`, `단가${i}`, `공급가액${i}`, `세액${i}`, `품목비고${i}`);
    }
    h.push('현금', '수표', '어음', '외상미수금', '영수(01),\n청구(02)');
    return h;
  })();

  const NOTES = [
    '엑셀 업로드 양식(전자세금계산서-일반(영세율)) - 100건 이하',
    '○ 필수항목(주황색)은 반드시 입력하셔야 합니다.',
    '○ 임의로 양식을 변경[행 또는 열 추가 삭제 등]하는 경우 발급시 오류가 발생할 수 있으므로, 정해진 양식으로 작성하시기 바랍니다',
    '     > 실제 업로드할 DATA는 7행부터 입력하여야 하며, 최대 100건까지 입력이 가능합니다.',
    '○ 발급가능한 파일 확장자는 XLS, XLSX 입니다.'
  ];

  const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');
  const int = (v) => Math.round(Number(v) || 0);

  /** 홈택스 길이 제한은 byte 기준(한글 2, 그 밖 1) — 넘치면 뒤를 자른다. */
  function cut(s, maxBytes) {
    let out = '';
    let n = 0;
    for (const ch of String(s == null ? '' : s).trim()) {
      n += ch.charCodeAt(0) > 127 ? 2 : 1;
      if (n > maxBytes) break;
      out += ch;
    }
    return out;
  }

  /** 수량·단가: 정수면 정수로, 아니면 소수 둘째 자리까지 */
  function numText(v) {
    const n = Number(v);
    if (!isFinite(n) || n === 0) return '';
    return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
  }

  /**
   * @param {object} arg
   * @param {object} arg.company - 공급자(우리 회사) 정보 {company|name, bizno, ceo, addr, biztype, bizitem, email}
   * @param {{buyer:object|null, name:string, lines:object[]}[]} arg.groups - 거래처별 매출 줄(품목 줄 그대로)
   * @param {string} arg.writeDate - 작성일자 'YYYY-MM-DD'
   * @param {'01'|'02'} arg.receipt - 영수(01)/청구(02)
   * @returns {{rows:string[][], included:object[], skipped:{name:string,reason:string}[], warnings:string[], errors:string[]}}
   */
  function build({ company, groups, writeDate, receipt }) {
    const errors = [];
    const c = company || {};
    const supplierNo = digits(c.bizno);
    const supplierName = c.company || c.name || '';
    if (supplierNo.length !== 10) errors.push('설정 → 회사 정보에 우리 회사 사업자번호(10자리)를 넣어 주세요.');
    if (!supplierName) errors.push('설정 → 회사 정보에 상호를 넣어 주세요.');
    if (!c.ceo) errors.push('설정 → 회사 정보에 대표자를 넣어 주세요.');
    const ymd = digits(writeDate);
    if (ymd.length !== 8) errors.push('작성일자를 골라 주세요.');
    const rows = [];
    const included = [];
    const skipped = [];
    const warnings = [];
    if (errors.length) return { rows, included, skipped, warnings, errors };

    const day = ymd.slice(6, 8);
    const ym = ymd.slice(0, 6);

    groups.forEach((g) => {
      const b = g.buyer || {};
      const name = b.name || g.name || '';
      const no = digits(b.bizno);
      const subtotal = g.lines.reduce((a, r) => a + int(r.subtotal), 0);
      const vat = g.lines.reduce((a, r) => a + int(r.vat), 0);
      if (no.length !== 10 && no.length !== 13) { skipped.push({ name, reason: '사업자번호 없음 — 거래처에 등록해 주세요' }); return; }
      if (subtotal <= 0) { skipped.push({ name, reason: '합계가 0원 이하 — 반품은 수정세금계산서로 따로 발급' }); return; }
      if (!b.ceo) warnings.push(`${name}: 대표자가 비어 있습니다`);
      if (!b.email) warnings.push(`${name}: 이메일이 비어 있습니다 (세금계산서 메일이 안 갑니다)`);
      const kind = vat === 0 ? '02' : '01';
      if (kind === '02') warnings.push(`${name}: 부가세가 0원이라 영세율(02)로 넣었습니다`);

      const row = new Array(COLS).fill('');
      row[0] = kind;
      row[1] = ymd;
      row[2] = supplierNo;
      row[4] = cut(supplierName, 70);
      row[5] = cut(c.ceo, 30);
      row[6] = cut(c.addr, 150);
      row[7] = cut(c.biztype, 40);
      row[8] = cut(c.bizitem, 60);
      row[9] = cut(c.email, 40);
      row[10] = no;
      row[12] = cut(name, 70);
      row[13] = cut(b.ceo, 30);
      row[14] = cut(b.addr, 150);
      row[15] = cut(b.biztype, 40);
      row[16] = cut(b.bizitem, 60);
      row[17] = cut(b.email, 40);
      row[19] = String(subtotal);
      row[20] = String(vat);

      // 품목은 4줄까지. 4줄 이하면 그대로, 넘으면 "첫 품목 외 N건" 한 줄에 합계.
      const lines = g.lines.slice().sort((x, y) => (x.date || '').localeCompare(y.date || ''));
      const itemRows = lines.length <= 4
        ? lines.map((r) => ({
          // 일자는 작성년월 안의 날이어야 한다 — 다른 달 줄이면 작성일의 날을 쓴다
          day: digits(r.date).slice(0, 6) === ym ? digits(r.date).slice(6, 8) : day,
          item: r.item, spec: r.spec, qty: numText(r.qty), price: numText(r.unitPrice),
          subtotal: int(r.subtotal), vat: int(r.vat)
        }))
        : [{ day, item: `${lines[0].item || '품목'} 외 ${lines.length - 1}건`, spec: '', qty: '', price: '', subtotal, vat }];
      itemRows.forEach((it, i) => {
        const o = 22 + i * 8;
        row[o] = it.day;
        row[o + 1] = cut(it.item, 100);
        row[o + 2] = cut(it.spec, 60);
        row[o + 3] = it.qty;
        row[o + 4] = it.price;
        row[o + 5] = String(it.subtotal);
        row[o + 6] = String(it.vat);
      });
      row[58] = receipt === '01' ? '01' : '02';
      rows.push(row);
      included.push({ name, subtotal, vat, kind });
    });
    return { rows, included, skipped, warnings, errors };
  }

  /** 양식과 같은 배치의 시트(머리글 6행 + 자료)를 만든다. 모든 칸은 글자 형식. */
  function makeSheet(dataRows) {
    const aoa = NOTES.map((t) => [t]).concat([HEADERS], dataRows);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const range = XLSX.utils.decode_range(ws['!ref']);
    for (let r = 0; r <= range.e.r; r++) {
      for (let col = 0; col < COLS; col++) {
        const ref = XLSX.utils.encode_cell({ r, c: col });
        if (r >= 5 && !ws[ref]) ws[ref] = { t: 's', v: '' };
        if (ws[ref]) { ws[ref].t = 's'; ws[ref].v = String(ws[ref].v); ws[ref].z = '@'; }
      }
    }
    ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(range.e.r, 5), c: COLS - 1 } });
    ws['!cols'] = HEADERS.map(() => ({ wch: 14 }));
    return ws;
  }

  /** 100건씩 나눠 파일로 내려받는다. 만든 파일 이름들을 돌려준다. */
  function download(rows, baseName) {
    const names = [];
    for (let i = 0; i < rows.length; i += MAX_PER_FILE) {
      const part = rows.slice(i, i + MAX_PER_FILE);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, makeSheet(part), '엑셀업로드양식');
      const suffix = rows.length > MAX_PER_FILE ? `_${Math.floor(i / MAX_PER_FILE) + 1}` : '';
      const name = `${baseName}${suffix}.xlsx`;
      XLSX.writeFile(wb, name);
      names.push(name);
    }
    return names;
  }

  return { build, download, MAX_PER_FILE };
})();
