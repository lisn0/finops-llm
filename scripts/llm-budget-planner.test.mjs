import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {EXAMPLE,FIELDS,MAX_WORKLOADS,validateBudget,planBudget,budgetCsv,safeCsvCell,mountBudgetPlanner} from '../src/assets/llm-budget-planner.mjs';
const approx=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} ≠ ${b}`);
const base={name:'One',currentRequests:0,currentUnit:0,currentFixed:0,nextRequests:100,nextUnit:1,nextFixed:0,minimum:20};

test('synthetic multi-workload forecast and budget reserve calculate exact conservative allocation',()=>{
  const r=planBudget(EXAMPLE);assert.equal(r.state,'scaled');approx(r.current,4320);approx(r.forecast,5400);approx(r.reserveAmount,500);approx(r.spendable,4500);approx(r.fixed,360);approx(r.protectedCost,3430);approx(r.discretionary,1970);approx(r.gap,900);approx(r.scale,1070/1970);approx(r.planned,4499.82);approx(r.headroom,.18);assert.equal(r.cutRequests,26956);
  assert.deepEqual(r.rows.map(x=>x.plannedRequests),[141725,33147,6172]);
  for(const w of r.rows){assert.ok(w.plannedRequests>=w.minimum&&w.plannedRequests<=w.nextRequests);approx(w.plannedCost,w.plannedRequests*w.nextUnit+w.nextFixed);}
});

test('fixed costs, protected minima, zero-cost requests and reserve edge cases are distinct',()=>{
  const fixed=planBudget({...EXAMPLE,cap:100,reserve:0});assert.equal(fixed.state,'fixed-over-cap');assert.equal(fixed.planned,null);assert.ok(fixed.rows.every(w=>w.plannedRequests===null));
  const floors=planBudget({...EXAMPLE,cap:2000,reserve:0});assert.equal(floors.state,'floors-over-cap');assert.equal(floors.planned,null);approx(floors.requiredExtra,1430);
  const fits=planBudget({...EXAMPLE,cap:6000,reserve:10});assert.equal(fits.state,'fits');approx(fits.planned,5400);assert.equal(fits.cutRequests,0);
  const mixed=planBudget({cap:40,reserve:0,workloads:[base,{...base,name:'Free',nextRequests:250,nextUnit:0,minimum:5}]});assert.equal(mixed.state,'scaled');assert.equal(mixed.rows[1].plannedRequests,250);assert.equal(mixed.rows[0].plannedRequests,40);approx(mixed.planned,40);
  const zero=planBudget({cap:10,reserve:100,workloads:[{...base,minimum:0},{...base,name:'Free',nextUnit:0}]});assert.equal(zero.state,'scaled');assert.equal(zero.planned,0);assert.equal(zero.rows[0].plannedRequests,0);assert.equal(zero.rows[1].plannedRequests,100);assert.equal(zero.currentChangePct,null);
  const fixedOnly=planBudget({cap:100,reserve:0,workloads:[{...base,nextRequests:0,minimum:0,nextFixed:80}]});assert.equal(fixedOnly.state,'fits');assert.equal(fixedOnly.planned,80);assert.equal(fixedOnly.scale,1);
  const decimal=planBudget({cap:.3,reserve:0,workloads:[{...base,nextRequests:3,nextUnit:.1,minimum:3}]});assert.equal(decimal.state,'fits');assert.equal(decimal.gap,0);
});

test('deterministic varied workloads never violate minimums, forecast counts or spendable cap when feasible',()=>{
  let seed=1234567;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
  for(let i=0;i<250;i++){
    const workloads=Array.from({length:1+Math.floor(rand()*6)},(_,index)=>{const nextRequests=Math.floor(rand()*5000),minimum=Math.floor(rand()*(nextRequests+1));return {...base,name:String(index),nextRequests,minimum,nextUnit:Math.floor(rand()*400)/100,nextFixed:Math.floor(rand()*50)};});
    const cap=Math.floor(rand()*30000),reserve=Math.floor(rand()*51);const r=planBudget({cap,reserve,workloads});
    if(r.planned===null){assert.ok(r.protectedCost>r.spendable);assert.ok(r.rows.every(x=>x.plannedRequests===null));continue;}
    assert.ok(r.planned<=r.spendable+1e-7,`${r.planned} > ${r.spendable}`);
    for(const w of r.rows){assert.ok(Number.isInteger(w.plannedRequests));assert.ok(w.plannedRequests>=w.minimum&&w.plannedRequests<=w.nextRequests);if(w.nextUnit===0)assert.equal(w.plannedRequests,w.nextRequests);}
  }
});

test('invalid inputs, duplicate names, and infeasible floors are not silently altered',()=>{
  for(const raw of [null,{...EXAMPLE,cap:''},{...EXAMPLE,cap:-1},{...EXAMPLE,reserve:101},{...EXAMPLE,workloads:[]},{...EXAMPLE,workloads:Array(MAX_WORKLOADS+1).fill(base)},{...EXAMPLE,workloads:[base,{...base,name:'one'}]},...([{name:''},{name:'a\nb'},{nextRequests:1.5},{minimum:101},{currentUnit:'Infinity'},{nextFixed:-1},{currentRequests:'1e50'},{nextUnit:''}]).map(changed=>({...EXAMPLE,workloads:[{...base,...changed}]}))])assert.ok(validateBudget(raw).errors.length>0);
  const valid=validateBudget({cap:'500',reserve:'10',workloads:[Object.fromEntries(Object.entries(base).map(([k,v])=>[k,String(v)]))]});assert.equal(valid.errors.length,0);assert.deepEqual(valid.inputs.workloads,[base]);
});

test('CSV contains scenario and plan state, keeps invalid-plan outputs blank and sanitizes formula identifiers',()=>{
  for(const text of ['=1+2','+CMD','-1+2','@SUM(A1)','  =1','\u200B=1','\t=1','＝1'])assert.ok(safeCsvCell(text).startsWith('"\''));assert.equal(safeCsvCell(-5),'"-5"');assert.equal(safeCsvCell('A,"quoted"'),'"A,""quoted"""');
  const inputs={cap:30,reserve:0,workloads:[{...base,name:'=HYPERLINK("url")'}]};const r=planBudget(inputs),csv=budgetCsv(inputs,r,'edited_example');assert.match(csv,/"edited_example","workload","'=HYPERLINK\(""url""\)"/);assert.match(csv,/"scaled"/);assert.match(csv,/"planned_requests"/);
  const bad={...inputs,cap:0};const lines=budgetCsv(bad).trim().split('\r\n');const names=lines[0].slice(1,-1).split('\",\"');const values=lines[1].slice(1,-1).split('\",\"');const row=Object.fromEntries(names.map((k,i)=>[k,values[i]]));assert.equal(row.plan_status,'floors-over-cap');assert.equal(row.planned_requests,'');assert.equal(row.planned_cost_usd,'');assert.equal(row.cut_requests,'');
});

// Exercise the real DOM mount/event logic using a minimal local fake DOM; no
// browser automation, data upload, or provider commands are involved.
function mounted(){
  const map=new Map(),downloads=[];
  function element(tag){const el={tag,value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,children:[],events:{},attrs:{},appendChild(o){this.children.push(o);o.parent=this;},replaceChildren(){this.children=[];},remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);},addEventListener(e,fn){this.events[e]=fn;},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];},focus(){this.focused=true;}};Object.defineProperty(el,'id',{set(v){map.set(v,this);},get(){return [...map.entries()].find(([,e])=>e===this)?.[0];}});return el;}
  for(const k of ['budgetForm','budgetWorkloads','budgetStatus','budgetResults','budgetExport','budgetAdd','budgetBody','budgetCurrent','budgetForecast','budgetSpendable','budgetPlan','budgetDetail','budgetReserve','budgetChange','budgetErrors','cap','reserve','budgetExample','budgetClear','budgetCalculate'])map.set(k,element('static'));
  mountBudgetPlanner({getElementById:k=>map.get(k),createElement:element},{download:csv=>downloads.push(csv)});
  return {e:k=>map.get(k),downloads};
}
const submit=form=>form.events.submit({preventDefault(){}});

test('mounted planner edits clear stale estimates, adds/removes rows, validates, exports and clears',()=>{
  const {e,downloads}=mounted();assert.equal(e('budgetWorkloads').children.length,3);assert.equal(e('budgetResults').hidden,false);assert.equal(e('budgetPlan').textContent,'$4,499.82');assert.match(e('budgetStatus').textContent,/Synthetic example/);e('budgetExport').events.click();assert.match(downloads[0],/synthetic_example/);
  e('cap').value='100';e('budgetForm').events.input();assert.equal(e('budgetResults').hidden,true);assert.equal(e('budgetBody').innerHTML,'');assert.equal(e('budgetExport').disabled,true);submit(e('budgetForm'));assert.match(e('budgetDetail').textContent,/fixed next-month charges alone/);assert.equal(e('budgetPlan').textContent,'—');e('budgetExport').events.click();assert.match(downloads[1],/fixed-over-cap/);assert.match(downloads[1],/edited_example/);
  e('budgetAdd').events.click();assert.equal(e('budgetWorkloads').children.length,4);assert.equal(e('budget-workload-4-name').focused,true);submit(e('budgetForm'));assert.match(e('budgetErrors').innerHTML,/Workload 4/);assert.equal(e('budgetResults').hidden,true);
  const row=e('budgetWorkloads').children[3];row.children.at(-1).events.click();assert.equal(e('budgetWorkloads').children.length,3);assert.equal(e('budget-workload-1-name').value,'Support triage');
  e('budgetExample').events.click();assert.equal(e('cap').value,'5000');assert.equal(e('budgetPlan').textContent,'$4,499.82');
  e('budgetClear').events.click();assert.equal(e('budgetWorkloads').children.length,1);assert.equal(e('cap').value,'');assert.equal(e('budgetBody').innerHTML,'');assert.equal(e('budgetResults').hidden,true);assert.equal(e('budgetWorkloads').children[0].children.at(-1).disabled,true);
  e('cap').value='100';e('reserve').value='0';for(const [k,v] of Object.entries({...base,name:'<img src=x onerror=alert(1)>'}))e('budget-workload-1-'+k).value=String(v);submit(e('budgetForm'));assert.match(e('budgetBody').innerHTML,/&lt;img/);assert.doesNotMatch(e('budgetBody').innerHTML,/<img/);e('budgetExport').events.click();assert.match(downloads.at(-1),/user_supplied/);
});

test('budget page has local module, explicit canonical and public formulas without named inputs or telemetry',()=>{
  const source=readFileSync(new URL('../src/tools/llm-budget-planner.njk',import.meta.url),'utf8');const data=JSON.parse(source.split('---json\n')[1].split('\n---')[0]);assert.ok(data.head.description.length<=160);assert.equal(data.head.canonical,'https://finopsllm.com/tools/llm-budget-planner');assert.match(source,/type="module" src="\/assets\/llm-budget-planner\.mjs"/);assert.doesNotMatch(source,/<input[^>]*\bname=/i);
  const code=readFileSync(new URL('../src/assets/llm-budget-planner.mjs',import.meta.url),'utf8');assert.doesNotMatch(code,/\b(?:fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage)\s*\(/);
});
