/**
 * Live pricing overlay for the LLM API pricing tracker.
 *
 * The table is baked into the page at build time, so it is correct as
 * published. This script asks the Worker (/api/pricing) whether it has
 * anything fresher: known rows are patched in place, and models the Worker
 * discovered that the page does not list yet are appended after that
 * provider's rows. Every failure path — network error, bad JSON, non-numeric
 * value — leaves the baked-in table untouched. A stale-but-verified price
 * beats a live guess.
 */
(function () {
  var rows = document.querySelectorAll('tr[data-model]');
  if (!rows.length) return;

  var PROVIDER_NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', xai: 'xAI', deepseek: 'DeepSeek' };
  var BATCH = { anthropic: '50%', openai: '50%', google: '50%' };
  var FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'context'];


// This is the time the Worker checked the returned document, not a provider
// price publication timestamp. Missing Age never means a fresh origin fetch.
function providerReceipt(status) {
  const validTime = typeof status?.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(status.checkedAt) &&
    Number.isFinite(Date.parse(status.checkedAt)) && new Date(Date.parse(status.checkedAt)).toISOString() === status.checkedAt;
  const checkedAt = validTime ? status.checkedAt : '';
  const age = Number.isSafeInteger(status?.upstreamAgeSeconds) && status.upstreamAgeSeconds >= 0 ? status.upstreamAgeSeconds : null;
  const reasons = { upstream_timeout: 'request timed out', upstream_stale: 'stale upstream cache', upstream_http: 'upstream HTTP error', upstream_unreachable: 'upstream unreachable', validation_rejected: 'validation rejected' };
  const reason = Object.hasOwn(reasons, status?.reason) ? reasons[status.reason] : '';
  const suffix = (checkedAt ? ' · checked by Worker ' + checkedAt + ' · reported upstream Age ' + (age === null ? 'unknown' : age + 's') : '') + (reason ? ' · ' + reason : '');
  return { checkedAt, age, reason, suffix };
}

  function ok(v) { return typeof v === 'number' && isFinite(v) && v >= 0; }
  function fmt(field, v) {
    if (field === 'context') return v >= 1e6 ? +(v / 1e6).toFixed(2) + 'M' : v / 1000 + 'K';
    return '$' + (Math.round(v * 100) === v * 100 ? v.toFixed(2) : String(v));
  }
  function row(id) { return document.querySelector('tr[data-model="' + id + '"]'); }

  // Static Gemini 4 policy cells retain both announced prices and select
  // the appropriate current value for sorting; no live response is needed.
  function renderGeminiWrite(cell, base, next, date) {
    if (!ok(base) || !ok(next) || !date) return;
    var active = utcDate >= date ? next : base;
    cell.setAttribute('data-val', active);
    cell.innerHTML = 'Through Jan 11: ' + fmt('price',base) + '<br>From Jan 12: ' + fmt('price',next) +
      ' (5m min, implicit)<br><small>Current: ' + fmt('price',active) + '</small>';
  }

  // Update the two published Google promo rows even if the API is offline.
  var utcDate = new Date(Date.now()).toISOString().slice(0, 10);
  Array.prototype.forEach.call(rows, function (tr) {
    Array.prototype.forEach.call(tr.querySelectorAll('[data-gemini-write-effective]'), function(cell) {
      var date=cell.getAttribute('data-gemini-write-effective');
      if(date) renderGeminiWrite(cell,Number(cell.getAttribute('data-gemini-write-base')),Number(cell.getAttribute('data-gemini-write-next')),date);
    });
    var date = tr.getAttribute('data-next-effective');
    if (!date || utcDate < date) return;
    Array.prototype.forEach.call(tr.querySelectorAll('[data-next-val]'), function (cell) {
      var field = cell.getAttribute('data-f'), value = Number(cell.getAttribute('data-next-val'));
      if (!ok(value) || value <= 0) return;
      cell.setAttribute('data-val', value);
      cell.textContent = fmt(field, value);
    });
  });

  fetch('/api/pricing')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (!data) return;
      var tierApplied = { openai: false, xai: false, anthropic: false };
      Object.keys(PROVIDER_NAMES).forEach(function (key) {
        if (!Array.isArray(data[key])) return;
        if (key === 'openai' || key === 'xai') {
          var expectedLimit = key === 'openai' ? 272000 : 199999;
          var rateFields = key === 'openai' ? ['input', 'output', 'cacheRead', 'cacheWrite30m', 'cacheWrite12h'] : ['input', 'output', 'cacheRead'];
          var current = Array.prototype.filter.call(document.querySelectorAll('tr[data-model]'), function(r) {
            var p = r.querySelector('.provider-cell');
            return p && p.textContent.trim() === PROVIDER_NAMES[key];
          });
          if (!data[key].every(function(m) { return m && m.shortContextLimit === expectedLimit && (key !== 'xai' || (Number.isSafeInteger(m.context) && m.context >= 200000)) && m.longContext &&
            rateFields.every(function(f) { return ok(m[f]) && ok(m.longContext[f]); }); }) ||
            !current.every(function(r) { return data[key].some(function(m) { return m.id === r.getAttribute('data-model'); }); })) return;
        }
        if (key === 'anthropic' && !data[key].some(function(m) {
          return m && m.id === 'haiku-5-5' && m.shortContextLimit === 100000 && m.context === 1000000 && m.maxOutputTokens === 128000 && m.longContext &&
            ['input','output','cacheRead','cacheWrite5m','cacheWrite1h'].every(function(f) { return ok(m[f]) && ok(m.longContext[f]); });
        })) return;
        if (key in tierApplied) tierApplied[key] = true;
        var last = null;
        data[key].forEach(function (m) {
          if (!m || !m.id || !/^[a-z0-9-]+$/.test(m.id)) return;
          var tr = row(m.id);
          if (!tr) {
            if (!FIELDS.slice(0, 2).every(function (f) { return ok(m[f]); })) return;
            // Insert after the previous model of this provider, or its last baked row.
            var anchor = last || Array.prototype.filter.call(document.querySelectorAll('tr[data-model]'), function (r) {
              var p = r.querySelector('.provider-cell');
              return p && p.textContent.trim() === PROVIDER_NAMES[key];
            }).pop();
            if (!anchor) return;
            tr = document.createElement('tr');
            tr.setAttribute('data-model', m.id);
            var name = document.createElement('td');
            name.textContent = m.model;
            tr.innerHTML = '<td class="provider-cell"><strong>' + PROVIDER_NAMES[key] + '</strong></td>';
            tr.appendChild(name);
            (key === 'openai' ? ['input', 'output', 'cacheRead', 'cacheWrite30m', 'context'] : FIELDS).forEach(function (f) {
              var td = document.createElement('td');
              td.className = (f === 'context' ? 'limit-cell' : 'price-cell') + ' official';
              td.setAttribute('data-f', f);
              td.textContent = '—';
              tr.appendChild(td);
            });
            tr.insertAdjacentHTML('beforeend', '<td>' + (BATCH[key] || '—') + '</td>');
            anchor.parentNode.insertBefore(tr, anchor.nextSibling);
          }
          last = tr;
          tr.querySelectorAll('[data-f]').forEach(function (cell) {
            var f = cell.getAttribute('data-f');
            var v = m[f];
            if (key === 'google' && f === 'cacheWriteShort') {
              // Keep a static known policy when an older API payload omitted
              // the new fields; use exact live base rate only if numeric.
              var policyDate=cell.getAttribute('data-gemini-write-effective');
              var multiplier=Number(cell.getAttribute('data-gemini-write-multiplier'));
              if(policyDate && ok(m.input) && multiplier >= 1) renderGeminiWrite(cell,m.input,m.input*multiplier,policyDate);
              return;
            }
            var haiku = key === 'anthropic' && m.id === 'haiku-5-5';
            if ((haiku && f !== 'context') || (key === 'openai' && f !== 'context') || (key === 'xai' && ['input', 'output', 'cacheRead'].indexOf(f) !== -1)) {
              if (!ok(v) || !ok(m.longContext[f])) return;
              cell.setAttribute('data-val', v);
              var shortWrite = haiku && f === 'cacheWrite5m' ? ' / ' + fmt(f,m.cacheWrite1h) + ' (5m / 1h)' : f === 'cacheWrite30m' ? ' / ' + fmt(f, m.cacheWrite12h) + ' (30m / 12h)' : '';
              var longWrite = haiku && f === 'cacheWrite5m' ? ' / ' + fmt(f,m.longContext.cacheWrite1h) + ' (5m / 1h)' : f === 'cacheWrite30m' ? ' / ' + fmt(f, m.longContext.cacheWrite12h) + ' (30m / 12h)' : '';
              cell.innerHTML = (haiku ? '≤100k: ' : key === 'xai' ? '&lt;200k: ' : '≤272k: ') + fmt(f, v) + shortWrite + (haiku ? '<br>&gt;100k: ' : key === 'xai' ? '<br>≥200k: ' : '<br>&gt;272k: ') + fmt(f, m.longContext[f]) + longWrite;
              return;
            }
            if (!ok(v) || String(v) === cell.getAttribute('data-val')) return;
            cell.setAttribute('data-val', v);
            cell.textContent = fmt(f, v);
          });
        });
      });

      var status = document.getElementById('pricing-source-summary');
      if (status) {
        var summary = Object.keys(PROVIDER_NAMES).map(function (key) {
          if (key in tierApplied && !tierApplied[key]) return PROVIDER_NAMES[key] + ': published tier snapshot';
          var entry = data.providerStatus && data.providerStatus[key];
          var source = entry && entry.source;
          return PROVIDER_NAMES[key] + ': ' + (source === 'provider_table' ? 'provider table' : source === 'baseline' ? 'baseline fallback' : 'source unreported') + providerReceipt(entry).suffix;
        });
        status.textContent = summary.join(' · ') + '. Worker checks are not provider publication dates. Unreturned rows remain published snapshots; check the provider before budgeting. Claude 5.6 fallback rows were checked 2026-12-31.';
      }
      if (data.updated) {
        document.querySelectorAll('[data-live-updated]').forEach(function (el) {
          el.textContent = data.updated;
        });
      }
    })
    .catch(function () { /* keep the published table */ });
})();
