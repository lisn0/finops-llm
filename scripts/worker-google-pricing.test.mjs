import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const servicePricing = JSON.parse(readFileSync(new URL('../src/_data/serviceTierPricing.json', import.meta.url), 'utf8'));
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import worker from '../src/worker.js';

const baseline = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const before = '2026-12-31T23:59:30Z';
const after = '2027-01-01T00:00:00Z';
const fields = ['input', 'output', 'cacheRead'];
const flash = 'gemini-3-8-flash';
const flash2 = 'gemini-3-6-flash';
const rates = m => fields.map(f => m[f]);
const rawId = id => id.replace(/^(gemini-\d)-(\d)-/, '$1.$2-');
const htmlRow = (cells, tag = 'td') => '<tr>' + cells.map(c => `<${tag}>\n${c}\n</${tag}>`).join('\n') + '</tr>';
const schedule = (old, next) => `$${old} through December 31, 2026.\n$${next} starting January 1, 2027.`;
const priceTable = (m, tier, { plain = false, change = {} } = {}) => {
  const discount = tier === 'Standard' ? 1 : tier === 'Priority' ? 1.8 : 0.5;
  const price = (field) => m.nextRates && !plain ? schedule(m[field] * discount, m.nextRates[field] * discount) : '$' + m[field] * discount;
  let input = price('input'), output = price('output'), read = price('cacheRead');
  if (m.nextRates && !plain) read += '\n$0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.\n$1.00 / 1,000,000 tokens per hour (storage price) starting January 1, 2027.';
  else if (m.id === 'gemini-3-1-flash-lite') {
    input += ' (text / image / video)\n$0.50 (audio)';
    read += ' (text / image / video)\n$0.05 (audio)\n$1.00 / 1,000,000 tokens per hour (storage price)';
  } else if (m.id === 'gemini-4-carbon') read += '\nImplicit caching only (explicit caching is not supported).';
  const values = { input, output, cacheRead: read, ...change };
  return tier + '\n\n<table>\n<thead>' + htmlRow(['Feature', 'Free Tier', 'Paid Tier, per 1M tokens in USD'], 'th') + '</thead>\n<tbody>' +
    // Intentionally vary order and cell element type; labels, not positions, identify rates.
    htmlRow(['Context caching price', 'Not available', values.cacheRead]) +
    htmlRow(['Output price (including thinking tokens)', 'Free of charge', values.output]) +
    htmlRow(['Input price', 'Free of charge', values.input], 'th') +
    '</tbody>\n</table>\n';
};
const card = (m, options = {}) => `## ${m.model} {#${rawId(m.id)}}\n\n*[\`${rawId(m.id)}\`](/docs/models/${rawId(m.id)})*\n\n` +
  priceTable(m, 'Standard', options) + priceTable(m, 'Batch') + priceTable(m, 'Flex') + priceTable(m, 'Priority');
const tiered = '\n' + card({id: 'gemini-3-1-pro-preview', model: 'Gemini 3.1 Pro Preview', input: 2, output: 12, cacheRead: .2}, {change: {
  input: '$2.00, prompts <= 200k tokens\n$4.00, prompts > 200k tokens', output: '$12.00, prompts <= 200k tokens\n$18.00, prompts > 200k tokens', cacheRead: '$0.20, prompts <= 200k tokens\n$0.40, prompts > 200k tokens'
}});
const tts = '\n' + card({id: 'gemini-3-8-flash-tts', model: 'Gemini 3.8 Flash TTS', input: 1, output: 100, cacheRead: .5});
const page = (rows = baseline.google, options = () => ({})) => '# Gemini Developer API pricing\n\n' + rows.map(m => card(m, options(m))).join('\n') + tiered + tts;

async function pricing(body, stamp, status = 200) {
  const priorFetch = globalThis.fetch, priorNow = Date.now;
  Date.now = () => Date.parse(stamp);
  globalThis.fetch = async url => new Response(String(url) === 'https://aistudio.google.com/docs/pricing.md' ? body : '', {
    status: String(url) === 'https://aistudio.google.com/docs/pricing.md' ? status : 503,
  });
  try {
    const response = await worker.fetch(new Request('https://finopsllm.com/api/pricing'), {});
    assert.equal(response.status, 200);
    return { data: await response.json(), cache: response.headers.get('Cache-Control') };
  } finally { globalThis.fetch = priorFetch; Date.now = priorNow; }
}

test('current public document structure uses labeled Standard text rates only', async () => {
  const {data, cache} = await pricing(page(), before);
  assert.equal(cache, 'public, max-age=30, must-revalidate');
  assert.equal(data.providerStatus.google.source, 'provider_table');
  assert.equal(data.providerStatus.google.sourceUrl, 'https://aistudio.google.com/docs/pricing.md');
  assert.equal(data.google.length, 10);
  for (const row of baseline.google) assert.deepEqual(rates(data.google.find(m => m.id === row.id)), rates(row), row.id);
  assert.equal(data.google.some(m => m.id === 'gemini-3-1-pro-preview' || m.id.includes('tts')), false);
  assert.equal(data.updated, '2026-09-23');
  assert.equal(data.providerStatus.openai.source, 'baseline');
});

