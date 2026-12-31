# 변경 기록

## 2026-12-31 매출·견적서 「할인」 단추

- 매출 입력 화면 「− 할인」: 깎을 금액만 적으면 전표에 할인 줄이 생긴다. 기본은 「합계에서 빼기(부가세 포함)」, 「공급가액에서 빼기」로 바꿀 수 있다.
- 저장은 수량 -1, isReturn=false, isDiscount=true, discountAmt, discountIncl. 품목·재고·원가와 연결하지 않고 전표번호는 S 그대로(반품 G 아님).
- 견적서에도 같은 단추(기본은 공급가액에서 빼기). 견적서에는 「할인」과 금액만 찍히고, 매출로 넘기면 할인 줄도 그대로 넘어간다. 줄 모양·계산은 js/entry-ui.js 한 곳.
- 할인 줄이 없는 전표의 계산과 저장은 바뀌지 않았다.

## 2026-12-30 휴대폰 재고 입출고 (scan.html)

- 휴대폰에서 바코드·QR 을 찍어 입고/출고. 카메라, 블루투스 바코드 리더, 손 입력 모두 됨. 로그인·회사는 iERP 와 같음.
- 「마침」 → 임시 전표(aiDrafts, source:'scan') 1장. 재고 수량에는 바로 반영하고, iERP 에서 확인·저장하면 정식 매입·매출 전표가 된다(두 번 세지 않음: 저장 줄의 draftId).
- 라벨 ↔ 품목은 처음 한 번 고르면 기억(labelMap). 시리얼은 serialMoves 에만 — 거래명세서에 나가지 않음.
- 재고 계산은 functions/lib/stock-calc.js 한 곳. **화면과 함께 커넥터(functions)도 배포해야** 클로드의 재고 답이 화면과 같다.
- 보안 규칙 변경 없음. 인식 라이브러리 vendor/zxing-wasm 3.1.9 (MIT).
- 시험: e2e/scan.spec.js, functions/test/scan.test.js

## 2026-12-22 — 클로드 커넥터 재고 조회 (읽기 전용)

작업지시서: 「iERP 커넥터 — 재고 조회 기능 추가」

### 무엇이 바뀌었나
- **재고 계산을 한 곳으로**: `functions/lib/stock-calc.js` (새 파일)
  - `computeStock(products, purchases, sales)`: 현재고, 입고·출고 합, 재고금액(FIFO), FIFO 평균 단가, 마지막 입고일·출고일, 재고 부족 여부
  - `lotsOf(product, purchases)`: FIFO 뱃치. 예전 `fifo.js getLots` 와 같다
  - `isLow(row)`: 재고 부족. 예전 대시보드 기준과 같다 (0 이하, 또는 안전재고가 있고 그 이하)
  - 규칙은 예전 `stock.js` 그대로다.
    - 현재고 = 초기재고 + 매입 합 − 매출 합 (반품은 음수 수량)
    - 줄 맞추기 = productId, 없으면 품목명+규격
    - legacy 줄은 뺀다
  - Functions 는 `functions/` 폴더만 올라가므로 파일을 이곳에 두고, 화면도 이 파일을 `<script>` 로 그대로 불러온다. 복사본이 없어 화면과 커넥터 숫자가 갈라질 수 없다.
- **화면**
  - `js/stock.js`, `js/fifo.js`, `js/dashboard.js` 가 위 함수를 쓴다. 계산식은 바뀌지 않았다.
  - `index.html` 에 스크립트 한 줄을 넣고 캐시 버전을 202612220002 로 올렸다.
- **커넥터 도구 2개 추가** (`functions/tools.js`, 둘 다 `readOnlyHint: true`, 설명에 "읽기 전용" 명시)
  - `get_stock(company, query, limit=10, 최대 50)`
    - 품목 코드·이름·규격·부르는 이름으로 찾는다. 하이픈·띄어쓰기는 무시한다 (`HGKR43` = `HG-KR43`).
    - 돌려주는 값: `product_id`, `code`, `name`, `spec`, `unit`, `qty`, `safety_qty`(있을 때만), `low_stock`, `last_in`, `last_out`
    - 없는 품목이면 빈 목록과 안내 문구를 돌려준다.
  - `list_low_stock(company, limit=20)`: 대시보드 「재고부족 품목」과 같은 기준이며, 재고가 적은 순으로 돌려준다.
- **저장소** (`functions/store.js`): `listStockSources` 를 추가했다.
  - 품목, 매입, 매출 가운데 재고 계산에 필요한 칸만 `select` 로 읽는다.
  - 거래처, 금액, 원가, 메모 칸은 읽지 않는다.
  - 쓰기는 없다.
