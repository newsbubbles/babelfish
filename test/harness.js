/*
 * Babelfish test harness.
 *
 * Stands in for the browser extension APIs so content.js can be exercised in a
 * plain page. The "LLM" is a deterministic string transform, which makes every
 * part of the pipeline except the network call checkable.
 */
'use strict';

const MOCK = {
  mode: 'upper',      // upper | flaky | fatal | ratelimit | refuse
  listener: null,
  requests: [],
  limitLeft: 0,       // ratelimit: how many more calls get a 429
  refuseLeft: 0,      // refuse: how many more calls get a hard refusal
};
window.MOCK = MOCK;

const up = (s) => s.toUpperCase();

window.browser = {
  runtime: {
    onMessage: { addListener: (fn) => { MOCK.listener = fn; } },
    async sendMessage(msg) {
      if (msg?.type !== 'babelfish:llm') return undefined;   // progress pings
      MOCK.requests.push({ strings: msg.strings.slice(), strict: !!msg.strict });
      await new Promise((r) => setTimeout(r, 4));

      if (MOCK.mode === 'fatal') {
        return { ok: false, fatal: true, message: 'OpenRouter 402: out of credit' };
      }
      if (MOCK.mode === 'ratelimit' && MOCK.limitLeft > 0) {
        MOCK.limitLeft--;
        return { ok: false, retryable: true, status: 429, retryAfter: 0, message: 'OpenRouter 429: rate limited by the provider.' };
      }
      // A thinking model that spends max_tokens on hidden reasoning: HTTP 200,
      // finish_reason "length", empty content, full budget billed.
      if (MOCK.mode === 'noreply') {
        return {
          ok: true, items: null, noOutput: true, tokens: 1502,
          message: 'qwen/qwen3.7-flash used its whole budget on hidden reasoning and returned nothing. Choose a non-thinking model in Settings.',
        };
      }
      if (MOCK.mode === 'refuse' && MOCK.refuseLeft > 0) {
        MOCK.refuseLeft--;
        return { ok: false, status: 400, message: 'OpenRouter 400: bad request' };
      }
      // What background.js hands back when the model omits a key: a gap in
      // place, never a shift. Behaves on the follow-up.
      if (MOCK.mode === 'flaky' && msg.strings.length > 1 && !msg.strict) {
        const items = msg.strings.map(up);
        items[0] = null;
        return { ok: true, items, tokens: 7 };
      }
      return { ok: true, items: msg.strings.map(up), tokens: msg.strings.length * 3 };
    },
  },
};

/* ------------------------------------------------------------------ checks */

const lines = [];
let passed = 0;
let failed = 0;

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function check(name, cond, detail = '') {
  if (cond) { passed++; lines.push(`  <span class="pass">PASS</span>  ${esc(name)}`); }
  else { failed++; lines.push(`  <span class="fail">FAIL</span>  ${esc(name)}${detail ? `\n          ${esc(detail)}` : ''}`); }
}

const $ = (s) => document.querySelector(s);
const text = (s) => $(s).textContent.trim();
/** One definition, so the "is the page back?" comparison cannot drift. */
const snapshot = () => `${$('header').outerHTML}\n${$('main').outerHTML}`;
const run = (opts) => MOCK.listener({ type: 'babelfish:run', opts });
const restore = () => MOCK.listener({ type: 'babelfish:restore' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error(`cannot load ${src}`));
    document.head.appendChild(s);
  });
}

