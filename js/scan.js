// ══════════════════════════════════════════════════════════════
// scan.js — 휴대폰 재고 입출고 (scan.html)
//
// 흐름: 입고/출고 고르기 → 거래처 → 라벨 찍기(여러 개) → 「마침」
//   → 임시 전표 1장(aiDrafts, source:'scan') + 시리얼 기록(serialMoves)
//   → 재고 수량에는 바로 반영(StockCalc), iERP 에서 확인·저장하면 정식 매입·매출 전표가 된다.
//
// 읽는 방법 세 가지: 휴대폰 카메라 / 블루투스 바코드 리더(글자를 쳐 주고 Enter) / 손으로 입력.
// 찍던 목록은 이 휴대폰에 저장해 두어, 화면이 꺼지거나 새로고침해도 이어서 찍는다.
//
// 자료 (회사별)
//   labelMap/{key}      : { key, productId }  라벨 ↔ 품목 연결표 (처음 한 번 사람이 고른다)
//   aiDrafts/{id}       : ai-drafts.js 와 같은 모양 + source:'scan', by, items[].serials
//   serialMoves/{id_n}  : { serial, kind, date, partnerName, productId, item, spec, draftId, by }
//                         내부용 — 거래명세서·견적서에는 나가지 않는다
// ══════════════════════════════════════════════════════════════

