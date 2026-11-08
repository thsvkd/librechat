# ai.thsvkd.dev — 결제·구독·토큰 제한·라우팅 설계

Status: **설계 확정** (2026-11-07 — §9 결정 반영) · 구현 트랙 §6 착수 대기
Scope: LibreChat 포크(cm5-1, ai.thsvkd.dev) + llm-gateway(Mac Studio) + 동시 진행 사업
원칙: 코드 수정 없음. 이 문서는 설계이며, 구현은 §6 병렬 트랙 순서대로 진행한다.

---

## 0. 근거 (현재 상태 실측)

| 항목 | 사실 | 출처 |
|---|---|---|
| 크레딧 잔액 | 내장. `balanceSchema`(startBalance 기본 20000, autoRefill, refillMode add/reset, reservationTtlMs) | `packages/data-schemas/src/methods/transaction.ts`, `packages/api/src/middleware/balance.ts` |
| 잔액 갱신 | `updateBalance({user, incrementValue})` — CAS 재시도 루프(10회), 낙관적 동시성 | `transaction.ts:242` |
| 충전 컨텍스트 | autoRefill은 `context:'autoRefill'`, 리셋은 `'balanceReset'` 기록 — 결제충전도 같은 패턴 사용 | `transaction.ts:330,368` |
| 등록 게이트 | `POST /api/auth/register`: registerLimiter → checkBan → **checkInviteUser** → **validateRegistration**(`ALLOW_REGISTRATION` env) | `api/server/routes/auth.js:97-105`, `api/server/middleware/validateRegistration.js` |
| 초대 토큰 | 이미 존재: `createInvite(email)`/`getInvite(token,email)`, 7일 TTL, 토큰 해시 저장 | `packages/api/src/auth/invite.ts` |
| 도메인 제한 | `registration.allowedDomains` — 소셜로그인 체크는 있으나 일반 register 체인에는 미적용 | `api/server/middleware/checkDomainAllowed.js` |
| 결제 | 없음. Stripe/Toss 의존성 0건, upstream #4314 open | package.json |
| LLM 라우팅 | **llm-gateway 보유**: 발급형 키(HMAC), scope, 만료, 취소, rpm/rpd/tpd, 키별 동시성, GPU 큐+429 | Mac Studio `~/Workspace/llm-gateway` README |
| 연결 방식 | cm5-1 LibreChat → `MACSTUDIO_API_KEY`(게이트웨이 키) → tailnet :8445 / `ai-api.thsvkd.dev` | `homelab-deploy/cm5-1/librechat/librechat.yaml:62` |
| Toss V2 흐름 | 클라 `requestPayment` → 서버 `/v1/payments/confirm`(secret key, Basic `base64(sk:)`) → webhook 보조 | docs.tosspayments.com LLM quick reference |
| Toss 서명 검증 | `tosspayments-webhook-signature`(여러 개 가능) + `tosspayments-webhook-transmission-time`을 **시크릿 키**로 HMAC-SHA256. 재시도는 `eventId`로 중복 제거 | webhook-events 문서 |
| Toss 자동결제 | SDK 방식: `requestBillingAuth` → `/v1/billing/authorizations/issue` → `/v1/billing/{billingKey}`. confirm 플로우와 별개, 서버 전용 | quick reference §5.D |

**결론: "토큰 사용량 제한"과 "키 풀 라우팅"은 이미 있다. 새로 만드는 것은 (a) 결제→크레딧 충전, (b) 등록 정원/초대 운영, (c) 구독 상태뿐이다.**

---

## 1. 목표와 비목표

**목표**
1. 외부인이 ai.thsvkd.dev에 가입·결제하고 채팅할 수 있다 (최대 10명 정원).
2. 구독/충전 금액만큼 크레딧이 지급되고, 소진되면 채팅이 막히고 충전 안내가 뜬다.
3. 결제 취소/환불 시 잔액과 구독 상태가 일관되게 회수된다.
4. 모델 트래픽은 llm-gateway 경유(키 풀·레이트리밋·큐)를 유지한다.

