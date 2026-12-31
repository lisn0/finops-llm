import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../src/worker.js';

const baseline = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const fields = ['input', 'output', 'cacheRead', 'cacheWrite30m', 'cacheWrite12h'];
const columns = ['Model', ...['Short', 'Long'].flatMap(t => ['input', 'output', 'cached input', '30m write', '12h write'].map(f => t + ' context ' + f))];
const rule = 'For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.';
const row = m => '| ' + [m.model, ...fields.map(f => '$' + m[f]), ...fields.map(f => '$' + m.longContext[f])].join(' | ') + ' |';
const header = '| ' + columns.join(' | ') + ' |\n| ' + columns.map(() => '---').join(' | ') + ' |\n';
const doc = (rows = baseline.openai) => rule + '\n\n### Standard pricing data\n\n' + header + rows.map(row).join('\n') + '\n\n' +
  '### Fast pricing data\n\n' + header + row({...rows[0],input:100,output:1000}) + '\n';

async function pricing(body, status = 200) {
  const prior = globalThis.fetch;
  globalThis.fetch = async url => new Response(String(url).includes('developers.openai.com') ? body : '', {
    status: String(url).includes('developers.openai.com') ? status : 503,
  });
  try {
    const response = await worker.fetch(new Request('https://finopsllm.com/api/pricing'), {});
    assert.equal(response.status, 200);
    return response.json();
  } finally { globalThis.fetch = prior; }
}

test('standard tier preserves exact Short and Long values; excludes Fast and annotated rows', async () => {
  const annotated = row({...baseline.openai[0], model: 'gpt-5.5 (<272K context length)'});
  const data = await pricing(doc().replace('\n\n### Fast', '\n' + annotated + '\n\n### Fast'));
  assert.equal(data.providerStatus.openai.source, 'provider_table');
  assert.equal(data.updated, '2026-09-23');
  assert.equal(data.openai.length, baseline.openai.length);
  for (const expected of baseline.openai) {
    const actual = data.openai.find(m => m.id === expected.id);
    assert.equal(actual.shortContextLimit, 272000);
    assert.equal(actual.cacheWrite5m, undefined);
    for (const f of fields) {
      assert.equal(actual[f], expected[f]);
      assert.equal(actual.longContext[f], expected.longContext[f]);
    }
  }
  assert.equal(data.openai.find(m => m.id === 'gpt-6-luna').maxInputTokens, 922000);
  assert.equal(data.openai.find(m => m.id === 'gpt-5-6-sol').input, 5);
});

test('wrong threshold, ambiguous sections, corrupt tiers, missing rows and Fast-only docs retain baseline', async () => {
  for (const body of [
    doc().replaceAll('272,000','200,000'), doc().replace('including cached input','excluding cached input'),
    doc().replace('### Standard pricing data','### Priority pricing data'),
    doc().replace('Long context output','Long context cache read'),
    doc([...baseline.openai,baseline.openai[0]]),
    doc(baseline.openai.slice(1)),
    doc().replace(row(baseline.openai[0]),row({...baseline.openai[0],longContext:{...baseline.openai[0].longContext,input:0.01}})),
    doc().replace(row(baseline.openai[0]),row({...baseline.openai[0],longContext:{...baseline.openai[0].longContext,output:NaN}})),
    doc() + doc(),
  ]) {
    const data = await pricing(body);
    assert.equal(data.providerStatus.openai.source, 'baseline');
    assert.equal(data.providerStatus.openai.reason, 'validation_rejected');
    assert.deepEqual(data.openai, baseline.openai);
  }
  const offline = await pricing('',503);
  assert.deepEqual(offline.openai,baseline.openai);
  assert.equal(offline.providerStatus.openai.reason,'upstream_http');
  assert.equal(offline.updated,'2026-09-23');
});
