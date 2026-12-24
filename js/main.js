// ══════════════════════════════════════════════════════════════
// main.js — 전체 초기화 (제일 마지막에 로드)
// iERP 2.0
//
// 로딩 순서 규칙 (index.html에 그대로 반영되어야 함):
//   security.js → db.js → auth.js → layout-shell.js → table-engine.js
//   → customers.js → products.js → sales.js → purchase.js → stock.js
//   → daily.js → dashboard.js → settings.js → invoice.js → main.js
//
// 설계 원칙 (1.0에서 배운 가장 중요한 교훈):
//   리스너 연결(각 화면의 startListening())은, 그 뒤에 오는 다른 초기화
//   코드가 예외를 던지더라도 이미 끝나 있어야 한다. 그래서 아래
//   startAllListeners()를 제일 먼저 실행하고, 그 다음에 화면을 그린다.
//   (1.0에서 정의되지 않은 함수 호출 때문에 로그인 후처리 코드가 중간에
//   멈추면서, 리스너 연결 자체가 실행되지 않았던 사고가 있었다 — 이
//   순서를 지키면 그런 사고가 나도 최소한 데이터 연결은 살아있다.)
// ══════════════════════════════════════════════════════════════

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAQgNQ4kCEFtGiP1JZVs_S5hrrvmGxWbkc',
  authDomain: 'ierpv2.firebaseapp.com',
  projectId: 'ierpv2',
  storageBucket: 'ierpv2.firebasestorage.app',
  messagingSenderId: '945479692801',
  appId: '1:945479692801:web:ebeeb989d5975b1f9c4600'
  // measurementId(Analytics)는 iERP에서 안 쓰므로 제외 — Firestore/Auth에는 필요 없음
};

const MENU_ITEMS = [
  { id: 'dashboard', label: '대시보드' },
  { id: 'daily', label: '일별현황' },
  { id: 'sales', label: '매출관리' },
  { id: 'purchase', label: '매입관리' },
  { id: 'quote', label: '견적서' },
  { id: 'order', label: '발주서' },
  { id: 'stock', label: '재고현황' },
  { id: 'customers', label: '거래처' },
  { id: 'products', label: '품목' },
  { id: 'dataimport', label: '데이터 가져오기' },
  { id: 'settings', label: '설정' }
];

// 켜고 끌 수 있는 메뉴. 끈 상태는 계정에 저장돼 모든 기기에 적용된다.
const TOGGLE_MENUS = ['dashboard', 'daily', 'quote', 'order'];

async function setMenuShown(id, on) {
  const hidden = getHiddenMenus().filter((x) => x !== id);
  if (!on) hidden.push(id);
  const saving = saveHiddenMenus(hidden); // 값은 바로 바뀌고, 저장만 기다린다
  LayoutShell.setHiddenMenus(hidden);
  SettingsModule.renderMenuToggles();
  try {
    await saving;
  } catch (e) {
    alert('메뉴 설정을 저장하지 못했습니다: ' + e.message);
  }
}
window.setMenuShown = setMenuShown;

/** 메뉴 위치(왼쪽/위쪽)를 바꾼다 — 화면은 바로, 저장은 계정에(모든 기기 공통). */
async function setNavPos(pos) {
  const saving = saveNavPos(pos);
  LayoutShell.setNavPos(pos);
  SettingsModule.renderMenuToggles();
  try {
    await saving;
  } catch (e) {
    alert('메뉴 위치를 저장하지 못했습니다: ' + e.message);
  }
}
window.setNavPos = setNavPos;

const ALL_MODULES = [
  CustomersModule, ProductsModule, SalesModule, PurchaseModule,
  QuoteModule, OrderModule, StockModule, DailyModule, DashboardModule, SettingsModule, DataImportModule, AiDrafts, ServiceModule, StaffModule
];

function initApp() {
  initFirebaseDb(FIREBASE_CONFIG);
  initAuth();

  LayoutShell.init({
    appName: 'iERP',
    menuItems: MENU_ITEMS,
    toggleMenus: TOGGLE_MENUS,
    onMenuToggle: (id, on) => setMenuShown(id, on),
    onNavigate: () => { /* 필요 시 화면별 후처리 */ },
    onCompanySwitch: async (idx) => {
      activeCoIdx = idx;
      await saveUserMeta();
      LayoutShell.renderCompanyTabs(companies, activeCoIdx);
      restartAllListeners();
    },
    onLogout: async () => {
      stopWatchdog();
      await doLogout();
      clearAllModuleData();
      LayoutShell.showLoginScreen();
    },
    onLoginSubmit: async ({ username, password, keepLoggedIn }) => {
      LayoutShell.setLoginError('');
      try {
        await doLogin({ username, password, keepLoggedIn });
        afterLoginSuccess();
      } catch (e) {
        LayoutShell.setLoginError(e.message);
      }
    }
    // 회원가입 화면은 두지 않는다 (운영 중인 ERP에 누구나 계정을 만들 수 있게
    // 열어둘 이유가 없음). 계정이 더 필요하면 auth.js의 doRegister()를 쓴다.
    // 예전엔 여기에 onRegisterSubmit이 있었지만 가입 폼도, 그 콜백이 부르던
    // LayoutShell.setRegisterError도 존재하지 않는 죽은 코드였다.
  });

  // 각 화면의 DOM/이벤트를 먼저 전부 그려 넣는다 (아직 데이터 연결 전)
  ALL_MODULES.forEach((m) => m.init());
  EntryUI.initGlobal(); // 사이드 메뉴 「＋ 새로 등록」·Alt+1/2/3·Ctrl+S·휴대폰 ＋ 버튼

  // 거래처/품목이 추가·수정될 때, 매출/매입 화면의 드롭다운·자동완성을
  // 자동으로 다시 그리도록 연결 (이 연결이 없으면 새로고침하기 전까지
  // 방금 등록한 거래처/품목이 매출·매입 등록 화면에 안 보이는 문제가 생김)
  CustomersModule.onUpdate(() => {
    SalesModule.refreshBuyerOptions();
    PurchaseModule.refreshVendorOptions();
    QuoteModule.refreshBuyerOptions();
    OrderModule.refreshVendorOptions();
  });
  ProductsModule.onUpdate(() => {
    SalesModule.refreshItemDatalist();
    PurchaseModule.refreshItemDatalist();
    QuoteModule.refreshItemDatalist();
    OrderModule.refreshItemDatalist();
  });

  // 로그인 상태 확인이 끝난 뒤, 이미 로그인되어 있었다면(새로고침 복원) 바로 이어서 시작
  onAuthReady(() => {
    const { currentUser } = getAuthState();
    if (currentUser) afterLoginSuccess();
  });
}