**비목표 (이번 단계에서 하지 않음)**
- 자체 API 키 풀 라우터를 LibreChat에 만들지 않는다 (llm-gateway가 이미 함).
- 멀티 테넌트/조직 과금, 부가세 자동화, 세무 시스템 연동.
- 결제 데이터(카드/계좌) 보유 — PG 위임, LibreChat에는 opaque 식별자만 저장.

---

## 2. 도메인 모델

### 2.1 크레딧 통화 (단일 화폐)
- **1 credit = 1 토큰**(기존 `tokenCredits` 및 startBalance=20000 관례 유지). 모델 가중치는 v1에서는 없음(전 모델 동일 단가), 게이트웨이 원가와 큰 괴리가 생기면 v2에서 `endpointTokenConfig` 가격표로 보정.
- 가격 앵커(변경 가능, §9-D): Premium 월 9,900원 = 2,000,000 크레딧. Free 가입 즉시 20,000(=startBalance).

### 2.2 신규 컬렉션 (`packages/data-schemas`)
```
billingOrder        // merchant 주문대장 — 결제의 단일 진실
  orderId       string unique     // "lc_<userId8>_<ulid>" (6~64자 규칙 충족, 예측불가 접미)
  userId        ObjectId indexed
  kind          'topup' | 'subscription'
  planId?       string            // subscription이면 티어 id
  amountKrw     number            // 서버가 찍은 금액 — confirm 시 이것만 신뢰
  credits       number            // 지급 예정 크레딧
  status        'pending' | 'confirmed' | 'credited' | 'failed' | 'canceled'
  creditedTxId? string            // 중복 지급 방지: 크레딧 지급 트랜잭션 id
  createdAt / updatedAt

billingEvent        // webhook 원본 —冪등 처리와 감사
  eventId       string unique sparse   // PAYMENT_STATUS_CHANGED는 eventId 없음 → orderId+status로 dedupe
  type          string                 // PAYMENT_STATUS_CHANGED | CANCELED_PAYMENT | ...
  payload       mixed (sanitize)       // 주문/상태 외 원본 보존, PII(구매자명·전화)는 저장하지 않음
  processedAt   Date?

billingSubscription // 구독 상태 (Phase C)
  userId        ObjectId indexed
  planId        string
  status        'active' | 'past_due' | 'canceled'
  billingKey    string                 // opaque, 200자 컬럼 — 접두/형식 검증 금지
  customerKey   string                 // = 사용자 UUID (22~50자 규칙)
  periodEnd     Date
  failCount     number
```

**상태 머신(order)**: `pending → confirmed → credited` / `pending|confirmed → failed` / `credited → canceled(부분취소 추적)`.
**크레딧 지급은 `confirmed → credited` 전이에서만, 조건부 원자 업데이트(`findOneAndUpdate({status:'confirmed', creditedTxId:null}, …)`)로 1회만.** webhook/confirm 양쪽이 같은 전이를 노려도 이중 지급 불가.

### 2.3 요금제 정의 — configSchema (AGENTS.md 규칙 준수)
`packages/data-provider/src/config.ts`에 `billingSchema` 신설, `librechat.yaml`:
```yaml
billing:
  enabled: true
  currency: KRW
  plans:
    - id: topup-small
      kind: topup
      amountKrw: 5000
      credits: 900000
    - id: premium-monthly
      kind: subscription
      amountKrw: 9900
      credits: 2000000        # 매 주기 리필(reset 방식)
      periodDays: 31
  freeStartCredits: 20000     # balance.startBalance와 일치시킬 것
```
시크릿(sk_*, security key, 게이트웨이 admin 토큰)은 yaml 금지 — env만 (`TOSS_SECRET_KEY`, `TOSS_WEBHOOK_SECURITY_KEY`, `LLM_GATEWAY_ADMIN_TOKEN`).

---

## 3. 모듈 경계 (AGENTS.md 계약)

