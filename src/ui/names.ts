/**
 * Human-readable names for ids used across the app (nodes, hand groups, confidence levels, ...).
 * Board type names live in content/boards/board-types.json and are loaded on demand, so the
 * 20 KB file stays out of the first-load bundle.
 */
import type { Focus } from '../session/types';
import type { Confidence, Grade, HandGroup, Module, NodeId, Seat, StrategyResult } from '../strategy/types';
import { humanize } from './format';

export const MODULES: { id: Module; label: string }[] = [
  { id: 'preflop', label: 'Preflop' },
  { id: 'flop', label: 'Flop' },
  { id: 'turn', label: 'Turn' },
  { id: 'hand', label: 'Full hand' },
];

/** Hero seats that can be trained: the three openers and the BB. */
export const TRAINED_SEATS: Seat[] = ['UTG', 'HJ', 'BTN', 'BB'];

export const NODE_NAMES: Record<NodeId, string> = {
  pf_rfi: 'Open or fold',
  pf_bb_vs_open: 'BB vs open',
  flop_cbet: 'Flop c-bet',
  flop_bb_vs_cbet: 'BB vs flop c-bet',
  flop_ip_vs_xr: 'Facing a check-raise',
  turn_barrel: 'Turn barrel',
  turn_bb_vs_barrel: 'BB vs turn barrel',
  turn_delay: 'Turn delayed c-bet',
  turn_bb_probe: 'BB turn probe',
  turn_ip_vs_probe: 'Facing a turn probe',
  turn_ip_vs_xr: 'Facing a turn check-raise',
};

export const nodeName = (id: string): string => (NODE_NAMES as Record<string, string>)[id] ?? humanize(id);

export const MODULE_NAMES: Record<string, string> = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', hand: 'Full hand' };
export const moduleName = (id: string): string => MODULE_NAMES[id] ?? humanize(id);

export const HAND_GROUPS: { id: HandGroup; label: string; color: string }[] = [
  { id: 'value', label: 'Strong value', color: '#2fae6e' },
  { id: 'medium', label: 'Medium made hand', color: '#7fb3e8' },
  { id: 'weak', label: 'Weak showdown', color: '#c9a548' },
  { id: 'draw', label: 'Draw', color: '#b07ce0' },
  { id: 'air', label: 'Air', color: '#5b6672' },
];
export const handGroupName = (id: string): string => HAND_GROUPS.find((g) => g.id === id)?.label ?? humanize(id);

/** "BTNvBB" -> "BTN vs BB". */
export const matchupName = (m: string): string => m.replace(/v(?=[A-Z])/, ' vs ');

/** The matchup from the hero's side: "BB vs BTN", "BTN vs BB". An open is not against one player yet: "BTN opening". */
export function heroMatchup({ node, position, matchup }: { node: string; position: string; matchup: string }): string {
  if (node === 'pf_rfi') return `${position} opening`;
  return `${position} vs ${matchup.split('v').find((seat) => seat !== position)}`;
}

/** What a session trained, from its options (or the copy of them in the log). */
export const sessionLabel = (o: { mode?: unknown; focus?: unknown } | undefined): string =>
  (o?.focus as Focus | undefined)?.label ?? (o?.mode === 'rated' ? 'Rated' : o?.mode === 'practice' ? 'Practice' : '–');

export const EV_LOSS_HELP = "Big blinds given up per 100 spots compared with the best play. 0 is perfect. This isn't your win rate.";

export const GRADE_LABEL: Record<Grade, string> = { best: 'Best', acceptable: 'Acceptable', mistake: 'Mistake' };

export const CONFIDENCE: Record<Confidence, { label: string; help: string }> = {
  clear: {
    label: 'Clear-cut',
    help: 'Clear-cut: well inside the chart. Learn this one as a rule.',
  },
  standard: {
    label: 'Standard',
    help: 'Standard: the usual answer for this kind of hand, by a fair margin.',
  },
  close: {
    label: 'Close',
    help: 'Close: near the edge of the chart, where small details can change the answer. Focus on the reasoning.',
  },
  uncertain: {
    label: 'Rare spot',
    help: "Rare spot: with good play on both sides, this line hardly ever happens. Learn the idea and don't rely on the exact numbers.",
  },
};

