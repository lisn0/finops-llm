// A normalized, local-only usage sheet. It deliberately does not infer a provider
// export schema, a tariff, a billing period or model quality from arbitrary data.
export const HEADERS = Object.freeze(['row_id','provider','model','project','requests','total_input_tokens','cached_read_tokens','billed_output_tokens','actual_spend_usd']);
export const MAX_BYTES = 1024*1024, MAX_ROWS = 5000;
export const SAMPLE = HEADERS.join(',')+'\n'+[
  'sample-1,Example A,Primary,support,1000,4000000,2000000,1000000,10.400000',
  'sample-2,Example A,Primary,search,500,2000000,0,500000,',
  'sample-3,Example B,Reviewer,support,100,300000,50000,150000,3.200000',
  'sample-4,Example B,Reviewer,"Ops, EU",200,450000,100000,50000,2.1',
].join('\n')+'\n';
const NUMBERS=['requests','total_input_tokens','cached_read_tokens','billed_output_tokens'];
const DIMENSIONS=['row_id','provider','model','project'];
const RATE_FIELDS=['sourceInput','sourceCached','sourceOutput','targetInput','targetCached','targetOutput'];
const RATE_LABELS={sourceInput:'Current uncached input',sourceCached:'Current cached read',sourceOutput:'Current billed output',targetInput:'Target uncached input',targetCached:'Target cached read',targetOutput:'Target billed output'};
const SCENARIO_FIELDS=[...RATE_FIELDS,'moveShare','targetCacheShare','targetLabel'];
export const SAMPLE_SCENARIO = Object.freeze({sourceInput:'2',sourceCached:'0.2',sourceOutput:'6',targetInput:'0.8',targetCached:'0.08',targetOutput:'4',moveShare:'50',targetCacheShare:'',targetLabel:'Illustrative replacement'});

