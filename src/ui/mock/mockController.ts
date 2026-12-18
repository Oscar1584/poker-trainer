/**
 * Demo session controller, used only while the real session engine is not part of the build.
 * It deals a fixed set of hand-made spots with made-up EVs, but uses the real chip accounting,
 * the real option list (legalActions) and the real grading rule, so the UI behaves exactly as it
 * will with real answers. Nothing is written to the event log. The UI shows a "Demo data" banner
 * whenever this controller is active.
 */
import { parseCards } from '../../core/cards';
import { CLASS_COMBOS, GRID, handClassOf } from '../../core/hands';
import { bbCallingRange, openingRange, type RfiSeat } from '../../core/rangedata';
import { hashString, mulberry32 } from '../../core/rng';
import { legalActions } from '../../strategy/actions';
import { configFor, replay, round2, spotId, srpPreflopHistory } from '../../strategy/game';
import { confidenceFromGap, freqsFromEvs, gradeAction } from '../../strategy/grade';
import type { ActionEval, ActionId, HandGroup, HistoryItem, Module, NodeId, RangeCell, Seat, Spot, StrategyResult } from '../../strategy/types';
import type {
  Feedback,
  GuidedQuestion,
  PresentedSpot,
  SessionController,
  SessionOptions,
  SessionSummary,
  SpotContext,
} from '../../session/types';
import { historyLines, spotToTableView } from '../tableView';

interface Template {
  module: Module;
  node: NodeId;
  opener: RfiSeat;
  hero: Seat;
  cards: string;
  board: string;
  /** Postflop actions after the preflop open + call. */
  post?: (pot: number) => HistoryItem[];
  /** Made-up EVs (bb, relative to folding) per action id; missing actions get a lower value. */
  evs: Record<string, number>;
  boardType?: string;
  boardTypeName?: string;
  handGroup: string;
  handClass: string;
  equity: number;
  rangeEquity?: [number, number];
}

const TEMPLATES: Template[] = [
  {
    module: 'preflop', node: 'pf_rfi', opener: 'BTN', hero: 'BTN', cards: 'Kd9c', board: '',
    evs: { fold: 0, 'raise:open': 0.38 }, handGroup: 'playable', handClass: 'K9o', equity: 0.55,
  },
  {
    module: 'flop', node: 'flop_cbet', opener: 'BTN', hero: 'BTN', cards: 'Jh9h', board: 'As7d2c',
    post: () => [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }],
    evs: { check: 1.12, 'bet:small': 1.31, 'bet:medium': 1.18, 'bet:large': 0.97 },
    boardType: 'ace_high_rainbow', boardTypeName: 'Ace-high, dry', handGroup: 'air', handClass: 'jack high, no draw', equity: 0.27, rangeEquity: [0.58, 0.42],
  },
  {
    module: 'flop', node: 'flop_bb_vs_cbet', opener: 'UTG', hero: 'BB', cards: '8s7s', board: 'Kh6s5d',
    post: (pot) => [
      { street: 'flop', seat: 'BB', action: { kind: 'check' } },
      { street: 'flop', seat: 'UTG', action: { kind: 'bet', size: 'small', to: round2(0.33 * pot) } },
    ],
    evs: { fold: 0, call: 1.46, 'raise:3x': 1.52, allin: 0.6 },
    boardType: 'king_high_rainbow', boardTypeName: 'King-high, dry', handGroup: 'draw', handClass: 'open-ended straight draw', equity: 0.41, rangeEquity: [0.44, 0.56],
  },
  {
    module: 'preflop', node: 'pf_bb_vs_open', opener: 'HJ', hero: 'BB', cards: 'Ah4h', board: '',
    evs: { fold: 0, call: 0.92, 'raise:3bet': 0.71, allin: 0.35 }, handGroup: 'suited ace', handClass: 'A4s', equity: 0.47,
  },
  {
    module: 'flop', node: 'flop_cbet', opener: 'UTG', hero: 'UTG', cards: 'QcQd', board: 'Jh9h8c',
    post: () => [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }],
    evs: { check: 2.95, 'bet:small': 2.71, 'bet:medium': 2.88, 'bet:large': 2.84 },
    boardType: 'high_connected', boardTypeName: 'High and connected', handGroup: 'medium', handClass: 'overpair', equity: 0.58, rangeEquity: [0.49, 0.51],
  },
  {
    module: 'flop', node: 'flop_ip_vs_xr', opener: 'BTN', hero: 'BTN', cards: 'KsTs', board: 'Ts6h3d',
    post: (pot) => {
      const b = round2(0.33 * pot);
      return [
        { street: 'flop', seat: 'BB', action: { kind: 'check' } },
        { street: 'flop', seat: 'BTN', action: { kind: 'bet', size: 'small', to: b } },
        { street: 'flop', seat: 'BB', action: { kind: 'raise', size: '3x', to: round2(3 * b) } },
      ];
    },
    evs: { fold: 0, call: 3.4, allin: 4.6 },
    boardType: 'middle_gapped_rainbow', boardTypeName: 'Middle cards, gapped, dry', handGroup: 'value', handClass: 'top pair, good kicker', equity: 0.62, rangeEquity: [0.38, 0.62],
  },
];

