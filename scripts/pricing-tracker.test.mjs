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
  runInNewContext(script, {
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
