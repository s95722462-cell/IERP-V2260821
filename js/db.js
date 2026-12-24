// ══════════════════════════════════════════════════════════════
// db.js — Firestore 연결 · 저장/조회 공통 함수 · 실시간 리스너
// iERP 2.0 / 2단계 모듈
//
// 의존성: security.js (rawNum 등은 안 쓰지만, 로딩 순서 규칙상
//         항상 security.js 다음에 둔다)
//
// 설계 원칙 (iERP 1.0에서 배운 것):
//   1. 문서 경로에 배열 인덱스를 절대 쓰지 않는다. 이 파일의 genId()로
//      만든 고유 ID만 경로에 사용한다. (1.0에서 인덱스를 경로에 써서
//      회사 삭제 시 데이터가 엉키는 사고가 있었음 — 구조적으로 재발 불가)
//   2. 리스너 연결(listen)은 그 자체로 독립적으로 동작해야 하며,
//      "로그인 후 처리할 다른 초기화 작업"에서 예외가 나더라도
//      리스너 연결 자체는 이미 끝나 있어야 한다. main.js에서
//      DBEngine.listen(...)을 제일 먼저 호출하고, 나머지 화면
//      초기화는 그 뒤에 순서 상관없이 실행한다.
//      (1.0에서 로그인 후처리 코드 중간에 정의되지 않은 함수를 호출해
//      예외가 나면서, 그 아래 있던 리스너 연결 코드 자체가 아예
//      실행되지 못했던 사고가 있었음 — 이게 "연결 중..."에서 몇 시간을
//      멈춰 있던 근본 원인이었다.)
//   3. 리스너가 끊기면 자동으로 재연결을 시도하고, 실패 이유를
//      콘솔에 정확히 남긴다. 화면에는 상태(연결 중/동기화 중/오프라인)를
//      항상 보여준다.
// ══════════════════════════════════════════════════════════════

let db = null;

/**
 * Firebase 앱과 Firestore를 초기화합니다. main.js에서 제일 먼저 호출합니다.
 * @param {object} firebaseConfig
 * @returns {firebase.firestore.Firestore}
 */
function initFirebaseDb(firebaseConfig) {
  firebase.initializeApp(firebaseConfig);
  db = firebase.firestore();
  return db;
}

/**
 * 새 문서용 고유 ID를 생성합니다. 회사/거래처/품목 등 하위 개체를
 * 새로 만들 때 반드시 이 함수로 ID를 발급하고, 그 ID를 문서 경로에
 * 사용합니다. (배열 인덱스를 경로에 쓰지 않는다는 원칙의 실제 구현)
 * @returns {string}
 */
function genId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

// ── 공통 CRUD ──────────────────────────────────────────────

/**
 * 컬렉션에 새 문서를 추가합니다 (자동 ID, 생성시각 자동 기록).
 * @param {string} path - 예: `users/{safeId}/companies/{companyId}/customers`
 * @param {object} data
 */
/**
 * 보기 전용 직원 계정은 장부에 쓸 수 없다. 서버 규칙도 막지만, 알아듣기 쉬운 말로
 * 먼저 알려 주려고 여기서 한 번 더 막는다. 내 계정 문서(비밀번호 변경 표시 등)는 쓸 수 있다.
 * @param {string} path 컬렉션 경로
 */
function assertWritable(path) {
  const st = typeof getAuthState === 'function' ? getAuthState().currentUser : null;
  if (st && st.staff && st.staff.role === 'viewer' && String(path).startsWith(`users/${st.safeId}/`)) {
    const e = new Error('보기 전용 계정이라 저장할 수 없습니다');
    e.code = 'ierp/view-only';
    throw e;
  }
}
window.assertWritable = assertWritable;

async function addDoc(path, data) {
  assertWritable(path);
  return await db.collection(path).add({
    ...data,
    createdAt: firebase.firestore.FieldValue.serverTimestamp()
  });
}

/**
 * 지정한 ID로 문서를 생성하거나 덮어씁니다.
 * @param {string} path
 * @param {string} id
 * @param {object} data
 * @param {boolean} merge - true면 기존 필드를 유지하며 병합
 */
