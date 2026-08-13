'use strict';

const B = globalThis.browser ?? globalThis.chrome;

const DEFAULT_MODEL = 'qwen/qwen3.7-flash';

const PRESETS = [
  ['Chinese', 'Simplified Chinese'],
  ['Gangster', '1930s classical gangster slang — Chicago wiseguy patter, "see?"'],
  ['Medellín', 'Colombian Spanish with street slang from Medellín — parcero, bacano, qué más pues'],
  ['Pirate', 'Golden Age of Piracy, salty sea-dog English'],
  ['Shakespeare', 'Early Modern English in the diction of Shakespeare'],
  ['LinkedIn', 'insufferable LinkedIn thought-leader voice, every line a humblebrag'],
  ['Gen Z', 'gen z internet slang, all lowercase, no punctuation, unserious'],
  ['Herzog', 'Werner Herzog narrating a documentary about the indifference of nature'],
  ['Noir', 'hard-boiled 1940s noir detective narration'],
  ['Legalese', 'dense legal boilerplate with Defined Terms in caps'],
  ['Cockney', 'Cockney rhyming slang, proper East End'],
  ['Passive-agg', 'passive-aggressive office email, faintly wounded'],
  ['Uwu', 'uwu speak — r and l become w, sprinkle nya and >w<'],
  ['Sea shanty', 'lines from a sea shanty, singable and rhythmic'],
];

const el = (id) => document.getElementById(id);
const ui = {
  prompt: el('prompt'), presets: el('presets'), go: el('go'), undo: el('undo'),
  status: el('status'), fill: el('fill'), recents: el('recents'), site: el('site'),
  key: el('key'), model: el('model'), temp: el('temp'), tempOut: el('tempOut'),
  live: el('live'), code: el('code'), debug: el('debug'), settings: el('settings'),
};

let tabId = null;

function say(text, bad = false) {
  ui.status.textContent = text;
  ui.status.classList.toggle('bad', !!bad);
}

