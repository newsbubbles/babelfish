# 🐟 Babelfish

A Firefox extension that rewrites every word on a page into anything you can describe.

Not a translator. A translator has one destination. This one takes a sentence:

```
Simplified Chinese
1930s classical gangster slang — Chicago wiseguy patter, "see?"
Colombian Spanish with street slang from Medellín — parcero, bacano, qué más pues
Werner Herzog narrating a documentary about the indifference of nature
insufferable LinkedIn thought-leader voice, every line a humblebrag
```

Type it, hit Translate, and the page you are on becomes that. Hit Restore and it
goes back, exactly.

## Install

Firefox, temporary load (survives until you restart the browser):

1. Go to `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on…**
3. Pick `D:\babelfish\manifest.json`
4. Click the 🐟 in the toolbar, open **Settings**, paste an [OpenRouter key](https://openrouter.ai/keys)

For a permanent install the extension has to be signed — `web-ext sign` against an
[addons.mozilla.org](https://addons.mozilla.org/developers/) account, or run Firefox
Developer Edition with `xpinstall.signatures.required` set to false.

## How it works

```
popup  ──► content script ──► background ──► openrouter.ai
 UI          reads the DOM       holds the key
             writes it back      never touches the page
```

**The content script** walks the page with a `TreeWalker` and collects every string a
human would read: text nodes, plus `placeholder`, `title`, `alt`, `aria-label`, submit
button values, and the document title. It skips `<script>`, `<style>`, `<svg>`,
contenteditable regions, anything marked `translate="no"`, and (by default) code blocks.

Then:

- **Identical strings are asked for once.** A page with "Buy now" on thirty buttons pays
  for one.
- **Batches are ordered by what you can see.** Strings in the viewport go out first, then
  what is below the fold, then what is hidden — so the visible page turns over in the
  first second or two.
- **Batches stream back as they land.** Five requests in flight; each one is written into
  the DOM the moment it returns.
- **The wire format is keyed, not positional.** Batches go out as `{"0":"…","1":"…"}` and
  must come back the same way. This matters more than it sounds: with a plain JSON array,
  a model that drops or merges one item shifts everything after it, so the entire batch
  has to be thrown away and re-asked. With explicit keys a dropped item costs exactly that
  item, and the gaps are re-asked in a single small follow-up — two requests per batch,
  ever.
- **API failures are never split.** A 429 is answered with a global pause — every worker
  stops, `Retry-After` is honoured, and the gap between requests widens. Splitting a
  rate-limited batch would turn one rejected request into fifteen, which is the opposite
  of what the provider is asking for. 401/402/403 stop the run outright; 5xx and timeouts
  retry in place.
- **A cut-short run resumes.** Strings that failed are un-marked, so pressing Translate
  again with the same style picks up only the remainder. Changing the style restores the
  page first, so you are always translating the original rather than the last
  translation.
- **Whitespace is preserved per node.** Leading and trailing whitespace is captured
  before the swap and put back around the new text, so nothing reflows.
- **Every original is kept.** Restore replays them in reverse; the DOM comes back byte
  for byte.
- **Live mode** watches for content added after the first pass (infinite scroll, tabs,
  modals) and translates that too. Our own writes are `characterData` changes and the
  observer only watches `childList`, so it cannot feed on itself.

**Your API key never enters the page.** Only the background worker reads it from
`storage.local`; the content script asks for strings and gets strings back. The
extension asks for exactly three permissions — `storage`, `activeTab`, `scripting` — and
one host, `https://openrouter.ai/*`. It has no access to any page until you click the
toolbar button.

## Settings

| | |
|---|---|
| **API key** | OpenRouter. Stored in `storage.local`, this browser only. |
| **Model** | Default `qwen/qwen3.7-flash` — fast, cheap, and holds a voice well. It is a *thinking* model, and works here only because Babelfish disables reasoning (see below); `qwen/qwen3-30b-a3b-instruct` is the safe fallback with nothing to disable. `moonshotai/kimi-k2.6` is noticeably better at *voice* — slang, period diction, character — if you are paying for the joke. |
| **Chaos** | Temperature. 0.7 default. Push it up for the funny prompts, down for straight translation. |
| **Keep translating** | MutationObserver mode, for pages that load as you scroll. |
| **Include code blocks** | Off by default, because mangled code is not funny. |

