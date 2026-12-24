// ══════════════════════════════════════════════════════════════
// auth.js — 로그인 · 회원가입 · 자동 로그인 복원
// iERP 2.0 / 3단계 모듈
//
// 의존성: security.js, db.js
// 이 파일이 올바르게 동작하려면 firestore.rules(동봉)이 함께
// 게시되어 있어야 합니다.
//
// 설계 원칙 (iERP 1.0에서 배운 것):
//   1. Firebase Auth는 이메일을 항상 소문자로 저장한다. 그런데
//      아이디를 안전한 문자열(safeId)로 바꿀 때 쓰는 인코딩은
//      대소문자가 섞여 나온다. 그래서 "소문자 이메일 → 원래 safeId"를
//      찾는 색인(emailIndex)을 매 로그인마다 갱신해두고, 새로고침
//      복원 시에는 이 색인을 거쳐서 safeId를 찾는다.
//      (1.0에서는 이걸 안 해서, 새로고침할 때마다 로그인 화면으로
//      튕기는 버그가 있었다.)
//   2. Firebase가 "존재하지 않는 계정"과 "비밀번호 틀림"을 하나의
//      애매한 에러 코드로 합쳐서 반환하는 경우가 있어, 에러 코드
//      이름만으로 판단하지 않는다. 대신 로그인 실패 후 Firestore
//      문서를 읽어본 결과(문서 없음 / 읽기 자체가 거부됨)로 실제
//      상황을 판별한다.
//   3. 1.0에는 있었던 "레거시 평문 계정 자동 전환" 로직은 여기 없다.
//      처음부터 Firebase Auth로만 가입하므로 애초에 그럴 일이 없다.
// ══════════════════════════════════════════════════════════════

let authInstance = null;
let currentUser = null;      // { id, safeId }
let companies = [];          // 이 계정이 관리하는 회사 목록
let activeCoIdx = 0;
// 서비스 운영(service.js): operator = 고객 계정을 만들어 주는 운영자, mustChangePw = 임시 비밀번호 상태,
// agreedAt = 이용 조건에 동의한 때, customers = 운영자가 만든 고객 계정 목록(운영자 계정에만 있음)
let svc = { operator: false, mustChangePw: false, agreedAt: '', customers: [], staffMax: 0 };
let navPos = 'left';         // 메뉴 위치: 'left'(왼쪽) | 'top'(위쪽) — 이 계정의 모든 기기 공통
let hiddenMenus = [];        // 이 계정이 꺼 둔 메뉴 id (모든 기기 공통)

let manualLoginInProgress = false; // doLogin/doRegister 진행 중엔 자동복원 로직이 끼어들지 않게 막는 플래그
let authReadyFired = false;
let authReadyCallbacks = [];

/** 아이디 문자열을 문서 경로/이메일에 쓸 안전한 문자열로 변환합니다. */
function computeSafeId(username) {
  return btoa(encodeURIComponent(username)).replace(/[^a-zA-Z0-9]/g, '_');
}

/** safeId로부터 Firebase Auth용 가상 이메일을 만듭니다. */
function authEmailOf(safeId) {
  return safeId + '@ierp.local';
}

/** 지금 선택된 회사의 고유 ID를 반환합니다. (Firestore 하위 경로에 사용) */
function curCompanyId() {
  return companies[activeCoIdx]?.id;
}

function defaultCompanyFields() {
  return {
    bizno: '', ceo: '', biztype: '', bizitem: '', addr: '', tel: '', fax: '',
    email: '', bank: '', account: '', accountname: '', terms: '', footer: ''
  };
}

/**
 * 계정 문서를 화면 상태로 옮긴다.
 * 직원 계정이면 ctx 가 온다: currentUser.safeId 는 "장부가 있는 곳"(= 회사 주인의 safeId)이
 * 되고, 내 계정 문서는 currentUser.selfSafeId 다. 장부 경로를 만드는 모든 모듈이
 * currentUser.safeId 를 쓰므로, 직원도 같은 코드로 주인의 장부를 연다.
 * @param {{ownerSafeId:string, ownerDoc:object, staff:object}=} ctx
 */
