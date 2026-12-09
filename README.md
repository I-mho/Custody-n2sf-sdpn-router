# Custody N2SF SDPN Router

게이트웨이가 제공한 등급·판정 기록과 세션 신호로 내부/외부 LLM의 처리 위치를 결정하고, 그 이유와 처리 결과를 UI로 추적하는 독립 제어 서비스 초안입니다.

**현재 상태: 정책·관제와 로컬 모델 실험을 실행할 수 있습니다.** 기존 gateway 통합, nftables 집행, 논문 학습모델 재현은 별도 검증이 필요합니다.

## 실행

Python 3.11 이상. 추가 패키지는 없습니다.

```powershell
python -m sdpn_server.app
# 또는 Windows에서 Python / Codex 번들 Python을 자동 탐색
.\start.ps1
```

브라우저에서 <http://127.0.0.1:8765/dashboard>를 엽니다. 기본은 **모의 시연**입니다. 정책 계산은 실제 실행되지만 AI 응답과 지연은 시뮬레이션입니다. 모의 상태와 gateway 연동 상태는 완전히 분리됩니다.

## 실제 모델 실험

```powershell
ollama pull qwen2.5:0.5b
$env:SDPN_ENABLE_INFERENCE_LAB = '1'
.\start.ps1
# 별도 터미널에서 실제 모델 비교 기록 생성
python -m bench.live_inference
```

관제 화면에서 **실제 모델 실험 → S등급 · 내부 전환**을 선택하면 고정 합성 질문으로 Ollama를 호출합니다. 요청 타임라인에서 호출 시작, 응답 시간, 입력·출력 토큰 수를 볼 수 있습니다. **C등급 · 차단**에서는 모델을 호출하지 않습니다. 실제 모델 실험은 독립 상태를 사용합니다. 관측 데이터에는 질문과 답변 원문을 기록하지 않습니다.

로컬은 `SDPN_LOCAL_MODEL`로 모델을 선택할 수 있습니다. 외부 경로는 `SDPN_EXTERNAL_URL`(HTTPS 기본 주소), `SDPN_EXTERNAL_MODEL`, 필요한 경우 `SDPN_EXTERNAL_TOKEN`으로 OpenAI 호환 엔드포인트를 설정합니다. 실제 모델 비교의 외부 기준선은 명시적으로 `--include-external`을 넣어야 호출됩니다. 비교 실험 탭의 **실제 모델 비교 기록**은 생성된 `artifacts/live_benchmark.json`을 표시합니다. 고정 과업의 정답 일치·지연·토큰 사용량과 합성 식별자의 마스킹 여부를 기록합니다. 차단·미연결은 별도 상태로 표시합니다. 실제 청구 비용, TCO, 누출 성공률은 후속 측정이 필요합니다.

## 5분 시연

1. `공개 요청` → 외부 후보 선택 및 이벤트 타임라인.
2. `S등급` → 내부 전환, `C등급` → 차단.
3. `비용 상한` → 외부 후보 제외 / `지연 상한` → 보류.
4. `PII 마스킹`과 `승인 대기` → 실행 필요 상태. 실제 마스킹/승인 완료로 표시하지 않습니다.
5. `위험 누적` → 격리 **의도**. `memory_only`를 확인합니다.
6. `외부 응답 검증 실패` → 외부 목적지 정지 → A 재개 요청 → B 승인.
7. 비교 실험 탭 → 120개 동일 합성 입력의 정책 비교. 다운로드 JSON에 가정과 미측정 항목 포함.

## 게이트웨이 연동

서비스와 호출자 환경에 같은 충분히 긴 임의 `SDPN_API_TOKEN`을 설정합니다. 토큰이 없으면 연동 API는 거부합니다. 토큰을 Git에 저장하지 마세요.

```powershell
python -m sdpn_server.app
# 별도 터미널: 동일 환경 토큰 설정 후
python -m tools.mock_gateway --scenario sensitive
```

UI에서 `게이트웨이 연동` 탭을 선택하고 토큰을 입력합니다. 위 도구는 **실제 HTTP 계약을 호출하는 모의 게이트웨이**이며 실제 AI 호출을 입증하지 않습니다. request_id의 `mock-gateway-` 접두사와 `MOCK_GATEWAY` 코드로 식별합니다.

실제 gateway는 `POST /v1/decide` 응답을 집행하고 `POST /v1/telemetry`로 결과를 보냅니다. 내부 재라우팅 시 **목적지 변경 → 전체 재평가 → 새 확인서 발급**이 필요합니다. 기존 확인서를 다른 목적지에 재사용하지 않습니다. [연동 계약](docs/integration.md)을 참고하세요.

## 역할과 구조

```text
gateway (PEP) ── decide ──> sdpn controller (PDP)
              <─ policy ── 등급 제약 → 신뢰 점수 → 후보 비용·지연·효용
gateway (PEP) ─ telemetry → 세션 이력 / 목적지 정지 / SSE UI
```

- `sdpn_server/engine.py`: 순수 결정 함수. 등급·민감도 제한을 효용 계산보다 먼저 적용.
- `sdpn_server/state.py`: 요청 중복 방지, 세션 등급 상향 유지, 감사 이벤트, 재개 승인.
- `sdpn_server/app.py`: HTTP API와 SSE. 개발용 루프백 서버.
- `ui/`: 외부 CDN 없이 동작하는 관제 화면.
- `bench/`: 합성 정책 비교. 논문 수치 재현이 아닙니다.
- `tests/`: 우회·상태·중복·데이터 노출 회귀시험.

## 검사

```powershell
python -m unittest discover -v
python -m bench.run_benchmark --seed 42 --count 120
```

`artifacts/`와 `runtime/`는 Git에서 제외됩니다. 벤치마크 비용과 품질 대용값은 임의의 시연 가정이며 실제 가격·성능 수치가 아닙니다.

## 현재 한계

- 규칙 기반 `heuristic-v0.1`이며 논문의 M5/M6를 학습하거나 재현하지 않았습니다.
- 흐름 8개가 누락되면 흐름 기준 점수는 `null`입니다. 누락을 완벽한 정상 점수로 표시하지 않습니다.
- 세션과 목적지 정지 상태는 메모리에 있으며 재시작 시 초기화됩니다. 운영 전 영속화가 필수입니다.
- quarantine은 정책 의도이며 `quarantine_applied=false`입니다. 실제 커널 적용은 게이트웨이 PEP의 책임입니다.
- masking/approval은 요구 상태만 반환합니다. 재검사와 승인 검증은 인증된 PEP가 수행해야 합니다.
- 관측 화면은 gateway가 보고한 내용입니다. PDP가 독립적으로 모델 실행이나 네트워크 패킷을 검증하지 않습니다.
- 실제 원문 대신 상태·점수·코드를 기록합니다. request/session/terminal 식별자에는 익명 ID만 넣어야 합니다.
- 개발 서버는 루프백만 바인딩합니다. VM 연동은 인증된 TLS 역방향 프록시 또는 SSH 터널을 사용합니다.
- 실환경 관리자 토큰 `SDPN_ADMIN_ALICE_TOKEN`, `SDPN_ADMIN_BOB_TOKEN`은 API 토큰 및 서로와 달라야 합니다. 실환경 재개는 API로만 지원하며 UI 버튼은 모의 전용입니다.

요구사항과 남은 실험은 [구현 범위와 실험 계획](docs/requirements.md)에 정리했습니다.