async function setDoc(path, id, data, merge = false) {
  assertWritable(path);
  return await db.collection(path).doc(id).set(data, { merge });
}

/** 문서 일부 필드를 수정합니다. */
async function updateDoc(path, id, data) {
  assertWritable(path);
  return await db.collection(path).doc(id).update(data);
}

/** 문서를 삭제합니다. */
async function deleteDoc(path, id) {
  assertWritable(path);
  return await db.collection(path).doc(id).delete();
}

/** 문서 하나를 단발성으로 조회합니다 (실시간 구독 아님). */
async function getDocOnce(path, id) {
  const snap = await db.collection(path).doc(id).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

/** 필드 삭제용 상수 (updateDoc에서 특정 필드를 지울 때 사용) */
const DELETE_FIELD = () => firebase.firestore.FieldValue.delete();

/**
 * 전표번호를 안전하게 채번합니다. 같은 날짜에 두 사람이 동시에 저장해도
 * 번호가 겹치지 않도록 Firestore 트랜잭션으로 카운터 문서를 원자적으로
 * 증가시킵니다 (Firestore 공식 권장 패턴).
 * @param {string} counterCollectionPath - 카운터 문서를 둘 컬렉션 경로
 *   예: `users/{safeId}/companies/{companyId}/counters`
 * @param {string} prefix - 'S'(매출) 또는 'P'(매입) 등 한 글자 구분자
 * @param {string} [dateOverride] - 'YYYY-MM-DD' 거래일. 매출·매입 저장과 가져오기 모두 이 값을 넘긴다. 지정하면 오늘 날짜 대신
 *   이 날짜로 채번한다 (기존 ERP 데이터를 가져올 때, 실제 거래일이
 *   전표번호에 들어가게 하기 위함). 생략하면 오늘 날짜.
 * @returns {Promise<string>} 예: 'S20260821-01'
 */
async function genDocNo(counterCollectionPath, prefix, dateOverride) {
  assertWritable(counterCollectionPath);
  const today = (dateOverride || todayStr()).replace(/-/g, '');
  const counterId = prefix + today;
  const ref = db.collection(counterCollectionPath).doc(counterId);

  const MAX_RETRIES = 3;
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const seq = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const next = (snap.exists ? (snap.data().seq || 0) : 0) + 1;
        tx.set(ref, { seq: next }, { merge: true });
        return next;
      });
      return `${prefix}${today}-${String(seq).padStart(2, '0')}`;
    } catch (e) {
      lastErr = e;
      // 'resource-exhausted'(순간적으로 같은 카운터 문서에 요청이 몰린 경우)만
      // 재시도한다. 그 외 오류(권한 문제 등)는 재시도해봐야 소용없으므로 바로 던진다.
      if (e.code !== 'resource-exhausted' || attempt === MAX_RETRIES) break;
      const waitMs = 1000 * Math.pow(2, attempt); // 1초 → 2초 → 4초
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastErr;
}

/**
 * 여러 문서를 한 번에 원자적으로 저장/삭제합니다 (batch). 전표 하나(품목
 * 여러 줄)를 저장·수정·삭제할 때, 중간에 실패해도 절반만 반영되는 사고가
 * 없도록 이 함수로 묶어서 처리합니다.
 *
 * Firestore는 batch 하나에 문서 500개까지만 허용합니다 (넘기면 조용히
 * 실패하고 아무것도 저장이 안 됨 — 엑셀 대량 업로드처럼 수백~수천 건을
 * 한 번에 올릴 때 이 한도에 걸릴 수 있음). 그래서 500개 미만으로
 * 여유 있게 나눠서(최대 400개씩) 순서대로 여러 batch로 자동 분할해
 * 커밋한다. 호출하는 쪽은 이 사실을 몰라도 되고, 그냥 배열만 넘기면 됨.
 *
 * @param {{type:'set'|'delete', path:string, id:string, data?:object, merge?:boolean}[]} ops
 */