/** Solver answers rate how consistently the solver plays the hand, not the EV gap (which is usually tiny). */
export const SOLVER_CONFIDENCE_HELP: Record<Exclude<Confidence, 'uncertain'>, string> = {
  clear: 'Clear-cut: the solver plays this hand this way (check or bet; fold, call or raise) at least 90% of the time. Learn it as a rule, even when the EV difference is small. The bet size can still be close.',
  standard: 'Standard: the solver plays this hand this way 70-90% of the time.',
  close: 'Close: the solver mixes with this hand, so more than one kind of play is part of the strategy. Focus on the reasoning.',
};
/** Same, for a mistake: how rarely the solver plays the hand the way chosen. */
export const SOLVER_MISTAKE_HELP: Record<Exclude<Confidence, 'uncertain'>, string> = {
  clear: 'Clear-cut: the solver almost never plays this hand the way you chose (at most 10% of the time, any size).',
  standard: 'Standard: the solver rarely plays this hand the way you chose (at most 30% of the time, any size).',
  close: 'Close: the solver often plays this hand this way, but not at this size.',
};

/** Label and help for a confidence level, worded for the answer's source. */
export function confidenceInfo(conf: Confidence, source: string, mistake = false): { label: string; help: string } {
  const base = CONFIDENCE[conf] ?? CONFIDENCE.standard;
  if (source !== 'solver' || conf === 'uncertain') return base;
  return { label: base.label, help: (mistake ? SOLVER_MISTAKE_HELP : SOLVER_CONFIDENCE_HELP)[conf] };
}

/** Where an answer comes from. */
export function sourceLabel({ source, node }: Pick<StrategyResult, 'source' | 'node'>): string {
  if (source === 'solver') return 'Solver output';
  return `Chart answer${node === 'pf_bb_vs_open' ? ' (BB ranges unverified)' : ''}; bb loss is a rough estimate`;
}

/** Colour for an action id, used by the action table and the "by action" range grid. */
export function actionColor(id: string): string {
  if (id === 'fold') return '#55626f';
  if (id === 'check' || id === 'call') return '#3a7bd5';
  if (id === 'allin') return '#8b1e1e';
  if (id.endsWith(':small') || id === 'raise:open') return '#e0864a';
  if (id.endsWith(':medium') || id === 'raise:3bet') return '#d9603f';
  if (id.endsWith(':large') || id === 'raise:3x') return '#c23b3b';
  return '#d0503d';
}

/** Readable action id when no label is at hand: "bet:small" -> "Bet small", "raise:3bet" -> "3-bet". */
export function actionIdLabel(id: string): string {
  const [kind, size] = id.split(':');
  if (kind === 'allin') return 'All-in';
  if (kind === 'raise' && size === 'open') return 'Open';
  if (kind === 'raise' && size === '3bet') return '3-bet';
  if (kind === 'raise' && size === '3x') return 'Raise 3x';
  return humanize(size ? `${kind} ${size}` : kind);
}

// ---- board type names (lazy) ----

interface BoardTypeInfo {
  id: string;
  name: string;
  description?: string;
}

let boardTypes: BoardTypeInfo[] | null = null;
let boardTypesPromise: Promise<BoardTypeInfo[]> | null = null;

/** Loads the board type list (id, name, description) once. */
export function loadBoardTypes(): Promise<BoardTypeInfo[]> {
  if (boardTypes) return Promise.resolve(boardTypes);
  boardTypesPromise ??= import('../../content/boards/board-types.json').then((m) => {
    const data = (m.default ?? m) as { types: BoardTypeInfo[] };
    boardTypes = data.types.map((t) => ({ id: t.id, name: t.name, description: t.description }));
    return boardTypes;
  });
  return boardTypesPromise;
}

/** Board type name if loaded, otherwise a readable form of the id. */
export function boardTypeName(id: string | undefined): string {
  if (!id) return '';
  return boardTypes?.find((t) => t.id === id)?.name ?? humanize(id);
}

/** Readable concept label from decision dimensions, used where no concept name was stored. */
export function conceptLabelFromDims(dims: { module?: string; node?: string; position?: string; matchup?: string; boardType?: string; handGroup?: string }): string {
  const parts: string[] = [];
  if (dims.matchup) parts.push(matchupName(dims.matchup));
  else if (dims.position) parts.push(dims.position);
  if (dims.node) parts.push(nodeName(dims.node));
  if (dims.boardType) parts.push(boardTypeName(dims.boardType));
  if (dims.handGroup) parts.push(handGroupName(dims.handGroup).toLowerCase());
  return parts.join(' · ');
}