// Quoted commas, doubled quotes, LF/CRLF and a BOM are supported. Line numbers
// refer to the first physical line of each logical CSV record. Do not recover
// from invalid quoting: recovering can silently move costs into other columns.
export function readCsv(text) {
  if(typeof text!=='string')throw new Error('Provide CSV text.');
  if(new TextEncoder().encode(text).length>MAX_BYTES)throw new Error('CSV exceeds 1 MiB. Split it into smaller disjoint sheets.');
  const rows=[]; let fields=[],value='',state='start',line=1,start=1;
  const pushField=()=>{fields.push(value);value='';state='start';};
  const pushRow=()=>{pushField();if(!(fields.length===1&&fields[0].trim()==='')) {rows.push({line:start,fields});if(rows.length>MAX_ROWS+1)throw new Error('CSV exceeds 5,000 data rows.');}fields=[];};
  const source=text.replace(/^\uFEFF/,'');
  for(let i=0;i<source.length;i++){
    const c=source[i];const newline=c==='\r'||c==='\n';
    if(newline){if(c==='\r'&&source[i+1]==='\n')i++;if(state==='quoted'){value+='\n';line++;continue;}pushRow();line++;start=line;continue;}
    if(state==='quoted'){
      if(c==='"'){if(source[i+1]==='"'){value+='"';i++;}else state='closed';}
      else value+=c;
      continue;
    }
    if(c===','){pushField();continue;}
    if(state==='closed')throw new Error('Line '+line+': unexpected characters after a closing quote.');
    if(c==='"'){if(state!=='start')throw new Error('Line '+line+': unexpected quote in an unquoted field.');state='quoted';continue;}
    state='plain';value+=c;
  }
  if(state==='quoted')throw new Error('Line '+start+': unclosed quoted field.');
  if(fields.length||state!=='start'||value)pushRow();
  return rows;
}
function integer(text){return /^\d+$/.test(text)&&Number.isSafeInteger(Number(text))?Number(text):null;}
function micros(text){
  if(!/^\d+(?:\.\d{1,6})?$/.test(text))return null;
  const [rawWhole,fraction='']=text.split('.');const whole=rawWhole.replace(/^0+(?=\d)/,'');if(whole.length>10)return null;
  const value=BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0'));
  return value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;
}
function emptyTotal(){return {rows:0,requests:0,total_input_tokens:0,cached_read_tokens:0,billed_output_tokens:0,spendRows:0,spendMicros:0};}
function accumulate(total,row){
  total.rows++;
  for(const key of NUMBERS){total[key]+=row[key];if(!Number.isSafeInteger(total[key]))throw new Error('Aggregate '+key+' exceeds the safe integer range; split the sheet.');}
  if(row.spendMicros!==null){total.spendRows++;total.spendMicros+=row.spendMicros;if(!Number.isSafeInteger(total.spendMicros))throw new Error('Aggregate actual_spend_usd is too large; split the sheet.');}
  return total;
}
const modelKey=row=>JSON.stringify([row.provider,row.model]);
export function summarize(rows){
  const total=emptyTotal(), models=new Map(), projects=new Map();
  for(const row of rows){
    accumulate(total,row);
    const mk=modelKey(row);if(!models.has(mk))models.set(mk,{provider:row.provider,model:row.model,...emptyTotal()});accumulate(models.get(mk),row);
    if(!projects.has(row.project))projects.set(row.project,{project:row.project,...emptyTotal()});accumulate(projects.get(row.project),row);
  }
  const order=(a,b)=>b.spendMicros-a.spendMicros||b.total_input_tokens-a.total_input_tokens;
  return {total,models:[...models.values()].sort(order),projects:[...projects.values()].sort(order)};
}
export function analyzeCsv(text){
  let records;try{records=readCsv(text);}catch(e){return {errors:[e.message],errorCount:1};}
  if(!records.length)return {errors:['CSV is empty. Include the required header and at least one data row.'],errorCount:1};
  const header=records[0].fields.map(v=>v.trim());
  if(header.length!==HEADERS.length||new Set(header).size!==HEADERS.length||HEADERS.some(h=>!header.includes(h)))return {errors:['Header must contain exactly the nine documented column names, once each, in any order.'],errorCount:1};
  if(records.length===1)return {errors:['No data rows. Include at least one nonblank data row.'],errorCount:1};
  const errors=[],rows=[],seen=new Map();let errorCount=0;
  const error=(line,message)=>{errorCount++;if(errors.length<30)errors.push('Line '+line+': '+message);};
  for(const record of records.slice(1)){
    const {fields,line}=record;
    if(fields.length!==header.length){error(line,'Expected '+header.length+' columns; found '+fields.length+'.');continue;}
    const row=Object.fromEntries(header.map((h,i)=>[h,fields[i].trim()]));const before=errorCount;
    for(const key of DIMENSIONS){if(!row[key]||row[key].length>200||/[\u0000-\u001F\u007F]/.test(row[key]))error(line,key+' must be a nonblank single-line identifier (at most 200 characters).');}
    if(row.row_id){if(seen.has(row.row_id))error(line,'Duplicate row_id also seen on line '+seen.get(row.row_id)+'.');else seen.set(row.row_id,line);}
    for(const key of NUMBERS){const n=integer(row[key]);if(n===null||(key==='requests'&&n===0))error(line,key+' must be '+(key==='requests'?'a positive':'a nonnegative')+' whole number within the safe integer range.');row[key]=n;}
    if(row.cached_read_tokens!==null&&row.total_input_tokens!==null&&row.cached_read_tokens>row.total_input_tokens)error(line,'cached_read_tokens cannot exceed total_input_tokens (which already includes cached reads).');
    row.spendMicros=row.actual_spend_usd===''?null:micros(row.actual_spend_usd);
    if(row.actual_spend_usd!==''&&row.spendMicros===null)error(line,'actual_spend_usd must be blank or a nonnegative USD decimal with up to 6 fractional digits, within the safe range.');
    delete row.actual_spend_usd;
    if(errorCount===before)rows.push(row);
  }
  // Refuse to show a partially accepted total. A malformed or duplicate row
  // could be the largest cost line, so the owner must fix the sheet explicitly.
  if(errorCount)return {errors,errorCount};
  try{return {rows,...summarize(rows),errors:[],errorCount:0};}catch(e){return {errors:[e.message],errorCount:1};}
}

