/*
 * Node checks for the reply parser in background.js — the piece the browser
 * harness cannot reach, and the piece that decides whether a page comes back
 * translated or scrambled.
 *
 *   node test/parse.test.js
 */
'use strict';

const { extractSlots, classify } = require('../background.js');

let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
}

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('babelfish reply-parser checks\n');

/* ---- the happy path, and the ways models dress it up ---------------- */

check('clean keyed object',
  eq(extractSlots('{"0":"uno","1":"dos"}', 2), ['uno', 'dos']));

check('fenced json block',
  eq(extractSlots('```json\n{"0":"uno","1":"dos"}\n```', 2), ['uno', 'dos']));

check('prose before and after',
  eq(extractSlots('Sure! Here you go:\n{"0":"uno","1":"dos"}\nHope that helps.', 2), ['uno', 'dos']));

check('keys out of order',
  eq(extractSlots('{"1":"dos","0":"uno"}', 2), ['uno', 'dos']));

check('wrapped in a result key',
  eq(extractSlots('{"result":{"0":"uno","1":"dos"}}', 2), ['uno', 'dos']));

/* ---- the failure that started all this ------------------------------ */

check('a dropped key costs only that slot',
  eq(extractSlots('{"0":"uno","2":"tres"}', 3), ['uno', null, 'tres']));

check('a dropped key does NOT shift the rest',
  eq(extractSlots('{"0":"uno","2":"tres"}', 3), ['uno', null, 'tres']),
  'the old positional format returned ["uno","tres",null]');

check('keys outside the range are ignored',
  eq(extractSlots('{"0":"uno","9":"nine"}', 2), ['uno', null]));

check('non-string values become gaps',
  eq(extractSlots('{"0":"uno","1":42}', 2), ['uno', null]));

/* ---- arrays are accepted, but only when unambiguous ------------------ */

check('exact-length array still works',
  eq(extractSlots('["uno","dos"]', 2), ['uno', 'dos']));

check('short array is refused rather than misaligned',
  extractSlots('["uno"]', 2) === null);

check('long array is refused rather than misaligned',
  extractSlots('["uno","dos","tres"]', 2) === null);

/* ---- junk in, null out, never a throw -------------------------------- */

for (const [name, input] of [
  ['empty string', ''],
  ['null content', null],
  ['refusal prose', 'I cannot help with that request.'],
  ['truncated json', '{"0":"uno","1":"do'],
  ['bare number', '42'],
  ['empty object', '{}'],
]) {
  let threw = false;
  let out;
  try { out = extractSlots(input, 2); } catch (e) { threw = true; out = e.message; }
  check(`${name} -> null, no throw`, !threw && out === null, String(out));
}

/* ---- error classification -------------------------------------------- */

check('402 is fatal', classify(402, '').fatal === true);
check('401 is fatal', classify(401, '').fatal === true);
check('403 is fatal', classify(403, '').fatal === true);
check('429 is retryable, not fatal',
  classify(429, '').retryable === true && !classify(429, '').fatal);
check('500 is retryable', classify(500, '').retryable === true);
check('502 is retryable', classify(502, '').retryable === true);
check('400 is neither fatal nor retryable',
  !classify(400, 'bad').fatal && !classify(400, 'bad').retryable);
check('429 message names the cause', /rate limit/i.test(classify(429, '').message));

console.log(failed === 0 ? `\nALL ${passed} CHECKS PASSED\n` : `\n${failed} FAILED, ${passed} passed\n`);
process.exit(failed === 0 ? 0 : 1);
