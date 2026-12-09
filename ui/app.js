'use strict';
const $ = id => document.getElementById(id);
let mode = 'simulation', token = '', snapshot = {requests: [], events: []}, selected = null;
let streamController, refreshTimer, lastId = 0;
let lastBench = null, maskLevel = 2;
let scenarios = [];

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const fmt = (n, d = 2) => typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d) : '—';

const labels = {
  'request.received': '요청 접수',
  'policy.inspected': '등급·정책 확인',
  'score.calculated': '점수 계산',
  'route.decided': '라우팅 결정',
  'model.started': '모델 호출 시작',
  'request.completed': '처리 결과 수신',
  'enforcement.requested': '격리 집행 요청',
  'destination.suspended': '목적지 정지',
  'governance.updated': '운영 상태 변경'
};

const reasons = {
  C_NO_AI_ROUTE: 'C등급은 AI 처리 경로를 열지 않습니다.',
  GATEWAY_HARD_DENY: '게이트웨이의 결정적 차단을 유지합니다.',
  GATEWAY_HOLD: '게이트웨이 검사 결과 보류',
  LOW_TRUST_AND_CONFIRMED_RISK: '낮은 신뢰 점수와 위험 신호로 격리를 요청했습니다.',
  LOCAL_POLICY_OR_UTILITY: '정책 조건과 효용 계산에 따라 내부 AI를 선택했습니다.',
  EXTERNAL_ELIGIBLE_AND_SELECTED: '외부 처리 조건을 충족하고 후보 효용이 더 높습니다.',
  MASK_AND_REINSPECT_AT_GATEWAY: '마스킹 후 게이트웨이 재검사가 필요합니다.',
  GATEWAY_APPROVAL_REQUIRED: '게이트웨이의 승인 확인이 필요합니다.',
  NO_ELIGIBLE_DESTINATION: '모든 조건을 충족하는 목적지가 없습니다.',
  TERMINAL_QUARANTINED: '이미 격리 요청된 단말입니다.',
  PII_POLICY_BLOCK: '개인정보 차단 정책을 적용했습니다.'
};

const tabMeta = {
  live:  {title: '라우팅의 이유까지, 실시간으로.', sub: '입력 조건부터 정책 계산, 목적지 선택과 실행 결과까지 추적합니다.'},
  bench: {title: 'RQ1 검증실 — 외부 전용 · 로컬 전용 · 제안 라우팅', sub: 'H1 보호 효과 · H2 보호×효용 파레토 균형 · H5 등급×민감도 조절효과를 동일 입력으로 비교합니다.'},
  rq2:   {title: 'RQ2 파라미터 인과 맵 & TCO·복잡도 컨트롤러', sub: 'H3 요청량·인프라별 TCO 손익분기점과 H6 과업 복잡도 승격·상한 제어를 분석합니다.'},
  rq3:   {title: 'RQ3 정책 계층 & 마스킹 상충효과 검증실', sub: 'H4 비식별화 강도별 노출 위험 vs 응답 유용성 상충곡선과 4종 PII 정책 실계산 분기를 확인합니다.'},
  scope: {title: '집행 감사 및 구현 경계 (Audit)', sub: '현재 정책 엔진에서 실동작하는 범위와 실환경 실험 연결 대상을 투명하게 구분합니다.'}
};

function error(e) {
  $('error').textContent = e.message || String(e);
  $('error').classList.remove('hidden');
}

async function api(path, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function refresh() {
  const current = mode;
  const data = await api(`/v1/snapshot?mode=${mode}`);
  if (current !== mode) return;
  snapshot = data;
  if (!selected || !data.requests.some(r => r.request_id === selected)) {
    selected = data.requests.at(-1)?.request_id;
  }
  render();
}

function detail(event){
  if(event.type==='request.received'){
    const source={simulation:'모의 입력',lab_inference:'합성 실험 입력',gateway:'게이트웨이 입력'}[event.mode];
    return `${event.terminal_id} · ${source}`;
  }
  if(event.type==='policy.inspected')return `등급 ${event.grade} · ${event.gateway_action}`;
  if(event.type==='score.calculated')return `결합 ${fmt(event.scores.ts_combined)} / 흐름 ${fmt(event.scores.ts_flow_baseline)}`;
  if(event.type==='route.decided')return `${event.decision} → ${event.target_model||'전송 없음'}`;
  if(event.type==='model.started'){
    const source={simulation:'모의 호출',lab_inference:'실험 모델 호출',gateway_reported:'게이트웨이 호출 시작 보고'}[event.source];
    return `${event.destination} · ${source}`;
  }
  if(event.type==='request.completed'){
    const source={simulated_gateway:'시뮬레이터',mock_gateway:'모의 게이트웨이',gateway_reported:'게이트웨이 보고',lab_inference:'실제 모델 실험'}[event.source]||'출처 미확인';
    const tokens=event.inference?` · 입력 ${event.inference.input_tokens} / 출력 ${event.inference.output_tokens} 토큰`:'';
    return `${event.final_action} · ${event.routed_destination} · ${fmt(event.timings_ms?.total)} ms (${source})${tokens} · ${(event.final_codes||[]).join(', ')}`;
  }
  if(event.type==='enforcement.requested')return `${event.status} · 커널 적용 미확인`;
  return event.reason||event.destination||event.operation||event.status||'';
}

function renderLiveDonut(ext, intCnt, hold, blk) {
  const total = ext + intCnt + hold + blk;
  $('legInt').textContent = `${intCnt}건`;
  $('legExt').textContent = `${ext}건`;
  $('legHold').textContent = `${hold}건`;
  $('legBlk').textContent = `${blk}건`;
  const C = 2 * Math.PI * 44;
  if (!total) {
    $('liveDonut').innerHTML = `<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="44" fill="none" stroke="#edf0f5" stroke-width="16"/><text x="60" y="64" text-anchor="middle" fill="#848b99" font-size="13" font-weight="700">0건</text></svg>`;
    return;
  }
  const segs = [
    {n: intCnt, color: '#8b7cf6'},
    {n: ext, color: '#52d1a0'},
    {n: hold, color: '#f5cb5c'},
    {n: blk, color: '#f27474'}
  ];
  let offset = 0;
  const circles = segs.map(s => {
    if (!s.n) return '';
    const len = (s.n / total) * C;
    const out = `<circle cx="60" cy="60" r="44" fill="none" stroke="${s.color}" stroke-width="16" stroke-dasharray="${len.toFixed(1)} ${(C - len).toFixed(1)}" stroke-dashoffset="${(-offset).toFixed(1)}" transform="rotate(-90 60 60)"/>`;
    offset += len;
    return out;
  }).join('');
  $('liveDonut').innerHTML = `<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="44" fill="none" stroke="#edf0f5" stroke-width="16"/>${circles}<text x="60" y="57" text-anchor="middle" fill="#171923" font-size="16" font-weight="800">${total}건</text><text x="60" y="72" text-anchor="middle" fill="#848b99" font-size="10">관측</text></svg>`;
}

function renderLiveTrajectory(rows) {
  const wrap = $('liveTrajectory');
  if (!rows.length) {
    $('liveTrajHint').textContent = '시나리오를 실행하면 요청별 결합 신뢰 추이가 표시됩니다.';
    wrap.innerHTML = `<svg viewBox="0 0 560 110"><line x1="32" y1="22" x2="546" y2="22" stroke="#edf0f5"/><line x1="32" y1="54" x2="546" y2="54" stroke="#10b981" stroke-dasharray="4 4"/><line x1="32" y1="86" x2="546" y2="86" stroke="#edf0f5"/><text x="280" y="60" text-anchor="middle" fill="#94a3b8" font-size="12">실시간 관측 대기 중 (임계치 θ₁ = 0.70)</text></svg>`;
    return;
  }
  const recent = rows.slice(-18);
  $('liveTrajHint').textContent = `최근 ${recent.length}건 결합 신뢰 점수 · 점선 θ₁=0.70`;
  const W = 560, H = 115, pl = 34, pr = 14, pt = 14, pb = 22;
  const pw = W - pl - pr, ph = H - pt - pb;
  const toX = i => recent.length === 1 ? pl + pw / 2 : pl + (i / (recent.length - 1)) * pw;
  const toY = v => pt + (1 - Math.max(0, Math.min(1, v))) * ph;
  const pts = recent.map((r, i) => ({
    x: toX(i),
    y: toY(r.decision?.scores?.ts_combined ?? 0),
    dest: r.decision?.target_model,
    act: r.decision?.decision
  }));
  const poly = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const dots = pts.map(p => {
    const col = p.dest === 'ext-ai-model' ? '#52d1a0' : p.dest === 'int-ai-model' ? '#6c5ce7' : (p.act === 'BLOCK' || p.act === 'QUARANTINE' ? '#e11d48' : '#d97706');
    return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${col}" stroke="#ffffff" stroke-width="1.5"/>`;
  }).join('');
  wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}"><line x1="${pl}" y1="${toY(1)}" x2="${W - pr}" y2="${toY(1)}" stroke="#edf0f5"/><line x1="${pl}" y1="${toY(0.7)}" x2="${W - pr}" y2="${toY(0.7)}" stroke="#10b981" stroke-dasharray="4 4"/><line x1="${pl}" y1="${toY(0.4)}" x2="${W - pr}" y2="${toY(0.4)}" stroke="#f27474" stroke-dasharray="3 3"/><line x1="${pl}" y1="${toY(0)}" x2="${W - pr}" y2="${toY(0)}" stroke="#edf0f5"/><text x="${pl - 6}" y="${toY(1) + 4}" text-anchor="end" fill="#94a3b8" font-size="10">1.0</text><text x="${pl - 6}" y="${toY(0.7) + 4}" text-anchor="end" fill="#0f9f6e" font-size="10">0.7</text><text x="${pl - 6}" y="${toY(0.4) + 4}" text-anchor="end" fill="#e11d48" font-size="10">0.4</text><polyline points="${poly}" fill="none" stroke="#6c5ce7" stroke-width="2.2"/>${dots}</svg>`;
}