async function batchWrite(ops) {
  ops.forEach((op) => assertWritable(op.path));
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const chunk = ops.slice(i, i + CHUNK_SIZE);
    const batch = db.batch();
    chunk.forEach((op) => {
      const ref = db.collection(op.path).doc(op.id);
      if (op.type === 'delete') batch.delete(ref);
      else batch.set(ref, op.data, { merge: !!op.merge });
    });
    await batch.commit();
  }
}

/**
 * 저장 버튼에 클릭 핸들러를 연결하되, 저장이 끝날 때까지 버튼을 잠근다.
 * 네트워크가 느리면 전표번호 채번(트랜잭션)·batch 커밋이 몇 초씩 걸리는데,
 * 그동안 화면 반응이 없어 저장 버튼을 한 번 더 누르면 같은 매출이 새
 * 전표번호로 두 번 저장되는 사고가 있었다 — 진행 중이면 두 번째 클릭은 무시한다.
 * @param {HTMLButtonElement} btn
 * @param {() => Promise<boolean>} saveFn - 성공 시 true
 * @param {() => void} onSuccess
 */
function bindSaveButton(btn, saveFn, onSuccess) {
  let busy = false;
  btn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '저장 중…';
    // 오래 걸리면 멈춘 게 아니라 기다리는 중이라는 걸 알려준다
    const slowTimer = setTimeout(() => { btn.textContent = '저장 중… (네트워크 지연)'; }, 5000);
    let ok = false;
    try {
      ok = await saveFn();
    } finally {
      clearTimeout(slowTimer);
      btn.textContent = label;
      btn.disabled = false;
      busy = false;
    }
    // 어느 회사에 저장했는지 알림에 이름까지(2026-10-20 사용자: 비슷한 회사 이름이 많아서)
    const co = window.LayoutShell && LayoutShell.activeCompanyName ? LayoutShell.activeCompanyName() : '';
    if (ok) { onSuccess(); if (window.showToast) showToast(co ? `${co}에 저장했습니다` : '저장했습니다'); }
  });
}

// ── 실시간 리스너 관리 ──────────────────────────────────────

