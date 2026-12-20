const { baseline, results, explain } = require('../../lib/audit-example.js');

const money = new Intl.NumberFormat('en-US', { currency: 'USD', style: 'currency', maximumFractionDigits: 2, minimumFractionDigits: 0 });
const count = new Intl.NumberFormat('en-US');
const format = (values) => Object.fromEntries(
  Object.entries(values).map(([key, value]) => [key, key === 'requests' ? count.format(value) : money.format(value / 100)])
);
module.exports = () => ({
  baseline: format(baseline),
  optimized: format(explain(results.optimized)),
  externalOnly: format(explain(results.externalOnly)),
});
