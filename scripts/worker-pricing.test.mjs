import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../src/worker.js';

const baseline = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const headings = ['Name', 'Input', 'Output', '5m writes', '1h writes', 'Hits and refreshes'];
const fields = ['model', 'input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];
const header = names => '<tr>' + names.map(v => '<th><button>' + v + '</button></th>').join('') + '</tr>';
const row = (model, order = fields, suffix = '') => '<tr>' + order.map(field =>
  '<td>' + (field === 'model' ? '<a>' + model.model + '</a><span>Example description</span>' :
    '<div><button>$' + model[field] + '</button><!-- --> <small>/ MTok</small>' + (field === 'input' ? suffix : '') + '</div>') + '</td>').join('') + '</tr>';
const modelRows = (m, order) => m.id === 'haiku-5-5'
  ? row(m,order,' for prompts up to 100,000 tokens') + row(m.longContext,order.filter(f=>f!=='model'),' for prompts over 100,000 tokens')
  : row(m,order);
const table = (models = baseline.anthropic, order = fields) => '<table>' +
  header(['Model', 'Base tokens', 'Prompt caching']) +
  header(order.map(key => headings[fields.indexOf(key)])) + models.map(m => modelRows(m,order)).join('') + '</table>';

async function pricing(body, status = 200) {
  const prior = globalThis.fetch;
  globalThis.fetch = async url => new Response(String(url).includes('platform.claude.com') ? body : '', {
    status: String(url).includes('platform.claude.com') ? status : 503,
  });
  try {
    const response = await worker.fetch(new Request('https://finopsllm.com/api/pricing'), {});
    assert.equal(response.status, 200);
    return response.json();
  } finally { globalThis.fetch = prior; }
}

test('standard table nested cells and independently labeled columns recover the intended prices', async () => {
  const unrelated = '<table>' + header(['Batch']) + row({...baseline.anthropic[0], input: 2, output: 10}) + '</table>';
  for (const body of [table() + unrelated,
    table(baseline.anthropic, ['model', 'cacheWrite1h', 'cacheRead', 'input', 'cacheWrite5m', 'output'])]) {
    const data = await pricing(body);
    assert.equal(data.providerStatus.anthropic.source, 'provider_table');
    assert.equal(data.updated, '2026-09-23');
    assert.equal(data.providerStatus.openai.source, 'baseline');
    const haiku=data.anthropic.find(m=>m.id==='haiku-5-5');
    assert.equal(haiku.shortContextLimit,100000);assert.equal(haiku.maxOutputTokens,128000);
    assert.deepEqual(haiku.longContext,baseline.anthropic.find(m=>m.id==='haiku-5-5').longContext);
    for (const expected of baseline.anthropic) {
      const actual = data.anthropic.find(m => m.id === expected.id);
      for (const field of fields) assert.equal(actual[field], expected[field], expected.id + ' ' + field);
    }
  }
});

test('missing, corrupt, duplicate, ambiguous or non-standard pricing cannot replace Claude baseline', async () => {
  for (const body of [
    table().replace('Hits and refreshes', 'Unknown column'),
    table().replace('<small>/ MTok</small>', '<small>/ token</small>'),
    table(baseline.anthropic.slice(1)),
    table([...baseline.anthropic, baseline.anthropic[0]]),
    table() + table(),
    table().replace('for prompts over 100,000 tokens','for prompts over 200,000 tokens'),
    table().replace('for prompts up to 100,000 tokens',''),
    table().replace(row(baseline.anthropic.find(m=>m.id==='haiku-5-5').longContext,fields.filter(f=>f!=='model'),' for prompts over 100,000 tokens'),''),
    table().replace('for prompts over 100,000 tokens','for prompts up to 100,000 tokens'),
    table().replace(row(baseline.anthropic.find(m=>m.id==='haiku-5-5').longContext,fields.filter(f=>f!=='model'),' for prompts over 100,000 tokens'), '$&$&'),

    table().replace('$5</button>', '$6</button>'),
    table().replace('$20</button>', '$80</button>'),
  ]) {
    const data = await pricing(body);
    assert.equal(data.providerStatus.anthropic.source, 'baseline');
    assert.equal(data.providerStatus.anthropic.reason, 'validation_rejected');
    assert.deepEqual(data.anthropic.find(m => m.id === 'opus-5-6'), baseline.anthropic[0]);
    assert.deepEqual(data.anthropic.find(m => m.id === 'sonnet-5-6'), baseline.anthropic[1]);
  }
});

test('failed official request retains dated 5.6 fallback without advancing other models', async () => {
  const data = await pricing('', 503);
  assert.equal(data.providerStatus.anthropic.reason, 'upstream_http');
  assert.equal(data.updated, '2026-09-23');
  assert.equal(data.anthropic[0].verifiedOn, '2026-12-31');
  assert.equal(data.anthropic.find(m => m.id === 'fable-5-1').verifiedOn, undefined);
});

const now = '2026-12-31T12:00:00.000Z';
async function withUpstream(handler, date = now) {
  const priorFetch=globalThis.fetch, priorNow=Date.now;
  Date.now=() => Date.parse(date);
  globalThis.fetch=handler;
  try {
    const response=await worker.fetch(new Request('https://finopsllm.com/api/pricing'),{});
    assert.equal(response.status,200);
    return { data:await response.json(), cache:response.headers.get('Cache-Control') };
  } finally { globalThis.fetch=priorFetch; Date.now=priorNow; }
}
const onlyClaude=(headers={},body=table())=>async(url,options)=>{
  assert.deepEqual(options.cf.cacheTtlByStatus,{'200-299':21600,'300-599':-1});
  assert.equal(options.cf.cacheEverything,true);
  assert.ok(options.signal instanceof AbortSignal);
  return String(url).includes('platform.claude.com') ? new Response(body,{headers}) : new Response('',{status:503});
};
test('upstream Age bounds downstream TTL, and exact expiry or explicit stale response retains verified baseline',async()=>{
  for(const [age,cache,source,reason] of [[21590,10,'provider_table',undefined],[21599,1,'provider_table',undefined],[21600,60,'baseline','upstream_stale'],[21601,60,'baseline','upstream_stale']]) {
    const {data,cache:header}=await withUpstream(onlyClaude({Age:String(age)}));
    assert.equal(header,'public, max-age='+cache+', must-revalidate');
    assert.equal(data.generatedAt,now);
    assert.deepEqual(data.providerStatus.anthropic,{source,sourceUrl:'https://platform.claude.com/docs/en/about-claude/pricing',...(reason?{reason}:{}),checkedAt:now,upstreamAgeSeconds:age});
    assert.equal(data.updated,baseline.updated);
    if(reason) assert.deepEqual(data.anthropic.toSorted((a,b)=>a.id.localeCompare(b.id)),baseline.anthropic.toSorted((a,b)=>a.id.localeCompare(b.id)));
  }
  for(const state of ['STALE','UPDATING']) {
    const {data}=await withUpstream(onlyClaude({'CF-Cache-Status':state}));
    assert.equal(data.providerStatus.anthropic.reason,'upstream_stale');
    assert.equal(data.providerStatus.anthropic.upstreamAgeSeconds,null);
  }
});
test('unknown or invalid upstream Age never means origin-fresh; fallback and malformed source retry promptly',async()=>{
  for(const h of [{},{Age:'invalid'},{Age:'-1'},{Age:'1.5'},{Age:'9007199254740993'}]){
    const {data,cache}=await withUpstream(onlyClaude(h));
    assert.equal(data.providerStatus.anthropic.source,'provider_table');
    assert.equal(data.providerStatus.anthropic.upstreamAgeSeconds,null);
    assert.equal(cache,'public, max-age=60, must-revalidate');
    assert.equal(data.providerStatus.xai.reason,'upstream_http');
  }
  const {data,cache}=await withUpstream(onlyClaude({Age:'0'},'broken'));
  assert.equal(cache,'public, max-age=60, must-revalidate');
  assert.equal(data.providerStatus.anthropic.reason,'validation_rejected');
  assert.equal(data.anthropic[0].verifiedOn,'2026-12-31');
});
test('fetch and body deadlines abort only failed providers; the valid sibling remains available',async()=>{
  const aborted=[];
  const started=performance.now();
  const {data,cache}=await withUpstream(async(url,options)=>{
    if(String(url).includes('platform.claude.com')) return new Response(table(),{headers:{Age:'0'}});
    if(String(url).includes('openai') || String(url).includes('grok')) {
      options.signal.addEventListener('abort',()=>aborted.push(url),{once:true});
      // One provider never returns headers, another's body never resolves.
      if(String(url).includes('openai')) return new Promise(()=>{});
      return new Response(new ReadableStream({start(){}}),{headers:{Age:'1'}});
    }
    return new Response('',{status:503});
  });
  assert.ok(performance.now()-started<8000);
  assert.equal(aborted.length,2);
  assert.equal(data.providerStatus.openai.reason,'upstream_timeout');
  assert.equal(data.providerStatus.xai.reason,'upstream_timeout');
  assert.equal(data.providerStatus.anthropic.source,'provider_table');
  assert.deepEqual(data.openai,baseline.openai);
  assert.deepEqual(data.xai,baseline.xai);
  assert.equal(cache,'public, max-age=60, must-revalidate');
});
