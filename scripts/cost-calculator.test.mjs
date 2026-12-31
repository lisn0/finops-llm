import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const servicePricing = JSON.parse(readFileSync(new URL('../src/_data/serviceTierPricing.json', import.meta.url), 'utf8'));
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const template = readFileSync(new URL('../src/tools/llm-cost-calculator.njk', import.meta.url), 'utf8');
const script = template.match(/<script>\s*\/\/ Same source[\s\S]*?<\/script>/)?.[0].replace(/^<script>|<\/script>$/g, '');
assert.ok(script, 'calculator JavaScript found');
const prices = {
  updated: '2026-09-23',
  openai: [{ model: 'gpt-test', input: 2, output: 4, cacheRead: 1 }],
  anthropic: [{ model: 'claude-test', input: 4, output: 8, cacheRead: 2 }],
};

function mount(pricing = prices, stamp = '2026-12-31T12:00:00Z') {
  const elements = Object.fromEntries(Object.entries({
    inputTokens: '100000', outputTokens: '0', requestsPerDay: '1', cacheHitRate: '0', cacheWriteShortRate: '0', cacheWriteExtendedRate: '0', cacheTokenSplit: '',
    resultsBody: '', summary: '', exportEstimate: '', pricingWarning: '', pricingCoverage: '', serviceMode: 'standard', serviceModeHint: '',
  }).map(([id, value]) => [id, { value, innerHTML: '', textContent: '' }]));
  const downloads = [], revoked = [];
  let blob;
  elements.serviceMode.addEventListener = (name, fn) => { elements.serviceMode[name] = fn; };
  elements.exportEstimate.addEventListener = (name, fn) => { elements.exportEstimate[name] = fn; };
  let timer = 0;
  const timers = new Map();
  const context = {
    document: {
      getElementById: id => elements[id],
      createElement(tag) {
        assert.equal(tag, 'a');
        return { click() { downloads.push({ filename: this.download, blob }); } };
      },
      querySelectorAll: selector => selector === 'input'
        ? ['inputTokens', 'outputTokens', 'requestsPerDay', 'cacheHitRate', 'cacheWriteShortRate', 'cacheWriteExtendedRate'].map(id => ({
          addEventListener: (event, fn) => { elements[id][event] = fn; },
        })) : [],
    },
    fetch: async () => ({ ok: false }),
    Blob,
    URL: {
      createObjectURL(value) { blob = value; return 'blob:local-export'; },
      revokeObjectURL(value) { revoked.push(value); },
    },
    Date: class extends Date { static now() { return Date.parse(stamp); } },
    setTimeout: fn => { timers.set(++timer, fn); return timer; },
    clearTimeout: id => { timers.delete(id); },
  };
  runInNewContext(script.replace('{{ pricing | dump | safe }}', JSON.stringify(pricing)).replace('{{ serviceTierPricing | dump | safe }}', JSON.stringify(servicePricing)), context);
  return {
    elements, downloads, revoked,
    replacePricing(prices) {
      context.replacement = prices;
      return runInNewContext("if (loadPricing(replacement, 'live')) { calculateCosts(); true; } else { false; }", context);
    },
    input(values) {
      for (const [id, value] of Object.entries(values)) {
        elements[id].value = String(value);
        elements[id].input();
      }
    },
    mode(value) { elements.serviceMode.value = value; elements.serviceMode.change(); },
    flush() { for (const [id, fn] of timers) { timers.delete(id); fn(); } },
  };
}

test('invalid inputs never show a negative or stale cost comparison', () => {
  for (const values of [
    { requestsPerDay: 0 }, { requestsPerDay: -5 }, { cacheHitRate: 250 },
    { inputTokens: -1 }, { inputTokens: 1.5 }, { outputTokens: '' },
  ]) {
    const calculator = mount();
    calculator.input(values);
    calculator.flush();
    assert.equal(calculator.elements.resultsBody.innerHTML, '');
    assert.match(calculator.elements.summary.textContent, /whole numbers|cache percentages/);
    assert.equal(calculator.elements.summary.innerHTML, '');
  }
});

test('zero tokens does not name a winner or show an invalid ratio', () => {
  const calculator = mount();
  calculator.input({ inputTokens: 0, outputTokens: 0 });
  calculator.flush();
  assert.equal(calculator.elements.resultsBody.innerHTML, '');
  assert.match(calculator.elements.summary.textContent, /at least one input or output token/);
});

test('a valid workload recomputes after correcting validation errors', () => {
  const calculator = mount();
  calculator.input({ cacheHitRate: 250 });
  calculator.input({ cacheHitRate: 100 });
  calculator.flush();
  assert.match(calculator.elements.resultsBody.innerHTML, /\$3/);
  assert.match(calculator.elements.summary.innerHTML, /\$3\/month/);
  assert.match(calculator.elements.summary.innerHTML, /100% more expensive/);
});