test('official dated transition selects January rates exactly on the UTC date boundary', async () => {
  for (const status of [200, 503]) {
    const old = (await pricing(page(), before, status)).data;
    const { data: next, cache } = await pricing(page(), after, status);
    assert.equal(cache, 'public, max-age=60, must-revalidate');
    for (const id of [flash, flash2]) {
      assert.deepEqual(rates(old.google.find(m => m.id === id)), [.75, 3.75, .075]);
      assert.deepEqual(rates(next.google.find(m => m.id === id)), [1.50, 7.50, .15]);
      assert.equal(next.google.find(m => m.id === id).nextRates.effectiveFrom, '2027-01-01');
      if (status === 503) assert.equal(next.google.find(m => m.id === id).verifiedOn, '2026-12-31');
    }
    assert.equal(next.providerStatus.google.source, status === 200 ? 'provider_table' : 'baseline');
    assert.deepEqual(rates(next.google.find(m => m.id === 'gemini-4-carbon')), [4, 20, .2]);
    assert.equal(next.updated, '2026-09-23');
  }
});

test('partial, malformed, shifted or ambiguous upstream pages never become live rates', async () => {
  const html = page();
  const bad = [
    '<html>app shell</html>',
    page(baseline.google.slice(1)),
    page([...baseline.google, baseline.google[0]]),
    html.replace('Paid Tier, per 1M tokens in USD', 'Paid Tier, per token in USD'),
    html.replace('Standard\n\n<table>', 'Unknown tier\n\n<table>'),
    html.replace('Output price (including thinking tokens)', 'Input price'),
    html.replace('$0.75 through December 31, 2026.', '$0.75 through December 30, 2026.'),
    html.replace('$0.75 through December 31, 2026.\n$1.5 starting January 1, 2027.', '$0.75'),
    html.replace('$1.5 starting January 1, 2027.', '$99 starting January 1, 2027.'),
    html.replace('$0.50 / 1,000,000 tokens per hour (storage price)', '$0.50 unlabelled price'),
    page(baseline.google, m => m.nextRates ? {plain: true} : {}), // stale promo-only after cutover
  ];
  for (const body of bad) {
    assert.notEqual(body, html, 'fixture actually changed');
    const { data } = await pricing(body, after);
    assert.equal(data.providerStatus.google.source, 'baseline');
    assert.equal(data.providerStatus.google.reason, 'validation_rejected');
    assert.deepEqual(rates(data.google.find(m => m.id === flash)), [1.5, 7.5, .15]);
  }
});

function fakeDate(stamp) { return class extends Date { static now() { return Date.parse(stamp); } }; }
function scriptFrom(file, expression) {
  const html = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  return html.match(expression)[1];
}

test('both dated embedded tracker and calculator use the scheduled prices during API failure', async () => {
  const google = baseline.google.filter(m => m.id === flash);
  const calculator = scriptFrom('tools/llm-cost-calculator.njk', /<script>(\s*\/\/ Same source[\s\S]*?)<\/script>/);
  const tracker = scriptFrom('tools/llm-api-pricing-tracker.njk', /<script>([\s\S]*?)<\/script>/);
  for (const stamp of [before, after]) {
    const date = fakeDate(stamp);
    const elements = Object.fromEntries(Object.entries({ inputTokens:'100000', outputTokens:'10000', requestsPerDay:'1000', cacheHitRate:'50', cacheWriteShortRate:'0', cacheWriteExtendedRate:'0', cacheTokenSplit:'', resultsBody:'', summary:'', pricingCoverage:'', pricingWarning:'', exportEstimate:'', serviceMode:'standard', serviceModeHint:'' }).map(([id,value]) => [id, {value, innerHTML:'',textContent:'',addEventListener(){}}]));
    const ctx = { document:{getElementById:id=>elements[id], querySelectorAll:()=>[]}, Date:date, fetch:async()=>({ok:false}), setTimeout() {}, clearTimeout(){} };
    runInNewContext(calculator.replace('{{ pricing | dump | safe }}', JSON.stringify({updated:baseline.updated,google})).replace('{{ serviceTierPricing | dump | safe }}', JSON.stringify(servicePricing)),ctx);
    const result = runInNewContext('MODELS.find(m=>m.name === "Gemini 3.8 Flash")',ctx);
    assert.deepEqual([result.inputPrice,result.outputPrice,result.cacheReadPrice],stamp===before?[.75,3.75,.075]:[1.5,7.5,.15]);
    const monthly = runInNewContext('estimate.results.find(m=>m.name === "Gemini 3.8 Flash").monthlyCost',ctx);
    assert.ok(Math.abs(monthly - (stamp===before?2362.5:4725)) < 1e-8);
    assert.match(elements.resultsBody.innerHTML, stamp===before?/\$2363/:/\$4725/);
    const el = Object.fromEntries(['pricingGrid','pricingBody','lastUpdated'].map(id=>[id,{innerHTML:'',textContent:''}]));
    runInNewContext(tracker.replace('{{ pricing.openai | dump | safe }}',JSON.stringify(baseline.openai)).replace('{{ pricing.anthropic | dump | safe }}', JSON.stringify(baseline.anthropic)).replace('{{ pricing.googleCacheWritePolicy | dump | safe }}', JSON.stringify(baseline.googleCacheWritePolicy)).replace('{{ pricing.google | dump | safe }}',JSON.stringify(google)).replace('{{ pricing.xai | dump | safe }}',JSON.stringify(baseline.xai)),{ document:{getElementById:id=>el[id]}, Date:date,fetch:async()=>({ok:false}) });
    assert.match(el.pricingBody.innerHTML, stamp===before?/Gemini 3\.8 Flash[\s\S]*?\$0\.75[\s\S]*?\$3\.75[\s\S]*?\$0\.075/:/Gemini 3\.8 Flash[\s\S]*?\$1\.50[\s\S]*?\$7\.50[\s\S]*?\$0\.15/);
    assert.match(el.pricingBody.innerHTML, /Published snapshot · checked 2026-12-31/);
  }
});