const GROUPS: HandGroup[] = ['value', 'medium', 'weak', 'draw', 'air'];

function buildSpot(t: Template): Spot {
  const cfg = configFor(30);
  const pre = t.node === 'pf_rfi' ? srpPreflopHistory(cfg, t.opener, 'none').filter((h) => h.seat !== t.opener && isBefore(h.seat, t.opener)) : srpPreflopHistory(cfg, t.opener, t.node === 'pf_bb_vs_open' ? 'none' : 'call');
  const potAfterPre = replay(cfg, pre).pot;
  const history = [...pre, ...(t.post ? t.post(potAfterPre) : [])];
  const st = replay(cfg, history);
  const villain = t.hero === t.opener ? 'BB' : t.opener;
  const heroIn = st.street === streetOf(t.board) ? (st.streetBets[t.hero] ?? 0) : 0;
  const villIn = st.street === streetOf(t.board) ? (st.streetBets[villain] ?? 0) : 0;
  const base: Omit<Spot, 'id'> = {
    node: t.node,
    depth: 30,
    opener: t.opener,
    defender: 'BB',
    hero: t.hero,
    heroCards: parseCards(t.cards) as [number, number],
    board: t.board ? parseCards(t.board) : [],
    history,
    pot: st.pot,
    stacks: { [t.hero]: st.stacks[t.hero], [villain]: st.stacks[villain] },
    toCall: round2(Math.max(0, villIn - heroIn)),
  };
  return { ...base, id: spotId(base) };
}

const ORDER: Seat[] = ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const isBefore = (a: Seat, b: Seat) => ORDER.indexOf(a) < ORDER.indexOf(b);
const streetOf = (board: string) => (board.length === 0 ? 'preflop' : board.length === 6 ? 'flop' : 'turn');

/** Rough class strength 0..1 from the grid position (pairs and high cards first); demo only. */
function classStrength(cls: string): number {
  const R = '23456789TJQKA';
  const a = R.indexOf(cls[0]);
  const b = R.indexOf(cls[1]);
  const pair = a === b ? 0.35 : 0;
  const suited = cls[2] === 's' ? 0.06 : 0;
  return Math.min(1, (a + b) / 24 * 0.6 + pair + suited);
}

function demoRangeDisplay(label: string, weights: Float64Array, actionIds: ActionId[] | null, seed: number, withHit: boolean) {
  const rng = mulberry32(seed);
  const classes: Record<string, RangeCell> = {};
  for (const cls of GRID.flat()) {
    const combos = CLASS_COMBOS.get(cls)!;
    const w = weights[combos[0]];
    if (w <= 0) {
      classes[cls] = { weight: 0 };
      continue;
    }
    const s = classStrength(cls);
    const cell: RangeCell = { weight: w };
    if (actionIds && actionIds.length) {
      const acts: Record<string, number> = {};
      const passive = actionIds.find((id) => id === 'check' || id === 'call') ?? actionIds[0];
      const aggr = actionIds.filter((id) => id !== passive && id !== 'fold');
      const pAggr = Math.max(0, Math.min(1, s * 1.1 - 0.15 + (rng() - 0.5) * 0.3));
      acts[passive] = 1 - pAggr;
      if (aggr.length) acts[aggr[Math.floor(rng() * aggr.length)]] = pAggr;
      else acts[passive] = 1;
      cell.actions = acts;
    }
    if (withHit) {
      const hit: Partial<Record<HandGroup, number>> = {};
      let left = 1;
      for (const g of GROUPS) {
        const share = g === 'air' ? left : Math.min(left, rng() * (g === 'value' ? s : 0.5));
        if (share > 0.001) hit[g] = share;
        left -= share;
      }
      cell.hit = hit;
    }
    classes[cls] = cell;
  }
  return { label, classes };
}

