import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

function mount(pricing = prices) {
  const elements = Object.fromEntries(Object.entries({
    inputTokens: '100000', outputTokens: '0', requestsPerDay: '1', cacheHitRate: '0',
    resultsBody: '', summary: '', exportEstimate: '', pricingWarning: '', pricingCoverage: '',
  }).map(([id, value]) => [id, { value, innerHTML: '', textContent: '' }]));
  const downloads = [], revoked = [];
  let blob;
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
        ? ['inputTokens', 'outputTokens', 'requestsPerDay', 'cacheHitRate'].map(id => ({
          addEventListener: (event, fn) => { elements[id][event] = fn; },
        })) : [],
    },
    fetch: async () => ({ ok: false }),
    Blob,
    URL: {
      createObjectURL(value) { blob = value; return 'blob:local-export'; },
      revokeObjectURL(value) { revoked.push(value); },
    },
    Date: class extends Date { static now() { return Date.parse('2026-12-31T12:00:00Z'); } },
    setTimeout: fn => { timers.set(++timer, fn); return timer; },
    clearTimeout: id => { timers.delete(id); },
  };
  runInNewContext(script.replace('{{ pricing | dump | safe }}', JSON.stringify(pricing)), context);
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
    assert.match(calculator.elements.summary.textContent, /whole numbers/);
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
  const csv = await c.downloads[0].blob.text();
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
  const csv = await c.downloads[0].blob.text();
  assert.match(csv, /row_verified_on/);
  assert.match(csv, /"Claude Opus 5\.6"[^\n]*"embedded snapshot","2026-12-31","standard"/);
  assert.match(csv, /excludes cache-write premiums, non-OpenAI long-context rates/);
});

const officialRates = JSON.parse(readFileSync(new URL('../src/_data/pricing.json', import.meta.url), 'utf8'));
const luna = officialRates.openai.find(m => m.id === 'gpt-6-luna');
async function lunaRow(values, model = luna) {
  const c = mount({ ...prices, openai: [model] });
  c.input(values);
  c.flush();
  c.elements.exportEstimate.click();
  const csv = await c.downloads[0].blob.text();
  const [header, ...lines] = csv.trim().split('\r\n');
  const keys = header.split(',').map(s => s.slice(1, -1));
  const line = lines.find(s => s.startsWith('"GPT-6 Luna"'));
  const record = Object.fromEntries(line.split(',').map(s => s.slice(1, -1)).map((v,i) => [keys[i],v]));
  // The estimate_limits field has commas; only read rates and results
  // before that field and check the trailing selected tier separately.
  return { c, csv, line, record };
}

test('OpenAI Short/Long boundary uses all input tokens but not output to select the tier', async () => {
  for (const [input, tier, expected] of [[272000, 'short', 966], [272001, 'long', 1857.006]]) {
    const { c, record, line } = await lunaRow({ inputTokens: input, outputTokens: 10000, requestsPerDay: 1000, cacheHitRate: 0 });
    assert.match(c.elements.resultsBody.innerHTML, new RegExp(tier === 'short' ? 'Short context rates' : 'Long context rates'));
    assert.ok(Math.abs(Number(record.monthly_usd) - expected) < 1e-8, line);
    assert.equal(record.input_usd_per_million, tier === 'short' ? '0.1' : '0.2');
    assert.equal(record.output_usd_per_million, tier === 'short' ? '0.5' : '0.75');
    assert.match(line, new RegExp('"' + tier + '","272000","estimated"$'));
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
  assert.match(line, /"long","272000","Long rate unavailable"$/);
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