function applyUserDoc(safeId, data, ctx) {
  if (ctx) {
    currentUser = { id: data.displayId || safeId, safeId: ctx.ownerSafeId, selfSafeId: safeId,
      staff: { role: ctx.staff.role === 'viewer' ? 'viewer' : 'editor', name: ctx.staff.name || data.displayId || '',
        hideCost: ctx.staff.hideCost === true, canDelete: ctx.staff.canDelete === true,
        // menus: 볼 수 있는 메뉴 id 목록(없으면 옛 방식 — hideCost 로 판단), hideValue: 재고금액 가리기
        menus: Array.isArray(ctx.staff.menus) ? ctx.staff.menus.slice() : null, hideValue: ctx.staff.hideValue === true } };
    companies = ctx.ownerDoc.companies || [];
    activeCoIdx = Math.min(Math.max(0, data.activeCoIdx || 0), Math.max(0, companies.length - 1));
  } else {
    currentUser = { id: data.displayId || safeId, safeId, selfSafeId: safeId, staff: null };
    companies = data.companies || [];
    activeCoIdx = data.activeCoIdx || 0;
  }
  hiddenMenus = Array.isArray(data.hiddenMenus) ? data.hiddenMenus.slice() : [];
  navPos = data.navPos === 'top' ? 'top' : 'left';
  svc = { operator: data.operator === true, mustChangePw: data.mustChangePw === true, agreedAt: data.agreedAt || '',
    customers: Array.isArray(data.svcCustomers) ? data.svcCustomers.slice() : [],
    staffMax: Number(data.staffMax) || 0 }; // 만들 수 있는 직원 수 (요금제)
}

/**
 * 로그인한 계정을 화면 상태로 올린다. 직원 계정(memberOf 가 있음)이면 회사 주인의
 * 계정 문서와 내 직원 줄을 읽어 온다 — 사용 중지됐거나 명단에서 빠졌으면 여기서 막힌다.
 */
async function loadAccount(safeId, userDoc) {
  if (!userDoc.memberOf) { applyUserDoc(safeId, userDoc); return; }
  const stopped = () => new Error('사용이 중지된 계정입니다. 회사 대표에게 문의해 주세요');
  let staff, ownerDoc;
  try {
    staff = await getDocOnce(`users/${userDoc.memberOf}/staff`, authEmailOf(safeId).toLowerCase());
    if (!staff || staff.active !== true) throw stopped();
    ownerDoc = await getDocOnce('users', userDoc.memberOf);
  } catch (e) {
    if (e.code === 'permission-denied') throw stopped();
    throw e;
  }
  if (!ownerDoc) throw stopped();
  applyUserDoc(safeId, userDoc, { ownerSafeId: userDoc.memberOf, ownerDoc, staff });
}

/** 내 계정 문서의 id — 직원이면 직원 자신의 문서(주인 문서가 아님). */
function selfId() { return currentUser.selfSafeId || currentUser.safeId; }

// ── 초기화 / 자동 복원 ──────────────────────────────────────

/**
 * Firebase Auth를 초기화하고, 새로고침 시 로그인 복원을 시도합니다.
 * main.js에서 initFirebaseDb() 다음, 다른 무엇보다도 먼저 호출합니다.
 */
function initAuth() {
  authInstance = firebase.auth();

  authInstance.onAuthStateChanged(async (user) => {
    if (manualLoginInProgress) return; // doLogin()/doRegister()이 직접 처리 중이면 무시

    if (user && !currentUser) {
      try {
        const emailLower = (user.email || '').toLowerCase();
        if (emailLower) {
          const idx = await getDocOnce('emailIndex', emailLower);
          const safeId = idx ? idx.safeId : emailLower.split('@')[0];
          if (safeId) {
            const userDoc = await getDocOnce('users', safeId);
            if (!userDoc) {
              await authInstance.signOut();
            } else {
              if (!idx) await setDoc('emailIndex', emailLower, { safeId }); // 색인이 없던 경우 지금 채워둠
              try { await loadAccount(safeId, userDoc); }
              catch (e) { currentUser = null; await authInstance.signOut(); } // 사용 중지된 직원 등
            }
          }
        }
      } catch (e) {
        console.error('[auth] 자동 로그인 복원 실패:', e);
      }
    }
    fireAuthReady();
  });
}

