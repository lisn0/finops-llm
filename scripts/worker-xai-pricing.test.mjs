import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const servicePricing = JSON.parse(readFileSync(new URL('../src/_data/serviceTierPricing.json', import.meta.url), 'utf8'));
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import worker from '../src/worker.js';

const baseline = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const url = 'https://docs.grok.com/developers/pricing.md';
const fields = ['input','cacheRead','output'];
const values = m => fields.map(f => m[f]);
const context = m => m.context === 500000 ? '500k' : '1M';
const row = (m, long) => `| ${m.model} (${long ? '≥' : '<'} 200k prompt tokens) | ${context(m)} | ${values(long ? m.longContext : m).map(v => '$'+v).join(' | ')} |`;
const section = (rows = baseline.xai) => '# Pricing\n\n### Text API Pricing\n\n| Model | Context | Input / 1M tokens | Cached input / 1M tokens | Output / 1M tokens |\n| --- | --- | --- | --- | --- |\n' + rows.flatMap(m => [row(m,false),row(m,true)]).join('\n') + '\n\n*Models listed with two rows use long context pricing: requests whose prompt reaches the listed token threshold are billed at the higher rate for all tokens in the request.*\n';
const page = (rows = baseline.xai) => section(rows) + '\n### Image & Video Pricing\n\n| grok-imagine-image | $0.02 / image |\n\n## Grok 4.7 Fast pricing (Grok Build only)\n\n' + row({...baseline.xai[0],input:100,output:200},false)+'\n';
async function pricing(body, status = 200) {
  const original = globalThis.fetch;
  globalThis.fetch = async input => new Response(String(input) === url ? body : '', {status: String(input) === url ? status : 503});
  try { const r = await worker.fetch(new Request('https://finopsllm.com/api/pricing'),{}); assert.equal(r.status,200); return r.json(); }
  finally { globalThis.fetch = original; }
}

test('canonical labeled Standard text pairs correctly preserve both Grok tiers, not Build or Fast rates', async () => {
  const data = await pricing(page());
  assert.equal(data.providerStatus.xai.source,'provider_table');
  assert.equal(data.providerStatus.xai.sourceUrl,url);
  assert.equal(data.updated,'2026-09-23');
  assert.equal(data.xai.length,7);
  assert.equal(data.xai.some(m=>m.id.includes('build')||m.id.includes('imagine')),false);
  for(const expected of baseline.xai){
    const actual=data.xai.find(m=>m.id===expected.id);
    assert.deepEqual(values(actual),values(expected));
    assert.deepEqual(values(actual.longContext),values(expected.longContext));
    assert.equal(actual.context,expected.context);
    assert.equal(actual.shortContextLimit,199999);
  }
  assert.equal(data.providerStatus.google.source,'baseline');
});

test('partial, malformed, shifted, wrong-unit, duplicated or mislabeled tier sources retain dated fallback', async () => {
  const doc=page();
  const invalid=[
    '<html>old app shell</html>',
    page(baseline.xai.slice(1)),
    page([...baseline.xai,baseline.xai[0]]),
    doc.replace(row(baseline.xai[0],true)+'\n',''),
    doc.replace('Input / 1M tokens','Input / 1k tokens'),
    doc.replace('Cached input / 1M tokens','Output / 1M tokens'),
    doc.replace('≥ 200k prompt tokens','> 200k prompt tokens'),
    doc.replace('higher rate for all tokens in the request','higher rate for incremental input tokens'),
    doc.replace(row(baseline.xai[0],true),row(baseline.xai[0],true).replace('500k','1M')),
    doc.replace(row(baseline.xai[0],false),row(baseline.xai[0],false).replace('$2 | $0.5 | $6','$6 | $4 | $1')),
    doc.replace(row(baseline.xai[0],true),row(baseline.xai[0],true).replace('$4 | $1 | $12','$4 | $1 | $100')),
    doc.replace('### Text API Pricing','### Fast Pricing'),
  ];
  for(const body of invalid){
    assert.notEqual(body,doc);
    const data=await pricing(body);
    assert.equal(data.providerStatus.xai.source,'baseline');
    assert.equal(data.providerStatus.xai.reason,'validation_rejected');
    assert.deepEqual(data.xai,baseline.xai);
  }
  const failure=await pricing('',503);assert.equal(failure.providerStatus.xai.reason,'upstream_http');assert.deepEqual(failure.xai,baseline.xai);
});

function calculator(data, workload){
  const markup=readFileSync(new URL('../src/tools/llm-cost-calculator.njk',import.meta.url),'utf8');
  const script=markup.match(/<script>(\s*\/\/ Same source[\s\S]*?)<\/script>/)[1];
  const elements=Object.fromEntries(Object.entries({ inputTokens:'199999', outputTokens:'10000', requestsPerDay:'1000', cacheHitRate:'50', cacheWriteShortRate:'0', cacheWriteExtendedRate:'0', cacheTokenSplit:'', resultsBody:'', summary:'', pricingCoverage:'', pricingWarning:'', exportEstimate:'', serviceMode:'standard', serviceModeHint:'', ...workload }).map(([id,value])=>[id,{value,innerHTML:'',textContent:'',addEventListener(){}}]));
  const ctx={document:{getElementById:id=>elements[id],querySelectorAll:()=>[]},fetch:async()=>({ok:false}),setTimeout(){},clearTimeout(){}};
  runInNewContext(script.replace('{{ pricing | dump | safe }}',JSON.stringify(data)).replace('{{ serviceTierPricing | dump | safe }}', JSON.stringify(servicePricing)),ctx);
  return {elements,context:ctx,get result(){return runInNewContext('estimate?.results.find(m=>m.id === "grok-4-7")',ctx);}};
}

