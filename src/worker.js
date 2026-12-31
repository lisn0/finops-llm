/**
 * FinOps LLM — static-assets Worker with Markdown for Agents + language routing.
 *
 * Runs in front of the static assets (assets.run_worker_first = true). For
 * normal browser/crawler traffic it transparently proxies to env.ASSETS. When
 * a client negotiates `Accept: text/markdown` (typically an AI agent), it
 * converts the page's <main> HTML to Markdown at the edge.
 *
 * Free-plan equivalent of Cloudflare's paid "Markdown for Agents". Crucially it
 * preserves the AI-training opt-out (Content-Signal: ai-train=no) rather than
 * Cloudflare's native ai-train=yes default.
 *
 * Also performs:
 *   - the www -> apex redirect (Workers static-assets _redirects matches on
 *     path only and cannot see the request hostname);
 *   - Accept-Language routing: humans whose top preference is a translated
 *     language (es/fr/de/ja) are sent to that language mirror, but ONLY for
 *     pages that have a published translation, NEVER for crawlers (hreflang +
 *     indexing depend on stable URLs), and always overridable via the on-page
 *     language switcher (the `lang` cookie).
 */

const APEX = 'finopsllm.com';
const DEFAULT_TITLE = 'FinOps LLM';
const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=no';
const CONTACT_TO = 'hello@finopsllm.com';
const CONTACT_FROM = 'contact@finopsllm.com';
const CONTACT_MAX_BYTES = 8192;
const CONTACT_TOPICS = new Set(['audit', 'telemetry', 'partnership', 'support', 'other']);

// Europe, including transcontinental countries and European territories.
// Country fallback also covers EEA/UK/Swiss traffic if continent is unavailable.
const CONSENT_COUNTRIES = new Set('AD AL AM AT AX AZ BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GE GG GI GR HR HU IE IM IS IT JE KZ LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM TR UA VA XK'.split(' '));

function analyticsPolicy(request) {
	const country = request.cf?.country;
	const continent = request.cf?.continent;
	const knownLocation = typeof country === 'string' && /^[A-Z]{2}$/.test(country) &&
		!['XX', 'T1'].includes(country) && ['AF', 'AN', 'AS', 'EU', 'NA', 'OC', 'SA'].includes(continent);
	return new Response(JSON.stringify({
		requireConsent: !knownLocation || continent === 'EU' || CONSENT_COUNTRIES.has(country),
	}), { headers: {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	} });
}

function contactJson(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
	});
}

function contactResult(request, body, status = 200) {
	const isForm = (request.headers.get('Content-Type') || '').startsWith('application/x-www-form-urlencoded');
	if (isForm && (request.headers.get('Accept') || '').includes('text/html')) {
		if (body.ok) return new Response(null, { status: 303, headers: { Location: '/contact/sent', 'Cache-Control': 'no-store' } });
		const html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Contact unavailable</title><main><h1>We could not send your message</h1><p>Please try again later or book a call.</p><a href="/contact">Return to contact</a></main></html>';
		return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
	}
	return contactJson(body, status);
}

function logContactFailure(request, stage, error) {
	const rawCode = typeof error?.code === 'string' ? error.code : '';
	const code = /^E_[A-Z_]{1,60}$/.test(rawCode) ? rawCode : 'unknown';
	const rawRay = request.headers.get('CF-Ray') || '';
	const ray = /^[a-zA-Z0-9-]{1,80}$/.test(rawRay) ? rawRay : 'unavailable';
	console.error('contact_delivery_failure', { stage, code, ray });
}

function contactField(value, max, multiline = false) {
	return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max &&
		!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) && (multiline || !/[\r\n]/.test(value));
}

function validClientIp(ip) {
	if (!ip || ip.length > 45) return false;
	if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.split('.').every((part) => Number(part) <= 255);
	if (!ip.includes(':') || !/^[0-9a-fA-F:.]+$/.test(ip)) return false;
	try { return Boolean(new URL(`http://[${ip}]/`).hostname); }
	catch { return false; }
}

async function readContactBody(request) {
	if (!request.body) return '';
	const reader = request.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > CONTACT_MAX_BYTES) throw new RangeError('too_large');
			chunks.push(value);
		}
	} finally { reader.releaseLock(); }
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function serveContact(request, env) {
	if (request.method === 'GET') {
		return contactJson({ endpoint: '/api/contact', methods: ['POST'], formats: ['application/json', 'application/x-www-form-urlencoded'], fields: ['name', 'email', 'company', 'topic', 'message'], topics: [...CONTACT_TOPICS], maximumBytes: CONTACT_MAX_BYTES });
	}
	if (request.method !== 'POST') return contactJson({ error: 'method_not_allowed' }, 405);
	const origin = request.headers.get('Origin');
	if (origin !== null && origin !== `https://${APEX}`) return contactResult(request, { error: 'forbidden_origin' }, 403);
	if (!env.EMAIL?.send || !env.CONTACT_LIMIT?.limit) return contactResult(request, { error: 'contact_unavailable' }, 503);
	const ip = request.headers.get('CF-Connecting-IP');
	if (!validClientIp(ip)) return contactResult(request, { error: 'contact_unavailable' }, 503);
	let allowed;
	try { ({ success: allowed } = await env.CONTACT_LIMIT.limit({ key: ip })); }
	catch (error) { logContactFailure(request, 'rate_limit', error); return contactResult(request, { error: 'contact_unavailable' }, 503); }
	if (!allowed) return contactResult(request, { error: 'rate_limited' }, 429);
	const length = Number(request.headers.get('Content-Length'));
	if (Number.isFinite(length) && length > CONTACT_MAX_BYTES) return contactResult(request, { error: 'too_large' }, 413);
	const type = (request.headers.get('Content-Type') || '').split(';', 1)[0].toLowerCase();
	if (type !== 'application/json' && type !== 'application/x-www-form-urlencoded') return contactResult(request, { error: 'unsupported_media_type' }, 415);
	let data;
	try {
		const body = await readContactBody(request);
		data = type === 'application/json' ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
	} catch (error) { return contactResult(request, { error: error instanceof RangeError ? 'too_large' : 'invalid_body' }, error instanceof RangeError ? 413 : 400); }
	if (!data || typeof data !== 'object' || Array.isArray(data)) return contactResult(request, { error: 'invalid_body' }, 400);
	// Honeypot field is intentionally absent from the public schema.
	if (data.website) return contactResult(request, { ok: true });
	if (!contactField(data.name, 120) || !contactField(data.company, 160) || !contactField(data.message, 4000, true) ||
		!contactField(data.email, 254) || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(data.email.trim()) ||
		!CONTACT_TOPICS.has(data.topic)) return contactResult(request, { error: 'invalid_fields' }, 400);
	const name = data.name.trim();
	const email = data.email.trim();
	const company = data.company.trim();
	const message = data.message.trim();
	try {
		await env.EMAIL.send({
			to: CONTACT_TO,
			from: CONTACT_FROM,
			replyTo: email,
			subject: `FinOps LLM contact: ${data.topic}`,
			text: `Name: ${name}\nEmail: ${email}\nCompany: ${company}\nTopic: ${data.topic}\n\n${message}`,
		});
	} catch (error) { logContactFailure(request, 'email', error); return contactResult(request, { error: 'contact_unavailable' }, 503); }
	return contactResult(request, { ok: true });
}

// Languages with a full published translation mirror. Order is not significant.
const LANGS = ['es', 'fr', 'de', 'ja', 'pt'];

// English paths that have a published translation, so a language redirect can
// never land a visitor on a 404. All five mirrors are at parity — every locale
// carries all 22 articles — so this is one list, not per-language sets.
//
// This is the ONLY thing standing between a new untranslated article and a
// redirect into a 404, so it must stay in sync with what exists on disk. Adding
// an English-only article? Leave it out. Verify with:
//   scripts/worker-translated.test.mjs
const TRANSLATED_PATHS = [
	'/',
	'/research',
	'/research/agent-economics',
	'/research/ai-assisted-vulnerability-discovery-security-budget',
	'/research/ai-finops',
	'/research/anomaly-detection',
	'/research/caching-strategies-compared',
	'/research/cheapest-ai-code-generation',
	'/research/coding-plan-comparison',
	'/research/finops-for-llm',
	'/research/gpt-6-2-release-date-pricing',
	'/research/gpt-6-2-sol-routing-test',
	'/research/gpt-5-6-pricing-tier-guide',
	'/research/how-much-does-gpt5-cost',
	'/research/how-to-audit-llm-spend',
	'/research/llm-api-pricing-tracker',
	'/research/llm-chargeback-showback',
	'/research/llm-cost-attribution',
	'/research/llm-cost-calculator',
	'/research/llm-cost-trends-2025-2026',
	'/research/mcp-server-cost-impact',
	'/research/open-source-vs-closed-cost',
	'/research/php-emergency-patch-downtime-cost',
	'/research/openai-cost-attribution',
	'/research/openai-fine-tuning-sunset-economics',
	'/research/reasoning-model-cost-guide',
	'/research/sonnet-5-intro-pricing-deadline',
	'/research/token-budget-implementation-guide',
];
const TRANSLATED = Object.fromEntries(LANGS.map((l) => [l, new Set(TRANSLATED_PATHS)]));

// Locales that publish translated articles and a /research hub but have no
// translated home page. LANGS above is deliberately NOT extended with them: it
// drives the Accept-Language redirect of "/", which must only send visitors to a
// locale that has a real home. /{l}/ has nothing to serve, so it goes to the hub.
const HUB_ONLY_LANGS = ['ar', 'it', 'ko', 'nl', 'pl', 'ru', 'tr', 'id', 'vi', 'zh'];
const HUB_ONLY_RE = new RegExp(`^/(${HUB_ONLY_LANGS.join('|')})(?:/(?:index\\.html)?)?$`);
const HOME_DIR_RE = new RegExp(`^/(${LANGS.join('|')})/?$`);