/**
 * 로그인 상태 확인이 끝났을 때 한 번 호출됩니다 (로그인 성공/실패 여부와 무관 —
 * "이제 로그인 화면을 보여줄지 메인 화면을 보여줄지 판단해도 된다"는 신호).
 * 화면(레이아웃 셸)의 로딩 스플래시를 내리는 시점으로 사용합니다.
 */
function onAuthReady(cb) {
  if (authReadyFired) cb();
  else authReadyCallbacks.push(cb);
}
function fireAuthReady() {
  if (authReadyFired) return;
  authReadyFired = true;
  authReadyCallbacks.forEach((cb) => cb());
  authReadyCallbacks = [];
}

// ── 회원가입 / 로그인 / 로그아웃 ────────────────────────────

/**
 * @param {{username:string, password:string, company:string}} params
 * @returns {Promise<{id:string, safeId:string}>}
 */
async function doRegister({ username, password, company }) {
  if (!username || !password || !company) throw new Error('아이디, 비밀번호, 상호명은 필수입니다');
  if (password.length < 6) throw new Error('비밀번호는 6자 이상이어야 합니다');

  const safeId = computeSafeId(username);
  const email = authEmailOf(safeId);
  manualLoginInProgress = true;
  try {
    const existing = await getDocOnce('users', safeId);
    if (existing) throw new Error('이미 사용 중인 아이디입니다');

    await authInstance.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
    rememberKeepLoggedIn(true);
    try {
      await authInstance.createUserWithEmailAndPassword(email, password);
    } catch (err) {
      if (err.code === 'auth/email-already-in-use') throw new Error('이미 사용 중인 아이디입니다');
      throw err;
    }

    const companyData = { id: genId(), company, ...defaultCompanyFields() };
    const userData = { displayId: username, companies: [companyData], activeCoIdx: 0, createdAt: new Date().toISOString() };
    await setDoc('users', safeId, userData);
    await setDoc('emailIndex', email.toLowerCase(), { safeId });

    applyUserDoc(safeId, userData);
    return currentUser;
  } finally {
    manualLoginInProgress = false;
  }
}

/**
 * @param {{username:string, password:string, keepLoggedIn:boolean}} params
 * @returns {Promise<{id:string, safeId:string}>}
 */
async function doLogin({ username, password, keepLoggedIn }) {
  if (!username || !password) throw new Error('아이디와 비밀번호를 입력하세요');

  const safeId = computeSafeId(username);
  const email = authEmailOf(safeId);
  manualLoginInProgress = true;
  try {
    await authInstance.setPersistence(
      keepLoggedIn ? firebase.auth.Auth.Persistence.LOCAL : firebase.auth.Auth.Persistence.SESSION
    );
    rememberKeepLoggedIn(keepLoggedIn);

    try {
      await authInstance.signInWithEmailAndPassword(email, password);
    } catch (err) {
      if (err.code === 'auth/too-many-requests') throw new Error('잠시 후 다시 시도해 주세요');
      if (err.code === 'auth/network-request-failed') throw new Error('네트워크 연결을 확인해 주세요');
      // 그 외(계정 없음/비밀번호 틀림 등)는 에러 코드로 단정하지 않고,
      // 아래에서 Firestore 문서 조회 결과로 실제 상황을 판별한다.
    }

    let userDoc;
    try {
      userDoc = await getDocOnce('users', safeId);
    } catch (readErr) {
      if (readErr.code === 'permission-denied') {
        // 계정은 존재하지만(문서가 있었다면 resource==null 규칙에 안 걸림) 인증이
        // 안 되어 읽기가 거부된 것 — 곧 비밀번호가 틀렸다는 뜻
        throw new Error('비밀번호가 틀렸습니다');
      }
      throw readErr;
    }
    if (!userDoc) throw new Error('아이디가 존재하지 않습니다');

    await setDoc('emailIndex', email.toLowerCase(), { safeId }); // 로그인마다 색인 최신화
    try {
      await loadAccount(safeId, userDoc);
    } catch (e) {
      currentUser = null;
      try { await authInstance.signOut(); } catch (e2) { /* 무시 */ }
      throw e;
    }
    return currentUser;
  } finally {
    manualLoginInProgress = false;
  }
}

