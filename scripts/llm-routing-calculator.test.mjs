import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXAMPLE, validateInputs, comparePolicies, bestEligible, primaryBreakEven, sensitivity, exportCsv, mountRoutingCalculator } from '../src/assets/llm-routing-calculator.mjs';
const approx = (actual,expected,tol=1e-8) => assert.ok(Math.abs(actual-expected)<=tol,`${actual} ≠ ${expected}`);
const byKey=(rows,key)=>rows.find(r=>r.key===key);

test('all four expected costs include failed attempts and conditional recovery probabilities',()=>{
  const rows=comparePolicies(EXAMPLE);
  const [a,b,c,d]=rows;
  approx(a.acceptedTasks,21000); approx(a.monthlySpend,600); approx(a.costPerAccepted,.02/.7);
  approx(b.acceptedTasks,28500); approx(b.monthlySpend,3000); approx(b.costPerAccepted,.10/.95);
  approx(c.acceptance,.94); approx(c.acceptedTasks,28200); approx(c.monthlySpend,1680); approx(c.costPerAccepted,.056/.94); approx(c.premiumCallsPerTask,.3);approx(c.attemptsPerTask,1.3);
  approx(d.acceptance,.94); approx(d.monthlySpend,1365); approx(d.costPerAccepted,.0455/.94);approx(d.premiumCallsPerTask,.15);approx(d.attemptsPerTask,1.45);
  for(const row of rows)approx(row.acceptedTasks+row.rejectedTasks,EXAMPLE.tasks);
  assert.deepEqual(bestEligible(rows).map(r=>r.key),['retry']); assert.equal(a.eligible,false);
});

test('conditional retry and escalation assumptions are distinct from premium direct acceptance',()=>{
  const rows=comparePolicies({...EXAMPLE,primaryPass:0,retryPass:0,escalatePass:10,retryEscalatePass:20,premiumPass:99});
  approx(byKey(rows,'escalate').acceptance,.10);approx(byKey(rows,'retry').acceptance,.20);
  approx(byKey(rows,'retry').monthlySpend,EXAMPLE.tasks*(EXAMPLE.primaryCost+EXAMPLE.retryCost+EXAMPLE.retryEscalateCost));
  approx(byKey(rows,'retry').attemptsPerTask,3);
  const perfect=comparePolicies({...EXAMPLE,primaryPass:100});
  for(const key of ['primary','escalate','retry']){approx(byKey(perfect,key).monthlySpend,EXAMPLE.tasks*EXAMPLE.primaryCost);assert.equal(byKey(perfect,key).premiumCallsPerTask,0);}
});

test('zero success is unpriced, free valid tasks remain zero cost, and quality gate excludes cheap failures',()=>{
  const rows=comparePolicies({...EXAMPLE,primaryPass:0,premiumPass:0,retryPass:0,escalatePass:0,retryEscalatePass:0,qualityFloor:0});
  for(const r of rows){assert.equal(r.costPerAccepted,null);assert.equal(r.eligible,false);assert.ok(r.monthlySpend>0);}
  assert.deepEqual(bestEligible(rows),[]);
  const free=comparePolicies({...EXAMPLE,primaryPass:100,primaryCost:0});
  assert.equal(free[0].costPerAccepted,0);assert.deepEqual(bestEligible(free).map(r=>r.key),['primary','escalate','retry']);
  assert.deepEqual(bestEligible(comparePolicies({...EXAMPLE,qualityFloor:100})),[]);
  const tiny=comparePolicies({...EXAMPLE,primaryPass:1e-310,qualityFloor:0})[0];assert.equal(tiny.costPerAccepted,null);assert.equal(tiny.eligible,false);
});

test('break-even equality is correct, distinct from required acceptance, with degenerate cases',()=>{
  const t=primaryBreakEven(EXAMPLE);assert.equal(t.state,'threshold');approx(t.minimum,39.55223880597013);approx(t.qualityMinimum,50);
  const route=comparePolicies({...EXAMPLE,primaryPass:t.minimum});approx(byKey(route,'premium').costPerAccepted,byKey(route,'escalate').costPerAccepted);
  const below=comparePolicies({...EXAMPLE,primaryPass:t.minimum-.01});assert.ok(byKey(below,'escalate').costPerAccepted>byKey(below,'premium').costPerAccepted);
  const above=comparePolicies({...EXAMPLE,primaryPass:t.minimum+.01});assert.ok(byKey(above,'escalate').costPerAccepted<byKey(above,'premium').costPerAccepted);
  assert.equal(primaryBreakEven({...EXAMPLE,premiumPass:0}).state,'no-baseline');
  assert.equal(primaryBreakEven({...EXAMPLE,primaryCost:100}).state,'never');
  assert.equal(primaryBreakEven({...EXAMPLE,primaryCost:0,escalateCost:0,escalatePass:100,premiumCost:0}).state,'always');
  assert.equal(primaryBreakEven({...EXAMPLE,primaryCost:0,escalateCost:0,escalatePass:0,premiumCost:0}).state,'positive');
  assert.equal(primaryBreakEven({...EXAMPLE,primaryCost:10,escalateCost:0,escalatePass:100,premiumCost:0}).state,'never');
});