test('zero-priced models show dollar comparisons without a percent change from zero', () => {
  const calculator = mount({ ...prices, openai: [{ model: 'gpt-test', input: 0, output: 0 }] });
  calculator.flush();
  assert.match(calculator.elements.summary.innerHTML, /Spread:<\/strong> \$12\/month/);
  assert.doesNotMatch(calculator.elements.summary.innerHTML, /Infinity|NaN|% more expensive/);
  assert.doesNotMatch(calculator.elements.resultsBody.innerHTML, /\+-\d/);
});

test('missing pricing produces a status message instead of crashing', () => {
  const calculator = mount({});
  calculator.flush();
  assert.equal(calculator.elements.resultsBody.innerHTML, '');
  assert.match(calculator.elements.summary.textContent, /prices are unavailable/);
});

test('CSV captures the exact inputs, rates, pricing date, and results; errors disable download', async () => {
  const c = mount();
  assert.match(c.elements.pricingWarning.textContent, /over 30 days old/);
  assert.equal(c.elements.pricingWarning.hidden, false);
  c.input({ cacheHitRate: 100 });
  c.elements.exportEstimate.click();
  const [file] = c.downloads;
  assert.equal(file.filename, 'finops-llm-cost-estimate.csv');
  const csv = await file.blob.text();
  assert.match(csv, /"monthly_usd","days_per_month","estimate_limits"/);
  assert.match(csv, /"gpt-test","OpenAI","2026-09-23","embedded","over 30 days old","100000","0","1","100","2","4","1","100","0.1","3","30"/);
  assert.match(csv, /Verify provider rates before budgeting/);
  c.flush();
  assert.deepEqual(c.revoked, ['blob:local-export']);
  c.input({ inputTokens: '' });
  assert.equal(c.elements.exportEstimate.disabled, true);
  c.elements.exportEstimate.click();
  assert.equal(c.downloads.length, 1);
});

test('older or invalid pricing dates cannot replace the snapshot; same-date live rates still work', async () => {
  const c = mount();
  for (const updated of ['2026-09-22', '2026-11-31', '2027-01-01', undefined]) {
    assert.equal(c.replacePricing({ ...prices, updated }), false);
  }
  assert.equal(c.replacePricing({ ...prices, openai: [{ model: 'gpt-test', input: 3, output: 4 }] }), true);
  assert.match(c.elements.resultsBody.innerHTML, /\$9/);
  assert.equal(c.elements.pricingWarning.hidden, false);
  assert.equal(c.replacePricing({ ...prices, updated: '2026-12-17' }), true);
  assert.equal(c.elements.pricingWarning.hidden, true);
  c.elements.exportEstimate.click();
  assert.match(await c.downloads[0].blob.text(), /"2026-12-17","live","within 30 days"/);
  c.flush();
  assert.match(c.elements.summary.innerHTML, /Lowest estimated cost/);
  assert.doesNotMatch(c.elements.summary.innerHTML, /Best option/);
});

test('calculator safely labels model names containing ordinary punctuation in HTML and CSV', async () => {
  const c = mount({ ...prices, openai: [{ model: 'Model "Alpha & Beta"', input: 2, output: 4 }] });
  assert.match(c.elements.resultsBody.innerHTML, /Model &quot;Alpha &amp; Beta&quot;/);
  c.elements.exportEstimate.click();
  assert.match(await c.downloads[0].blob.text(), /"Model ""Alpha & Beta"""/);
});

test('calculator and CSV keep independently sourced rates labeled in a mixed response', async () => {
  const c = mount();
  assert.match(c.elements.pricingCoverage.textContent, /Embedded snapshot/);
  assert.equal(c.replacePricing({
    ...prices,
    providerStatus: { openai: { source: 'provider_table' }, anthropic: { source: 'baseline' } },
  }), true);
  assert.match(c.elements.pricingCoverage.textContent, /Provider table: OpenAI/);
  assert.match(c.elements.pricingCoverage.textContent, /Baseline fallback: Anthropic/);
  c.elements.exportEstimate.click();
  const csv = await c.downloads.at(-1).blob.text();
  assert.match(csv, /"provider_rate_source"/);
  assert.match(csv, /"OpenAI"[^\r\n]+"provider table"/);
  assert.match(csv, /"Anthropic"[^\r\n]+"baseline fallback"/);
});

