/*
 * Babelfish — background worker.
 *
 * The only place the API key is ever read. Content scripts ask for a batch of
 * strings to be rewritten and get strings back; they never see the key, and the
 * key never enters the page's process.
 */
'use strict';

const B = globalThis.browser ?? globalThis.chrome;

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
/*
 * A hybrid thinking model, and usable here only because the request below sets
 * `reasoning: {enabled: false}`. With reasoning on it spends the whole token
 * budget deliberating and returns empty content. Keep the two together.
 */
const DEFAULT_MODEL = 'qwen/qwen3.7-flash';

/*
 * Opt-in local debug sink. Firefox's extension console cannot be read from
 * anywhere but Firefox, so when this is on the worker mirrors each exchange to
 * a server on localhost (tools/debug-sink.py). Off by default, never leaves the
 * machine, and the API key is never part of a record.
 */
const DEBUG_ENDPOINT = 'http://localhost:8816/log';
let debugOn = false;

B?.storage?.local?.get?.('debug').then((c) => { debugOn = !!c?.debug; }).catch(() => {});
B?.storage?.onChanged?.addListener?.((changes, area) => {
  if (area === 'local' && changes.debug) debugOn = !!changes.debug.newValue;
});

function debugLog(record) {
  if (!debugOn) return;
  fetch(DEBUG_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(record),
  }).catch(() => { /* sink is not running; that is fine */ });
}

/*
 * The wire format is a numbered object, not an array, in both directions.
 * Position-based alignment fails badly here: a model that drops or merges one
 * item shifts everything after it, so the whole batch has to be thrown away.
 * With explicit keys a dropped item costs exactly that item.
 */
function systemPrompt(instruction) {
  return `You rewrite the visible text of a web page.

TRANSFORMATION: ${instruction}

You get a JSON object whose keys are numbers and whose values are strings taken from the page. Reply with ONLY a JSON object using the SAME keys, each value being that string after the transformation.

- No prose, no explanation, no markdown fences. The reply starts with { and ends with }.
- Every key in, every key out. Never merge, drop or renumber keys.
- The strings are page fragments: nav labels, buttons, headings, single words, half-sentences. Transform each one on its own terms. Never stitch them together or add connective text.
- Stay close to the original length. These sit in a layout that will break.
- Leave URLs, email addresses, numbers, prices, dates, file names and code identifiers as they are, unless the transformation explicitly asks otherwise.
- If a value has nothing to transform (a symbol, "©", a bare brand name), repeat it unchanged.`;
}

/** OpenRouter sends SSE keepalive comments before the body on slow requests. */
function parseBody(raw) {
  const cleaned = raw.replace(/^(?:\s*:[^\n]*\n)+/, '').trim();
  return JSON.parse(cleaned);
}

function firstJson(text, open, close) {
  const t = String(text ?? '').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(t); } catch { /* models like to chat first */ }
  const a = t.indexOf(open);
  const b = t.lastIndexOf(close);
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* give up */ }
  }
  return null;
}

/**
 * Returns an array of `count` slots, null where the model did not give us a
 * usable value. Never returns a shifted or truncated result.
 */
function extractSlots(content, count) {
  let v = firstJson(content, '{', '}');

  // Positional array is still accepted, but only when the length is exact.
  if (v === null) {
    const arr = firstJson(content, '[', ']');
    if (Array.isArray(arr) && arr.length === count) {
      return arr.map((x) => (typeof x === 'string' ? x : null));
    }
    return null;
  }
  if (Array.isArray(v)) return v.length === count ? v.map((x) => (typeof x === 'string' ? x : null)) : null;
  if (typeof v !== 'object') return null;

  // Unwrap {"result": {...}} and friends.
  const keys = Object.keys(v);
  if (keys.length === 1 && v[keys[0]] && typeof v[keys[0]] === 'object' && !Number.isInteger(Number(keys[0]))) {
    v = v[keys[0]];
    if (Array.isArray(v)) return v.length === count ? v.map((x) => (typeof x === 'string' ? x : null)) : null;
  }

  const out = new Array(count).fill(null);
  let hits = 0;
  for (const [k, val] of Object.entries(v)) {
    const i = Number(k);
    if (Number.isInteger(i) && i >= 0 && i < count && typeof val === 'string') { out[i] = val; hits++; }
  }
  return hits ? out : null;
}

/**
 * Three kinds of failure, and they need three different answers:
 *   fatal     — the key or the account is the problem; stop the run.
 *   retryable — transient; ask again, later, for the *same* batch.
 *   neither   — a real refusal; leave this batch alone.
 */
function classify(status, detail) {
  const label = status ? `OpenRouter ${status}` : 'OpenRouter';
  if (status === 401 || status === 403) {
    return { fatal: true, status, message: `${label}: key rejected. Check it in Settings.` };
  }
  if (status === 402) {
    return { fatal: true, status, message: `${label}: out of credit.` };
  }
  if (status === 429) {
    return { retryable: true, status, message: `${label}: rate limited by the provider.` };
  }
  if (status === 408 || status === 409 || status >= 500) {
    return { retryable: true, status, message: `${label}: ${detail}` };
  }
  return { status, message: `${label}: ${detail}` };
}

function retryAfter(res) {
  const h = res.headers.get('retry-after');
  if (h) {
    const secs = Number(h);
    if (Number.isFinite(secs)) return secs;
    const when = Date.parse(h);
    if (Number.isFinite(when)) return Math.max(0, Math.ceil((when - Date.now()) / 1000));
  }
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    // Sent as either epoch-ms or seconds-from-now depending on the provider.
    const secs = reset > 1e11 ? Math.ceil((reset - Date.now()) / 1000) : reset;
    if (secs > 0 && secs < 120) return secs;
  }
  return 0;
}

