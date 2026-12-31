// Local-only scenario model. No prices or acceptance rates are fetched: users supply
// comparable observed inputs, and the outputs are expectations, not measured outcomes.
export const EXAMPLE = Object.freeze({
  tasks: 30000, qualityFloor: 90, primaryCost: 0.02, primaryPass: 70,
  premiumCost: 0.10, premiumPass: 95, retryCost: 0.015, retryPass: 50,
  escalateCost: 0.12, escalatePass: 80, retryEscalateCost: 0.14, retryEscalatePass: 60,
});
const labels = {
  tasks: 'Monthly tasks', qualityFloor: 'Minimum acceptance', primaryCost: 'Primary cost', primaryPass: 'Primary acceptance',
  premiumCost: 'Premium direct cost', premiumPass: 'Premium direct acceptance', retryCost: 'Retry cost', retryPass: 'Retry acceptance after rejection',
  escalateCost: 'Escalation cost', escalatePass: 'Escalation acceptance after primary rejection', retryEscalateCost: 'Escalation cost after retry', retryEscalatePass: 'Escalation acceptance after two rejections',
};
const POLICY = Object.freeze({ primary: 'Primary only', premium: 'Premium only', escalate: 'Primary → premium on reject', retry: 'Primary → retry → premium on reject' });

export function validateInputs(raw) {
  const inputs = {}, errors = {};
  for (const [key,label] of Object.entries(labels)) {
    const text = raw[key];
    const n = typeof text === 'number' ? text : typeof text === 'string' && text.trim() !== '' ? Number(text) : NaN;
    const percentage = key === 'qualityFloor' || key.endsWith('Pass');
    const valid = Number.isFinite(n) && (key === 'tasks' ? Number.isSafeInteger(n) && n >= 1 && n <= 100000000 : n >= 0 && n <= (percentage ? 100 : 10000));
    if (!valid) errors[key] = label + (key === 'tasks' ? ' must be a whole number from 1 to 100,000,000.' : percentage ? ' must be from 0% to 100%.' : ' must be between $0 and $10,000.');
    else inputs[key] = n;
  }
  return { inputs, errors };
}

function calculatePolicy(inputs, key, acceptance, cost, attempts, premiumCalls) {
  // The maximum path spends once per reached stage, whether accepted or not.
  const accept = Math.min(1, Math.max(0, acceptance));
  const ratio = accept > 0 ? cost / accept : null;
  const costPerAccepted = Number.isFinite(ratio) ? ratio : null;
  return {
    key, label: POLICY[key], acceptance: accept, spendPerTask: cost,
    acceptedTasks: inputs.tasks * accept, rejectedTasks: inputs.tasks * (1 - accept),
    monthlySpend: inputs.tasks * cost, costPerAccepted,
    attemptsPerTask: attempts, premiumCallsPerTask: premiumCalls,
    eligible: costPerAccepted !== null && accept + Number.EPSILON*16 >= inputs.qualityFloor / 100,
  };
}

export function comparePolicies(inputs) {
  const p = inputs.primaryPass / 100, b = inputs.premiumPass / 100, r = inputs.retryPass / 100;
  const q = inputs.escalatePass / 100, q2 = inputs.retryEscalatePass / 100;
  const f = 1 - p, remaining = f * (1 - r);
  return [
    calculatePolicy(inputs,'primary',p,inputs.primaryCost,1,0),
    calculatePolicy(inputs,'premium',b,inputs.premiumCost,1,1),
    calculatePolicy(inputs,'escalate',p + f*q,inputs.primaryCost + f*inputs.escalateCost,1+f,f),
    calculatePolicy(inputs,'retry',p + f*r + remaining*q2,inputs.primaryCost + f*inputs.retryCost + remaining*inputs.retryEscalateCost,1+f+remaining,remaining),
  ];
}

export function bestEligible(rows) {
  const eligible = rows.filter(r => r.eligible && Number.isFinite(r.costPerAccepted));
  if (!eligible.length) return [];
  const min = Math.min(...eligible.map(r => r.costPerAccepted));
  // Compare relative floating-point noise, not rounded screen values.
  return eligible.filter(r => Math.abs(r.costPerAccepted-min) <= Number.EPSILON * 16 * Math.max(Math.abs(min),Math.abs(r.costPerAccepted)));
}