test('Claude 5.6 estimates use exact rates and label verified fallback date only on the fallback', async () => {
  const pricing = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
  const c = mount(pricing);
  c.input({ inputTokens: 10000, outputTokens: 4000, requestsPerDay: 1000 });
  c.flush();
  assert.match(c.elements.resultsBody.innerHTML, /Claude Opus 5\.6[\s\S]*?\$120\.00/);
  assert.match(c.elements.resultsBody.innerHTML, /Claude Sonnet 5\.6[\s\S]*?\$60\.00/);
  c.elements.exportEstimate.click();
  const csv = await c.downloads.at(-1).blob.text();
  assert.match(csv, /row_verified_on/);
  assert.match(csv, /"Claude Opus 5\.6"[^\n]*"embedded snapshot","2026-12-31","standard"/);
  assert.match(csv, /excludes separate cache storage charges, unsupported long-context rates/);
});

const officialRates = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const luna = officialRates.openai.find(m => m.id === 'gpt-6-luna');
function csvFields(line) {
  return [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(m => m[1].replace(/""/g, '"'));
}
async function records(c) {
  c.flush();
  c.elements.exportEstimate.click();
  const csv = await c.downloads.at(-1).blob.text();
  const [header, ...lines] = csv.trim().split('\r\n');
  const keys = csvFields(header);
  return lines.map(line => Object.fromEntries(csvFields(line).map((v,i) => [keys[i],v])));
}
async function lunaRow(values, model = luna) {
  const c = mount({ ...prices, openai: [model] });
  c.input(values);
  c.flush();
  c.elements.exportEstimate.click();
  const csv = await c.downloads.at(-1).blob.text();
  const [header, ...lines] = csv.trim().split('\r\n');
  const keys = csvFields(header);
  const line = lines.find(s => s.startsWith('"GPT-6 Luna"'));
  const record = Object.fromEntries(csvFields(line).map((v,i) => [keys[i],v]));
  return { c, csv, line, record };
}

test('OpenAI Short/Long boundary uses all input tokens but not output to select the tier', async () => {
  for (const [input, tier, expected] of [[272000, 'short', 966], [272001, 'long', 1857.006]]) {
    const { c, record, line } = await lunaRow({ inputTokens: input, outputTokens: 10000, requestsPerDay: 1000, cacheHitRate: 0 });
    assert.match(c.elements.resultsBody.innerHTML, new RegExp(tier === 'short' ? 'Short context rates' : 'Long context rates'));
    assert.ok(Math.abs(Number(record.monthly_usd) - expected) < 1e-8, line);
    assert.equal(record.input_usd_per_million, tier === 'short' ? '0.1' : '0.2');
    assert.equal(record.output_usd_per_million, tier === 'short' ? '0.5' : '0.75');
    assert.equal(record.pricing_tier, tier);
    assert.equal(record.short_context_input_limit, '272000');
    assert.equal(record.estimate_status, 'estimated');
  }
});

test('300k billed input tokens use Long rates across the entire request, including cached tokens', async () => {
  for (const [cacheHitRate, monthly] of [[0, 2025], [50, 1215], [100, 405]]) {
    const { c, record, line } = await lunaRow({ inputTokens: 300000, outputTokens: 10000, requestsPerDay: 1000, cacheHitRate });
    assert.ok(Math.abs(Number(record.monthly_usd) - monthly) < 1e-8, line);
    assert.equal(record.cache_read_usd_per_million, '0.02');
    assert.match(c.elements.resultsBody.innerHTML, new RegExp('\\$' + monthly));
  }
});

test('unknown Long and documented model-limit violations appear unpriced, never in the ranking or as zero', async () => {
  const { longContext, ...legacyModel } = luna;
  const { c, record, line } = await lunaRow({ inputTokens: 300000, outputTokens: 10000, requestsPerDay: 1000 }, legacyModel);
  assert.match(c.elements.resultsBody.innerHTML, /Long rate unavailable/);
  assert.match(c.elements.summary.innerHTML, /1 model\(s\) not priced/);
  assert.doesNotMatch(c.elements.summary.innerHTML, /GPT-6 Luna/);
  assert.equal(record.monthly_usd, '');
  assert.equal(record.estimate_status, 'Long rate unavailable');
  for (const values of [{ inputTokens: 923000, outputTokens: 0 }, { inputTokens: 10000, outputTokens: 128001 }]) {
    const over = await lunaRow(values);
    assert.match(over.c.elements.resultsBody.innerHTML, /Workload exceeds documented model limits/);
    assert.equal(over.record.monthly_usd, '');
  }
  const only = mount({ updated: prices.updated, openai: [legacyModel] });
  only.input({ inputTokens: 300000 }); only.flush();
  assert.match(only.elements.summary.textContent, /No model can be priced/);
  assert.equal(only.elements.exportEstimate.disabled, true);
});

test('a same-date legacy API response cannot erase verified Long fallback pricing', async () => {
  const c = mount(officialRates);
  const old = { ...officialRates, openai: [{ id: luna.id, model: luna.model, input: 0.1, output: 0.5, cacheRead: 0.01 }] };
  assert.equal(c.replacePricing(old), true);
  c.input({ inputTokens: 300000, outputTokens: 10000, requestsPerDay: 1000 });
  c.flush();
  assert.match(c.elements.resultsBody.innerHTML, /GPT-6 Luna[\s\S]*?Long context rates[\s\S]*?\$2025/);
  c.elements.exportEstimate.click();
  assert.match(await c.downloads[0].blob.text(), /"GPT-6 Luna"[^\r\n]*"embedded snapshot","2026-12-31","long"/);
});

const opus = officialRates.anthropic.find(m => m.id === 'opus-5-6');
const sonnet = officialRates.anthropic.find(m => m.id === 'sonnet-5-6');

test('Claude 5.6 write tokens use 5m or 1h rates in place of uncached input, including mixed TTLs', async () => {
  for (const [shortWrite, extendedWrite, expected] of [[10, 0, 2040], [0, 10, 2940], [5, 5, 2490]]) {
    const c = mount({updated: prices.updated, anthropic: [opus]});
    c.input({inputTokens:100000, outputTokens:0, requestsPerDay:1000, cacheHitRate:90, cacheWriteShortRate:shortWrite, cacheWriteExtendedRate:extendedWrite});
    const [r] = await records(c);
    assert.ok(Math.abs(Number(r.monthly_usd) - expected) < 1e-8);
    assert.equal(r.cache_write_short_ttl, '5m');
    assert.equal(r.cache_write_extended_ttl, '1h');
    assert.equal(r.cache_write_short_usd_per_million, '5');
    assert.equal(r.cache_write_extended_usd_per_million, '8');
    assert.equal(r.uncached_input_tokens_per_request, '0');
    assert.equal(r.cache_read_tokens_per_request, '90000');
    assert.equal(r.cache_write_short_tokens_per_request, String(shortWrite*1000));
    assert.equal(r.cache_write_extended_tokens_per_request, String(extendedWrite*1000));
    assert.match(c.elements.cacheTokenSplit.textContent,/90,000 cached read/);
  }
  const both = mount({updated: prices.updated, anthropic:[opus,sonnet]});
  both.input({inputTokens:100000, outputTokens:4000, requestsPerDay:1000, cacheHitRate:50, cacheWriteShortRate:20, cacheWriteExtendedRate:30});
  const rows = await records(both);
  assert.ok(Math.abs(Number(rows.find(r=>r.model===opus.model).monthly_usd)-12900)<1e-8);
  assert.ok(Math.abs(Number(rows.find(r=>r.model===sonnet.model).monthly_usd)-6450)<1e-8);
});

test('OpenAI mixed TTL writes and reads select Long using all 300k input, not uncached tokens', async () => {
  const values = {inputTokens:300000, outputTokens:10000, requestsPerDay:1000, cacheHitRate:30, cacheWriteShortRate:20, cacheWriteExtendedRate:10};
  const {record} = await lunaRow(values);
  assert.ok(Math.abs(Number(record.monthly_usd)-1899)<1e-8,JSON.stringify(record));
  assert.equal(record.pricing_tier,'long');
  assert.equal(record.cache_write_short_ttl,'30m');
  assert.equal(record.cache_write_extended_ttl,'12h');
  assert.equal(record.cache_write_short_usd_per_million,'0.25');
  assert.equal(record.cache_write_extended_usd_per_million,'0.5');
  for(const [input,tier,total] of [[272000,'short',1170],[272001,'long',2265.0075]]) {
    const {record:r}=await lunaRow({inputTokens:input, outputTokens:10000, requestsPerDay:1000, cacheWriteShortRate:100});
    assert.equal(r.pricing_tier,tier);
    assert.ok(Math.abs(Number(r.monthly_usd)-total)<1e-8,JSON.stringify(r));
  }
});

test('fractional shares reproduce OpenAI official 12k-input example and rounding partitions every input token', async () => {
  const model = {id:'sample',model:'Pricing example',input:1,output:1,cacheRead:.1,cacheWrite30m:1.25,cacheWrite12h:2.5};
  const c=mount({updated:prices.updated,openai:[model]});
  c.input({inputTokens:12000,outputTokens:0,requestsPerDay:1,cacheHitRate:100/3,cacheWriteShortRate:25,cacheWriteExtendedRate:100/3});
  const [r]=await records(c);
  assert.equal(r.uncached_input_tokens_per_request,'1000');
  assert.equal(r.cache_read_tokens_per_request,'4000');
  assert.equal(r.cache_write_short_tokens_per_request,'3000');
  assert.equal(r.cache_write_extended_tokens_per_request,'4000');
  assert.ok(Math.abs(Number(r.daily_usd)-.01515)<1e-12);
  for (const input of [1,2,7,103,100001]) {
    const ctl=mount({updated:prices.updated,openai:[model]});
    ctl.input({inputTokens:input,cacheHitRate:33.3,cacheWriteShortRate:33.3,cacheWriteExtendedRate:33.4});
    const [row]=await records(ctl);
    const total=['uncached_input_tokens_per_request','cache_read_tokens_per_request','cache_write_short_tokens_per_request','cache_write_extended_tokens_per_request'].map(f=>Number(row[f])).reduce((a,b)=>a+b,0);
    assert.equal(total,input);
  }
});

test('unsupported writes, missing explicit reads and missing Long write fields stay unpriced, never free', async () => {
  const google=officialRates.google.find(m=>m.id==='gemini-3-8-flash');
  const badLong={...luna,longContext:{...luna.longContext,cacheWrite30m:undefined}};
  const legacy={model:'Legacy OpenAI cache',input:.1,output:.5,cacheRead:.01,cacheWrite5m:.125};
  const c=mount({updated:prices.updated,anthropic:[opus],openai:[badLong,legacy],google:[google],deepseek:[{model:'Unknown reads',input:1,output:2}]});
  c.input({inputTokens:300000,outputTokens:1000,cacheHitRate:10,cacheWriteShortRate:10});
  const rows=await records(c);
  assert.equal(rows.find(r=>r.model==='GPT-6 Luna').estimate_status,'Cache-write rate unavailable (30m)');
  assert.equal(rows.find(r=>r.model===google.model).estimate_status,'Short-lived cache writes not priced for this provider');
  assert.equal(rows.find(r=>r.model==='Unknown reads').estimate_status,'Cached-read rate unavailable');
  assert.equal(rows.find(r=>r.model==='GPT-6 Luna').cache_write_short_usd_per_million,'');
  assert.equal(rows.find(r=>r.model==='GPT-6 Luna').monthly_usd,'');
  assert.match(c.elements.summary.innerHTML,/4 model\(s\) not priced/);
  const old=mount({updated:prices.updated,anthropic:[opus],openai:[legacy]});
  old.input({inputTokens:100000,cacheWriteShortRate:20});
  const legacyRow=(await records(old)).find(r=>r.model===legacy.model);
  assert.equal(legacyRow.estimate_status,'Cache-write rate unavailable (30m)');
  assert.equal(legacyRow.monthly_usd,'');
});

test('over-allocated or invalid shares clear prices and invalidate download; write-only premium is not savings', async () => {
  const c=mount({updated:prices.updated,anthropic:[opus]});
  c.input({inputTokens:100000,outputTokens:0,requestsPerDay:1000,cacheWriteShortRate:100});
  let [r]=await records(c);
  assert.ok(Math.abs(Number(r.monthly_usd)-15000)<1e-8);
  assert.match(c.elements.summary.innerHTML,/Net additional cost: \$3000.00/);
  for (const values of [{cacheHitRate:1},{cacheWriteShortRate:-1},{cacheWriteShortRate:101},{cacheWriteShortRate:''}]) {
    c.input(values);c.flush();
    assert.equal(c.elements.resultsBody.innerHTML,'');
    assert.equal(c.elements.exportEstimate.disabled,true);
    assert.match(c.elements.cacheTokenSplit.textContent,/unavailable/);
  }
  c.input({cacheHitRate:0,cacheWriteShortRate:0,cacheWriteExtendedRate:0});
  c.flush();
  assert.equal(c.elements.exportEstimate.disabled,false);
  assert.match(c.elements.summary.innerHTML,/No net cache-cost difference/);
});

function closeCost(value, expected) {
  assert.ok(Math.abs(Number(value)-expected)<1e-8, `expected ${expected}, got ${value}`);
}
async function serviceRow(provider, model, mode, workload, stamp) {
  const c = mount({updated:officialRates.updated,[provider]:[model]}, stamp);
  c.input(workload); c.mode(mode);
  const [row] = await records(c);
  return {c,row};
}
const mixedLuna = {inputTokens:300000,outputTokens:10000,requestsPerDay:1000,cacheHitRate:30,cacheWriteShortRate:20,cacheWriteExtendedRate:10};
test('OpenAI service rates price all four input categories at Long rates and compare against same dated Standard', async () => {
  for (const [mode,expected,write,extended] of [['batch',949.5,.125,.25],['flex',949.5,.125,.25],['fast',3798,.5,1]]) {
    const {c,row} = await serviceRow('openai',luna,mode,mixedLuna);
    closeCost(row.monthly_usd,expected); closeCost(row.reference_standard_monthly_usd,1899);
    closeCost(row.monthly_change_vs_reference_standard_usd,expected-1899);
    assert.equal(row.pricing_tier,'long'); assert.equal(row.cache_write_short_usd_per_million,String(write));
    assert.equal(row.cache_write_extended_usd_per_million,String(extended)); assert.equal(row.service_mode,mode);
    assert.equal(row.pricing_source,'service-mode snapshot'); assert.equal(row.pricing_snapshot_date,'2026-12-31');
    assert.match(row.rate_source_url,/developers.openai.com/);
    assert.match(c.elements.resultsBody.innerHTML,/vs dated Standard/);
  }
  for(const [input,tier,total] of [[272000,'short',585],[272001,'long',1132.50375]]) {
    const {row}=await serviceRow('openai',luna,'batch',{inputTokens:input,outputTokens:10000,requestsPerDay:1000,cacheWriteShortRate:100});
    assert.equal(row.pricing_tier,tier); closeCost(row.monthly_usd,total);
  }
});
test('xAI Batch is 20% off, includes cached tokens at the inclusive 200k tier and Priority costs twice Standard', async () => {
  const grok=officialRates.xai.find(m=>m.id==='grok-4-7');
  for(const [input,mode,tier,total,reference] of [[199999,'batch','short',7439.952,9299.94],[200000,'batch','long',14880,18600],[200000,'priority','long',37200,18600]]) {
    const {row}=await serviceRow('xai',grok,mode,{inputTokens:input,outputTokens:10000,requestsPerDay:1000,cacheHitRate:50});
    assert.equal(row.pricing_tier,tier); closeCost(row.monthly_usd,total); closeCost(row.reference_standard_monthly_usd,reference);
  }
});
test('Anthropic batch combines documented cache-write and read discounts; Fast eligibility is model-specific', async () => {
  for(const [short,extended,expected] of [[10,0,1020],[0,10,1470]]) {
    const {row}=await serviceRow('anthropic',opus,'batch',{inputTokens:100000,outputTokens:0,requestsPerDay:1000,cacheHitRate:90,cacheWriteShortRate:short,cacheWriteExtendedRate:extended});
    closeCost(row.monthly_usd,expected); closeCost(row.reference_standard_monthly_usd,expected*2);
  }
  const opus55=officialRates.anthropic.find(m=>m.id==='opus-5-5');
  const c=mount({updated:officialRates.updated,anthropic:[opus,opus55]});
  c.input({inputTokens:100000,outputTokens:0,requestsPerDay:1000,cacheHitRate:90,cacheWriteShortRate:10});c.mode('fast');
  const rows=await records(c), fast=rows.find(r=>r.model===opus55.model), unavailable=rows.find(r=>r.model===opus.model);
  closeCost(fast.monthly_usd,Number(fast.reference_standard_monthly_usd)*2);
  assert.equal(unavailable.monthly_usd,''); assert.match(unavailable.estimate_status,/Fast rate unavailable/);
});
test('Google actual Batch, Flex and Priority rates change at January boundary; cached-read prices are not universally discounted', async () => {
  const flash=officialRates.google.find(m=>m.id==='gemini-3-8-flash');
  const workload={inputTokens:100000,outputTokens:10000,requestsPerDay:1000,cacheHitRate:50};
  for(const [mode,oldCost,newCost] of [['batch',1181.25,2362.5],['flex',1181.25,2362.5],['priority',4252.5,8505]]) {
    for(const [stamp,expected,ref] of [['2026-12-31T23:59:59Z',oldCost,2362.5],['2027-01-01T00:00:00Z',newCost,4725]]) {
      const {row}=await serviceRow('google',flash,mode,workload,stamp);
      closeCost(row.monthly_usd,expected); closeCost(row.reference_standard_monthly_usd,ref);
      assert.equal(row.scheduled_rate_effective_from,stamp.startsWith('2027') ? '2027-01-01' : '');
    }
  }
  const lite=officialRates.google.find(m=>m.id==='gemini-3-5-flash-lite');
  for(const [mode,cost] of [['batch',45],['flex',60]]) {
    const {row}=await serviceRow('google',lite,mode,{inputTokens:100000,outputTokens:0,requestsPerDay:1000,cacheHitRate:100});
    closeCost(row.monthly_usd,cost);closeCost(row.reference_standard_monthly_usd,90);
  }
});
test('unsupported combinations remain unpriced with no fallback; switching to Standard restores current feed and coverage',async()=>{
  const astra=officialRates.openai.find(m=>m.id==='gpt-6-3-astra');
  const changed={...luna,input:.11,longContext:{...luna.longContext,input:.21}};
  const c=mount({updated:officialRates.updated,openai:[changed,astra],deepseek:[{model:'DeepSeek sample',id:'deepseek-sample',input:1,output:2}]});
  c.input(mixedLuna); c.mode('flex');
  const rows=await records(c),priced=rows.find(r=>r.model==='GPT-6 Luna');
  closeCost(priced.monthly_usd,949.5);closeCost(priced.reference_standard_monthly_usd,1899);
  for(const model of ['GPT-6.3 Astra','DeepSeek sample']) {
    const row=rows.find(r=>r.model===model); assert.equal(row.monthly_usd,'');
    assert.match(row.estimate_status,/Flex rate unavailable/);
  }
  assert.match(c.elements.pricingCoverage.textContent,/same-snapshot Standard/);
  c.mode('standard');
  const std=(await records(c)).find(r=>r.model==='GPT-6 Luna');
  assert.equal(std.input_usd_per_million,'0.21');assert.equal(std.reference_standard_monthly_usd,'');
  assert.doesNotMatch(c.elements.pricingCoverage.textContent,/same-snapshot Standard/);
  c.mode('unsupported');c.flush();
  assert.equal(c.elements.exportEstimate.disabled,true);assert.match(c.elements.summary.textContent,/Choose a supported processing mode/);
});

test('pricing attempt receipts distinguish cache Age, unknown Age, fallback failure, and service snapshot',async()=>{
  const c=mount(officialRates);
  const stamp='2026-12-31T12:00:00.000Z';
  const live={...officialRates,providerStatus:{
    openai:{source:'provider_table',checkedAt:stamp,upstreamAgeSeconds:21590},
    anthropic:{source:'baseline',checkedAt:stamp,upstreamAgeSeconds:null,reason:'upstream_timeout'},
    google:{source:'provider_table',checkedAt:stamp,upstreamAgeSeconds:null},
  }};
  c.replacePricing(live);
  const coverage=c.elements.pricingCoverage.textContent;
  assert.match(coverage,/OpenAI · checked by Worker .* · reported upstream Age 21590s/);
  assert.match(coverage,/Anthropic · checked by Worker .* · reported upstream Age unknown · request timed out/);
  const rows=await records(c);
  const row=rows.find(r=>r.model==='GPT-6 Luna');
  assert.equal(row.provider_attempt_checked_at,stamp);assert.equal(row.provider_upstream_reported_age_seconds,'21590');
  const fallback=rows.find(r=>r.model===opus.model);
  assert.equal(fallback.provider_fallback_reason,'request timed out');assert.equal(fallback.row_verified_on,'2026-12-31');
  assert.equal(fallback.provider_upstream_reported_age_seconds,'');
  c.mode('batch');
  const alternate=(await records(c)).find(r=>r.model==='GPT-6 Luna');
  assert.equal(alternate.provider_attempt_checked_at,'');
  assert.equal(alternate.provider_upstream_reported_age_seconds,'');
});

const haiku55=officialRates.anthropic.find(m=>m.id==='haiku-5-5');
test('Haiku 5.5 prices the entire request across its independently verified 100k boundary, including both cache-write TTLs',async()=>{
  for(const [input,tier,total,read,short,extended] of [[100000,'short',414,.01,.125,.2],[100001,'long',2070.015,.05,.625,1]]) {
    for(const mode of ['standard','batch']){
      const c=mount({updated:officialRates.updated,anthropic:[haiku55]});
      c.input({inputTokens:input,outputTokens:10000,requestsPerDay:1000,cacheHitRate:30,cacheWriteShortRate:20,cacheWriteExtendedRate:10});
      c.mode(mode);
      const [row]=await records(c), factor=mode==='batch'?.5:1;
      // 100k: 40k * .1 + 30k * .01 + 20k * .125 + 10k * .2 + 10k * .5 = $0.0138, 30k monthly requests = $414.
      assert.equal(row.pricing_tier,tier);
      assert.equal(row.short_context_input_limit,'100000');
      closeCost(row.monthly_usd,total*factor);
      closeCost(row.cache_read_usd_per_million,read*factor);
      closeCost(row.cache_write_short_usd_per_million,short*factor);
      closeCost(row.cache_write_extended_usd_per_million,extended*factor);
      assert.match(c.elements.resultsBody.innerHTML,/context rates \((?:≤100k|&gt;100k) input\)/);
      if(mode==='batch')closeCost(row.reference_standard_monthly_usd,total);
    }
  }
});
test('Haiku documented context/output caps and unsupported modes stay unpriced; malformed live block cannot flatten its Long price',async()=>{
  for(const workload of [{inputTokens:900000,outputTokens:100001},{inputTokens:10000,outputTokens:128001}]){
    const c=mount({updated:officialRates.updated,anthropic:[haiku55]});
    c.input(workload);c.flush();
    assert.match(c.elements.resultsBody.innerHTML,/Workload exceeds documented model limits/);assert.equal(c.elements.exportEstimate.disabled,true);
  }
  const c=mount({updated:officialRates.updated,anthropic:[haiku55,opus]});
  c.input({inputTokens:100001,outputTokens:10000,requestsPerDay:1000});
  c.replacePricing({updated:officialRates.updated,anthropic:[{...haiku55,longContext:undefined},opus]});
  const priced=(await records(c)).find(r=>r.model===haiku55.model);
  assert.equal(priced.pricing_tier,'long');assert.equal(priced.input_usd_per_million,'0.5');
  c.mode('fast');c.flush();
  assert.match(c.elements.resultsBody.innerHTML,/Fast rate unavailable for this model/);
});

test('Gemini 4 January 12 policy charges the selected tier input rate before and 1.25x after; Batch remains ordinary input',async()=>{
  const carbon=officialRates.google.find(m=>m.id==='gemini-4-carbon');
  const workload={inputTokens:100000,outputTokens:10000,requestsPerDay:1000,cacheHitRate:50,cacheWriteShortRate:25};
  for(const [stamp,paid] of [['2027-01-11T23:59:59Z',false],['2027-01-12T00:00:00Z',true]]) {
    for(const [mode,base,oldTotal,newTotal] of [['standard',4,12300,13050],['batch',2,6150,6150],['flex',2,6150,6525],['priority',7.2,22140,23490]]) {
      const {row,c}=await serviceRow('google',carbon,mode,workload,stamp);
      closeCost(row.monthly_usd,paid?newTotal:oldTotal);
      closeCost(row.cache_write_short_usd_per_million,paid&&mode!=='batch'?base*1.25:base);
      assert.equal(row.cache_write_policy,mode==='batch'?'batch_implicit_no_surcharge':paid?'paid_implicit_write':'implicit_no_surcharge');
      assert.equal(row.cache_write_policy_effective_from,'2027-01-12');
      assert.match(row.cache_write_policy_source_url,/aistudio.google.com\/docs\/caching/);
      assert.equal(row.cache_write_policy_verified_on,'2026-12-31');
      assert.equal(row.cache_minimum_prompt_tokens,'4096');
      assert.equal(row.cache_write_extended_usd_per_million,'');
      if(mode!=='standard')closeCost(row.reference_standard_monthly_usd,paid?13050:12300);
      assert.match(c.elements.resultsBody.innerHTML,mode==='batch'?/Batch: ordinary input, no write surcharge/:paid?/1.25× input \(paid implicit write\)/:/Ordinary input until Jan 12/);
    }
  }
});
test('Gemini implicit cache write schedule scopes exact model IDs, does not invent extended TTLs, and honors minimum input and no-write workloads',async()=>{
  const ids=officialRates.googleCacheWritePolicy.modelIds;
  assert.deepEqual(ids,['gemini-4-carbon','gemini-4-neon','gemini-helium','gemini-4-hydrogen']);
  for(const id of ids){
    const model=officialRates.google.find(m=>m.id===id);
    const {row}=await serviceRow('google',model,'standard',{inputTokens:100000,outputTokens:0,requestsPerDay:1000,cacheWriteShortRate:100},'2027-01-12T00:00:00Z');
    closeCost(row.monthly_usd,model.input*1.25*3000);
    closeCost(row.cache_read_usd_per_million,model.input*.05);
  }
  const carbon=officialRates.google.find(m=>m.id==='gemini-4-carbon'), old=officialRates.google.find(m=>m.id==='gemini-3-8-flash');
  const c=mount({updated:officialRates.updated,google:[carbon,old]},'2027-01-12T00:00:00Z');
  c.input({inputTokens:4095,cacheWriteShortRate:100});c.flush();
  assert.match(c.elements.resultsBody.innerHTML,/requires at least 4,096 input tokens/);
  c.input({inputTokens:4096});c.flush();
  const rows=await records(c);
  assert.equal(rows.find(r=>r.model===carbon.model).estimate_status,'estimated');
  assert.equal(rows.find(r=>r.model===old.model).estimate_status,'Short-lived cache writes not priced for this provider');
  c.input({cacheWriteShortRate:0,cacheWriteExtendedRate:10});c.flush();
  assert.match(c.elements.resultsBody.innerHTML,/Extended-lived cache writes not priced/);
  c.input({inputTokens:100000,requestsPerDay:1000,cacheWriteExtendedRate:0,cacheHitRate:50});
  const optOut=(await records(c)).find(r=>r.model===carbon.model);
  closeCost(optOut.monthly_usd,6300); // existing reads still priced at .05x; no new write tokens.
});
