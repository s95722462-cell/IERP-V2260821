// ══════════════════════════════════════════════════════════════
// service.js — 판매(서비스 운영)에 필요한 것들
// iERP 2.0 / 화면 모듈
//
//  1. 운영자 화면(설정 안): 고객 계정 만들기 · 만든 계정 목록 · 고객에게 보낼 안내문
//  2. 첫 로그인: 임시 비밀번호를 새 비밀번호로 바꾸고 이용 조건에 동의해야 쓸 수 있다
//  3. 이용 조건 · 개인정보 안내 (로그인 화면과 설정에서 열림)
//  4. 문의 창구 표시, 내 자료 엑셀로 한 번에 내려받기(해지할 때 가져갈 수 있게)
//
// 의존성: security.js, db.js, auth.js(getSvcState, saveSvcState), layout-shell.js,
//         customers/products/sales/purchase/quote/order(자료 내려받기), main.js(FIREBASE_CONFIG)
//
// 고객 계정은 "두 번째 Firebase 앱"으로 만든다 — 본 화면의 로그인(운영자)은 그대로 두고,
// 새 계정으로 잠깐 들어가 그 계정의 문서(users/{safeId})를 그 계정 자격으로 만든 뒤 바로 나온다.
// 그래서 보안 규칙은 그대로다: 누구든 자기 문서만 읽고 쓴다. 운영자도 고객 장부는 못 본다.
// 운영자가 가진 것은 "누구에게 계정을 만들어 줬는지" 목록(내 계정 문서의 svcCustomers)뿐이다.
// ══════════════════════════════════════════════════════════════

