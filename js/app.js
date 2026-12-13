/* ASTRODETECTIVE – site logic. Participant data and scoring come from the API. */
const $=id=>document.getElementById(id);
/* LaTeX (KaTeX) helpers, see js/math.js; both fall back to plain text if KaTeX is missing */
const mathIn=el=>{try{window.TEX&&TEX.render(el)}catch(e){}};
const texInto=(el,tex,plain)=>{if(window.TEX)TEX.into(el,tex,plain);else el.textContent=plain};
const store={get(k){try{return localStorage.getItem(k)}catch(e){return null}},set(k,v){try{localStorage.setItem(k,v)}catch(e){}},del(k){try{localStorage.removeItem(k)}catch(e){}}};
let user=null,team=null,teamName="",current=0,subs=[],finds=[],responses={},t0=0,t1=0,ph="",tick,base=0,eventState=null,serverPhases=[],serverPhase=null,activeProblem=null,draftTimer=null,stateTimer=null;
async function api(path,options={}){
  const res=await fetch(path,{credentials:"same-origin",cache:"no-store",...options,headers:{Accept:"application/json",...(options.body?{"Content-Type":"application/json"}:{}),...(options.headers||{})},...(options.body?{body:JSON.stringify(options.body)}:{})});
  const data=await res.json().catch(()=>null);
  if(!res.ok)throw new Error(data?.error||`Request failed (${res.status})`);
  return data;
}

function show(v){
  $("signin").classList.toggle("on",v==="signin");
  $("mission").classList.toggle("on",v==="mission");
  document.body.classList.toggle("in",v==="mission");
  if(v==="signin") $("teamName").focus({preventScroll:true});
}
function route(){
  const h=location.hash.replace("#","");
  if(user&&h!=="signin") show("mission"); else { show("signin"); if(h!=="signin") location.hash="signin"; }
}

/* ---- sign in: organizer-issued team name + access code ---- */
$("evDate").textContent=EVENT.date;$("evOrg").textContent=EVENT.org;
$("loginForm").onsubmit=async e=>{
  e.preventDefault();
  const accessCode=$("cid").value.trim(),name=$("teamName").value.trim(),m=$("loginMsg"),button=$("loginBtn");m.className="msg";
  if(!accessCode||!name){m.className="msg err";m.textContent="Enter your team name and access code.";return}
  button.disabled=true;m.textContent="Verifying team access…";
  try{const result=await api("/api/auth/team-login",{method:"POST",body:{team_name:name,access_code:accessCode}});m.textContent="";await start(result.team)}
  catch(err){m.className="msg err";m.textContent=err.message==="Invalid team name or access code."?"Team name or access code was not recognized. Use the code issued by your organizer.":err.message}
  finally{button.disabled=false}
};
async function start(teamData){
  team=teamData;user=teamData.id;teamName=teamData.name;$("who").textContent=teamName;
  finds=JSON.parse(store.get("finds:"+user)||"[]");$("chalName").textContent=CHALLENGE.name;
  renderRoster();renderFinds();
  try{await refreshServerState()}catch(err){$("loginMsg").className="msg err";$("loginMsg").textContent=err.message;return}
  let firstOpen=serverPhases.findIndex(p=>p.status==="AVAILABLE"||p.status==="IN_PROGRESS");
  if(firstOpen<0)firstOpen=serverPhases.findIndex(p=>p.status!=="LOCKED");
  await pick(firstOpen<0?0:firstOpen);
  renderLog();runClock();clearInterval(stateTimer);stateTimer=setInterval(()=>refreshServerState().catch(()=>{}),10000);
  location.hash="mission";
}
$("out").onclick=async()=>{
  try{await api("/api/auth/logout",{method:"POST"})}catch{}
  user=null;team=null;serverPhase=null;activeProblem=null;serverPhases=[];subs=[];clearInterval(tick);clearInterval(stateTimer);clearTimeout(draftTimer);
  $("cid").value="";$("teamName").value="";location.hash="signin";
};
async function refreshServerState(){
  eventState=await api("/api/competition/state");t0=eventState.startsAt?Date.parse(eventState.startsAt):0;t1=eventState.endsAt?Date.parse(eventState.endsAt):0;
  if(user){
    const data=await api("/api/phases");serverPhases=data.phases||[];
    subs=serverPhases.filter(p=>p.status==="SUBMITTED").map(p=>({cid:p.number,title:p.title,t:p.submittedAt?Date.parse(p.submittedAt):Date.now(),receipt:p.receiptCode,answer:"Submission received"}));
    renderList();renderLog();stamp();
    if(eventState.status==="RUNNING"&&serverPhases.some(p=>p.status!=="LOCKED")&&(!activeProblem||serverPhases[current]?.status==="LOCKED")){
      const next=serverPhases.findIndex(p=>p.status!=="LOCKED");if(next>=0)await pick(next);
    }
  }
  runClock();
}

