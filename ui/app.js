'use strict';
const $ = id => document.getElementById(id);
let mode = 'simulation', token = '', snapshot = {requests:[],events:[]}, selected = null;
let streamController, refreshTimer, lastId = 0;
let scenarios = [];
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (n,d=2) => typeof n === 'number' ? n.toFixed(d) : '—';
const labels = {'request.received':'요청 접수','policy.inspected':'등급·정책 확인','score.calculated':'점수 계산',
  'route.decided':'라우팅 결정','model.started':'모델 호출 시작','request.completed':'처리 결과 수신',
  'enforcement.requested':'격리 집행 요청','destination.suspended':'목적지 정지','governance.updated':'운영 상태 변경'};
const reasons = {C_NO_AI_ROUTE:'C등급은 AI 처리 경로를 열지 않습니다.',GATEWAY_HARD_DENY:'게이트웨이의 결정적 차단을 유지합니다.',
  GATEWAY_HOLD:'게이트웨이 검사 결과 보류',LOW_TRUST_AND_CONFIRMED_RISK:'낮은 신뢰 점수와 위험 신호로 격리를 요청했습니다.',
  LOCAL_POLICY_OR_UTILITY:'정책 조건과 효용 계산에 따라 내부 AI를 선택했습니다.',EXTERNAL_ELIGIBLE_AND_SELECTED:'외부 처리 조건을 충족하고 후보 효용이 더 높습니다.',
  MASK_AND_REINSPECT_AT_GATEWAY:'마스킹 후 게이트웨이 재검사가 필요합니다.',GATEWAY_APPROVAL_REQUIRED:'게이트웨이의 승인 확인이 필요합니다.',
  NO_ELIGIBLE_DESTINATION:'모든 조건을 충족하는 목적지가 없습니다.',TERMINAL_QUARANTINED:'이미 격리 요청된 단말입니다.',PII_POLICY_BLOCK:'개인정보 차단 정책을 적용했습니다.'};
