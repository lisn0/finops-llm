// A local next-month scenario, not an invoice, rate fetch or budget enforcement API.
export const MAX_WORKLOADS=20;
export const EXAMPLE = Object.freeze({ cap:5000, reserve:10, workloads:Object.freeze([
  Object.freeze({name:'Support triage',currentRequests:120000,currentUnit:.012,currentFixed:100,nextRequests:160000,nextUnit:.01,nextFixed:100,minimum:120000}),
  Object.freeze({name:'Document extraction',currentRequests:30000,currentUnit:.035,currentFixed:80,nextRequests:40000,nextUnit:.03,nextFixed:80,minimum:25000}),
  Object.freeze({name:'Agent workflows',currentRequests:5000,currentUnit:.30,currentFixed:150,nextRequests:8000,nextUnit:.28,nextFixed:180,minimum:4000}),
])});
export const FIELDS=Object.freeze({
  name:'Workload name',currentRequests:'Current requests',currentUnit:'Current cost / request (USD)',currentFixed:'Current fixed monthly charges (USD)',
  nextRequests:'Next-month forecast requests',nextUnit:'Next-month cost / request (USD)',nextFixed:'Next-month fixed monthly charges (USD)',minimum:'Minimum next-month requests',
});
const REQUESTS=['currentRequests','nextRequests','minimum'];
const UNIT=['currentUnit','nextUnit'];
const numeric=v=>typeof v==='number'?v:typeof v==='string'&&v.trim()!==''&&/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim())?Number(v):NaN;
export function validateBudget(raw){
  raw=raw&&typeof raw==='object'?raw:{};
  const errors=[],workloads=[];const cap=numeric(raw.cap),reserve=numeric(raw.reserve);
  if(!Number.isFinite(cap)||cap<0||cap>1e9)errors.push({field:'cap',message:'Monthly cap must be a USD amount from 0 to 1,000,000,000.'});
  if(!Number.isFinite(reserve)||reserve<0||reserve>100)errors.push({field:'reserve',message:'Reserve must be between 0% and 100% of cap.'});
  if(!Array.isArray(raw.workloads)||raw.workloads.length<1||raw.workloads.length>MAX_WORKLOADS){errors.push({field:'workloads',message:'Enter 1–20 workloads.'});return {errors};}
  const names=new Set();
  raw.workloads.forEach((source,index)=>{
    source=source&&typeof source==='object'?source:{};
    const w={},error=(field,message)=>errors.push({index,field,message:'Workload '+(index+1)+': '+message});
    const name=typeof source.name==='string'?source.name.trim():'';
    if(!name||name.length>100||/[\u0000-\u001F\u007F]/.test(name))error('name','Use a nonblank single-line name (at most 100 characters).');
    else if(names.has(name.toLocaleLowerCase('en-US')))error('name','Workload names must be distinct.');
    else names.add(name.toLocaleLowerCase('en-US'));
    w.name=name;
    for(const key of Object.keys(FIELDS).filter(k=>k!=='name')){
      const n=numeric(source[key]),requests=REQUESTS.includes(key),max=UNIT.includes(key)?10000:1e9;
      if(!Number.isFinite(n)||n<0||n>max||(requests&&!Number.isSafeInteger(n)))error(key,FIELDS[key]+' must be '+(requests?'a whole count':'a USD amount')+' from 0 to '+max.toLocaleString('en-US')+'.');
      else w[key]=n;
    }
    if(w.minimum!==undefined&&w.nextRequests!==undefined&&w.minimum>w.nextRequests)error('minimum','Minimum requests cannot exceed forecast requests.');
    workloads.push(w);
  });
  return errors.length?{errors}:{errors,inputs:{cap,reserve,workloads}};
}
const sum=(rows,key)=>rows.reduce((n,row)=>n+row[key],0);
const tolerance=(a,b)=>16*Number.EPSILON*Math.max(Math.abs(a),Math.abs(b));
export function planBudget(inputs){
  const reserveAmount=inputs.cap*inputs.reserve/100,spendable=inputs.cap-reserveAmount;
  const rows=inputs.workloads.map(w=>({...w,currentCost:w.currentRequests*w.currentUnit+w.currentFixed,forecastCost:w.nextRequests*w.nextUnit+w.nextFixed,
    protectedCost:w.minimum*w.nextUnit+w.nextFixed,discretionaryCost:(w.nextRequests-w.minimum)*w.nextUnit}));
  const current=sum(rows,'currentCost'),forecast=sum(rows,'forecastCost'),fixed=sum(rows,'nextFixed'),protectedCost=sum(rows,'protectedCost'),discretionary=sum(rows,'discretionaryCost');
  const tol=tolerance(spendable,protectedCost),rawGap=forecast-spendable,gap=Math.abs(rawGap)<=tolerance(forecast,spendable)?0:rawGap;
  let state,scale=null;
  if(fixed>spendable+tolerance(fixed,spendable))state='fixed-over-cap';
  else if(protectedCost>spendable+tol)state='floors-over-cap';
  else if(gap<=tolerance(forecast,spendable)){state='fits';scale=1;}
  else if(discretionary>0){state='scaled';scale=Math.max(0,Math.min(1,(spendable-protectedCost)/discretionary));}
  else {state='floors-over-cap';}
  // Scale only discretionary requests with a positive unit cost; zero-cost
  // requests cannot improve the budget by being cut. Round down to whole
  // requests so the illustrated plan conservatively avoids overspending.
  const plannedRows=rows.map(w=>{
    const plannedRequests=scale===null?null:scale===1||w.nextUnit===0?w.nextRequests:w.minimum+Math.floor((w.nextRequests-w.minimum)*scale);
    return {...w,plannedRequests,plannedCost:plannedRequests===null?null:plannedRequests*w.nextUnit+w.nextFixed,cutRequests:plannedRequests===null?null:w.nextRequests-plannedRequests};
  });
  const planned=scale===null?null:sum(plannedRows,'plannedCost');
  return {state,scale,rows:plannedRows,current,forecast,fixed,protectedCost,discretionary,cap:inputs.cap,reserveAmount,spendable,gap,
    currentChange:forecast-current,currentChangePct:current>0?(forecast-current)/current*100:null,
    planned,headroom:planned===null?null:Math.max(0,spendable-planned),cutRequests:planned===null?null:sum(plannedRows,'cutRequests'),requiredExtra:Math.max(0,protectedCost-spendable)};
}
// CSV string cells that spreadsheets may interpret as formulas are explicitly
// prefixed. Negative numeric scenario changes remain numeric, not formula text.
export const safeCsvCell=v=>{let s=String(v??'');if(typeof v==='string'&&(/^[\s\uFEFF\u200B-\u200F\u202A-\u202E\u2060-\u206F]*[=+\-@＝＋－＠]/u.test(s)||/^[\t\r\n]/.test(s)))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
export function budgetCsv(inputs,result=planBudget(inputs),origin='user_supplied'){
  const header=['data_origin','scope','workload','monthly_cap_usd','reserve_pct','reserve_usd','spendable_cap_usd','current_requests','current_variable_usd_per_request','current_fixed_usd','forecast_requests','forecast_variable_usd_per_request','forecast_fixed_usd','minimum_forecast_requests','current_cost_usd','forecast_cost_usd','protected_cost_usd','forecast_gap_vs_spendable_usd','plan_status','paid_discretionary_fraction','planned_requests','planned_cost_usd','cut_requests','budget_note'];
  const common=[inputs.cap,inputs.reserve,result.reserveAmount,result.spendable];
  const ending=[result.gap,result.state,result.scale];const note='Illustrative planning from entered assumptions; fixed charges and minimum requests preserved; no rate lookup or provider cap enforcement.';
  const rows=result.rows.map(w=>[origin,'workload',w.name,...common,w.currentRequests,w.currentUnit,w.currentFixed,w.nextRequests,w.nextUnit,w.nextFixed,w.minimum,w.currentCost,w.forecastCost,w.protectedCost,...ending,w.plannedRequests,w.plannedCost,w.cutRequests,note]);
  const total=[origin,'total','',...common,sum(result.rows,'currentRequests'),'',sum(result.rows,'currentFixed'),sum(result.rows,'nextRequests'),'',result.fixed,sum(result.rows,'minimum'),result.current,result.forecast,result.protectedCost,...ending,result.planned===null?null:sum(result.rows,'plannedRequests'),result.planned,result.cutRequests,note];
  return [header,total,...rows].map(line=>line.map(safeCsvCell).join(',')).join('\r\n')+'\r\n';
}
const esc=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const count=v=>v===null?'—':new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(v);
const money=v=>v===null?'—':v!==0&&Math.abs(v)<.000001?(v<0?'−$':'$')+Math.abs(v).toExponential(3):new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:6}).format(v);
export function mountBudgetPlanner(doc,{download}={}){
  const id=k=>doc.getElementById(k),form=id('budgetForm');if(!form)return;
  const container=id('budgetWorkloads'),status=id('budgetStatus'),results=id('budgetResults'),exportButton=id('budgetExport'),add=id('budgetAdd');
  let rows=[],serial=0,snapshot=null,origin='synthetic_example';
  function invalidate(){snapshot=null;results.hidden=true;exportButton.disabled=true;id('budgetBody').innerHTML='';for(const k of ['budgetCurrent','budgetForecast','budgetSpendable','budgetPlan','budgetDetail','budgetReserve','budgetChange'])id(k).textContent='';}
  function clearErrors(){id('budgetErrors').innerHTML='';for(const k of ['cap','reserve'])id(k).removeAttribute('aria-invalid');for(const row of rows)for(const field of Object.values(row.inputs))field.removeAttribute('aria-invalid');}
  function edit(){if(origin==='synthetic_example')origin='edited_example';invalidate();clearErrors();status.textContent='Inputs changed. Calculate to refresh the plan.';}
  function controls(){add.disabled=rows.length>=MAX_WORKLOADS;for(const r of rows)r.remove.disabled=rows.length===1;}
  function addRow(values={}){
    if(rows.length>=MAX_WORKLOADS)return;const n=++serial,field=doc.createElement('fieldset'),legend=doc.createElement('legend');legend.textContent='Workload '+n;field.className='budget-workload';field.appendChild(legend);
    const grid=doc.createElement('div');grid.className='budget-workload-grid';field.appendChild(grid);const inputs={};
    for(const [key,labelText] of Object.entries(FIELDS)){
      const wrap=doc.createElement('div'),label=doc.createElement('label'),input=doc.createElement('input');input.id='budget-workload-'+n+'-'+key;label.htmlFor=input.id;label.textContent=labelText;
      input.type=key==='name'?'text':'number';if(key==='name')input.maxLength=100;else{input.min='0';input.max=String(UNIT.includes(key)?10000:1e9);input.step=REQUESTS.includes(key)?'1':'any';}input.value=String(values[key]??'');
      wrap.appendChild(label);wrap.appendChild(input);grid.appendChild(wrap);inputs[key]=input;
    }
    const remove=doc.createElement('button');remove.type='button';remove.className='budget-secondary';remove.textContent='Remove workload';remove.setAttribute('aria-label','Remove workload '+n);field.appendChild(remove);
    const row={field,inputs,remove};remove.addEventListener('click',()=>{if(rows.length<=1)return;field.remove();rows=rows.filter(r=>r!==row);controls();edit();});
    container.appendChild(field);rows.push(row);controls();return row;
  }
  function reset(values,newOrigin){container.replaceChildren();rows=[];serial=0;origin=newOrigin;id('cap').value=String(values.cap??'');id('reserve').value=String(values.reserve??'');for(const w of values.workloads)addRow(w);invalidate();clearErrors();}
  function calculate(){clearErrors();const raw={cap:id('cap').value,reserve:id('reserve').value,workloads:rows.map(r=>Object.fromEntries(Object.entries(r.inputs).map(([k,input])=>[k,input.value])))};
    const parsed=validateBudget(raw);if(parsed.errors.length){invalidate();id('budgetErrors').innerHTML=parsed.errors.map(e=>'<li>'+esc(e.message)+'</li>').join('');let first=null;for(const e of parsed.errors){const f=e.index===undefined?id(e.field):rows[e.index]?.inputs[e.field];if(f){f.setAttribute('aria-invalid','true');first??=f;}}first?.focus();status.textContent='Review the inputs; no plan is shown.';return;}
    const inputs=parsed.inputs,result=planBudget(inputs);snapshot={inputs,result};results.hidden=false;exportButton.disabled=false;
    id('budgetCurrent').textContent=money(result.current);id('budgetForecast').textContent=money(result.forecast);id('budgetSpendable').textContent=money(result.spendable);id('budgetReserve').textContent=money(result.reserveAmount)+' held as reserve';
    id('budgetChange').textContent=result.gap>0?'Forecast is '+money(result.gap)+' above the spendable cap.':money(Math.abs(result.gap))+' forecast headroom within the spendable cap; reserve remains untouched.';
    id('budgetPlan').textContent=money(result.planned);
    if(result.state==='fixed-over-cap')id('budgetDetail').textContent='No feasible plan: fixed next-month charges alone ('+money(result.fixed)+') exceed the spendable cap. Protected service and fixed charges require '+money(result.requiredExtra)+' more. Request cuts cannot solve this.';
    else if(result.state==='floors-over-cap')id('budgetDetail').textContent='No feasible plan at the declared service minima: fixed charges plus minimum-request costs exceed the spendable cap by '+money(result.requiredExtra)+'. Review costs, cap or service requirements; no request allocation is recommended.';
    else if(result.state==='fits')id('budgetDetail').textContent='Forecast fits inside the spendable cap. No request cuts; '+money(result.headroom)+' spendable headroom remains.';
    else id('budgetDetail').textContent='Illustrative cap-fit plan: preserve all minimum requests and zero-cost forecast traffic, retain '+count(result.scale*100)+'% of cost-bearing discretionary traffic (rounded down), for '+count(result.cutRequests)+' fewer requests and '+money(result.headroom)+' remaining spendable headroom. This is a conservative uniform allocation, not an optimized or enforced cap.';
    id('budgetBody').innerHTML=result.rows.map(w=>`<tr><th scope="row">${esc(w.name)}</th><td>${count(w.currentRequests)}</td><td>${money(w.currentCost)}</td><td>${count(w.nextRequests)}</td><td>${money(w.forecastCost)}</td><td>${money(w.nextFixed)}</td><td>${count(w.minimum)}</td><td>${money(w.protectedCost)}</td><td>${count(w.plannedRequests)}</td><td>${money(w.plannedCost)}</td><td>${count(w.cutRequests)}</td></tr>`).join('');
    status.textContent=(origin==='synthetic_example'?'Synthetic example':origin==='edited_example'?'Edited illustrative assumptions':'Your supplied assumptions')+' calculated. Expected costs only; no provider cap is changed.';
  }
  form.addEventListener('submit',e=>{e.preventDefault();calculate();});form.addEventListener('input',edit);add.addEventListener('click',()=>{const row=addRow();edit();row?.inputs.name.focus();});
  id('budgetExample').addEventListener('click',()=>{reset(EXAMPLE,'synthetic_example');calculate();});id('budgetClear').addEventListener('click',()=>{reset({workloads:[{}]},'user_supplied');status.textContent='Inputs cleared; enter a new budget scenario.';});
  exportButton.addEventListener('click',()=>{if(!snapshot)return;const csv=budgetCsv(snapshot.inputs,snapshot.result,origin);if(download)download(csv);else{const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=doc.createElement('a');a.href=url;a.download='llm-budget-plan.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}});
  for(const key of ['cap','reserve','budgetCalculate','budgetExample','budgetClear'])id(key).disabled=false;reset(EXAMPLE,'synthetic_example');calculate();
}
if(typeof document!=='undefined')mountBudgetPlanner(document);
