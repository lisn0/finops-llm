import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const template = readFileSync(new URL('../src/tools/llm-api-pricing-tracker.njk', import.meta.url), 'utf8');
const research = readFileSync(new URL('../src/research/llm-api-pricing-tracker.njk', import.meta.url), 'utf8');
const script = template.match(/<script>([\s\S]*?)<\/script>/)[1];
const pricing = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));

async function render(payload) {
  const elements = Object.fromEntries(['pricingGrid', 'pricingBody', 'lastUpdated'].map(id => [id, { innerHTML: '', textContent: '' }]));
  runInNewContext(script.replace('{{ pricing.openai | dump | safe }}', JSON.stringify(pricing.openai)).replace('{{ pricing.anthropic | dump | safe }}', JSON.stringify(pricing.anthropic)).replace('{{ pricing.googleCacheWritePolicy | dump | safe }}', JSON.stringify(pricing.googleCacheWritePolicy)).replace('{{ pricing.google | dump | safe }}', JSON.stringify(pricing.google)).replace('{{ pricing.xai | dump | safe }}', JSON.stringify(pricing.xai)), {
    document: { getElementById: id => elements[id] },
    fetch: async () => ({ ok: !!payload, json: async () => payload }),
  });
  await new Promise(resolve => setImmediate(resolve));
  return elements;
}

test('published tracker shows 5.6 fallback rows even when the API fails', async () => {
  const el = await render(null);
  assert.match(el.pricingBody.innerHTML, /Claude Opus 5\.6/);
  assert.match(el.pricingBody.innerHTML, /Claude Sonnet 5\.6/);
  assert.match(el.pricingBody.innerHTML, /Published snapshot · checked 2026-12-31/);
  assert.equal(el.lastUpdated.textContent, '2026-09-22');
  assert.doesNotMatch(template + research, /(?:at most|never more than) six hours old/);
});

test('hydrated tracker labels provider-table and fallback sources independently', async () => {
  const data = { ...pricing, providerStatus: {
    anthropic: { source: 'baseline' },
    openai: { source: 'provider_table' },
  }};
  const el = await render(data);
  assert.match(el.pricingBody.innerHTML, /Claude Opus 5\.6[\s\S]*?Baseline fallback · checked 2026-12-31/);
  assert.match(el.pricingBody.innerHTML, /Provider table/);
  assert.match(el.pricingBody.innerHTML, /Source unreported/);
  assert.equal(el.lastUpdated.textContent, '2026-09-23');
});

test('malformed provider rows keep the published values', async () => {
  const el = await render({anthropic: [{model: 'Broken', input: 'oops', output: 1}]});
  assert.match(el.pricingBody.innerHTML, /Claude Opus 5\.6/);
  assert.doesNotMatch(el.pricingBody.innerHTML, /Broken/);
});