/* ---- the five problems ---- */
function renderList(){
  const ul=$("list");ul.innerHTML="";
  serverPhases.forEach((state,i)=>{
    const sent=state.status==="SUBMITTED",locked=eventState?.status!=="RUNNING"||state.status==="LOCKED";
    const li=document.createElement("li"),b=document.createElement("button");
    b.disabled=locked;b.dataset.i=i;
    const status=eventState?.status==="NOT_STARTED"?"Sealed":eventState?.status==="ENDED"?"Closed":state.status==="LOCKED"?"Sealed":sent?"Sent":state.status==="IN_PROGRESS"?"In progress":"Open";
    b.innerHTML=`<span class="r1"><span class="n">Phase ${state.number}</span><span class="st">${status}</span></span><span class="t">${state.title}</span>`;
    b.onclick=()=>pick(i);li.appendChild(b);ul.appendChild(li);
  });
  markCurrent();
}
function renderRoster(){
  const box=$("roster");if(!box)return;box.innerHTML="";
  team?.investigators?.forEach(name=>{const li=document.createElement("li");li.textContent=name;box.appendChild(li)});
  if(!box.children.length){const li=document.createElement("li");li.textContent=teamName;box.appendChild(li)}
}
function markCurrent(){[...$("list").querySelectorAll("button")].forEach((b,j)=>b.setAttribute("aria-current",j===current))}
async function pick(i){
  current=i;const summary=serverPhases[i],g=$("gate");if(!summary)return;
  if(eventState?.status!=="RUNNING"||summary?.status==="LOCKED"){
    serverPhase=null;activeProblem=null;$("live").hidden=true;$("sideLive").hidden=true;$("hintLive").hidden=true;$("ansForm").hidden=true;g.hidden=false;
    g.innerHTML=eventState?.status==="NOT_STARTED"?"<b>The case files are sealed.</b> Phase 01 opens when the organizer starts the competition.":eventState?.status==="ENDED"?"<b>The investigation window has closed.</b>":"<b>This phase is sealed.</b> Submit the previous phase to unlock it.";
    $("cTitle").textContent=summary.title;$("cMeta").textContent=CHALLENGE.name+" · Phase "+summary.number+" of "+serverPhases.length;$("fPts").textContent=(summary.maxPoints||0)+" points";markCurrent();stamp();return;
  }
  $("live").hidden=false;$("sideLive").hidden=false;$("hintLive").hidden=false;g.hidden=true;$("cTitle").textContent="Loading case file…";
  try{
    const payload=await api(`/api/phases/${summary.slug}`);serverPhase=payload.phase;const pub=serverPhase.publicContent||{};
    activeProblem={id:serverPhase.number,slug:serverPhase.slug,title:serverPhase.title,body:[pub.briefing,pub.objective].filter(Boolean),fieldGuide:pub.fieldGuide,candidates:pub.candidateTable||[],evidence:(serverPhase.evidence||[]).map(e=>({key:e.evidenceKey,title:e.title,description:e.description})),points:serverPhase.maxPoints,questions:serverPhase.questions.map(q=>({...q,id:q.questionKey,dbId:q.id}))};
    responses={};for(const q of serverPhase.questions){if(serverPhase.drafts?.[q.id])responses[q.questionKey]=serverPhase.drafts[q.id]}
  }catch(err){
    serverPhase=null;activeProblem=null;$("live").hidden=true;$("sideLive").hidden=true;$("hintLive").hidden=true;$("ansForm").hidden=true;g.hidden=false;g.textContent=err.message;return;
  }
  const c=activeProblem;
  $("cTitle").textContent=c.title;$("cMeta").textContent=CHALLENGE.name+" · Phase "+c.id+" of "+serverPhases.length;
  $("fPts").textContent=(c.points||0)+" points";
  $("fDate").textContent=EVENT.date;$("fWho").textContent=teamName;
  const body=$("cBody");body.replaceChildren();
  c.body.forEach(t=>{const p=document.createElement("p");p.textContent=t;body.appendChild(p)});
  renderEvidence(c);
  const files=$("cFiles");files.innerHTML="";
  if(c.id===2){const link=document.createElement("a");link.href="/api/datasets/kepler452-q3-q7-q11-q15/download";link.textContent="Download the participant light-curve dataset (CSV)";files.appendChild(link)}
  const prior=serverPhase.status==="SUBMITTED";
  $("ansMsg").textContent=prior?"This phase has already been submitted and is read-only.":"";renderQuestionInputs();
  if(prior){$("questionList").querySelectorAll("input,textarea,select,button").forEach(el=>el.disabled=true);$("send").hidden=true}else{$("send").hidden=false}
  renderHints();markCurrent();stamp();mathIn($("live"));
}
function renderEvidence(c){
  const tabs=$("evTabs"),body=$("evBody");tabs.replaceChildren();body.replaceChildren();
  const sections=[];
  if(c.candidates.length){
    const table=document.createElement("table"),headers=["Candidate","Designation","Class","Teff","log g","Radius","Coverage","Archive note"];
    const thead=document.createElement("thead"),tr=document.createElement("tr");headers.forEach(h=>{const th=document.createElement("th");th.textContent=h;tr.appendChild(th)});thead.appendChild(tr);table.appendChild(thead);
    const tbody=document.createElement("tbody");c.candidates.forEach(r=>{const row=document.createElement("tr");[r.candidateId,r.designation,r.spectralClass,r.teff,r.logg,r.radius,r.quarters,r.archiveNote].forEach(v=>{const td=document.createElement("td");td.textContent=v||"—";row.appendChild(td)});tbody.appendChild(row)});table.appendChild(tbody);
    sections.push({label:"Candidate catalogue",node:table});
  }
  if(c.evidence.length){const list=document.createElement("div");list.className="evidence-records";c.evidence.forEach(item=>{const article=document.createElement("article"),h=document.createElement("h3"),p=document.createElement("p"),key=document.createElement("small");key.textContent=item.key;h.textContent=item.title;p.textContent=item.description;article.append(key,h,p);list.appendChild(article)});sections.push({label:"Evidence records",node:list})}
  if(c.fieldGuide?.concepts?.length){const guide=document.createElement("div");guide.className="field-guide";const title=document.createElement("h3");title.textContent=c.fieldGuide.title;guide.appendChild(title);c.fieldGuide.concepts.forEach(item=>{const article=document.createElement("article"),h=document.createElement("h4"),p=document.createElement("p");h.textContent=item.term;p.textContent=item.definition;article.append(h,p);if(item.formula){const f=document.createElement("p");f.className="guide-formula";f.textContent="Formula: "+item.formula;article.appendChild(f)}guide.appendChild(article)});sections.push({label:"Field guide",node:guide})}
  $("evH").hidden=!sections.length;
  sections.forEach((section,index)=>{const button=document.createElement("button");button.type="button";button.className="ev-tab";button.textContent=section.label;button.setAttribute("role","tab");button.setAttribute("aria-selected",index===0?"true":"false");button.onclick=()=>{[...tabs.children].forEach(b=>b.setAttribute("aria-selected","false"));button.setAttribute("aria-selected","true");body.replaceChildren(section.node)};tabs.appendChild(button)});
  if(sections.length)body.appendChild(sections[0].node);
}
function renderQuestionInputs(){
  const box=$("questionList"),problem=activeProblem;box.innerHTML="";
  const el=(tag,cls,txt)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n};
  const save=(q,v)=>{responses[q.id]=v;queueDraftSave()};
  const optionGroup=(q,opts,multiple=false,selected=[],groupName="options",responseKey="optionKey")=>{
    const group=el("div","q-choices");group.setAttribute("role",multiple?"group":"radiogroup");
    opts.forEach(opt=>{const label=el("label","q-choice"),input=document.createElement("input");input.type=multiple?"checkbox":"radio";input.name="q_"+q.id+"_"+groupName;input.value=opt.optionKey;input.checked=multiple?selected.includes(opt.optionKey):selected===opt.optionKey;
      input.onchange=()=>{if(multiple){const next=selected.includes(opt.optionKey)?selected.filter(x=>x!==opt.optionKey):[...selected,opt.optionKey];selected=next;label.classList.toggle("selected",input.checked);save(q,{...responses[q.id],[responseKey]:next})}else{group.querySelectorAll(".q-choice").forEach(x=>x.classList.remove("selected"));label.classList.add("selected");save(q,{...responses[q.id],[responseKey]:opt.optionKey})}};
      label.classList.toggle("selected",input.checked);label.append(input,el("span","",opt.label));group.appendChild(label)});return group;
  };
  const textInput=(q,key,labelText,placeholder,type="text")=>{const label=el("label","q-field",labelText),input=document.createElement("input");input.type=type;input.inputMode=type==="number"?"decimal":"text";input.placeholder=placeholder||"";input.value=responses[q.id]?.[key]??"";input.oninput=()=>save(q,{...responses[q.id],[key]:input.value});label.appendChild(input);return label};
  const select=(options,value,onchange,labelText)=>{const wrap=el("label","q-field",labelText||""),s=document.createElement("select");const empty=el("option","","Choose…");empty.value="";s.appendChild(empty);options.forEach(o=>{const x=el("option","",o.label);x.value=o.key;s.appendChild(x)});s.value=value||"";s.onchange=()=>onchange(s.value);wrap.appendChild(s);return wrap};
  problem.questions.forEach((q,index)=>{
    const p=q.prompt||{},ans=responses[q.id]||{},card=el("article","mission-question"),head=el("header","mission-question-head");
    head.append(el("span","q-number","TASK "+String(index+1).padStart(2,"0")+(q.maxPoints?" · "+q.maxPoints+" pts":" · unscored")),el("h3","",p.title||q.questionKey));card.appendChild(head);
    card.appendChild(el("p","q-prompt",p.prompt||""));if(p.helpText)card.appendChild(el("small","q-help","Field note: "+p.helpText));
    let control;
    if(q.type==="single_choice") control=optionGroup(q,q.options||[],false,ans.optionKey||"");
    else if(["multi_select","evidence_selection"].includes(q.type)) control=optionGroup(q,q.options||[],true,ans.optionKeys||[]);
    else if(q.type==="short_text") control=textInput(q,"text","Response",p.placeholder||"Enter identifier");
    else if(q.type==="numeric"){
      control=el("div","q-fields");control.appendChild(textInput(q,"value","Value","Enter a number","number"));
      if((p.unitOptions||[]).length&&(p.unitOptions[0]!=="none"))control.appendChild(select(p.unitOptions.map(x=>({key:x,label:x})),ans.unit||p.defaultUnit||p.unitOptions[0],v=>save(q,{...responses[q.id],unit:v}),"Unit"));
    }else if(q.type==="numeric_uncertainty"){
      control=el("div","q-fields");control.append(textInput(q,"value","Central value","e.g. 5757","number"),textInput(q,"uncertainty","Uncertainty","e.g. 85","number"));
      control.appendChild(select((p.unitOptions||["K"]).map(x=>({key:x,label:x})),ans.unit||p.defaultUnit||"K",v=>save(q,{...responses[q.id],unit:v}),"Unit"));
    }else if(q.type==="matching"){
      control=el("div","q-match-list");(p.leftItems||[]).forEach(item=>control.appendChild(select(p.rightOptions||[],ans.pairs?.[item.key],v=>save(q,{pairs:{...(responses[q.id]?.pairs||{}),[item.key]:v}}),item.label)));
    }else if(q.type==="ordering"){
      control=el("ol","q-order-list");let order=Array.isArray(ans.order)?ans.order:(p.items||[]).map(x=>x.key);const renderOrder=()=>{control.innerHTML="";order.forEach((key,i)=>{const item=p.items.find(x=>x.key===key),li=el("li","q-order-item",(i+1)+". "+(item?.label||key)),actions=el("span","q-order-actions");[[-1,"↑"],[1,"↓"]].forEach(([delta,symbol])=>{const b=el("button","q-move",symbol);b.type="button";b.disabled=i+delta<0||i+delta>=order.length;b.onclick=()=>{[order[i],order[i+delta]]=[order[i+delta],order[i]];save(q,{order});renderOrder()};actions.appendChild(b)});li.appendChild(actions);control.appendChild(li)})};renderOrder();
    }else if(q.type==="structured_verdict"){
      control=el("div","q-verdict");control.appendChild(el("h4","","Scientific conclusion"));control.appendChild(optionGroup(q,(p.verdictOptions||[]).map(o=>({optionKey:o.key,label:o.label})),false,ans.verdictStatus||"","verdict","verdictStatus"));
      [["Supporting evidence",p.evidencePool||[],"evidenceIds"],["Limitations to state",p.limitationPool||[],"limitationCodes"]].forEach(([title,items,key])=>{control.appendChild(el("h4","",title));control.appendChild(optionGroup(q,items.map(o=>({optionKey:o.key,label:o.label})),true,ans[key]||[],key,key))});
    }else if(q.type==="free_note"){
      control=el("textarea","q-note");control.rows=4;control.placeholder="Optional synthesis note";control.value=ans.note||"";control.oninput=()=>save(q,{note:control.value});
    }
    if(control)card.appendChild(control);box.appendChild(card);
  });
}
function apiResponses(){
  const byKey=new Map((serverPhase?.questions||[]).map(q=>[q.questionKey,q.id]));
  return Object.fromEntries(Object.entries(responses).flatMap(([key,value])=>byKey.has(key)?[[byKey.get(key),value]]:[]));
}
function queueDraftSave(){
  if(!serverPhase||serverPhase.status==="SUBMITTED"||eventState?.status!=="RUNNING")return;
  clearTimeout(draftTimer);$("ansMsg").className="msg";$("ansMsg").textContent="Saving answers to the server…";
  draftTimer=setTimeout(async()=>{
    try{await api(`/api/phases/${serverPhase.slug}/draft`,{method:"PUT",body:{responses:apiResponses()}});$("ansMsg").className="msg ok";$("ansMsg").textContent="Answers saved to the team record."}
    catch(err){$("ansMsg").className="msg err";$("ansMsg").textContent="Could not save answers: "+err.message}
  },600);
}
function stamp(){const state=serverPhases[current],sent=state?.status==="SUBMITTED",e=$("cStamp");e.textContent=ph==="before"?"Sealed":ph==="ended"?"Closed":sent?"Submitted":state?.status==="IN_PROGRESS"?"In progress":"Open";e.classList.toggle("sent",sent&&ph==="live")}
function applyPhase(){
  const b=ph==="before",e=ph==="ended",g=$("gate");
  $("live").hidden=b;$("sideLive").hidden=b;$("hintLive").hidden=b;$("ansForm").hidden=b||e;g.hidden=!(b||e);
  g.innerHTML=b?"<b>The case files are sealed.</b> They open when the organizer starts the competition.":"<b>Time is up.</b> Submissions are closed.";
  $("cLabel").textContent=b?(eventState?.status==="NOT_STARTED"?"Awaiting organizer start":"Challenge starts in"):e?"Challenge ended":"Challenge ends in";
  renderList();stamp();
}
$("ansForm").onsubmit=e=>{
  e.preventDefault();if(ph!=="live")return;
  const m=$("ansMsg"),c=activeProblem,done=c.questions.filter(q=>responses[q.id]&&Object.keys(responses[q.id]).length).length;
  if(!done){m.className="msg err";m.textContent="Add at least one response before saving this phase.";return}
  $("send").disabled=true;m.className="msg";m.textContent="Sending…";
  clearTimeout(draftTimer);
  api(`/api/phases/${c.slug}/submit`,{method:"POST",body:{idempotencyKey:`${user}-${c.slug}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`,responses:apiResponses()}})
    .then(async receipt=>{
      m.className="msg ok";m.textContent="Submission received by Observatory 07 · receipt "+receipt.receiptCode+". Scores are held for the organizers.";
      $("questionList").querySelectorAll("input,textarea,select,button").forEach(el=>el.disabled=true);$("send").hidden=true;
      await refreshServerState();const next=serverPhases.findIndex(p=>p.number===c.id+1&&p.status!=="LOCKED");if(next>=0)await pick(next);
    })
    .catch(err=>{m.className="msg err";m.textContent=err.message})
    .finally(()=>{$("send").disabled=false;renderList();renderLog();stamp()});
};
function renderLog(){
  const ul=$("log");ul.innerHTML="";$("empty").style.display=subs.length?"none":"block";
  subs.forEach(s=>{
    const li=document.createElement("li"),d=new Date(s.t),time=document.createElement("time");
    time.textContent=d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit"});
    const a=document.createElement("div");a.className="a";a.textContent=`Phase ${s.cid}: ${s.answer}`;
    const st=document.createElement("div");st.className="s";st.textContent="Server receipt · "+s.receipt;
    li.append(time,a,st);ul.appendChild(li);
  });
}

