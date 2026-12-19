// Precomputes the preflop equity tables used by src/strategy/preflop.ts and writes
// content/ranges/30bb/preflop-equity.json. Re-run whenever rfi.csv or bb_defence.csv change
// (a test compares the stored range hashes with the current files).
//
// Method
// 1. A 169 x 169 class-vs-class all-in equity matrix by seeded Monte Carlo (phe evaluator).
// 2. Hand-vs-range equities from the matrix, weighting each villain class by its range weight times
//    the exact number of its combos compatible with the hero's cards (card removal).
// 3. Opener responses to BB re-raises. If the BB re-raises hand h, its re-raising range is taken as
//    the chart's re-raise range plus every hand at least as strong as h (by equity vs the opening
//    range): a range that contains h also contains everything better. The opener then
//    - calls a jam with the hands that have at least the pot-odds price vs that range;
//    - continues vs a 3-bet to 8bb with the hands above a stack-off threshold.
//    Stored per BB hand: opener fold share (with card removal) and BB equity vs the continuing range.
//
// Usage: node scripts/preflop-equity.mjs [trialsPerPair]
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { evaluateCardCodes } = require('phe');
const eval7 = (...cards) => evaluateCardCodes(cards);

const TRIALS = Number(process.argv[2] ?? 6000);
if (!Number.isSafeInteger(TRIALS) || TRIALS <= 0) throw new Error('Trials must be a positive integer');
const RANKS = '23456789TJQKA';
const SEATS = ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Same order as ALL_CLASSES in src/core/hands.ts (13x13 grid, A first).
const CLASSES = [];
for (let i = 12; i >= 0; i--)
  for (let j = 12; j >= 0; j--) {
    if (i === j) CLASSES.push(RANKS[i] + RANKS[j]);
    else if (j < i) CLASSES.push(RANKS[i] + RANKS[j] + 's');
    else CLASSES.push(RANKS[j] + RANKS[i] + 'o');
  }
const IDX = new Map(CLASSES.map((c, i) => [c, i]));
const N = CLASSES.length;

function classCombos(cls) {
  const r1 = RANKS.indexOf(cls[0]);
  const r2 = RANKS.indexOf(cls[1]);
  const kind = cls.length === 2 ? 'p' : cls[2];
  const out = [];
  for (let s1 = 0; s1 < 4; s1++)
    for (let s2 = 0; s2 < 4; s2++) {
      if (kind === 'p' && s2 <= s1) continue;
      if (kind === 's' && s1 !== s2) continue;
      if (kind === 'o' && s1 === s2) continue;
      out.push([r1 * 4 + s1, r2 * 4 + s2]);
    }
  return out;
}
const COMBOS = CLASSES.map(classCombos);

// ---- ranges from the CSVs ----
const norm = (s) => s.replace(/\r\n/g, '\n');
const rfiText = norm(readFileSync(join(ROOT, 'content/ranges/30bb/rfi.csv'), 'utf8'));
const bbText = norm(readFileSync(join(ROOT, 'content/ranges/30bb/bb_defence.csv'), 'utf8'));
const cfg = JSON.parse(readFileSync(join(ROOT, 'content/config/30bb.json'), 'utf8'));

const open = {};
for (const line of rfiText.trim().split('\n').slice(1)) {
  const [seat, hand, action, accepted] = line.split(',');
  const acc = accepted.split('|');
  const w = acc.includes('raise') && acc.includes('fold') ? 0.5 : action === 'raise' ? 1 : 0;
  (open[seat] ??= new Float64Array(N))[IDX.get(hand)] = w;
}
const bb = {};
for (const line of bbText.trim().split('\n').slice(1)) {
  const [op, hand, allin, raise, call, fold] = line.split(',');
  const o = (bb[op] ??= { allin: new Float64Array(N), raise: new Float64Array(N), call: new Float64Array(N), fold: new Float64Array(N) });
  const i = IDX.get(hand);
  o.allin[i] = +allin;
  o.raise[i] = +raise;
  o.call[i] = +call;
  o.fold[i] = +fold;
}

// ---- exact compatible-combo counts: COMPAT[h][c] = mean over h's combos of c's combos that share no card ----
const COMPAT = [];
for (let h = 0; h < N; h++) {
  const row = new Float64Array(N);
  for (let c = 0; c < N; c++) {
    let tot = 0;
    for (const [a, b] of COMBOS[h]) for (const [x, y] of COMBOS[c]) if (x !== a && x !== b && y !== a && y !== b) tot++;
    row[c] = tot / COMBOS[h].length;
  }
  COMPAT.push(row);
}