```
packages/api/src/billing/            # 순수 TS, DI. express/Mongoose import 없음
  orders.ts        # createOrder(userId, planId) → {orderId, amountKrw, credits}
                   #   주문 생성 시 금액·크레딧을 서버가 고정(클라 금액 신뢰 금지)
  confirm.ts       # confirmPayment(paymentKey, orderId): 서버 저장 금액으로 /v1/payments/confirm
                   #   → 검증 후 grantCredits. 실패는 typed result { ok:false, code }
  credits.ts       # grantCredits(order) — deps로 updateBalance/createTransaction 주입,
                   #   creditedTxId 원자 전이로 1회 지급 보장. 환불 회수는 음수 increment + Transactions 기록
  webhook.ts       # verifySignature(rawBody, sigHeader, transmissionTime, securityKey) — timing-safe
                   #   + parseEvent → 주문 상태 전이 판정(재조회 지시 포함)
  toss.ts          # TossClient 인터페이스 + fetch 구현(Basic base64(sk:), Idempotency-Key UUIDv4)
  subscription.ts  # Phase C: billing key 발급/청구/연체 상태 머신
packages/data-schemas/src/methods/billing.ts   # order/event/subscription CRUD, Mongoose 타입 노출 금지
api/server/routes/billing.js         # wiring만. webhook 라우트는 express.raw BEFORE 전역 json parser
client/…Billing                      # 결제 위젯 페이지 + 충전 UI (React Query, keys.ts에 키 정의)
```

실패 계약: 결제 검증 실패·금액 불일치는 caller가 처리하는 typed discriminated result, DB/네트워크 장애는 throw → 요청 경계에서 기존 에러 컨벤션으로. 클라이언트에는 안정 코드(`payment_amount_mismatch`, `webhook_invalid_signature`, …)만 노출, 원문 에러/키/본문 절대 전달 금지(`getSafeErrorMetadata`).

---

## 4. 핵심 플로우

### 4.1 1회성 충전 (Phase B — Toss V2, checkout-page/payment-window)
```mermaid
sequenceDiagram
  participant C as client(결제페이지)
  participant S as api/billing
  participant T as Toss Payments
  C->>S: POST /api/billing/orders {planId} (JWT)
  S-->>C: orderId, amountKrw, clientKey
  C->>T: requestPayment(payment-window, orderId, amount)
  T-->>C: successUrl?paymentKey&orderId&amount
  C->>S: POST /api/billing/confirm {paymentKey, orderId}
  S->>T: POST /v1/payments/confirm (서버 저장 금액, Idempotency-Key)
  T-->>S: DONE
  S->>S: order confirmed→credited, updateBalance(+credits)
  S-->>C: { ok, credits } → 잔액 갱신 표시
  T--)S: webhook PAYMENT_STATUS_CHANGED (보조 경로, eventId dedupe)
```
- **지급 트리거는 confirm API 응답(DONE)뿐.** webhook은 유실·지연 대비 재조회 보조 및 취소 감지 전용.
- 금액 검증: confirm 호출 시 successUrl 쿼리가 아니라 **주문에 저장한 amountKrw** 사용(문서 Critical 2.2).
- webhook 라우트: 전역 `express.json`보다 앞에 `express.raw({type:'application/json'})`로 마운트 (`api/server/index.js:374`보다 선행 registration 필요 — `excludeRumBodyParser` 패턴 참고). 서명 미검증 본문은 로그에도 남기지 않음.

### 4.2 취소/환불 — **구현 완료**
`CANCELED_PAYMENT`(전액) / `PARTIAL_CANCELED` webhook → 주문 재조회로 취소 금액 확정 → 회수할 크레딧 = min(취소금액에 대응하는 미사용 크레딧, 현재잔액). 잔액이 이미 쓰였으면 잔액을 0까지 회수하고 음수에는 하지 않는다(기존 `Math.max(0,…)` 관례). 회수도 Transactions에 `context:'paymentRefund'` 기록.

구현: `packages/api/src/billing/refund.ts` (`createRefundCredits`, `unusedCreditsForCancel`).
- Toss `POST /v1/payments/{paymentKey}/cancel` (Cancel-Reason 헤더, 결정적 Idempotency-Key) → 응답의 `canceledAmount`를 주문 행에 누적(`addBillingOrderCanceledAmount`, 가격 상한 클램프, 전액 취소 시 `canceled`로 상태 전이).
- 회수는 지급 fence와 별개의 **회수 fence**(`recoveredTxId: null → id` 원자 전이, `claimBillingOrderRecovery`)로 1회만 실행. 부분 취소는 누적된 취소액이 새로 커버하는 지분만큼만 회수(정수 내림 = 보수적).
- webhook: `CANCELED_PAYMENT`/status `CANCELED` → 전액 회수, `PAYMENT_STATUS_CHANGED` + `canceledAmount` 스냅샷 → 부분 회수, `PARTIAL_CANCELED`(금액 없음) → 라이프사이클만 기록 후 후속 스냅샷에 위임. 처리 실패 시 claim 해제 후 500으로 재전달 재시도.