test('research tracker applies the scheduled fallback to all three actual price cells before network refresh', async () => {
  const script = readFileSync(new URL('../src/assets/pricing-live.js', import.meta.url), 'utf8');
  for (const stamp of [before, after]) {
    const cells = fields.map((field, i) => {
      const attrs = {'data-f':field, 'data-val':String([.75,3.75,.075][i]), 'data-next-val':String([1.5,7.5,.15][i])};
      return {textContent:'$'+attrs['data-val'], getAttribute:k=>attrs[k], setAttribute:(k,v)=>{attrs[k]=String(v);}};
    });
    const row = {getAttribute:k=>k==='data-next-effective'?'2027-01-01':null, querySelectorAll:()=>cells};
    runInNewContext(script,{document:{querySelectorAll:()=>[row]},Date:fakeDate(stamp),fetch:async()=>({ok:false})});
    assert.deepEqual(cells.map(cell=>Number(cell.getAttribute('data-val'))),stamp===before?[.75,3.75,.075]:[1.5,7.5,.15]);
  }
});

test('Google schedule is re-applied at response generation when another provider crosses UTC midnight',async()=>{
  const origFetch=globalThis.fetch, origNow=Date.now;
  let clock=Date.parse('2026-12-31T23:59:59.000Z');
  Date.now=()=>clock;
  globalThis.fetch=async url=>{
    if(String(url).includes('aistudio.google.com')) return new Response(page(),{headers:{Age:'0'}});
    if(String(url).includes('openai')) {
      // Google source is parsed first; a slow sibling advances the clock.
      await new Promise(resolve=>setTimeout(resolve,10));
      clock=Date.parse(after);
    }
    return new Response('',{status:503});
  };
  try {
    const response=await worker.fetch(new Request('https://finopsllm.com/api/pricing'),{});
    const data=await response.json();
    assert.equal(data.generatedAt,'2027-01-01T00:00:00.000Z');
    assert.equal(data.providerStatus.google.source,'provider_table');
    assert.deepEqual(rates(data.google.find(m=>m.id===flash)),[1.5,7.5,.15]);
    assert.deepEqual(rates(data.google.find(m=>m.id===flash2)),[1.5,7.5,.15]);
  } finally {globalThis.fetch=origFetch;Date.now=origNow;}
});

test('Gemini 4 exact announced implicit write rates take effect on January 12 for live and fallback rows',async()=>{
  const policy=baseline.googleCacheWritePolicy;
  assert.deepEqual(policy.modelIds,['gemini-4-carbon','gemini-4-neon','gemini-helium','gemini-4-hydrogen']);
  assert.deepEqual(servicePricing.providers.google.cacheWritePolicy,policy);
  for(const stamp of ['2027-01-11T23:59:59Z','2027-01-12T00:00:00Z']){
    const paid=stamp.startsWith('2027-01-12');
    for(const status of [200,503]){
      const {data,cache}=await pricing(page(),stamp,status);
      assert.deepEqual(data.googleCacheWritePolicy,policy);
      for(const row of data.google){
        if(!policy.modelIds.includes(row.id)){assert.equal(row.cacheWriteShort,undefined);continue;}
        assert.equal(row.cacheWriteShort,row.input*(paid?1.25:1));
        assert.equal(row.cacheWriteShortNext,row.input*1.25);
        assert.equal(row.cacheWritePolicyPhase,paid?'paid_implicit_write':'implicit_no_surcharge');
        assert.equal(row.cacheWriteShortEffectiveFrom,'2027-01-12');
        assert.equal(row.cacheWriteExtended,undefined);
      }
      assert.equal(cache,paid?'public, max-age=60, must-revalidate':'public, max-age=1, must-revalidate');
      assert.equal(data.google.find(m=>m.id===flash).input,1.5);
    }
  }
});
