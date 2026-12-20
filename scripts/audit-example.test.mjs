import test from 'node:test';
import assert from 'node:assert/strict';
import example from '../lib/audit-example.js';
import renderData from '../src/_data/auditExample.js';

const { results, explain } = example;

test('adjusts the baseline for volume and provider price before applying the fee', () => {
  const x = explain(results.optimized);
  assert.equal(x.volumeEffect, 24_000);
  assert.equal(x.providerPriceEffect, 9_600);
  assert.equal(x.atCurrentPrices, 86_400);
  assert.equal(x.invoiceDrop, x.volumeEffect + x.providerPriceEffect + x.eligible);
  assert.equal(x.eligible, 16_000);
  assert.equal(x.fee, 3_200);
  assert.equal(x.retained, 12_800);
});

test('excludes the apparent savings from lower volume or cheaper provider prices', () => {
  const x = explain(results.externalOnly);
  assert.equal(x.invoiceDrop, 33_600);
  assert.equal(x.eligible, 0);
  assert.equal(x.fee, 0);
  assert.equal(explain({ ...results.optimized, invoice: 95_000 }).fee, 0);
  assert.equal(explain({ ...results.optimized, qualityHeld: false }).fee, 0);
});

test('the published illustration uses the checked amounts and stable formatting', () => {
  const out = renderData();
  assert.equal(out.baseline.requests, '100,000');
  assert.equal(out.baseline.invoice, '$1,200');
  assert.equal(out.optimized.invoice, '$704');
  assert.equal(out.optimized.fee, '$32');
  assert.equal(out.optimized.retained, '$128');
  assert.equal(out.externalOnly.fee, '$0');
});