function chip(label, title, onClick) {
  const b = document.createElement('button');
  b.className = 'chip';
  b.type = 'button';
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/* --------------------------------------------------------------- bootstrap */

async function init() {
  for (const [label, instruction] of PRESETS) {
    ui.presets.append(chip(label, instruction, () => {
      ui.prompt.value = instruction;
      ui.prompt.focus();
    }));
  }

  const cfg = await B.storage.local.get([
    'apiKey', 'model', 'temperature', 'lastPrompt', 'recents', 'live', 'code', 'debug',
  ]);
  ui.key.value = cfg.apiKey || '';
  ui.model.value = cfg.model || DEFAULT_MODEL;
  ui.temp.value = typeof cfg.temperature === 'number' ? cfg.temperature : 0.7;
  ui.tempOut.textContent = ui.temp.value;
  ui.prompt.value = cfg.lastPrompt || '';
  ui.live.checked = !!cfg.live;
  ui.code.checked = !!cfg.code;
  ui.debug.checked = !!cfg.debug;
  renderRecents(cfg.recents || []);

  if (!cfg.apiKey) {
    ui.settings.open = true;
    say('Paste an OpenRouter key below to start.');
  }

  try {
    const [tab] = await B.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? null;
    if (tab?.url) ui.site.textContent = new URL(tab.url).hostname;
  } catch { /* no activeTab grant yet; harmless */ }

  ui.prompt.focus();
  refreshStatus();
}

function renderRecents(list) {
  ui.recents.textContent = '';
  ui.recents.classList.toggle('hidden', !list.length);
  for (const p of list.slice(0, 5)) {
    ui.recents.append(chip(p.length > 34 ? `${p.slice(0, 33)}…` : p, p, () => {
      ui.prompt.value = p;
      ui.prompt.focus();
    }));
  }
}

async function remember(prompt) {
  const { recents = [] } = await B.storage.local.get('recents');
  const next = [prompt, ...recents.filter((p) => p !== prompt)].slice(0, 8);
  await B.storage.local.set({ recents: next, lastPrompt: prompt });
  renderRecents(next);
}

/* ------------------------------------------------------------ talk to page */

async function ensureContentScript() {
  await B.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

async function send(msg) {
  if (tabId == null) throw new Error('No active tab.');
  await ensureContentScript();
  return B.tabs.sendMessage(tabId, msg);
}

const OFF_LIMITS = /missing host permission|cannot access|cannot be scripted|denied|chrome:\/\/|about:|resource:\/\/|extension manifest/i;
const NOT_THERE = /receiving end does not exist|could not establish connection|no tab with id|frame not found|invalid tab/i;

function explain(e) {
  const m = String(e?.message || e);
  if (OFF_LIMITS.test(m)) {
    return 'Babelfish cannot run here — browser pages, add-on pages and the PDF viewer are off limits. Try a normal website.';
  }
  if (NOT_THERE.test(m)) {
    return 'Could not reach the page. Reload the tab and try again.';
  }
  return m;
}

async function refreshStatus() {
  if (tabId == null) return;
  try {
    const s = await B.tabs.sendMessage(tabId, { type: 'babelfish:status' });
    if (!s) return;
    if (s.error) say(s.error, true);
    else if (s.running) say(`Translating ${s.stats.done}/${s.stats.total}…`);
    else if (s.applied) say(`${s.applied} strings rewritten · ${s.stats.tokens.toLocaleString()} tokens`);
    ui.fill.style.width = s.stats?.total ? `${Math.round((s.stats.done / s.stats.total) * 100)}%` : '0';
  } catch { /* content script not injected on this page yet */ }
}

/* ----------------------------------------------------------------- actions */

ui.go.addEventListener('click', async () => {
  const instruction = ui.prompt.value.trim();
  if (!instruction) { ui.prompt.focus(); return say('Describe what to turn the page into.', true); }
  if (!ui.key.value.trim()) { ui.settings.open = true; ui.key.focus(); return say('An OpenRouter API key is required.', true); }

  await saveSettings();
  await remember(instruction);

  ui.go.disabled = true;
  say('Reading the page…');
  ui.fill.style.width = '0';

  try {
    const res = await send({
      type: 'babelfish:run',
      opts: { instruction, live: ui.live.checked, code: ui.code.checked },
    });
    const s = res?.stats || { done: 0, failed: 0, tokens: 0 };
    const wrote = s.done - s.failed;
    const tok = `${s.tokens.toLocaleString()} tokens`;
    if (res?.ok) {
      say(s.failed
        ? `${wrote} rewritten, ${s.failed} left — Translate again to finish · ${tok}`
        : `Done — ${wrote} rewritten · ${tok}`);
    } else {
      say(`${res?.message || 'Something went wrong.'}${wrote ? ` — ${wrote} rewritten first, Translate again to resume.` : ''}`, true);
    }
  } catch (e) {
    say(explain(e), true);
  } finally {
    ui.go.disabled = false;
  }
});

ui.undo.addEventListener('click', async () => {
  try {
    const res = await send({ type: 'babelfish:restore' });
    say(res?.restored ? `Restored ${res.restored} strings.` : 'Nothing to restore.');
    ui.fill.style.width = '0';
  } catch (e) {
    say(explain(e), true);
  }
});

ui.temp.addEventListener('input', () => { ui.tempOut.textContent = ui.temp.value; });

ui.prompt.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ui.go.click(); }
});

async function saveSettings() {
  await B.storage.local.set({
    apiKey: ui.key.value.trim(),
    model: ui.model.value.trim() || DEFAULT_MODEL,
    temperature: Number(ui.temp.value),
    live: ui.live.checked,
    code: ui.code.checked,
    debug: ui.debug.checked,
  });
}

for (const node of [ui.key, ui.model, ui.temp, ui.live, ui.code, ui.debug]) {
  node.addEventListener('change', saveSettings);
}

B.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'babelfish:progress') return;
  ui.fill.style.width = `${msg.pct}%`;
  if (msg.error) say(msg.error, true);
  else if (msg.notice) say(`${msg.notice} · ${msg.done}/${msg.total}`, true);
  else if (msg.running) say(`Translating ${msg.done}/${msg.total} · ${msg.tokens.toLocaleString()} tokens`);
});

init();
