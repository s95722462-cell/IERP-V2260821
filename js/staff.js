// ══════════════════════════════════════════════════════════════
// staff.js — 직원 계정 · 권한 · 수정 기록
// iERP 2.0 / 화면 모듈
//
//  Perm        : 지금 로그인한 사람이 무엇을 할 수 있는지 (다른 모듈이 물어본다)
//  AuditLog    : 누가 언제 무엇을 만들고·고치고·지웠는지 남긴다
//  StaffModule : 설정 화면의 「직원 관리」(대표만)와 「수정 기록」
//
// 자료가 놓이는 곳
//   users/{대표}/staff/{직원 이메일(소문자)}   직원 명단 — 대표만 쓰고, 보안 규칙이 이 문서를 본다
//       { username, name, role:'editor'|'viewer', hideCost, canDelete, active, createdAt }
//   users/{직원}                               직원의 계정 문서 { displayId, memberOf:대표 safeId, mustChangePw }
//   users/{대표}/companies/{회사}/logs/{id}     수정 기록 { at, by, byId, kind, action, docNo, party, total, lines, snap }
//
// 서버(보안 규칙)가 확실히 막는 것: 사용 중지된 직원의 접속, 보기 전용의 쓰기,
// 직원의 직원 명단·회사 정보·도장 변경, 직원의 수정 기록 고치기·지우기.
// 화면에서만 막는 것: 원가·이익 가리기, 삭제 허용 — 매출 전표에 원가가 같이 저장되고
// 전표 수정이 곧 줄 삭제·재작성이라 서버에서 가를 수 없다.
//
// 의존성: security.js, db.js, auth.js, layout-shell.js, service.js(계정 만들기 방식과 같음), main.js(FIREBASE_CONFIG)
// ══════════════════════════════════════════════════════════════