async function main() {
  await loadScript('../content.js');
  check('content.js registered a message listener', typeof MOCK.listener === 'function');
  if (!MOCK.listener) return finish();
  window.__BABELFISH__.backoffBase = 20;   // keep the backoff tests to milliseconds
  window.__BABELFISH__.baseChunkItems = 6; // force several batches out of a small page
  window.__BABELFISH__.chunkItems = 6;

  // Text that a plain TreeWalker cannot see. outerHTML does not serialise
  // shadow content, so this stays out of the restore snapshot on purpose.
  const shadow = $('#shadowhost').attachShadow({ mode: 'open' });
  shadow.innerHTML = '<p id="deep">Inside a shadow root</p><button title="Shadow tooltip">Press me</button>';
  const shadowText = () => shadow.getElementById('deep').textContent;

  const SNAPSHOT = snapshot();
  const TITLE = document.title;
  const PARA = $('#para').firstChild.nodeValue;

  /* ---- 1. a straight pass over the page ---------------------------- */
  MOCK.requests.length = 0;
  const r1 = await run({ instruction: 'SHOUT', live: false, code: false });
  const FULL = r1.stats.total;

  check('run reports ok', r1?.ok === true, r1?.message);
  check('nav link text rewritten', text('nav a') === 'PRODUCTS', text('nav a'));
  check('heading rewritten', text('h1') === 'EVERYTHING YOU NEED TO SHIP FASTER', text('h1'));
  check('deep text node rewritten', /OUR PLATFORM HELPS TEAMS/.test($('#para').textContent));

  const para = $('#para').firstChild.nodeValue;
  check('leading whitespace preserved',
    para.match(/^\s*/)[0] === PARA.match(/^\s*/)[0], JSON.stringify(para.slice(0, 12)));
  check('trailing whitespace preserved',
    para.match(/\s*$/)[0] === PARA.match(/\s*$/)[0], JSON.stringify(para.slice(-12)));

  check('placeholder rewritten', $('#email').placeholder === 'ENTER YOUR WORK EMAIL', $('#email').placeholder);
  check('aria-label rewritten', $('#email').getAttribute('aria-label') === 'WORK EMAIL ADDRESS');
  check('submit value rewritten', $('#submit').getAttribute('value') === 'GET STARTED');
  check('img alt rewritten', $('#shot').alt === 'A SCREENSHOT OF THE DASHBOARD');
  check('title attribute rewritten', $('nav a').title === 'SEE OUR PRODUCTS');
  check('document title rewritten', document.title === TITLE.toUpperCase(), document.title);
  check('option text rewritten', text('#sel option') === 'CHOOSE A PLAN');
  check('display:none text still rewritten', text('.hidden-menu li') === 'HIDDEN DROPDOWN ENTRY');
  check('open shadow root text rewritten', shadowText() === 'INSIDE A SHADOW ROOT', shadowText());
  check('open shadow root attribute rewritten',
    shadow.querySelector('button').title === 'SHADOW TOOLTIP', shadow.querySelector('button').title);

  check('code block left alone', text('#code code') === 'const total = items.reduce(sum, 0);', text('#code code'));
  check('translate="no" honoured', text('#brand') === 'Acme Cloud Platform', text('#brand'));
  check('contenteditable left alone', text('#editable') === 'Type your notes here', text('#editable'));
  check('bare email link left alone', text('a[href^=mailto]') === 'sales@acme.test', text('a[href^=mailto]'));
  check('page script untouched', document.querySelector('script[src$="harness.js"]') !== null);

  const repeats = [...document.querySelectorAll('.repeat')].map((n) => n.textContent);
  check('repeated strings all rewritten', repeats.every((t) => t === 'BUY NOW'), repeats.join('|'));
  const buyNowSent = MOCK.requests.flatMap((r) => r.strings).filter((s) => s === 'Buy now').length;
  check('repeated strings deduped before sending', buyNowSent === 1, `sent ${buyNowSent}x`);

  check('token count accumulated', r1.stats.tokens > 0, String(r1.stats.tokens));
  check('nothing skipped', r1.stats.failed === 0, `${r1.stats.failed} skipped`);
  check('HUD attached', document.querySelector('[data-babelfish="hud"]') !== null);

  /* ---- 2. restore puts the page back exactly ----------------------- */
  const r2 = await restore();
  check('restore reports a count', r2?.restored > 0, JSON.stringify(r2));
  check('DOM restored byte for byte', snapshot() === SNAPSHOT);
  check('shadow root restored too', shadowText() === 'Inside a shadow root', shadowText());
  check('title restored', document.title === TITLE);
  check('HUD removed', document.querySelector('[data-babelfish="hud"]') === null);

  /* ---- 3. a model that drops keys ---------------------------------- */
  MOCK.mode = 'flaky';
  MOCK.requests.length = 0;
  const r3 = await run({ instruction: 'SHOUT', live: false, code: false });
  check('dropped keys are filled by a follow-up', text('h1') === 'EVERYTHING YOU NEED TO SHIP FASTER', text('h1'));
  check('the follow-up used the strict reminder', MOCK.requests.some((r) => r.strict === true));
  check('recovery loses nothing', r3.stats.failed === 0, `${r3.stats.failed} skipped`);

  // The old recursive halving turned one bad batch into up to 15 requests,
  // each re-sending the whole system prompt. Two per batch is the ceiling now.
  const batches = MOCK.requests.filter((r) => !r.strict).length;
  check('a gap costs one extra request, not a fan-out',
    MOCK.requests.length <= batches * 2, `${MOCK.requests.length} requests for ${batches} batches`);
  check('the follow-up asks only for the gaps',
    MOCK.requests.filter((r) => r.strict).every((r) => r.strings.length === 1),
    JSON.stringify(MOCK.requests.filter((r) => r.strict).map((r) => r.strings.length)));
  await restore();
  MOCK.mode = 'upper';

  /* ---- 4. opting code blocks in ------------------------------------ */
  await run({ instruction: 'SHOUT', live: false, code: true });
  check('code block rewritten when opted in',
    text('#code code') === 'CONST TOTAL = ITEMS.REDUCE(SUM, 0);', text('#code code'));
  await restore();

  /* ---- 5. content that arrives later ------------------------------- */
  await run({ instruction: 'SHOUT', live: true, code: false });
  const late = document.createElement('p');
  late.id = 'late';
  late.textContent = 'Loaded after the first pass';
  $('main').appendChild(late);
  await wait(1400);
  check('late DOM content translated', text('#late') === 'LOADED AFTER THE FIRST PASS', text('#late'));

  const settled = text('#late');
  await wait(900);
  check('live mode does not re-translate its own output', text('#late') === settled, text('#late'));
  late.remove();
  await restore();

  /* ---- 6. a fatal API error stops the run -------------------------- */
  MOCK.mode = 'fatal';
  const r6 = await run({ instruction: 'SHOUT', live: false, code: false });
  check('fatal error surfaces', r6?.ok === false && /402/.test(r6.message || ''), JSON.stringify(r6));
  check('page left alone on fatal error', text('h1') === 'Everything you need to ship faster', text('h1'));
  await restore();
  MOCK.mode = 'upper';

  /* ---- 7. a rate limit is waited out, never amplified ---------------- */
  MOCK.mode = 'ratelimit';
  MOCK.limitLeft = 3;
  MOCK.requests.length = 0;
  const r7 = await run({ instruction: 'SHOUT', live: false, code: false });
  check('rate-limited run still completes', r7?.ok === true, r7?.message);
  check('rate limiting loses nothing', r7.stats.failed === 0, `${r7.stats.failed} skipped`);
  check('page fully translated after backoff', text('h1') === 'EVERYTHING YOU NEED TO SHIP FASTER');
  // The old bug: a 429 took the misalignment path and split the batch, turning
  // one rate-limited request into fifteen.
  check('a 429 never triggers the split/strict retry', MOCK.requests.every((r) => !r.strict));
  check('a 429 costs one retry, not a fan-out',
    MOCK.requests.length <= Math.ceil(FULL / 4) + 4, `${MOCK.requests.length} requests`);
  await restore();
  MOCK.mode = 'upper';

  /* ---- 8. a partial run resumes instead of paying twice -------------- */
  MOCK.mode = 'refuse';
  MOCK.refuseLeft = 1;
  const r8 = await run({ instruction: 'SHOUT', live: false, code: false });
  const dropped = r8.stats.failed;
  check('a refused batch is reported as skipped', dropped > 0, `${dropped} skipped`);
  check('the rest of the page still went through', r8.stats.done > dropped,
    `done ${r8.stats.done}, failed ${dropped}, total ${r8.stats.total}, requests ${MOCK.requests.length}`);

  MOCK.mode = 'upper';
  const r9 = await run({ instruction: 'SHOUT', live: false, code: false });
  check('same style resumes only what was missed', r9.stats.total === dropped, `${r9.stats.total} vs ${dropped}`);
  check('resume finishes the page', r9.stats.failed === 0 && text('h1') === 'EVERYTHING YOU NEED TO SHIP FASTER');

  /* ---- 9. a new style re-reads the original page --------------------- */
  // The old bug: every node was still marked seen, so a second Translate
  // harvested nothing and reported "0 rewritten".
  const r10 = await run({ instruction: 'WHISPER', live: false, code: false });
  check('a new style restores first and re-reads the whole page',
    r10.stats.total === FULL, `${r10.stats.total} vs ${FULL}`);
  check('a new style translates the original, not the translation',
    MOCK.requests.at(-1).strings.every((s) => s !== s.toUpperCase() || !/[A-Z]/.test(s)));
  /* ---- 10. a thinking model that never emits content ----------------- */
  // The real failure: 32 replies, every one finish_reason=length with empty
  // content, 105,190 tokens spent, nothing translated. Halving the batch made
  // it worse, so an empty reply must never shrink and must stop the run.
  MOCK.mode = 'noreply';
  MOCK.requests.length = 0;
  const before = window.__BABELFISH__.chunkItems;
  const r11 = await run({ instruction: 'SHOUT', live: false, code: false });
  check('a model returning nothing stops the run', r11?.ok === false, JSON.stringify(r11?.stats));
  check('it gives up in a handful of requests, not a whole page',
    MOCK.requests.length <= 12, `${MOCK.requests.length} requests`);
  check('the error explains hidden reasoning', /reasoning/i.test(r11?.message || ''), r11?.message);
  check('an empty reply never shrinks the batch',
    window.__BABELFISH__.chunkItems === before, `${before} -> ${window.__BABELFISH__.chunkItems}`);
  check('the page is left untouched', text('h1') === 'Everything you need to ship faster', text('h1'));
  await restore();
  MOCK.mode = 'upper';

  /* ---- 11. batch size does not stay shrunk between runs -------------- */
  window.__BABELFISH__.chunkItems = 6;
  await run({ instruction: 'SHOUT', live: false, code: false });
  check('each run starts from the full batch size',
    window.__BABELFISH__.chunkItems === window.__BABELFISH__.baseChunkItems);

  await restore();
  const now = snapshot();
  let where = '';
  if (now !== SNAPSHOT) {
    let i = 0;
    while (i < now.length && now[i] === SNAPSHOT[i]) i++;
    window.__DIFF__ = { at: i, was: SNAPSHOT.slice(i - 60, i + 80), now: now.slice(i - 60, i + 80) };
    where = `diverges at ${i} — see window.__DIFF__`;
  }
  check('restore after several runs still returns the original', now === SNAPSHOT, where);

  finish();
}

function finish() {
  const head = failed === 0
    ? `<span class="pass">ALL ${passed} CHECKS PASSED</span>`
    : `<span class="fail">${failed} FAILED</span>, ${passed} passed`;
  $('#results').innerHTML = `babelfish content-script checks\n\n${lines.join('\n')}\n\n${head}\n`;
  window.__DONE__ = { passed, failed };
}

main().catch((e) => {
  check('harness ran to completion', false, String(e && e.stack || e));
  finish();
});
