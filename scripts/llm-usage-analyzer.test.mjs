import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HEADERS, MAX_BYTES, MAX_ROWS, SAMPLE, SAMPLE_SCENARIO, readCsv, analyzeCsv, summarize, estimateMigration, csvCell, exportRollups, exportMigration, mountUsageAnalyzer } from '../src/assets/llm-usage-analyzer.mjs';
const approx=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} ≠ ${b}`);
const rawCell=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
function sheet(rows,header=HEADERS){return header.join(',')+'\r\n'+rows.map(row=>header.map(h=>rawCell(row[h])).join(',')).join('\r\n')+'\r\n';}
const base={row_id:'one',provider:'Example A',model:'Primary',project:'Ops, EU',requests:'1',total_input_tokens:'100',cached_read_tokens:'20',billed_output_tokens:'10',actual_spend_usd:'0.1'};
const rejected=text=>{const result=analyzeCsv(text);assert.ok(result.errorCount>0);assert.equal(result.rows,undefined);assert.equal(result.total,undefined);return result;};

test('synthetic sample reconciles request, model/project/token and exact known spend coverage',()=>{
  const a=analyzeCsv(SAMPLE);assert.equal(a.errorCount,0);assert.equal(a.total.rows,4);assert.equal(a.total.requests,1800);assert.equal(a.total.total_input_tokens,6750000);assert.equal(a.total.cached_read_tokens,2150000);assert.equal(a.total.billed_output_tokens,1700000);assert.equal(a.total.spendMicros,15700000);assert.equal(a.total.spendRows,3);
  assert.equal(a.models.length,2);assert.equal(a.projects.length,3);assert.equal(a.projects.find(p=>p.project==='Ops, EU').requests,200);assert.equal(a.projects.find(p=>p.project==='search').spendRows,0);
  for(const rows of [a.projects,a.models]){assert.equal(rows.reduce((n,r)=>n+r.spendMicros,0),a.total.spendMicros);assert.equal(rows.reduce((n,r)=>n+r.total_input_tokens,0),a.total.total_input_tokens);assert.equal(rows.reduce((n,r)=>n+r.rows,0),a.total.rows);}
  const m=a.models.find(m=>m.model==='Primary');assert.equal(m.spendRows,1);assert.equal(m.rows,2);assert.equal(m.spendMicros,10400000);
});

test('CSV supports BOM, CRLF, escaped commas/quotes and reordered exact schema; spend zero is known',()=>{
  const a=analyzeCsv('\uFEFF'+sheet([{...base,model:'Vendor "A", v2',actual_spend_usd:'0'},{...base,row_id:'two',actual_spend_usd:'0.2'},{...base,row_id:'three',actual_spend_usd:'0.1'}],[...HEADERS].reverse())+'\r\n');
  assert.equal(a.errorCount,0);assert.equal(a.total.spendRows,3);assert.equal(a.total.spendMicros,300000);assert.equal(a.rows[0].model,'Vendor "A", v2');
  assert.deepEqual(readCsv('a,b\r\n"line\n2","x""y"\r\n')[1],{line:2,fields:['line\n2','x"y']});
});

test('reject malformed, missing, duplicate and unsafe rows without publishing partial totals',()=>{
  for(const row of [{row_id:''},{project:''},{provider:'line\nother'},{requests:'0'},{requests:'1.2'},{total_input_tokens:'9007199254740992'},{cached_read_tokens:'101'},{billed_output_tokens:'1e6'},{actual_spend_usd:'-1'},{actual_spend_usd:'1.0000001'},{actual_spend_usd:'$1'},{actual_spend_usd:'9999999999999'}])rejected(sheet([base,{...base,row_id:'two',...row}]));
  const dupe=rejected(sheet([base,base]));assert.match(dupe.errors.join(' '),/Duplicate row_id also seen on line 2/);
  for(const text of ['','unrecognized,provider','"unclosed','a,b\n"closed"junk,2','abc"def','a,b\n1,2,3',HEADERS.join(',')+'\n',sheet([base],HEADERS.slice(1)),sheet([base],[...HEADERS.slice(1),'provider'])])rejected(text);
  assert.match(rejected(sheet([{...base,total_input_tokens:'9007199254740991'},{...base,row_id:'two',total_input_tokens:'1',cached_read_tokens:'1'}])).errors.join(' '),/Aggregate total_input_tokens exceeds/);
  assert.match(rejected('x'.repeat(MAX_BYTES+1)).errors.join(' '),/1 MiB/);
  assert.match(rejected(sheet(Array.from({length:MAX_ROWS+1},(_,i)=>({...base,row_id:String(i)})))).errors.join(' '),/5,000/);
});

test('complete and missing spend are not conflated, even in CSV totals',()=>{
  const a=analyzeCsv(sheet([{...base,actual_spend_usd:''},{...base,row_id:'two',actual_spend_usd:'0'}]));
  const records=readCsv(exportRollups(a));const header=records[0].fields;const row=Object.fromEntries(header.map((h,i)=>[h,records[1].fields[i]]));
  assert.equal(row.actual_spend_rows,'1');assert.equal(row.known_actual_spend_usd,'0.000000');assert.equal(row.complete_actual_spend_usd,'');
  const missing=analyzeCsv(sheet([{...base,actual_spend_usd:''}]));assert.equal(readCsv(exportRollups(missing))[1].fields[11],'');
  const zero=analyzeCsv(sheet([{...base,actual_spend_usd:'0'}]));assert.equal(readCsv(exportRollups(zero))[1].fields[12],'0.000000');
});

test('migration uses only user rates, inclusive input and shared volume, with explicit target cache changes',()=>{
  const a=analyzeCsv(SAMPLE),m=summarize(a.rows.filter(r=>r.model==='Primary')).total;
  const r=estimateMigration(m,SAMPLE_SCENARIO);assert.equal(r.errors.length,0);approx(r.baseline,17.4);approx(r.fullTarget,9.36);approx(r.blended,13.38);approx(r.difference,4.02);approx(r.savingsPct,4.02/17.4*100);approx(r.movedRequests,750);
  const noCache=estimateMigration(m,{...SAMPLE_SCENARIO,moveShare:'100',targetCacheShare:'0'});approx(noCache.blended,10.8);approx(noCache.targetCacheShare,0);
  const equal=estimateMigration(m,{...SAMPLE_SCENARIO,targetInput:SAMPLE_SCENARIO.sourceInput,targetCached:SAMPLE_SCENARIO.sourceCached,targetOutput:SAMPLE_SCENARIO.sourceOutput});assert.equal(equal.difference,0);assert.equal(equal.blended,equal.baseline);
  const noMove=estimateMigration(m,{...SAMPLE_SCENARIO,moveShare:'0'});approx(noMove.difference,0);approx(noMove.blended,17.4);
  const allFree=estimateMigration(m,{...SAMPLE_SCENARIO,sourceInput:'0',sourceCached:'0',sourceOutput:'0',targetInput:'0',targetCached:'0',targetOutput:'0'});assert.equal(allFree.baseline,0);assert.equal(allFree.blended,0);assert.equal(allFree.savingsPct,null);
  const increase=estimateMigration(m,{...SAMPLE_SCENARIO,sourceInput:'0',sourceCached:'0',sourceOutput:'0'});assert.ok(increase.difference<0);assert.equal(increase.savingsPct,null);
  for(const bad of [{targetInput:''},{sourceCached:'Infinity'},{moveShare:'101'},{targetCacheShare:'-1'},{targetLabel:'foo\nbar'}])assert.ok(estimateMigration(m,{...SAMPLE_SCENARIO,...bad}).errors.length);
  assert.ok(estimateMigration({...m,total_input_tokens:0,cached_read_tokens:0,billed_output_tokens:0},SAMPLE_SCENARIO).errors.length);
  const changedSpend=estimateMigration({...m,spendMicros:999999999,spendRows:2},SAMPLE_SCENARIO);approx(changedSpend.difference,r.difference);
});

test('export sanitizes formula text and preserves negative numeric difference',()=>{
  for(const s of ['=1+2','+CMD','-1+2','@SUM(A1)','  =1','\t=1','\r=1','\n=1','\uFEFF=1','\u200B=1','＝1'])assert.ok(readCsv(csvCell(s))[0].fields[0].startsWith("'"),s);
  assert.equal(readCsv(csvCell(-12))[0].fields[0],'-12');assert.equal(readCsv(csvCell('A,"quoted"'))[0].fields[0],'A,"quoted"');
  const a=analyzeCsv(sheet([{...base,provider:'=1+2',model:'+evil',project:'@SUM(A1)'}]));assert.equal(a.errorCount,0);
  const records=readCsv(exportRollups(a));assert.deepEqual(records[2].fields.slice(2,4),["'=1+2","'+evil"]);assert.equal(records[3].fields[4],"'@SUM(A1)");
  const total={...a.total,provider:a.rows[0].provider,model:a.rows[0].model,project:a.rows[0].project};
  const result=estimateMigration(total,{...SAMPLE_SCENARIO,sourceInput:'0',sourceCached:'0',sourceOutput:'0',targetLabel:'=HYPERLINK("url")'});
  const migration=readCsv(exportMigration(total,result));const exported=Object.fromEntries(migration[0].fields.map((h,i)=>[h,migration[1].fields[i]]));assert.equal(exported.project_scope,'single_project');assert.equal(exported.project,"'@SUM(A1)");assert.equal(exported.target_label,"'=HYPERLINK(\"url\")");assert.ok(Number(exported.estimated_difference_usd)<0);assert.equal(exported.estimated_savings_pct,'');
});

// Mount the actual module entry point, exercising DOM events without calling
// the network or navigating a browser. Untrusted identifiers must be escaped.
function mounted(){
  const ids=['usageForm','usageCsv','usageFile','usageStatus','migrationForm','usageModel','usageProject','usageExport','migrationExport','migrationResults','migrationStatus','usageResults','usageErrors','usageRequests','usageTokens','usageCached','usageSpend','usageSpendCoverage','usageModels','usageProjects','usageAnalyze','usageExample','usageClear','migrationCalculate','migrationScope','migrationBaseline','migrationTarget','migrationBlended','migrationDelta','migrationMix',...Object.keys(SAMPLE_SCENARIO)];
  const elements=Object.fromEntries(ids.map(k=>[k,"" ]));
  for(const k of ids)elements[k]={value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,events:{},children:[],addEventListener(e,fn){this.events[e]=fn;},replaceChildren(){this.children=[];},appendChild(o){this.children.push(o);}};
  const downloads=[];mountUsageAnalyzer({getElementById:k=>elements[k],createElement:()=>({})},{download:(filename,content)=>downloads.push({filename,content})});
  return {e:elements,downloads};
}
const submit=e=>e.events.submit({preventDefault(){}});

test('actual local UI flow loads sample, recalculates scoped migration, invalidates edits and escapes CSV strings',()=>{
  const {e,downloads}=mounted();assert.equal(e.usageResults.hidden,false);assert.equal(e.usageRequests.textContent,'1,800');assert.match(e.usageSpendCoverage.textContent,/3 \/ 4 rows · known subset only/);
  submit(e.migrationForm);assert.equal(e.migrationResults.hidden,false);assert.match(e.migrationDelta.textContent,/\$4\.02/);
  e.migrationExport.events.click();e.usageExport.events.click();assert.equal(downloads.length,2);assert.match(downloads[0].content,/estimated_blended_token_cost_usd/);assert.match(downloads[1].content,/complete_actual_spend_usd/);assert.match(downloads[0].content,/synthetic_example/);assert.match(downloads[1].content,/synthetic_example/);
  e.moveShare.value='10';e.migrationForm.events.input();assert.equal(e.migrationResults.hidden,true);assert.equal(e.migrationExport.disabled,true);e.migrationExport.events.click();assert.equal(downloads.length,2);
  e.usageCsv.value='broken';e.usageCsv.events.input();assert.equal(e.usageResults.hidden,true);submit(e.usageForm);assert.match(e.usageStatus.textContent,/no partial totals/);assert.equal(e.usageExport.disabled,true);
  e.usageCsv.value=sheet([{...base,provider:'<img src=x onerror=alert(1)>',model:'=1+2',project:'<b>private</b>'}]);e.usageCsv.events.input();submit(e.usageForm);assert.equal(e.usageResults.hidden,false);assert.match(e.usageModels.innerHTML,/&lt;img/);assert.doesNotMatch(e.usageModels.innerHTML,/<img/);assert.match(e.usageProjects.innerHTML,/&lt;b&gt;/);assert.equal(e.sourceInput.value,'');assert.equal(e.usageModel.children[0].textContent,'<img src=x onerror=alert(1)> / =1+2');
  e.usageExport.events.click();assert.match(downloads.at(-1).content,/"'=1\+2"/);assert.match(downloads.at(-1).content,/user_supplied/);
  e.usageClear.events.click();assert.equal(e.usageCsv.value,'');assert.equal(e.usageResults.hidden,true);assert.equal(e.usageExport.disabled,true);assert.equal(e.usageModels.innerHTML,'');assert.equal(e.usageProjects.innerHTML,'');assert.equal(e.migrationScope.textContent,'');assert.equal(e.usageSpend.textContent,'');assert.equal(e.usageModel.children.length,0);
  e.usageExample.events.click();assert.match(e.usageStatus.textContent,/Synthetic sample/);assert.equal(e.sourceInput.value,'2');
});

test('local file read obeys size limit and stale async read cannot overwrite user edits',async()=>{
  const {e}=mounted();let resolve;const pending=new Promise(r=>resolve=r);e.usageFile.files=[{size:10,text:()=>pending}];const reading=e.usageFile.events.change();
  e.usageCsv.value=sheet([base]);e.usageCsv.events.input();resolve(SAMPLE);await reading;assert.equal(e.usageCsv.value,sheet([base]));submit(e.usageForm);assert.equal(e.usageRequests.textContent,'1');
  e.usageFile.files=[{size:MAX_BYTES+1,text:()=>assert.fail('oversize file read')}];await e.usageFile.events.change();assert.match(e.usageStatus.textContent,/1 MiB/);assert.equal(e.usageResults.hidden,true);
  e.usageFile.files=[{size:100,text:async()=>sheet([base])}];await e.usageFile.events.change();assert.match(e.usageStatus.textContent,/Your supplied usage data/);assert.equal(e.usageRequests.textContent,'1');assert.equal(e.sourceInput.value,'');
});

test('page uses local-only module and no named form elements or telemetry',()=>{
  const source=readFileSync(new URL('../src/tools/llm-usage-analyzer.njk',import.meta.url),'utf8');
  assert.match(source,/type="module" src="\/assets\/llm-usage-analyzer\.mjs"/);assert.doesNotMatch(source,/<(?:input|textarea|select)[^>]*\bname=/i);
  const module=readFileSync(new URL('../src/assets/llm-usage-analyzer.mjs',import.meta.url),'utf8');assert.doesNotMatch(module,/\b(?:fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage)\s*\(/);
});