test('OpenAI tiered tracker distinguishes short, long, 30m and 12h without accepting a legacy downgrade', async () => {
  for (const payload of [null, { ...pricing, openai: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', input: 0.1, output: 0.5 }] }]) {
    const el = await render(payload);
    const row = el.pricingBody.innerHTML.match(/<tr>[^<]*<td><strong>gpt-6-luna<\/strong>[\s\S]*?<\/tr>/)[0];
    assert.match(row, /≤272k: \$0.10<br>&gt;272k: \$0.20/);
    assert.match(row, /≤272k: \$0.125 \/ \$0.25 \(30m \/ 12h\)<br>&gt;272k: \$0.25 \/ \$0.50/);
  }
});

test('tool tracker reports source check and upstream cache Age without claiming a publication date', async()=>{
  const stamp='2026-12-31T12:00:00.000Z';
  const el=await render({...pricing,providerStatus:{
    openai:{source:'provider_table',checkedAt:stamp,upstreamAgeSeconds:21590},
    anthropic:{source:'baseline',checkedAt:stamp,upstreamAgeSeconds:null,reason:'upstream_timeout'},
  }});
  assert.match(el.pricingBody.innerHTML,/Provider table · checked by Worker 2026-12-31T12:00:00\.000Z · reported upstream Age 21590s/);
  assert.match(el.pricingBody.innerHTML,/Baseline fallback · checked 2026-12-31 · checked by Worker .*? · reported upstream Age unknown · request timed out/);
});

test('both published and hydrated tracker preserve Haiku 5.5 tiers and both write TTLs; old flat rows never overwrite',async()=>{
  const haiku=pricing.anthropic.find(m=>m.id==='haiku-5-5');
  for(const payload of [null,{...pricing,providerStatus:{anthropic:{source:'provider_table'}}},{...pricing,anthropic:[{...haiku,longContext:undefined}]}]){
    const el=await render(payload);
    const row=el.pricingBody.innerHTML.match(/<tr>\s*<td><strong>Claude Haiku 5\.5<\/strong>[\s\S]*?<\/tr>/)[0];
    assert.match(row,/≤100k: \$0\.10<br>&gt;100k: \$0\.50/);
    assert.match(row,/≤100k: \$0\.125 \/ \$0\.20 \(5m \/ 1h\)<br>&gt;100k: \$0\.625 \/ \$1\.00 \(5m \/ 1h\)/);
    assert.match(el.pricingGrid.innerHTML,/Claude Haiku 5\.5[\s\S]*?≤100k: \$0\.1 \/ \$0\.5<br>&gt;100k: \$0\.5 \/ \$2\.5/);
  }
  const script=readFileSync(new URL('../src/assets/pricing-live.js',import.meta.url),'utf8');
  const cells=['input','output','cacheRead','cacheWrite5m'].map(f=>{
    const attrs={'data-f':f,'data-val':String(haiku[f])};
    return {innerHTML:'published',getAttribute:key=>attrs[key],setAttribute:(key,value)=>{attrs[key]=value}};
  });
  const row={getAttribute:key=>key==='data-model'?haiku.id:null,querySelector:()=>({textContent:'Anthropic'}),querySelectorAll:()=>cells};
  const status={textContent:''};
  runInNewContext(script,{document:{querySelectorAll:selector=>selector==='tr[data-model]'?[row]:[],querySelector:()=>row,getElementById:()=>status},fetch:async()=>({ok:true,json:async()=>({anthropic:[haiku],providerStatus:{anthropic:{source:'provider_table'}}})})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(cells[0].innerHTML,/≤100k: \$0\.10<br>&gt;100k: \$0\.50/);
  assert.match(cells[3].innerHTML,/≤100k: \$0\.125 \/ \$0\.20 \(5m \/ 1h\)<br>&gt;100k: \$0\.625 \/ \$1\.00 \(5m \/ 1h\)/);
  assert.match(status.textContent,/Anthropic: provider table/);
});

test('Gemini 4 trackers disclose announced dates, exact Standard prices, and active current rate',async()=>{
  const carbon=pricing.google.find(m=>m.id==='gemini-4-carbon');
  for(const stamp of ['2027-01-11T23:59:59Z','2027-01-12T00:00:00Z']){
    const paid=stamp.startsWith('2027-01-12');
    const date=class extends Date{static now(){return Date.parse(stamp)}};
    const elements=Object.fromEntries(['pricingGrid','pricingBody','lastUpdated'].map(id=>[id,{innerHTML:'',textContent:''}]));
    let rendered=script;
    for(const key of ['anthropic','openai','google','xai','googleCacheWritePolicy']) rendered=rendered.replace(`{{ pricing.${key} | dump | safe }}`,JSON.stringify(pricing[key]));
    runInNewContext(rendered,{document:{getElementById:id=>elements[id]},Date:date,fetch:async()=>({ok:true,json:async()=>pricing})});
    await new Promise(resolve=>setImmediate(resolve));
    const row=elements.pricingBody.innerHTML.match(/<tr>\s*<td><strong>Gemini Carbon<\/strong>[\s\S]*?<\/tr>/)[0];
    assert.match(row,/Through Jan 11: \$4\.00<br>From Jan 12: \$5\.00 \(5m min, implicit\)/);
    assert.match(row,paid?/Current: \$5\.00/:/Current: \$4\.00/);
    const attrs={'data-f':'cacheWriteShort','data-val':'4','data-gemini-write-base':'4','data-gemini-write-next':'5','data-gemini-write-effective':'2027-01-12'};
    const cell={innerHTML:'published',getAttribute:k=>attrs[k],setAttribute:(k,v)=>{attrs[k]=String(v)}};
    const tr={getAttribute:k=>k==='data-model'?carbon.id:null,querySelector:()=>({textContent:'Google'}),querySelectorAll:()=>[cell]};
    const liveScript=readFileSync(new URL('../src/assets/pricing-live.js',import.meta.url),'utf8');
    runInNewContext(liveScript,{document:{querySelectorAll:s=>s==='tr[data-model]'?[tr]:[],querySelector:()=>tr,getElementById:()=>null},Date:date,fetch:async()=>({ok:false})});
    assert.equal(attrs['data-val'],paid?'5':'4');
    assert.match(cell.innerHTML,paid?/Current: \$5\.00/:/Current: \$4\.00/);
  }
});