const Perm = (() => {
  const me = () => (typeof getAuthState === 'function' ? getAuthState().currentUser : null);
  const staff = () => { const u = me(); return u ? u.staff : null; };
  const isStaff = () => !!staff();
  const isOwner = () => !!me() && !staff();
  const isViewer = () => isStaff() && staff().role === 'viewer';
  const canWrite = () => !isViewer();
  const canDelete = () => isOwner() || (isStaff() && staff().role === 'editor' && staff().canDelete);
  /** 직원별로 켜고 끌 수 있는 메뉴 (설정은 늘 보이고, 데이터 가져오기는 대표만) */
  const MENUS = [['sales', '매출'], ['purchase', '매입'], ['quote', '견적서'], ['order', '발주서'], ['stock', '재고'],
    ['customers', '거래처'], ['products', '품목'], ['dashboard', '대시보드'], ['daily', '일별현황']];
  const COST_MENUS = ['purchase', 'order', 'dashboard', 'daily']; // 매입가·이익이 보이는 메뉴
  /** 직원 줄 하나가 볼 수 있는 메뉴 목록. menus 가 없던 옛 직원은 「원가·이익 가리기」로 판단한다. */
  function menusOf(s) {
    if (Array.isArray(s.menus)) return s.menus.filter((id) => MENUS.some(([m]) => m === id));
    return MENUS.map(([id]) => id).filter((id) => !(s.hideCost && COST_MENUS.includes(id)));
  }
  const hideValueOf = (s) => (Array.isArray(s.menus) ? s.hideValue === true : s.hideCost === true);
  /** 이 메뉴(화면)를 볼 수 있나 */
  function canSee(menuId) {
    if (!isStaff()) return true;
    if (menuId === 'settings') return true;
    if (menuId === 'dataimport') return false;
    return menusOf(staff()).includes(menuId);
  }
  /** 재고금액을 가리나 (이름은 옛 것 그대로 — stock.js 가 부른다) */
  const hideCost = () => isStaff() && hideValueOf(staff());
  /** 로그인하면 처음 열 화면: 볼 수 있는 첫 메뉴 */
  // 화면에 놓인 메뉴 순서(대시보드 → 일별현황 → 매출 …)대로 찾는다
  const firstMenu = () => ['dashboard', 'daily', 'sales', 'purchase', 'quote', 'order', 'stock', 'customers', 'products'].find(canSee) || 'settings';
  /** 수정 기록에 남길 이름 */
  const whoName = () => { const u = me(); return u ? ((u.staff && u.staff.name) || u.id) : ''; };

  /** 삭제 단추를 누른 자리에서 부른다. 못 지우는 계정이면 알려 주고 false. */
  function guardDelete() {
    if (canDelete()) return true;
    alert(isViewer() ? '보기 전용 계정이라 삭제할 수 없습니다' : '이 계정은 삭제 권한이 없습니다. 대표 계정에 요청해 주세요');
    return false;
  }

  /** 권한을 화면에 입힌다 — CSS(style.css 의 perm-*)가 단추·메뉴를 가린다. */
  function apply() {
    const b = document.body.classList;
    b.toggle('perm-staff', isStaff());
    b.toggle('perm-viewer', isViewer());
    b.toggle('perm-no-delete', !!me() && !canDelete());
    b.toggle('perm-hide-cost', hideCost());
    // 볼 수 없는 메뉴와, 그 화면으로 넘어가는 단추를 가린다
    const LINKS = { sales: ['[data-new="sale"]', '#qt-detail-sale', '#pr-quick-sale'], purchase: ['[data-new="purchase"]', '#po-detail-receive', '#pr-quick-purchase'],
      products: ['[data-new="product"]'] };
    const off = MENUS.map(([id]) => id).concat(['dataimport']).filter((id) => !canSee(id));
    const sel = off.flatMap((id) => [`.ls-menu-item[data-panel="${id}"]`, `[data-more="${id}"]`].concat(LINKS[id] || []));
    let st = document.getElementById('perm-style');
    if (!st) { st = document.createElement('style'); st.id = 'perm-style'; document.head.appendChild(st); }
    st.textContent = sel.length ? sel.join(',') + '{display:none !important}' : '';
    guardNavigate();
  }
  /** 메뉴가 안 보여도 단축키·다른 화면의 단추로 들어오는 길을 막는다 (한 번만 건다). */
  let navGuarded = false;
  function guardNavigate() {
    if (navGuarded || !window.LayoutShell) return;
    navGuarded = true;
    const go = LayoutShell.navigate;
    LayoutShell.navigate = (id) => {
      if (!canSee(id)) { if (window.showToast) showToast('이 계정으로는 볼 수 없는 화면입니다'); return; }
      return go(id);
    };
  }
  function clear() {
    ['perm-staff', 'perm-viewer', 'perm-no-delete', 'perm-hide-cost'].forEach((c) => document.body.classList.remove(c));
    const st = document.getElementById('perm-style');
    if (st) st.textContent = '';
  }

  return { isStaff, isOwner, isViewer, canWrite, canDelete, hideCost, canSee, firstMenu, menusOf, hideValueOf, MENUS, whoName, guardDelete, apply, clear };
})();
window.Perm = Perm;