### 4.3 구독 (Phase C — Toss auto-billing SDK 방식)
1. `requestBillingAuth({method:'CARD'})` → successUrl의 `customerKey`,`authKey`
2. 서버 `/v1/billing/authorizations/issue` → `billingKey` 저장
3. 주기 도래 시 서버 `/v1/billing/{billingKey}` 청구 → 성공 시 크레딧 리필(`refillMode: reset` 의미론: 기간 시작에 여분 이월 없이)
4. 실패는 재시도(1일 3회) 후 `past_due` → 유예 7일 지나면 `canceled` + 게이트웨이 키 파급(§4.5)

LibreChat 내장 `autoRefill`과는 **중복 리필 되지 않도록** 구독 사용자에게 `balance.autoRefillEnabled` 전역 토글을 끄는 운영 규칙(설계: 구독 리필은 billing 모듈만, autoRefill은 Free 전용이거나 완전 off).

### 4.4 등록 정원 (Phase A) — **확정: 초대제 전용 + 총 가입자 10명 cap**
- `ALLOW_REGISTRATION=false` 고정. 가입 경로는 초대 링크(`createInvite`/`checkInviteUser`, 7일 TTL)만.
- `registration.maxRegistrations: 10` 추가(balanceSchema 옆 configSchema). register 체인에서 **초대 유효성 통과 후에도** 총 사용자 수를 재검사해 초과 시 안정 코드 `registration_full`(403)로 거부 — 초대 보유자라도 정원이 먼저다.
- 경합 완화: `registerLimiter` 뒤 카운트 재검사. 10명 규모에서는 이중 검사로 충분.
- 운영: 초대 발행은 관리자만(admin 세션에서 수동 `createInvite`). 정원 회수(탈퇴 시 슬롯)는 사용자 삭제 시 자동(총 계정 수 기준이므로 자연 성립).

### 4.5 라우팅/로드 밸런싱 — 경계 확정
| 책임 | 위치 | 근거 |
|---|---|---|
| 키 풀 로테이션, 429 페일오버, 큐잉, 모델 라우팅 | **llm-gateway** (기존) | rpm/rpd/tpd, 동시성, GPU 슬롯 이미 구현됨 |
| 토큰 예산/과금 잔액 | **LibreChat balance** (기존 + billing) | 크레딧 1차 소진 = 채팅 차단 |
| 티어별 속도/동시성 | llm-gateway 키 속성 | Free/Premium에 서로 다른 gateway key 발급(Phase C 부수 작업) |
| 사용자별 게이트웨이 키 자동 발급/취소 | billing 모듈 → gateway admin API (Phase C+) | 구독 중단 시 키 취소로 이중 방어 |

**이중 예산 추적 금지**: 게이트웨이 tpd는 남용 억제(하드 리밋)로만 쓰고, 과금 판단은 항상 LibreChat 잔액. 게이트웨이에는 `librechat-free`/`librechat-premium` 두 키(또는 user별 키)만 노출.

---

## 5. 보안 체크리스트 (구현 PR마다 검증)
- [ ] sk_*는 서버 env, 번들 정적 분석으로 유출 차단. 클라이언트는 ck_*와 주문 orderId/금액만.
- [ ] confirm은 서버 저장 금액 사용, 응답 status==='DONE'만 credited 전이.
- [ ] webhook: 타이밍세이프 서명 검증 → eventId dedupe → 주문 재조회 후 전이. 실패 응답도 원문 반영 금지.
- [ ] paymentKey/billingKey/eventId는 opaque: 길이/접두 검증 금지, ASCII+최대길이만.
- [ ] 크레딧 지급·회수 모두 조건부 원자 전이 + Transactions 감사 로그.
- [ ] registration 검사 실패 시에도 invite/도메인 체크 순서 유지(인가 우회 금지).
- [ ] 결제 실패 메시지는 로컬라이즈된 안정 코드 매핑(client Error/registry 패턴).