const decimal=text=>typeof text==='number'?text:typeof text==='string'&&text.trim()!==''&&/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim())?Number(text):NaN;
export function estimateMigration(total,raw){
  const errors=[],inputs={};
  for(const key of RATE_FIELDS){const n=decimal(raw[key]);if(!Number.isFinite(n)||n<0||n>10000)errors.push(RATE_LABELS[key]+' must be a USD rate per million from 0 to 10,000.');else inputs[key]=n;}
  const share=decimal(raw.moveShare);if(!Number.isFinite(share)||share<0||share>100)errors.push('Migration share must be 0–100%.');else inputs.moveShare=share;
  const cache=raw.targetCacheShare===''||raw.targetCacheShare==null?null:decimal(raw.targetCacheShare);
  if(cache!==null&&(!Number.isFinite(cache)||cache<0||cache>100))errors.push('Target cached-read share must be blank or 0–100%.');else inputs.targetCacheShare=cache;
  const targetLabel=typeof raw.targetLabel==='string'?raw.targetLabel.trim():'';
  if(targetLabel.length>200||/[\u0000-\u001F\u007F]/.test(targetLabel))errors.push('Target label must be one line of at most 200 characters.');inputs.targetLabel=targetLabel||'Target scenario';
  if(!total||total.rows===0||!(total.total_input_tokens||total.billed_output_tokens))errors.push('Select a scope with billed token volume. No variable-token comparison is possible for zero-token rows.');
  if(errors.length)return {errors};
  const {total_input_tokens:input,cached_read_tokens:cached,billed_output_tokens:output}=total;
  const moved=share/100,targetCached=cache===null?cached:input*cache/100,targetCache=input?targetCached/input:0;
  const baseline=((input-cached)*inputs.sourceInput+cached*inputs.sourceCached+output*inputs.sourceOutput)/1e6;
  const fullTarget=((input-targetCached)*inputs.targetInput+targetCached*inputs.targetCached+output*inputs.targetOutput)/1e6;
  const rawDelta=baseline-fullTarget;
  const difference=Math.abs(rawDelta)<=Number.EPSILON*16*Math.max(Math.abs(baseline),Math.abs(fullTarget))?0:moved*rawDelta;
  const blended=baseline-difference;
  return {errors:[],inputs,baseline,fullTarget,blended,difference,savingsPct:baseline>0?difference/baseline*100:null,targetCacheShare:targetCache*100,movedRequests:total.requests*moved};
}

// Spreadsheet protection applies to strings, not numeric outputs (negative
// differences are legitimate). Prefix dangerous leading formula markers even
// after whitespace/control/format characters, and always escape CSV quotes.
export function csvCell(value){
  let text=String(value??'');
  if(typeof value==='string'&&(/^[\s\uFEFF\u200B-\u200F\u202A-\u202E\u2060-\u206F]*[=+\-@＝＋－＠]/u.test(text)||/^[\t\r\n]/.test(text)))text="'"+text;
  return '"'+text.replace(/"/g,'""')+'"';
}
const csv=rows=>rows.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n';
const usdMicros=value=>{const amount=BigInt(value);return (amount/1000000n)+'.'+String(amount%1000000n).padStart(6,'0');};
export function exportRollups(analysis,origin='user_supplied'){
  const header=['data_origin','scope','provider','model','project','rows','requests','total_input_tokens','cached_read_tokens','billed_output_tokens','actual_spend_rows','known_actual_spend_usd','complete_actual_spend_usd'];
  const line=(scope,t)=>[origin,scope,t.provider??'',t.model??'',t.project??'',t.rows,...NUMBERS.map(k=>t[k]),t.spendRows,t.spendRows?usdMicros(t.spendMicros):'',t.spendRows===t.rows?usdMicros(t.spendMicros):''];
  return csv([header,line('total',analysis.total),...analysis.models.map(m=>line('model',m)),...analysis.projects.map(p=>line('project',p))]);
}
export function exportMigration(scope,result,origin='user_supplied'){
  const i=result.inputs;
  return csv([['data_origin','provider','source_model','project_scope','project','target_label','requests','total_input_tokens','cached_read_tokens','billed_output_tokens','actual_spend_rows','rows','known_actual_spend_usd','source_input_usd_per_million','source_cached_usd_per_million','source_output_usd_per_million','target_input_usd_per_million','target_cached_usd_per_million','target_output_usd_per_million','migration_pct','target_cached_read_pct','estimated_source_token_cost_usd','estimated_full_target_token_cost_usd','estimated_blended_token_cost_usd','estimated_difference_usd','estimated_savings_pct','estimated_moved_requests','assumptions'],[origin,scope.provider,scope.model,scope.project===null?'all_projects':'single_project',scope.project??'',i.targetLabel,scope.requests,scope.total_input_tokens,scope.cached_read_tokens,scope.billed_output_tokens,scope.spendRows,scope.rows,scope.spendRows?usdMicros(scope.spendMicros):'',i.sourceInput,i.sourceCached,i.sourceOutput,i.targetInput,i.targetCached,i.targetOutput,i.moveShare,result.targetCacheShare,result.baseline,result.fullTarget,result.blended,result.difference,result.savingsPct,result.movedRequests,'Estimated variable-token costs at user-entered effective rates and unchanged input/output volume; uniform migration, no quality/retry or other charges modeled. Actual spend is context only.']]);
}
const htmlEscape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const count=v=>new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(v);
const money=v=>v===null?'—':v!==0&&Math.abs(v)<.000001?(v<0?'−$':'$')+Math.abs(v).toExponential(3):new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:6}).format(v);
const known=t=>t.spendRows?money(t.spendMicros/1e6):'—';
const coverage=t=>t.spendRows+' / '+t.rows+' rows';