const ServiceModule = (() => {
  // 판매 조건 — 고치려면 여기와 termsHtml() 을 같이 본다
  const SELLER = { name: '(주)겐시스템', email: 'gst0210@hotmail.com', tel: '054-475-9600' };
  const PLAN = { fee: 30000, staffFee: 50000, staffIncluded: 5, freeDays: 30, keepDays: 30 };
  const TERMS_VERSION = '2026-12-24';
  const MIN_PW = 8;
  const el = (id) => document.getElementById(id);
  const won = (n) => Math.round(rawNum(n)).toLocaleString();


  // ── 비밀번호 보기(눈 모양) ────────────────────────────────
  const EYE_ON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.5 6.6C3.6 8.5 2 12 2 12s3.5 7 10 7c1.7 0 3.2-.4 4.5-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

  /** 비밀번호 칸 오른쪽에 눈 모양 단추를 붙인다. 누르면 글자가 보이고, 다시 누르면 가려진다. */
  function attachEye(input) {
    if (!input || input.dataset.eye) return;
    input.dataset.eye = '1';
    const wrap = document.createElement('span');
    wrap.className = 'pw-eye-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-eye';
    const paint = () => {
      const shown = input.type === 'text';
      btn.innerHTML = shown ? EYE_OFF : EYE_ON;
      btn.setAttribute('aria-label', shown ? '비밀번호 가리기' : '비밀번호 보기');
      btn.title = shown ? '비밀번호 가리기' : '비밀번호 보기';
      btn.setAttribute('aria-pressed', shown ? 'true' : 'false');
    };
    btn.addEventListener('click', () => { input.type = input.type === 'password' ? 'text' : 'password'; paint(); input.focus(); });
    paint();
    wrap.appendChild(btn);
  }
  /** 로그인·로그아웃 뒤에는 다시 가려 둔다 (남이 어깨 너머로 보지 않게). */
  function hidePasswords() {
    document.querySelectorAll('.pw-eye-wrap input').forEach((i) => {
      if (i.type === 'text') i.parentNode.querySelector('.pw-eye').click();
    });
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  // ── 설정 화면에 넣는 카드 ─────────────────────────────────

  function init() {
    const panel = el('panel-settings');
    if (panel) {
      const wrap = document.createElement('div');
      wrap.innerHTML = `
        <div class="card" style="margin-top:16px" id="sv-data-card">
          <div class="card-title">내 자료 한 번에 내려받기</div>
          <div style="font-size:12px;color:var(--text2);margin-bottom:10px">지금 회사의 거래처·품목·매출·매입·견적서·발주서를 엑셀 파일 하나(시트 6장)로 받습니다. 자료는 고객의 것이며, 언제든 받아 가실 수 있습니다.</div>
          <button id="sv-export-xlsx" style="width:auto">엑셀로 모두 내려받기</button>
        </div>

        <div class="card" style="margin-top:16px" id="sv-support-card">
          <div class="card-title">문의 · 이용 조건</div>
          <div style="font-size:13px;line-height:1.9">
            <div>문의: <b>${escapeHtml(SELLER.name)}</b> · <a href="mailto:${escapeHtml(SELLER.email)}">${escapeHtml(SELLER.email)}</a> · ${escapeHtml(SELLER.tel)} (평일 9시~18시)</div>
            <div id="sv-agreed" style="color:var(--text2);font-size:12px"></div>
          </div>
          <div class="btn-row" style="margin-top:8px">
            <a class="sv-guide-link" id="sv-open-guide" href="guide.html" target="_blank" rel="noopener">처음 쓰는 법 (안내서)</a>
            <button id="sv-open-terms" style="width:auto">이용 조건 보기</button>
            <button id="sv-open-privacy" style="width:auto">개인정보 안내 보기</button>
          </div>
        </div>

        <div class="card" style="margin-top:16px;display:none" id="sv-op-card">
          <div class="card-title">운영자 · 고객 계정 만들기</div>
          <div style="font-size:12px;color:var(--text2);margin-bottom:10px">고객에게 줄 아이디와 임시 비밀번호를 만듭니다. 고객은 처음 들어올 때 비밀번호를 바꾸고 이용 조건에 동의해야 쓸 수 있습니다. 운영자도 고객의 장부는 볼 수 없습니다.</div>
          <div class="form-grid">
            <div class="fg"><label>아이디 *</label><input id="sv-new-id" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="영문·숫자 권장"></div>
            <div class="fg"><label>회사명 *</label><input id="sv-new-co" autocomplete="off" placeholder="(주)○○"></div>
            <div class="fg" style="grid-column:span 2"><label>임시 비밀번호 *</label>
              <div style="display:flex;gap:6px"><input id="sv-new-pw" autocomplete="off" spellcheck="false" style="flex:1;min-width:0"><button type="button" id="sv-gen-pw" style="width:auto;white-space:nowrap">새로 뽑기</button></div>
            </div>
            <div class="fg"><label>월 요금 (부가세 별도)</label><input id="sv-new-fee" inputmode="numeric" value="${won(PLAN.fee)}"></div>
            <div class="fg"><label>직원 계정 수</label><select id="sv-new-staff"><option value="0">없음 (기본 3만 원)</option><option value="5">5명까지 (5만 원)</option><option value="10">10명까지</option></select></div>
            <div class="fg" style="grid-column:1/-1"><label>메모 (담당자·연락처 등, 운영자만 봄)</label><input id="sv-new-memo" autocomplete="off"></div>
          </div>
          <button class="ls-btn-primary" id="sv-create" style="width:auto;margin-top:10px">계정 만들기</button>
          <div id="sv-created" class="sv-created" style="display:none"></div>
          <div id="sv-cust-list" style="margin-top:14px"></div>
        </div>`;
      panel.appendChild(wrap);

      el('sv-export-xlsx').addEventListener('click', exportAllXlsx);
      el('sv-open-terms').addEventListener('click', () => openDoc('terms'));
      el('sv-open-privacy').addEventListener('click', () => openDoc('privacy'));
      el('sv-gen-pw').addEventListener('click', () => { el('sv-new-pw').value = genPassword(); });
      el('sv-create').addEventListener('click', onCreate);
      el('sv-cust-list').addEventListener('click', onListClick);
      el('sv-created').addEventListener('click', (e) => { if (e.target.closest('#sv-copy-note')) copyNote(); });
      bindCommaInput(el('sv-new-fee'));
      // 직원 수를 고르면 요금도 같이 바뀐다 (고쳐 쓸 수 있음)
      el('sv-new-staff').addEventListener('change', (e) => { el('sv-new-fee').value = won(e.target.value === '0' ? PLAN.fee : PLAN.staffFee); });
      el('sv-new-pw').value = genPassword();
    }

    attachEye(el('ls-login-pw'));
    attachEye(el('st-newpw'));

    // 로그인 화면 아래에 이용 조건·개인정보 안내 링크
    const foot = document.querySelector('.ls-login-foot');
    if (foot && !el('sv-login-links')) {
      const d = document.createElement('div');
      d.id = 'sv-login-links';
      d.className = 'ls-login-foot';
      d.innerHTML = `<a href="guide.html" target="_blank" rel="noopener">처음 쓰는 법</a> · <a href="#" data-doc="terms">이용 조건</a> · <a href="#" data-doc="privacy">개인정보 안내</a> · 문의 ${escapeHtml(SELLER.email)}`;
      foot.after(d);
      d.addEventListener('click', (e) => { const a = e.target.closest('a[data-doc]'); if (a) { e.preventDefault(); openDoc(a.getAttribute('data-doc')); } });
    }
  }

  /** 로그인 직후(main.js afterLoginSuccess)마다 불린다. */
  function onLogin() {
    hidePasswords();
    const st = getSvcState();
    const card = el('sv-op-card');
    if (card) card.style.display = st.operator ? '' : 'none';
    renderCustomers();
    renderAgreed();
    // 운영자 화면 켜기: 로그인한 채로 주소 끝에 ?operator=1 을 붙여 한 번 연다
    try {
      const q = new URLSearchParams(location.search);
      if (q.get('operator') === '1' && !st.operator
        && confirm('이 계정을 운영자(고객 계정을 만들어 주는 계정)로 켤까요?\n\n설정 화면 아래에 「운영자 · 고객 계정 만들기」가 생깁니다.')) {
        saveSvcState({ operator: true }).then(() => { el('sv-op-card').style.display = ''; renderCustomers(); },
          (e) => alert('저장하지 못했습니다: ' + e.message));
      }
    } catch (e) { /* 주소를 못 읽어도 로그인은 그대로 */ }
    // 요금제 바꾸기(직원 계정 켜기): 운영자가 알려 준 주소 ?staff=5 를 고객이 로그인한 채 한 번 연다
    try {
      const n = Number(new URLSearchParams(location.search).get('staff'));
      if ([5, 10].includes(n) && Perm.isOwner() && !st.operator && st.staffMax !== n
        && confirm(`직원 계정을 ${n}명까지 쓰는 요금제로 바꿀까요?\n\n월 요금이 달라집니다. ${SELLER.name} 과(와) 약속한 경우에만 눌러 주세요.`)) {
        saveSvcState({ staffMax: n }).then(() => StaffModule.onLogin(), (e) => alert('저장하지 못했습니다: ' + e.message));
      }
    } catch (e) { /* 주소를 못 읽어도 로그인은 그대로 */ }
    if (st.mustChangePw) openFirstLogin();
  }

  function renderAgreed() {
    const st = getSvcState();
    const box = el('sv-agreed');
    if (box) box.textContent = st.agreedAt ? `이용 조건에 동의한 날: ${String(st.agreedAt).slice(0, 10)}` : '';
  }

  // ── 운영자: 고객 계정 만들기 ──────────────────────────────

  /** 헷갈리는 글자(0 O 1 l I)를 뺀 10자 임시 비밀번호 */
  function genPassword() {
    const A = 'abcdefghjkmnpqrstuvwxyz', N = '23456789';
    const pick = (set, n) => Array.from(crypto.getRandomValues(new Uint32Array(n))).map((v) => set[v % set.length]).join('');
    return pick(A, 4) + '-' + pick(N, 4) + '-' + pick(A, 2);
  }

  let lastNote = '';

  async function onCreate() {
    const username = el('sv-new-id').value.trim();
    const company = el('sv-new-co').value.trim();
    const password = el('sv-new-pw').value.trim();
    const fee = rawNum(el('sv-new-fee').value);
    const memo = el('sv-new-memo').value.trim();
    const staffMax = rawNum(el('sv-new-staff').value);
    if (!username || !company || !password) { alert('아이디, 회사명, 임시 비밀번호는 필수입니다'); return; }
    if (/\s/.test(username)) { alert('아이디에는 빈칸을 넣을 수 없습니다'); return; }
    if (password.length < MIN_PW) { alert(`임시 비밀번호는 ${MIN_PW}자 이상이어야 합니다`); return; }
    const btn = el('sv-create');
    btn.disabled = true;
    try {
      await createAccount({ username, company, password, fee, staffMax });
      const st = getSvcState();
      const rec = { id: genId(), username, company, fee, staffMax, memo, createdAt: todayStr(), status: 'active' };
      await saveSvcState({ customers: [rec].concat(st.customers) });
      lastNote = noteText(rec, password);
      const box = el('sv-created');
      box.style.display = '';
      box.innerHTML = `<b>${escapeHtml(company)}</b> 계정을 만들었습니다. 아래 안내문을 고객에게 보내 주세요. 임시 비밀번호는 이 화면을 벗어나면 다시 볼 수 없습니다.
        <pre id="sv-note">${escapeHtml(lastNote)}</pre>
        <button type="button" id="sv-copy-note" style="width:auto">안내문 복사</button>`;
      ['sv-new-id', 'sv-new-co', 'sv-new-memo'].forEach((id) => { el(id).value = ''; });
      el('sv-new-pw').value = genPassword();
      el('sv-new-staff').value = '0'; el('sv-new-fee').value = won(PLAN.fee);
      renderCustomers();
    } catch (e) {
      alert(e.message || String(e));
    } finally {
      btn.disabled = false;
    }
  }

  /** 두 번째 Firebase 앱으로 새 계정을 만들고, 그 계정 자격으로 계정 문서를 만든 뒤 나온다. */
  async function createAccount({ username, company, password, fee, staffMax }) {
    const safeId = computeSafeId(username);
    const email = authEmailOf(safeId).toLowerCase();
    const app = firebase.initializeApp(FIREBASE_CONFIG, 'svc-create-' + Date.now());
    try {
      const auth = app.auth();
      await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
      try {
        await auth.createUserWithEmailAndPassword(email, password);
      } catch (err) {
        if (err.code === 'auth/email-already-in-use') throw new Error('이미 사용 중인 아이디입니다');
        if (err.code === 'auth/weak-password') throw new Error('임시 비밀번호가 너무 약합니다');
        throw new Error('계정을 만들지 못했습니다: ' + (err.message || err.code));
      }
      const fdb = app.firestore();
      const companyData = { id: genId(), company, ...defaultCompanyFields() };
      await fdb.collection('users').doc(safeId).set({
        displayId: username, companies: [companyData], activeCoIdx: 0, createdAt: new Date().toISOString(),
        mustChangePw: true, svcBy: SELLER.name, svcFee: fee, staffMax: staffMax || 0
      });
      await fdb.collection('emailIndex').doc(email).set({ safeId });
      await auth.signOut();
    } finally {
      try { await app.delete(); } catch (e) { /* 이미 지워졌으면 그만 */ }
    }
  }

  function noteText(rec, password) {
    const url = location.origin + location.pathname;
    return [
      `[iERP 이용 안내] ${rec.company} 귀중`,
      '',
      `접속 주소: ${url}`,
      `아이디: ${rec.username}`,
      `임시 비밀번호: ${password}`,
      '',
      '처음 들어가시면 새 비밀번호를 정하고 이용 조건에 동의하신 뒤 쓰실 수 있습니다.',
      `처음 쓰는 법: ${url.replace(/[^/]*$/, '')}guide.html`,
      `요금: 월 ${won(rec.fee)}원 (부가세 별도), 처음 ${PLAN.freeDays}일은 무료입니다.`,
      `문의: ${SELLER.name} ${SELLER.tel} / ${SELLER.email}`
    ].join('\n');
  }

  async function copyNote() {
    try { await navigator.clipboard.writeText(lastNote); if (window.showToast) showToast('안내문을 복사했습니다'); }
    catch (e) { alert('복사하지 못했습니다. 안내문을 끌어서 직접 복사해 주세요.'); }
  }

  function renderCustomers() {
    const box = el('sv-cust-list');
    if (!box) return;
    const list = getSvcState().customers;
    if (!list.length) { box.innerHTML = '<div style="font-size:12px;color:var(--text2)">아직 만든 고객 계정이 없습니다.</div>'; return; }
    const active = list.filter((c) => c.status !== 'stopped');
    box.innerHTML = `
      <div style="font-size:12.5px;margin-bottom:6px">고객 계정 <b>${list.length}</b>곳 · 쓰는 중 ${active.length}곳 · 월 요금 합계 <b>${won(active.reduce((s, c) => s + rawNum(c.fee), 0))}원</b> (부가세 별도)</div>
      <table class="sv-table"><thead><tr><th>회사</th><th>아이디</th><th>만든 날</th><th class="r">월 요금</th><th>직원</th><th>메모</th><th>상태</th><th></th></tr></thead><tbody>
      ${list.map((c) => `<tr>
        <td>${escapeHtml(c.company || '')}</td><td>${escapeHtml(c.username || '')}</td><td>${escapeHtml(c.createdAt || '')}</td>
        <td class="r">${won(c.fee)}</td><td>${rawNum(c.staffMax) ? rawNum(c.staffMax) + '명' : '—'}</td><td>${escapeHtml(c.memo || '')}</td>
        <td>${c.status === 'stopped' ? `<span class="badge">해지 ${escapeHtml(c.stoppedAt || '')}</span>` : '<span class="badge badge-blue">쓰는 중</span>'}</td>
        <td><button type="button" data-sv="${c.status === 'stopped' ? 'resume' : 'stop'}" data-id="${escapeHtml(c.id)}" style="width:auto">${c.status === 'stopped' ? '다시 쓰는 중으로' : '해지 표시'}</button></td>
      </tr>`).join('')}</tbody></table>
      <div style="font-size:12px;color:var(--text2);margin-top:6px">「해지 표시」는 이 목록의 표시만 바꿉니다. 고객 계정과 자료를 지우는 일은 Firebase 관리 화면에서 따로 해야 합니다.</div>`;
  }

  async function onListClick(e) {
    const b = e.target.closest('button[data-sv]');
    if (!b) return;
    const list = getSvcState().customers;
    const c = list.find((x) => x.id === b.getAttribute('data-id'));
    if (!c) return;
    if (b.getAttribute('data-sv') === 'stop') {
      if (!confirm(`${c.company} 을(를) 해지로 표시할까요?`)) return;
      c.status = 'stopped'; c.stoppedAt = todayStr();
    } else { c.status = 'active'; c.stoppedAt = ''; }
    try { await saveSvcState({ customers: list }); } catch (err) { alert('저장하지 못했습니다: ' + err.message); }
    renderCustomers();
  }

  // ── 첫 로그인: 비밀번호 바꾸기 + 이용 조건 동의 ───────────

  function openFirstLogin() {
    if (el('sv-first-bg')) return;
    document.body.insertAdjacentHTML('beforeend', `
      <div class="te-modal-bg sv-first-bg" id="sv-first-bg">
        <div class="te-modal sv-first" role="dialog" aria-modal="true" aria-labelledby="sv-first-title">
          <div class="te-modal-title" id="sv-first-title">처음 오셨습니다 — 비밀번호를 정해 주세요</div>
          <div style="font-size:13px;color:var(--text2);line-height:1.7;margin-bottom:12px">받으신 임시 비밀번호는 여기까지만 씁니다. 새 비밀번호는 본인만 아는 것으로 정해 주세요.</div>
          <form id="sv-first-form">
            <div class="fg"><label>새 비밀번호 (${MIN_PW}자 이상)</label><input id="sv-first-pw" type="password" autocomplete="new-password"></div>
            <div class="fg" style="margin-top:8px"><label>새 비밀번호 한 번 더</label><input id="sv-first-pw2" type="password" autocomplete="new-password"></div>
            <label class="ls-chk" style="margin-top:12px;align-items:flex-start"><input type="checkbox" id="sv-first-agree">
              <span><a href="#" id="sv-first-terms">이용 조건</a>과 <a href="#" id="sv-first-privacy">개인정보 안내</a>를 읽었고 동의합니다.</span></label>
            <div id="sv-first-err" class="ls-err" role="alert"></div>
            <div class="btn-row" style="margin-top:12px">
              <button class="ls-btn-primary" id="sv-first-save" type="submit" style="width:auto">시작하기</button>
              <button type="button" id="sv-first-logout" style="width:auto">로그아웃</button>
            </div>
          </form>
        </div>
      </div>`);
    el('sv-first-terms').addEventListener('click', (e) => { e.preventDefault(); openDoc('terms'); });
    el('sv-first-privacy').addEventListener('click', (e) => { e.preventDefault(); openDoc('privacy'); });
    el('sv-first-logout').addEventListener('click', () => { closeFirstLogin(); el('ls-logout-btn').click(); });
    el('sv-first-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = el('sv-first-err');
      const pw = el('sv-first-pw').value;
      err.textContent = '';
      if (pw.length < MIN_PW) { err.textContent = `비밀번호는 ${MIN_PW}자 이상이어야 합니다`; return; }
      if (pw !== el('sv-first-pw2').value) { err.textContent = '두 비밀번호가 서로 다릅니다'; return; }
      if (!el('sv-first-agree').checked) { err.textContent = '이용 조건과 개인정보 안내에 동의해 주세요'; return; }
      const btn = el('sv-first-save');
      btn.disabled = true;
      try {
        await firebase.auth().currentUser.updatePassword(pw);
        await saveSvcState({ mustChangePw: false, agreedAt: new Date().toISOString() + ' v' + TERMS_VERSION });
        closeFirstLogin();
        renderAgreed();
        if (window.showToast) showToast('비밀번호를 바꿨습니다. 이제 쓰실 수 있습니다');
      } catch (ex) {
        err.textContent = ex.code === 'auth/requires-recent-login'
          ? '시간이 지나 다시 로그인해야 합니다. 로그아웃한 뒤 임시 비밀번호로 다시 들어와 주세요.'
          : '바꾸지 못했습니다: ' + (ex.message || ex.code);
      } finally { btn.disabled = false; }
    });
    attachEye(el('sv-first-pw'));
    attachEye(el('sv-first-pw2'));
    setTimeout(() => el('sv-first-pw') && el('sv-first-pw').focus(), 50);
  }

  function closeFirstLogin() { const bg = el('sv-first-bg'); if (bg) bg.remove(); }

  // ── 이용 조건 · 개인정보 안내 ─────────────────────────────

  function termsHtml() {
    return `
      <h3>iERP 이용 조건</h3>
      <p class="sv-ver">시행일 ${TERMS_VERSION} · 제공자 ${escapeHtml(SELLER.name)}</p>
      <h4>1. 서비스</h4>
      <p>iERP 는 거래처·품목·매출·매입·재고·견적서·발주서를 인터넷으로 관리하는 프로그램입니다. 회계 장부 작성과 세금 신고를 대신하지 않습니다.</p>
      <h4>2. 요금</h4>
      <ul><li>기본은 월 ${won(PLAN.fee)}원(부가세 별도)이며, 회사 계정 하나 기준입니다. 계정을 만든 날부터 ${PLAN.freeDays}일은 무료입니다.</li>
      <li>직원 계정을 쓰는 요금제는 월 ${won(PLAN.staffFee)}원(부가세 별도)이며 직원 ${PLAN.staffIncluded}명까지 포함합니다. 그보다 많으면 1명당 월 5,000원입니다.</li>
      <li>요금은 매월 세금계산서를 발행해 청구합니다. 따로 정한 요금이 있으면 그 요금을 따릅니다.</li>
      <li>요금을 바꿀 때는 30일 전에 알려 드립니다.</li></ul>
      <h4>3. 자료의 주인</h4>
      <ul><li>고객이 넣은 자료는 고객의 것입니다. 설정의 「엑셀로 모두 내려받기」로 언제든 받아 가실 수 있습니다.</li>
      <li>제공자는 고객의 장부를 열어 보지 않습니다. 장애 해결을 위해 꼭 필요할 때는 먼저 고객의 동의를 받습니다.</li></ul>
      <h4>4. 백업과 장애</h4>
      <ul><li>자료는 하루 한 번 백업합니다. 사고가 나면 가장 최근 백업으로 되살리며, 마지막 백업 뒤에 넣은 자료는 되살리지 못할 수 있습니다.</li>
      <li>점검이나 장애로 서비스를 쓰지 못하는 시간이 생길 수 있습니다. 미리 알 수 있는 점검은 미리 알려 드립니다.</li>
      <li>인터넷이 끊기면 쓸 수 없습니다. 중요한 자료는 고객도 주기적으로 내려받아 두시기를 권합니다.</li></ul>
      <h4>5. 고객이 지킬 일</h4>
      <ul><li>아이디와 비밀번호는 고객이 관리합니다. 남에게 알려 주어 생긴 일은 고객의 책임입니다.</li>
      <li>넣은 자료가 맞는지는 고객이 확인합니다. 세금 신고 전에는 세무 대리인과 숫자를 맞춰 보시기 바랍니다.</li></ul>
      <h4>6. AI 연결(선택)</h4>
      <p>Claude 앱에 iERP 를 연결하면 말이나 글로 임시 전표를 만들 수 있습니다. 이 기능은 고객이 가진 Claude 계정으로 동작하며, AI 가 만든 것은 임시 전표일 뿐 고객이 확인해 저장해야 장부에 들어갑니다. AI 가 틀리게 만든 내용은 저장 전에 고객이 확인해야 합니다.</p>
      <h4>7. 해지</h4>
      <ul><li>언제든 해지할 수 있습니다. 문의 창구로 알려 주시면 그달 말까지 쓰시고 끝납니다.</li>
      <li>해지 뒤 ${PLAN.keepDays}일 동안 자료를 보관하고 그 뒤 지웁니다. 그 전에 자료를 내려받아 두십시오.</li>
      <li>요금이 2개월 넘게 밀리면 미리 알린 뒤 서비스를 멈출 수 있습니다.</li></ul>
      <h4>8. 책임의 범위</h4>
      <p>제공자는 서비스가 안정적으로 돌아가도록 힘씁니다. 다만 제공자의 고의나 큰 잘못이 아닌 장애로 생긴 손해에 대한 책임은, 고객이 최근 3개월 동안 낸 요금을 넘지 않습니다.</p>
      <h4>9. 문의</h4>
      <p>${escapeHtml(SELLER.name)} · ${escapeHtml(SELLER.email)} · ${escapeHtml(SELLER.tel)} (평일 9시~18시)</p>`;
  }

  function privacyHtml() {
    return `
      <h3>개인정보 안내</h3>
      <p class="sv-ver">시행일 ${TERMS_VERSION} · 제공자 ${escapeHtml(SELLER.name)}</p>
      <h4>1. 모으는 것</h4>
      <ul><li>계정: 아이디, 비밀번호(암호화되어 제공자도 볼 수 없음), 회사 정보(상호·사업자번호·대표자·주소·연락처)</li>
      <li>고객이 직접 넣는 자료: 거래처(상호·담당자·연락처·이메일 등), 품목, 매출·매입·견적·발주 내용</li>
      <li>이용 조건에 동의한 날짜</li></ul>
      <h4>2. 쓰는 곳</h4>
      <p>서비스 제공, 요금 청구, 문의 응대, 장애 복구에만 씁니다. 광고에 쓰거나 남에게 팔지 않습니다.</p>
      <h4>3. 보관하는 곳</h4>
      <ul><li>자료는 Google 의 클라우드(Firebase)에 저장됩니다. 계정마다 자기 자료만 읽고 쓸 수 있게 막혀 있습니다.</li>
      <li>백업 사본은 암호를 건 제공자의 서버에 보관하며, 일별 30일·월별 12개월 주기로 오래된 것부터 지웁니다.</li>
      <li>AI 연결을 쓰면, 고객이 말한 내용과 그에 맞는 거래처·품목 이름, 재고 수량이 고객의 Claude 계정으로 전달됩니다. 단가와 원가는 보내지 않습니다.</li></ul>
      <h4>4. 보관 기간</h4>
      <p>이용하는 동안 보관하고, 해지 뒤 ${PLAN.keepDays}일이 지나면 지웁니다. 백업 사본에 남은 것은 위 주기에 따라 차례로 지워집니다. 법에서 보관을 정한 자료(세금계산서 관련 등)는 고객이 직접 내려받아 보관하셔야 합니다.</p>
      <h4>5. 고객의 권리</h4>
      <p>자료를 내려받거나, 고치거나, 지워 달라고 언제든 요청할 수 있습니다. 거래처 담당자 같은 다른 사람의 정보를 넣을 때는 고객이 그 정보를 쓸 권한을 갖고 있어야 합니다.</p>
      <h4>6. 문의</h4>
      <p>${escapeHtml(SELLER.name)} · ${escapeHtml(SELLER.email)} · ${escapeHtml(SELLER.tel)}</p>`;
  }

  function openDoc(kind) {
    closeDoc();
    document.body.insertAdjacentHTML('beforeend', `
      <div class="te-modal-bg sv-doc-bg" id="sv-doc-bg">
        <div class="te-modal sv-doc" role="dialog" aria-modal="true">
          <div class="sv-doc-body" id="sv-doc-body">${kind === 'privacy' ? privacyHtml() : termsHtml()}</div>
          <div class="btn-row" style="margin-top:12px"><button class="ls-btn-primary" id="sv-doc-close" style="width:auto">닫기</button></div>
        </div>
      </div>`);
    el('sv-doc-close').addEventListener('click', closeDoc);
    el('sv-doc-bg').addEventListener('click', (e) => { if (e.target.id === 'sv-doc-bg') closeDoc(); });
  }
  function closeDoc() { const bg = el('sv-doc-bg'); if (bg) bg.remove(); }

  // ── 내 자료 엑셀로 모두 내려받기 ──────────────────────────

  function exportSheets() {
    const pick = (rows, map) => rows.map((r) => { const o = {}; Object.keys(map).forEach((k) => { o[k] = map[k](r); }); return o; });
    const s = (k) => (r) => r[k] ?? '';
    const lines = (docs, head, line) => docs.flatMap((d) => (d.items || []).map((it) => ({ ...head(d), ...line(it, d) })));
    return {
      '거래처': pick(CustomersModule.getCache(), { 회사명: s('name'), 사업자번호: s('bizno'), 대표자: s('ceo'), 업태: s('biztype'), 종목: s('bizitem'), 전화: s('tel'), 팩스: s('fax'), 이메일: s('email'), 주소: s('addr'), 메모: s('memo') }),
      '품목': pick(ProductsModule.getCache(), { 품목명: s('name'), 규격: s('spec'), 단위: s('unit'), 기준단가: s('price'), 초기재고: s('initStock'), 메모: s('memo') }),
      '매출': pick(SalesModule.getCache(), { 전표번호: s('docNo'), 날짜: s('date'), 거래처: s('buyer'), 품목명: s('item'), 규격: s('spec'), 수량: s('qty'), 단가: s('unitPrice'), 공급가액: s('subtotal'), 부가세: s('vat'), 합계: s('total'), 비고: s('memo') }),
      '매입': pick(PurchaseModule.getCache(), { 전표번호: s('docNo'), 날짜: s('date'), 공급업체: s('vendor'), 품목명: s('item'), 규격: s('spec'), 수량: s('qty'), 단가: s('unitPrice'), 공급가액: s('subtotal'), 부가세: s('vat'), 합계: s('total'), 비고: s('memo') }),
      '견적서': lines(typeof QuoteModule !== 'undefined' ? QuoteModule.getCache() : [],
        (d) => ({ 견적번호: d.docNo || '', 견적일: d.date || '', 거래처: d.buyer || '' }),
        (it) => ({ 품목명: it.item || '', 규격: it.spec || '', 수량: it.qty, 단가: it.unitPrice, 금액: rawNum(it.qty) * rawNum(it.unitPrice) })),
      '발주서': lines(typeof OrderModule !== 'undefined' ? OrderModule.getCache() : [],
        (d) => ({ 발주번호: d.docNo || '', 발주일: d.date || '', 종류: d.kind === 'overseas' ? '해외' : '국내', 통화: d.cur || 'KRW', 공급업체: d.vendor || '' }),
        (it) => ({ Brand: it.brand || '', 품목명: it.item || '', 규격: it.spec || '', 수량: it.qty, 단가: it.unitPrice, 금액: rawNum(it.qty) * rawNum(it.unitPrice), 입고수량: rawNum(it.received), 비고: it.note || '' }))
    };
  }

  function exportAllXlsx() {
    const { companies, activeCoIdx } = getAuthState();
    const co = (companies && companies[activeCoIdx]) || {};
    const sheets = exportSheets();
    const wb = XLSX.utils.book_new();
    Object.keys(sheets).forEach((name) => {
      const rows = sheets[name];
      XLSX.utils.book_append_sheet(wb, rows.length ? XLSX.utils.json_to_sheet(rows) : XLSX.utils.aoa_to_sheet([['자료 없음']]), name);
    });
    XLSX.writeFile(wb, `iERP_전체자료_${String(co.company || '').replace(/[\\/:*?"<>|]/g, '')}_${todayStr()}.xlsx`);
  }

  /** 로그아웃할 때: 열려 있던 창을 닫고 운영자 화면을 감춘다. */
  function clearData() {
    hidePasswords();
    closeFirstLogin();
    closeDoc();
    const card = el('sv-op-card');
    if (card) card.style.display = 'none';
    const box = el('sv-created');
    if (box) { box.style.display = 'none'; box.innerHTML = ''; }
    lastNote = '';
  }

  return { init, onLogin, clearData, openDoc, exportSheets, genPassword, PLAN, SELLER };
})();

window.ServiceModule = ServiceModule;