function demoStrategy(t: Template, spot: Spot, legalIds: ActionId[]): StrategyResult {
  const evs = legalIds.map((id) => t.evs[id] ?? Math.min(...Object.values(t.evs)) - 0.4);
  const freqs = freqsFromEvs(evs, spot.pot);
  const actions: ActionEval[] = legalActions(spot).map((a, i) => ({ id: a.id, action: a.action, label: a.label, ev: evs[i], freq: freqs[i] }));
  actions.sort((a, b) => b.ev - a.ev);
  const heroRange = t.hero === 'BB' ? bbCallingRange(t.opener) : openingRange(t.opener);
  const villRange = t.hero === 'BB' ? openingRange(t.opener) : bbCallingRange(t.opener);
  const post = t.module !== 'preflop';
  const villainSeat = t.hero === 'BB' ? t.opener : 'BB';
  return {
    spotId: spot.id,
    node: spot.node,
    actions,
    bestId: actions[0].id,
    confidence: confidenceFromGap(actions, spot.pot),
    facts: {
      heroEquity: t.equity,
      heroHandClass: t.handClass,
      rangeEquity: t.rangeEquity ? { hero: t.rangeEquity[0], villain: t.rangeEquity[1] } : undefined,
      boardType: t.boardType,
      spr: spotToTableView(spot).spr,
    },
    reasons: [],
    source: post ? 'model-v1' : 'chart',
    contentVersion: 'demo',
    display: {
      hero: demoRangeDisplay(`${t.hero} range here (demo)`, heroRange, legalIds, hashString(spot.id), post),
      villain: demoRangeDisplay(`${villainSeat} range here (demo)`, villRange, null, hashString(spot.id + 'v'), post),
    },
  };
}

function guidedFor(t: Template): GuidedQuestion[] {
  if (t.module === 'preflop') {
    return [
      {
        id: 'hand_wants',
        prompt: `Is ${handClassOf(parseCards(t.cards)[0], parseCards(t.cards)[1])} part of the ${t.hero === 'BB' ? 'BB defence' : `${t.hero} opening`} range?`,
        options: [
          { id: 'yes', label: 'Yes' },
          { id: 'mixed', label: 'Sometimes' },
          { id: 'no', label: 'No' },
        ],
        correctId: 'yes',
        explain: 'It continues: the hand has enough equity and playability at 30bb. (Demo explanation.)',
      },
    ];
  }
  const heroAdv = (t.rangeEquity?.[0] ?? 0.5) >= 0.5;
  return [
    {
      id: 'range_adv',
      prompt: 'Who has the range advantage on this board?',
      options: [
        { id: 'hero', label: 'Me' },
        { id: 'even', label: 'About even' },
        { id: 'villain', label: 'Opponent' },
      ],
      correctId: heroAdv ? 'hero' : 'villain',
      explain: `Range equity is ${Math.round((t.rangeEquity?.[0] ?? 0.5) * 100)}% for you. (Demo numbers.)`,
    },
    {
      id: 'hand_wants',
      prompt: 'What does your hand want?',
      options: [
        { id: 'value', label: 'Value' },
        { id: 'protection', label: 'Protection / deny equity' },
        { id: 'bluff', label: 'Fold equity' },
        { id: 'showdown', label: 'Cheap showdown' },
      ],
      correctId: t.handGroup === 'value' ? 'value' : t.handGroup === 'air' || t.handGroup === 'draw' ? 'bluff' : 'protection',
      explain: `You have ${t.handClass} with about ${Math.round(t.equity * 100)}% equity against the opponent's range. (Demo numbers.)`,
    },
  ];
}

