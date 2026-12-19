// ══════════════════════════════════════════════════════════════
// ai-chat.js — 말(글·마이크)로 매출·매입 전표 넣기
// iERP 2.0
//
// 흐름: 말한다 → 중계 서버(Firebase Functions, functions/index.js)가 Claude 에 물어
//       전표 초안을 돌려준다 → 「AI 임시 전표」로 저장(aiDrafts) → 사람이 「확인」을 누르면
//       기존 매출·매입 입력 화면이 그 내용으로 열리고, 거기서 저장해야 정식 전표가 된다.
//
// 임시 전표는 따로 떨어진 곳(aiDrafts)에 있어서 재고·매출 합계·원장·홈택스 엑셀에 들어가지 않는다.
// 전표번호 채번·FIFO 원가·재고 확인은 전부 기존 save() 가 한다 — 여기서는 장부를 건드리지 않는다.
//
// 데이터 경로: users/{safeId}/companies/{companyId}/aiDrafts/{id}
// AI 에 보내는 것: 거래처 id·이름, 품목 id·이름·규격, 말한 내용. 단가·원가·재고는 보내지 않는다.
// ══════════════════════════════════════════════════════════════

const AiChat = (function () {
  const ENDPOINT = 'https://asia-northeast3-ierpv2.cloudfunctions.net/aiChat';
  const KIND_LABEL = { sale: '매출', purchase: '매입' };

  let drafts = [];        // aiDrafts 구독 결과
  let unsubscribe = null;
  let turns = [];         // 화면에 보이는 대화 [{role, text, draftId?}]
  let activeDraftId = null; // 지금 대화에서 고치고 있는 임시 전표
  let busy = false;
  let recog = null;

  function path() {
    const { currentUser } = getAuthState();
    return `users/${currentUser.safeId}/companies/${curCompanyId()}/aiDrafts`;
  }

  // ── 화면 뼈대 ─────────────────────────────────────────────
  function init() {
    if (document.getElementById('ai-fab')) return;
    const wrap = document.createElement('div');
    wrap.id = 'ai-root';
    wrap.hidden = true; // 로그인한 뒤(startListening)에만 보인다
    wrap.innerHTML = `
      <button type="button" class="ai-fab" id="ai-fab" title="말로 전표 넣기 (AI)" aria-label="말로 전표 넣기">
        <span>AI</span><span class="ai-fab-badge" id="ai-fab-badge" hidden>0</span>
      </button>
      <div class="ai-panel" id="ai-panel" hidden role="dialog" aria-label="AI 전표 입력">
        <div class="ai-head">
          <b>말로 전표 넣기</b>
          <span class="ai-head-sub" id="ai-head-sub"></span>
          <button type="button" class="ai-x" id="ai-close" aria-label="닫기">✕</button>
        </div>
        <div class="ai-body" id="ai-body"></div>
        <div class="ai-pending" id="ai-pending"></div>
        <div class="ai-input">
          <button type="button" class="ai-mic" id="ai-mic" title="마이크로 말하기" aria-label="마이크로 말하기">🎤</button>
          <textarea id="ai-text" rows="1" maxlength="1000" placeholder="예) 유니테크에 MR-J4-10B 2대 매출, 단가 35만 원"></textarea>
          <button type="button" class="ls-btn-primary ai-send" id="ai-send">보내기</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);

    document.getElementById('ai-fab').addEventListener('click', () => toggle());
    document.getElementById('ai-close').addEventListener('click', () => toggle(false));
    document.getElementById('ai-send').addEventListener('click', () => send());
    const ta = document.getElementById('ai-text');
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });
    initMic();
    renderBody();
    renderPending();
  }

  function toggle(open) {
    const p = document.getElementById('ai-panel');
    const show = open === undefined ? p.hidden : open;
    p.hidden = !show;
    document.body.classList.toggle('ai-open', show);
    if (show) document.getElementById('ai-text').focus();
    else stopMic();
  }

  // ── 마이크 (브라우저 음성 인식) ───────────────────────────
  function initMic() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const btn = document.getElementById('ai-mic');
    if (!SR) { btn.hidden = true; return; } // 지원하지 않는 브라우저는 글로만
    btn.addEventListener('click', () => {
      if (recog) { stopMic(); return; }
      const ta = document.getElementById('ai-text');
      const r = new SR();
      r.lang = 'ko-KR';
      r.interimResults = true;
      r.continuous = false;
      let finalText = '';
      r.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }
        ta.value = (finalText + interim).trim();
      };
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') addTurn('assistant', '마이크 사용이 막혀 있습니다. 브라우저 주소창의 마이크 권한을 허용해 주세요.');
        else if (e.error !== 'aborted' && e.error !== 'no-speech') addTurn('assistant', '음성을 알아듣지 못했습니다. 다시 눌러 말씀해 주세요.');
      };
      r.onend = () => {
        recog = null;
        btn.classList.remove('on');
        // 말이 끝나면 바로 보낸다 — 잘못 알아들어도 임시 전표라 장부에는 들어가지 않는다.
        if (finalText.trim()) send();
      };
      recog = r;
      btn.classList.add('on');
      try { r.start(); } catch (err) { recog = null; btn.classList.remove('on'); }
    });
  }
  function stopMic() { if (recog) { try { recog.stop(); } catch (e) { /* 이미 멈춤 */ } } }

  // ── 대화 ──────────────────────────────────────────────────
  function addTurn(role, text, draftId) {
    turns.push({ role, text, draftId: draftId || null });
    if (turns.length > 60) turns = turns.slice(-60);
    renderBody();
  }

  async function callServer(payload) {
    const user = firebase.auth().currentUser;
    const token = user && user.getIdToken ? await user.getIdToken() : '';
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ data: payload })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      const msg = (body.error && body.error.message) || '';
      // 서버가 한국어 안내문을 준 경우만 그대로 보여 주고, 나머지는 일반 문구로 바꾼다.
      throw new Error(/[가-힣]/.test(msg) ? msg : `AI 서버가 응답하지 않습니다 (${res.status}). 잠시 뒤에 다시 해 주세요.`);
    }
    return body.result || {};
  }

  async function send() {
    const ta = document.getElementById('ai-text');
    const text = ta.value.trim();
    if (!text || busy) return;
    ta.value = '';
    busy = true;
    document.getElementById('ai-send').disabled = true;
    const history = turns.slice(-8).map((t) => ({ role: t.role, text: t.text }));
    addTurn('user', text);
    setThinking(true);
    try {
      const cur = drafts.find((d) => d.id === activeDraftId) || null;
      const out = await callServer({
        text,
        today: todayStr(),
        history,
        draft: cur ? toServerDraft(cur) : null,
        customers: CustomersModule.getCache().map((c) => ({ id: c.id, name: c.name })),
        products: ProductsModule.getCache().map((p) => ({ id: p.id, name: p.name, spec: p.spec || '' }))
      });
      let draftId = null;
      if (out.action === 'draft' && out.draft) draftId = await saveDraft(out.draft, text, out.target === 'update' ? cur : null);
      addTurn('assistant', out.reply || (draftId ? '임시 전표를 만들었습니다.' : '다시 말씀해 주세요.'), draftId);
    } catch (e) {
      addTurn('assistant', e.message || 'AI 처리 중 오류가 났습니다.');
    } finally {
      busy = false;
      setThinking(false);
      document.getElementById('ai-send').disabled = false;
    }
  }

  function setThinking(on) {
    const b = document.getElementById('ai-body');
    let el = document.getElementById('ai-thinking');
    if (on && !el) { el = document.createElement('div'); el.id = 'ai-thinking'; el.className = 'ai-msg ai-assistant ai-thinking'; el.textContent = '전표를 만드는 중…'; b.appendChild(el); b.scrollTop = b.scrollHeight; }
    if (!on && el) el.remove();
  }

  // ── 임시 전표 ─────────────────────────────────────────────
  /** AI 가 준 초안을 화면 자료로 다시 맞춘다 — id 는 실제 목록에 있을 때만 믿는다. */
  function normalize(d) {
    const kind = d.kind === 'purchase' ? 'purchase' : 'sale';
    const customers = CustomersModule.getCache();
    const products = ProductsModule.getCache();
    const partner = customers.find((c) => c.id === d.partner_id) || null;
    const recent = partner ? EntryUIRecent(kind, partner.id) : new Map();
    const items = (Array.isArray(d.items) ? d.items : []).slice(0, 50).map((it) => {
      const p = products.find((x) => x.id === it.product_id) || null;
      const name = p ? p.name : String(it.name || '').trim();
      const spec = p ? (p.spec || '') : String(it.spec || '').trim();
      let qty = Math.abs(rawNum(it.qty)) || 1;
      if (kind === 'sale' && it.is_return) qty = -qty; // 매출 화면의 반품 표시와 같은 방식(음수)
      let unitPrice = rawNum(it.unit_price);
      let priceFrom = 'said';
      if (!(unitPrice >= 0) || it.unit_price === -1) {
        const r = recent.get(name + '|' + spec);
        if (r) { unitPrice = r.price; priceFrom = 'recent'; }
        else if (kind === 'sale' && p && rawNum(p.price) > 0) { unitPrice = rawNum(p.price); priceFrom = 'base'; }
        else { unitPrice = 0; priceFrom = 'none'; }
      }
      return { item: name, spec, qty, unitPrice, productId: p ? p.id : '', priceFrom };
    }).filter((it) => it.item);
    return {
      kind,
      date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : todayStr(),
      partnerId: partner ? partner.id : '',
      partnerName: partner ? partner.name : String(d.partner_name || '').trim(),
      items,
      memo: String(d.memo || '').slice(0, 200)
    };
  }
  // entry-ui.js 의 거래처별 최근 단가와 같은 계산 (그 함수는 밖으로 내놓지 않아 여기서 다시 센다)
  function EntryUIRecent(kind, partyId) {
    const m = new Map();
    const rows = kind === 'sale'
      ? SalesModule.getCache().filter((r) => r.buyerId === partyId && rawNum(r.qty) > 0)
      : PurchaseModule.getCache().filter((r) => r.vendorId === partyId && rawNum(r.qty) > 0);
    rows.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .forEach((r) => { const k = (r.item || '') + '|' + (r.spec || ''); if (!m.has(k)) m.set(k, { price: rawNum(r.unitPrice) }); });
    return m;
  }

  function toServerDraft(d) {
    return {
      kind: d.kind, date: d.date, partner_id: d.partnerId || '', partner_name: d.partnerName || '', memo: d.memo || '',
      items: (d.items || []).map((it) => ({
        product_id: it.productId || '', name: it.item, spec: it.spec || '', qty: Math.abs(rawNum(it.qty)),
        unit_price: it.priceFrom === 'said' ? rawNum(it.unitPrice) : -1, is_return: rawNum(it.qty) < 0
      }))
    };
  }

  async function saveDraft(raw, said, cur) {
    const n = normalize(raw);
    if (!n.items.length) throw new Error('품목을 알아듣지 못했습니다. 품목과 수량을 다시 말씀해 주세요.');
    if (cur) {
      activeDraftId = cur.id;
      // 같은 전표를 고친 것 — 내가 한 말은 이어 붙여 무엇을 바꿨는지 남긴다
      const saidAll = (cur.said ? cur.said + ' → ' : '') + said;
      await updateDoc(path(), cur.id, { ...n, said: saidAll.slice(-600) });
      return cur.id;
    }
    const ref = await addDoc(path(), { ...n, said: said.slice(0, 600) });
    activeDraftId = ref.id;
    return ref.id;
  }

  async function discard(id) {
    if (!confirm('이 임시 전표를 버릴까요? (장부에는 아무것도 들어가지 않았습니다)')) return;
    await deleteDoc(path(), id);
    if (activeDraftId === id) activeDraftId = null;
  }

  /** 「확인」 — 기존 입력 화면을 이 내용으로 연다. 거기서 저장을 눌러야 정식 전표가 된다. */
  function confirmDraft(id) {
    const d = drafts.find((x) => x.id === id);
    if (!d) return;
    toggle(false);
    LayoutShell.navigate(d.kind === 'purchase' ? 'purchase' : 'sales');
    (d.kind === 'purchase' ? PurchaseModule : SalesModule).startFromDraft(d);
  }

  /** 매출·매입 화면에서 임시 전표를 정식 저장한 직후 불린다. */
  async function draftConfirmed(id) {
    if (activeDraftId === id) activeDraftId = null;
    try { await deleteDoc(path(), id); } catch (e) { console.error('[AI 임시 전표 지우기 실패]', e); }
  }

  // ── 그리기 ────────────────────────────────────────────────
  const PRICE_NOTE = { recent: '최근 거래 단가', base: '품목 기준단가', none: '단가 없음 — 확인 때 넣어 주세요' };

  function cardHtml(d, withSaid) {
    const sub = d.items.reduce((s, it) => s + rawNum(it.qty) * rawNum(it.unitPrice), 0);
    const vat = Math.round(sub * 0.1);
    const rows = d.items.map((it) => `
      <tr>
        <td>${escapeHtml(it.item)}${it.spec ? ` <span class="ai-dim">${escapeHtml(it.spec)}</span>` : ''}${it.productId ? '' : ' <span class="ai-warn">새 품목</span>'}</td>
        <td class="r">${fmtNum(it.qty)}</td>
        <td class="r">${fmtNum(it.unitPrice)}${PRICE_NOTE[it.priceFrom] ? `<div class="ai-note">${PRICE_NOTE[it.priceFrom]}</div>` : ''}</td>
      </tr>`).join('');
    return `
      <div class="ai-card" data-draft="${escapeHtml(d.id)}">
        <div class="ai-card-top"><span class="ai-tag ai-tag-${d.kind}">AI 임시 · ${KIND_LABEL[d.kind]}</span><span class="ai-dim">${escapeHtml(d.date)}</span></div>
        ${withSaid && d.said ? `<div class="ai-said"><span class="ai-dim">내가 한 말</span> ${escapeHtml(d.said)}</div>` : ''}
        <div class="ai-partner">${escapeHtml(d.partnerName || '(거래처 없음)')}${d.partnerId ? '' : ' <span class="ai-warn">등록 안 된 거래처</span>'}</div>
        <table class="ai-items"><thead><tr><th>품목</th><th class="r">수량</th><th class="r">단가</th></tr></thead><tbody>${rows}</tbody></table>
        <div class="ai-total">공급가액 ${fmtNum(sub)} + 부가세 ${fmtNum(vat)} = <b>${fmtNum(sub + vat)}</b></div>
        ${d.memo ? `<div class="ai-dim">비고: ${escapeHtml(d.memo)}</div>` : ''}
        <div class="ai-actions">
          <button type="button" class="ls-btn-primary" data-act="confirm">확인</button>
          <button type="button" data-act="discard">버리기</button>
        </div>
        <div class="ai-note">확인을 누르면 입력 화면이 열립니다. 거기서 저장해야 정식 전표가 되고, 그 전에는 재고·합계에 들어가지 않습니다.</div>
      </div>`;
  }

  function bindCards(root) {
    root.querySelectorAll('.ai-card').forEach((card) => {
      const id = card.getAttribute('data-draft');
      card.querySelector('[data-act="confirm"]').addEventListener('click', () => confirmDraft(id));
      card.querySelector('[data-act="discard"]').addEventListener('click', () => discard(id));
    });
  }

  function renderBody() {
    const b = document.getElementById('ai-body');
    if (!b) return;
    if (!turns.length) {
      b.innerHTML = `<div class="ai-hello">거래를 말이나 글로 알려 주세요.<br>
        <span class="ai-dim">「유니테크에 MR-J4-10B 2대 매출, 단가 35만 원」<br>「어제 오성에서 케이블 10개 매입, 개당 1만 2천 원」<br>만든 뒤 「수량 3대로 바꿔」 처럼 고칠 수 있습니다.</span></div>`;
      return;
    }
    // 같은 임시 전표를 여러 번 고쳤으면 카드는 마지막 대답 밑에 한 번만 보인다
    const lastAt = new Map();
    turns.forEach((t, i) => { if (t.draftId) lastAt.set(t.draftId, i); });
    b.innerHTML = turns.map((t, i) => {
      const d = t.draftId && lastAt.get(t.draftId) === i ? drafts.find((x) => x.id === t.draftId) : null;
      return `<div class="ai-msg ai-${t.role}">${escapeHtml(t.text)}</div>${d ? cardHtml(d, true) : ''}`;
    }).join('');
    bindCards(b);
    b.scrollTop = b.scrollHeight;
  }

  function renderPending() {
    const box = document.getElementById('ai-pending');
    if (!box) return;
    const shown = new Set(turns.map((t) => t.draftId).filter(Boolean));
    const rest = drafts.filter((d) => !shown.has(d.id));
    box.innerHTML = rest.length ? `<details ${turns.length ? '' : 'open'}><summary>확인을 기다리는 임시 전표 ${rest.length}건</summary>${rest.map((d) => cardHtml(d, true)).join('')}</details>` : '';
    bindCards(box);

    const badge = document.getElementById('ai-fab-badge');
    badge.hidden = !drafts.length;
    badge.textContent = String(drafts.length);
    document.getElementById('ai-head-sub').textContent = drafts.length ? `임시 전표 ${drafts.length}건` : '';
    renderBanners();
  }

  /** 매출·매입 화면 맨 위에 "확인을 기다리는 임시 전표"를 알린다 (목록 표에는 섞지 않는다). */
  function renderBanners() {
    [['sales', 'sale'], ['purchase', 'purchase']].forEach(([panel, kind]) => {
      const host = document.getElementById('panel-' + panel);
      if (!host) return;
      let el = host.querySelector(':scope > .ai-banner');
      const n = drafts.filter((d) => d.kind === kind).length;
      if (!n) { if (el) el.remove(); return; }
      if (!el) {
        el = document.createElement('button');
        el.type = 'button';
        el.className = 'ai-banner';
        el.addEventListener('click', () => toggle(true));
        host.insertBefore(el, host.firstChild);
      }
      el.textContent = `AI 임시 ${KIND_LABEL[kind]} 전표 ${n}건이 확인을 기다립니다 — 눌러서 보기 (확인 전에는 아래 목록·재고·합계에 들어가지 않습니다)`;
    });
  }

  // ── 구독 / 정리 ───────────────────────────────────────────
  function startListening() {
    if (unsubscribe) unsubscribe();
    document.getElementById('ai-root').hidden = false;
    turns = []; activeDraftId = null; drafts = [];
    renderBody(); renderPending();
    unsubscribe = DbEngine.listen(path(), {
      orderBy: { field: 'createdAt', direction: 'desc' },
      onData: (docs) => { drafts = docs; renderBody(); renderPending(); }
    });
  }

  function clearData() {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    drafts = []; turns = []; activeDraftId = null;
    renderBody(); renderPending();
    toggle(false);
    document.getElementById('ai-root').hidden = true;
  }

  return { init, startListening, clearData, draftConfirmed, toggle, getDrafts: () => drafts };
})();