function decodeQualityBits(q){
  if(!q||q===0)return "0 (Nominal)";const bits=[];if(q&32)bits.push("32:RW-Desat");if(q&128)bits.push("128:CR-Aperture");if(q&8192)bits.push("8192:CR-Collateral");if(q&32768)bits.push("32768:NotFinePoint");return bits.length?`${q} [${bits.join(" + ")}]`:`${q} [Other bit]`;
}
/* ---- team findings board ---- */
function renderFinds(){
  const ul=$("finds");ul.innerHTML="";$("findEmpty").style.display=finds.length?"none":"block";
  finds.forEach((f,i)=>{
    const li=document.createElement("li"),sm=document.createElement("small"),tx=document.createElement("div"),x=document.createElement("button");
    sm.textContent="Phase "+f.cid+" · "+new Date(f.t).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
    tx.textContent=f.text;
    x.type="button";x.className="x";x.textContent="×";x.setAttribute("aria-label","Remove this note");
    x.onclick=()=>{finds.splice(i,1);store.set("finds:"+user,JSON.stringify(finds));renderFinds()};
    li.append(sm,tx,x);ul.appendChild(li);
  });
}
$("findForm").onsubmit=e=>{
  e.preventDefault();const v=$("findTxt").value.trim();if(!v)return;
  finds.unshift({cid:serverPhases[current]?.number||current+1,text:v,t:Date.now()});
  store.set("finds:"+user,JSON.stringify(finds));$("findTxt").value="";renderFinds();$("findTxt").focus();
};
$("findTxt").onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("findForm").requestSubmit()}};