const DbEngine = (() => {
  let activeUnsubscribers = [];
  let statusListeners = [];
  let currentStatus = 'connecting'; // 'connecting' | 'synced' | 'offline'

  /** 상태(연결 중/동기화 중/오프라인)가 바뀔 때마다 호출될 콜백을 등록합니다. */
  function onStatusChange(cb) {
    statusListeners.push(cb);
  }

  function setStatus(status) {
    currentStatus = status;
    statusListeners.forEach((cb) => cb(status));
  }

  function getStatus() {
    return currentStatus;
  }

  /** 지금 열려있는 모든 리스너를 해제합니다 (회사 전환, 로그아웃 시 호출). */
  function stopAll() {
    activeUnsubscribers.forEach((u) => u());
    activeUnsubscribers = [];
    setStatus('connecting'); // 다음 로그인 때 재연결 감시가 다시 동작하도록 초기 상태로
  }

  // 리스너별로 "지금 서버가 아니라 로컬 캐시 데이터를 보고 있는지"를 기억해두고,
  // 하나라도 캐시 상태면 '오프라인'으로 표시한다. 예전엔 첫 응답만 오면 인터넷이
  // 끊겨 캐시만 보고 있어도 계속 "실시간 동기화 중"으로 표시됐다.
  const fromCacheByListener = new Map();
  let listenerSeq = 0;
  function recomputeStatus() {
    if (!fromCacheByListener.size) return;
    setStatus(Array.from(fromCacheByListener.values()).some(Boolean) ? 'offline' : 'synced');
  }

  /**
   * 컬렉션을 실시간 구독합니다. 최소 하나의 리스너라도 정상 응답하면
   * 상태를 'synced'로 표시합니다.
   * @param {string} path
   * @param {object} options
   * @param {{field:string, direction?:string}} [options.orderBy]
   * @param {(docs: object[]) => void} options.onData
   */
  function listen(path, { orderBy, onData }) {
    let query = db.collection(path);
    if (orderBy) query = query.orderBy(orderBy.field, orderBy.direction || 'desc');

    const key = ++listenerSeq;
    let first = true;
    let active = true; // 해제 직후 뒤늦게 도착한 스냅샷이 상태를 되살리지 않게
    const rawUnsub = query.onSnapshot(
      { includeMetadataChanges: true }, // 온라인↔오프라인 전환도 알림 받기 위함
      (snap) => {
        if (!active) return;
        fromCacheByListener.set(key, !!(snap.metadata && snap.metadata.fromCache));
        recomputeStatus();
        // includeMetadataChanges 때문에 "문서는 그대로고 연결 상태만 바뀐" 스냅샷도
        // 오는데, 그때까지 화면을 통째로 다시 그릴 필요는 없다 (docChanges()는
        // 기본적으로 메타데이터만 바뀐 경우를 포함하지 않는다).
        if (!first && snap.docChanges().length === 0) return;
        first = false;
        onData(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      },
      (err) => {
        // 원인을 반드시 콘솔에 남긴다 — 1.0에서 이 로그가 없어서
        // "왜 안 되는지" 알아내는 데 하루 이상 걸렸던 적이 있다.
        console.error(`[DbEngine] "${path}" 구독 실패:`, err.code, err.message);
        fromCacheByListener.delete(key);
        setStatus('offline');
      }
    );
    // 화면 모듈이 자기 리스너를 직접 해제하고 다시 걸 때(회사 전환·재연결),
    // 목록에서도 빼야 isFullyLoaded()가 이미 해제된 리스너를 기다리지 않는다
    const unsub = () => {
      active = false;
      fromCacheByListener.delete(key);
      activeUnsubscribers = activeUnsubscribers.filter((u) => u !== unsub);
      rawUnsub();
    };
    activeUnsubscribers.push(unsub);
    return unsub;
  }

  /**
   * 연결이 오래 'connecting' 상태로 멈춰 있으면 주어진 재시도 함수를
   * 반복 호출합니다. main.js에서 로그인 직후 한 번 호출합니다.
   * @param {() => void} retryFn - 다시 시도할 때 실행할 함수 (보통 stopAll() 후 listen들을 다시 건다)
   * @param {object} [opts]
   */
  function startReconnectWatchdog(retryFn, { intervalMs = 3000, maxAttempts = 10 } = {}) {
    let attempts = 0;
    const timer = setInterval(() => {
      attempts++;
      if (currentStatus === 'connecting') {
        console.warn(`[DbEngine] 재연결 시도 ${attempts}/${maxAttempts}`);
        retryFn();
      } else {
        clearInterval(timer);
      }
      if (attempts >= maxAttempts) clearInterval(timer);
    }, intervalMs);
    return () => clearInterval(timer);
  }

  /** 지금 연결된 모든 리스너가 서버에서 첫 데이터를 받았는지 (캐시 아님).
   * 'synced' 상태는 응답이 온 리스너만 보고 판단하므로, 아직 응답이 없는
   * 리스너가 있어도 synced일 수 있다 — 자동 백업처럼 "전부 다 받은 뒤"가
   * 중요한 곳은 이걸로 확인한다. */
  function isFullyLoaded() {
    return activeUnsubscribers.length > 0
      && fromCacheByListener.size === activeUnsubscribers.length
      && !Array.from(fromCacheByListener.values()).some(Boolean);
  }

  return { onStatusChange, setStatus, getStatus, stopAll, listen, startReconnectWatchdog, isFullyLoaded };
})();

// 다른 모듈에서 전역으로 사용
window.initFirebaseDb = initFirebaseDb;
window.genId = genId;
window.addDoc = addDoc;
window.setDoc = setDoc;
window.updateDoc = updateDoc;
window.deleteDoc = deleteDoc;
window.getDocOnce = getDocOnce;
window.DELETE_FIELD = DELETE_FIELD;
window.genDocNo = genDocNo;
window.batchWrite = batchWrite;
window.bindSaveButton = bindSaveButton;
window.DbEngine = DbEngine;