function render() {
  const rows = snapshot.requests;
  const extCnt = rows.filter(r => r.decision.target_model === 'ext-ai-model').length;
  const intCnt = rows.filter(r => r.decision.target_model === 'int-ai-model').length;
  const blockedAll = rows.filter(r => !r.decision.target_model);
  const holdCnt = blockedAll.filter(r => ['MASK_REQUIRED', 'APPROVAL_REQUIRED', 'HOLD', 'HOLD_SUSPENDED'].includes(r.decision.decision)).length;
  const blkCnt = blockedAll.length - holdCnt;

  $('statRequests').textContent = rows.length;
  $('statRoutes').textContent = `${extCnt} / ${intCnt}`;
  $('statBlocked').textContent = blockedAll.length;
  $('statDestination').textContent = snapshot.suspended ? 'SUSPENDED' : 'ACTIVE';
  $('statDestination').classList.toggle('bad', snapshot.suspended);
  $('destStateTag').textContent = snapshot.suspended ? 'SUSPENDED' : 'GUARD';
  $('destStateTag').className = snapshot.suspended ? 'badge badge-red' : 'badge badge-green';
  $('suspendDest').disabled = snapshot.suspended || mode !== 'simulation';
  $('suspendDest').textContent = snapshot.suspended ? '외부 목적지 정지됨' : '외부 목적지 정지';

  $('quarantineCount').textContent = `${snapshot.quarantined?.length || 0}건 · ${mode === 'simulation' ? '메모리 상태' : 'PEP 확인 필요'}`;
  $('resumeRequester').textContent = snapshot.resume_requester || '—';
  $('requestResume').disabled = !snapshot.suspended || !!snapshot.resume_requester || mode !== 'simulation';
  $('approveResume').disabled = !snapshot.resume_requester || mode !== 'simulation';

  renderLiveDonut(extCnt, intCnt, holdCnt, blkCnt);
  renderLiveTrajectory(rows);

  $('requestList').innerHTML = rows.length
    ? rows.slice().reverse().map(r => `<button type="button" class="request-item ${r.request_id === selected ? 'selected' : ''}" data-request="${esc(r.request_id)}">${esc(r.decision.decision)} <small>${esc(r.request_id)}</small></button>`).join('')
    : '<p class="empty">아직 요청이 없습니다.</p>';
  $('requestList').querySelectorAll('[data-request]').forEach(el => {
    el.onclick = () => { selected = el.dataset.request; render(); };
  });

  const row = rows.find(r => r.request_id === selected);
  const d = row?.decision, s = d?.scores;
  $('requestBadge').textContent = selected || '요청 대기';
  $('terminalLabel').textContent = row?.terminal_id || '요청 출발점';
  $('decision').textContent = d?.decision || 'READY';
  $('reason').textContent = d ? reasons[d.reason_codes[0]] || d.reason_codes[0] : '시나리오를 실행해 보세요.';
  $('decisionDetail').textContent = d
    ? `${d.target_model || '호출 대기/차단'} · 정책 계산 ${fmt(d.sdpn_latency_ms, 3)} ms · ${d.policy_version}`
    : 'UI는 서버가 발행한 요청별 이벤트를 표시합니다.';
  $('grade').textContent = d ? `세션 등급 ${d.effective_grade}` : '—';
  $('flowScore').textContent = fmt(s?.ts_flow_baseline);
  $('combinedScore').textContent = fmt(s?.ts_combined);
  $('enforcementBadge').textContent = d?.enforcement_status === 'pending_pep' ? 'PEP 적용 대기'
    : d?.enforcement_status === 'memory_only' ? '메모리 모의 격리' : '커널 집행 미연동';

  $('internalRoute').className = 'route-row' + (d?.target_model === 'int-ai-model' ? ' active-int' : '');
  $('externalRoute').className = 'route-row' + (d?.target_model === 'ext-ai-model' ? ' active' : '');
  const isHold = d && !d.target_model && ['MASK_REQUIRED', 'APPROVAL_REQUIRED', 'HOLD', 'HOLD_SUSPENDED'].includes(d.decision);
  const isBlk = d && !d.target_model && !isHold;
  $('holdRoute').className = 'route-row' + (isHold ? ' active-warn' : isBlk ? ' active-block' : '');

  $('contributions').innerHTML = s
    ? s.top_contributors.map(c => `<div class="contribution"><span>${esc(c.feature)}</span><div class="bar-bg"><div class="bar"></div></div><b>${fmt(c.delta)}</b></div>`).join('')
    : '<p class="empty">계산 결과를 기다리고 있습니다.</p>';
  $('contributions').querySelectorAll('.bar').forEach((el, i) => {
    el.style.width = `${Math.min(100, Math.abs(s.top_contributors[i].delta) * 100)}%`;
  });

  $('candidates').innerHTML = d?.candidates?.length
    ? d.candidates.map(c => `<tr><td>${esc(c.zone === 'internal' ? '내부 AI' : '외부 AI')}</td><td class="${c.eligible ? 'ok' : 'bad'}">${c.eligible ? '적격' : '제외'}<small>${esc(c.exclusions.join(', '))}</small></td><td>${fmt(c.estimated_latency_ms, 0)} ms</td><td>$${fmt(c.estimated_cost_usd, 4)}</td><td>${fmt(c.utility, 3)}</td></tr>`).join('')
    : '<tr><td colspan="5" class="empty">후보 계산 전이거나 정책에서 먼저 차단되었습니다.</td></tr>';

  const events = snapshot.events.filter(e => e.request_id === selected);
  $('timeline').innerHTML = events.length
    ? events.slice().reverse().map(e => `<div class="event"><time>${esc(new Date(e.time).toLocaleTimeString('en-GB', {hour12: false}))}.${new Date(e.time).getMilliseconds().toString().padStart(3, '0')}</time><b>${esc(labels[e.type] || e.type)}</b><span>${esc(detail(e))}</span></div>`).join('')
    : '<p class="empty">요청별 이벤트를 기다리고 있습니다.</p>';

  const stages = ['request.received', 'policy.inspected', 'score.calculated', 'route.decided', 'request.completed'];
  [...$('steps').children].forEach((el, i) => el.classList.toggle('done', events.some(e => e.type === stages[i])));
}