test('actual calculator switches at 200000 inclusive (cached input counts), exports rates and rejects unsupported Long/context', () => {
  const data={updated:baseline.updated,xai:baseline.xai};
  const short=calculator(data,{}),long=calculator(data,{inputTokens:'200000'});
  assert.equal(short.result.priceTier,'short'); assert.equal(short.result.shortContextLimit,199999);
  assert.deepEqual([short.result.inputPrice,short.result.cacheReadPrice,short.result.outputPrice],[2,.5,6]);
  assert.ok(Math.abs(short.result.monthlyCost - 9299.94)<1e-8);
  assert.equal(long.result.priceTier,'long'); assert.equal(long.result.shortContextLimit,199999);
  assert.deepEqual([long.result.inputPrice,long.result.cacheReadPrice,long.result.outputPrice],[4,1,12]);
  assert.ok(Math.abs(long.result.monthlyCost-18600)<1e-8);
  const csv=runInNewContext('estimateCsv(estimate)',long.context);
  assert.match(csv,/"grok-4\.7","xAI"/);assert.match(csv,/"long","199999","estimated"/);
  assert.match(long.elements.resultsBody.innerHTML,/\$18600/);
  // A stale successful HTTP response may have the old global date but no tier data.
  long.context.replacement={updated:baseline.updated,xai:[{id:'grok-4-7',model:'grok-4.7',input:2,output:6,cacheRead:.5}]};
  runInNewContext("loadPricing(replacement,'live'); calculateCosts()",long.context);
  assert.equal(long.result.monthlyCost,18600);
  const over=calculator(data,{inputTokens:'500000'});assert.match(over.elements.resultsBody.innerHTML,/Workload exceeds documented model limits/);
  const missing=calculator({updated:baseline.updated,xai:[{...baseline.xai[0],longContext:null}]},{inputTokens:'200000'});
  assert.match(missing.elements.resultsBody.innerHTML,/Long rate unavailable/);
  assert.doesNotMatch(missing.elements.resultsBody.innerHTML,/\$\d/);
  const writes=calculator({updated:baseline.updated,xai:[baseline.xai[0]]},{inputTokens:'200000',cacheWriteShortRate:'10'});
  assert.match(writes.elements.resultsBody.innerHTML,/Short-lived cache writes not priced for this provider/);
  assert.doesNotMatch(writes.elements.resultsBody.innerHTML,/\$\d/);
});

async function tracker(payload){
  const markup=readFileSync(new URL('../src/tools/llm-api-pricing-tracker.njk',import.meta.url),'utf8');
  let script=markup.match(/<script>([\s\S]*?)<\/script>/)[1];
  for(const key of ['openai','anthropic','google','googleCacheWritePolicy','xai'])script=script.replace(`{{ pricing.${key} | dump | safe }}`,JSON.stringify(baseline[key]));
  const elements=Object.fromEntries(['pricingGrid','pricingBody','lastUpdated'].map(id=>[id,{innerHTML:'',textContent:''}]));
  runInNewContext(script,{document:{getElementById:id=>elements[id]},fetch:async()=>({ok:!!payload,json:async()=>payload})});
  await new Promise(resolve=>setImmediate(resolve));return elements;
}

test('tool tracker shows both Grok tiers and preserves the verified snapshot against legacy rates', async () => {
  for(const payload of [null,{updated:baseline.updated,xai:[{id:'grok-4-7',model:'grok-4.7',input:2,output:6,cacheRead:.5}]}]){
    const elements=await tracker(payload);
    const row=elements.pricingBody.innerHTML.match(/<tr>\s*<td><strong>grok-4\.7<\/strong>[\s\S]*?<\/tr>/)[0];
    assert.match(row,/&lt;200k: \$2\.00<br>≥200k: \$4\.00/);
    assert.match(row,/&lt;200k: \$0\.50<br>≥200k: \$1\.00/);
    assert.match(row,/500K/);assert.match(row,/Published snapshot · checked 2026-12-31/);
  }
});

test('research tracker keeps both Short and inclusive Long prices in the live cells', async () => {
  const script=readFileSync(new URL('../src/assets/pricing-live.js',import.meta.url),'utf8');
  const m=baseline.xai[0];
  const cells=fields.map(field=>{
    const attrs={'data-f':field,'data-val':String(m[field])};
    return {innerHTML:'snapshot',getAttribute:key=>attrs[key],setAttribute:(key,v)=>{attrs[key]=String(v);}};
  });
  const row={getAttribute:key=>key==='data-model'?m.id:null,querySelector:()=>({textContent:'xAI'}),querySelectorAll:()=>cells};
  const status={textContent:''};
  runInNewContext(script,{document:{querySelectorAll:selector=>selector==='tr[data-model]'?[row]:[],querySelector:()=>row,getElementById:()=>status},fetch:async()=>({ok:true,json:async()=>({xai:[m],providerStatus:{xai:{source:'provider_table',checkedAt:'2026-12-31T12:00:00.000Z',upstreamAgeSeconds:21590}}})})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(cells[0].innerHTML,/&lt;200k: \$2\.00<br>≥200k: \$4\.00/);
  assert.match(cells[1].innerHTML,/&lt;200k: \$0\.50<br>≥200k: \$1\.00/);
  assert.match(cells[2].innerHTML,/&lt;200k: \$6\.00<br>≥200k: \$12\.00/);
  assert.match(status.textContent,/xAI: provider table · checked by Worker 2026-12-31T12:00:00\.000Z · reported upstream Age 21590s/);
});