/* ---- hints: Python outputs as VS Code style boxes ---- */
var esc=s=>String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
const PYKW=new Set("import from as def return if else elif for while in not and or is None True False with class lambda try except print".split(" "));
const PYBI=new Set("np plt ax fig rng sns pd".split(" "));
function hl(line){
  // tiny Python highlighter: comments, strings, numbers, keywords, calls
  const re=/(#.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+\.?\d*(?:e[+-]?\d+)?\b|\.\d+)|([A-Za-z_]\w*)(\()?/g;
  let out="",last=0,m;
  while((m=re.exec(line))){
    out+=esc(line.slice(last,m.index));last=re.lastIndex;
    if(m[1])out+=`<span class="c">${esc(m[1])}</span>`;
    else if(m[2])out+=`<span class="s">${esc(m[2])}</span>`;
    else if(m[3])out+=`<span class="n">${esc(m[3])}</span>`;
    else if(m[4]){
      const w=m[4];
      if(PYKW.has(w))out+=`<span class="k">${w}</span>`+(m[5]?"(":"");
      else if(m[5])out+=`<span class="f">${w}</span>(`;
      else if(PYBI.has(w))out+=`<span class="b">${w}</span>`;
      else out+=`<span class="v">${w}</span>`;
    }
  }
  return out+esc(line.slice(last));
}
function renderOut(o){
  const wrap=document.createElement("div");wrap.className="res";
  if(o.type==="tpf"){
    const viewer=document.createElement("div");viewer.className="tpf-viewer";
    viewer.innerHTML='<div class="tpf-head">TARGET PIXEL STAMPS · APERTURE PIXELS OUTLINED</div>';
    const explain=document.createElement("p");explain.className="tpf-explainer";explain.textContent="Each square is one detector pixel; the number is its median brightness (electrons per second). Brighter squares mean higher flux within that quarter. The amber border marks pixels included in the measurement aperture. FLFRCSAP is the fraction of target light captured by that aperture.";viewer.appendChild(explain);
    const grid=document.createElement("div");grid.className="tpf-grid";
    ["Q3","Q7","Q11","Q15"].filter(q=>o.stamps[q]).forEach(q=>{const stamp=o.stamps[q],flat=stamp.median_flux_stamp.flat().filter(v=>v!==null),min=Math.min(...flat),max=Math.max(...flat),card=document.createElement("figure");card.className="tpf-card";
      const head=document.createElement("div");head.className="tpf-card-head";head.textContent=`${q} · ${stamp.optimal_aperture_pixels} opt px · FLFRCSAP ${stamp.flfrcsap}`;
      const matrix=document.createElement("div");matrix.className="tpf-matrix";matrix.style.gridTemplateColumns=`repeat(${stamp.shape[1]},1fr)`;
      stamp.median_flux_stamp.forEach((row,ri)=>row.forEach((val,ci)=>{const pixel=document.createElement("div"),ap=stamp.optimal_aperture_mask[ri][ci],norm=val===null?0:(val-min)/Math.max(1e-6,max-min);pixel.className="tpf-pixel"+(ap?" is-aperture":"");pixel.style.backgroundColor=val===null?"#080e17":`rgba(127,179,213,${(.12+norm*.85).toFixed(2)})`;pixel.textContent=val===null?"—":String(Math.round(val));pixel.title=`Pixel (${ri},${ci}): ${val??"NaN"} e-/s${ap?" · Optimal Aperture":""}`;matrix.appendChild(pixel)}));
      const foot=document.createElement("figcaption");foot.className="tpf-foot";foot.textContent=`CROWDSAP ${stamp.crowdsap} · ${stamp.filename}`;card.append(head,matrix,foot);grid.appendChild(card)});
    viewer.appendChild(grid);
    if(o.src){const heatmap=document.createElement("section");heatmap.className="tpf-heatmap";const title=document.createElement("h3");title.textContent="Heat maps · brightness across each stamp";const note=document.createElement("p");note.textContent="Color shows relative median flux across detector pixels; the amber outline marks the optimal aperture. Use the numbered grids above for exact pixel values.";const image=document.createElement("img");image.src=o.src;image.alt="Four quarter heat maps of median pixel brightness, with optimal aperture boundaries outlined in amber.";image.loading="lazy";heatmap.append(title,note,image);viewer.appendChild(heatmap)}
    const caution=document.createElement("p");caution.className="tpf-caution";caution.textContent="Scientific caution: these stamps show the measured pixel pattern and aperture geometry. They do not by themselves identify the signal source or rule out a nearby blended source.";viewer.appendChild(caution);wrap.appendChild(viewer);
  }else if(o.type==="image"){
    const im=document.createElement("img");im.src=o.src;im.alt=o.alt||"";im.loading="lazy";
    let last=0;
    const open=()=>{const lb=$("lightbox"),i2=lb.querySelector("img");i2.src=o.src;i2.alt=o.alt||"";$("lbTitle").textContent=o.title||o.alt||"";lb.classList.add("on")};
    im.ondblclick=open;                                   // mouse: double click
    im.addEventListener("touchend",e=>{const n=Date.now();if(n-last<350){e.preventDefault();open();last=0}else last=n});   // touch: double tap
    im.title="Double-click to enlarge";
    wrap.appendChild(im);
    if(o.summary?.length){
      const section=document.createElement("section");section.className="plot-summary";
      const heading=document.createElement("h3");heading.textContent="Participant dataset check";section.appendChild(heading);
      const table=document.createElement("table"),tbody=document.createElement("tbody");
      o.summary.forEach(([label,value])=>{const row=document.createElement("tr"),th=document.createElement("th"),td=document.createElement("td");th.textContent=label;td.textContent=String(value);row.append(th,td);tbody.appendChild(row)});
      table.appendChild(tbody);section.appendChild(table);wrap.appendChild(section);
    }
  }else if(o.type==="table"){
    const t=document.createElement("table");
    t.innerHTML="<thead><tr>"+o.columns.map(c=>`<th>${esc(c)}</th>`).join("")+"</tr></thead><tbody>"+o.rows.map(r=>"<tr>"+r.map(v=>`<td>${esc(v)}</td>`).join("")+"</tr>").join("")+"</tbody>";
    wrap.appendChild(t);
  }else{const p=document.createElement("pre");p.textContent=o.text;wrap.appendChild(p)}
  if(o.caption&&o.type!=="tpf"){const c=document.createElement("div");c.className="cap";c.textContent=o.caption;wrap.appendChild(c)}
  if(o.type==="image"){const z=document.createElement("div");z.className="zoomhint";z.textContent="double-click or double-tap to enlarge";wrap.appendChild(z)}
  return wrap;
}
async function renderHints(){
  const p=activeProblem,box=$("cells");if(!p)return;box.innerHTML="";
  let list=[];
  try{const data=await api(`/api/phases/${p.slug}/hints`);list=data.hints||[]}
  catch(err){const d=document.createElement("div");d.className="cell-none";d.textContent=err.message;box.appendChild(d);return}
  $("ideTitle").textContent="phase_"+String(p.id).padStart(2,"0")+" — hints.ipynb";
  $("ideCrumb").innerHTML=`astrodetective <span>›</span> phase_${String(p.id).padStart(2,"0")} <span>›</span> <span>hints</span>`;
  $("stRight").textContent=list.length+(list.length===1?" hint":" hints");
  if(!list.length){const d=document.createElement("div");d.className="cell-none";d.textContent="# no hints for this phase yet";box.appendChild(d);return}
  list.forEach((h,i)=>{
    const cell=document.createElement("div");cell.className="cell";
    const head=document.createElement("button");head.type="button";head.className="cell-h";head.setAttribute("aria-expanded","true");
    head.innerHTML=`<span class="py">py</span><span class="fn">${esc(h.file)}</span><span class="run">✓ ${h.ran!=null?h.ran.toFixed(2)+"s":"ran"}</span><span class="chev" aria-hidden="true">▾</span>`;
    head.onclick=()=>{const shut=cell.classList.toggle("shut");head.setAttribute("aria-expanded",!shut)};
    const body=document.createElement("div");body.className="cell-b";
    const t=document.createElement("div");t.className="cell-t";t.textContent=h.title;
    if(h.note){const s=document.createElement("small");s.textContent=h.note;t.appendChild(s)}
    const tools=document.createElement("div");tools.className="cell-tools";
    const tg=document.createElement("button");tg.type="button";tg.textContent="Show code";
    tg.onclick=()=>{const on=cell.classList.toggle("code-on");tg.textContent=on?"Hide code":"Show code"};
    tools.appendChild(tg);
    const code=document.createElement("div");code.className="code";code.setAttribute("tabindex","0");
    code.innerHTML=(h.code||"").split("\n").map(l=>`<div>${hl(l)||" "}</div>`).join("");
    const out=document.createElement("div");out.className="out";
    out.innerHTML=`<span class="pr">Out[${i+1}]:</span>`;
    out.appendChild(renderOut(Object.assign({title:h.file+" · "+h.title},h.out)));
    body.append(t,tools,code,out);cell.append(head,body);box.appendChild(cell);
  });
  mathIn(box);
}
$("lightbox").onclick=()=>$("lightbox").classList.remove("on");
addEventListener("keydown",e=>{if(e.key==="Escape")$("lightbox").classList.remove("on")});

/* ---- watch ---- */
(function(){
  let h="";
  for(let i=0;i<60;i++){const a=i*6*Math.PI/180,r1=90,r2=r1-(i%5?4:9);h+=`<line class="${i%5?"tk":"tk big"}" x1="${Math.sin(a)*r1}" y1="${-Math.cos(a)*r1}" x2="${Math.sin(a)*r2}" y2="${-Math.cos(a)*r2}"/>`}
  for(let n=1;n<=12;n++){const a=n*30*Math.PI/180;h+=`<text class="nm" x="${Math.sin(a)*66}" y="${-Math.cos(a)*66}">${n}</text>`}
  $("face").innerHTML=h;
})();
function runClock(){
  clearInterval(tick);base=Math.floor(Date.now()/1000);
  const p=n=>String(n).padStart(2,"0");
  const f=()=>{
    const now=Date.now(),np=eventState?.status==="NOT_STARTED"||!eventState?"before":eventState.status==="ENDED"?"ended":now<t1?"live":"ended";
    if(np!==ph){ph=np;applyPhase()}
    const s=ph==="before"?Math.max(0,eventState?.secondsRemaining??eventState?.durationSeconds??10800):ph==="live"?Math.max(0,Math.round((t1-now)/1000)):0;
    $("clock").textContent=`${p(Math.floor(s/3600))}:${p(Math.floor(s%3600/60))}:${p(s%60)}`;
    $("hh").style.transform="rotate("+(s/3600*30)+"deg)";
    $("mh").style.transform="rotate("+(s/60*6)+"deg)";
    $("sc").style.transform="rotate("+((Math.floor(now/1000)-base)*6)+"deg)";
  };
  f();tick=setInterval(f,1000);
}

/* ---- stars and galaxy band ---- */
(function(){
  const cv=$("stars"),ctx=cv.getContext("2d"),reduce=matchMedia("(prefers-reduced-motion:reduce)").matches;
  let w,h,dpr,S=[],ang=-.5,cx,cy;
  function seed(){
    dpr=Math.min(devicePixelRatio||1,2);w=innerWidth;h=innerHeight;cv.width=w*dpr;cv.height=h*dpr;S=[];cx=w*.4;cy=h*.5;
    for(let i=0,n=Math.round(w*h/8000);i<n;i++)S.push({x:Math.random()*w,y:Math.random()*h,r:.5+Math.random()*1.2,p:Math.random()*6.28,s:.4+Math.random()*1.5,a:.35+Math.random()*.55,b:1});
    for(let i=0;i<1500;i++){
      const t=(Math.random()-.5)*Math.hypot(w,h)*1.1,g=(Math.random()+Math.random()+Math.random()-1.5)*h*.16;
      S.push({x:cx+Math.cos(ang)*t-Math.sin(ang)*g,y:cy+Math.sin(ang)*t+Math.cos(ang)*g,r:.4+Math.random()*.6,p:0,s:0,a:.1+.3*Math.random()*(1-Math.min(1,Math.abs(g)/(h*.22))),b:0});
    }
  }
  function draw(t){
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);
    ctx.save();ctx.translate(cx,cy);ctx.rotate(ang);ctx.scale(1,.17);
    const R=Math.hypot(w,h)*.55,g=ctx.createRadialGradient(0,0,0,0,0,R);
    g.addColorStop(0,"rgba(170,188,210,.09)");g.addColorStop(1,"rgba(170,188,210,0)");
    ctx.fillStyle=g;ctx.beginPath();ctx.arc(0,0,R,0,6.283);ctx.fill();ctx.restore();
    for(const s of S){const a=s.b?s.a*(.65+.35*Math.sin(t*.001*s.s+s.p)):s.a;ctx.fillStyle="rgba(226,232,240,"+a+")";ctx.fillRect(s.x,s.y,s.r,s.r)}
  }
  function loop(t){draw(t);requestAnimationFrame(loop)}
  seed();addEventListener("resize",()=>{seed();if(reduce)draw(0)});
  reduce?draw(0):requestAnimationFrame(loop);
})();

/* ---- start ---- */
addEventListener("hashchange",route);
route();
api("/api/auth/me").then(data=>start(data.team)).catch(()=>refreshServerState().catch(()=>{}));