// p = primary first-pass acceptance. Compare primary→premium against direct
// premium on cost/accepted, solving by multiplication to avoid dividing by zero.
// Direct: d/b. Routed: (c + (1-p)e)/(p + (1-p)q).
export function primaryBreakEven(inputs) {
  const b=inputs.premiumPass/100,q=inputs.escalatePass/100,d=inputs.premiumCost,c=inputs.primaryCost,e=inputs.escalateCost;
  if (b === 0) return { state:'no-baseline', minimum:null, qualityMinimum:qualityMinimum(inputs) };
  const numerator = b*(c+e)-d*q, denominator = b*e+d*(1-q);
  let state='threshold',minimum=null;
  const eps=Number.EPSILON*16*Math.max(Math.abs(numerator),Math.abs(denominator));
  if (denominator === 0) {
    if (numerator <= eps) { state=q===0?'positive':'always'; minimum=0; }
    else state='never';
  } else {
    const t=numerator/denominator;
    if (t > 1+Number.EPSILON*16) state='never';
    else if (t<=0) { state=q===0?'positive':'always';minimum=0; }
    else minimum=Math.min(1,t)*100;
  }
  return {state,minimum,qualityMinimum:qualityMinimum(inputs)};
}
function qualityMinimum(inputs) {
  const q=inputs.escalatePass/100, floor=inputs.qualityFloor/100;
  return q>=floor ? 0 : (floor-q)/(1-q)*100;
}
export function sensitivity(inputs) {
  const current=inputs.primaryPass;
  const points=[...new Set([-10,-5,0,5,10].map(delta=>Math.max(0,Math.min(100,current+delta))))].sort((a,b)=>a-b);
  return points.map(primaryPass => ({primaryPass, rows:comparePolicies({...inputs,primaryPass})}));
}

const escCsv = v => '"' + String(v ?? '').replace(/"/g,'""') + '"';
export function exportCsv(inputs, rows=comparePolicies(inputs)) {
  const columns = ['policy','monthly_tasks','minimum_acceptance_pct','primary_attempt_cost_usd','primary_acceptance_pct','premium_direct_cost_usd','premium_direct_acceptance_pct','retry_cost_usd','retry_conditional_acceptance_pct','escalation_cost_usd','escalation_conditional_acceptance_pct','escalation_after_retry_cost_usd','escalation_after_retry_conditional_acceptance_pct','estimated_acceptance_pct','expected_accepted_tasks','expected_rejected_tasks','estimated_monthly_spend_usd','estimated_cost_per_accepted_usd','expected_attempts_per_task','expected_premium_calls_per_task','meets_acceptance_floor','assumptions'];
  const data = rows.map(r => [r.label,...Object.keys(EXAMPLE).map(k=>inputs[k]),100*r.acceptance,r.acceptedTasks,r.rejectedTasks,r.monthlySpend,r.costPerAccepted,r.attemptsPerTask,r.premiumCallsPerTask,r.eligible?'yes':'no','Expected values from user-entered conditional costs and pass rates; at most one retry and one escalation; not observed outcomes.']);
  return [columns,...data].map(line=>line.map(escCsv).join(',')).join('\r\n')+'\r\n';
}

const money = v => v === null ? '—' : v > 0 && v < 0.000001 ? '$'+v.toExponential(3) : new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:6}).format(v);
const count = v => new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(v);
const percent = v => count(v)+'%';

