import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const fromRepo = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const script = fromRepo('src/assets/audit-readiness.js');

function mount() {
  const fields = { hidden: true, addEventListener(type, cb) {
    assert.equal(type, 'change');
    this.change = cb;
  } };
  const invoice = { checked: false }, usage = { checked: false }, owner = { checked: false };
  const result = {}, reference = { open: true };
  const nodes = {
    'audit-evidence': fields, 'audit-invoice': invoice, 'audit-usage': usage,
    'audit-owner': owner, 'audit-next-step': result, 'audit-evidence-reference': reference,
  };
  const blocked = () => { throw new Error('Checklist must not access the network, storage or analytics'); };
  const context = {
    document: { getElementById: (id) => nodes[id] ?? null },
    fetch: blocked, XMLHttpRequest: blocked, navigator: { sendBeacon: blocked }, gtag: blocked, zaraz: { track: blocked }
  };
  for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(context, key, { get: blocked });
  Object.defineProperty(context.document, 'cookie', { get: blocked, set: blocked });
  runInNewContext(script, context);
  return { fields, invoice, usage, owner, result, reference };
}

test('enhances the checklist with native changes, retains the static fallback, and masks selections', () => {
  const page = fromRepo('src/book.njk');
  assert.match(page, /<fieldset id="audit-evidence" data-clarity-mask="true" hidden>/);
  assert.match(page, /<details id="audit-evidence-reference" open>/);
  assert.match(page, /id="audit-next-step" role="status" aria-atomic="true"/);
  assert.doesNotMatch(page, /<input[^>]*type="(?:file|text|number)"/i);
  const { fields, reference } = mount();
  assert.equal(fields.hidden, false);
  assert.equal(reference.open, false);
});

test('each of the eight evidence combinations distinguishes attribution from reconciliation', () => {
  const { fields, invoice, usage, owner, result } = mount();
  for (const hasInvoice of [false, true]) {
    for (const hasUsage of [false, true]) {
      for (const hasOwner of [false, true]) {
        invoice.checked = hasInvoice; usage.checked = hasUsage; owner.checked = hasOwner;
        fields.change();
        const text = result.textContent;
        if (!hasUsage) {
          assert.match(text, /Start with an itemized usage export/);
          assert.equal(text.includes('Your invoice shows total billed spend'), hasInvoice);
          assert.equal(text.includes('Keep your ownership mapping'), hasOwner);
          assert.doesNotMatch(text, /You can start with a model-level usage breakdown/);
        } else {
          assert.match(text, /You can start with a model-level usage breakdown/);
          assert.equal(text.includes('Match the export and invoice to the same billing period'), hasInvoice);
          assert.equal(text.includes('Add an invoice for the same billing period'), !hasInvoice);
          assert.equal(text.includes('only where the mapping matches'), hasOwner);
          assert.equal(text.includes('keep workload and team spend unattributed'), !hasOwner);
        }
      }
    }
  }
});

test('does nothing if a required element is missing', () => {
  assert.doesNotThrow(() => runInNewContext(script, { document: { getElementById: () => null } }));
});