export function mountUsageAnalyzer(doc,{download}={}){
  const id=name=>doc.getElementById(name),form=id('usageForm');if(!form)return;
  const text=id('usageCsv'),file=id('usageFile'),status=id('usageStatus'),scenario=id('migrationForm'),model=id('usageModel'),project=id('usageProject');
  const analysisExport=id('usageExport'),scenarioExport=id('migrationExport');
  let analysis=null,forecast=null,scope=null,projects=[],synthetic=true,revision=0;
  function invalidateScenario(){forecast=null;scope=null;id('migrationResults').hidden=true;scenarioExport.disabled=true;
    for(const key of ['migrationScope','migrationBaseline','migrationTarget','migrationBlended','migrationDelta','migrationMix'])id(key).textContent='';
    id('migrationStatus').textContent='Enter or update comparable rates, then calculate.';}
  function invalidate(){analysis=null;projects=[];id('usageResults').hidden=true;analysisExport.disabled=true;invalidateScenario();id('usageErrors').innerHTML='';
    for(const key of ['usageRequests','usageTokens','usageCached','usageSpend','usageSpendCoverage'])id(key).textContent='';
    id('usageModels').innerHTML='';id('usageProjects').innerHTML='';model.replaceChildren();project.replaceChildren();}
  function ratesForExample(example){for(const k of SCENARIO_FIELDS)id(k).value=example?SAMPLE_SCENARIO[k]:(k==='moveShare'?'100':'');}
  function options(select,values){select.replaceChildren();for(const [v,label] of values){const option=doc.createElement('option');option.value=v;option.textContent=label;select.appendChild(option);}select.value=values[0]?.[0]??'';}
  function currentRows(){const selected=analysis?.models[Number(model.value)];if(!selected)return [];return analysis.rows.filter(r=>r.provider===selected.provider&&r.model===selected.model);}
  function projectChoices(){projects=[...new Set(currentRows().map(r=>r.project))].sort();options(project,[['','All projects'],...projects.map((p,i)=>[String(i),p])]);invalidateScenario();}
  function totalsRow(t){return `<td>${count(t.requests)}</td><td>${count(t.total_input_tokens)}</td><td>${count(t.cached_read_tokens)}</td><td>${count(t.billed_output_tokens)}</td><td>${known(t)}</td><td>${coverage(t)}</td><td>${t.spendRows===t.rows?known(t):'Incomplete'}</td>`;}
  function analyze(){
    invalidate();const result=analyzeCsv(text.value);
    if(result.errorCount){status.textContent=result.errorCount+' CSV issue(s). Fix the sheet; no partial totals or forecasts are shown.';id('usageErrors').innerHTML=result.errors.map(e=>'<li>'+htmlEscape(e)+'</li>').join('')+(result.errorCount>result.errors.length?'<li>Further issues omitted.</li>':'');return;}
    analysis=result;id('usageResults').hidden=false;analysisExport.disabled=false;
    status.textContent=(synthetic?'Synthetic sample':'Your supplied usage data')+' analyzed: '+count(result.rows.length)+' validated rows. No external verification of billed cost.';
    const t=result.total;id('usageRequests').textContent=count(t.requests);id('usageTokens').textContent=count(t.total_input_tokens)+' input / '+count(t.billed_output_tokens)+' output';id('usageCached').textContent=count(t.cached_read_tokens)+' cached reads';id('usageSpend').textContent=known(t);id('usageSpendCoverage').textContent=coverage(t)+(t.spendRows===t.rows?' · complete supplied spend':' · known subset only');
    id('usageModels').innerHTML=result.models.map(m=>`<tr><th scope="row">${htmlEscape(m.provider)} / ${htmlEscape(m.model)}</th>${totalsRow(m)}</tr>`).join('');
    id('usageProjects').innerHTML=result.projects.map(p=>`<tr><th scope="row">${htmlEscape(p.project)}</th>${totalsRow(p)}</tr>`).join('');
    options(model,result.models.map((m,i)=>[String(i),m.provider+' / '+m.model]));projectChoices();ratesForExample(synthetic);
  }
  function sendCsv(filename,content){if(download)download(filename,content);else{const url=URL.createObjectURL(new Blob([content],{type:'text/csv;charset=utf-8'}));const a=doc.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}}
  form.addEventListener('submit',event=>{event.preventDefault();analyze();});
  text.addEventListener('input',()=>{revision++;file.value='';synthetic=false;invalidate();ratesForExample(false);status.textContent='CSV changed. Analyze to validate all rows.';});
  file.addEventListener('change',async()=>{
    const chosen=file.files?.[0],ticket=++revision;if(!chosen)return;synthetic=false;invalidate();ratesForExample(false);text.value='';
    if(chosen.size>MAX_BYTES){status.textContent='File exceeds 1 MiB. Split it into smaller disjoint sheets.';return;}
    status.textContent='Reading CSV locally…';try{const value=await chosen.text();if(ticket!==revision)return;text.value=value;analyze();}catch{if(ticket===revision)status.textContent='Could not read the file. Paste normalized CSV instead.';}
  });
  id('usageExample').addEventListener('click',()=>{revision++;file.value='';text.value=SAMPLE;synthetic=true;analyze();});
  id('usageClear').addEventListener('click',()=>{revision++;text.value='';file.value='';synthetic=false;ratesForExample(false);invalidate();status.textContent='Data cleared from this page.';});
  analysisExport.addEventListener('click',()=>{if(analysis)sendCsv('llm-usage-rollups.csv',exportRollups(analysis,synthetic?'synthetic_example':'user_supplied'));});
  model.addEventListener('change',()=>{projectChoices();ratesForExample(false);});project.addEventListener('change',invalidateScenario);
  scenario.addEventListener('input',invalidateScenario);
  scenario.addEventListener('submit',event=>{
    event.preventDefault();invalidateScenario();if(!analysis)return;
    const chosenRows=currentRows(),selected=project.value===''?chosenRows:chosenRows.filter(r=>r.project===projects[Number(project.value)]);
    if(!selected.length){id('migrationStatus').textContent='Select a model/project scope with data.';return;}
    const sub=summarize(selected).total;scope={...sub,provider:selected[0].provider,model:selected[0].model,project:project.value===''?null:selected[0].project};
    const result=estimateMigration(scope,Object.fromEntries(SCENARIO_FIELDS.map(k=>[k,id(k).value])));
    if(result.errors.length){id('migrationStatus').textContent=result.errors.join(' ');return;}
    forecast=result;id('migrationResults').hidden=false;scenarioExport.disabled=false;
    id('migrationStatus').textContent='Estimated variable-token costs based on entered effective rates, not observed savings.';
    id('migrationScope').textContent=scope.provider+' / '+scope.model+' · '+(scope.project===null?'All projects':'Project: '+scope.project)+' → '+result.inputs.targetLabel+' · '+count(scope.requests)+' requests; supplied actual spend '+known(scope)+' ('+coverage(scope)+').';
    id('migrationBaseline').textContent=money(result.baseline);id('migrationTarget').textContent=money(result.fullTarget);id('migrationBlended').textContent=money(result.blended);
    id('migrationDelta').textContent=(result.difference<0?'Estimated increase: ':result.difference===0?'No modeled change: ':'Estimated reduction: ')+money(Math.abs(result.difference))+(result.savingsPct===null?' (percentage undefined when modeled source cost is $0)': ' ('+count(Math.abs(result.savingsPct))+'%)');
    id('migrationMix').textContent=count(result.inputs.moveShare)+'% of the selected workload moves ('+count(result.movedRequests)+' expected requests), using '+count(result.targetCacheShare)+'% cached reads on target input.';
  });
  scenarioExport.addEventListener('click',()=>{if(forecast&&scope)sendCsv('llm-migration-estimate.csv',exportMigration(scope,forecast,synthetic?'synthetic_example':'user_supplied'));});
  if(!text.value.trim())text.value=SAMPLE;synthetic=text.value===SAMPLE;for(const k of ['usageAnalyze','usageExample','usageClear','migrationCalculate'])id(k).disabled=false;analyze();
}
if(typeof document!=='undefined')mountUsageAnalyzer(document);
