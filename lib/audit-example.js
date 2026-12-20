// Fixed, fictional inputs for the public worked example. Amounts are cents.
const baseline = { requests: 100_000, invoice: 120_000 };
const results = {
  optimized: { requests: 80_000, invoice: 70_400, providerPricePercent: 90, qualityHeld: true },
  externalOnly: { requests: 80_000, invoice: 86_400, providerPricePercent: 90, qualityHeld: true },
};

function explain({ requests, invoice, providerPricePercent, qualityHeld }) {
  // Identical fictional workload mix, with a uniform provider price change.
  const atBaselinePrices = Math.round(baseline.invoice * requests / baseline.requests);
  const atCurrentPrices = Math.round(atBaselinePrices * providerPricePercent / 100);
  const eligible = qualityHeld ? Math.max(0, atCurrentPrices - invoice) : 0;
  const fee = Math.round(eligible / 5);
  return {
    requests,
    invoice,
    invoiceDrop: baseline.invoice - invoice,
    volumeEffect: baseline.invoice - atBaselinePrices,
    providerPriceEffect: atBaselinePrices - atCurrentPrices,
    atBaselinePrices,
    atCurrentPrices,
    eligible,
    fee,
    retained: eligible - fee,
  };
}

module.exports = { baseline, results, explain };
