// login-page.js — 클로드에서 커넥터를 추가할 때 뜨는 「iERP 로그인·허용」 화면
// 비밀번호는 이 서버로 오지 않는다: 브라우저가 Firebase 에 직접 로그인하고, 그 증표(ID 토큰)만 보낸다.
'use strict';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (o) => JSON.stringify(o).replace(/</g, '\\u003c');

function loginPage({ nonce, request, problem, firebaseConfig }) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>iERP 연결</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;font:15px/1.6 system-ui,"Malgun Gothic",sans-serif;background:#F4F5F7;color:#14161A;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
.card{width:100%;max-width:400px;background:#fff;border:1px solid #DFE2E7;border-radius:14px;padding:26px 24px;box-shadow:0 10px 30px rgba(16,24,40,.08)}
h1{font-size:19px;margin:0 0 4px}.sub{color:#5B6472;font-size:13px;margin:0 0 18px}
label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px}
input,select{width:100%;height:44px;padding:0 12px;border:1px solid #C9CED6;border-radius:10px;font:inherit;background:#fff}
button{width:100%;height:46px;margin-top:16px;border:0;border-radius:10px;font:inherit;font-weight:700;cursor:pointer;background:#4F46E5;color:#fff}
button.ghost{background:#fff;color:#14161A;border:1px solid #C9CED6;margin-top:8px}button:disabled{opacity:.55;cursor:default}
ul{margin:8px 0 0;padding-left:18px;font-size:13.5px}.no{color:#5B6472}.box{background:#F4F5F7;border-radius:10px;padding:12px 14px;margin-top:14px;font-size:13.5px}
.tip{margin:6px 0 0}.err{color:#B42318;font-size:13.5px;margin-top:12px;min-height:20px}[hidden]{display:none!important}
</style></head><body><div class="card">
<h1>iERP 를 클로드에 연결</h1>
${problem ? `<p class="err" id="problem">${esc(problem)}</p><p class="sub">이 창을 닫고 클로드에서 다시 연결해 주세요.</p>` : `
<p class="sub">클로드${request.client_name ? ` (${esc(request.client_name)})` : ''}가 iERP 에 임시 전표를 만들 수 있게 합니다.</p>
<form id="f-login">
  <label for="uid">iERP 아이디</label><input id="uid" autocomplete="username" required>
  <label for="pw">비밀번호</label><input id="pw" type="password" autocomplete="current-password" required>
  <button id="b-login" type="submit">로그인</button>
</form>
<form id="f-allow" hidden>
  <div class="box"><b id="who"></b> 계정으로 로그인했습니다.</div>
  <label>연결되는 회사</label><ul id="co"></ul>
  <p class="sub tip">말할 때 회사 이름을 넣으면 그 회사에 들어갑니다. 예: “겐시스템으로 유니테크에 …”</p>
  <div class="box"><b>클로드가 할 수 있는 것</b>
    <ul><li>회사·거래처·품목의 이름 찾기</li><li>AI 임시 전표 만들기·고치기·버리기</li></ul>
    <b class="no">할 수 없는 것</b>
    <ul class="no"><li>정식 전표 쓰기·고치기·지우기</li><li>단가·원가·재고·매출 합계 보기</li></ul>
  </div>
  <button id="b-allow" type="submit">허용하고 연결</button>
  <button id="b-cancel" type="button" class="ghost">취소</button>
</form>
<p class="err" id="err" role="alert"></p>`}
</div>
${problem ? '' : `<script nonce="${nonce}" src="https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js" integrity="sha384-ajMUFBUFMCyjh8uxJg6bkGcKe9RTolyjwbxB3yES0QQMenP3Oztj/W9vA2SJPcIh" crossorigin="anonymous"></script>
<script nonce="${nonce}" src="https://www.gstatic.com/firebasejs/9.23.0/firebase-auth-compat.js" integrity="sha384-xD1t9dGSVKobUztxDkv6xUI0H4AnFz0NxwlgDJJ7FDlblG9xxr1Z9iauCZuJYj6p" crossorigin="anonymous"></script>
<script nonce="${nonce}">
(function () {
  var REQ = ${json(request)}, CFG = ${json(firebaseConfig)};
  var $ = function (id) { return document.getElementById(id); };
  var err = function (m) { $('err').textContent = m || ''; };
  var idToken = '';
  // iERP 의 auth.js 와 같은 계산이어야 한다
  function safeIdOf(u) { return btoa(encodeURIComponent(u)).replace(/[^a-zA-Z0-9]/g, '_'); }
  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || '처리하지 못했습니다.'); return j; }); });
  }
  if (typeof firebase === 'undefined') { err('로그인 도구를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로 고쳐 주세요.'); return; }
  firebase.initializeApp(CFG);
  var auth = firebase.auth();

  $('f-login').addEventListener('submit', function (e) {
    e.preventDefault(); err('');
    var uid = $('uid').value.trim(), pw = $('pw').value;
    if (!uid || !pw) return;
    $('b-login').disabled = true;
    auth.setPersistence(firebase.auth.Auth.Persistence.NONE) // 이 화면에 로그인을 남기지 않는다
      .then(function () { return auth.signInWithEmailAndPassword(safeIdOf(uid) + '@ierp.local', pw); })
      .then(function (c) { return c.user.getIdToken(); })
      .then(function (t) { idToken = t; return post('/authorize/companies', { id_token: t }); })
      .then(function (r) {
        if (!r.companies.length) throw new Error('이 계정에 회사가 없습니다.');
        $('who').textContent = r.id;
        r.companies.forEach(function (c) { var o = document.createElement('li'); o.textContent = c.name; $('co').appendChild(o); });
        $('f-login').hidden = true; $('f-allow').hidden = false; $('pw').value = '';
      })
      .catch(function (e2) {
        var c = e2 && e2.code;
        // 비밀번호가 틀린 것과 그 밖의 오류(접속 제한 등)를 섞어 말하지 않는다
        var wrong = c === 'auth/wrong-password' || c === 'auth/user-not-found' || c === 'auth/invalid-credential' || c === 'auth/invalid-login-credentials' || c === 'auth/invalid-email' || (c === 'auth/internal-error' && /INVALID_LOGIN_CREDENTIALS/.test(String(e2.message)));
        err(c === 'auth/too-many-requests' ? '잠시 뒤에 다시 해 주세요.' : c === 'auth/network-request-failed' ? '네트워크 연결을 확인해 주세요.' : wrong ? '아이디 또는 비밀번호가 맞지 않습니다.' : c ? '로그인 서버에 연결하지 못했습니다. 관리자에게 알려 주세요. (' + c + ')' : e2.message);
        $('b-login').disabled = false;
      });
  });

  $('f-allow').addEventListener('submit', function (e) {
    e.preventDefault(); err('');
    $('b-allow').disabled = true;
    post('/authorize/approve', { id_token: idToken, request: REQ })
      .then(function (r) { auth.signOut(); location.replace(r.redirect); })
      .catch(function (e2) { err(e2.message); $('b-allow').disabled = false; });
  });

  $('b-cancel').addEventListener('click', function () {
    auth.signOut();
    var u = new URL(REQ.redirect_uri);
    u.searchParams.set('error', 'access_denied');
    if (REQ.state) u.searchParams.set('state', REQ.state);
    location.replace(u.toString());
  });
})();
</script>`}
</body></html>`;
}

module.exports = { loginPage };
