// Tuning harness for content/strategy/params.json (not part of the normal run): set PF_TUNE to a
// JSON file holding a list of parameter overrides; it prints the anchor table for each.
import { readFileSync, existsSync } from 'node:fs';
import { it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { solveFlop, type FlopSolution } from '../src/strategy/postflop/solve';
import { withParams } from '../src/strategy/postflop/params';

const file = process.env.PF_TUNE ?? '';
const pct = (x: number) => (x * 100).toFixed(0).padStart(3);
function agg(s: FlopSolution) {
  const A = s.tree.ipActs.length; const out: Record<string, number> = {}; let tot = 0;
  s.tree.ipActs.forEach((a) => (out[a.id] = 0));
  for (let i = 0; i < s.ip.n; i++) { tot += s.ip.w[i]; s.tree.ipActs.forEach((a, k) => (out[a.id] += s.ip.w[i] * s.cbet.freq[i * A + k])); }
  for (const k in out) out[k] /= tot;
  return out;
}
function bbAgg(s: FlopSolution, id: string) {
  const k = s.tree.ipActs.findIndex((a) => a.id === id); const B = s.tree.bets[k]!; const L = B.bbActs.length; const out: Record<string, number> = {}; let t = 0;
  B.bbActs.forEach((a) => (out[a.id] = 0));
  for (let j = 0; j < s.bb.n; j++) { t += s.bb.w[j]; B.bbActs.forEach((a, x) => (out[a.id] += s.bb.w[j] * s.bbVs[k]!.freq[j * L + x])); }
  for (const x in out) out[x] /= t;
  return out;
}
const SIZES = ['bet:small', 'bet:medium', 'bet:large'];
it.skipIf(!file || !existsSync(file))('tune', () => {
  const cands = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>[];
  for (const c of cands) {
    const p = withParams(c as never);
    const res: Record<string, Record<string, number>> = {};
    const lines: string[] = [];
    let pass = 0;
    const boards = [['BTN', 'As7h2d'], ['UTG', 'AsKd5c'], ['UTG', 'AhKs8h'], ['UTG', 'AsKsJc'], ['UTG', '9s8d3c'], ['UTG', '8s6d5c'], ['UTG', '7s6s5c']];
    const extra = process.env.PF_HJ ? ['HJ', 'BTN'].flatMap((s) => boards.map(([, b]) => [s, b])).filter(([s, b]) => !(s === 'BTN' && b === 'As7h2d')) : [];
    for (const [seat, b] of [...boards, ...extra, ...(process.env.PF_HJ ? [['UTG', 'As7h2d']] : [])]) {
      const s = solveFlop(seat as 'UTG', parseCards(b), 30, p);
      const a = agg(s);
      res[seat + b] = a;
      const bet = 1 - a.check;
      const sz = SIZES.map((x) => a[x] ?? 0);
      const most = SIZES[sz.indexOf(Math.max(...sz))];
      const r = bbAgg(s, most);
      const xr = (r['raise:3x'] ?? 0) + (r.allin ?? 0);
      let ok = true;
      const key = seat + b;
      if (key === 'BTNAs7h2d') ok = bet >= 0.7 && most === 'bet:small';
      else if (key === 'UTGAsKd5c') ok = bet >= 0.55 && bet <= 0.85 && sz[1] + sz[2] >= sz[0];
      else if (key === 'UTGAhKs8h') ok = bet >= 0.5 && bet <= 0.8 && sz[1] + sz[2] >= sz[0];
      else if (key === 'UTGAsKsJc') ok = bet >= 0.45 && bet <= 0.75 && sz[1] + sz[2] >= sz[0];
      else if (key === 'UTG9s8d3c') ok = bet >= 0.3 && bet <= 0.6 && sz[1] >= Math.max(...sz) - 0.1;
      else if (key === 'UTG8s6d5c' || key === 'UTG7s6s5c') ok = bet <= 0.4 && xr >= 0.15;
      if (seat === 'UTG' || key === 'BTNAs7h2d') pass += ok ? 1 : 0;
      const resp = SIZES.filter((x) => s.tree.ipActs.some((l) => l.id === x)).map((x) => { const q = bbAgg(s, x); return `${x.slice(4, 5)}[f${pct(q.fold)} c${pct(q.call)} x${pct((q['raise:3x'] ?? 0) + (q.allin ?? 0))}]`; }).join(' ');
      lines.push(`${ok ? ' ok ' : 'FAIL'} ${seat.padEnd(3)} ${b} bet${pct(bet)} s${pct(sz[0])} m${pct(sz[1])} l${pct(sz[2])} | ${resp} | re${pct(s.facts.rangeEquityIp)} nut${pct(s.facts.nutShareIp)}/${pct(s.facts.nutShareBb)} osc${pct(s.flags.oscCbet)} ${s.timings.total.toFixed(0)}ms`);
    }
    console.log(`=== ${JSON.stringify(c)}  PASS ${pass}/7\n` + lines.join('\n'));
  }
}, 3600000);