Cost is roughly a tenth of a cent per page on the default model. The HUD in the bottom
right shows the running token count.

## Tests

Reply parsing, in Node — the part that decides whether a page comes back translated or
scrambled, and the part the browser harness cannot reach:

```bash
node test/parse.test.js
```

26 checks: fenced JSON, prose padding, reordered keys, wrapper objects, dropped keys,
out-of-range keys, arrays of the wrong length, truncated JSON, and error classification.

Then the pipeline, in a browser:

```bash
python -m http.server 8815 --directory D:/babelfish
```

Open <http://localhost:8815/test/harness.html>. It stubs the extension APIs with a
deterministic "LLM" (uppercase) and runs 54 checks against `content.js` — harvesting,
whitespace, dedup, skip rules, open shadow roots, gap-filling, restore fidelity, live
mode, rate-limit backoff, resume-after-partial-failure, and fatal-error handling. Green
means the pipeline is sound; only the network call is mocked.

`state.backoffBase` and `state.chunkItems` are seams the harness lowers, so the backoff
tests run in milliseconds and a small page still produces several batches.

## When a page comes back half-translated

The question is always the same: what did the model actually say? Two ways to find out.

**In Firefox:** `about:debugging` → **Inspect** next to Babelfish. Every incomplete reply
logs as `[babelfish] incomplete reply` with the model, asked-vs-got counts,
`finish_reason`, and the first 400 characters of the raw content.

**On disk**, which is the useful one if someone other than you is reading it — Firefox's
extension console cannot be reached from outside Firefox:

```bash
python tools/debug-sink.py --fresh
```

Then tick **Send debug log to localhost:8816** in Settings. Every exchange is appended to
`debug.log.jsonl` as one JSON record, and summarised live on stdout:

```
GAP 27/30 strings |1180 tok |finish=stop |qwen/qwen3-30b-a3b-instruct
RUN "Colombian spanish paisa slang" |233/233 |0 skipped |6100 tok
```

Records carry the model, batch size, how many strings came back, `finish_reason`, token
counts, a sample of what was sent, and the raw reply (full 1200 chars when the batch came
back short). The API key is never part of a record and the sink only listens on
`127.0.0.1`. The toggle is off by default.

`finish_reason: "length"` with *some* output means the reply was cut off; Babelfish halves
its batch size for the rest of the run and says so in the HUD.

### Reasoning models return nothing

`finish_reason: "length"` with **empty content** and `completion_tokens` pinned exactly at
the cap is a thinking model. OpenRouter counts hidden reasoning tokens against
`max_tokens`, so a hybrid model can spend the entire budget deliberating and emit zero
characters of answer, at full price. One arxiv page on `qwen/qwen3.7-flash` cost 105,190
tokens and translated nothing:

```
30x  qwen/qwen3.7-flash finish=length got=0/6 emptyContent=True
completion_tokens seen: 1502          <- the cap, every single time
```

Babelfish now sends `reasoning: {enabled: false}`, and treats an empty reply as a model
problem rather than a size problem — it does **not** shrink the batch (that multiplies the
cost) and stops the run after four in a row with an explanation.

That switch is what makes the default usable. The same model, same page, with reasoning
off:

```
116x  qwen/qwen3.7-flash finish=stop got=30/30
RUN "Werner Herzog narrating a documentary…" done=263/263 failed=0 tokens=11779
RUN "Gen Alpha internet brainrot language…"  done=1073/1073 failed=0 tokens=33453
```

Not every provider honours the switch. If a model returns nothing at all, that is why —
move to a plain `instruct` model, which has no reasoning to leave on.

The `http://localhost:8816/*` host permission exists only for this. Drop it from the
manifest before distributing the extension anywhere.

`test/popup-preview.html` renders the real popup in a normal tab against stub APIs.

## Known limits

- **Same-origin frames only.** Content inside `<iframe>` is not touched.
- **Canvas and WebGL text** is pixels, not DOM. Untouchable.
- **Closed shadow roots** are invisible to any extension. Open ones are walked.
- **1500 strings per pass**, as a brake on runaway pages and runaway bills.
- Layout will shift where the rewrite runs long. German is German.