- **서버 안내문**: "재고는 볼 수 있고 고칠 수 없다. 장부(매출·매입 내역)와 단가·원가는 볼 수 없다"로 고쳤다.
- 인증 방식과 `firestore.rules` 는 바꾸지 않았다.

### 일부러 하지 않은 것 (확인 필요)
- **`fifo_unit_cost`(FIFO 평균 단가)** 는 계산까지만 만들고 클로드에게 보내지 않는다. `tools.js` 의 `SHOW_FIFO_UNIT_COST = false` 로 꺼 두었다.
- 까닭은 두 가지다.
  - 작업지시서 4-4번에 "단가는 여전히 볼 수 없다"고 되어 있다.
  - "원가를 AI 에 보내지 않는다"는 기존 원칙이 있다.
- 켜려면 이 값만 `true` 로 바꾸면 된다.

### 재고를 바꾸는 경로가 없음
- 쓰기 도구는 `create_draft`, `update_draft`, `discard_draft` (aiDrafts) 셋뿐이다. 시험에서 이 목록을 확인한다.
- `get_stock` 과 `list_low_stock` 을 부른 앞뒤로 품목·매입·매출 자료가 1바이트도 바뀌지 않는 것을 확인했다 (메모리 저장소, 모의 Firestore 둘 다).

### 시험
- `functions`: `npm test` 8개, 모의 Firestore `npm run test:emu` 2개
  - 같은 이름·다른 규격이 따로 나오는지
  - 다른 회사·다른 계정 품목이 섞이지 않는지
  - 없는 품목이면 빈 결과와 안내가 나오는지
  - 반품과 legacy 줄 처리
  - 단가·원가·거래처가 나가지 않는지, 읽어 오지도 않는지
- E2E 「재고 조회 커넥터: 재고현황 화면 숫자와 get_stock 결과가 품목 13개 모두 같다」
  - 진짜 앱 화면(가짜 Firebase)의 재고현황 표를 읽는다.
  - 같은 자료로 `get_stock` 을 부른다.
  - 둘을 품목마다 맞대어 본다.

#### 화면 대 커넥터 비교표 (시험 자료, 2026-12-22)

| 품목코드 | 품목명 | 규격 | 화면 현재고 | get_stock qty | 화면 상태 | low_stock | 일치 |
|---|---|---|---:|---:|---|---|---|
| SV-043 | HG-KR43 | 신품 | 4 | 4 | 정상 | false | 예 |
| SV-043R | HG-KR43 | 리퍼 | 3 | 3 | 정상 | false | 예 |
| J4-10 | MR-J4-10B | 100W | 10 | 10 | 정상 | false | 예 |
| J4-20 | MR-J4-20B | 200W | 0 | 0 | 재고없음 | true | 예 |
| CB-3 | 케이블 | 3m | 6 | 6 | 정상 | false | 예 |
| CB-5 | 케이블 | 5m | 5 | 5 | 정상 | false | 예 |
| Q03 | Q03UDECPU | | 1 | 1 | 정상 | false | 예 |
| R4 | QJ71C24N-R4 | | 2 | 2 | 정상 | false | 예 |
| KR13 | HG-KR13 | | 10 | 10 | 정상 | false | 예 |
| FX5U | FX5U-32MT/ES | | -2 | -2 | 재고없음 | true | 예 |
| GT25 | GT2510-VTBA | | 2 | 2 | 재고부족 | true | 예 |
| 64AD | AJ65SBT-64AD | | 1 | 1 | 정상 | false | 예 |
| J5-40G | MR-J5-40G-N1 | | 0 | 0 | 재고없음 | true | 예 |

시험 자료에 넣은 경우
- 반품(SV-043, 64AD)
- productId 없는 줄을 이름+규격으로 맞추기(SV-043R, CB-3, CB-5)
- 과거 원장 legacy 줄(Q03)
- 재고보다 많이 판 품목(FX5U)
- 안전재고 경계(GT25)
- 움직임 없는 품목(J5-40G)
- 화면에서 직접 입력한 매출 1건(J4-10)과 매입 1건(R4)

### 배포 전 남은 일
- 운영 자료로 비교하기: 배포한 뒤 클로드 앱에서 품목 몇 개를 물어 재고현황 화면과 맞대어 본다.
- 배포는 두 가지다.
  - 화면: GitHub Pages, main 푸시
  - 커넥터: `firebase deploy --only functions:ierpMcp --project ierpv2 --account …`