const AuditLog = (() => {
  const MAX_SHOW = 300;
  const path = () => `users/${getAuthState().currentUser.safeId}/companies/${curCompanyId()}/logs`;
  const pad = (n) => String(n).padStart(2, '0');
  /** 'YYYY-MM-DD HH:MM' (이 PC 시각) */
  function fmtAt(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 전표에 같이 저장하는 "마지막으로 고친 사람·때" */
  function stamp() { return { uBy: Perm.whoName(), uAt: new Date().toISOString() }; }

  /** 지운 전표의 줄 내용 (기록에 남길 만큼만) */
  function snapRows(rows) {
    return (rows || []).slice(0, 50).map((r) => ({
      item: r.item || '', spec: r.spec || '', qty: rawNum(r.qty), unitPrice: rawNum(r.unitPrice), total: rawNum(r.total)
    }));
  }

  /**
   * 기록 한 줄을 남긴다. 기록을 못 남겨도 본 작업(저장·삭제)은 이미 끝난 것이므로 절대 예외를 던지지 않는다.
   * @param {{kind:string, action:string, docNo?:string, party?:string, date?:string, total?:number, cur?:string, lines?:number, snap?:object[]}} e
   */
  function add(e) {
    try {
      if (!Perm.canWrite() || !curCompanyId()) return;
      const u = getAuthState().currentUser;
      const doc = {
        at: new Date().toISOString(), by: Perm.whoName(), byId: u.id,
        kind: e.kind || '', action: e.action || '', docNo: e.docNo || '', party: e.party || '', date: e.date || '',
        total: Math.round(rawNum(e.total) * 100) / 100, cur: e.cur || '', lines: rawNum(e.lines)
      };
      if (e.snap && e.snap.length) doc.snap = e.snap;
      addDoc(path(), doc).catch((err) => console.error('[수정 기록 저장 실패]', err));
    } catch (err) { console.error('[수정 기록 저장 실패]', err); }
  }

  const lastText = (row) => (row && row.uBy && row.uAt ? `마지막 수정 ${row.uBy} · ${fmtAt(row.uAt)}` : '');
  /** 상세 화면 제목 옆에 넣는 조각 */
  function lastHtml(row) {
    const t = lastText(row);
    return t ? `<span class="al-last">${escapeHtml(t)}</span>` : '';
  }
  /** 입력 화면 제목(글자만 있는 칸) 뒤에 붙인다. 제목을 다시 쓰면 같이 사라진다. */
  function showLast(titleId, row) {
    const el = document.getElementById(titleId);
    const t = lastText(row);
    if (!el || !t) return;
    const s = document.createElement('span');
    s.className = 'al-last';
    s.textContent = t;
    el.appendChild(s);
  }

  /** 최근 기록을 새것부터 읽어 온다. */
  async function load() {
    const snap = await db.collection(path()).orderBy('at', 'desc').limit(MAX_SHOW).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  return { stamp, add, snapRows, lastHtml, showLast, load, fmtAt, MAX_SHOW };
})();
window.AuditLog = AuditLog;

const StaffModule = (() => {
  const MIN_PW = 8;
  const el = (id) => document.getElementById(id);
  const ROLE_LABEL = { editor: '담당자', viewer: '보기 전용' };
  let staffList = [];
  let lastNote = '';
  let logRows = [];

  const ownerId = () => getAuthState().currentUser.safeId;
  const staffPath = () => `users/${ownerId()}/staff`;
  /** 이 계정이 만들 수 있는 직원 수 — 운영자는 제한 없음, 고객은 요금제에 따라 */
  function staffMax() {
    const st = getSvcState();
    return st.operator ? 99 : rawNum(st.staffMax);
  }

  // 업무별 묶음 — 고른 뒤 체크를 고쳐도 된다
  const PRESETS = {
    all: { menus: Perm.MENUS.map(([id]) => id), hideValue: false },
    sales: { menus: ['sales', 'quote', 'stock', 'customers', 'products'], hideValue: true },
    buy: { menus: ['purchase', 'order', 'stock', 'customers', 'products'], hideValue: false },
    acct: { menus: ['sales', 'purchase', 'customers', 'dashboard', 'daily'], hideValue: false }
  };
  /** 메뉴 체크 칸들 + 재고금액 가리기 */
  function menuChecks(key, menus, hideValue) {
    const on = menus || PRESETS.all.menus;
    return Perm.MENUS.map(([id, label]) => `<label class="ls-chk"><input type="checkbox" data-menu="${id}"${on.includes(id) ? ' checked' : ''}> ${label}</label>`).join('')
      + `<label class="ls-chk sf-hidevalue"><input type="checkbox" data-hidevalue="1"${hideValue ? ' checked' : ''}> 재고금액 가리기</label>`;
  }
  const readChecks = (box) => ({
    menus: Array.from(box.querySelectorAll('input[data-menu]')).filter((c) => c.checked).map((c) => c.getAttribute('data-menu')),
    hideValue: !!(box.querySelector('input[data-hidevalue]') || {}).checked
  });
  function applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;
    el('sf-new-menus').innerHTML = menuChecks('n', p.menus, p.hideValue);
  }

  function init() {
    const panel = el('panel-settings');
    if (!panel) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="card owner-only" style="margin-top:16px" id="sf-card">
        <div class="card-title">직원 관리 <span id="sf-count" style="font-weight:400;font-size:12px;color:var(--text2)"></span></div>
        <div id="sf-locked" class="alert-banner" style="display:none;margin:0 0 4px"></div>
        <div id="sf-body">
          <div style="font-size:12px;color:var(--text2);margin-bottom:10px">직원마다 아이디를 따로 만들어 줍니다. 직원은 자기 아이디로 들어와 이 회사의 장부를 같이 씁니다. 퇴사하면 「사용 중지」를 누르세요.</div>
          <div class="form-grid">
            <div class="fg"><label>아이디 *</label><input id="sf-new-id" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="영문·숫자 권장"></div>
            <div class="fg"><label>이름 *</label><input id="sf-new-name" autocomplete="off" placeholder="기록에 남는 이름"></div>
            <div class="fg"><label>권한</label><select id="sf-new-role"><option value="editor">담당자 (입력·수정)</option><option value="viewer">보기 전용</option></select></div>
            <div class="fg" style="grid-column:span 2"><label>임시 비밀번호 *</label>
              <div style="display:flex;gap:6px"><input id="sf-new-pw" autocomplete="off" spellcheck="false" style="flex:1;min-width:0"><button type="button" id="sf-gen-pw" style="width:auto;white-space:nowrap">새로 뽑기</button></div>
            </div>
          </div>
          <div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:10px">
            <label class="ls-chk"><input type="checkbox" id="sf-new-candelete"> 삭제 허용</label>
          </div>
          <div class="sf-menus-box">
            <div class="sf-menus-head">볼 수 있는 메뉴
              <select id="sf-new-preset" style="width:auto"><option value="all">전체</option><option value="sales">영업</option><option value="buy">구매</option><option value="acct">경리·회계</option><option value="custom">직접 고르기</option></select>
            </div>
            <div class="sf-menus" id="sf-new-menus">${menuChecks('n')}</div>
          </div>
          <button class="ls-btn-primary" id="sf-create" style="width:auto;margin-top:10px">직원 계정 만들기</button>
          <div id="sf-created" class="sv-created" style="display:none"></div>
        </div>
        <div id="sf-list" style="margin-top:14px"></div>
        <div style="font-size:12px;color:var(--text2);margin-top:8px">체크를 뺀 메뉴는 그 직원 화면에 나오지 않습니다(화면에서 가리는 기능). 설정은 늘 보이고, 데이터 가져오기는 대표만 씁니다. 직원이 비밀번호를 잊으면 그 계정을 사용 중지하고 새 아이디를 만들어 주세요.</div>
      </div>

      <div class="card owner-only" style="margin-top:16px" id="sf-log-card">
        <div class="card-title">수정 기록</div>
        <div style="font-size:12px;color:var(--text2);margin-bottom:10px">지금 회사에서 누가 언제 무엇을 만들고·고치고·지웠는지 봅니다. 최근 ${AuditLog.MAX_SHOW}건까지 보입니다.</div>
        <div class="btn-row" style="align-items:center">
          <button id="sf-log-load" style="width:auto">기록 보기</button>
          <select id="sf-log-who" style="width:auto;display:none"></select>
          <select id="sf-log-action" style="width:auto;display:none"><option value="">전체</option><option>등록</option><option>수정</option><option>삭제</option></select>
        </div>
        <div id="sf-log-list" style="margin-top:10px"></div>
      </div>`;
    panel.appendChild(wrap);

    el('sf-gen-pw').addEventListener('click', () => { el('sf-new-pw').value = ServiceModule.genPassword(); });
    el('sf-create').addEventListener('click', onCreate);
    el('sf-new-preset').addEventListener('change', (e) => applyPreset(e.target.value));
    el('sf-new-menus').addEventListener('change', () => { el('sf-new-preset').value = 'custom'; });
    el('sf-created').addEventListener('click', (e) => { if (e.target.closest('#sf-copy-note')) copyNote(); });
    el('sf-list').addEventListener('change', onListChange);
    el('sf-list').addEventListener('click', onListClick);
    el('sf-log-load').addEventListener('click', loadLog);
    el('sf-log-who').addEventListener('change', renderLog);
    el('sf-log-action').addEventListener('change', renderLog);
    el('sf-log-list').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-snap]');
      if (!b) return;
      const box = el('sf-snap-' + b.getAttribute('data-snap'));
      if (box) box.hidden = !box.hidden;
    });
    el('sf-new-pw').value = ServiceModule.genPassword();
  }

  /** 로그인 직후마다 (main.js afterLoginSuccess) */
  function onLogin() {
    Perm.apply();
    markOwnerOnly();
    resetLogView();
    if (!Perm.isOwner()) return;
    const max = staffMax();
    el('sf-locked').style.display = max > 0 ? 'none' : '';
    el('sf-body').style.display = max > 0 ? '' : 'none';
    if (max <= 0) {
      el('sf-locked').textContent = `직원 계정은 월 50,000원 요금제(직원 5명까지)에서 쓸 수 있습니다. 문의: ${ServiceModule.SELLER.name} ${ServiceModule.SELLER.tel}`;
    }
    loadStaff();
  }

  /** 회사를 바꿨을 때 — 기록은 회사마다 따로다 */
  function startListening() { resetLogView(); }

  function clearData() {
    Perm.clear();
    staffList = []; lastNote = '';
    if (el('sf-list')) el('sf-list').innerHTML = '';
    const box = el('sf-created');
    if (box) { box.style.display = 'none'; box.innerHTML = ''; }
    resetLogView();
  }

  /** 대표만 보는 설정 칸에 표시를 붙인다 — 직원에게는 CSS 가 가린다. */
  function markOwnerOnly() {
    const OWNER_TITLES = ['회사 관리', '회계연도', '데이터 백업'];
    document.querySelectorAll('#panel-settings .card').forEach((card) => {
      const t = card.querySelector('.card-title');
      if (t && OWNER_TITLES.some((x) => t.textContent.trim().startsWith(x))) card.classList.add('owner-only');
    });
    const data = el('sv-data-card');
    if (data) data.classList.add('owner-only');
  }

  // ── 직원 명단 ─────────────────────────────────────────────

  async function loadStaff() {
    try {
      const snap = await db.collection(staffPath()).get();
      staffList = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    } catch (e) {
      console.error('[직원 명단 읽기 실패]', e);
      staffList = [];
    }
    renderStaff();
  }

  const activeCount = () => staffList.filter((s) => s.active === true).length;

  function renderStaff() {
    const box = el('sf-list');
    const max = staffMax();
    el('sf-count').textContent = max > 0 && max < 99 ? `(쓰는 중 ${activeCount()}명 / ${max}명까지)` : (staffList.length ? `(쓰는 중 ${activeCount()}명)` : '');
    if (!staffList.length) { box.innerHTML = max > 0 ? '<div style="font-size:12px;color:var(--text2)">아직 만든 직원 계정이 없습니다.</div>' : ''; return; }
    box.innerHTML = `
      <table class="sv-table"><thead><tr><th>이름</th><th>아이디</th><th>권한</th><th>삭제 허용</th><th>상태</th><th></th></tr></thead><tbody>
      ${staffList.map((s) => {
        const id = escapeHtml(s.id);
        const off = s.active !== true;
        return `<tr data-id="${id}"${off ? ' class="sf-off"' : ''}>
          <td>${escapeHtml(s.name || '')}</td><td>${escapeHtml(s.username || '')}</td>
          <td><select data-f="role" style="width:auto"${off ? ' disabled' : ''}>${Object.keys(ROLE_LABEL).map((r) => `<option value="${r}"${s.role === r ? ' selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}</select></td>
          <td><input type="checkbox" data-f="canDelete"${s.canDelete ? ' checked' : ''}${off || s.role === 'viewer' ? ' disabled' : ''}></td>
          <td>${off ? `<span class="badge">중지 ${escapeHtml(s.stoppedAt || '')}</span>` : '<span class="badge badge-blue">쓰는 중</span>'}</td>
          <td><button type="button" data-sf="${off ? 'resume' : 'stop'}" style="width:auto">${off ? '다시 쓰게 하기' : '사용 중지'}</button></td>
        </tr>${off ? '' : `<tr data-id="${id}" class="sf-menu-row"><td colspan="6"><div class="sf-menus"><span class="sf-menus-label">볼 수 있는 메뉴</span>${menuChecks(id, Perm.menusOf(s), Perm.hideValueOf(s))}</div></td></tr>`}`;
      }).join('')}</tbody></table>
      <div style="font-size:12px;color:var(--text2);margin-top:6px">권한을 바꾸면 그 직원이 다음에 들어올 때(또는 새로 고칠 때)부터 화면에 반영됩니다. 사용 중지는 바로 막힙니다.</div>`;
  }

  async function saveStaff(id, patch) {
    const s = staffList.find((x) => x.id === id);
    if (!s) return;
    try {
      await updateDoc(staffPath(), id, patch);
      Object.assign(s, patch);
    } catch (e) { alert('저장하지 못했습니다: ' + e.message); }
    renderStaff();
  }

  function onListChange(e) {
    const f = e.target.getAttribute('data-f');
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.getAttribute('data-id');
    if (e.target.hasAttribute('data-menu') || e.target.hasAttribute('data-hidevalue')) {
      const picked = readChecks(tr);
      if (!picked.menus.length) { alert('볼 수 있는 메뉴를 하나 이상 남겨 주세요'); renderStaff(); return; }
      saveStaff(id, { menus: picked.menus, hideValue: picked.hideValue });
      return;
    }
    if (!f) return;
    if (f === 'role') {
      const role = e.target.value === 'viewer' ? 'viewer' : 'editor';
      saveStaff(id, role === 'viewer' ? { role, canDelete: false } : { role });
    } else saveStaff(id, { [f]: e.target.checked });
  }

  function onListClick(e) {
    const b = e.target.closest('button[data-sf]');
    const tr = e.target.closest('tr[data-id]');
    if (!b || !tr) return;
    const id = tr.getAttribute('data-id');
    const s = staffList.find((x) => x.id === id);
    if (!s) return;
    if (b.getAttribute('data-sf') === 'stop') {
      if (!confirm(`${s.name || s.username} 계정을 사용 중지할까요?\n\n지금부터 이 아이디로는 장부를 볼 수 없습니다.`)) return;
      saveStaff(id, { active: false, stoppedAt: todayStr() });
    } else {
      if (activeCount() >= staffMax()) { alert(`직원은 ${staffMax()}명까지 쓸 수 있습니다`); return; }
      saveStaff(id, { active: true, stoppedAt: '' });
    }
  }

  // ── 직원 계정 만들기 ──────────────────────────────────────

  async function onCreate() {
    const username = el('sf-new-id').value.trim();
    const name = el('sf-new-name').value.trim();
    const password = el('sf-new-pw').value.trim();
    const role = el('sf-new-role').value === 'viewer' ? 'viewer' : 'editor';
    if (!username || !name || !password) { alert('아이디, 이름, 임시 비밀번호는 필수입니다'); return; }
    if (/\s/.test(username)) { alert('아이디에는 빈칸을 넣을 수 없습니다'); return; }
    if (password.length < MIN_PW) { alert(`임시 비밀번호는 ${MIN_PW}자 이상이어야 합니다`); return; }
    if (activeCount() >= staffMax()) { alert(`직원은 ${staffMax()}명까지 쓸 수 있습니다. 더 필요하면 문의해 주세요`); return; }
    const btn = el('sf-create');
    btn.disabled = true;
    try {
      const safeId = computeSafeId(username);
      const email = authEmailOf(safeId).toLowerCase();
      // 명단을 먼저 쓴다 — 계정이 만들어진 순간부터 규칙이 이 줄을 보고 문을 열어 준다.
      // 계정 만들기가 실패하면 이 줄을 도로 지운다.
      const picked = readChecks(el('sf-new-menus'));
      if (!picked.menus.length) throw new Error('볼 수 있는 메뉴를 하나 이상 골라 주세요');
      const rec = { username, name, role, menus: picked.menus, hideValue: picked.hideValue,
        canDelete: role === 'editor' && el('sf-new-candelete').checked, active: true, createdAt: new Date().toISOString() };
      if (staffList.some((s) => s.id === email)) throw new Error('이미 이 회사에 있는 아이디입니다');
      await setDoc(staffPath(), email, rec);
      try {
        await createAccount({ username, safeId, email, password });
      } catch (err) {
        try { await deleteDoc(staffPath(), email); } catch (e2) { console.error('[직원 줄 되돌리기 실패]', e2); }
        throw err;
      }
      lastNote = noteText(rec, password);
      const box = el('sf-created');
      box.style.display = '';
      box.innerHTML = `<b>${escapeHtml(name)}</b> 계정을 만들었습니다. 아래 안내문을 직원에게 전해 주세요. 임시 비밀번호는 이 화면을 벗어나면 다시 볼 수 없습니다.
        <pre id="sf-note">${escapeHtml(lastNote)}</pre>
        <button type="button" id="sf-copy-note" style="width:auto">안내문 복사</button>`;
      ['sf-new-id', 'sf-new-name'].forEach((id) => { el(id).value = ''; });
      el('sf-new-pw').value = ServiceModule.genPassword();
      el('sf-new-candelete').checked = false;
      el('sf-new-preset').value = 'all'; applyPreset('all');
      await loadStaff();
    } catch (e) {
      alert(e.message || String(e));
    } finally {
      btn.disabled = false;
    }
  }

  /** 두 번째 Firebase 앱으로 직원 계정을 만든다 (service.js 의 고객 계정 만들기와 같은 방식 — 내 로그인은 그대로). */
  async function createAccount({ username, safeId, email, password }) {
    const app = firebase.initializeApp(FIREBASE_CONFIG, 'staff-create-' + Date.now());
    try {
      const auth = app.auth();
      await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
      try {
        await auth.createUserWithEmailAndPassword(email, password);
      } catch (err) {
        if (err.code === 'auth/email-already-in-use') throw new Error('이미 사용 중인 아이디입니다. 다른 아이디로 만들어 주세요');
        if (err.code === 'auth/weak-password') throw new Error('임시 비밀번호가 너무 약합니다');
        throw new Error('계정을 만들지 못했습니다: ' + (err.message || err.code));
      }
      const fdb = app.firestore();
      await fdb.collection('users').doc(safeId).set({
        displayId: username, memberOf: ownerId(), mustChangePw: true, createdAt: new Date().toISOString()
      });
      await fdb.collection('emailIndex').doc(email).set({ safeId });
      await auth.signOut();
    } finally {
      try { await app.delete(); } catch (e) { /* 이미 지워졌으면 그만 */ }
    }
  }

  function noteText(rec, password) {
    const url = location.origin + location.pathname;
    const co = LayoutShell.activeCompanyName ? LayoutShell.activeCompanyName() : '';
    return [
      `[iERP 직원 계정 안내] ${rec.name} 님`,
      '',
      `접속 주소: ${url}`,
      `아이디: ${rec.username}`,
      `임시 비밀번호: ${password}`,
      `권한: ${ROLE_LABEL[rec.role]}`,
      '',
      `${co ? co + ' 의 ' : ''}장부를 같이 쓰는 계정입니다. 처음 들어가면 새 비밀번호를 정해야 합니다.`,
      `처음 쓰는 법: ${url.replace(/[^/]*$/, '')}guide.html`
    ].join('\n');
  }

  async function copyNote() {
    try { await navigator.clipboard.writeText(lastNote); if (window.showToast) showToast('안내문을 복사했습니다'); }
    catch (e) { alert('복사하지 못했습니다. 안내문을 끌어서 직접 복사해 주세요.'); }
  }

  // ── 수정 기록 ─────────────────────────────────────────────

  function resetLogView() {
    logRows = [];
    if (!el('sf-log-list')) return;
    el('sf-log-list').innerHTML = '';
    el('sf-log-who').style.display = 'none';
    el('sf-log-action').style.display = 'none';
    el('sf-log-action').value = '';
  }

  async function loadLog() {
    const btn = el('sf-log-load');
    btn.disabled = true;
    try {
      logRows = await AuditLog.load();
      const names = Array.from(new Set(logRows.map((r) => r.by).filter(Boolean)));
      const who = el('sf-log-who');
      who.innerHTML = '<option value="">모든 사람</option>' + names.map((n) => `<option>${escapeHtml(n)}</option>`).join('');
      who.style.display = ''; el('sf-log-action').style.display = '';
      renderLog();
    } catch (e) {
      el('sf-log-list').innerHTML = `<div class="ls-err">기록을 읽지 못했습니다: ${escapeHtml(e.message || String(e))}</div>`;
    } finally { btn.disabled = false; }
  }

  function renderLog() {
    const who = el('sf-log-who').value, action = el('sf-log-action').value;
    const rows = logRows.filter((r) => (!who || r.by === who) && (!action || r.action === action));
    const box = el('sf-log-list');
    if (!rows.length) { box.innerHTML = '<div style="font-size:12px;color:var(--text2)">기록이 없습니다.</div>'; return; }
    const money = (r) => (r.total ? (r.cur && r.cur !== 'KRW' ? r.cur + ' ' : '') + rawNum(r.total).toLocaleString() : '');
    box.innerHTML = `<div class="sf-log-wrap"><table class="sv-table"><thead><tr><th>때</th><th>누가</th><th>무엇을</th><th>한 일</th><th>번호</th><th>상대</th><th class="r">금액</th><th></th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr>
        <td style="white-space:nowrap">${escapeHtml(AuditLog.fmtAt(r.at))}</td><td>${escapeHtml(r.by || '')}</td><td>${escapeHtml(r.kind || '')}</td>
        <td><span class="badge ${r.action === '삭제' ? 'badge-red' : r.action === '수정' ? 'badge-amber' : 'badge-blue'}">${escapeHtml(r.action || '')}</span></td>
        <td>${escapeHtml(r.docNo || '')}</td><td>${escapeHtml(r.party || '')}</td><td class="r">${escapeHtml(money(r))}</td>
        <td>${r.snap && r.snap.length ? `<button type="button" data-snap="${i}" style="width:auto">지운 내용</button>` : ''}</td>
      </tr>${r.snap && r.snap.length ? `<tr id="sf-snap-${i}" hidden><td colspan="8" class="sf-snap">${r.snap.map((s) =>
        `${escapeHtml(s.item || '')}${s.spec ? ' ' + escapeHtml(s.spec) : ''}${s.qty ? ` · ${rawNum(s.qty).toLocaleString()}개` : ''}${s.unitPrice ? ` × ${rawNum(s.unitPrice).toLocaleString()}` : ''}${s.total ? ` = ${rawNum(s.total).toLocaleString()}` : ''}`).join('<br>')}</td></tr>` : ''}`).join('')}
      </tbody></table></div>`;
  }

  return { init, onLogin, startListening, clearData, loadStaff, staffMax };
})();

window.StaffModule = StaffModule;