export function mountRoutingCalculator(doc, { download }={}) {
  const form=doc.getElementById('routingForm');
  if(!form) return;
  const input=key=>doc.getElementById(key);
  const byId=id=>doc.getElementById(id);
  const results=byId('routingResults'), status=byId('routingStatus'), exportButton=byId('routingExport'), calculate=byId('routingCalculate');
  let snapshot=null, sample=true;
  const fields=Object.keys(EXAMPLE);
  const clear=()=>{ snapshot=null; results.hidden=true; exportButton.disabled=true; };
  const clearErrors=()=>fields.forEach(k=>{ input(k).removeAttribute('aria-invalid');byId(k+'Error').textContent=''; });
  function read(){ return Object.fromEntries(fields.map(k=>[k,input(k).value])); }
  function evaluate(){
    clearErrors(); const {inputs,errors}=validateInputs(read());
    if(Object.keys(errors).length){
      clear();for(const [key,message] of Object.entries(errors)){input(key).setAttribute('aria-invalid','true');byId(key+'Error').textContent=message;}
      status.textContent='Review the highlighted inputs; no estimate is shown.';input(Object.keys(errors)[0]).focus();return;
    }
    const rows=comparePolicies(inputs), winners=bestEligible(rows), threshold=primaryBreakEven(inputs);
    snapshot={inputs,rows};results.hidden=false;exportButton.disabled=false;
    byId('routingSummary').textContent=winners.length===0?'No policy meets the entered acceptance floor with a nonzero accepted-task estimate.':winners.length>1?'Lowest cost per accepted task is tied: '+winners.map(r=>r.label).join('; ')+'.':winners[0].label+' has the lowest estimated cost per accepted task among eligible policies: '+money(winners[0].costPerAccepted)+'.';
    byId('routingBody').innerHTML=rows.map(r=>`<tr${winners.includes(r)?' class="route-winner"':''}><th scope="row">${r.label}</th><td>${percent(r.acceptance*100)}</td><td>${count(r.acceptedTasks)}</td><td>${count(r.rejectedTasks)}</td><td>${money(r.monthlySpend)}</td><td>${money(r.costPerAccepted)}</td><td>${count(r.attemptsPerTask)}</td><td>${count(r.premiumCallsPerTask)}</td><td>${r.eligible?'Eligible':'Below floor or no finite cost/accepted'}${winners.includes(r)?' · Lowest cost':''}</td></tr>`).join('');
    const explanation=threshold.state==='no-baseline'?'Direct premium has zero expected accepted tasks; no finite cost-per-accepted baseline exists.':threshold.state==='never'?'Even 100% primary acceptance cannot break even against direct premium under these assumptions.':threshold.state==='always'?'Primary followed by premium is no more expensive per accepted task for any primary acceptance rate.':threshold.state==='positive'?'Any positive primary acceptance rate is enough to break even; at 0% no tasks are accepted.':'Primary first-pass acceptance must be at least '+percent(threshold.minimum)+' (rounded) to break even against direct premium.';
    byId('routingBreakEven').textContent=explanation+' To meet your acceptance floor, the primary → premium policy separately needs at least '+percent(threshold.qualityMinimum)+' primary first-pass acceptance (rounded).';
    byId('routingSensitivity').innerHTML=sensitivity(inputs).map(p=>{const [,,e,r]=p.rows;return `<tr><th scope="row">${percent(p.primaryPass)}${p.primaryPass===inputs.primaryPass?' (entered)':''}</th><td>${percent(e.acceptance*100)}</td><td>${money(e.costPerAccepted)}</td><td>${percent(r.acceptance*100)}</td><td>${money(r.costPerAccepted)}</td></tr>`;}).join('');
    status.textContent=(sample?'Illustrative scenario':'Your entered assumptions')+' calculated. This is an expected-value estimate, not observed performance.';
  }
  form.addEventListener('submit',e=>{e.preventDefault();evaluate();});
  form.addEventListener('input',()=>{sample=false;clear();clearErrors();status.textContent='Inputs changed. Calculate to refresh the estimate.';});
  byId('routingExample').addEventListener('click',()=>{for(const key of fields)input(key).value=String(EXAMPLE[key]);sample=true;evaluate();});
  exportButton.addEventListener('click',()=>{if(!snapshot)return;const csv=exportCsv(snapshot.inputs,snapshot.rows);if(download)download(csv);else {
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=doc.createElement('a');a.href=url;a.download='llm-routing-scenarios.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }});
  sample=fields.every(key=>Number(input(key).value)===EXAMPLE[key]);
  calculate.disabled=false;byId('routingExample').disabled=false;evaluate();
}

if(typeof document!=='undefined')mountRoutingCalculator(document);
