import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const template = readFileSync(new URL('../src/tools/llm-cost-calculator.njk', import.meta.url), 'utf8');
const script = template.match(/<script>\s*\/\/ Same source[\s\S]*?<\/script>/)?.[0].replace(/^<script>|<\/script>$/g, '');
assert.ok(script, 'calculator JavaScript found');
const prices = {
  openai: [{ model: 'gpt-test', input: 2, output: 4, cacheRead: 1 }],
  anthropic: [{ model: 'claude-test', input: 4, output: 8, cacheRead: 2 }],
};

function mount(pricing = prices) {
  const elements = Object.fromEntries(Object.entries({
    inputTokens: '1000000', outputTokens: '0', requestsPerDay: '1', cacheHitRate: '0',
    resultsBody: '', summary: '',
  }).map(([id, value]) => [id, { value, innerHTML: '', textContent: '' }]));
  let timer = 0;
  const timers = new Map();
  const context = {
    document: {
      getElementById: id => elements[id],
      querySelectorAll: selector => selector === 'input'
        ? ['inputTokens', 'outputTokens', 'requestsPerDay', 'cacheHitRate'].map(id => ({
          addEventListener: (event, fn) => { elements[id][event] = fn; },
        })) : [],
    },
    fetch: async () => ({ ok: false }),
    setTimeout: fn => { timers.set(++timer, fn); return timer; },
    clearTimeout: id => { timers.delete(id); },
  };
  runInNewContext(script.replace('{{ pricing | dump | safe }}', JSON.stringify(pricing)), context);
  return {
    elements,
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
  assert.match(calculator.elements.resultsBody.innerHTML, /\$30/);
  assert.match(calculator.elements.summary.innerHTML, /\$30\/month/);
  assert.match(calculator.elements.summary.innerHTML, /100% more expensive/);
});

test('zero-priced models show dollar comparisons without a percent change from zero', () => {
  const calculator = mount({ ...prices, openai: [{ model: 'gpt-test', input: 0, output: 0 }] });
  calculator.flush();
  assert.match(calculator.elements.summary.innerHTML, /Spread:<\/strong> \$120\/month/);
  assert.doesNotMatch(calculator.elements.summary.innerHTML, /Infinity|NaN|% more expensive/);
  assert.doesNotMatch(calculator.elements.resultsBody.innerHTML, /\+-\d/);
});

test('missing pricing produces a status message instead of crashing', () => {
  const calculator = mount({});
  calculator.flush();
  assert.equal(calculator.elements.resultsBody.innerHTML, '');
  assert.match(calculator.elements.summary.textContent, /prices are unavailable/);
});
