import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../src/worker.js';

const baseline = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const headings = ['Name', 'Input', 'Output', '5m writes', '1h writes', 'Hits and refreshes'];
const fields = ['model', 'input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];
const header = names => '<tr>' + names.map(v => '<th><button>' + v + '</button></th>').join('') + '</tr>';
const row = (model, order = fields) => '<tr>' + order.map(field =>
  '<td>' + (field === 'model' ? '<a>' + model.model + '</a><span>Example description</span>' :
    '<div><button>$' + model[field] + '</button><!-- --> <small>/ MTok</small></div>') + '</td>').join('') + '</tr>';
const table = (models = baseline.anthropic, order = fields) => '<table>' +
  header(['Model', 'Base tokens', 'Prompt caching']) +
  header(order.map(key => headings[fields.indexOf(key)])) + models.map(m => row(m, order)).join('') + '</table>';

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
  const tiered = '<tr><td>Claude Haiku 5.5</td><td>$0.10 / MTok for prompts up to 100,000 tokens</td><td>$0.5 / MTok</td><td>$0.125 / MTok</td><td>$0.20 / MTok</td><td>$0.01 / MTok</td></tr>' +
    '<tr><td>$0.50 / MTok for prompts over 100,000 tokens</td><td>$2.50 / MTok</td></tr>';
  const unrelated = '<table>' + header(['Batch']) + row({...baseline.anthropic[0], input: 2, output: 10}) + '</table>';
  for (const body of [table().replace('</table>', tiered + '</table>') + unrelated,
    table(baseline.anthropic, ['model', 'cacheWrite1h', 'cacheRead', 'input', 'cacheWrite5m', 'output'])]) {
    const data = await pricing(body);
    assert.equal(data.providerStatus.anthropic.source, 'provider_table');
    assert.equal(data.updated, '2026-09-23');
    assert.equal(data.providerStatus.openai.source, 'baseline');
    assert.equal(data.anthropic.some(m => m.id === 'haiku-5-5'), false);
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