// Derived from LANGS, never hand-written: a hardcoded (es|fr|de|ja) list silently
// desyncs the moment a locale is added, and the failure is invisible — the new
// locale just never matches.
const LANG_PREFIX_RE = new RegExp(`^/(${[...LANGS, ...HUB_ONLY_LANGS].join('|')})(/|$)`);
const LANG_COOKIE_RE = new RegExp(`(?:^|;\\s*)lang=(en|${LANGS.join('|')})\\b`);
export const __TRANSLATED_PATHS = TRANSLATED_PATHS; // for the sync test

// Map an English path to its translated equivalent: '/' -> '/es/', '/research'
// -> '/fr/research', etc. Mirrors the structure built by the i18n clone script.
function targetFor(lang, path) {
	return path === '/' ? `/${lang}/` : `/${lang}${path}`;
}

// For the requested URL, return the language being served and — when the page
// belongs to a translated cluster — the hreflang alternates for every locale.
// Lets the markdown-for-agents response declare its Content-Language and
// advertise the other-language URLs, so an agent can fetch and cite the version
// matching its user's language. Non-translated pages just report their language.
function langInfo(url) {
	const m = url.pathname.match(LANG_PREFIX_RE);
	const lang = m ? m[1] : 'en';
	// Hub-only locales are outside the TRANSLATED parity table; report the
	// language and stop rather than advertise alternates computed for the five.
	if (HUB_ONLY_LANGS.includes(lang)) return { lang, alternates: [] };
	const base = normalizePath(m ? url.pathname.slice(lang.length + 1) || '/' : url.pathname);
	const langsWithPage = LANGS.filter((l) => TRANSLATED[l].has(base));
	if (!langsWithPage.length) return { lang, alternates: [] };
	const alternates = [{ lang: 'en', href: url.origin + base }];
	for (const l of langsWithPage) alternates.push({ lang: l, href: url.origin + targetFor(l, base) });
	return { lang, alternates };
}

// Crawlers, AI agents, and link unfurlers must always see the URL they asked
// for — never auto-redirect them, or hreflang clusters break.
const BOT_RE = /bot|crawl|spider|slurp|mediapartners|facebookexternalhit|embedly|quora|pinterest|whatsapp|telegram|googlebot|bingbot|duckduckbot|yandex|baidu|applebot|amazonbot|gptbot|claudebot|claude-|oai-searchbot|chatgpt-user|perplexity|mistralai|meta-externalagent|google-extended/i;

/* ------------------------------------------------------------------ */
/* AI crawler logging (GEO analytics)                                  */
/* ------------------------------------------------------------------ */

// AI crawlers self-identify in the User-Agent — they WANT to be found — so
// detection is a lookup table, not bot-scoring. Cloudflare's botScore is for
// catching bots that lie; it costs money and answers a question we don't have.
//
// `kind` is the part that matters commercially:
//   live  — a human asked the assistant something and it fetched this page NOW.
//           The strongest available evidence of an actual citation.
//   search— indexing for the assistant's answer engine (citation-eligible).
//   train — corpus collection for model training. No citation value.
//
// Longest/most specific token first: 'chatgpt-user' must win before any
// substring of it could match something broader.
const AI_CRAWLERS = [
	{ token: 'chatgpt-user', name: 'ChatGPT-User', kind: 'live' },
	{ token: 'oai-searchbot', name: 'OAI-SearchBot', kind: 'search' },
	{ token: 'gptbot', name: 'GPTBot', kind: 'train' },
	{ token: 'claude-searchbot', name: 'Claude-SearchBot', kind: 'search' },
	{ token: 'claude-user', name: 'Claude-User', kind: 'live' },
	{ token: 'claudebot', name: 'ClaudeBot', kind: 'train' },
	{ token: 'perplexity-user', name: 'Perplexity-User', kind: 'live' },
	{ token: 'perplexitybot', name: 'PerplexityBot', kind: 'search' },
	{ token: 'google-extended', name: 'Google-Extended', kind: 'train' },
	{ token: 'bingbot', name: 'Bingbot', kind: 'search' },
	{ token: 'duckassistbot', name: 'DuckAssistBot', kind: 'search' },
	{ token: 'meta-externalagent', name: 'Meta-ExternalAgent', kind: 'train' },
	{ token: 'mistralai-user', name: 'MistralAI-User', kind: 'live' },
	{ token: 'bytespider', name: 'Bytespider', kind: 'train' },
	{ token: 'amazonbot', name: 'Amazonbot', kind: 'search' },
	{ token: 'applebot-extended', name: 'Applebot-Extended', kind: 'train' },
	{ token: 'youbot', name: 'YouBot', kind: 'search' },
	{ token: 'ccbot', name: 'CCBot', kind: 'train' },
	{ token: 'cohere-ai', name: 'Cohere', kind: 'train' },
];

// Recognized AI answer surfaces that send visitors to the site. This records
// observed referral signals; it does not prove a page was cited, since request
// headers and query parameters can be absent or spoofed.
//
// Hostname is matched with a real URL parse and an exact-or-subdomain test,
// never a substring test. `Referer: https://chatgpt.com.evil.net/` must not
// be classified as ChatGPT, and unrelated company/search hosts are excluded.
const AI_REFERRERS = [
	{ host: 'chatgpt.com', name: 'ChatGPT' },
	{ host: 'chat.openai.com', name: 'ChatGPT' },
	{ host: 'perplexity.ai', name: 'Perplexity' },
	{ host: 'claude.ai', name: 'Claude' },
	{ host: 'copilot.microsoft.com', name: 'Copilot' },
	{ host: 'gemini.google.com', name: 'Gemini' },
	{ host: 'chat.mistral.ai', name: 'Mistral' },
	{ host: 'poe.com', name: 'Poe' },
	{ host: 'you.com', name: 'You.com' },
	{ host: 'phind.com', name: 'Phind' },
	{ host: 'chat.deepseek.com', name: 'DeepSeek' },
	{ host: 'grok.com', name: 'Grok' },
	{ host: 'meta.ai', name: 'Meta AI' },
	{ host: 'bard.google.com', name: 'Gemini' }, // pre-Gemini legacy surface
];

// Returns { name } when a recognized AI answer-surface referral signal exists, else null.
// Only the host is ever read, and only the surface name is stored — a
// Referer can carry query strings with real user data, and none of that is
// needed for this coarse attribution.
function matchAiHost(host) {
	return (
		AI_REFERRERS.find((r) => host === r.host || host.endsWith('.' + r.host)) || null
	);
}

// `utm_source` can also arrive as a bare surface label ('chatgpt') rather than
// a hostname, so keep a name index alongside the host table.
const AI_REFERRERS_BY_NAME = new Map(AI_REFERRERS.map((r) => [r.name.toLowerCase(), r]));