/**
 * 이 브라우저에서 마지막으로 로그인할 때 「로그인 상태 유지」를 켰는지 기억한다.
 * 자동 백업은 이 값이 켜진 PC(= 내 PC)에서만 한다 — 공용 PC 다운로드 폴더에
 * 장부 전체가 파일로 남지 않게 하기 위함 (2026-12-19 사용자 결정).
 * 값: '1' 켬, '0' 끔. 이 기능 전에 로그인해 둔 브라우저는 값이 없다(=켬으로 본다:
 * 그때부터 로그인이 유지되고 있었다면 로그인 유지를 켠 PC 이기 때문).
 */
const KEEP_LOGGED_IN_KEY = 'iERP_keepLoggedIn';
function rememberKeepLoggedIn(on) {
  try { localStorage.setItem(KEEP_LOGGED_IN_KEY, on ? '1' : '0'); } catch (e) { /* 사생활 보호 모드 등 */ }
}
function isKeepLoggedInPc() {
  try { return localStorage.getItem(KEEP_LOGGED_IN_KEY) !== '0'; } catch (e) { return false; }
}
window.isKeepLoggedInPc = isKeepLoggedInPc;

async function doLogout() {
  try {
    await authInstance.signOut();
  } catch (e) {
    /* 무시 */
  }
  DbEngine.stopAll();
  currentUser = null;
  companies = [];
  activeCoIdx = 0;
  hiddenMenus = [];
  svc = { operator: false, mustChangePw: false, agreedAt: '', customers: [], staffMax: 0 };
}

/** 회사 목록/현재 선택 회사를 Firestore에 저장합니다. */
async function saveUserMeta() {
  if (!currentUser) return;
  // 직원은 회사 목록(주인의 것)을 고칠 수 없다 — 내가 보던 회사만 내 문서에 기억한다
  if (currentUser.staff) { await updateDoc('users', selfId(), { activeCoIdx }); return; }
  await updateDoc('users', currentUser.safeId, { companies, activeCoIdx });
}

/** 현재 로그인 상태를 읽기 전용으로 반환합니다 (다른 모듈에서 참조용). */
function getAuthState() {
  return { currentUser, companies, activeCoIdx };
}

window.initAuth = initAuth;
window.onAuthReady = onAuthReady;
window.computeSafeId = computeSafeId;
window.authEmailOf = authEmailOf;
window.curCompanyId = curCompanyId;
window.doRegister = doRegister;
window.doLogin = doLogin;
window.doLogout = doLogout;
/** 메뉴 켜기/끄기(계정 공통)를 저장합니다. */
async function saveHiddenMenus(ids) {
  hiddenMenus = ids.slice();
  if (!currentUser) return;
  await updateDoc('users', selfId(), { hiddenMenus });
}
function getHiddenMenus() { return hiddenMenus.slice(); }
/** 메뉴 위치(계정 공통)를 저장합니다. */
async function saveNavPos(pos) {
  navPos = pos === 'top' ? 'top' : 'left';
  if (!currentUser) return;
  await updateDoc('users', selfId(), { navPos });
}
function getNavPos() { return navPos; }

/** 서비스 운영 관련 값(service.js)을 읽고 저장합니다. 저장은 내 계정 문서에만 합니다. */
function getSvcState() { return { ...svc, customers: svc.customers.slice() }; }
async function saveSvcState(patch) {
  const doc = {};
  if ('operator' in patch) { svc.operator = !!patch.operator; doc.operator = svc.operator; }
  if ('mustChangePw' in patch) { svc.mustChangePw = !!patch.mustChangePw; doc.mustChangePw = svc.mustChangePw; }
  if ('agreedAt' in patch) { svc.agreedAt = patch.agreedAt; doc.agreedAt = svc.agreedAt; }
  if ('customers' in patch) { svc.customers = patch.customers.slice(); doc.svcCustomers = svc.customers; }
  if ('staffMax' in patch) { svc.staffMax = Number(patch.staffMax) || 0; doc.staffMax = svc.staffMax; }
  if (!currentUser) return;
  await updateDoc('users', selfId(), doc);
}

window.saveUserMeta = saveUserMeta;
window.saveHiddenMenus = saveHiddenMenus;
window.getHiddenMenus = getHiddenMenus;
window.saveNavPos = saveNavPos;
window.getNavPos = getNavPos;
window.getSvcState = getSvcState;
window.saveSvcState = saveSvcState;
window.defaultCompanyFields = defaultCompanyFields;
window.getAuthState = getAuthState;