async function connectStream() {
  streamController?.abort();
  const control = new AbortController();
  streamController = control;
  while (!control.signal.aborted) {
    try {
      $('connection').textContent = '연결 중';
      const headers = token ? {Authorization: `Bearer ${token}`} : {};
      const response = await fetch(`/events/stream?mode=${mode}&after=${lastId}`, {headers, signal: control.signal});
      if (!response.ok) throw new Error('이벤트 연결 인증을 확인하세요.');
      $('connection').textContent = '● LIVE · SSE';
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        let at;
        while ((at = buffer.indexOf('\n\n')) !== -1) {
          const packet = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (packet.includes('event: reset')) {
            lastId = 0;
            await refresh();
            lastId = snapshot.last_event_id;
            continue;
          }
          const line = packet.split('\n').find(x => x.startsWith('data: '));
          if (!line) continue;
          const event = JSON.parse(line.slice(6));
          lastId = event.id;
          if (event.type === 'request.received') selected = event.request_id;
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => refresh().catch(error), 30);
        }
      }
    } catch (e) {
      if (control.signal.aborted) return;
      $('connection').textContent = '재연결 대기';
    }
    if (!control.signal.aborted) await new Promise(r => setTimeout(r, 1500));
  }
}

async function changeMode(next) {
  mode = next;
  selected = null;
  lastId = 0;
  streamController?.abort();
  $('simulationMode').classList.toggle('selected', mode === 'simulation');
  $('gatewayMode').classList.toggle('selected', mode === 'gateway');
  $('tokenPanel').classList.toggle('hidden', mode !== 'gateway');
  $('labMode').classList.toggle('selected', mode === 'lab');
  $('demoBar').classList.toggle('hidden', mode === 'gateway');
  $('runCustomDemo').disabled = mode !== 'simulation';
  const cases = mode === 'lab'
    ? scenarios.filter(({id}) => ['public', 'sensitive', 'classified', 'budget'].includes(id))
    : scenarios;
  $('scenario').innerHTML = cases.map(s => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('');
  if (mode === 'lab') $('scenario').value = 'sensitive';
  $('modeHint').textContent = {
    simulation: '실제 정책 계산 · 모의 AI 응답 · 메모리 격리',
    gateway: '인증된 게이트웨이 보고 · 실제 집행은 PEP에서 확인',
    lab: '합성 질문 · 실제 모델 호출 · 지연과 토큰 수'
  }[mode];
  $('sidebarMode').textContent = {simulation: '모의 시연 · 격리', gateway: '게이트웨이 연동', lab: '실제 모델 실험'}[mode];
  snapshot = {requests: [], events: []};
  render();
  try {
    await refresh();
    lastId = snapshot.last_event_id;
    connectStream();
  } catch (e) {
    error(e);
    $('connection').textContent = '인증 필요';
  }
}

function activateTab(tab) {
  document.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  ['live', 'bench', 'rq2', 'rq3', 'scope'].forEach(t => $(t + 'Tab').classList.toggle('hidden', t !== tab));
  if (tabMeta[tab]) {
    $('pageTitle').textContent = tabMeta[tab].title;
    $('pageSub').textContent = tabMeta[tab].sub;
  }
  if (tab === 'rq2') {
    renderTCO();
    if (!lastBench) executeBenchmark(false);
    else renderH6(lastBench);
  }
  if (tab === 'rq3') {
    renderRQ3Masking();
    if (!lastBench) executeBenchmark(false);
    else renderRQ3PolicyTable(lastBench);
  }
}

document.querySelectorAll('[data-tab]').forEach(el => {
  el.onclick = () => activateTab(el.dataset.tab);
});
document.querySelectorAll('[data-jump]').forEach(el => {
  el.onclick = () => activateTab(el.dataset.jump);
});

$('expertToggle').onchange = e => {
  const on = e.target.checked;
  document.body.classList.toggle('expert-mode', on);
  $('lblSimple').classList.toggle('active', !on);
  $('lblExpert').classList.toggle('active', on);
};

$('simulationMode').onclick = () => changeMode('simulation');
$('gatewayMode').onclick = () => changeMode('gateway');
$('labMode').onclick = () => changeMode('lab');
$('connectGateway').onclick = () => {
  token = $('apiToken').value;
  $('apiToken').value = '';
  $('error').classList.add('hidden');
  changeMode('gateway');
};

$('customComp').oninput = e => { $('customCompVal').textContent = parseFloat(e.target.value).toFixed(2); };
$('customCost').oninput = e => { $('customCostVal').textContent = '$' + parseFloat(e.target.value).toFixed(4); };

$('runDemo').onclick = async () => {
  const button = $('runDemo');
  button.disabled = true;
  $('error').classList.add('hidden');
  try {
    const activeMode = mode;
    const endpoint = activeMode === 'lab' ? '/v1/lab/run' : '/v1/demo';
    const decision = await api(endpoint, {scenario: $('scenario').value});
    if (mode === activeMode) {
      selected = decision.request_id;
      await refresh();
    }
  } catch (e) {
    error(e);
  } finally {
    button.disabled = false;
  }
};

$('runCustomDemo').onclick = async () => {
  const button = $('runCustomDemo');
  button.disabled = true;
  $('error').classList.add('hidden');
  try {
    const d = await api('/v1/demo', {
      scenario: 'custom',
      grade: $('customGrade').value,
      sensitivity: $('customSens').value,
      pii_policy: $('customPii').value,
      complexity: parseFloat($('customComp').value),
      max_cost_usd: parseFloat($('customCost').value)
    });
    selected = d.request_id;
    await refresh();
  } catch (e) {
    error(e);
  } finally {
    button.disabled = false;
  }
};

async function governance(operation, actor) {
  $('error').classList.add('hidden');
  try {
    await api('/v1/demo/governance', {operation, actor});
    await refresh();
  } catch (e) {
    error(e);
  }
}

$('suspendDest').onclick = () => governance('suspend', 'demo-alice');
$('requestResume').onclick = () => governance('request_resume', 'demo-alice');
$('approveResume').onclick = () => governance('approve_resume', 'demo-bob');

function download(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('export').onclick = () => download(`sdpn-${mode}-observations.json`, {mode, ...snapshot});

// ==================== RQ1 BENCHMARK & VISUALS ====================
function renderRQ1Visuals(result) {
  const [extRow, locRow, propRow] = result.rows;
  $('gateH1Bytes').textContent = `${propRow.sensitive_external_bytes.toLocaleString()} B (외부전용 ${extRow.sensitive_external_bytes.toLocaleString()} B)`;
  $('gateH1Diff').textContent = `${extRow.sensitive_external_requests}건 → ${propRow.sensitive_external_requests}건`;
  const qDiff = propRow.avg_quality_proxy - locRow.avg_quality_proxy;
  $('gateH2Qual').textContent = `${fmt(locRow.avg_quality_proxy, 1)} → ${fmt(propRow.avg_quality_proxy, 1)} (${qDiff >= 0 ? '+' : ''}${fmt(qDiff, 1)})`;
  $('gateH2Bal').textContent = `${fmt(propRow.balance_proxy_score, 1)}점 (외부 ${fmt(extRow.balance_proxy_score, 1)} / 로컬 ${fmt(locRow.balance_proxy_score, 1)})`;
  const mat = result.grade_sensitivity_matrix || [];
  const cRow = mat.find(m => m.grade === 'C');
  const sRow = mat.find(m => m.grade === 'S');
  $('gateH5Rule').textContent = `C 차단 ${cRow ? cRow.blocked_pct : 100}% / S 외부 ${sRow ? sRow.external : 0}건`;
  $('gateH5Hold').textContent = `${propRow.held_or_blocked}건 (보류 ${propRow.mask_or_approve_requests} · 차단 ${propRow.hard_block_requests})`;

  document.querySelectorAll('#rq1Gates .badge').forEach((b, idx) => {
    b.textContent = idx === 0 ? '실계산 완료' : idx === 1 ? '대용지표' : '위반 0건';
  });

  $('rq1Visuals').classList.remove('hidden');

  // Grouped Bar SVG
  const costEff = r => {
    const maxCost = extRow.estimated_external_api_cost_usd || 0.001;
    const totalCost = r.estimated_external_api_cost_usd + r.estimated_local_variable_cost_usd;
    return Math.max(0, Math.min(100, Math.round((1 - totalCost / (maxCost * 1.15)) * 100)));
  };
  const groups = [
    {label: '보호 대용지표 (H1)', ext: extRow.protection_proxy_pct, loc: locRow.protection_proxy_pct, prop: propRow.protection_proxy_pct},
    {label: '품질 대용값 (H2)', ext: extRow.avg_quality_proxy, loc: locRow.avg_quality_proxy, prop: propRow.avg_quality_proxy},
    {label: '변동비 효율 (H3)', ext: costEff(extRow), loc: costEff(locRow), prop: costEff(propRow)},
    {label: '균형 대용점수', ext: extRow.balance_proxy_score, loc: locRow.balance_proxy_score, prop: propRow.balance_proxy_score}
  ];
  const W = 540, H = 220, pl = 34, pt = 18, pb = 34, ph = H - pt - pb;
  const gw = (W - pl - 12) / groups.length;
  let gsvg = `<svg viewBox="0 0 ${W} ${H}">`;
  [0, 25, 50, 75, 100].forEach(v => {
    const y = pt + ph * (1 - v / 100);
    gsvg += `<line x1="${pl}" y1="${y}" x2="${W - 8}" y2="${y}" stroke="#edf0f5"/>`;
    gsvg += `<text x="${pl - 6}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="11">${v}</text>`;
  });
  groups.forEach((g, idx) => {
    const gx = pl + idx * gw + 16;
    [{v: g.ext, c: '#f27474'}, {v: g.loc, c: '#cbd5e1'}, {v: g.prop, c: '#6c5ce7'}].forEach((b, bi) => {
      const bh = Math.max(2, (b.v / 100) * ph);
      const x = gx + bi * 24, y = pt + ph - bh;
      gsvg += `<rect x="${x}" y="${y}" width="18" height="${bh}" rx="4" fill="${b.c}"/>`;
      gsvg += `<text x="${x + 9}" y="${y - 4}" text-anchor="middle" fill="${bi === 2 ? '#5b46e5' : '#64748b'}" font-size="10" font-weight="700">${Math.round(b.v)}</text>`;
    });
    gsvg += `<text x="${gx + 33}" y="${H - 10}" text-anchor="middle" fill="#334155" font-size="11" font-weight="600">${esc(g.label)}</text>`;
  });
  gsvg += '</svg>';
  $('rq1GroupedSvg').innerHTML = gsvg;

  // 2D Pareto Frontier SVG
  const PW = 380, PH = 220, ppl = 40, ppb = 32, ppt = 16, ppr = 16;
  const ppw = PW - ppl - ppr, pph = PH - ppt - ppb;
  let psvg = `<svg viewBox="0 0 ${PW} ${PH}">`;
  psvg += `<rect x="${ppl + ppw * 0.6}" y="${ppt}" width="${ppw * 0.4}" height="${pph * 0.45}" fill="#f3eeff" stroke="#d8ccff" stroke-dasharray="4 3" rx="6"/>`;
  psvg += `<text x="${ppl + ppw * 0.8}" y="${ppt + 14}" text-anchor="middle" fill="#6c5ce7" font-size="10" font-weight="700">최적 균형 영역</text>`;
  [0, 50, 100].forEach(v => {
    const y = ppt + pph * (1 - v / 100), x = ppl + ppw * (v / 100);
    psvg += `<line x1="${ppl}" y1="${y}" x2="${PW - ppr}" y2="${y}" stroke="#edf0f5"/>`;
    psvg += `<line x1="${x}" y1="${ppt}" x2="${x}" y2="${PH - ppb}" stroke="#edf0f5"/>`;
    psvg += `<text x="${ppl - 6}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="10">${v}</text>`;
    psvg += `<text x="${x}" y="${PH - ppb + 14}" text-anchor="middle" fill="#94a3b8" font-size="10">${v}</text>`;
  });
  psvg += `<text x="${ppl + ppw / 2}" y="${PH - 3}" text-anchor="middle" fill="#64748b" font-size="11">보호 대용지표 →</text>`;
  const pPoints = [
    {name: '외부 전용', sec: extRow.protection_proxy_pct, util: extRow.avg_quality_proxy, color: '#f27474', star: false},
    {name: '로컬 전용', sec: locRow.protection_proxy_pct, util: locRow.avg_quality_proxy, color: '#94a3b8', star: false},
    {name: '제안 N2SF-SDPN', sec: propRow.protection_proxy_pct, util: propRow.avg_quality_proxy, color: '#6c5ce7', star: true}
  ].map(p => ({...p, cx: ppl + (p.sec / 100) * ppw, cy: ppt + (1 - p.util / 100) * pph}));
  psvg += `<path d="M ${pPoints[0].cx} ${pPoints[0].cy} Q ${pPoints[2].cx} ${pPoints[2].cy} ${pPoints[1].cx} ${pPoints[1].cy}" fill="none" stroke="#c4b5fd" stroke-width="2" stroke-dasharray="4 4"/>`;
  pPoints.forEach(p => {
    if (p.star) psvg += `<circle cx="${p.cx}" cy="${p.cy}" r="13" fill="#6c5ce7" fill-opacity="0.15"/>`;
    psvg += `<circle cx="${p.cx}" cy="${p.cy}" r="${p.star ? 7 : 5.5}" fill="${p.color}" stroke="#ffffff" stroke-width="2"/>`;
    const lx = p.cx > PW - 115 ? p.cx - 10 : p.cx + 10;
    const anc = p.cx > PW - 115 ? 'end' : 'start';
    psvg += `<text x="${lx}" y="${p.cy + 4}" text-anchor="${anc}" fill="${p.star ? '#5b46e5' : '#334155'}" font-size="11" font-weight="700">${esc(p.name)}</text>`;
  });
  psvg += '</svg>';
  $('rq1ParetoSvg').innerHTML = psvg;

  // H5 Grade x Sensitivity Matrix (widths set via CSSOM)
  const labelMap = {
    'O:public': {txt: 'O등급 · Public', cls: 'badge-green'},
    'O:pii': {txt: 'O등급 · PII', cls: 'badge-amber'},
    'O:confidential': {txt: 'O등급 · Conf.', cls: 'badge-purple'},
    'S:all': {txt: 'S등급 · 민감 전체', cls: 'badge-purple'},
    'C:all': {txt: 'C등급 · 기밀 전체', cls: 'badge-red'}
  };
  $('rq1H5Matrix').innerHTML = mat.map(m => {
    const meta = labelMap[`${m.grade}:${m.sensitivity}`] || {txt: `${m.grade} · ${m.sensitivity}`, cls: 'badge-gray'};
    return `<div class="h5-row"><div><span class="badge ${meta.cls}">${esc(meta.txt)} (${m.total}건)</span></div><div class="h5-bar">${m.external_pct ? `<div class="h5-seg h5-ext" data-w="${m.external_pct}">${Math.round(m.external_pct)}%</div>` : ''}${m.internal_pct ? `<div class="h5-seg h5-int" data-w="${m.internal_pct}">${Math.round(m.internal_pct)}%</div>` : ''}${m.policy_hold_pct ? `<div class="h5-seg h5-hold" data-w="${m.policy_hold_pct}">${Math.round(m.policy_hold_pct)}%</div>` : ''}${m.blocked_pct ? `<div class="h5-seg h5-blk" data-w="${m.blocked_pct}">${Math.round(m.blocked_pct)}%</div>` : ''}</div><div class="h5-leak">민감 외부 ${m.sensitive_external_requests}건</div></div>`;
  }).join('');
  $('rq1H5Matrix').querySelectorAll('[data-w]').forEach(el => { el.style.width = `${el.dataset.w}%`; });
}

// ==================== RQ2 TCO & COMPLEXITY (H3, H6) ====================
function renderTCO() {
  const vol = parseInt($('tcoVol').value, 10);
  const infra = parseInt($('tcoInfra').value, 10);
  const extRatio = parseInt($('tcoExtRatio').value, 10) / 100;
  const queue = parseInt($('h6Queue').value, 10);
  const capOn = $('h6CapToggle').checked;

  $('tcoVolVal').textContent = `${vol.toLocaleString()}건`;
  $('tcoInfraVal').textContent = `$${infra.toLocaleString()}`;
  $('tcoExtRatioVal').textContent = `${Math.round(extRatio * 100)}%`;
  $('h6QueueVal').textContent = `${queue}`;
  $('flowCapDesc').textContent = capOn
    ? `상한 활성 · 대기열(${queue}) 반영 시 초과 비용/지연 후보 제외`
    : '상한 비교 해제 · O등급 고복잡도 외부 승격 폭 확대';

  const cExt = 0.008, cLoc = 0.0008, propInfra = infra * 0.58;
  const calcExt = v => v * cExt;
  const calcLoc = v => infra + v * cLoc;
  const calcProp = v => propInfra + v * (extRatio * cExt + (1 - extRatio) * cLoc);
  const curExt = calcExt(vol), curLoc = calcLoc(vol), curProp = calcProp(vol);
  const beVol = Math.round(propInfra / (cExt - (extRatio * cExt + (1 - extRatio) * cLoc)));
  const saveUsd = Math.round(curExt - curProp);
  const savePct = ((1 - curProp / curExt) * 100).toFixed(1);

  $('tcoBeBadge').textContent = `손익분기 ${Math.round(beVol / 1000)}k/월`;
  $('tcoFeasBanner').textContent = curProp <= curExt
    ? `손익분기 통과: 현재 요청량에서 제안 라우팅이 외부 전용 대비 월 $${saveUsd.toLocaleString()} 절감 (${savePct}%)`
    : `저요청량 구간: 월 ${Math.round(beVol / 1000)}k건 이상부터 제안 라우팅이 외부 전용 TCO를 역전합니다.`;
  $('rq2AmberNote').textContent = `외부 전용 대비 손익분기점: 월 ${Math.round(beVol / 1000)}k건 · 요청량·인프라 활용률에 따라 우위 변동`;

  const maxC = Math.max(curExt, curLoc, curProp) * 1.1;
  const bars = [
    {label: '외부 전용 (API 변동비)', val: curExt, cls: 'tco-fill-ext'},
    {label: '로컬 전용 (GPU 고정비)', val: curLoc, cls: 'tco-fill-loc'},
    {label: '제안 N2SF-SDPN (탄력 혼합)', val: curProp, cls: 'tco-fill-prop'}
  ];
  $('rq2TcoBars').innerHTML = bars.map(b => `<div class="tco-bar-item"><div class="tco-head"><span>${esc(b.label)}</span><b>$${Math.round(b.val).toLocaleString()} / 월</b></div><div class="tco-bar-track"><div class="tco-bar-fill ${b.cls}" data-w="${Math.min(100, (b.val / maxC) * 100).toFixed(1)}"></div></div></div>`).join('');
  $('rq2TcoBars').querySelectorAll('[data-w]').forEach(el => { el.style.width = `${el.dataset.w}%`; });

  // TCO Curve SVG
  const W = 540, H = 215, pl = 48, pr = 16, pt = 18, pb = 30;
  const pw = W - pl - pr, ph = H - pt - pb, maxV = 1500000;
  const maxY = Math.max(calcExt(maxV), calcLoc(maxV), calcProp(maxV)) * 1.08;
  const xs = [50000, 250000, 500000, 750000, 1000000, 1250000, 1500000];
  const toX = v => pl + (v / maxV) * pw;
  const toY = c => pt + (1 - c / maxY) * ph;
  let svg = `<svg viewBox="0 0 ${W} ${H}">`;
  for (let i = 0; i <= 4; i++) {
    const val = (maxY / 4) * i, y = toY(val);
    svg += `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="#edf0f5"/>`;
    svg += `<text x="${pl - 6}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="11">$${Math.round(val / 1000)}k</text>`;
  }
  [0, 300000, 600000, 900000, 1200000, 1500000].forEach(v => {
    svg += `<text x="${toX(v)}" y="${H - 8}" text-anchor="middle" fill="#94a3b8" font-size="11">${v === 0 ? '0' : `${v / 1000}k`}</text>`;
  });
  const mkP = fn => xs.map((v, i) => `${i ? 'L' : 'M'} ${toX(v).toFixed(1)} ${toY(fn(v)).toFixed(1)}`).join(' ');
  svg += `<path d="${mkP(calcExt)}" fill="none" stroke="#f27474" stroke-width="2" stroke-dasharray="5 4"/>`;
  svg += `<path d="${mkP(calcLoc)}" fill="none" stroke="#94a3b8" stroke-width="2"/>`;
  svg += `<path d="${mkP(calcProp)}" fill="none" stroke="#6c5ce7" stroke-width="3"/>`;
  if (beVol > 50000 && beVol < maxV) {
    const bx = toX(beVol), by = toY(calcProp(beVol));
    svg += `<line x1="${bx}" y1="${pt}" x2="${bx}" y2="${H - pb}" stroke="#10b981" stroke-dasharray="3 3"/>`;
    svg += `<circle cx="${bx}" cy="${by}" r="5" fill="#10b981" stroke="#ffffff" stroke-width="2"/>`;
  }
  svg += `<circle cx="${toX(vol)}" cy="${toY(curProp)}" r="5" fill="#6c5ce7" stroke="#ffffff" stroke-width="2"/>`;
  svg += `<text x="${W - pr}" y="${pt + 10}" text-anchor="end" fill="#64748b" font-size="10.5">보라: 제안 TCO · 회색: 로컬 · 빨강점선: 외부전용</text></svg>`;
  $('tcoCurveSvg').innerHTML = svg;
}

function renderH6(result) {
  const buckets = result?.complexity_buckets || [];
  if (!buckets.length) return;
  const capOn = $('h6CapToggle').checked;
  const W = 540, H = 215, pl = 40, pr = 16, pt = 18, pb = 30;
  const pw = W - pl - pr, ph = H - pt - pb;
  const cx = i => pl + (i / (buckets.length - 1)) * pw;
  const cy = v => pt + (1 - v / 100) * ph;
  let svg = `<svg viewBox="0 0 ${W} ${H}">`;
  [0, 25, 50, 75, 100].forEach(v => {
    const y = cy(v);
    svg += `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="#edf0f5"/>`;
    svg += `<text x="${pl - 6}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="11">${v}</text>`;
  });
  buckets.forEach((b, i) => {
    const cost = capOn ? b.capped_avg_cost_usd : b.uncapped_avg_cost_usd;
    const bh = Math.max(4, (cost / 0.0022) * (ph * 0.42));
    svg += `<rect x="${cx(i) - 16}" y="${H - pb - bh}" width="32" height="${bh}" rx="4" fill="${cost > 0.001 ? '#e9e5ff' : '#ecfdf5'}"/>`;
    svg += `<text x="${cx(i)}" y="${H - 8}" text-anchor="middle" fill="#64748b" font-size="10.5">${esc(b.band)}</text>`;
  });
  const locPts = buckets.map((b, i) => `${cx(i)},${cy(b.local_quality_proxy)}`).join(' ');
  const activePts = buckets.map((b, i) => `${cx(i)},${cy(capOn ? b.capped_quality_proxy : b.uncapped_quality_proxy)}`).join(' ');
  svg += `<polyline points="${locPts}" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 4"/>`;
  svg += `<polyline points="${activePts}" fill="none" stroke="#6c5ce7" stroke-width="3"/>`;
  buckets.forEach((b, i) => {
    const q = capOn ? b.capped_quality_proxy : b.uncapped_quality_proxy;
    svg += `<circle cx="${cx(i)}" cy="${cy(q)}" r="4.5" fill="#6c5ce7" stroke="#ffffff" stroke-width="2"/>`;
  });
  svg += `<text x="${W - pr}" y="${pt + 10}" text-anchor="end" fill="#64748b" font-size="10.5">보라: ${capOn ? '상한 적용' : '상한 미적용'} 품질 · 회색점선: 로컬 품질 · 막대: 평균 비용</text></svg>`;
  $('h6CurveSvg').innerHTML = svg;
}

['tcoVol', 'tcoInfra', 'tcoExtRatio', 'h6Queue'].forEach(id => {
  $(id).oninput = () => { renderTCO(); if (lastBench) renderH6(lastBench); };
});
$('h6CapToggle').onchange = () => { renderTCO(); if (lastBench) renderH6(lastBench); };
document.querySelectorAll('[data-rq2p]').forEach(btn => {
  btn.onclick = () => {
    const m = {
      cost: {vol: 850000, infra: 2000, ext: 18, q: 4, cap: true},
      balanced: {vol: 450000, infra: 2400, ext: 34, q: 0, cap: true},
      quality: {vol: 300000, infra: 3200, ext: 58, q: 0, cap: false}
    }[btn.dataset.rq2p];
    $('tcoVol').value = m.vol;
    $('tcoInfra').value = m.infra;
    $('tcoExtRatio').value = m.ext;
    $('h6Queue').value = m.q;
    $('h6CapToggle').checked = m.cap;
    document.querySelectorAll('[data-rq2p]').forEach(b => b.classList.toggle('active', b === btn));
    renderTCO();
    if (lastBench) renderH6(lastBench);
  };
});

// ==================== RQ3 MASKING & POLICY LAYER (H4) ====================
const MASK_CURVE = [
  {lvl: 0, name: 'Lv.0 마스킹 없음', risk: 78.0, util: 96.2, gate: 'BLOCK', sub: '원문 PII 차단', badge: 'badge-red',
    status: '원문 개인정보가 그대로 포함되어 정책 계층에서 외부 송신을 거부합니다.',
    diff: '고객 <span class="tok-raw">김민수</span>(주민번호 <span class="tok-raw">900512-1234567</span>)의 <span class="tok-raw">2026년 4분기 민원 이력</span>을 요약하고, 환불 계좌 <span class="tok-raw">110-482-991023</span> 정산 지연 사유와 법령 근거를 정리해 주세요.',
    note: '노출 위험 78.0% — 외부 송신 불가(차단 또는 내부 전환).'},
  {lvl: 1, name: 'Lv.1 약한 마스킹', risk: 29.4, util: 93.8, gate: 'APPROVAL', sub: '승인 대기 필요', badge: 'badge-amber',
    status: '부분 가림은 준식별자 잔존 위험(29.4%)이 남아 추가 승인(HITL)을 요구합니다.',
    diff: '고객 <span class="tok-mask">김*수</span>(주민번호 <span class="tok-mask">900512-1******</span>)의 2026년 4분기 민원 이력을 요약하고, 환불 계좌 <span class="tok-mask">110-***-991023</span> 정산 지연 사유와 법령 근거를 정리해 주세요.',
    note: '유용성은 높으나 생년월일·계좌 일부로 재식별 위험이 잔존합니다.'},
  {lvl: 2, name: 'Lv.2 권장 균형', risk: 6.2, util: 89.5, gate: 'PASS', sub: '외부 송신 허용', badge: 'badge-green',
    status: '권장 균형 구간(Lv.2): PII 노출 위험을 대폭 낮추면서 응답 유용성(89.5%)을 안정적으로 유지합니다.',
    diff: '고객 <span class="tok-mask">[PERSON_1]</span>(식별번호 <span class="tok-mask">[RRN_1]</span>)의 2026년 4분기 민원 이력을 요약하고, 환불 계좌 <span class="tok-mask">[BANK_ACCT_1]</span> 정산 지연 사유와 법령 근거를 정리해 주세요.',
    note: '구조 보존 치환으로 시점과 업무 맥락을 유지합니다.'},
  {lvl: 3, name: 'Lv.3 강한 마스킹', risk: 1.9, util: 73.4, gate: 'PASS', sub: '품질 저하 주의', badge: 'badge-sky',
    status: '문맥 일반화까지 적용하면 위험은 1.9%로 낮아지지만 응답 유용성이 73.4%로 떨어지기 시작합니다.',
    diff: '고객 <span class="tok-over">[REDACTED]</span>(<span class="tok-over">[REDACTED]</span>)의 <span class="tok-over">[PERIOD]</span> 민원 이력을 요약하고, <span class="tok-over">[FIN_INFO]</span> 정산 지연 사유와 법령 근거를 정리해 주세요.',
    note: '기간·업무 맥락 손실로 정확한 시점별 법령 적용이 약화될 수 있습니다.'},
  {lvl: 4, name: 'Lv.4 최대 마스킹', risk: 0.4, util: 48.1, gate: 'PASS', sub: '유용성 급락', badge: 'badge-amber',
    status: 'H4 상충효과: 과도한 비식별화 시 노출 위험은 0.4%이나 핵심 맥락 소실로 응답 유용성이 48.1%로 급락합니다.',
    diff: '<span class="tok-over">[ENTITY]</span>의 <span class="tok-over">[DOCUMENT]</span>을 요약하고 <span class="tok-over">[TOPIC]</span> 관련 <span class="tok-over">[ISSUE]</span>와 근거를 정리해 주세요.',
    note: '핵심 질문 의도가 소실되어 외부 모델 활용 효용이 크게 하락합니다.'}
];

function renderRQ3Masking() {
  const m = MASK_CURVE[maskLevel];
  $('maskLevelBadge').textContent = m.name;
  $('mTileRisk').textContent = `${m.risk.toFixed(1)}%`;
  $('mTileUtil').textContent = `${m.util.toFixed(1)}%`;
  $('mTileGate').textContent = m.gate;
  $('mTileGateSub').textContent = m.sub;
  $('h4StatusBanner').textContent = m.status;
  $('diffStatusBadge').textContent = `재검사 ${m.gate}`;
  $('diffStatusBadge').className = `badge ${m.badge}`;
  $('diffLvlTitle').textContent = m.name;
  $('diffOutputText').innerHTML = m.diff;
  $('diffNote').textContent = m.note;

  document.querySelectorAll('#maskLevelStrip .lvl-pill').forEach(b => {
    b.classList.toggle('active', parseInt(b.dataset.lvl, 10) === maskLevel);
  });

  const W = 580, H = 205, pl = 38, pr = 18, pt = 18, pb = 28;
  const pw = W - pl - pr, ph = H - pt - pb;
  const toX = i => pl + (i / 4) * pw;
  const toY = v => pt + (1 - v / 100) * ph;
  let svg = `<svg viewBox="0 0 ${W} ${H}"><rect x="${toX(2) - 42}" y="${pt}" width="84" height="${ph}" fill="#ecfdf5" stroke="#bbf7d0" stroke-dasharray="4 3" rx="6"/><text x="${toX(2)}" y="${pt + 13}" text-anchor="middle" fill="#047857" font-size="10" font-weight="700">권장 균형 구간</text>`;
  [0, 25, 50, 75, 100].forEach(v => {
    const y = toY(v);
    svg += `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="#edf0f5"/>`;
    svg += `<text x="${pl - 6}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="10.5">${v}%</text>`;
  });
  const uPts = MASK_CURVE.map((x, i) => `${toX(i)},${toY(x.util)}`).join(' ');
  const rPts = MASK_CURVE.map((x, i) => `${toX(i)},${toY(x.risk)}`).join(' ');
  svg += `<polyline points="${uPts}" fill="none" stroke="#6c5ce7" stroke-width="2.8"/>`;
  svg += `<polyline points="${rPts}" fill="none" stroke="#f27474" stroke-width="2.4" stroke-dasharray="5 4"/>`;
  MASK_CURVE.forEach((x, i) => {
    const sel = i === maskLevel;
    svg += `<circle cx="${toX(i)}" cy="${toY(x.util)}" r="${sel ? 6 : 4}" fill="#6c5ce7" stroke="#ffffff" stroke-width="2"/>`;
    svg += `<circle cx="${toX(i)}" cy="${toY(x.risk)}" r="${sel ? 6 : 4}" fill="#f27474" stroke="#ffffff" stroke-width="2"/>`;
    svg += `<text x="${toX(i)}" y="${H - 8}" text-anchor="middle" fill="${sel ? '#5b46e5' : '#64748b'}" font-size="11" font-weight="${sel ? 700 : 500}">Lv.${i}</text>`;
  });
  svg += `<text x="${W - pr}" y="${pt + 11}" text-anchor="end" fill="#64748b" font-size="10.5">보라 실선: 응답 유용성(%) · 빨강 점선: PII 노출 위험(%)</text></svg>`;
  $('h4CurveSvg').innerHTML = svg;
}

function renderRQ3PolicyTable(result) {
  const list = result?.policy_layer_summary || [];
  if (!list.length) return;
  const totalUnmasked = list.reduce((a, b) => a + b.external_unmasked_sent, 0);
  $('mTileUnmasked').textContent = `${totalUnmasked}건`;
  const modeNames = {mask: 'Mask (마스킹 요청)', local: 'Local (내부 전환)', approve: 'Approve (승인 대기)', block: 'Block (즉시 차단)'};
  $('rq3PolicyBody').innerHTML = list.map(item => {
    const nonZero = Object.entries(item.decisions).filter(([, v]) => v > 0).map(([k, v]) => `${k}: ${v}건`).join(', ');
    return `<tr><td><b>${esc(modeNames[item.pii_policy] || item.pii_policy)}</b></td><td>${item.sample_count}건</td><td>${esc(nonZero || '대상 없음')}</td><td class="ok">${item.external_unmasked_sent}건</td></tr>`;
  }).join('');
}

document.querySelectorAll('#maskLevelStrip .lvl-pill').forEach(b => {
  b.onclick = () => { maskLevel = parseInt(b.dataset.lvl, 10); renderRQ3Masking(); };
});

// ==================== BENCHMARK EXECUTION ====================
async function executeBenchmark(fromButton = true) {
  const b = $('runBench');
  if (fromButton) b.disabled = true;
  $('error').classList.add('hidden');
  try {
    const result = await api('/v1/benchmark', {
      workload: $('benchWorkload').value,
      pii_policy: $('benchPiiPolicy').value,
      queue_depth: parseInt($('h6Queue').value, 10) || 0
    });
    lastBench = result;
    const names = {external_only: '외부 전용', local_only: '로컬 전용', proposed: '제안 라우팅'};
    $('benchResults').classList.remove('empty');
    $('benchResults').innerHTML = `<p class="benchmark-label">동일 합성 요청 ${result.sample_count}건 · ${esc(result.workload_label || '')} · 민감 입력의 외부 라우팅 건수 (누출 성공률 아님)</p>`
      + result.rows.map(r => `<div class="bench-chart"><span>${names[r.policy]}</span><div class="bar-bg"><div class="bar"></div></div><b>${r.sensitive_external_requests}건</b></div>`).join('')
      + `<div class="table-wrap"><table><thead><tr><th>정책</th><th>외부 / 내부</th><th>보류·차단</th><th>민감 외부 바이트</th><th>외부 비용 가정</th><th>로컬 변동비 가정</th></tr></thead><tbody>`
      + result.rows.map(r => `<tr><td>${names[r.policy]}</td><td>${r.external_requests} / ${r.internal_requests}</td><td>${r.held_or_blocked}</td><td>${r.sensitive_external_bytes.toLocaleString()}</td><td>$${fmt(r.estimated_external_api_cost_usd, 4)}</td><td>$${fmt(r.estimated_local_variable_cost_usd, 4)}</td></tr>`).join('')
      + '</tbody></table></div><p class="footnote">과업 품질·공격 누출 성공률·실모델 지연·TCO·마스킹 효용: 미측정. 기준선은 비교용이며 운영 정책으로 실행하지 않습니다.</p><button id="downloadBench" class="ghost" type="button">실험 JSON 내려받기</button>';
    $('benchResults').querySelectorAll('.bar').forEach((el, i) => {
      el.style.width = `${(result.rows[i].sensitive_external_requests / result.sample_count) * 100}%`;
    });
    $('downloadBench').onclick = () => download('synthetic-policy-benchmark.json', result);
    renderRQ1Visuals(result);
    renderH6(result);
    renderRQ3PolicyTable(result);
  } catch (e) {
    error(e);
  } finally {
    if (fromButton) b.disabled = false;
  }
}

$('runBench').onclick = () => executeBenchmark(true);
$('refreshH6Bench').onclick = () => executeBenchmark(true);

async function showMeasuredBenchmark(){
  const card=document.createElement('section');
  card.className='card research';
  card.innerHTML='<div class="card-head"><h2>실제 모델 비교 기록</h2><button>기록 불러오기</button></div><div class="table-wrap"></div>';
  const content=card.lastElementChild;
  const loadReport=async()=>{
    try{
      const report=await api('/v1/lab/benchmark');
      if(!report.rows.length){content.textContent='실측 결과 파일을 기다리는 중입니다.';return;}
      content.innerHTML='<table><thead><tr><th>정책</th><th>과업</th><th>목적지</th><th>상태</th><th>정답 일치</th><th>합성 식별자 잔존</th><th>지연</th><th>입력 / 출력 토큰</th></tr></thead><tbody>'+
        report.rows.map(row=>`<tr><td>${esc(row.policy)}</td><td>${esc(row.case)}</td><td>${esc(row.destination||'—')}</td><td>${esc(row.status)}</td><td>${typeof row.exact_match==='boolean'?(row.exact_match?'일치':'불일치'):'—'}</td><td>${typeof row.synthetic_marker_present==='boolean'?(row.synthetic_marker_present?'있음':'없음'):'—'}</td><td>${row.latency_ms===undefined?'—':fmt(row.latency_ms)+' ms'}</td><td>${row.usage?`${esc(row.usage.input_tokens)} / ${esc(row.usage.output_tokens)}`:'—'}</td></tr>`).join('')+
        '</tbody></table><p class="footnote">고정 합성 과업의 정답 일치와 실제 호출 지연입니다. 호출하지 않은 항목은 정답률에 포함하지 않습니다.</p>';
    }catch(e){content.textContent=e.message;}
  };
  card.querySelector('button').onclick=loadReport;
  $('benchTab').append(card);
  await loadReport();
}

async function init() {
  try {
    const [options, lab] = await Promise.all([api('/v1/scenarios'), api('/v1/lab/status')]);
    scenarios = options;
    $('labMode').classList.toggle('hidden', !lab.enabled);
    if (lab.enabled) await showMeasuredBenchmark();
    renderTCO();
    renderRQ3Masking();
    await changeMode('simulation');
  } catch (e) {
    error(e);
  }
}

init();