/**
 * 로그인 성공 직후(수동 로그인이든, 새로고침 자동 복원이든) 공통으로 실행.
 * 리스너 연결을 제일 먼저 한다 — 그 아래 코드에서 예외가 나도 데이터
 * 연결은 이미 되어 있게 하기 위함.
 */
function afterLoginSuccess() {
  StaffModule.onLogin(); // 직원이면 권한부터 화면에 입힌다 (메뉴·단추 가리기)
  restartAllListeners();
  LayoutShell.setHiddenMenus(getHiddenMenus());
  LayoutShell.setNavPos(getNavPos());
  SettingsModule.renderMenuToggles();
  LayoutShell.showMainApp();
  LayoutShell.renderCompanyTabs(companies, activeCoIdx);
  SettingsModule.renderCompanyList();
  ServiceModule.onLogin(); // 운영자 화면 · 첫 로그인(비밀번호 바꾸기 + 이용 조건 동의)
  // 직원은 로그인할 때마다 자기가 볼 수 있는 첫 화면에서 시작한다 — 같은 PC 에서 앞사람이
  // 보던 화면(못 보는 화면일 수도 있다)이 그대로 열려 있지 않게
  if (Perm.isStaff()) LayoutShell.navigate(Perm.firstMenu());

  // 재연결 감시는 항상 하나만 돌게 한다 — 예전엔 로그아웃→로그인을 반복할
  // 때마다 감시 타이머가 하나씩 더 쌓였다.
  stopWatchdog();
  stopWatchdogFn = DbEngine.startReconnectWatchdog(() => {
    restartAllListeners();
  });
}

let stopWatchdogFn = null;
function stopWatchdog() {
  if (stopWatchdogFn) stopWatchdogFn();
  stopWatchdogFn = null;
}

/** 로그인 직후, 회사 전환 시 호출 — 모든 화면의 실시간 구독을 다시 건다. */
function restartAllListeners() {
  ALL_MODULES.forEach((m) => {
    if (typeof m.startListening === 'function') m.startListening();
  });
  // 데이터가 다 도착하면 오늘 첫 접속인 경우 백업 파일을 자동으로 내려받는다
  SettingsModule.scheduleAutoBackup();
}

/**
 * 로그아웃 직후 호출 — 각 화면의 캐시·표·열린 상세/인쇄 영역을 비운다.
 * 이게 없으면 다른 계정으로 다시 로그인했을 때, 새 데이터가 도착하기 전까지
 * 이전 계정의 거래처·매출 목록이 잠깐 그대로 보이는 문제가 있었다.
 */
function clearAllModuleData() {
  ALL_MODULES.forEach((m) => {
    if (typeof m.clearData === 'function') m.clearData();
  });
  const printArea = document.getElementById('invoice-print-area');
  if (printArea) printArea.innerHTML = '';
  LayoutShell.renderCompanyTabs(companies, activeCoIdx);
  SettingsModule.renderCompanyList();
}

// 회사 전환/삭제 후 settings.js가 이 함수를 호출해 다시 연결하도록 되어 있음
window.onCompanySwitched = restartAllListeners;

/**
 * KPI 카드 숫자가 칸보다 길면 "₩29,024,6..."처럼 잘리던 것 → 글자를 1px씩 줄여 전부 보이게 (2026-10-22 사용자 요청)
 * 카드 묶음(.stock-kpis)의 내용이 바뀌거나 크기가 바뀔 때(창 크기·화면 전환) 다시 맞춘다.
 */
function fitKpiVals(root) {
  root.querySelectorAll('.kpi-val').forEach((el) => {
    el.style.fontSize = '';
    if (!el.clientWidth) return; // 숨은 화면은 보일 때 ResizeObserver가 다시 부른다
    let fs = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth && fs > 11) {
      fs -= 1;
      el.style.fontSize = fs + 'px';
    }
  });
}
const kpiResize = new ResizeObserver((entries) => entries.forEach((e) => fitKpiVals(e.target)));
new MutationObserver((muts) => {
  muts.forEach((m) => {
    m.addedNodes.forEach((n) => {
      if (n.nodeType !== 1) return;
      const groups = n.classList.contains('stock-kpis') ? [n] : n.querySelectorAll('.stock-kpis');
      groups.forEach((g) => kpiResize.observe(g));
    });
    if (m.target.classList && m.target.classList.contains('stock-kpis')) fitKpiVals(m.target);
  });
}).observe(document.documentElement, { childList: true, subtree: true });

document.addEventListener('DOMContentLoaded', initApp);