function error(e){$('error').textContent=e.message||String(e);$('error').classList.remove('hidden');}
async function api(path,body){
  const headers = {};if(token)headers.Authorization=`Bearer ${token}`;
  if(body!==undefined)headers['Content-Type']='application/json';
  const r=await fetch(path,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)});
  const data=await r.json();if(!r.ok)throw new Error(data.error||`HTTP ${r.status}`);return data;
}
async function refresh(){
  const current=mode;
  const data=await api(`/v1/snapshot?mode=${mode}`);
  if(current!==mode)return;
  snapshot=data;
  if(!selected||!data.requests.some(r=>r.request_id===selected))selected=data.requests.at(-1)?.request_id;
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
function render(){
  const rows=snapshot.requests;
  $('statRequests').textContent=rows.length;
  $('statRoutes').textContent=`${rows.filter(r=>r.decision.target_model==='ext-ai-model').length} / ${rows.filter(r=>r.decision.target_model==='int-ai-model').length}`;
  $('statBlocked').textContent=rows.filter(r=>!r.decision.target_model).length;
  $('statDestination').textContent=snapshot.suspended?'SUSPENDED':'ACTIVE';
  $('statDestination').classList.toggle('bad',snapshot.suspended);
  $('quarantineCount').textContent=`${snapshot.quarantined?.length||0}건 · ${mode==='simulation'?'메모리 상태':'PEP 확인 필요'}`;
  $('resumeRequester').textContent=snapshot.resume_requester||'—';
  $('requestResume').disabled=!snapshot.suspended||!!snapshot.resume_requester||mode!=='simulation';
  $('approveResume').disabled=!snapshot.resume_requester||mode!=='simulation';
  $('requestList').innerHTML=rows.length?rows.slice().reverse().map(r=>`<button class="request-item ${r.request_id===selected?'selected':''}" data-request="${esc(r.request_id)}">${esc(r.decision.decision)} <small>${esc(r.request_id)}</small></button>`).join(''):'<p class="empty">아직 요청이 없습니다.</p>';
  $('requestList').querySelectorAll('[data-request]').forEach(el=>el.onclick=()=>{selected=el.dataset.request;render();});
  const row=rows.find(r=>r.request_id===selected);
  const d=row?.decision, s=d?.scores;
  $('requestBadge').textContent=selected||'요청 대기';
  $('terminalLabel').textContent=row?.terminal_id||'요청 출발점';
  $('decision').textContent=d?.decision||'READY';
  $('reason').textContent=d?reasons[d.reason_codes[0]]||d.reason_codes[0]:'시나리오를 실행해 보세요.';
  $('decisionDetail').textContent=d?`${d.target_model||'호출 대기/차단'} · 정책 계산 ${fmt(d.sdpn_latency_ms,3)} ms · ${d.policy_version}`:'UI는 서버가 발행한 요청별 이벤트를 표시합니다.';
  $('grade').textContent=d?`세션 등급 ${d.effective_grade}`:'—';
  $('flowScore').textContent=fmt(s?.ts_flow_baseline);
  $('combinedScore').textContent=fmt(s?.ts_combined);
  $('enforcementBadge').textContent=d?.enforcement_status==='pending_pep'?'PEP 적용 대기':d?.enforcement_status==='memory_only'?'메모리 모의 격리':'커널 집행 미연동';
  $('internalRoute').classList.toggle('active',d?.target_model==='int-ai-model');
  $('externalRoute').classList.toggle('active',d?.target_model==='ext-ai-model');
  $('contributions').innerHTML=s?s.top_contributors.map(c=>`<div class="contribution"><span>${esc(c.feature)}</span><div class="bar-bg"><div class="bar"></div></div><b>${fmt(c.delta)}</b></div>`).join(''):'<p class="empty">계산 결과를 기다리고 있습니다.</p>';
  // Set dynamic geometry through CSSOM rather than executing data as markup.
  $('contributions').querySelectorAll('.bar').forEach((el,i)=>{el.style.width=`${Math.min(100,Math.abs(s.top_contributors[i].delta)*100)}%`;});
  $('candidates').innerHTML=d?.candidates?.length?d.candidates.map(c=>`<tr><td>${esc(c.zone==='internal'?'내부 AI':'외부 AI')}</td><td class="${c.eligible?'ok':'bad'}">${c.eligible?'적격':'제외'}<small>${esc(c.exclusions.join(', '))}</small></td><td>${fmt(c.estimated_latency_ms,0)} ms</td><td>$${fmt(c.estimated_cost_usd,4)}</td><td>${fmt(c.utility,3)}</td></tr>`).join(''):'<tr><td colspan="5" class="empty">후보 계산 전이거나 정책에서 먼저 차단되었습니다.</td></tr>';
  const events=snapshot.events.filter(e=>e.request_id===selected);
  $('timeline').innerHTML=events.length?events.slice().reverse().map(e=>`<div class="event"><time>${esc(new Date(e.time).toLocaleTimeString('en-GB',{hour12:false}))}.${new Date(e.time).getMilliseconds().toString().padStart(3,'0')}</time><b>${esc(labels[e.type]||e.type)}</b><span>${esc(detail(e))}</span></div>`).join(''):'<p class="empty">요청별 이벤트를 기다리고 있습니다.</p>';
  const stages=['request.received','policy.inspected','score.calculated','route.decided','request.completed'];
  [...$('steps').children].forEach((el,i)=>el.classList.toggle('done',events.some(e=>e.type===stages[i])));
}
async function connectStream(){
  streamController?.abort();const control=new AbortController();streamController=control;
  while(!control.signal.aborted){
    try{
      $('connection').textContent='연결 중';
      const headers=token?{Authorization:`Bearer ${token}`}:{ };
      const response=await fetch(`/events/stream?mode=${mode}&after=${lastId}`,{headers,signal:control.signal});
      if(!response.ok)throw new Error('이벤트 연결 인증을 확인하세요.');
      $('connection').textContent='● LIVE · SSE';
      const reader=response.body.getReader(), decoder=new TextDecoder();let buffer='';
      while(true){const {done,value}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});
        let at;while((at=buffer.indexOf('\n\n'))!==-1){const packet=buffer.slice(0,at);buffer=buffer.slice(at+2);
          if(packet.includes('event: reset')){lastId=0;await refresh();lastId=snapshot.last_event_id;continue;}
          const line=packet.split('\n').find(x=>x.startsWith('data: '));if(!line)continue;
          const event=JSON.parse(line.slice(6));lastId=event.id;
          if(event.type==='request.received')selected=event.request_id;
          clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>refresh().catch(error),30);
        }
      }
    }catch(e){if(control.signal.aborted)return;$('connection').textContent='재연결 대기';}
    if(!control.signal.aborted)await new Promise(r=>setTimeout(r,1500));
  }
}
async function changeMode(next){
  mode=next;selected=null;lastId=0;streamController?.abort();
  $('simulationMode').classList.toggle('selected',mode==='simulation');$('gatewayMode').classList.toggle('selected',mode==='gateway');
  $('labMode').classList.toggle('selected',mode==='lab');
  $('tokenPanel').classList.toggle('hidden',mode!=='gateway');$('demoBar').classList.toggle('hidden',mode==='gateway');
  $('modeHint').textContent={simulation:'실제 정책 계산 · 모의 AI 응답 · 메모리 격리',
    gateway:'인증된 게이트웨이 보고 · 실제 집행은 PEP에서 확인',lab:'합성 질문 · 실제 모델 호출 · 응답 시간과 토큰 수'}[mode];
  const cases=mode==='lab'?scenarios.filter(s=>['public','sensitive','classified','budget'].includes(s.id)):scenarios;
  $('scenario').innerHTML=cases.map(s=>`<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('');
  if(mode==='lab')$('scenario').value='sensitive';
  snapshot={requests:[],events:[]};render();
  try{await refresh();lastId=snapshot.last_event_id;connectStream();}catch(e){error(e);$('connection').textContent='인증 필요';}
}
document.querySelectorAll('[data-tab]').forEach(el=>el.onclick=()=>{
  document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('active',b===el));
  ['live','bench','scope'].forEach(t=>$(t+'Tab').classList.toggle('hidden',t!==el.dataset.tab));
});
$('simulationMode').onclick=()=>changeMode('simulation');$('gatewayMode').onclick=()=>changeMode('gateway');
$('labMode').onclick=()=>changeMode('lab');
$('connectGateway').onclick=()=>{token=$('apiToken').value;$('apiToken').value='';$('error').classList.add('hidden');changeMode('gateway');};
$('runDemo').onclick=async()=>{const button=$('runDemo'), activeMode=mode;button.disabled=true;$('error').classList.add('hidden');try{const d=await api(mode==='lab'?'/v1/lab/run':'/v1/demo',{scenario:$('scenario').value});if(mode===activeMode){selected=d.request_id;await refresh();}}catch(e){error(e);}finally{button.disabled=false;}};
async function governance(operation,actor){try{await api('/v1/demo/governance',{operation,actor});await refresh();}catch(e){error(e);}}
$('requestResume').onclick=()=>governance('request_resume','demo-alice');$('approveResume').onclick=()=>governance('approve_resume','demo-bob');
function download(name,data){const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
$('export').onclick=()=>download(`sdpn-${mode}-observations.json`,{mode,...snapshot});
$('runBench').onclick=async()=>{const b=$('runBench');b.disabled=true;try{const result=await api('/v1/benchmark',{});const names={external_only:'외부 전용',local_only:'로컬 전용',proposed:'제안 라우팅'};
  $('benchResults').classList.remove('empty');$('benchResults').innerHTML=`<p class="benchmark-label">동일 합성 요청 ${result.sample_count}건 · 민감 입력의 외부 라우팅 건수 (누출 성공률 아님)</p>`+result.rows.map(r=>`<div class="bench-chart"><span>${names[r.policy]}</span><div class="bar-bg"><div class="bar"></div></div><b>${r.sensitive_external_requests}건</b></div>`).join('')+`<div class="table-wrap"><table><thead><tr><th>정책</th><th>외부 / 내부</th><th>보류·차단</th><th>민감 외부 바이트</th><th>외부 비용 가정</th><th>로컬 변동비 가정</th></tr></thead><tbody>`+result.rows.map(r=>`<tr><td>${names[r.policy]}</td><td>${r.external_requests} / ${r.internal_requests}</td><td>${r.held_or_blocked}</td><td>${r.sensitive_external_bytes.toLocaleString()}</td><td>$${fmt(r.estimated_external_api_cost_usd,4)}</td><td>$${fmt(r.estimated_local_variable_cost_usd,4)}</td></tr>`).join('')+'</tbody></table></div><p class="footnote">과업 품질·공격 누출 성공률·실모델 지연·TCO·마스킹 효용: 미측정. 기준선은 비교용이며 운영 정책으로 실행하지 않습니다.</p><button id="downloadBench" class="ghost">실험 JSON 내려받기</button>';
  $('benchResults').querySelectorAll('.bar').forEach((el,i)=>el.style.width=`${result.rows[i].sensitive_external_requests/result.sample_count*100}%`);
  $('downloadBench').onclick=()=>download('synthetic-policy-benchmark.json',result);
}catch(e){error(e);}finally{b.disabled=false;}};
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
async function init(){try{const [options,lab]=await Promise.all([api('/v1/scenarios'),api('/v1/lab/status')]);scenarios=options;$('labMode').classList.toggle('hidden',!lab.enabled);if(lab.enabled)showMeasuredBenchmark();await changeMode('simulation');}catch(e){error(e);}}
init();