const ScanApp = (() => {
  const KIND = {
    purchase: { label: '입고', partner: '매입처', cls: 'in', menu: 'purchase' },
    sale: { label: '출고', partner: '거래처', cls: 'out', menu: 'sales' }
  };
  const FORMATS = ['QRCode', 'DataMatrix', 'Code128', 'Code39', 'EAN13', 'EAN8', 'UPCA', 'UPCE', 'ITF'];
  const app = document.getElementById('app');
  const $ = (id) => document.getElementById(id);
  const esc = escapeHtml;

  let data = {};          // customers, products, purchases, sales, aiDrafts, labelMap, serialMoves
  let ready = {};         // 어떤 자료가 도착했나
  let unsubs = [];
  let screen = 'login';   // login | home | partner | work | lookup
  let kind = null;
  let ses = null;         // 찍는 중인 묶음 { draftId, partnerId, partnerName, lines:[{key, productId, qty, serials}] }
  let ignored = new Set();
  let sending = false;

  const coPath = (c) => `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/${c}`;
  const COLS = ['customers', 'products', 'purchases', 'sales', 'aiDrafts', 'labelMap', 'serialMoves'];
  const loaded = () => COLS.every((c) => ready[c]);
  const rows = (c) => data[c] || [];
  const product = (id) => rows('products').find((p) => p.id === id) || null;
  const pname = (p) => (p ? p.name + (p.spec ? ' ' + p.spec : '') : '(지워진 품목)');
  const mapKey = (key) => encodeURIComponent(key).slice(0, 700);
  const labelMap = () => new Map(rows('labelMap').map((d) => [d.key, d.productId]));
  const canUse = (k) => Perm.canWrite() && Perm.canSee(KIND[k].menu);

  // ── 알림 ──────────────────────────────────────────────────
  let toastTimer = null, audio = null;
  function toast(msg, tone = 'ok') {
    const t = $('toast');
    t.textContent = msg; t.className = 'show ' + tone;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, tone === 'ok' ? 1800 : 3500);
  }
  window.showToast = toast;
  /** 소리: 됨 = 높은 소리 한 번, 안 됨 = 낮은 소리 두 번 */
  function beep(ok) {
    try { if (navigator.vibrate) navigator.vibrate(ok ? 60 : [80, 60, 80]); } catch (e) { /* 없는 기기 */ }
    if (!audio) return;
    (ok ? [[1200, 0]] : [[300, 0], [300, 0.18]]).forEach(([f, at]) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = f; g.gain.value = 0.25; o.connect(g); g.connect(audio.destination);
      o.start(audio.currentTime + at); o.stop(audio.currentTime + at + 0.12);
    });
  }
  // 소리는 사람이 화면을 한 번 누른 뒤에만 낼 수 있다(휴대폰 규칙)
  document.addEventListener('click', () => {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch (e) { /* 소리 없이 */ }
  }, true);

  // ── 자료 구독 ─────────────────────────────────────────────
  function stopData() { unsubs.forEach((u) => u()); unsubs = []; data = {}; ready = {}; }
  function startData() {
    stopData();
    COLS.forEach((c) => {
      unsubs.push(DbEngine.listen(coPath(c), { onData: (docs) => { data[c] = docs; ready[c] = true; onData(); } }));
    });
  }
  function onData() {
    if (!loaded()) return;
    if (ses && !sending && alreadySent(ses.draftId)) { ses = null; saveSes(); if (screen === 'work') go('home'); return; }
    if (screen === 'home') render();
    else if (screen === 'work') renderLines();
    else if (screen === 'lookup') renderLookup();
    else if (screen === 'partner') renderPartners();
  }
  /** 보내는 도중 화면이 꺼졌어도, 실제로 들어갔으면 다시 보내지 않는다. */
  const alreadySent = (id) => rows('aiDrafts').some((d) => d.id === id)
    || rows('purchases').some((r) => r.draftId === id) || rows('sales').some((r) => r.draftId === id);

  const stockMap = () => new Map(StockCalc.computeStock(rows('products'), rows('purchases'), rows('sales'), rows('aiDrafts')).map((s) => [s.id, s]));

  // ── 찍던 목록 보관 ────────────────────────────────────────
  const sesKey = (k) => `ierp_scan_${getAuthState().currentUser.safeId}_${curCompanyId()}_${k}`;
  function saveSes() {
    try { if (ses) localStorage.setItem(sesKey(kind), JSON.stringify(ses)); else localStorage.removeItem(sesKey(kind)); } catch (e) { /* 저장 공간 없음 — 화면에는 그대로 있다 */ }
  }
  function readSes(k) {
    try { const s = JSON.parse(localStorage.getItem(sesKey(k)) || 'null'); return s && Array.isArray(s.lines) ? s : null; } catch (e) { return null; }
  }
  const total = (s) => s.lines.reduce((n, l) => n + l.qty, 0);

  // ── 화면 ──────────────────────────────────────────────────
  function go(next) {
    if (next !== 'work' && next !== 'lookup') Camera.stop();
    closeSheet();
    screen = next;
    render();
    window.scrollTo(0, 0);
  }

  function head(title, back) {
    const { companies, activeCoIdx } = getAuthState();
    const co = companies[activeCoIdx] || {};
    return `<header>${back ? `<button class="back" id="back">← 뒤로</button>` : ''}<h1>${esc(title)}</h1><span class="co">${esc(co.company || '')}</span></header>`;
  }

  function render() {
    document.body.className = (screen === 'work' || screen === 'partner') && kind ? KIND[kind].cls : '';
    ({ login: renderLogin, home: renderHome, partner: renderPartnerScreen, work: renderWork, lookup: renderLookupScreen })[screen]();
    const b = $('back'); if (b) b.onclick = () => go('home');
  }

  function renderLogin(msg) {
    app.innerHTML = `<div class="login"><h1>iERP 입출고</h1><p>iERP 와 같은 아이디·비밀번호로 들어갑니다.</p>
      <form id="lf"><label>아이디<input id="lid" autocomplete="username" autocapitalize="none"></label>
      <label>비밀번호<input id="lpw" type="password" autocomplete="current-password"></label>
      <label class="chk"><input type="checkbox" id="lkeep" checked> 로그인 상태 유지</label>
      <p class="err" id="lerr">${esc(msg || '')}</p>
      <button class="big primary" id="lbtn">로그인</button></form></div>`;
    $('lf').onsubmit = async (e) => {
      e.preventDefault();
      const b = $('lbtn'); b.disabled = true; $('lerr').textContent = '';
      try { await doLogin({ username: $('lid').value.trim(), password: $('lpw').value, keepLoggedIn: $('lkeep').checked }); enter(); }
      catch (err) { $('lerr').textContent = err.message; b.disabled = false; }
    };
  }

  function enter() {
    if (getSvcState().mustChangePw) {
      app.innerHTML = `<div class="login"><h1>iERP 입출고</h1><p>처음 쓰는 계정입니다. iERP 에 먼저 로그인해 비밀번호를 바꾼 뒤 다시 열어 주세요.</p><p><a class="big primary" href="index.html">iERP 열기</a></p></div>`;
      return;
    }
    if (!curCompanyId()) { app.innerHTML = '<div class="login"><h1>iERP 입출고</h1><p>등록된 회사가 없습니다. iERP 설정에서 회사를 먼저 등록해 주세요.</p></div>'; return; }
    startData();
    go('home');
  }

  function renderHome() {
    const { companies, activeCoIdx, currentUser } = getAuthState();
    const card = (k) => {
      const s = loaded() ? readSes(k) : null;
      const sent = s && alreadySent(s.draftId);
      const n = s && !sent ? total(s) : 0;
      return `<button class="mode ${KIND[k].cls}" data-kind="${k}"${loaded() && canUse(k) ? '' : ' disabled'}>
        <b>${KIND[k].label}</b><span>${n ? `찍던 것 ${n}개 — 이어서 하기` : k === 'purchase' ? '물건이 들어왔을 때' : '물건이 나갈 때'}</span></button>`;
    };
    const waiting = rows('aiDrafts').filter((d) => d.source === 'scan').length;
    app.innerHTML = `<header><h1>입출고</h1><button class="back right" id="out">로그아웃</button></header>
      <label class="cosel">회사<select id="cosel">${companies.map((c, i) => `<option value="${i}"${i === activeCoIdx ? ' selected' : ''}>${esc(c.company || '')}</option>`).join('')}</select></label>
      ${loaded() ? '' : '<p class="wait">자료를 불러오는 중…</p>'}
      ${Perm.canWrite() ? '' : '<p class="note">보기 전용 계정이라 조회만 할 수 있습니다.</p>'}
      ${card('purchase')}${card('sale')}
      <button class="mode look" id="look"${loaded() ? '' : ' disabled'}><b>조회</b><span>재고 수량 · 시리얼로 언제 누구에게 나갔는지</span></button>
      ${waiting ? `<p class="note">iERP 에서 확인·저장을 기다리는 스캔 전표 ${waiting}건 <a href="index.html">iERP 열기</a></p>` : ''}
      <p class="who">${esc(Perm.whoName() || currentUser.id)}</p>`;
    $('cosel').onchange = (e) => { activeCoIdx_set(Number(e.target.value)); startData(); render(); };
    $('out').onclick = async () => { if (!confirm('로그아웃할까요?')) return; stopData(); await doLogout(); go('login'); };
    $('look').onclick = () => { kind = null; go('lookup'); };
    app.querySelectorAll('[data-kind]').forEach((b) => { b.onclick = () => begin(b.dataset.kind); });
  }
  // 회사 바꾸기는 이 휴대폰 화면에서만 (iERP PC 화면의 선택은 건드리지 않는다)
  function activeCoIdx_set(i) { activeCoIdx = i; try { sessionStorage.setItem('ierp_scan_co', curCompanyId()); } catch (e) { /* 무시 */ } }

  function begin(k) {
    kind = k;
    ignored = new Set();
    ses = readSes(k);
    if (ses && alreadySent(ses.draftId)) { ses = null; saveSes(); }
    Camera.wanted = !!ses;
    go(ses ? 'work' : 'partner');
  }

  // ── 거래처 고르기 ─────────────────────────────────────────
  function renderPartnerScreen() {
    app.innerHTML = head(KIND[kind].label + ' — ' + KIND[kind].partner, true)
      + `<input class="search" id="pq" placeholder="${KIND[kind].partner} 이름 찾기" autocomplete="off"><div class="list" id="plist"></div>`;
    $('pq').oninput = renderPartners;
    renderPartners();
  }
  function renderPartners() {
    const box = $('plist'); if (!box) return;
    const q = LabelParser.norm($('pq').value);
    const cs = rows('customers');
    let list, title;
    if (q) { title = '찾은 곳'; list = cs.filter((c) => LabelParser.norm(c.name).includes(q)).slice(0, 30); }
    else {
      title = '최근 거래한 곳';
      const src = kind === 'sale' ? rows('sales').map((r) => [r.buyerId, r.date]) : rows('purchases').map((r) => [r.vendorId, r.date]);
      const last = new Map();
      src.forEach(([id, d]) => { if (id && String(d || '') > (last.get(id) || '')) last.set(id, String(d)); });
      list = cs.filter((c) => last.has(c.id)).sort((a, b) => last.get(b.id).localeCompare(last.get(a.id))).slice(0, 8);
      if (!list.length) { title = '거래처'; list = cs.slice(0, 20); }
    }
    const typed = $('pq').value.trim();
    box.innerHTML = `<h2>${title}</h2>` + list.map((c) => `<button data-id="${esc(c.id)}">${esc(c.name)}</button>`).join('')
      + (typed && !list.some((c) => c.name === typed) ? `<button class="alt" id="pfree">목록에 없음 — 「${esc(typed)}」 이름으로 진행</button>` : '');
    box.querySelectorAll('[data-id]').forEach((b) => { b.onclick = () => { const c = cs.find((x) => x.id === b.dataset.id); pickPartner(c.id, c.name); }; });
    if ($('pfree')) $('pfree').onclick = () => pickPartner('', typed.slice(0, 80));
  }
  function pickPartner(id, name) {
    ses = { ...(ses || { draftId: genId(), lines: [] }), partnerId: id, partnerName: name };
    saveSes();
    Camera.wanted = true;
    go('work');
  }

  // ── 찍기 화면 ─────────────────────────────────────────────
  const cameraHtml = () => `<div class="cam" id="cam"><video id="video" playsinline muted></video><div class="aim"></div><p id="camMsg"></p>
      <div class="cambtns"><button id="camBtn">카메라 켜기</button><button id="torch" hidden>불 켜기</button></div></div>
      <form class="typed" id="tf"><input id="ti" placeholder="${kind ? '바코드 리더 · 형명 · 시리얼 입력' : '형명 · 시리얼 입력'}" autocomplete="off" autocapitalize="characters" enterkeyhint="done"><button>확인</button></form>`;
  function bindCamera() {
    $('camBtn').onclick = () => (Camera.on() ? Camera.stop() : Camera.start());
    $('torch').onclick = () => Camera.torch();
    $('tf').onsubmit = (e) => { e.preventDefault(); const v = $('ti').value; $('ti').value = ''; if (v.trim()) onCode(v, 'typed'); };
  }

  function renderWork() {
    app.innerHTML = head(KIND[kind].label, true)
      + `<button class="partner" id="chg"><span>${KIND[kind].partner}</span><b>${esc(ses.partnerName)}</b><i>바꾸기</i></button>`
      + cameraHtml()
      + `<div id="lines"></div><button class="alt wide" id="find">라벨 없이 품목 찾아 넣기</button><div class="foot"><button class="big primary" id="done"></button><button class="quit" id="quit">이 목록 버리기</button></div>`;
    bindCamera();
    $('chg').onclick = () => go('partner');
    $('find').onclick = () => openPicker({ title: '품목 찾기', onPick: (p) => add(p, null) });
    $('done').onclick = finish;
    $('quit').onclick = () => { if (ses.lines.length && !confirm(`찍은 ${total(ses)}개를 버릴까요?\n재고에는 아무것도 들어가지 않습니다.`)) return; ses = null; saveSes(); go('home'); };
    renderLines();
    if (Camera.wanted) Camera.start();
  }

  function renderLines() {
    const box = $('lines'); if (!box || !ses) return;
    const st = stockMap();
    box.innerHTML = ses.lines.length ? ses.lines.map((l, i) => {
      const p = product(l.productId), s = st.get(l.productId);
      const now = s ? s.current : 0, after = kind === 'sale' ? now - l.qty : now + l.qty;
      return `<div class="line${after < 0 ? ' short' : ''}" data-i="${i}">
        <div class="nm"><b>${esc(p ? p.name : pname(p))}</b>${p && p.spec ? `<span>${esc(p.spec)}</span>` : ''}</div>
        <div class="qty"><button data-a="minus" aria-label="하나 빼기">−</button><input inputmode="numeric" value="${l.qty}" data-a="qty" aria-label="수량"><button data-a="plus" aria-label="하나 더하기">＋</button></div>
        <div class="sub">재고 ${fmtNum(now)} → <b>${fmtNum(after)}</b>${after < 0 ? ' 재고 부족' : ''}${l.serials.length ? ` · 시리얼 ${l.serials.length}개` : ''}
          <span class="acts">${l.key ? '<button data-a="remap">품목이 다름</button>' : ''}<button data-a="del">삭제</button></span></div></div>`;
    }).join('') : `<p class="empty">라벨의 바코드나 QR 을 찍으면 여기에 쌓입니다.</p>`;
    box.querySelectorAll('.line').forEach((el) => {
      const i = Number(el.dataset.i);
      el.querySelectorAll('button').forEach((b) => { b.onclick = () => lineAct(i, b.dataset.a); });
      el.querySelector('input').onchange = (e) => setQty(i, Math.floor(rawNum(e.target.value)));
    });
    const d = $('done');
    d.textContent = ses.lines.length ? `${KIND[kind].label} 마침 (${total(ses)}개)` : `${KIND[kind].label} 마침`;
    d.disabled = !ses.lines.length || sending;
  }

  function setQty(i, q) {
    const l = ses.lines[i]; if (!l) return;
    if (!(q > 0)) { lineAct(i, 'del'); return; }
    if (q < l.serials.length) {
      const drop = l.serials.slice(q);
      if (!confirm(`마지막에 찍은 시리얼 ${drop.length}개를 뺄까요?\n${drop.join('\n')}`)) { renderLines(); return; }
      l.serials = l.serials.slice(0, q);
    }
    l.qty = Math.min(q, 99999);
    saveSes(); renderLines();
  }
  function lineAct(i, a) {
    const l = ses.lines[i]; if (!l) return;
    if (a === 'plus') setQty(i, l.qty + 1);
    else if (a === 'minus') setQty(i, l.qty - 1);
    else if (a === 'del') { if (confirm(`${pname(product(l.productId))} ${l.qty}개를 목록에서 뺄까요?`)) { ses.lines.splice(i, 1); saveSes(); } renderLines(); }
    else if (a === 'remap') {
      openPicker({ title: '맞는 품목 고르기', note: `이 라벨은 앞으로 고른 품목으로 잡힙니다.`, onPick: async (p) => {
        ses.lines.splice(i, 1);
        const same = ses.lines.find((x) => x.productId === p.id);
        if (same) { same.qty += l.qty; same.serials = same.serials.concat(l.serials); same.key = same.key || l.key; } else ses.lines.splice(i, 0, { ...l, productId: p.id });
        saveSes(); renderLines();
        await link(l.key, p.id);
      } });
    }
  }

  // ── 읽은 글자 처리 ────────────────────────────────────────
  let lastAdd = { at: 0, productId: '', raw: '' };
  /** @param {'camera'|'reader'|'typed'} from */
  function onCode(text, from) {
    if (sheetOpen() || sending) return;
    const label = LabelParser.parse(text);
    if (!label) return;
    if (screen === 'lookup') { lookup(label); return; }
    if (screen !== 'work' || !loaded()) return;
    if (from === 'camera' && ignored.has(label.raw)) return;
    const { product: p, suggest } = LabelParser.match(label, rows('products'), labelMap());
    if (p) {
      // 한 라벨에 QR 과 바코드가 같이 있으면 둘 다 읽힌다 — 방금 넣은 품목의 다른 코드는 세지 않는다
      if (from === 'camera' && lastAdd.productId === p.id && lastAdd.raw !== label.raw && Date.now() - lastAdd.at < 2500 && !label.serial) return;
      add(p, label);
      return;
    }
    beep(false);
    if (from === 'typed') { openPicker({ title: '품목 고르기', q: suggest.length ? '' : text.trim(), suggest, label, onPick: (x) => learn(label, x, from) }); return; }
    openPicker({ title: '처음 보는 라벨입니다', note: '어느 품목인지 한 번만 골라 주세요. 다음부터는 자동으로 잡힙니다.', suggest, label, canIgnore: true, onPick: (x) => learn(label, x, from) });
  }
  function learn(label, p, from) {
    add(p, label);
    // 손으로 친 짧은 말("MR")까지 라벨로 외우면 다음에 엉뚱한 품목이 잡힌다 — 바코드 모양일 때만 외운다
    if (from === 'camera' || from === 'reader' || label.serial || /^(GC|GTIN):|^\d{8,14}$/.test(label.key)) link(label.key, p.id);
  }
  async function link(key, productId) {
    try { await setDoc(coPath('labelMap'), mapKey(key), { key, productId }); }
    catch (e) { toast('라벨 연결을 저장하지 못했습니다 — 다음에 다시 물어봅니다', 'bad'); }
  }

  /** 품목 하나를 목록에 더한다. label 이 null 이면 손으로 고른 것. */
  function add(p, label) {
    const serial = label ? label.serial : '';
    if (serial) {
      const dup = ses.lines.some((l) => l.serials.includes(serial) && l.productId === p.id);
      if (dup) { beep(false); toast(`이미 찍은 물건입니다 (${serial})`, 'warn'); return; }
      const last = history(serial).filter((m) => m.productId === p.id)[0];
      if (last && last.kind === kind) {
        beep(false);
        if (!confirm(`이 시리얼은 ${last.date} 에 이미 ${KIND[kind].label}됐습니다 (${last.partnerName}).\n그래도 넣을까요?\n${serial}`)) return;
      }
    }
    let l = ses.lines.find((x) => x.productId === p.id);
    if (!l) { l = { key: '', productId: p.id, qty: 0, serials: [] }; ses.lines.unshift(l); }
    if (label && !l.key) l.key = label.key;
    l.qty += 1;
    if (serial) l.serials.push(serial);
    lastAdd = { at: Date.now(), productId: p.id, raw: label ? label.raw : '' };
    saveSes(); renderLines(); beep(true);
    toast(`${pname(p)} — ${l.qty}개`);
  }

  /** 시리얼 이력, 새것부터 */
  function history(serial) {
    const ms = (m) => (m.createdAt && m.createdAt.toMillis ? m.createdAt.toMillis() : Infinity);
    return rows('serialMoves').filter((m) => m.serial === serial).sort((a, b) => ms(b) - ms(a));
  }

  // ── 마침 ──────────────────────────────────────────────────
  async function finish() {
    if (sending || !ses.lines.length) return;
    if (ses.lines.some((l) => !product(l.productId))) { toast('지워진 품목이 있습니다. 그 줄을 빼 주세요', 'bad'); return; }
    if (navigator.onLine === false) { toast('인터넷이 끊겨 있습니다. 목록은 저장돼 있으니 연결된 뒤 다시 눌러 주세요', 'bad'); return; }
    const st = stockMap();
    const short = kind === 'sale' ? ses.lines.filter((l) => (st.get(l.productId)?.current || 0) < l.qty) : [];
    const msg = `${KIND[kind].partner}: ${ses.partnerName}\n${ses.lines.length}가지 ${total(ses)}개를 ${KIND[kind].label}할까요?`
      + (short.length ? `\n\n재고보다 많이 나갑니다:\n${short.map((l) => `· ${pname(product(l.productId))} (재고 ${st.get(l.productId)?.current || 0}, 출고 ${l.qty})`).join('\n')}` : '');
    if (!confirm(msg)) return;

    const by = Perm.whoName(), date = todayStr(), stamp = firebase.firestore.FieldValue.serverTimestamp();
    const items = ses.lines.slice().reverse().map((l) => {
      const p = product(l.productId);
      return { item: p.name, spec: p.spec || '', qty: l.qty, unitPrice: -1, productId: p.id, priceFrom: 'auto', serials: l.serials };
    });
    const id = ses.draftId;
    const ops = [{ type: 'set', path: coPath('aiDrafts'), id, data: {
      kind, date, partnerId: ses.partnerId, partnerName: ses.partnerName, items, memo: '', said: '', source: 'scan', by, createdAt: stamp } }];
    let n = 0;
    items.forEach((it) => it.serials.forEach((serial) => ops.push({ type: 'set', path: coPath('serialMoves'), id: `${id}_${n++}`, data: {
      serial, kind, date, partnerName: ses.partnerName, productId: it.productId, item: it.item, spec: it.spec, draftId: id, by, createdAt: stamp } })));

    sending = true; Camera.stop();
    const b = $('done'); b.disabled = true; b.textContent = '보내는 중…';
    const slow = setTimeout(() => { b.textContent = '보내는 중… (인터넷이 느립니다. 화면을 끄지 마세요)'; }, 5000);
    try {
      await batchWrite(ops);
      const cnt = total(ses), label = KIND[kind].label;
      AuditLog.add({ kind: '스캔' + label, action: '등록', party: ses.partnerName, date, lines: items.length });
      ses = null; saveSes(); sending = false;
      go('home');
      beep(true); toast(`${label} ${cnt}개 완료 — 재고에 반영했습니다`);
    } catch (e) {
      console.error('[입출고 저장 실패]', e);
      sending = false; renderLines(); beep(false);
      toast('저장하지 못했습니다. 목록은 그대로 있습니다: ' + e.message, 'bad');
    } finally { clearTimeout(slow); }
  }

  // ── 조회 ──────────────────────────────────────────────────
  let found = null; // { text, label }
  function renderLookupScreen() {
    found = null;
    app.innerHTML = head('조회', true) + cameraHtml() + '<div id="res"></div>';
    bindCamera();
    renderLookup();
  }
  function lookup(label) { found = label; beep(true); renderLookup(); }
  function renderLookup() {
    const box = $('res'); if (!box) return;
    if (!found) { box.innerHTML = '<p class="empty">라벨을 찍거나 형명·시리얼을 입력하세요.</p>'; return; }
    const st = stockMap();
    const q = LabelParser.norm(found.raw);
    const sn = found.serial || rows('serialMoves').map((m) => m.serial).find((s) => LabelParser.norm(s) === q) || '';
    const hist = sn ? history(sn) : [];
    const m = LabelParser.match(found, rows('products'), labelMap());
    let ps = m.product ? [m.product] : [];
    if (!ps.length && hist.length) ps = [product(hist[0].productId)].filter(Boolean);
    if (!ps.length) ps = m.suggest.length ? m.suggest : findProducts(found.raw);
    box.innerHTML = (sn ? `<h2>시리얼 ${esc(sn)}</h2>` + (hist.length ? hist.map((h) => `<div class="hist ${KIND[h.kind] ? KIND[h.kind].cls : ''}"><b>${KIND[h.kind] ? KIND[h.kind].label : ''}</b> ${esc(h.date)} · ${esc(h.partnerName)}<span>${esc(h.item)} ${esc(h.spec || '')}${h.by ? ' · ' + esc(h.by) : ''}</span></div>`).join('') : '<p class="note">스캔 기록이 없는 시리얼입니다.</p>') : '')
      + '<h2>재고</h2>' + (ps.length ? ps.map((p) => { const s = st.get(p.id); return `<div class="stk"><div class="nm"><b>${esc(p.name)}</b>${p.spec ? `<span>${esc(p.spec)}</span>` : ''}</div><strong class="${s.current <= 0 ? 'zero' : ''}">${fmtNum(s.current)}<small>${esc(p.unit || '개')}</small></strong></div>`; }).join('') : '<p class="note">맞는 품목이 없습니다.</p>');
  }
  function findProducts(text) {
    const t = String(text).split(/\s+/).map(LabelParser.norm).filter(Boolean);
    if (!t.length) return [];
    return rows('products').filter((p) => { const h = LabelParser.norm([p.code, p.name, p.spec, p.alias].join(' ')); return t.every((x) => h.includes(x)); })
      .sort((a, b) => pname(a).localeCompare(pname(b))).slice(0, 40);
  }

  // ── 품목 고르기 창 ────────────────────────────────────────
  const sheetOpen = () => !!$('sheet');
  function closeSheet() { const s = $('sheet'); if (s) s.remove(); }
  function openPicker({ title, note, q, suggest, label, canIgnore, onPick }) {
    closeSheet();
    const s = document.createElement('div');
    s.id = 'sheet';
    s.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(title)}"><div class="shead"><h2>${esc(title)}</h2><button id="sx">닫기</button></div>
      ${note ? `<p class="note">${esc(note)}</p>` : ''}${label ? `<p class="raw">${esc(label.raw)}</p>` : ''}
      <input class="search" id="sq" placeholder="품목 이름·형명 찾기" autocomplete="off" value="${esc(q || '')}">
      <div class="list" id="sl"></div>
      <div class="sbtns"><button class="alt" id="snew">새 품목 등록</button>${canIgnore ? '<button class="alt" id="sig">이 코드는 무시</button>' : ''}</div></div>`;
    document.body.appendChild(s);
    const pick = (p) => { closeSheet(); onPick(p); };
    const draw = () => {
      const v = $('sq').value;
      const list = v.trim() ? findProducts(v) : (suggest && suggest.length ? suggest : []);
      $('sl').innerHTML = (!v.trim() && list.length ? '<h2>혹시 이것인가요?</h2>' : '')
        + (list.length ? list.map((p) => `<button data-id="${esc(p.id)}">${esc(p.name)}<span>${esc(p.spec || '')}</span></button>`).join('') : `<p class="empty">${v.trim() ? '맞는 품목이 없습니다. 「새 품목 등록」을 누르세요.' : '품목 이름이나 형명을 입력하세요.'}</p>`);
      $('sl').querySelectorAll('[data-id]').forEach((b) => { b.onclick = () => pick(product(b.dataset.id)); });
    };
    $('sq').oninput = draw; draw();
    $('sx').onclick = closeSheet;
    if ($('sig')) $('sig').onclick = () => { ignored.add(label.raw); closeSheet(); };
    $('snew').onclick = () => {
      $('snew').parentElement.outerHTML = `<form id="nf"><label>품목명<input id="nn" required value=""></label><label>규격·형명<input id="ns" value="${esc($('sq').value.trim())}"></label><button class="big primary">등록하고 넣기</button></form>`;
      $('nn').focus();
      $('nf').onsubmit = async (e) => {
        e.preventDefault();
        const name = $('nn').value.trim(), spec = $('ns').value.trim();
        if (!name) return;
        const same = rows('products').find((p) => p.name === name && (p.spec || '') === spec);
        if (same) { pick(same); return; }
        const btn = e.target.querySelector('button'); btn.disabled = true;
        const doc = { code: '', name, spec, maker: '', price: 0, unit: '', initStock: 0, safeStock: 0, memo: '' };
        try {
          const ref = await addDoc(coPath('products'), doc);
          if (!product(ref.id)) data.products = [{ id: ref.id, ...doc }, ...rows('products')];
          pick(product(ref.id));
        } catch (err) { btn.disabled = false; toast('품목을 등록하지 못했습니다: ' + err.message, 'bad'); }
      };
    };
  }

  // ── 카메라 ────────────────────────────────────────────────
  const Camera = (() => {
    let stream = null, timer = null, run = 0, light = false;
    let seen = new Map();   // 글자 → 마지막으로 보인 때 (화면에 계속 보이는 동안은 한 번만 센다)
    let cand = { text: '', n: 0 };
    const canvas = document.createElement('canvas');
    const GONE_MS = 1500;
    const LINEAR = /^(Code|EAN|UPC|ITF)/;
    ZXingWASM.prepareZXingModule({ overrides: { locateFile: (p, pre) => (p.endsWith('.wasm') ? 'vendor/zxing_reader.wasm' : pre + p) } });

    async function start() {
      if (stream) return;
      const me = ++run;
      api.wanted = true;
      const msg = (t) => { if ($('camMsg')) $('camMsg').textContent = t; };
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { msg('이 브라우저에서는 카메라를 쓸 수 없습니다. 아래 칸에 입력해 주세요.'); return; }
      msg('카메라를 켜는 중…');
      let s;
      try {
        s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch (e) {
        api.wanted = false;
        msg(e.name === 'NotAllowedError' ? '카메라가 막혀 있습니다. 휴대폰 설정에서 이 사이트의 카메라를 허용해 주세요.' : '카메라를 켜지 못했습니다. 아래 칸에 입력해 주세요.');
        return;
      }
      if (me !== run || !$('video')) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s; seen = new Map(); cand = { text: '', n: 0 }; light = false;
      const v = $('video');
      v.srcObject = s;
      try { await v.play(); } catch (e) { /* 자동 재생이 늦어도 아래 루프가 기다린다 */ }
      if (me !== run) return;
      const track = s.getVideoTracks()[0];
      const cap = track.getCapabilities ? track.getCapabilities() : {};
      if ((cap.focusMode || []).includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      $('cam').classList.add('on'); $('camBtn').textContent = '카메라 끄기'; $('torch').hidden = !cap.torch; $('torch').textContent = '불 켜기';
      msg('');
      loop(me);
    }
    function stop() {
      run++; clearTimeout(timer); api.wanted = false;
      if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
      if ($('cam')) { $('cam').classList.remove('on'); $('camBtn').textContent = '카메라 켜기'; $('torch').hidden = true; $('video').srcObject = null; $('camMsg').textContent = ''; }
    }
    async function torch() {
      light = !light;
      try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: light }] }); $('torch').textContent = light ? '불 끄기' : '불 켜기'; } catch (e) { light = !light; }
    }
    async function loop(me) {
      if (me !== run) return;
      try { await tick(me); } catch (e) { console.error('[인식 오류]', e); }
      if (me === run) timer = setTimeout(() => loop(me), 80);
    }
    async function tick(me) {
      const v = $('video');
      if (!v || !v.videoWidth || sheetOpen()) return;
      // 화면에 보이는 네모(aim) 안만 읽는다 — 옆 상자의 라벨이 섞이지 않게
      const cw = v.clientWidth, ch = v.clientHeight, k = Math.max(cw / v.videoWidth, ch / v.videoHeight);
      const w = Math.min(v.videoWidth, (cw * 0.88) / k), h = Math.min(v.videoHeight, (ch * 0.76) / k);
      canvas.width = Math.round(w); canvas.height = Math.round(h);
      const g = canvas.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, (v.videoWidth - w) / 2, (v.videoHeight - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
      const res = await ZXingWASM.readBarcodes(g.getImageData(0, 0, canvas.width, canvas.height), { formats: FORMATS, tryHarder: true, maxNumberOfSymbols: 6, textMode: 'Plain' });
      if (me !== run || sheetOpen()) return;
      take(res.filter((r) => r.isValid !== false && r.text));
    }
    function take(res) {
      const now = Date.now();
      const fresh = res.filter((r) => { const t = seen.get(r.text); return t === undefined || now - t > GONE_MS; });
      res.forEach((r) => { if (!fresh.includes(r)) seen.set(r.text, now); });
      if (!fresh.length) return;
      const mid = (r) => { const p = r.position, x = (p.topLeft.x + p.bottomRight.x) / 2 - canvas.width / 2, y = (p.topLeft.y + p.bottomRight.y) / 2 - canvas.height / 2; return x * x + y * y; };
      // QR 이 있으면 QR 먼저(시리얼이 들어 있다), 같은 종류면 가운데에 가까운 것
      fresh.sort((a, b) => LINEAR.test(a.format) - LINEAR.test(b.format) || mid(a) - mid(b));
      const r = fresh[0];
      if (LINEAR.test(r.format)) { // 줄 바코드는 잘못 읽힐 수 있어 두 번 연달아 같아야 받는다
        cand = cand.text === r.text ? { text: r.text, n: cand.n + 1 } : { text: r.text, n: 1 };
        if (cand.n < 2) return;
      }
      cand = { text: '', n: 0 };
      seen.set(r.text, now);
      onCode(r.text, 'camera');
    }
    const api = { start, stop, torch, on: () => !!stream, wanted: false, take };
    return api;
  })();
  // 화면을 끄거나 다른 앱으로 가면 카메라를 놓고, 돌아오면 다시 켠다
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { const w = Camera.on(); Camera.stop(); Camera.wanted = w; }
    else if (Camera.wanted && (screen === 'work' || screen === 'lookup')) Camera.start();
  });

  // ── 블루투스 바코드 리더 ──────────────────────────────────
  // 리더는 키보드처럼 글자를 빠르게 치고 Enter 를 누른다. 입력 칸을 누르지 않아도 받는다.
  // 한글 자판 상태여도 읽히도록 글쇠 위치(e.code)로 글자를 되돌린다.
  let buf = '', bufAt = 0;
  const CODE_CH = { Minus: '-_', Equal: '=+', Slash: '/?', Period: '.>', Comma: ',<', Semicolon: ';:', Space: '  ' };
  function keyChar(e) {
    if (e.key.length === 1 && e.key.charCodeAt(0) < 128) return e.key;
    if (/^Key[A-Z]$/.test(e.code)) return e.shiftKey ? e.code[3] : e.code[3].toLowerCase();
    if (/^Digit\d$/.test(e.code)) return e.code[5];
    return CODE_CH[e.code] ? CODE_CH[e.code][e.shiftKey ? 1 : 0] : '';
  }
  document.addEventListener('keydown', (e) => {
    if ((screen !== 'work' && screen !== 'lookup') || sheetOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; // 입력 칸에서는 칸이 직접 받는다
    if (Date.now() - bufAt > 300) buf = '';
    bufAt = Date.now();
    if (e.key === 'Enter' || e.key === 'Tab') { if (buf.length >= 4) { e.preventDefault(); const t = buf; buf = ''; onCode(t, 'reader'); } buf = ''; return; }
    const c = keyChar(e);
    if (c) { buf += c; e.preventDefault(); }
  });

  function boot() {
    initFirebaseDb(FIREBASE_CONFIG);
    initAuth();
    onAuthReady(() => {
      if (!getAuthState().currentUser) { go('login'); return; }
      try {
        const id = sessionStorage.getItem('ierp_scan_co');
        const i = getAuthState().companies.findIndex((c) => c.id === id);
        if (i >= 0) activeCoIdx = i;
      } catch (e) { /* 무시 */ }
      enter();
    });
  }
  boot();
  return { onCode, take: Camera.take };
})();
