(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const fields = byId('audit-evidence');
  const invoice = byId('audit-invoice');
  const usage = byId('audit-usage');
  const owner = byId('audit-owner');
  const result = byId('audit-next-step');
  const reference = byId('audit-evidence-reference');
  if (![fields, invoice, usage, owner, result, reference].every(Boolean)) return;

  function update() {
    if (!usage.checked) {
      const have = invoice.checked ? 'Your invoice shows total billed spend. ' : '';
      result.textContent = have + 'Start with an itemized usage export that identifies the model and usage. '
        + (owner.checked ? 'Keep your ownership mapping so it can be matched to the usage rows.' : 'An invoice by itself cannot show the split by model, workload, or team.');
      return;
    }
    const model = 'You can start with a model-level usage breakdown. ';
    const reconcile = invoice.checked
      ? 'Match the export and invoice to the same billing period to check the totals. '
      : 'Add an invoice for the same billing period if you want to check the totals against the bill. ';
    const ownership = owner.checked
      ? 'Break down usage by workload or team only where the mapping matches the usage rows.'
      : 'Without matching tags or a mapping, keep workload and team spend unattributed.';
    result.textContent = model + reconcile + ownership;
  }

  update();
  fields.addEventListener('change', update);
  fields.hidden = false;
  reference.open = false;
})();