export function detectAiReferrer(referer, url) {
	if (referer) {
		try {
			const hit = matchAiHost(new URL(referer).hostname.toLowerCase());
			if (hit) return hit;
		} catch {
			// a malformed Referer is routine, not exceptional — fall through
			// to the query string rather than giving up.
		}
	}

	// The Referer header alone can undercount our largest surface. ChatGPT's
	// free-tier citation links carry ?utm_source=chatgpt.com, and its paid-tier
	// inline links are rel=noreferrer, so the query string is the only signal
	// that survives. UTM is an attribution hint and can be spoofed; host matching
	// keeps unrelated labels from being treated as known AI surfaces.
	const utm = url && url.searchParams && url.searchParams.get('utm_source');
	if (utm) {
		const value = utm.trim().toLowerCase();
		const host = value.includes('.')
			? value.replace(/^https?:\/\//, '').split('/')[0]
			: null;
		const hit = (host && matchAiHost(host)) || AI_REFERRERS_BY_NAME.get(value);
		if (hit) return hit;
	}

	return null;
}

// Referral counterpart to logAiCrawler. A crawler carrying a Referer would
// otherwise be counted twice — once as a hit, once as a visitor — so UA
// detection runs first and wins.
function logAiReferral(request, env, url) {
	if (!env || !env.AI_HITS) return;
	if (detectAiCrawler(request.headers.get('User-Agent'))) return;
	const ref = detectAiReferrer(request.headers.get('Referer'), url);
	if (!ref) return;
	try {
		env.AI_HITS.writeDataPoint({
			blobs: [ref.name, 'referral', url.pathname.slice(0, 200), url.hostname],
			doubles: [1],
			indexes: [ref.name],
		});
	} catch (e) {
		// Swallowed on purpose: analytics must never break the response.
	}
}

// Returns the matching crawler descriptor, or null for humans and non-AI bots.
export function detectAiCrawler(userAgent) {
	const ua = (userAgent || '').toLowerCase();
	if (!ua) return null;
	return AI_CRAWLERS.find((c) => ua.includes(c.token)) || null;
}

// Only page views are worth counting. Crawlers fetch robots.txt, sitemaps and
// assets on nearly every visit, and logging those as "pages" buried the real
// pages: /robots.txt was the single most-recorded path in this dataset, ahead
// of the homepage. Matched on extension, so /research/sitemap-style slugs that
// happen to contain a dot are unaffected.
const ASSET_PATH_RE =
	/\.(?:css|js|mjs|map|json|xml|txt|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|eot|mp4|webm|webmanifest)$/i;
// Dotfile segments are scanner probes, not pages: /.env logged 32 hits and
// /.git/config style paths would too. Anchored to a segment start so an
// ordinary slug like /research/v1.2-guide is unaffected. /.well-known is exempt
// because we serve a real API catalog there worth counting.
const DOTFILE_PATH_RE = /(?:^|\/)\.(?!well-known(?:\/|$))/i;

export function isTrackedPath(pathname) {
	const p = (pathname || '').split(/[?#]/)[0];
	return !ASSET_PATH_RE.test(p) && !DOTFILE_PATH_RE.test(p);
}

// Fire-and-forget write to Workers Analytics Engine. Deliberately never throws:
// a logging fault must not take down page serving. Note AE itself also fails
// SILENTLY on malformed data — `npx wrangler tail` is the only way to see that,
// so detectAiCrawler carries a self-check (scripts/worker-crawlers.test.mjs).
function logAiCrawler(request, env, url) {
	if (!env || !env.AI_HITS) return; // binding absent in local dev — fine.
	const hit = detectAiCrawler(request.headers.get('User-Agent'));
	if (!hit) return;
	if (!isTrackedPath(url.pathname)) return;
	try {
		env.AI_HITS.writeDataPoint({
			// Path is attacker-controlled and unbounded; AE drops the whole data
			// point (silently) past ~5KB, so cap it. Real paths are well under 200.
			blobs: [hit.name, hit.kind, normalizePath(url.pathname).slice(0, 200), url.hostname],
			doubles: [1],
			indexes: [hit.name],
		});
	} catch (e) {
		// Swallowed on purpose: analytics must never break the response.
	}
}


/* ------------------------------------------------------------------ */
/* Live pricing (/api/pricing)                                          */
/* ------------------------------------------------------------------ */

/**
 * Baseline shipped with the build. It is the fallback served when the live
 * fetch fails AND the yardstick every scraped refresh is measured against: a parse that
 * loses a model or moves a price by more than PRICE_DRIFT_MAX is rejected
 * outright rather than published. A wrong price on a pricing tracker is worse
 * than an old one, so the failure mode here is "serve the baseline", never
 * "serve a guess".
 */
const PRICING_BASELINE = {
	updated: '2026-09-23',
	googleCacheWritePolicy: {"modelIds":["gemini-4-carbon","gemini-4-neon","gemini-helium","gemini-4-hydrogen"],"effectiveFrom":"2027-01-12","writeMultiplier":1.25,"readMultiplier":0.05,"minimumPromptTokens":4096,"minimumTtl":"5m","batchExempt":true,"verifiedOn":"2026-12-31","sourceUrl":"https://aistudio.google.com/docs/caching#gemini-4-caching-pricing-changes"},
	source: 'https://platform.claude.com/docs/en/about-claude/pricing',
	anthropic: [
		{ id: 'opus-5-6', model: 'Claude Opus 5.6', input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, context: 1000000, verifiedOn: '2026-12-31' },
		{ id: 'sonnet-5-6', model: 'Claude Sonnet 5.6', input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, context: 1000000, verifiedOn: '2026-12-31' },
		{ id: 'haiku-5-5', model: 'Claude Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2, shortContextLimit: 100000, longContext: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 }, context: 1000000, maxOutputTokens: 128000, verifiedOn: '2026-12-31' },
		{ id: 'fable-5-1', model: 'Claude Fable 5.1', input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20, context: 1000000 },
		{ id: 'opus-5-5', model: 'Claude Opus 5.5', input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, context: 1000000 },
		{ id: 'opus-5', model: 'Claude Opus 5', input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10, context: 1000000 },
		{ id: 'sonnet-5', model: 'Claude Sonnet 5', input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4, context: 1000000 },
		{ id: 'haiku-4-5', model: 'Claude Haiku 4.5', input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2, context: 200000 },
		{ id: 'fable-5', model: 'Claude Fable 5', input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20, context: 1000000 },
		{ id: 'sonnet-4-6', model: 'Claude Sonnet 4.6', input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, context: 1000000 },
	],
	openai: [
		{id: "gpt-6-3-astra", model: "gpt-6.3-astra", input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite30m: 10.0, cacheWrite12h: 20.0, shortContextLimit: 272000, longContext: {input: 16.0, output: 60.0, cacheRead: 0.8, cacheWrite30m: 20.0, cacheWrite12h: 40.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-2-sol", model: "gpt-6.2-sol", input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite30m: 2.5, cacheWrite12h: 5.0, shortContextLimit: 272000, longContext: {input: 4.0, output: 15.0, cacheRead: 0.2, cacheWrite30m: 5.0, cacheWrite12h: 10.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-1-terra", model: "gpt-6.1-terra", input: 1.0, output: 5.0, cacheRead: 0.05, cacheWrite30m: 1.25, cacheWrite12h: 2.5, shortContextLimit: 272000, longContext: {input: 2.0, output: 7.5, cacheRead: 0.1, cacheWrite30m: 2.5, cacheWrite12h: 5.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-luna", model: "gpt-6-luna", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite30m: 0.125, cacheWrite12h: 0.25, shortContextLimit: 272000, longContext: {input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite30m: 0.25, cacheWrite12h: 0.5}, verifiedOn: "2026-12-31", context: 1050000, maxInputTokens: 922000, maxOutputTokens: 128000},
		{id: "gpt-6-2-astra", model: "gpt-6.2-astra", input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite30m: 10.0, cacheWrite12h: 20.0, shortContextLimit: 272000, longContext: {input: 16.0, output: 60.0, cacheRead: 0.8, cacheWrite30m: 20.0, cacheWrite12h: 40.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-astra", model: "gpt-6-astra", input: 10.0, output: 50.0, cacheRead: 1.0, cacheWrite30m: 12.5, cacheWrite12h: 25.0, shortContextLimit: 272000, longContext: {input: 20.0, output: 75.0, cacheRead: 2.0, cacheWrite30m: 25.0, cacheWrite12h: 50.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-1-sol", model: "gpt-6.1-sol", input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite30m: 2.5, cacheWrite12h: 5.0, shortContextLimit: 272000, longContext: {input: 4.0, output: 15.0, cacheRead: 0.2, cacheWrite30m: 5.0, cacheWrite12h: 10.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-6-sol", model: "gpt-6-sol", input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite30m: 2.5, cacheWrite12h: 5.0, shortContextLimit: 272000, longContext: {input: 4.0, output: 15.0, cacheRead: 0.4, cacheWrite30m: 5.0, cacheWrite12h: 10.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-5-6-sol", model: "gpt-5.6-sol", input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite30m: 6.25, cacheWrite12h: 12.5, shortContextLimit: 272000, longContext: {input: 10.0, output: 45.0, cacheRead: 1.0, cacheWrite30m: 12.5, cacheWrite12h: 25.0}, verifiedOn: "2026-12-31", context: 1050000},
		{id: "gpt-5-6-terra", model: "gpt-5.6-terra", input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite30m: 2.5, cacheWrite12h: 5.0, shortContextLimit: 272000, longContext: {input: 4.0, output: 18.0, cacheRead: 0.4, cacheWrite30m: 5.0, cacheWrite12h: 10.0}, verifiedOn: "2026-12-31"},
		{id: "gpt-5-6-luna", model: "gpt-5.6-luna", input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite30m: 0.25, cacheWrite12h: 0.5, shortContextLimit: 272000, longContext: {input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite30m: 0.5, cacheWrite12h: 1.0}, verifiedOn: "2026-12-31"},
	],
	// Standard text prices checked 2026-12-31. The provider publishes date-level
	// promo transitions (no timezone); the feed uses the UTC calendar date.
	google: [
		{ id: 'gemini-4-carbon', model: 'Gemini Carbon', input: 4, output: 20, cacheRead: 0.2, verifiedOn: '2026-12-31' },
		{ id: 'gemini-4-neon', model: 'Gemini Neon', input: 3, output: 15, cacheRead: 0.15, verifiedOn: '2026-12-31' },
		{ id: 'gemini-helium', model: 'Gemini Helium', input: 1.5, output: 7.5, cacheRead: 0.075, verifiedOn: '2026-12-31' },
		{ id: 'gemini-4-hydrogen', model: 'Gemini Hydrogen', input: 1.5, output: 7.5, cacheRead: 0.075, verifiedOn: '2026-12-31' },
		{ id: 'gemini-3-8-flash', model: 'Gemini 3.8 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, verifiedOn: '2026-12-31', nextRates: { effectiveFrom: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15 } },
		{ id: 'gemini-3-6-flash', model: 'Gemini 3.6 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, verifiedOn: '2026-12-31', nextRates: { effectiveFrom: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15 } },
		{ id: 'gemini-3-5-flash-lite', model: 'Gemini 3.5 Flash-Lite', input: 0.3, output: 2.5, cacheRead: 0.03, verifiedOn: '2026-12-31' },
		{ id: 'gemini-3-1-flash-lite', model: 'Gemini 3.1 Flash-Lite', input: 0.25, output: 1.5, cacheRead: 0.025, verifiedOn: '2026-12-31' },
		{ id: 'gemini-3-flash-preview', model: 'Gemini 3 Flash Preview', input: 0.5, output: 3, cacheRead: 0.05, verifiedOn: '2026-12-31' },
		{ id: 'gemini-2-5-flash-lite', model: 'Gemini 2.5 Flash-Lite', input: 0.1, output: 0.4, cacheRead: 0.01, verifiedOn: '2026-12-31' },
	],
	// Public Text API Standard prices (prompt reaches 200k = Long).
	xai: [
		{ id: 'grok-4-7', model: 'grok-4.7', input: 2, output: 6, cacheRead: 0.5, context: 500000, shortContextLimit: 199999, longContext: { input: 4, output: 12, cacheRead: 1.0 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-6', model: 'grok-4.6', input: 2, output: 6, cacheRead: 0.5, context: 500000, shortContextLimit: 199999, longContext: { input: 4, output: 12, cacheRead: 1.0 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-5', model: 'grok-4.5', input: 2, output: 6, cacheRead: 0.3, context: 500000, shortContextLimit: 199999, longContext: { input: 4, output: 12, cacheRead: 0.6 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-3', model: 'grok-4.3', input: 1.25, output: 2.5, cacheRead: 0.2, context: 1000000, shortContextLimit: 199999, longContext: { input: 2.5, output: 5.0, cacheRead: 0.4 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-20-multi-agent-0309', model: 'grok-4.20-multi-agent-0309', input: 1.25, output: 2.5, cacheRead: 0.2, context: 1000000, shortContextLimit: 199999, longContext: { input: 2.5, output: 5.0, cacheRead: 0.4 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-20-0309-reasoning', model: 'grok-4.20-0309-reasoning', input: 1.25, output: 2.5, cacheRead: 0.2, context: 1000000, shortContextLimit: 199999, longContext: { input: 2.5, output: 5.0, cacheRead: 0.4 }, verifiedOn: '2026-12-31' },
		{ id: 'grok-4-20-0309-non-reasoning', model: 'grok-4.20-0309-non-reasoning', input: 1.25, output: 2.5, cacheRead: 0.2, context: 1000000, shortContextLimit: 199999, longContext: { input: 2.5, output: 5.0, cacheRead: 0.4 }, verifiedOn: '2026-12-31' },
	],
	// Peak (list) prices; DeepSeek's off-peak window is half.
	deepseek: [
		{ id: 'deepseek-flash', model: 'deepseek-flash', input: 0.3, output: 1.2, cacheRead: 0.006, context: 1000000 },
		{ id: 'deepseek-v4-pro', model: 'deepseek-v4-pro', input: 1.32, output: 3.96, cacheRead: 0.044, context: 1000000 },
	],
};

/**
 * How to read each provider's published table. Adding a provider is one entry
 * here plus its models in the baseline — no new parsing code. `order` names the
 * numeric fields the provider must supply, including cache rates. Scoped parsers
 * retain separate long-context rates where the source publishes them.
 */
const PRICING_SOURCES = [
	{
		key: 'anthropic',
		url: 'https://platform.claude.com/docs/en/about-claude/pricing',
		order: ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'],
		parseHtml: parseAnthropicTable,
	},
	{
		key: 'openai',
		url: 'https://developers.openai.com/api/docs/pricing.md',
		order: ['input', 'output', 'cacheRead', 'cacheWrite30m', 'cacheWrite12h'],
		parseHtml: parseOpenAIStandard,
	},
	// The three below don't lay prices out as "name, then a row of dollar cells",
	// so each gets a `parse(cells)` over the page's text cells. `order` is then
	// just the fields every model must carry to pass validation.
	{
		key: 'google',
		url: 'https://aistudio.google.com/docs/pricing.md',
		order: ['input', 'cacheRead', 'output'],
		parseHtml: parseGooglePricing,
	},
	{
		key: 'xai',
		url: 'https://docs.grok.com/developers/pricing.md',
		order: ['input', 'cacheRead', 'output'],
		parseHtml: parseXaiStandard,
	},
	{
		key: 'deepseek',
		url: 'https://api-docs.deepseek.com/quick_start/pricing',
		order: ['input', 'cacheRead', 'output'],
		// Column table: "MODEL | deepseek-flash | (1) | deepseek-v4-pro", then under
		// PRICING each line has OFF-PEAK and PEAK pairs, one figure per model.
		// Peak is the list price; off-peak is a discount window.
		parse(cells) {
			const m = cells.indexOf('MODEL'), p = cells.indexOf('PRICING');
			if (m < 0 || p < 0) return [];
			const ids = [];
			for (let i = m + 1; /^(deepseek-[0-9a-z.-]+|\([0-9]\))$/.test(cells[i] || ''); i++) if (cells[i][0] !== '(') ids.push(cells[i]);
			const peak = (label) => {
				const j = cells.findIndex((c, k) => k > p && c.includes(label));
				const k = j < 0 ? -1 : cells.indexOf('PEAK', j);
				return k < 0 ? [] : cells.slice(k + 1, k + 1 + ids.length).map(dollars);
			};
			const [cacheRead, input, output] = ['CACHE HIT', 'CACHE MISS', 'OUTPUT'].map(peak);
			const context = tokens(cells[cells.indexOf('CONTEXT LENGTH') + 1]);
			return ids.map((id, i) => ({ id, model: id, input: input[i], cacheRead: cacheRead[i], output: output[i], context }));
		},
	},
];

// "$0.75 through December 31, 2026." -> 0.75; anything else -> NaN (fails validation).
function dollars(s) {
	const m = String(s).match(/^\$\s*([0-9]+(?:\.[0-9]+)?)/);
	return m ? parseFloat(m[1]) : NaN;
}

// "500k" -> 500000, "1M" -> 1000000; anything else -> undefined.
function tokens(s) {
	const m = String(s).match(/^([0-9]+(?:\.[0-9]+)?)\s*([kKM])$/);
	return m ? Math.round(parseFloat(m[1]) * (m[2] === 'M' ? 1e6 : 1e3)) : undefined;
}

// A real price change is a step, not a leap. Anything outside this band is a
// parser fault far more often than it is a provider repricing 4x overnight.
const PRICE_DRIFT_MAX = 3;

// Bound the whole upstream attempt, including the response body. The Worker
// races the deadline and aborts the fetch rather than letting one provider
// stall the other four. Age is the upstream HTTP cache's reported Age, not
// evidence of when the provider itself last revised prices.
const PRICING_UPSTREAM_TTL_SECONDS = 21600;
const PRICING_DEADLINE_MS = 5000;
const PRICING_RETRY_SECONDS = 60;

async function observeProvider(src) {
	const controller = new AbortController();
	let timeout;
	const result = { source: 'baseline', sourceUrl: src.url, reason: 'upstream_unreachable', upstreamAgeSeconds: null };
	const attempt = async () => {
		const res = await fetch(src.url, {
			headers: { 'User-Agent': 'finopsllm-pricing-bot' },
			cf: { cacheTtlByStatus: { '200-299': PRICING_UPSTREAM_TTL_SECONDS, '300-599': -1 }, cacheEverything: true },
			signal: controller.signal,
		});
		const rawAge = res.headers.get('Age');
		const age = rawAge !== null && /^\d+$/.test(rawAge) && Number.isSafeInteger(Number(rawAge)) ? Number(rawAge) : null;
		const receivedAt = Date.now();
		const ageInfo = { upstreamAgeSeconds: age, receivedAt };
		if (!res.ok) { controller.abort(); return { ...ageInfo, reason: 'upstream_http' }; }
		// Explicit stale-while-revalidate responses cannot be represented as
		// current provider tables, even when they do not carry an Age header.
		const cfStatus = (res.headers.get('CF-Cache-Status') || '').toUpperCase();
		if ((age !== null && age >= PRICING_UPSTREAM_TTL_SECONDS) || ['STALE', 'UPDATING'].includes(cfStatus)) {
			controller.abort();
			return { ...ageInfo, reason: 'upstream_stale' };
		}
		const body = await res.text();
		const parsed = parseProvider(body, src);
		if (!validateProvider(parsed, src)) return { ...ageInfo, reason: 'validation_rejected' };
		const checkedAt = Date.now();
		const elapsed = Math.ceil(Math.max(0, checkedAt - receivedAt) / 1000);
		if (age !== null && age + elapsed >= PRICING_UPSTREAM_TTL_SECONDS) {
			return { ...ageInfo, checkedAt, reason: 'upstream_stale' };
		}
		return { ...ageInfo, parsed, checkedAt };
	};
	try {
		const observed = await Promise.race([
			attempt(),
			new Promise(resolve => {
				timeout = setTimeout(() => {
					resolve({ reason: 'upstream_timeout' });
					controller.abort();
				}, PRICING_DEADLINE_MS);
			}),
		]);
		const checkedAt = observed.checkedAt ?? Date.now();
		const status = {
			...result, checkedAt: new Date(checkedAt).toISOString(),
			upstreamAgeSeconds: observed.upstreamAgeSeconds ?? null,
		};
		if (!observed.parsed) return { status: { ...status, reason: observed.reason }, maxAge: PRICING_RETRY_SECONDS };
		status.source = 'provider_table';
		delete status.reason;
		return {
			status, models: observed.parsed,
			// Don't extend an already-aged upstream response through another
			// full downstream cache period. Unknown Age is not assumed zero.
			expiresAt: observed.upstreamAgeSeconds === null ? checkedAt + PRICING_RETRY_SECONDS * 1000
				: observed.receivedAt + (PRICING_UPSTREAM_TTL_SECONDS - observed.upstreamAgeSeconds) * 1000,
		};
	} catch {
		return { status: { ...result, checkedAt: new Date(Date.now()).toISOString() }, maxAge: PRICING_RETRY_SECONDS };
	} finally {
		clearTimeout(timeout);
	}
}

/** Validate each independent provider and publish a dated attempt receipt. */
async function servePricing() {
	const providerStatus = {};
	const payload = { ...PRICING_BASELINE, providerStatus };
	const observations = await Promise.all(PRICING_SOURCES.map(observeProvider));
	const now = Date.now();
	const date = new Date(now).toISOString().slice(0, 10);
	payload.google = googleFallback(date);
	payload.generatedAt = new Date(now).toISOString();
	let maxAge = Math.min(3600, Math.max(0, Math.floor((Date.parse(date) + 86400000 - now) / 1000)));
	PRICING_SOURCES.forEach((src, index) => {
		const observation = observations[index];
		providerStatus[src.key] = observation.status;
		const googleWrongPeriod = src.key === 'google' && observation.models?.some(model => {
			const base = PRICING_BASELINE.google.find(m => m.id === model.id);
			return base?.nextRates && date >= base.nextRates.effectiveFrom && !model.nextRates &&
				['input', 'output', 'cacheRead'].every(field => model[field] === base[field]);
		});
		if (observation.models && observation.expiresAt > now && !googleWrongPeriod) {
			payload[src.key] = src.key === 'google' ? observation.models.map(model => applyGoogleRateDate(model, date)) : observation.models;
			maxAge = Math.min(maxAge, Math.floor((observation.expiresAt - now) / 1000));
		} else {
			if (observation.models) {
				providerStatus[src.key] = { ...observation.status, source: 'baseline', reason: googleWrongPeriod ? 'validation_rejected' : 'upstream_stale' };
			}
			maxAge = Math.min(maxAge, observation.maxAge ?? PRICING_RETRY_SECONDS);
		}
	});
	payload.google = payload.google.map(model => applyGeminiCacheWritePolicy(model, date));
	return new Response(JSON.stringify(payload), {
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'public, max-age=' + Math.max(0, maxAge) + ', must-revalidate',
			'Access-Control-Allow-Origin': '*',
		},
	});
}

/**
 * True if the parse looks like the real table: enough models to not be a
 * half-broken page, every row internally sane (cache read <= input <= output),
 * and every model we already know priced within PRICE_DRIFT_MAX of baseline.
 * New models are accepted on sanity alone; models the provider delisted drop out.
 */
function validateProvider(models, src) {
	const baseline = PRICING_BASELINE[src.key];
	if (!Array.isArray(models) || models.length < Math.ceil(baseline.length / 2)) return false;
	// Until a deliberate snapshot update accounts for retirement, don't
	// publish a partial Claude model table missing any verified baseline row.
	if (src.key === 'anthropic' && !baseline.every(b => models.some(m => m.id === b.id))) return false;
	if (src.key === 'anthropic') {
		const haiku = models.find(m => m.id === 'haiku-5-5');
		const base = baseline.find(m => m.id === 'haiku-5-5');
		if (!haiku || haiku.shortContextLimit !== 100000 || !haiku.longContext) return false;
		const valid = rates => src.order.every(f => typeof rates[f] === 'number' && Number.isFinite(rates[f]) && rates[f] > 0) &&
			rates.cacheRead <= rates.input && rates.input <= rates.output &&
			Math.abs(rates.cacheWrite5m - rates.input * 1.25) < 1e-8 && Math.abs(rates.cacheWrite1h - rates.input * 2) < 1e-8;
		if (!valid(haiku) || !valid(haiku.longContext) || !src.order.every(f => haiku.longContext[f] >= haiku[f] &&
			haiku.longContext[f] <= base.longContext[f] * PRICE_DRIFT_MAX && haiku.longContext[f] >= base.longContext[f] / PRICE_DRIFT_MAX)) return false;
	}

	if (src.key === 'openai') {
		if (!baseline.every(b => models.some(m => m.id === b.id))) return false;
		const fields = src.order;
		const valid = rates => rates && fields.every(f => typeof rates[f] === 'number' && Number.isFinite(rates[f]) && rates[f] > 0) &&
			rates.cacheRead <= rates.input && rates.input <= rates.output &&
			rates.input <= rates.cacheWrite30m && rates.cacheWrite30m <= rates.cacheWrite12h;
		const near = (row, base) => fields.every(f => row[f] <= base[f] * PRICE_DRIFT_MAX && row[f] >= base[f] / PRICE_DRIFT_MAX);
		return models.every(m => {
			if (m.shortContextLimit !== 272000 || !valid(m) || !valid(m.longContext) ||
				!fields.every(f => m.longContext[f] >= m[f])) return false;
			const b = baseline.find(row => row.id === m.id);
			return !b || (near(m, b) && near(m.longContext, b.longContext));
		});
	}

	if (src.key === 'xai') {
		if (!baseline.every(b => models.some(m => m.id === b.id))) return false;
		const fields = src.order;
		const valid = rates => rates && fields.every(f => typeof rates[f] === 'number' && Number.isFinite(rates[f]) && rates[f] > 0) &&
			rates.cacheRead <= rates.input && rates.input <= rates.output;
		const near = (row, base) => fields.every(f => row[f] <= base[f] * PRICE_DRIFT_MAX && row[f] >= base[f] / PRICE_DRIFT_MAX);
		return models.every(m => {
			if (m.shortContextLimit !== 199999 || !Number.isSafeInteger(m.context) || m.context < 200000 ||
				!valid(m) || !valid(m.longContext) || !fields.every(f => m.longContext[f] >= m[f])) return false;
			const b = baseline.find(row => row.id === m.id);
			return !b || (near(m, b) && near(m.longContext, b.longContext));
		});
	}

	// The verified Google snapshot deliberately excludes unsupported/retired
	// cards. Require its known flat-rate models, not a half-parsed replacement.
	if (src.key === 'google' && !baseline.every(b => models.some(m => m.id === b.id))) return false;
	return models.every((m) => {
		const fields = src.order;
		if (!fields.every((f) => typeof m[f] === 'number' && isFinite(m[f]) && m[f] > 0)) return false;
		if (!(m.cacheRead <= m.input && m.input <= m.output)) return false;
		const base = baseline.find((b) => b.id === m.id);
		return !base || fields.every((f) => m[f] <= base[f] * PRICE_DRIFT_MAX && m[f] >= base[f] / PRICE_DRIFT_MAX);
	});
}

/**
 * OpenAI publishes the authoritative Standard Short/Long table in Markdown.
 * Keep the two tiers distinct and verify the stated threshold; never fall
 * through to Fast/Batch, an annotated legacy row, or a single-rate table.
 * The supported rows are the unannotated GPT flagship text model IDs.
 */
function parseOpenAIStandard(document) {
	if (!/up to 272,000 input tokens, including cached input[.\s]+Above 272,000 input tokens, Long rates apply to all input and output tokens/i.test(document.replace(/\*\*/g, ''))) return [];
	const heading = /^### Standard pricing data\s*$/gm;
	const sections = [...document.matchAll(heading)];
	if (sections.length !== 1) return [];
	const section = document.slice(sections[0].index + sections[0][0].length).trimStart();
	const lines = section.split(/\r?\n/);
	const cells = line => line.trim().slice(1, -1).split('|').map(v => v.trim());
	const fields = ['input', 'output', 'cacheRead', 'cacheWrite30m', 'cacheWrite12h'];
	const headings = ['Model', ...['Short', 'Long'].flatMap(tier => ['input', 'output', 'cached input', '30m write', '12h write'].map(f => tier + ' context ' + f))];
	if (!lines[0]?.startsWith('|') || cells(lines[0]).join('|') !== headings.join('|') ||
		!lines[1]?.startsWith('|') || cells(lines[1]).length !== headings.length ||
		!cells(lines[1]).every(v => /^:?-{3,}:?$/.test(v))) return [];
	const models = [];
	const seen = new Set();
	for (const line of lines.slice(2)) {
		if (!line.startsWith('|')) break;
		const row = cells(line);
		// Skip the explicitly annotated non-flagship entries; their names and
		// tier support need separate review before publication in this feed.
		if (!/^gpt-(?:6(?:\.\d+)?|5\.6)-[a-z]+$/.test(row[0])) continue;
		if (row.length !== headings.length || seen.has(row[0])) return [];
		seen.add(row[0]);
		const prices = row.slice(1).map(v => /^\$\s*[0-9]+(?:\.[0-9]+)?$/.test(v) ? Number(v.replace('$', '').trim()) : NaN);
		if (prices.some(v => !Number.isFinite(v))) return [];
		const rates = offset => Object.fromEntries(fields.map((f, i) => [f, prices[i + offset]]));
		models.push({ id: row[0].replace(/\./g, '-'), model: row[0], ...rates(0), shortContextLimit: 272000, longContext: rates(5) });
	}
	return models;
}

/**
 * The standard Claude model table now has nested labels in price cells,
 * descriptions inside the model cell and a two-row header. Other tables
 * (including Batch and Fast mode) must never be treated as standard rates.
 * Fail closed on ambiguous headers, duplicate IDs, or a malformed supported
 * price cell. Pair only the explicitly supported Haiku 5.5 tiers; unknown tiered models are excluded.
 */
function parseAnthropicTable(html) {
	const cellText = value => value.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim();
	const headerMap = new Map([
		['Name', 'model'], ['Input', 'input'], ['Output', 'output'],
		['5m writes', 'cacheWrite5m'], ['1h writes', 'cacheWrite1h'], ['Hits and refreshes', 'cacheRead'],
	]);
	const candidates = [];
	for (const table of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
		const rows = [...table[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row =>
			[...row[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(cell => cellText(cell[2])));
		if (rows[0]?.join('|') !== 'Model|Base tokens|Prompt caching') continue;
		const order = (rows[1] || []).map(label => headerMap.get(label));
		if (order.length !== headerMap.size || order.some(field => !field) || new Set(order).size !== headerMap.size) continue;
		candidates.push({ rows: rows.slice(2), order });
	}
	if (candidates.length !== 1) return [];
	const { rows, order } = candidates[0];
	const models = [];
	const seen = new Set();
	const modelColumn = order.indexOf('model');
	const priceFields = order.filter(f => f !== 'model');
	function readRates(row, fields, boundary = '') {
		if (row.length !== fields.length) return null;
		const rates = {};
		for (const [i, field] of fields.entries()) {
			const expected = field === 'input' ? boundary : '';
			const price = row[i].match(/^\$\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*MTok(?: (for prompts (?:up to|over) [\d,]+ tokens))?$/);
			if (!price || (price[2] || '') !== expected) return null;
			rates[field] = Number(price[1]);
		}
		if (Math.abs(rates.cacheWrite5m - rates.input * 1.25) > 1e-8 ||
			Math.abs(rates.cacheWrite1h - rates.input * 2) > 1e-8) return null;
		return rates;
	}
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		const nameCell = row[modelColumn] || '';
		const name = nameCell.match(/^Claude [A-Z][a-z]+ [0-9]+(?:\.[0-9]+)?(?![.0-9])/);
		if (!name) continue;
		if (/[\uE000-\uF8FF]/u.test(nameCell)) continue;
		const id = name[0].toLowerCase().replace(/^claude /, '').replace(/[ .]/g, '-');
		// Pair the explicitly labeled short and long rows, never interpret
		// a single cheaper tier as a flat model price or infer a missing tier.
		if (id === 'haiku-5-5') {
			if (seen.has(id) || row.length !== order.length) return [];
			const short = readRates(row.filter((_,i) => i !== modelColumn), priceFields, 'for prompts up to 100,000 tokens');
			const long = readRates(rows[index + 1] || [], priceFields, 'for prompts over 100,000 tokens');
			if (!short || !long || rows[index + 2]?.some(cell => /for prompts over 100,000 tokens/i.test(cell))) return [];
			seen.add(id);
			models.push({ id, model: name[0], ...short, shortContextLimit: 100000, longContext: long });
			index++;
			continue;
		}
		if (row.some(cell => /for prompts (?:up to|over) [\d,]+ tokens/i.test(cell))) continue;
		if (seen.has(id) || row.length !== order.length) return [];
		seen.add(id);
		const rates = readRates(row.filter((_,i) => i !== modelColumn), priceFields);
		if (!rates) return [];
		models.push({ id, model: name[0], ...rates });
	}
	return models;
}

// The displayed price uses the UTC calendar date; Google specifies dates but
// no effective timezone. Keep the documented schedule in the dated fallback
// so a network error on January 1 cannot restore the introductory price.
function utcPricingDate() { return new Date(Date.now()).toISOString().slice(0, 10); }
function applyGoogleRateDate(model, date) {
	const next = model.nextRates;
	return next && date >= next.effectiveFrom
		? { ...model, input: next.input, output: next.output, cacheRead: next.cacheRead }
		: model;
}
function googleFallback(date) { return PRICING_BASELINE.google.map(model => applyGoogleRateDate(model, date)); }
// Gemini 4 implicit cache writes were ordinary input until the announced
// paid-write date. This is the Standard price feed; no Batch surcharge.
function applyGeminiCacheWritePolicy(model, date) {
	const policy = PRICING_BASELINE.googleCacheWritePolicy;
	if (!policy.modelIds.includes(model.id)) return model;
	const paid = date >= policy.effectiveFrom;
	return { ...model,
		cacheWriteShort: paid ? model.input * policy.writeMultiplier : model.input,
		cacheWriteShortNext: model.input * policy.writeMultiplier,
		cacheWriteShortEffectiveFrom: policy.effectiveFrom,
		cacheWriteShortTtl: paid ? '5m minimum (implicit)' : 'implicit (no guaranteed minimum)',
		cacheWritePolicyPhase: paid ? 'paid_implicit_write' : 'implicit_no_surcharge',
	};
}


const GOOGLE_TEXT_NAME = /^Gemini (?:Carbon|Neon|Helium|Hydrogen|[0-9.]+ (?:Pro|Flash|Flash-Lite)(?: Preview)?)$/;
const GOOGLE_PRICE = '\\$([0-9]+(?:\\.[0-9]+)?)';
const GOOGLE_CALENDAR_DATE = '(January|February|March|April|May|June|July|August|September|October|November|December) ([0-9]{1,2}), ([0-9]{4})';
function googleCalendarDate(month, day, year) {
	const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
	const stamp = Date.UTC(Number(year), months.indexOf(month), Number(day));
	const date = new Date(stamp);
	return date.getUTCDate() === Number(day) && date.getUTCMonth() === months.indexOf(month) && date.getUTCFullYear() === Number(year)
		? date.toISOString().slice(0, 10) : null;
}

// Parse only a scalar USD text-token price, or an explicit adjacent-day promo
// transition. Ignore separately labeled audio, storage and implicit-cache
// explanations, never a second unlabeled price or a context-length choice.
function googlePriceCell(cell, field) {
	const text = cell.trim().replace(/\s+/g, ' ');
	const promo = text.match(new RegExp('^' + GOOGLE_PRICE + ' through ' + GOOGLE_CALENDAR_DATE + '\\. ' + GOOGLE_PRICE + ' starting ' + GOOGLE_CALENDAR_DATE + '\\.(.*)$'));
	if (promo) {
		const end = googleCalendarDate(promo[2], promo[3], promo[4]);
		const start = googleCalendarDate(promo[6], promo[7], promo[8]);
		if (!start || !end || Date.parse(start) - Date.parse(end) !== 86400000) return null;
		// Cache storage charges are per token-hour, not read prices. Accept the
		// paired storage-price suffix only when its dates align with the rates.
		const tail = promo[9].trim();
		if (tail) {
			if (field !== 'cacheRead') return null;
			const storage = tail.match(new RegExp('^' + GOOGLE_PRICE + ' / 1,000,000 tokens per hour \\(storage price\\) through ' + GOOGLE_CALENDAR_DATE + '\\. ' + GOOGLE_PRICE + ' / 1,000,000 tokens per hour \\(storage price\\) starting ' + GOOGLE_CALENDAR_DATE + '\\.$'));
			if (!storage || googleCalendarDate(storage[2], storage[3], storage[4]) !== end || googleCalendarDate(storage[6], storage[7], storage[8]) !== start) return null;
		}
		return { old: Number(promo[1]), next: Number(promo[5]), effectiveFrom: start };
	}
	const amount = text.match(new RegExp('^' + GOOGLE_PRICE + '(.*)$'));
	if (!amount) return null;
	let tail = amount[2].trim();
	// An explicit text modality may be followed by a distinct audio price.
	const modality = tail.match(/^\(text \/ image \/ video(?: \/ audio)?\)(.*)$/);
	if (modality) {
		tail = modality[1].trim();
		if (!modality[0].startsWith('(text / image / video / audio)')) {
			tail = tail.replace(new RegExp('^' + GOOGLE_PRICE + ' \\(audio\\)(?: |$)'), '').trim();
		}
	}
	if (field === 'cacheRead') {
		tail = tail.replace(new RegExp('^' + GOOGLE_PRICE + ' / 1,000,000 tokens per hour \\(storage price\\)$'), '');
		if (tail === 'Implicit caching only (explicit caching is not supported).') tail = '';
	}
	if (tail) return null;
	return { old: Number(amount[1]) };
}

/**
 * Google redirected its old documentation route to an app shell. Its public
 * .md document contains model-scoped Standard, Batch, Flex and Priority tables.
 * Do not infer price from adjacent numbers: use the anchored model and paid
 * tier header, the labeled rows, and exclude prompt-length-tiered models.
 */
function parseGooglePricing(markdown) {
	const document = markdown.replace(/\r\n/g, '\n');
	if (!/^# Gemini Developer API pricing$/m.test(document)) return [];
	const models = [];
	const seen = new Set();
	const date = utcPricingDate();
	for (const card of document.matchAll(/^## ([^\n]+?) \{#(gemini-[a-z0-9.-]+)\}\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)) {
		const [, name, rawId, detail] = card;
		if (!GOOGLE_TEXT_NAME.test(name)) continue;
		// The heading anchor and the linked API-model ID must agree.
		if (!detail.includes('[`' + rawId + '`](/docs/models/' + rawId + ')')) return [];
		const id = rawId.replace(/\./g, '-');
		if (seen.has(id)) return [];
		seen.add(id);
		const tables = [...detail.matchAll(/^Standard[ \t]*\n\s*<table>([\s\S]*?)<\/table>/gm)];
		if (tables.length !== 1) return [];
		const rows = [...tables[0][1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(row =>
			[...row[1].matchAll(/<(th|td)>([\s\S]*?)<\/\1>/g)].map(cell => cell[2].trim().replace(/\s+/g, ' ')));
		if (rows[0]?.join('|') !== 'Feature|Free Tier|Paid Tier, per 1M tokens in USD') return [];
		const fields = {};
		for (const row of rows.slice(1)) {
			const field = /^Input price(?: \(text, image, video\))?$/.test(row[0]) ? 'input'
				: row[0] === 'Output price (including thinking tokens)' || row[0] === 'Output price' ? 'output'
				: row[0] === 'Context caching price' ? 'cacheRead' : null;
			if (!field) continue;
			if (row.length !== 3 || fields[field] !== undefined) return [];
			fields[field] = row[2];
		}
		if (Object.keys(fields).length !== 3) return [];
		// A scalar rate cannot correctly represent the >200k tier.
		if (Object.values(fields).some(value => /prompts [<>]=? [\d,]+k (?:tokens)?/i.test(value))) continue;
		const rates = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, googlePriceCell(value, field)]));
		if (Object.values(rates).some(rate => !rate)) return [];
		const dates = Object.values(rates).map(rate => rate.effectiveFrom || null);
		if (new Set(dates).size !== 1) return []; // mixed promo periods
		const model = { id, model: name };
		for (const [field, rate] of Object.entries(rates)) model[field] = rate.old;
		if (dates[0]) {
			model.nextRates = { effectiveFrom: dates[0] };
			for (const [field, rate] of Object.entries(rates)) model.nextRates[field] = rate.next;
		}
		const selected = applyGoogleRateDate(model, date);
		const baseline = PRICING_BASELINE.google.find(m => m.id === id);
		// Validate both published periods, not only the active price: clients
		// may use the schedule while the old rate is still current.
		for (const version of [model, model.nextRates].filter(Boolean)) {
			if (!['input', 'output', 'cacheRead'].every(field => Number.isFinite(version[field]) && version[field] > 0 && (!baseline || (version[field] <= baseline[field] * PRICE_DRIFT_MAX && version[field] >= baseline[field] / PRICE_DRIFT_MAX)))) return [];
			if (!(version.cacheRead <= version.input && version.input <= version.output)) return [];
		}
		// A cached old promo-only document must not undo the separately
		// verified January 1 transition (or apply the post-promo price early).
		if (baseline?.nextRates && !model.nextRates) {
			const wrong = date < baseline.nextRates.effectiveFrom ? baseline.nextRates : baseline;
			if (['input', 'output', 'cacheRead'].every(field => selected[field] === wrong[field])) return [];
		}
		models.push(selected);
	}
	return models;
}

/**
 * The old HTML parser guessed offsets: the current cell at +5 was output,
 * +6 was long input, +7 was long cache read. The validator correctly rejected
 * that shifted triple. The official Markdown text table labels each tier and
 * rate; require the full pair with equal context and the exact boundary rule.
 * Do not read the separate Batch, Priority, regional or Grok Build tables.
 */
function parseXaiStandard(document) {
	const headings = [...document.matchAll(/^### Text API Pricing[ \t]*$/gm)];
	if (headings.length !== 1) return [];
	const section = document.slice(headings[0].index + headings[0][0].length).trimStart().split(/^#{1,3} /m)[0];
	if (!/requests whose prompt reaches the listed token threshold are billed at the higher rate for all tokens in the request/i.test(section)) return [];
	const lines = section.split(/\r?\n/);
	const cells = line => line.trim().slice(1, -1).split('|').map(v => v.trim());
	const columns = ['Model', 'Context', 'Input / 1M tokens', 'Cached input / 1M tokens', 'Output / 1M tokens'];
	if (!lines[0]?.startsWith('|') || cells(lines[0]).join('|') !== columns.join('|') ||
		!lines[1]?.startsWith('|') || cells(lines[1]).length !== columns.length || !cells(lines[1]).every(v => /^:?-{3,}:?$/.test(v))) return [];
	const pairs = new Map();
	for (const line of lines.slice(2)) {
		if (!line.startsWith('|')) break;
		const row = cells(line);
		const model = row[0].match(/^(grok-[0-9][0-9a-z.-]*) \((<|≥) 200k prompt tokens\)$/);
		// Current Text API rows all have documented 200k pairs. A new flat or
		// differently tiered entry needs review instead of guessing its limits.
		if (!model || row.length !== columns.length || !line.trim().endsWith('|')) return [];
		const context = /^[0-9]+(?:\.[0-9]+)?[kM]$/.test(row[1]) ? tokens(row[1]) : undefined;
		if (!Number.isSafeInteger(context) || context < 200000) return [];
		const priceCells = row.slice(2);
		if (!priceCells.every(cell => /^\$[0-9]+(?:\.[0-9]+)?$/.test(cell))) return [];
		const [input, cacheRead, output] = priceCells.map(dollars);
		const pair = pairs.get(model[1]) || { context };
		const tier = model[2] === '<' ? 'short' : 'long';
		if (pair.context !== context || pair[tier]) return [];
		pair[tier] = { input, cacheRead, output };
		pairs.set(model[1], pair);
	}
	const rows = [];
	for (const [model, pair] of pairs) {
		if (!pair.short || !pair.long) return [];
		rows.push({ id: model.replace(/\./g, '-'), model, ...pair.short, context: pair.context,
			shortContextLimit: 199999, longContext: pair.long });
	}
	// Distinct source IDs must not collapse to the same route/UI id.
	if (new Set(rows.map(m => m.id)).size !== rows.length) return [];
	return rows;
}

/**
 * Discover every model the page prices, not just the ones we already know.
 * A model counts only where its name is immediately followed by a full price
 * row — sidebar nav, prose mentions and short tables are skipped. A name
 * immediately followed by "(" is an annotated row ("retired", "limited
 * availability") and the model is left out. Only the first priced row per name
 * is read; both providers list the standard tier before batch/priority. If the
 * page shape changes this returns too little, validateProvider rejects it, and
 * the baseline is served — which is the intended outcome.
 */
function parseProvider(html, src) {
	const text = html.replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ');
	if (src.parseHtml || src.parse) {
		const seen = new Set();
		return (src.parseHtml ? src.parseHtml(html) : src.parse(text.split('\n').map((c) => c.trim()).filter(Boolean)))
			.filter((m) => !seen.has(m.id) && seen.add(m.id))
			.map((m) => {
				const base = PRICING_BASELINE[src.key].find((b) => b.id === m.id);
				return base ? { ...(base.context ? { context: base.context } : {}), ...(base.maxInputTokens ? { maxInputTokens: base.maxInputTokens } : {}), ...(base.maxOutputTokens ? { maxOutputTokens: base.maxOutputTokens } : {}), ...m } : m;
			});
	}
	const seen = new Set();
	const models = [];
	for (const m of text.matchAll(src.name)) {
		const name = m[0];
		if (seen.has(name)) continue;
		const cells = text.slice(m.index + name.length, m.index + name.length + 300).split('\n').map((c) => c.trim()).filter(Boolean);
		if (!cells.length) continue;
		if (cells[0].startsWith('(')) { seen.add(name); continue; }
		const row = [];
		for (const c of cells) {
			if (/^[0-9]$/.test(c)) continue; // footnote marker inside a price cell
			const p = c.match(src.cell);
			if (!p) break;
			row.push(parseFloat(p[1]));
		}
		if (row.length < src.order.length) continue;
		seen.add(name);
		const id = name.toLowerCase().replace(/^claude /, '').replace(/[ .]/g, '-');
		const base = PRICING_BASELINE[src.key].find((b) => b.id === id);
		const model = { id, model: name, ...(base && base.context ? { context: base.context } : {}) };
		src.order.forEach((field, i) => { model[field] = row[i]; });
		models.push(model);
	}
	return models;
}

/* ------------------------------------------------------------------ */
/* Model releases and retirements (/api/releases)                      */
/* ------------------------------------------------------------------ */

/**
 * OpenRouter is the release feed: one public JSON call returns every model it
 * serves with the timestamp it first appeared and, where the lab has announced
 * one, the date the model is switched off. That covers "what shipped" and
 * "what is going away" without scraping anyone's newsroom or their timeline.
 *
 * What it cannot know is the lab's own announcement wording or date, so `date`
 * is the day the model became purchasable, not the day the lab posted about it.
 * The payload says so in `note`, and the page repeats it.
 */
const RELEASE_SOURCE = 'https://openrouter.ai/api/v1/models';

/**
 * First-party lab prefixes, keyed as they appear on OpenRouter. Anything absent
 * is dropped: third-party routers, `~` quant mirrors and `stealth` drops all
 * carry a `created` timestamp but are not a lab shipping anything. A first-party
 * shape change (OpenRouter renames a prefix) yields an empty list, which
 * RELEASES_MIN_ROWS rejects, and the page keeps its dated snapshot.
 */
const RELEASE_LABS = {
	openai: 'OpenAI',
	anthropic: 'Anthropic',
	google: 'Google',
	'meta-llama': 'Meta',
	meta: 'Meta',
	mistralai: 'Mistral',
	deepseek: 'DeepSeek',
	qwen: 'Alibaba',
	alibaba: 'Alibaba',
	'z-ai': 'Z.ai',
	moonshotai: 'Moonshot',
	'x-ai': 'xAI',
	cohere: 'Cohere',
	microsoft: 'Microsoft',
	nvidia: 'NVIDIA',
	amazon: 'Amazon',
	minimax: 'MiniMax',
	upstage: 'Upstage',
	baidu: 'Baidu',
	'01-ai': '01.AI',
	tencent: 'Tencent',
	'bytedance-seed': 'ByteDance',
	inclusionai: 'InclusionAI',
	sakana: 'Sakana',
	xiaomi: 'Xiaomi',
	'aion-labs': 'Aion Labs',
	thales: 'Thales',
};

const RELEASES_WINDOW_DAYS = 45;
const RELEASES_MIN_ROWS = 100;

/**
 * Which lab ships this model, or null when it is not a first-party listing.
 * `:batch`, `:free` and `:extended` are the same weights behind a different
 * endpoint, so they are excluded as duplicates of a row already in the feed.
 */
function releaseLab(id) {
	if (!id.includes('/')) return null;
	const prefix = id.split('/')[0];
	if (prefix.startsWith('~')) return null;
	return RELEASE_LABS[prefix] || null;
}

const isEndpointVariant = (id) => id.includes(':');

/**
 * OpenRouter quotes dollars per token and uses a negative number for "not
 * published". The site quotes per 1M tokens, and an unpublished price renders
 * as a dash: printing a number we do not have is how a tracker loses trust.
 */
function releasePrice(model) {
	const p = model.pricing || {};
	const one = (key) => {
		const n = Number(p[key]);
		return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e4) / 1e4 : null;
	};
	return { in: one('prompt'), out: one('completion') };
}

const isoDay = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);

/**
 * Read the feed, keep the recent first-party movements, serve them split into
 * what shipped and what is switching off. No storage: one edge-cached upstream
 * call per colo per 6h. On any upstream or shape fault this returns null and
 * the caller answers 503, which the page treats as "keep the snapshot you have".
 *
 * The transform is exported so scripts/fetch-releases.mjs writes the page's
 * snapshot with the identical filter, rather than a second copy of the lab list
 * that can quietly disagree with the live endpoint.
 */
export async function serveReleases() {
	let data;
	try {
		const res = await fetch(RELEASE_SOURCE, {
			headers: { 'User-Agent': 'finopsllm-release-bot' },
			cf: { cacheTtl: 21600, cacheEverything: true },
		});
		if (!res.ok) return null;
		data = (await res.json()).data;
	} catch {
		return null;
	}
	if (!Array.isArray(data) || data.length < RELEASES_MIN_ROWS) return null;

	const body = buildReleases(data);
	return new Response(
		JSON.stringify({
			updated: isoDay(Date.now() / 1000),
			source: RELEASE_SOURCE,
			windowDays: RELEASES_WINDOW_DAYS,
			note:
				'Dates are the day a model first became purchasable via OpenRouter, not the lab announcement date. in/out are USD per 1M tokens; null means the lab has not published a price.',
			...body,
		}),
		{
			headers: {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'public, max-age=3600',
				'Access-Control-Allow-Origin': '*',
			},
		}
	);
}

/**
 * The whole filter, as a pure function of the upstream array. `now` is a
 * parameter rather than a read of the clock so the build script can stamp a
 * reproducible snapshot and the tests can pin a day.
 */
export function buildReleases(data, now = Date.now()) {
	const cutoff = now - RELEASES_WINDOW_DAYS * 864e5;
	const today = isoDay(now / 1000);
	const releases = [];
	const retirements = [];

	for (const m of data) {
		const lab = releaseLab(m.id || '');
		if (!lab || isEndpointVariant(m.id)) continue;
		const price = releasePrice(m);

		if (m.created && m.created * 1000 >= cutoff && m.created * 1000 <= now) {
			releases.push({
				id: m.id,
				provider: lab,
				date: isoDay(m.created),
				in: price.in,
				out: price.out,
				ctx: m.context_length || 0,
			});
		}

		// Only retirements still ahead of us. A lapsed date is history, and this
		// page is about what is about to cost a migration, not a graveyard.
		if (m.expiration_date && m.expiration_date >= today) {
			retirements.push({ id: m.id, provider: lab, expires: m.expiration_date, in: price.in, out: price.out });
		}
	}

	releases.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? 1 : -1));
	retirements.sort((a, b) => (a.expires < b.expires ? -1 : a.expires > b.expires ? 1 : 0));

	return { releases, retirements };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === '/api/analytics-policy') return analyticsPolicy(request);
		if (url.pathname === '/api/contact') return serveContact(request, env);

		// Live pricing feed for the tracker pages. Served before anything else
		// so no redirect or language rule can touch it.
		if (url.pathname === '/api/pricing') return servePricing();

		// Release and retirement feed for the release tracker. Same rule: raw
		// JSON, ahead of every redirect and language negotiation.
		if (url.pathname === '/api/releases') {
			const releases = await serveReleases();
			return (
				releases ||
				new Response(JSON.stringify({ error: 'release feed unavailable', releases: [], retirements: [] }), {
					status: 503,
					headers: {
						'Content-Type': 'application/json; charset=utf-8',
						'Cache-Control': 'public, max-age=600',
						'Access-Control-Allow-Origin': '*',
					},
				})
			);
		}

		// 0. Record AI crawler hits before any redirect, so a bot that lands on
		//    www or a translated path is still counted against the URL it asked
		//    for. Non-blocking and never throws.
		logAiCrawler(request, env, url);
		// 1. www -> apex (301).
		if (url.hostname === 'www.' + APEX) {
			url.hostname = APEX;
			return Response.redirect(url.toString(), 301);
		}

		// 1b. Canonical URL shape. The static-assets layer answers a non-canonical
		//     path (/de, /research/, /x.html, /index.html) with a 307; serve a
		//     permanent 301 here instead, ahead of the asset fetch.
		const canonicalHop = canonicalRedirect(request, url);
		if (canonicalHop) return canonicalHop;

		// 2. Language negotiation (humans only, translated pages only).
		const langHop = languageRedirect(request, url);
		if (langHop) return langHop;

		// 3. Fetch whatever the static host would serve (also applies _redirects/_headers).
		const assetResponse = await env.ASSETS.fetch(request);
		const response = assetResponse;

		// Count referrals only after redirects have settled and only for a served page.
		// This avoids counting the www/language redirect hop and its final request twice.
		const responseType = assetResponse.headers.get('Content-Type') || '';
		if (request.method === 'GET' && assetResponse.status === 200 && responseType.includes('text/html')) {
			logAiReferral(request, env, url);
		}

		// 6. Only transform GET requests that explicitly negotiate markdown.
		const accept = request.headers.get('Accept') || '';
		if (request.method !== 'GET' || !/text\/markdown/i.test(accept)) {
			return response;
		}

		// 7. Only transform real HTML pages.
		const contentType = assetResponse.headers.get('Content-Type') || '';
		if (assetResponse.status !== 200 || !contentType.includes('text/html')) {
			return response;
		}

		// Read from `response`: when an A/B wrapper exists it owns the body stream.
		const html = await response.text();
		const info = langInfo(url);
		const markdown = htmlToMarkdown(html, url, DEFAULT_TITLE, info);

		const headers = {
			'Content-Type': 'text/markdown; charset=utf-8',
			'Content-Signal': CONTENT_SIGNAL,
			'Content-Language': info.lang,
			'X-Content-Type-Options': 'nosniff',
			'Cache-Control': 'public, max-age=0, must-revalidate',
			'Vary': 'Accept',
		};
		if (info.alternates.length) {
			headers.Link = info.alternates
				.map((a) => `<${a.href}>; rel="alternate"; hreflang="${a.lang}"`)
				.join(', ');
		}
		return new Response(markdown, { status: 200, headers });
	},
};

/* ------------------------------------------------------------------ */
/* Language routing                                                    */
/* ------------------------------------------------------------------ */

// The one canonical spelling of each URL, or null when `url` already has it:
//   /{hub-only locale}, /{hub-only locale}/  -> /{l}/research
//   /index.html, /de/index.html              -> /, /de/
//   /x.html                                  -> /x
//   /de                                      -> /de/   (the home pages are directories)
//   /research/                               -> /research
// All fold into one hop, and the target is a fixed point of this function, so
// it cannot loop. Assets are left to the asset layer untouched.
function canonicalRedirect(request, url) {
	if (request.method !== 'GET' && request.method !== 'HEAD') return null;
	const p = url.pathname;
	if (p.startsWith('/assets/') || p.startsWith('/.well-known/') || p.startsWith('/api/')) return null;

	let path = p;
	const hub = p.match(HUB_ONLY_RE);
	if (hub) {
		path = `/${hub[1]}/research`;
	} else {
		if (path.endsWith('/index.html')) path = path.slice(0, -'index.html'.length);
		else if (path.endsWith('.html')) path = path.slice(0, -'.html'.length);
		const home = path.match(HOME_DIR_RE);
		if (home) path = `/${home[1]}/`;
		else if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '') || '/';
	}
	if (path === p) return null;

	const dest = new URL(url.toString());
	dest.pathname = path;
	return new Response(null, {
		status: 301,
		headers: { Location: dest.toString(), 'Cache-Control': 'public, max-age=3600' },
	});
}

function languageRedirect(request, url) {
	if (request.method !== 'GET') return null;

	// Only navigational HTML requests; skip assets and markdown-for-agents.
	const accept = request.headers.get('Accept') || '';
	if (!accept.includes('text/html')) return null;

	// Never bounce crawlers/agents.
	if (BOT_RE.test(request.headers.get('User-Agent') || '')) return null;

	// Already inside a translated tree (/es, /fr, /de, /ja, /pt).
	if (LANG_PREFIX_RE.test(url.pathname)) return null;

	const path = normalizePath(url.pathname);

	const choice = langCookie(request);
	if (choice === 'en') return null; // user explicitly chose English
	const lang = choice && choice !== 'en' ? choice : preferredLang(request);
	if (!lang || !LANGS.includes(lang)) return null;
	if (!TRANSLATED[lang].has(path)) return null; // no translation in this language -> serve English

	const dest = new URL(url.toString());
	dest.pathname = targetFor(lang, path);
	return new Response(null, {
		status: 302,
		headers: {
			Location: dest.toString(),
			'Cache-Control': 'no-store',
			Vary: 'Accept-Language, Cookie',
		},
	});
}

function normalizePath(p) {
	if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
	if (p.endsWith('/index.html')) p = p.slice(0, -'/index.html'.length) || '/';
	else if (p.endsWith('.html')) p = p.slice(0, -'.html'.length);
	return p || '/';
}

function langCookie(request) {
	const c = request.headers.get('Cookie') || '';
	const m = c.match(LANG_COOKIE_RE);
	return m ? m[1] : null;
}

// Pick the visitor's preferred translated language from Accept-Language, or null
// to stay on English. A translated language must beat (or tie) English to win;
// among translated languages the highest q wins, ties broken by header order.
function preferredLang(request) {
	const al = request.headers.get('Accept-Language') || '';
	if (!al) return null;
	let bestEn = 0;
	let bestLang = null;
	let bestLangQ = -1;
	for (const part of al.split(',')) {
		const segs = part.trim().split(';');
		const base = segs[0].toLowerCase().split('-')[0];
		let q = 1;
		for (let i = 1; i < segs.length; i++) {
			const mm = segs[i].trim().match(/^q=([0-9.]+)$/);
			if (mm) q = parseFloat(mm[1]);
		}
		if (base === 'en') bestEn = Math.max(bestEn, q);
		else if (LANGS.includes(base) && q > bestLangQ) {
			bestLangQ = q;
			bestLang = base;
		}
	}
	return bestLang && bestLangQ > 0 && bestLangQ >= bestEn ? bestLang : null;
}

/* ------------------------------------------------------------------ */
/* HTML -> Markdown (heuristic, no dependencies)                       */
/* ------------------------------------------------------------------ */

function htmlToMarkdown(html, url, defaultTitle, info) {
	const title = extractTitle(html, defaultTitle);
	let body = extractMain(html);

	body = body
		.replace(/<script[\s\S]*?<\/script>/gi, '')
		.replace(/<style[\s\S]*?<\/style>/gi, '')
		.replace(/<svg[\s\S]*?<\/svg>/gi, '')
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
		.replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
		.replace(/<form[\s\S]*?<\/form>/gi, '')
		.replace(/<!--[\s\S]*?-->/g, '');

	body = body.replace(/<a\b[^>]*?href=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (m, q, href, text) => {
		const label = stripTags(text).trim();
		if (!label) return '';
		const target = absolutize(href, url);
		if (!target || target.startsWith('#') || target.startsWith('javascript:')) return label;
		return `[${label}](${target})`;
	});
	body = body.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (m, _t, inner) => `**${stripTags(inner).trim()}**`);
	body = body.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (m, _t, inner) => `*${stripTags(inner).trim()}*`);
	body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (m, inner) => `\n\n\`\`\`\n${decode(stripTags(inner)).trim()}\n\`\`\`\n\n`);
	body = body.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (m, inner) => `\`${stripTags(inner).trim()}\``);
	body = body.replace(/<br\s*\/?>/gi, '\n');

	body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, level, inner) => {
		const text = stripTags(inner).trim();
		return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '';
	});

	body = body.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (m, inner) => `\n- ${stripTags(inner).replace(/\s+/g, ' ').trim()}`);

	body = body
		.replace(/<\/(p|div|section|article|ul|ol|header|footer|main|figure|blockquote|table|tr)>/gi, '\n\n')
		.replace(/<(p|div|section|article|ul|ol|header|footer|figure|blockquote|table|tr)\b[^>]*>/gi, '\n\n');

	body = decode(stripTags(body));

	body = body
		.replace(/\r/g, '')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/[ \t]{2,}/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	const header = `# ${title}\n\n> Source: ${url.origin}${url.pathname}\n\n`;
	let footer = '';
	if (info && info.alternates && info.alternates.length) {
		const links = info.alternates.map((a) => `[${a.lang}](${a.href})`).join(' · ');
		footer = `\n\n---\n\nAvailable languages: ${links}\n`;
	}
	return `${header}${body}\n${footer}`;
}

function extractTitle(html, defaultTitle) {
	const t = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
	return t ? decode(stripTags(t[1])).trim() : defaultTitle;
}

function extractMain(html) {
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
	if (main) return main[1];
	const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
	return body ? body[1] : html;
}

function stripTags(s) {
	return s.replace(/<[^>]+>/g, '');
}

function absolutize(href, url) {
	try {
		return new URL(href, url).toString();
	} catch (e) {
		return href;
	}
}

function decode(s) {
	const named = {
		'&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
		'&apos;': "'", '&nbsp;': ' ', '&mdash;': '—', '&ndash;': '–',
		'&hellip;': '…', '&rsquo;': '’', '&lsquo;': '‘',
		'&ldquo;': '“', '&rdquo;': '”', '&copy;': '©',
		'&reg;': '®', '&trade;': '™', '&times;': '×', '&euro;': '€',
	};
	return s
		.replace(/&[a-zA-Z]+;/g, (m) => (m in named ? named[m] : m))
		.replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-fA-F]+);/g, (m, n) => String.fromCodePoint(parseInt(n, 16)));
}