---

## 6. 병렬 실행 트랙 (독립성 기준 분할)

```
Track A (LibreChat 백엔드·프론트, 즉시 착수 가능)
  A1 registration.maxRegistrations + 정원 미들웨어 + 테스트      [독립]
  A2 billing 스키마/메서드(data-schemas) + orders.ts/credits.ts  [독립]
  A3 TossClient(confirm/query) + webhook 서명검증 + 라우터 wiring [A2 의존]
  A4 client 결제/충전 페이지 + keys.ts + 로케일                  [A2 API 계약 의존]
Track G (llm-gateway, A와 완전 독립)
  G1 티어별 키(librechat-free/premium) rpm/tpd 정책 점검·배포    [독립]
  G2 user별 키 발급/취소 admin API — Phase C                     [A3 이후]
Track L (사람·법적, 코드와 완전 독립)
  L1 사업자등록증 → L2 통신판매업 신고 → L3 Toss V2 가입·審査(test→live)
  L4 약관/환불정책/개인정보처리방침 초안 → L5 PG 승인 후 live 키
Track D (배포, homelab-deploy)
  D1 ai.thsvkd.dev 등록/결제 경로 라우팅 확인 + webhook URL(tailnet 아닌 public 필요 — Cloudflare tunnel 경유) [L3 이후]
```

**직렬 게이트**: A3의 live 검증은 L3(test 키) 없이는 중단, 그 전까지 mock TossClient로 A2–A4 전체 테스트 가능(`mongodb-memory-server` + 외부 HTTP mock — AGENTS.md 테스트 규칙). L은 오늘 시작 가능. G1은 오늘 가능.

**착수 순서 제안**: L1(오늘 시작) ∥ A1+A2(오늘 코드) ∥ G1 → test 키 나오면 A3+A4 통합 → L3 통과 후 D1 → Phase C.

---

## 7. 배포 구성 메모
- webhook은 Toss가 도달할 **public HTTPS** 필요: ai.thsvkd.dev는 Cloudflare 터널 경로가 이미 있으므로 `/api/billing/webhook`만 퍼블릭 ingress에 추가(나머지 api는 현행 유지). 서명 검증이 진입 장벽이라 public이어도 무방.
- cm5-1 compose에 env 3종 추가: `TOSS_SECRET_KEY`, `TOSS_WEBHOOK_SECURITY_KEY`(V2 시크릿 키와 별개일 수 있음 — 가입 후 확인), `BILLING_*` 없음(yaml은 시크릿 금지).
- 테스트: Toss test 키로 전 플로우(pending→credited, 취소, webhook 재전송 3회) 시나리오 테스트 작성.

## 8. 마일스톤
| | 완료 기준 |
|---|---|
| M1 (A1+G1) | 정원 10 강제, 초대 링크 발급 운영, Free/Premium 게이트웨이 키 분리 |
| M2 (A2–A4 test) | test 키로 충전→잔액 증가→소진 차단→환불 회수 E2E 통과 |
| M3 (L+D) | live 결제 실운영, 약관 게시, 10명 모집 시작 |
| M4 (Phase C) | 카드 자동결제 구독, 연체 시 키/잔액 회수, user별 게이트웨이 키 |

## 9. 확정 결정 (2026-11-07 사용자 승인)
- **A. 정원 = 총 가입자 10명** (软 cap, 탈퇴 시 슬롯 회복)
- **B. 등록 모델 = 초대제만** (`ALLOW_REGISTRATION=false` 고정, 초대도 정원에서 우선권 없음)
- **C. 1크레딧 = 1토큰**, UI `display: 'credits'`
- **D. 가격표 앵커 승인**: Premium 월 9,900원 = 2,000,000크레딧 / Free 시작 20,000 / topup 예시 5,000원 = 900,000
- **E. 구독 리필 = reset** (주기 도래 시 이월 없이 교체, `refillMode:'reset'` 의미론)
- **F. 환불 = 미사용분만 회수**, 잔액 0까지(음수 금지 관례 유지)
