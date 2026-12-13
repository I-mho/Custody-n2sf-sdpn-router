# SDPN Contract v1 초안

팀 제공 v1 구조를 바탕으로 만든 **연동 제안**입니다. gateway 소스를 확인하거나 수정하지 않았으므로 상호 합의된 계약이라고 주장하지 않습니다. 구현 줄 수, 기존 테스트 무영향, 즉시 도킹 가능 여부는 아직 검증되지 않았습니다.

## 호출 순서

1. 게이트웨이에서 사용자·단말 인증, 본문 구성, DLP 검사.
2. 인증된 서버가 `/v1/decide` 호출. 브라우저가 전달한 등급·승인 플래그를 신뢰하지 않음.
3. hard-deny는 유지. S의 **단독 B-GRD**만 내부 재평가 후보가 될 수 있음.
4. `RESTRICT_INT` / `ALLOW_INT`는 gateway가 내부 목적지 정책으로 다시 검사하고 확인서를 새로 발급. 다시 검사해 실패하면 차단.
5. MASK_REQUIRED / APPROVAL_REQUIRED / HOLD / BLOCK / QUARANTINE은 모델 호출을 하지 않음.
6. 실제 집행 후 `/v1/telemetry` 전송. 비동기 실패에 대한 gateway 재시도/보관 큐 필요.

모든 연동 요청은 `Authorization: Bearer <SDPN_API_TOKEN>`, `Content-Type: application/json`을 사용합니다. 최대 본문 64KB. 원문을 보내지 않습니다. TLS는 실험 환경 역방향 프록시에서 제공해야 합니다.

## decide

```json
{
  "contract_version": "1.0",
  "request_id": "r-001",
  "session_id": "s-001",
  "terminal_id": "t-001",
  "requested_model": "ext-ai-model",
  "payload_bytes": 1024,
  "gateway_eval": {
    "action": "PASS",
    "codes": [],
    "aggregate_grade": "O",
    "session_floor": "O",
    "label_mismatches": 0,
    "policy_risk_cnt": 0,
    "path_downgrade_cnt": 0
  },
  "flow": {
    "duration": 2, "src_bytes": 1024, "dst_bytes": 512,
    "count": 2, "srv_count": 2, "serror_rate": 0,
    "rerror_rate": 0, "same_srv_rate": 1
  },
  "routing_context": {
    "sensitivity": "public",
    "complexity": 0.9,
    "max_latency_ms": 10000,
    "max_cost_usd": 1,
    "queue_depth": 0,
    "pii_policy": "local"
  }
}
```

- `flow`는 선택. 일부 누락 시 baseline=null이며 외부 후보를 제외합니다. 들어온 오류율·동일 서비스율·요청 수는 결합 점수에 반영합니다.
- gateway_eval의 횟수는 **해당 요청의 증분**입니다. 누적값을 보내면 중복 집계됩니다.
- 세션 HWM은 `(terminal_id, session_id)` 단위. 인증된 gateway가 세션 연속성을 보장해야 합니다.
- pii_policy: local/mask/approve/block. `masking_verified`, `approval_verified`는 PEP만 제공할 수 있는 Boolean입니다. 등급 S/C를 외부 허용으로 바꾸지 않습니다.
- 본문 변경·마스킹·목적지 재평가 후 새 정책 요청은 **새 request_id** 사용. 동일 ID+동일 본문은 동일 결과, 다른 본문은 HTTP 409.
- 응답 `scores.model_kind=heuristic-v0.1`, `trained=false`. M5/M6 수치로 해석하지 않습니다.
- 기존 계획 대비 확장: `HOLD`, `MASK_REQUIRED`, `APPROVAL_REQUIRED`, 후보 모델별 제외 이유, 비용·지연 가정. gateway가 모르는 action은 fail-closed.
- 집행 분기는 `decision`을 기준으로 합니다. `sdpn_code`는 관측용으로, `HOLD`는 `S-HLD`, `MASK_REQUIRED`는 `S-MSK`, `APPROVAL_REQUIRED`는 `S-APR`입니다. 세 상태의 `target_model`은 모두 `null`입니다. `S-ALW`는 `ALLOW_INT`와 `ALLOW_EXT`에만 사용합니다.

## telemetry

실제 모델을 호출하기 직전에 `POST /v1/model-start`로 `contract_version`, `request_id`, `session_id`, `destination`을 전송할 수 있습니다. 이 API를 사용하는 집행자는 만료·정지·격리·등급 상승·중복 호출을 409로 거부하면 모델을 호출하지 않습니다. 성공하면 타임라인에 호출 시작 보고가 기록됩니다. 이 단계는 게이트웨이 보고를 받아 확인하는 것이므로 실제 네트워크 집행 증명은 별도로 수집해야 합니다. 완료 시 알려진 토큰 사용량은 `inference: {input_tokens, output_tokens}`로 보냅니다.

```json
{
  "contract_version": "1.0", "request_id": "r-001", "session_id": "s-001",
  "final_action": "PASS", "final_codes": ["PASS"],
  "routed_destination": "ext-ai", "response_bytes": 512,
  "timings_ms": {"total": 1400, "inbound_verify": 17}
}
```

`routed_destination`은 실제 실행 대상(int-ai/ext-ai/dropped)입니다. 응답을 반입 차단했더라도 외부로 요청을 보냈으면 ext-ai입니다. 최종 action과 송신 여부를 혼동하지 않습니다. 알려지지 않은 ID/다른 session은 거부합니다. 동일 텔레메트리는 한 번만 누적하며 충돌 중복은 409입니다.

외부 대상의 D-EVI/D-DRF/D-FNO/N-RPL/D-RPL 및 결정과 다른 실제 목적지 보고는 외부 목적지를 정지시킵니다. 실제 상태의 단일 소유권 이전은 아직 팀 합의가 필요합니다. **기존 pathmon의 보호 상태를 이 초안으로 무조건 대체하면 안 됩니다.**

## 운영 API / 이벤트

- `GET /health`: 상태.
- `GET /v1/snapshot?mode=gateway`: 인증 필요, 최근 100요청과 200이벤트.
- `GET /events/stream?mode=gateway`: 인증 필요. SSE id / Last-Event-ID. 최대 3,000개 이벤트 재생, 범위 밖이면 reset 이벤트 후 스냅샷 재조회.
- `POST /v1/admin/gov`: 별도 관리자 토큰. `{ "operation": "request_resume" }` 후 다른 관리자 토큰으로 `approve_resume`.
- simulation API 및 상태는 gateway와 별도입니다. 실제 운영 노출 전 데모 경로를 제거/접근 제한해야 합니다.

## 실패 처리

게이트웨이 측 추천 초기 정책은 300ms timeout + fail-closed입니다. 연결 실패 시 외부 경로로 자동 우회하지 않습니다. 300ms는 **설계 예산**이고 실측 보장이 아닙니다. 결정은 30초 유효(`expires_at`, Unix seconds)하며, 재호출 시 목적지 정지·단말 격리·세션 등급 상승·만료를 확인해 오래된 결정은 409로 거부합니다. 게이트웨이도 실행 직전에 유효시간과 정지 상태를 확인해야 합니다. 운영 단계에는 정책 epoch 및 집행 ACK 계약이 필요합니다.