// ---- class vs class matrix ----
const E = Array.from({ length: N }, () => new Float64Array(N));
const deck = new Int32Array(52);
const t0 = Date.now();
for (let h = 0; h < N; h++) {
  E[h][h] = 0.5;
  for (let c = h + 1; c < N; c++) {
    const rng = mulberry32(hashString(`${CLASSES[h]}|${CLASSES[c]}|${TRIALS}`));
    const pairs = [];
    for (const [a, b] of COMBOS[h]) for (const [x, y] of COMBOS[c]) if (x !== a && x !== b && y !== a && y !== b) pairs.push([a, b, x, y]);
    let win = 0;
    for (let t = 0; t < TRIALS; t++) {
      const [h1, h2, v1, v2] = pairs[Math.floor(rng() * pairs.length)];
      let m = 0;
      for (let k = 0; k < 52; k++) if (k !== h1 && k !== h2 && k !== v1 && k !== v2) deck[m++] = k;
      for (let k = 0; k < 5; k++) {
        const j = k + Math.floor(rng() * (m - k));
        const tmp = deck[k];
        deck[k] = deck[j];
        deck[j] = tmp;
      }
      const hs = eval7(h1, h2, deck[0], deck[1], deck[2], deck[3], deck[4]);
      const vs = eval7(v1, v2, deck[0], deck[1], deck[2], deck[3], deck[4]);
      win += hs < vs ? 1 : hs === vs ? 0.5 : 0; // phe: smaller = stronger
    }
    E[h][c] = win / TRIALS;
    E[c][h] = 1 - E[h][c];
  }
  if (h % 20 === 0) console.log(`matrix row ${h}/${N} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
console.log('AA vs 72o', E[IDX.get('AA')][IDX.get('72o')].toFixed(3), ' AKo vs QQ', E[IDX.get('AKo')][IDX.get('QQ')].toFixed(3));

/** Equity of class h vs a range (per-class weights), with card removal. */
function eqVs(h, w) {
  let num = 0;
  let den = 0;
  for (let c = 0; c < N; c++) {
    if (!w[c]) continue;
    const k = w[c] * COMPAT[h][c];
    num += k * E[h][c];
    den += k;
  }
  return den > 0 ? num / den : 0;
}
/** Share of a range (per-class weights) inside a subset (per-class 0/1), with card removal for h. */
function shareIn(h, w, sub) {
  let num = 0;
  let den = 0;
  for (let c = 0; c < N; c++) {
    if (!w[c]) continue;
    const k = w[c] * COMPAT[h][c];
    den += k;
    if (sub[c]) num += k;
  }
  return den > 0 ? num / den : 0;
}

// Prices from the config: the BB jams its whole stack; the opener calls the rest.
const S = cfg.startingStack;
const bbAllInTotal = S - cfg.ante.amount; // BB street total when all-in (ante came from its stack)
const openTo = cfg.openSize.UTG;
if (SEATS.some(seat => cfg.openSize[seat] !== openTo)) throw new Error('Equity generation needs a common opening size');
const jamPot = 2 * bbAllInTotal + cfg.ante.amount + cfg.blinds.sb;
const jamCallPrice = (bbAllInTotal - openTo) / jamPot; // 26.8 / 59.5
const THREE_BET_CONTINUE = 0.4; // between the call price vs 8bb (~33%) and the stack-off price (~45%)

const r3 = (x) => Math.round(x * 1000) / 1000;
const out = {
  $comment:
    'Preflop equity tables for the 30bb charts (all-in equity, seeded Monte Carlo with card removal). Arrays follow the order of "classes". Rebuilt by a local script whenever the range files change; rangesHash records the range files they were built from.',
  version: 1,
  trialsPerPair: TRIALS,
  rangesHash: { rfi: hashString(rfiText), bb: hashString(bbText) },
  params: { jamCallPrice: r3(jamCallPrice), threeBetContinue: THREE_BET_CONTINUE, jamPot, bbAllInTotal },
  classes: CLASSES,
  rfi: {},
  bb: {},
};

for (const seat of SEATS) {
  const defend = new Float64Array(N);
  for (let c = 0; c < N; c++) defend[c] = 1 - bb[seat].fold[c];
  out.rfi[seat] = Array.from({ length: N }, (_, h) => r3(eqVs(h, defend)));
}

for (const op of SEATS) {
  const o = open[op];
  const eq = Array.from({ length: N }, (_, h) => eqVs(h, o));
  const reraise = new Float64Array(N);
  for (let c = 0; c < N; c++) reraise[c] = bb[op].allin[c] + bb[op].raise[c];
  const t = { eq: [], jamFold: [], eqVsJamCall: [], threeBetFold: [], eqVs3betCont: [] };
  for (let h = 0; h < N; h++) {
    const ref = new Float64Array(N);
    for (let c = 0; c < N; c++) ref[c] = Math.max(reraise[c], eq[c] >= eq[h] ? 1 : 0);
    const callJ = new Float64Array(N);
    const cont3 = new Float64Array(N);
    for (let c = 0; c < N; c++) {
      if (!o[c]) continue;
      const e = eqVs(c, ref);
      if (e >= jamCallPrice) callJ[c] = 1;
      if (e >= THREE_BET_CONTINUE) cont3[c] = 1;
    }
    const wJ = o.map((w, c) => w * callJ[c]);
    const w3 = o.map((w, c) => w * cont3[c]);
    t.eq.push(r3(eq[h]));
    t.jamFold.push(r3(1 - shareIn(h, o, callJ)));
    t.eqVsJamCall.push(r3(eqVs(h, wJ)));
    t.threeBetFold.push(r3(1 - shareIn(h, o, cont3)));
    t.eqVs3betCont.push(r3(eqVs(h, w3)));
  }
  out.bb[op] = t;
  const show = (cls) => {
    const i = IDX.get(cls);
    return `${cls} eq ${t.eq[i]} Fj ${t.jamFold[i]} eqJ ${t.eqVsJamCall[i]} F3 ${t.threeBetFold[i]} eq3 ${t.eqVs3betCont[i]}`;
  };
  console.log(op, '|', ['AA', 'TT', 'A5s', 'KTs', '87s', '72o'].map(show).join(' | '));
}

writeFileSync(join(ROOT, 'content/ranges/30bb/preflop-equity.json'), JSON.stringify(out) + '\n');
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
