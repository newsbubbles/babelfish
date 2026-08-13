/*
 * Babelfish — content script.
 *
 * Harvests every human-readable string on the page (text nodes plus the
 * attributes that show up as labels), sends them to the background worker in
 * batches, and writes the results back in place. Keeps every original so the
 * page can be put back exactly as it was.
 */
(() => {
  'use strict';
  if (window.__BABELFISH__) return;

  const B = globalThis.browser ?? globalThis.chrome;

  const MAX_ITEMS = 1500;      // hard cap so a huge page cannot run away with the bill
  const CHUNK_CHARS = 1600;    // per request
  const CHUNK_ITEMS = 30;
  const CONCURRENCY = 4;
  const LIVE_PASS_CAP = 60;    // stop live mode if a framework starts fighting us
  const MAX_ATTEMPTS = 4;      // per batch, for retryable transport/API failures
  const MAX_LIMIT_HITS = 14;   // give up once the provider has pushed back this often
  const MAX_EMPTY_STREAK = 4;  // give up once the model has returned nothing this often

  // Subtrees with no translatable prose. Rejecting the element skips its children.
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA',
    'SVG', 'CANVAS', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'MATH',
  ]);
  const CODE_TAGS = new Set(['CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'TT']);

  const ATTRS = ['placeholder', 'title', 'alt', 'aria-label'];
  const VALUE_INPUTS = new Set(['submit', 'button', 'reset']);

  const HAS_LETTER = /\p{L}/u;
  const JUST_A_LINK = /^\s*(?:https?:\/\/\S+|\S+@\S+\.\S{2,})\s*$/;

  const state = {
    running: false,
    abort: false,
    instruction: '',
    applied: [],                 // {kind, node, attr, original} — replay in reverse to restore
    seenText: new WeakSet(),
    seenAttr: new WeakMap(),     // Element -> Set<attrName>
    produced: new Set(),         // our own output, so live mode never re-eats it
    titleDone: false,
    observer: null,
    livePasses: 0,
    liveTimer: null,
    liveQueue: [],
    hud: null,
    stats: { done: 0, total: 0, tokens: 0, failed: 0 },
    error: '',                   // set only when the run gives up
    notice: '',                  // transient, e.g. "backing off"

    // Request pacing. gateUntil is a hard stop everyone waits out; nextSend
    // spaces out request starts once a provider has told us to slow down.
    gateUntil: 0,
    nextSend: 0,
    minGap: 0,
    limitHits: 0,
    emptyStreak: 0,
    backoffBase: 1500,           // both lowered by the test harness
    baseChunkItems: CHUNK_ITEMS, // what each run starts from
    chunkItems: CHUNK_ITEMS,     // shrinks within a run if replies overrun
  };
  window.__BABELFISH__ = state;

  /* ---------------------------------------------------------------- harvest */

  function attrSet(el) {
    let s = state.seenAttr.get(el);
    if (!s) { s = new Set(); state.seenAttr.set(el, s); }
    return s;
  }

  function translatable(text) {
    return !!text && HAS_LETTER.test(text) && !JUST_A_LINK.test(text);
  }

  /** Roughly "how soon will the reader see this" — lower sorts first. */
  function priority(el) {
    if (!el || !el.getBoundingClientRect) return 1e9;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return 1e8;       // hidden / collapsed, do last
    if (r.bottom < 0) return 1e7 + Math.abs(r.top);        // scrolled past
    return Math.max(0, r.top);                             // in view, then below the fold
  }

  function harvestAttrs(el, out) {
    const seen = attrSet(el);
    for (const attr of ATTRS) {
      if (seen.has(attr)) continue;
      const v = el.getAttribute(attr);
      if (!translatable(v)) continue;
      seen.add(attr);
      out.push({ kind: 'attr', node: el, attr, original: v, text: v.trim(), el });
    }
    if (el.tagName === 'INPUT' && VALUE_INPUTS.has((el.type || '').toLowerCase()) && !seen.has('value')) {
      const v = el.getAttribute('value');
      if (translatable(v)) {
        seen.add('value');
        out.push({ kind: 'attr', node: el, attr: 'value', original: v, text: v.trim(), el });
      }
    }
  }

  /**
   * The TreeWalker never runs its filter on its own root, so live-mode roots
   * (which can be anything the page just appended) are vetted here instead.
   */
  function blocked(el, opts) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    return SKIP_TAGS.has(el.tagName)
      || (!opts.code && CODE_TAGS.has(el.tagName))
      || el.isContentEditable
      || el.getAttribute('translate') === 'no'
      || !!el.closest('[data-babelfish]');
  }

  function collect(root, opts) {
    const out = [];

    if (root.nodeType === Node.TEXT_NODE) {
      if (blocked(root.parentElement, opts)) return out;
      if (!state.seenText.has(root) && translatable(root.nodeValue) && !state.produced.has(root.nodeValue.trim())) {
        state.seenText.add(root);
        out.push({ kind: 'text', node: root, attr: null, original: root.nodeValue, text: root.nodeValue.trim(), el: root.parentElement });
      }
      return out;
    }
    const walkable = root.nodeType === Node.ELEMENT_NODE
      || root.nodeType === Node.DOCUMENT_NODE
      || root.nodeType === Node.DOCUMENT_FRAGMENT_NODE;   // an open shadow root
    if (!walkable) return out;
    if (blocked(root, opts)) return out;

    const filter = {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (!opts.code && CODE_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.isContentEditable) return NodeFilter.FILTER_REJECT;
          if (node.hasAttribute('data-babelfish')) return NodeFilter.FILTER_REJECT;
          if (node.getAttribute('translate') === 'no') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
        if (state.seenText.has(node)) return NodeFilter.FILTER_REJECT;
        if (!translatable(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        if (state.produced.has(node.nodeValue.trim())) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    };

    // The walker starts *inside* root, so pick up root's own attributes first.
    if (root.nodeType === Node.ELEMENT_NODE) harvestAttrs(root, out);

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, filter);
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        harvestAttrs(n, out);
        // A TreeWalker stops at the shadow boundary, so descend explicitly.
        // Closed roots stay invisible to us; nothing can be done about those.
        if (n.shadowRoot) out.push(...collect(n.shadowRoot, opts));
      } else {
        state.seenText.add(n);
        out.push({ kind: 'text', node: n, attr: null, original: n.nodeValue, text: n.nodeValue.trim(), el: n.parentElement });
      }
      if (out.length >= MAX_ITEMS) break;
    }

    if (!state.titleDone && root === document.body && translatable(document.title)) {
      state.titleDone = true;
      out.push({ kind: 'title', node: null, attr: null, original: document.title, text: document.title.trim(), el: null });
    }

    return out;
  }

  /* ------------------------------------------------------------------ batch */

  /** Identical strings are asked for once and applied everywhere. */
  function bucket(items) {
    const map = new Map();
    for (const it of items) {
      let b = map.get(it.text);
      if (!b) { b = []; map.set(it.text, b); }
      b.push(it);
    }
    return map;
  }

  function chunkStrings(strings) {
    const chunks = [];
    let cur = [];
    let chars = 0;
    for (const s of strings) {
      if (cur.length && (cur.length >= state.chunkItems || chars + s.length > CHUNK_CHARS)) {
        chunks.push(cur); cur = []; chars = 0;
      }
      cur.push(s);
      chars += s.length + 4;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Reserve a send slot, then wait out any global backoff still in force. */
  async function pace() {
    const now = Date.now();
    const at = Math.max(now, state.nextSend);
    state.nextSend = at + state.minGap;       // reserved synchronously, so workers cannot collide
    if (at > now) await sleep(at - now);
    while (!state.abort && state.gateUntil > Date.now()) {
      const left = state.gateUntil - Date.now();
      state.notice = `rate limited — retrying in ${Math.ceil(left / 1000)}s`;
      report();
      await sleep(Math.min(left, 500));
    }
  }

  /**
   * The provider is telling us to slow down. Stop every worker for a while and
   * space out what follows — the one thing we must not do is retry harder.
   */
  function throttle(retryAfterSec, attempt) {
    const wait = retryAfterSec > 0
      ? retryAfterSec * 1000
      : Math.min(30000, state.backoffBase * (2 ** attempt));
    state.gateUntil = Math.max(state.gateUntil, Date.now() + wait);
    state.minGap = Math.min(4000, state.minGap ? state.minGap * 2 : 400);
    state.limitHits++;
    if (state.limitHits >= MAX_LIMIT_HITS) {
      state.abort = true;
      state.error = 'Rate limited repeatedly. Wait a minute, or pick a different model in Settings.';
    }
  }

  async function ask(strings, strict) {
    let res;
    try {
      res = await B.runtime.sendMessage({
        type: 'babelfish:llm', instruction: state.instruction, strings, strict,
      });
    } catch (e) {
      return { ok: false, retryable: true, message: `Extension link lost: ${e.message}` };
    }
    if (!res) return { ok: false, fatal: true, message: 'No response from the background worker.' };
    if (res.ok) state.stats.tokens += res.tokens || 0;
    return res;
  }

  /**
   * One batch, retried in place on transport and API failures. Returns
   * {ok:false} once it gives up — the caller must NOT split on that, because
   * splitting a rate-limited batch multiplies the very load that caused it.
   */
  async function request(strings, strict) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      await pace();
      if (state.abort) return { ok: false };

      const res = await ask(strings, strict);
      if (res.ok) {
        state.notice = res.message || '';
        if (res.noOutput) {
          // Empty replies are a model problem, not a size problem. Shrinking
          // here is what turned this into a 100k-token run: more requests, each
          // burning a full budget on reasoning nobody sees.
          state.emptyStreak++;
          if (state.emptyStreak >= MAX_EMPTY_STREAK) {
            state.abort = true;
            state.error = res.message || 'The model is returning no output. Try another one in Settings.';
          }
        } else {
          state.emptyStreak = 0;
          // A genuinely over-long reply: shrink batches for the rest of the run.
          if (res.truncated) state.chunkItems = Math.max(6, Math.floor(state.chunkItems / 2));
        }
        return { ok: true, items: res.items };
      }

      if (res.fatal) {
        state.error = res.message || 'Request failed.';
        state.abort = true;
        return { ok: false };
      }
      if (!res.retryable) {
        state.error = res.message || 'Request failed.';
        return { ok: false };
      }

      state.notice = res.message || 'Retrying…';
      if (res.status === 429) throttle(res.retryAfter || 0, attempt);
      else await sleep(Math.min(8000, state.backoffBase * (2 ** attempt)));
      if (state.abort) return { ok: false };
    }
    state.error = state.notice || 'Gave up after several retries.';
    return { ok: false };
  }

  /**
   * Always resolves to an array the same length as `strings`, with null where
   * the text could not be rewritten.
   *
   * Because the wire format is keyed, a partial reply is still useful: keep
   * what came back and ask once more for only the gaps. This is at most two
   * requests per batch. The earlier recursive halving cost up to fifteen, each
   * re-sending the whole system prompt — that, not the page size, was where the
   * tokens went.
   */
  async function translateBatch(strings) {
    const out = strings.map(() => null);
    if (state.abort) return out;

    const res = await request(strings, false);
    if (!res.ok) return out;
    if (res.items) {
      for (let i = 0; i < strings.length; i++) {
        if (typeof res.items[i] === 'string') out[i] = res.items[i];
      }
    }

    const gaps = [];
    for (let i = 0; i < out.length; i++) if (out[i] === null) gaps.push(i);
    if (!gaps.length || state.abort) return out;

    const again = await request(gaps.map((i) => strings[i]), true);
    if (again.ok && again.items) {
      gaps.forEach((slot, j) => {
        if (typeof again.items[j] === 'string') out[slot] = again.items[j];
      });
    }
    return out;
  }

  /* ------------------------------------------------------------------ apply */

  function applyOne(item, text) {
    const value = String(text);
    try {
      if (item.kind === 'title') {
        document.title = value.trim();
      } else if (item.kind === 'attr') {
        item.node.setAttribute(item.attr, value.trim());
      } else {
        if (!item.node.parentNode) return false;             // detached since we harvested it
        if (item.node.nodeValue !== item.original) return false; // page rewrote it under us
        const lead = item.original.match(/^\s*/)[0];
        const trail = item.original.match(/\s*$/)[0];
        item.node.nodeValue = lead + value.trim() + trail;
      }
    } catch {
      return false;
    }
    state.applied.push(item);
    state.produced.add(value.trim());
    return true;
  }

  function unsee(item) {
    if (item.kind === 'text') state.seenText.delete(item.node);
    else if (item.kind === 'attr') state.seenAttr.get(item.node)?.delete(item.attr);
    else state.titleDone = false;
  }

  function restore() {
    stopLive();
    for (let i = state.applied.length - 1; i >= 0; i--) {
      const item = state.applied[i];
      try {
        if (item.kind === 'title') document.title = item.original;
        else if (item.kind === 'attr') item.node.setAttribute(item.attr, item.original);
        else if (item.node.parentNode) item.node.nodeValue = item.original;
      } catch { /* node is gone; nothing to put back */ }
    }
    const n = state.applied.length;
    state.applied = [];
    state.seenText = new WeakSet();
    state.seenAttr = new WeakMap();
    state.produced = new Set();
    state.titleDone = false;
    state.stats = { done: 0, total: 0, tokens: 0, failed: 0 };
    state.instruction = '';
    state.error = '';
    state.notice = '';
    state.gateUntil = 0;
    state.nextSend = 0;
    state.minGap = 0;
    state.limitHits = 0;
    destroyHud();
    return n;
  }

  /* -------------------------------------------------------------------- run */

  async function pass(items) {
    if (!items.length) return;

    items.sort((a, b) => priority(a.el) - priority(b.el));
    const buckets = bucket(items);
    const chunks = chunkStrings([...buckets.keys()]);

    state.stats.total += items.length;
    report();

    let next = 0;
    const worker = async () => {
      while (next < chunks.length && !state.abort) {
        const strings = chunks[next++];
        const results = await translateBatch(strings);
        for (let i = 0; i < strings.length; i++) {
          const targets = buckets.get(strings[i]) || [];
          if (results[i] == null) {
            // Forget them, so running the same style again picks up the remainder
            // instead of paying for the whole page a second time.
            for (const t of targets) unsee(t);
            state.stats.failed += targets.length;
          } else {
            for (const t of targets) applyOne(t, results[i]);
          }
          state.stats.done += targets.length;
        }
        report();
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }

  async function run(opts) {
    if (state.running) return { ok: false, message: 'Already running.', stats: state.stats };

    // A new style starts from the original text — otherwise we would be
    // translating the last translation. The same style resumes instead, so a
    // run cut short by a rate limit can be finished without paying twice.
    if (state.applied.length && state.instruction !== opts.instruction) restore();

    state.running = true;
    state.abort = false;
    state.error = '';
    state.notice = '';
    state.instruction = opts.instruction;
    state.stats = { done: 0, total: 0, tokens: 0, failed: 0 };
    state.gateUntil = 0;
    state.nextSend = 0;
    state.minGap = 0;
    state.limitHits = 0;
    state.emptyStreak = 0;
    state.chunkItems = state.baseChunkItems;   // never stay shrunk across runs
    ensureHud();

    try {
      await pass(collect(document.body, opts));
      if (opts.live && !state.abort) startLive(opts);
    } finally {
      state.running = false;
      state.notice = '';
      report(true);
      B.runtime.sendMessage({
        type: 'babelfish:debug',
        record: {
          kind: 'run',
          instruction: state.instruction,
          url: location.href,
          ...state.stats,
          aborted: state.abort,
          error: state.error,
          chunkItems: state.chunkItems,
        },
      }).catch(() => { /* nothing listening */ });
    }
    // Partial success is still success; only an abandoned run is a failure.
    return { ok: !state.abort, message: state.error, stats: state.stats };
  }

  /* ------------------------------------------------------------------- live */

  function startLive(opts) {
    if (state.observer) return;
    state.observer = new MutationObserver((muts) => {
      if (state.abort || state.livePasses >= LIVE_PASS_CAP) return;
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE || n.nodeType === Node.TEXT_NODE) state.liveQueue.push(n);
        }
      }
      if (!state.liveQueue.length || state.liveTimer) return;
      state.liveTimer = setTimeout(async () => {
        state.liveTimer = null;
        const roots = state.liveQueue.splice(0);
        if (state.running || state.abort) return;
        const fresh = [];
        for (const r of roots) {
          if (!r.isConnected) continue;
          fresh.push(...collect(r, opts));
          if (fresh.length >= MAX_ITEMS) break;
        }
        if (!fresh.length) return;
        state.livePasses++;
        state.running = true;
        try { await pass(fresh); } finally { state.running = false; report(true); }
      }, 700);
    });
    // Only childList: our own writes are characterData/attribute changes, so we
    // can never trigger ourselves.
    state.observer.observe(document.body, { childList: true, subtree: true });
  }

  function stopLive() {
    state.abort = true;
    if (state.observer) { state.observer.disconnect(); state.observer = null; }
    if (state.liveTimer) { clearTimeout(state.liveTimer); state.liveTimer = null; }
    state.liveQueue = [];
    state.livePasses = 0;
  }

  /* -------------------------------------------------------------------- hud */

  const HUD_CSS = `
    :host { all: initial; }
    .box {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      font: 12px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      background: #14161c; color: #e8e6e3; border: 1px solid #2c313c;
      border-radius: 10px; padding: 9px 11px; min-width: 190px;
      box-shadow: 0 8px 28px rgba(0,0,0,.45);
    }
    .top { display: flex; align-items: center; gap: 7px; }
    .fish { font-size: 14px; }
    .label { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      all: unset; cursor: pointer; padding: 2px 7px; border-radius: 5px;
      background: #232833; color: #cfd3dc; font: inherit; font-size: 11px;
    }
    button:hover { background: #333a49; color: #fff; }
    .bar { height: 3px; background: #232833; border-radius: 2px; margin-top: 7px; overflow: hidden; }
    .fill { height: 100%; width: 0%; background: linear-gradient(90deg,#ffd166,#f77f00); transition: width .2s; }
    .sub { margin-top: 5px; font-size: 10px; color: #7e8696; }
    .err { color: #ff8f7a; }
  `;

  function ensureHud() {
    if (state.hud) return state.hud;
    const host = document.createElement('div');
    host.setAttribute('data-babelfish', 'hud');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${HUD_CSS}</style>
      <div class="box">
        <div class="top">
          <span class="fish">🐟</span>
          <span class="label">starting…</span>
          <button data-act="restore">restore</button>
          <button data-act="close">✕</button>
        </div>
        <div class="bar"><div class="fill"></div></div>
        <div class="sub"></div>
      </div>`;
    root.addEventListener('click', (e) => {
      const act = e.target?.dataset?.act;
      if (act === 'restore') restore();
      else if (act === 'close') { stopLive(); destroyHud(); }
    });
    (document.body || document.documentElement).appendChild(host);
    state.hud = { host, root };
    return state.hud;
  }

  function destroyHud() {
    state.hud?.host?.remove();
    state.hud = null;
  }

  function report(final = false) {
    const { done, total, tokens, failed } = state.stats;
    const pct = total ? Math.round((done / total) * 100) : 0;

    if (state.hud) {
      const q = (s) => state.hud.root.querySelector(s);
      q('.fill').style.width = `${pct}%`;
      q('.label').textContent = state.abort ? 'stopped'
        : (final && !state.running ? state.instruction.slice(0, 28) : `${done}/${total}`);
      q('.label').className = state.abort ? 'label err' : 'label';
      const bits = [`${tokens.toLocaleString()} tok`];
      if (failed) bits.push(`${failed} skipped`);
      const sub = state.error || state.notice;
      q('.sub').textContent = sub ? sub.slice(0, 90) : bits.join(' · ');
      q('.sub').className = state.error ? 'sub err' : 'sub';
    }

    B.runtime.sendMessage({
      type: 'babelfish:progress',
      done, total, tokens, failed, pct,
      running: state.running,
      error: state.error,
      notice: state.notice,
    }).catch(() => { /* popup is closed, nobody listening */ });
  }

  /* ---------------------------------------------------------------- routing */

  B?.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === 'babelfish:run') return run(msg.opts);
    if (msg?.type === 'babelfish:restore') return Promise.resolve({ ok: true, restored: restore() });
    if (msg?.type === 'babelfish:stop') { stopLive(); report(true); return Promise.resolve({ ok: true }); }
    if (msg?.type === 'babelfish:status') {
      return Promise.resolve({
        ok: true, running: state.running, applied: state.applied.length,
        stats: state.stats, error: state.error, instruction: state.instruction,
      });
    }
    return undefined;
  });
})();