async function translate({ instruction, strings, strict }) {
  const cfg = await B.storage.local.get(['apiKey', 'model', 'temperature']);
  const key = (cfg.apiKey || '').trim();
  if (!key) {
    return { ok: false, fatal: true, message: 'No OpenRouter API key. Open the Babelfish popup and paste one in.' };
  }

  const payload = {};
  strings.forEach((s, i) => { payload[i] = s; });
  const user = JSON.stringify(payload);

  const messages = [
    { role: 'system', content: systemPrompt(instruction) },
    { role: 'user', content: user },
  ];
  if (strict) {
    messages.push({
      role: 'user',
      content: `Reply with ONLY a JSON object containing all ${strings.length} keys (${Object.keys(payload).join(', ')}). No other text.`,
    });
  }

  const model = (cfg.model || DEFAULT_MODEL).trim();

  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-title': 'Babelfish',
      },
      body: JSON.stringify({
        model,
        temperature: typeof cfg.temperature === 'number' ? cfg.temperature : 0.7,
        // Hybrid "thinking" models spend max_tokens on hidden reasoning first
        // and can return empty content having burned the entire budget. This is
        // OpenRouter's unified switch; providers without reasoning ignore it.
        reasoning: { enabled: false },
        // Generous: the rewrite can be far longer than the source (CJK, verbose
        // slang), and a reply truncated at max_tokens is unparseable JSON.
        max_tokens: Math.min(12000, Math.max(2500, user.length * 2)),
        messages,
      }),
    });
  } catch (e) {
    debugLog({ kind: 'network-error', message: e.message, asked: strings.length });
    return { ok: false, retryable: true, message: `Network error: ${e.message}` };
  }

  const raw = await res.text();

  if (!res.ok) {
    let detail = raw.slice(0, 200);
    try { detail = parseBody(raw)?.error?.message || detail; } catch { /* keep raw */ }
    debugLog({
      kind: 'http-error', status: res.status, message: detail, model,
      asked: strings.length, retryAfter: retryAfter(res),
    });
    return { ok: false, ...classify(res.status, detail), retryAfter: retryAfter(res) };
  }

  let body;
  try {
    body = parseBody(raw);
  } catch {
    return { ok: false, retryable: true, message: `Unreadable response: ${raw.slice(0, 160)}` };
  }

  // A 200 can still carry an error object (mid-stream provider failures).
  if (body?.error) {
    const code = Number(body.error.code) || 0;
    return { ok: false, ...classify(code, body.error.message || 'unknown error') };
  }

  const choice = body?.choices?.[0] || {};
  const content = choice.message?.content;
  const reasoning = choice.message?.reasoning ?? choice.message?.reasoning_content ?? '';
  const finish = choice.finish_reason || choice.native_finish_reason || '';
  const empty = !String(content ?? '').trim();
  const items = extractSlots(content, strings.length);
  const usage = body?.usage || {};
  const got = items ? items.filter((x) => x !== null).length : 0;

  const tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);

  debugLog({
    kind: 'reply',
    model: body?.model || model,
    asked: strings.length,
    got,
    finish,
    tokens,
    strict: !!strict,
    completion_tokens: usage.completion_tokens,
    reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens,
    reasoning_chars: String(reasoning || '').length,
    // Only the shape matters when a batch is clean; when it is not, the raw
    // reply is the whole point of logging.
    sent: strings.slice(0, 4),
    content: got < strings.length ? String(content ?? '').slice(0, 1200) : String(content ?? '').slice(0, 200),
  });

  if (got < strings.length) {
    // Mirrored to the Firefox console too: about:debugging -> Inspect.
    console.warn('[babelfish] incomplete reply', {
      model: body?.model, asked: strings.length, got, finish_reason: finish,
      completion_tokens: usage.completion_tokens,
      content: String(content ?? '').slice(0, 400),
    });
  }

  // Nothing at all came back, and the budget was exhausted. This is a thinking
  // model spending everything on hidden reasoning — a smaller batch cannot fix
  // it, it only multiplies the cost. Say so and let the run stop.
  if (empty && finish === 'length') {
    return {
      ok: true, items: null, tokens, noOutput: true,
      message: `${model} used its whole budget on hidden reasoning and returned nothing. Choose a non-thinking model in Settings.`,
    };
  }

  if (finish === 'length' && got < strings.length) {
    return {
      ok: true, items, tokens, truncated: true,
      message: 'The reply was cut off — smaller batches will help.',
    };
  }

  return { ok: true, items, tokens };
}

B?.runtime?.onMessage?.addListener?.((msg) => {
  if (msg?.type === 'babelfish:llm') {
    return translate(msg).catch((e) => ({ ok: false, message: String(e?.message || e) }));
  }
  if (msg?.type === 'babelfish:debug') {
    debugLog(msg.record);
    return Promise.resolve({ ok: true });
  }
  return undefined;
});

B?.runtime?.onInstalled?.addListener?.(async () => {
  const cur = await B.storage.local.get(['model', 'temperature']);
  const patch = {};
  if (!cur.model) patch.model = DEFAULT_MODEL;
  if (typeof cur.temperature !== 'number') patch.temperature = 0.7;
  if (Object.keys(patch).length) await B.storage.local.set(patch);
});

// So the reply parser can be tested outside a browser. Harmless in the extension.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { extractSlots, classify, firstJson, systemPrompt };
}