test('sensitivity clamps bounds and leaves the original assumptions unchanged',()=>{
  const sample={...EXAMPLE,primaryPass:2};const points=sensitivity(sample);assert.deepEqual(points.map(p=>p.primaryPass),[0,2,7,12]);assert.equal(sample.primaryPass,2);
  assert.deepEqual(sensitivity({...sample,primaryPass:100}).map(p=>p.primaryPass),[90,95,100]);
  const matched=points.find(p=>p.primaryPass===sample.primaryPass);assert.deepEqual(matched.rows,comparePolicies(sample));
});

test('input validation and CSV preserve exact observed assumptions and no fabricated results for zero acceptance',()=>{
  for(const [key,value] of [['tasks',''],['tasks','1.5'],['tasks','100000001'],['primaryPass',101],['primaryCost',-1],['retryCost','Infinity'],['premiumCost',''],['retryEscalatePass',undefined]]){
    const {errors}=validateInputs({...EXAMPLE,[key]:value});assert.ok(errors[key]);
  }
  assert.deepEqual(validateInputs(Object.fromEntries(Object.entries(EXAMPLE).map(([k,v])=>[k,String(v)]))).inputs,EXAMPLE);
  const inputs={...EXAMPLE,primaryPass:0};const csv=exportCsv(inputs);
  const lines=csv.trim().split('\r\n');assert.equal(lines.length,5);
  const parsed=lines.map(line=>line.slice(1,-1).split('\",\"'));
  const headers=parsed[0];assert.equal(parsed[1].length,headers.length);
  const row=Object.fromEntries(headers.map((h,i)=>[h,parsed[1][i]]));
  assert.equal(row.primary_attempt_cost_usd,'0.02');assert.equal(row.primary_acceptance_pct,'0');assert.equal(row.estimated_monthly_spend_usd,'600');assert.equal(row.estimated_cost_per_accepted_usd,'');assert.equal(row.meets_acceptance_floor,'no');
  assert.match(csv,/not observed outcomes/);
});

// Mount the actual browser entry point, exercising DOM events and CSV without a
// network or browser dependency. Only fixed labels and numeric values render.
function mounted(){
  const elements=Object.fromEntries([...Object.keys(EXAMPLE),...Object.keys(EXAMPLE).map(k=>k+'Error'),'routingForm','routingResults','routingStatus','routingExport','routingCalculate','routingExample','routingSummary','routingBody','routingBreakEven','routingSensitivity'].map(id=>[id,{value:String(EXAMPLE[id]??''),textContent:'',innerHTML:'',hidden:false,disabled:false,attrs:{},events:{},addEventListener(e,fn){this.events[e]=fn;},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];},focus(){this.focused=true;}}]));
  const downloads=[];mountRoutingCalculator({getElementById:id=>elements[id]},{download:csv=>downloads.push(csv)});
  return {elements,downloads};
}

test('browser flow displays example, clears stale result on edit, validates, recalculates and downloads locally',()=>{
  const {elements:e,downloads}=mounted();assert.equal(e.routingResults.hidden,false);assert.match(e.routingSummary.textContent,/Primary → retry → premium/);assert.match(e.routingStatus.textContent,/Illustrative scenario/);
  e.routingExport.events.click();assert.equal(downloads.length,1);
  e.primaryPass.value='';e.routingForm.events.input();assert.equal(e.routingResults.hidden,true);assert.equal(e.routingExport.disabled,true);e.routingExport.events.click();assert.equal(downloads.length,1);
  let prevented=false;e.routingForm.events.submit({preventDefault(){prevented=true;}});assert.equal(prevented,true);assert.equal(e.primaryPass.attrs['aria-invalid'],'true');assert.equal(e.primaryPass.focused,true);
  e.primaryPass.value='100';e.routingForm.events.input();e.routingForm.events.submit({preventDefault(){}});assert.equal(e.routingResults.hidden,false);assert.match(e.routingSummary.textContent,/tied/);assert.match(e.routingStatus.textContent,/Your entered assumptions/);assert.equal(e.primaryPass.attrs['aria-invalid'],undefined);
  e.routingExport.events.click();assert.equal(downloads.length,2);assert.match(downloads[1],/"100"/);
  e.routingExample.events.click();assert.equal(e.primaryPass.value,'70');assert.match(e.routingStatus.textContent,/Illustrative scenario/);
});

test('template exposes a single input for every field and references local code, with no named form fields',()=>{
  const source=readFileSync(new URL('../src/tools/llm-routing-calculator.njk',import.meta.url),'utf8');
  for(const key of Object.keys(EXAMPLE)){
    assert.equal((source.match(new RegExp(`<input id="${key}"`,'g'))||[]).length,1);
    assert.match(source,new RegExp(`for="${key}"`));assert.match(source,new RegExp(`id="${key}Error"`));
    const value=source.match(new RegExp(`<input id="${key}"[^>]*value="([^"]+)"`))[1];assert.equal(Number(value),EXAMPLE[key]);
  }
  assert.doesNotMatch(source,/<input[^>]*\bname=/i);
  assert.match(source,/type="module" src="\/assets\/llm-routing-calculator\.mjs"/);
  const code=readFileSync(new URL('../src/assets/llm-routing-calculator.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(code,/\b(?:fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage)\s*\(/);
});