export function createMockSession(options: SessionOptions): SessionController {
  const sessionId = `demo-${hashString(JSON.stringify(options)).toString(36)}`;
  const startedAt = Date.now();
  const pool = TEMPLATES.filter((t) => options.modules.includes(t.module) && (!options.positions?.length || options.positions.includes(t.hero)));
  const list = pool.length ? pool : TEMPLATES;
  const max = options.maxSpots ?? 12;
  let index = 0;
  let current: { t: Template; presented: PresentedSpot; strategy: Promise<StrategyResult> } | null = null;
  let rating = 1500;
  const ratingStart = rating;
  const answers: Feedback[] = [];
  let flagged = 0;
  let endedAt: number | undefined;

  const summary = (): SessionSummary => {
    const counted = answers;
    const evLoss = counted.reduce((s, f) => s + f.grade.evLoss, 0);
    const byConcept = new Map<string, { conceptKey: string; conceptName: string; evLoss: number; count: number }>();
    for (const f of counted) {
      if (f.grade.evLoss <= 0) continue;
      const k = f.presented.context.conceptKey;
      const e = byConcept.get(k) ?? { conceptKey: k, conceptName: f.presented.context.conceptName, evLoss: 0, count: 0 };
      e.evLoss += f.grade.evLoss;
      e.count++;
      byConcept.set(k, e);
    }
    return {
      sessionId,
      startedAt,
      endedAt,
      decisions: counted.length,
      best: counted.filter((f) => f.grade.grade === 'best').length,
      acceptable: counted.filter((f) => f.grade.grade === 'acceptable').length,
      mistakes: counted.filter((f) => f.grade.grade === 'mistake').length,
      evLoss,
      evLossPer100: counted.length ? (100 * evLoss) / counted.length : 0,
      ratingStart: options.mode === 'rated' ? ratingStart : undefined,
      ratingEnd: options.mode === 'rated' ? rating : undefined,
      topLeaks: [...byConcept.values()].sort((a, b) => b.evLoss - a.evLoss).slice(0, 3),
      flagged,
      dueTomorrow: 4,
      newIntroduced: Math.min(options.newPerDay ?? counted.length, counted.length),
    };
  };

  return {
    sessionId,
    options,
    async next() {
      const elapsedMin = (Date.now() - startedAt) / 60000;
      if (index >= max || (options.lengthMinutes && elapsedMin >= options.lengthMinutes)) return null;
      const t = list[index % list.length];
      const spot = buildSpot(t);
      const legal = legalActions(spot);
      const matchup = `${t.opener} vs BB`;
      const context: SpotContext = {
        module: t.module,
        matchup,
        heroRole: t.hero === t.opener ? 'raiser' : 'defender',
        boardType: t.boardType,
        boardTypeName: t.boardTypeName,
        conceptKey: `demo|${t.node}|${t.opener}|${t.boardType ?? ''}|${t.handGroup}`,
        conceptName: [`${t.hero} ${t.node.replace(/_/g, ' ')}`, t.boardTypeName, t.handGroup].filter(Boolean).join(' · '),
      };
      const presented: PresentedSpot = {
        spot,
        legal,
        variant: options.mode === 'rated' ? 'rated' : index < (options.newPerDay ?? 3) ? 'new' : 'review',
        context,
        table: spotToTableView(spot),
        historyText: historyLines(spot),
        guided: options.style === 'guided' ? guidedFor(t) : [],
        index: index + 1,
      };
      index++;
      // Simulate background computation so the UI's "computing" state can be seen.
      const strategy = new Promise<StrategyResult>((res) => setTimeout(() => res(demoStrategy(t, spot, legal.map((l) => l.id))), 700));
      current = { t, presented, strategy };
      return presented;
    },
    strategy() {
      if (!current) return Promise.reject(new Error('No current spot'));
      return current.strategy;
    },
    async answer(actionId, _answerMs, guidedAnswers) {
      if (!current) throw new Error('No current spot');
      const result = await current.strategy;
      const grade = gradeAction(result, actionId, current.presented.spot.pot);
      const best = result.actions.find((a) => a.id === result.bestId)!;
      const mine = result.actions.find((a) => a.id === actionId)!;
      const before = rating;
      if (options.mode === 'rated') rating += grade.grade === 'best' ? 9 : grade.grade === 'acceptable' ? 3 : -11;
      const eq = Math.round(current.t.equity * 100);
      const fb: Feedback = {
        presented: current.presented,
        grade,
        result,
        guidedAnswers,
        ratingBefore: options.mode === 'rated' ? before : undefined,
        ratingAfter: options.mode === 'rated' ? rating : undefined,
        explanation: {
          headline:
            grade.grade === 'best'
              ? `Best: ${best.label}.`
              : `Best: ${best.label}. You chose ${mine.label.toLowerCase()}: ${grade.grade} (−${grade.evLoss.toFixed(2)}bb).`,
          short: [
            `You hold ${current.t.handClass} with about ${eq}% equity against the opponent's range.`,
            current.t.rangeEquity
              ? `Your range has ${Math.round(current.t.rangeEquity[0] * 100)}% of the equity on this board, so ${current.t.rangeEquity[0] >= 0.5 ? 'you can bet often' : 'the opponent is the one with the edge'}.`
              : `At 30bb the pot is ${current.presented.table.pot.toFixed(1)}bb before you act.`,
            `${best.label} is worth ${best.ev.toFixed(2)}bb here; ${mine.label.toLowerCase()} is worth ${mine.ev.toFixed(2)}bb.`,
          ],
          detail: [
            'These are demo numbers: the real strategy engine is not part of this build yet.',
            'In the real trainer every number here comes from the same computed result as the grade.',
          ],
          yourChoice: grade.grade === 'best' ? 'You picked the highest-EV option.' : `Your choice gives up ${grade.evLoss.toFixed(2)}bb on average compared with ${best.label.toLowerCase()}.`,
          caveats: ['Demo data, not a real answer'],
        },
      };
      answers.push(fb);
      return fb;
    },
    async flag(note) {
      flagged++;
      console.info('Demo flag (not stored):', note);
    },
    summary,
    async end() {
      endedAt = Date.now();
      return summary();
    },
  };
}
