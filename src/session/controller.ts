import contentVersionFile from '../../content/version.json';
import { classifyFlop } from '../core/board';
import type { Card } from '../core/cards';
import { classifyHand } from '../core/handclass';
import { comboIndex, handClassOf } from '../core/hands';
import { rngFromString, shuffle, type Rng } from '../core/rng';
import { createEvent, effectiveWeight, weightFor, type DecisionDims, type DecisionEvent, type EventContext, type PokerEvent } from '../data/events';
import { DEFAULT_DIFFICULTY_SEED, newDifficulty, spotOpponent, updateDifficulty } from '../learn/difficulty';
import { newConceptState, scheduleConcept } from '../learn/fsrs';
import { DEFAULT_TAU, gradeScore, rateDecision } from '../learn/glicko2';
import { DAY_MS, deriveState, type DerivedState, type UtcOffset } from '../learn/derive';
import {
  boardTypeName,
  type ConceptFilter,
  conceptName,
  flopConceptKey,
  matchupId,
  matchupLabel,
  parseConceptKey,
  preflopConceptKeyForSpot,
  preflopGroupOf,
  TURN_CONCEPT_TAG_NAMES,
  turnConceptKey,
  turnConceptTag,
} from '../spots/concepts';
import { availableModules, trainedOpeners } from '../spots/curriculum';
import { solvedDeck } from '../spots/solved';
import { generateSpot, type GeneratedSpot, streetOfBoard } from '../spots/generate';
import { dayStartOf, instructiveness, interleave, planPractice, PracticeQueue, type QueueItem, RatedPicker, ratedCandidates } from '../spots/select';
import { legalActions } from '../strategy/actions';
import { gradeAction } from '../strategy/grade';
import type { PostflopModelApi } from '../strategy/postflop/context';
import { explainPreflop } from '../strategy/preflop';
import type { ActionId, GradeResult, HandGroup, HistoryItem, Module, Spot, StrategyResult, Street } from '../strategy/types';
import { dealHand, FullHand, HAND_END_MESSAGES, type HandSetup, handMatchups, type PendingDecision, type SpotAnswer } from './fullHand';
import { guidedQuestions } from './guided';
import { historyText } from './historyText';
import { tableView } from './tableView';
import type {
  Explanation,
  Feedback,
  HandDecisionRow,
  HandEnd,
  PresentedSpot,
  SessionController,
  SessionOptions,
  SessionSummary,
  SpotContext,
} from './types';

/*
 * Session controller: picks spots (practice: FSRS due + new concepts with exact relearn after a
 * mistake; rated: fresh spots from introduced concepts), computes the strategy in the background,
 * grades answers, writes events and keeps the running summary.
 *
 * Everything random is seeded: each queue item deals its cards from its own RNG stream derived
 * from (seed, item id), so background prefetching never changes which spots are dealt.
 *
 * Full-hand mode ('hand' module, see fullHand.ts): when 'hand' is among the chosen modules (and the
 * model answers the turn), the session plays whole hands instead of single spots, and the other
 * modules are ignored. Each hero decision is a normal graded decision with its normal concept key
 * (FSRS and rating as usual, weight 0.5 in practice and 1 in rated, no exact repeat); the event
 * carries the hand id. After a best or acceptable answer the hand goes on with the hero's action,
 * after a mistake with the best action. Limits are checked between hands, so a hand in progress
 * always finishes.
 */

export interface SessionDb {
  append(event: PokerEvent): Promise<unknown>;
  all(): Promise<readonly unknown[]>;
}

export type ExplainFn = (result: StrategyResult, grade: GradeResult, spot: Spot) => Explanation;

export interface SessionDeps {
  getStrategy: (spot: Spot) => Promise<StrategyResult>;
  model: PostflopModelApi;
  db: SessionDb;
  now: () => number;
  seed: number;
  device?: string;
  contentVersion?: string;
  /** Postflop explanations (src/strategy/postflop/explain.ts in the app). A plain fallback is used when absent. */
  explainPostflop?: ExplainFn;
  /** Local time offset for "today" (new-per-day limit, due tomorrow). Default UTC. */
  utcOffsetMinutes?: UtcOffset;
  sessionId?: string;
  /**
   * Full-hand mode: answers for follow-up spots that are not trained nodes (e.g. the BB facing an
   * all-in over its own check-raise), played by the trainer for the hero and sampled for the
   * villain. Without it a simple pot-odds rule is used.
   */
  untrainedStrategy?: (spot: Spot) => Promise<SpotAnswer>;
  /**
   * Full-hand mode: the villain's options at trained postflop nodes without facts or explanations
   * (cheaper than getStrategy, same numbers). getStrategy is used when absent.
   */
  actions?: (spot: Spot) => Promise<SpotAnswer>;
  /** Streets the model answers (default: src/strategy/capabilities.ts). Full hands need the turn. For the demo session and tests. */
  modelStreets?: readonly Street[];
}

export type EndReason = 'time' | 'spots' | 'user';

export interface SessionStatus {
  started: boolean;
  ended: boolean;
  endReason?: EndReason;
  /** Practice: nothing left in the queue (more new concepts may still be available). */
  exhausted: boolean;
  /** Rated: no introduced concepts match the filters. */
  nothingToRate: boolean;
  queued: number;
  answered: number;
}

export interface TrainerSession extends SessionController {
  /** Resolves once the event log is loaded and the queue is built. */
  ready(): Promise<void>;
  status(): SessionStatus;
  /** Practice: new concepts beyond today's limit that could still be added. */
  moreNewAvailable(): number;
  /** Practice: adds up to `count` more new concepts (default: newPerDay). Returns how many were added. */
  continueWithNew(count?: number): number;
}

/** Postflop instructiveness re-draws: at most this many deals per spot. */
export const MAX_INSTRUCTIVE_TRIES = 3;

interface Prepared {
  item: QueueItem;
  gen: GeneratedSpot;
  resultP: Promise<StrategyResult>;
}

interface Current extends Prepared {
  presented: PresentedSpot;
  answered: boolean;
  chosen?: ActionId;
  /** The answer being recorded (a second tap gets the same result instead of a second decision). */
  answerP?: Promise<Feedback>;
  /** Set when the strategy for the spot failed (full-hand mode then ends the hand on the next deal). */
  failed?: boolean;
}

interface SessionDecision {
  conceptKey: string;
  grade: GradeResult['grade'];
  evLoss: number;
  weight: number;
  variant: QueueItem['variant'];
}

interface Source {
  /** Next item, or null when nothing is left. */
  take(now: number): QueueItem | null;
  /** The item `take` would return next (for prefetching), without consuming it. */
  peek(now: number): QueueItem | null;
  remaining(): number;
}

export function createSession(options: SessionOptions, deps: SessionDeps): TrainerSession {
  // Guided questions can give the answer away, so Rated always plays Quick.
  if (options.mode === 'rated' && options.style !== 'quick') options = { ...options, style: 'quick' };
  const startedAt = deps.now();
  const sessionId = deps.sessionId ?? `s-${startedAt.toString(36)}-${(deps.seed >>> 0).toString(36)}`;
  const contentVersion = deps.contentVersion ?? contentVersionFile.contentVersion;
  const ctx: EventContext = { device: deps.device ?? 'local', sessionId, contentVersion };
  const modules = options.modules.filter((m): m is Module => m !== 'hand' && availableModules().includes(m));
  const handAvailable = deps.modelStreets ? deps.modelStreets.includes('turn') : availableModules().includes('hand');
  const handMode = options.modules.includes('hand') && handAvailable;
  const filter: ConceptFilter = { modules, positions: options.positions, boardTypes: options.boardTypes };
  // Only modules that can't be dealt yet were chosen (e.g. full hand): there is nothing to show.
  // (An empty module list in a filter would mean "all modules".)
  const noModules = modules.length === 0;
  const queueRng: Rng = rngFromString(`${deps.seed}|queue`);
  const pickRng: Rng = rngFromString(`${deps.seed}|rated`);
  const itemRng = (uid: string, attempt: number): Rng => rngFromString(`${deps.seed}|${uid}|${attempt}`);

  let events: unknown[] = [];
  let derived: DerivedState;
  let ratingStart = 1500;
  let source: Source;
  let practiceQueue: PracticeQueue | null = null;
  let picker: RatedPicker | null = null;
  let moreNew: string[] = [];
  let nothingToRate = false;
  let exhausted = false;
  let ended = false;
  let endReason: EndReason | undefined;
  let endedAt: number | undefined;
  let endSummary: SessionSummary | null = null;
  let current: Current | null = null;
  let index = 0;
  let flagged = 0;
  const decisions: SessionDecision[] = [];
  const prefetched = new Map<string, Promise<Prepared | null>>();
  // Full-hand mode
  let hand: FullHand | null = null;
  let handId = '';
  let handNo = 0;
  let handRows: HandDecisionRow[] = [];
  let handNext: Promise<Prepared> | null = null;

  const init = (async () => {
    events = [...(await deps.db.all())];
    const now = deps.now();
    derived = deriveState(events, { now });
    ratingStart = derived.ratings.overall.rating.r;
    if (handMode) {
      const none = handMatchups(options.positions, options.depth).length === 0;
      source = { take: () => null, peek: () => null, remaining: () => (none ? 0 : Infinity) };
    } else if (options.mode === 'practice') {
      const plan = planPractice({ derived, now, newPerDay: options.newPerDay, filter, utcOffsetMinutes: deps.utcOffsetMinutes, curriculum: noModules ? [] : undefined });
      moreNew = plan.moreNew;
      // Random order, so every session starts somewhere different.
      const q = new PracticeQueue(interleave(shuffle(queueRng, [...plan.due]), shuffle(queueRng, [...plan.fresh])), queueRng);
      practiceQueue = q;
      // With no new-concept cap the session never runs dry: once the queue is empty, it deals the
      // filtered concepts again in a new random order.
      let refilledAt = -1;
      const refill = (): QueueItem | null => {
        if (options.newPerDay !== undefined) return null;
        const keys = plan.pool.filter((k) => !undealable.has(k));
        // Nothing was dealt since the last refill: none of these can be dealt now, so stop.
        if (!keys.length || refilledAt === index) return null;
        refilledAt = index;
        q.append(shuffle(queueRng, keys), 'review');
        return q.next();
      };
      source = {
        take: () => q.next() ?? refill(),
        peek: () => q.peek() ?? null,
        remaining: () => q.length,
      };
    } else {
      const cands = noModules ? [] : ratedCandidates(derived, filter);
      nothingToRate = cands.length === 0;
      const p = new RatedPicker(cands, derived.decisions, pickRng);
      picker = p;
      let upcoming: QueueItem | null = null;
      let n = 0;
      const pick = (now: number): QueueItem | null => {
        const k = p.next(now);
        return k ? { uid: `r${n++}`, conceptKey: k, variant: 'rated' } : null;
      };
      source = {
        take: (now) => {
          const it = upcoming ?? pick(now);
          upcoming = null;
          return it;
        },
        peek: (now) => (upcoming ??= pick(now)),
        remaining: () => (cands.length ? Infinity : 0),
      };
    }
    await append(createEvent({ kind: 'session_start', settings: { ...options, seed: deps.seed, contentVersion } }, ctx, startedAt));
  })();
  // Keep an init failure from surfacing as an unhandled rejection; callers see it on their next call.
  init.catch(() => undefined);

  async function append(e: PokerEvent): Promise<void> {
    await deps.db.append(e);
    events.push(e);
  }

  const safeStrategy = (spot: Spot): Promise<StrategyResult> => {
    const p = deps.getStrategy(spot);
    p.catch(() => undefined); // an unused background result must not become an unhandled rejection
    return p;
  };

  /** Deals the item's spot (with instructive re-draws for postflop) and starts its strategy. */
  const undealable = new Set<string>();
  async function prepare(item: QueueItem): Promise<Prepared | null> {
    if (item.repeat) {
      const r = item.repeat.result;
      return { item, gen: item.repeat.generated, resultP: r ? Promise.resolve(r) : safeStrategy(item.repeat.generated.spot) };
    }
    const isPreflop = parseConceptKey(item.conceptKey).module === 'preflop';
    let best: { gen: GeneratedSpot; result: StrategyResult; score: number } | null = null;
    for (let attempt = 0; attempt < MAX_INSTRUCTIVE_TRIES; attempt++) {
      const rng = itemRng(item.uid, attempt);
      let gen: GeneratedSpot;
      try {
        gen = await generateSpot({ concept: item.conceptKey, rng, model: deps.model, depth: options.depth ?? 30 });
      } catch {
        // The model had no hand of this group on any dealt board: another attempt would only burn
        // more solves, so give up on the concept for this session.
        undealable.add(item.conceptKey);
        break;
      }
      if (isPreflop) return { item, gen, resultP: safeStrategy(gen.spot) };
      let result: StrategyResult;
      try {
        result = await deps.getStrategy(gen.spot);
      } catch {
        continue; // the strategy could not be computed for this deal: try another one
      }
      const score = instructiveness(result, gen.spot.pot);
      if (!best || score > best.score) best = { gen, result, score };
      if (rng() < score) break;
    }
    if (!best) return null;
    return { item, gen: best.gen, resultP: Promise.resolve(best.result) };
  }

  function prepareCached(item: QueueItem): Promise<Prepared | null> {
    let p = prefetched.get(item.uid);
    if (!p) {
      p = prepare(item);
      p.catch(() => undefined);
    }
    prefetched.delete(item.uid);
    return p;
  }

  function prefetchNext(): void {
    if (ended) return;
    const it = source.peek(deps.now());
    if (!it || it.repeat || prefetched.has(it.uid)) return;
    const p = prepare(it);
    p.catch(() => undefined);
    prefetched.set(it.uid, p);
  }

  function contextFor(gen: GeneratedSpot, conceptKey: string): SpotContext {
    const p = parseConceptKey(conceptKey);
    const c: SpotContext = {
      module: p.module,
      matchup: matchupLabel(p.opener, p.defender),
      heroRole: gen.spot.hero === gen.spot.opener ? 'raiser' : 'defender',
      conceptKey,
      conceptName: conceptName(conceptKey),
    };
    if (p.boardType) {
      c.boardType = p.boardType;
      c.boardTypeName = boardTypeName(p.boardType);
    }
    if (p.turnTag) {
      c.turnTag = p.turnTag;
      c.turnTagName = TURN_CONCEPT_TAG_NAMES[p.turnTag];
    }
    return c;
  }

  function limitReached(): EndReason | null {
    if (options.maxSpots !== undefined && decisions.length >= options.maxSpots) return 'spots';
    if (options.lengthMinutes !== undefined && deps.now() - startedAt >= options.lengthMinutes * 60_000) return 'time';
    return null;
  }

  let nextP: Promise<PresentedSpot | null> | null = null;
  /** Concurrent calls share one in-flight deal, so no queue item is consumed without being shown. */
  function next(): Promise<PresentedSpot | null> {
    if (!nextP) nextP = nextNow().finally(() => (nextP = null));
    return nextP;
  }

  async function nextNow(): Promise<PresentedSpot | null> {
    await init;
    if (ended) return null;
    if (handMode) return nextHandDecision();
    if (current && !current.answered) return current.presented;
    const limit = limitReached();
    if (limit) {
      await finish(limit);
      return null;
    }
    // A concept that can't be dealt is skipped. The practice queue is finite, so every item may be
    // tried; rated picks never run out, so only a few skips are allowed there.
    const maxSkips = options.mode === 'rated' ? 20 : Infinity;
    for (let skips = 0; skips < maxSkips; skips++) {
      const item = source.take(deps.now());
      if (!item) {
        exhausted = options.mode === 'practice';
        current = null;
        return null;
      }
      exhausted = false;
      if (!item.repeat && undealable.has(item.conceptKey)) continue;
      let prep: Prepared | null;
      try {
        prep = await prepareCached(item);
      } catch {
        prep = null;
      }
      if (!prep) continue; // this concept can't be dealt right now: skip it
      if (picker) picker.record(item.conceptKey, deps.now());
      const spot = prep.gen.spot;
      let guided: PresentedSpot['guided'];
      try {
        guided = options.style === 'guided' ? guidedQuestions(await prep.resultP, spot) : [];
      } catch {
        // The strategy failure is surfaced on the spot with a Skip action.
        guided = [];
      }
      const presented: PresentedSpot = {
        spot,
        legal: legalActions(spot),
        variant: item.variant,
        context: contextFor(prep.gen, item.conceptKey),
        table: tableView(spot),
        historyText: historyText(spot),
        guided,
        index: ++index,
      };
      current = { ...prep, presented, answered: false };
      prefetchNext();
      return presented;
    }
    current = null;
    return null;
  }

  async function strategy(): Promise<StrategyResult> {
    await init;
    if (!current) throw new Error('No spot is being shown');
    return current.resultP;
  }

  function dimsFor(cur: Current): DecisionDims {
    const spot = cur.gen.spot;
    const p = parseConceptKey(cur.item.conceptKey);
    const dims: DecisionDims = { module: p.module, node: spot.node, position: spot.hero, matchup: matchupId(spot.opener, spot.defender) };
    if (p.boardType) dims.boardType = p.boardType;
    dims.handGroup = p.module === 'preflop' ? preflopGroupOf(handClassOf(spot.heroCards[0], spot.heroCards[1])) : (cur.gen.handGroup ?? p.group);
    return dims;
  }

  async function answer(actionId: ActionId, answerMs: number, guidedAnswers?: Record<string, string>): Promise<Feedback> {
    await init;
    const cur = current;
    if (!cur) throw new Error('No spot is being shown');
    if (cur.answerP) return cur.answerP; // double tap: one decision only
    if (cur.answered) throw new Error('No unanswered spot');
    const p = record(cur, actionId, answerMs, guidedAnswers);
    cur.answerP = p;
    p.catch(() => {
      if (cur.answerP === p) cur.answerP = undefined; // e.g. an unknown action id: allow a retry
    });
    return p;
  }

  async function record(cur: Current, actionId: ActionId, answerMs: number, guidedAnswers?: Record<string, string>): Promise<Feedback> {
    const spot = cur.gen.spot;
    const result = await cur.resultP;
    const grade = gradeAction(result, actionId, spot.pot);
    const explanation =
      spot.node === 'pf_rfi' || spot.node === 'pf_bb_vs_open'
        ? explainPreflop(result, grade, spot)
        : (deps.explainPostflop ?? fallbackExplain)(result, grade, spot);
    const mode = options.mode;
    const variant = cur.item.variant;
    const weight = weightFor(mode, variant);
    const now = deps.now();
    const event = createEvent(
      {
        kind: 'decision',
        spot,
        conceptKey: cur.item.conceptKey,
        dims: dimsFor(cur),
        chosen: actionId,
        grade: grade.grade,
        evLoss: grade.evLoss,
        bestId: grade.bestId,
        source: result.source,
        confidence: result.confidence,
        answerMs: Math.max(0, Math.round(answerMs)),
        mode,
        variant,
        weight,
        guided: options.style === 'guided',
        street: streetOfBoard(spot.board),
        ...(handMode && cur.presented.fullHand ? { fullHandId: cur.presented.fullHand.id } : {}),
      },
      ctx,
      now,
    );
    const ratingBefore = derived.ratings.overall.rating.r;
    await append(event);
    applyDecision(derived, event);
    const ratingAfter = derived.ratings.overall.rating.r;
    cur.answered = true;
    cur.chosen = actionId;
    decisions.push({ conceptKey: cur.item.conceptKey, grade: grade.grade, evLoss: grade.evLoss, weight, variant });
    if (grade.grade === 'mistake' && mode === 'practice' && practiceQueue) {
      practiceQueue.requeueExact(cur.item.conceptKey, cur.gen, result, cur.item.repeat?.repeats ?? 0);
    }
    const fb: Feedback = { presented: cur.presented, grade, result, explanation, ratingBefore, ratingAfter, guidedAnswers };
    if (handMode && hand && cur.presented.fullHand) {
      try {
        await continueHand(hand, cur, result, grade, fb);
      } catch {
        // The decision is already durable. End this hand without losing its feedback or recording twice.
        hand.abort();
        handNext = null;
        fb.continuation = 'ended';
        fb.explanation = { ...explanation, caveats: [...explanation.caveats, 'The rest of this hand could not load. Your answer was saved.'] };
      }
    }
    return fb;
  }

  // -------------------------------------------------------------------------------------------
  // Full-hand mode

  /** Applies the hero's action (or the best one after a mistake), plays on to the next decision or the end, and fills in the feedback. */
  async function continueHand(h: FullHand, cur: Current, result: StrategyResult, grade: GradeResult, fb: Feedback): Promise<void> {
    const by = grade.grade === 'mistake' ? 'best' : 'yours';
    const applied = by === 'best' ? grade.bestId : grade.chosen;
    const label = (id: ActionId) => result.actions.find((a) => a.id === id)?.label ?? cur.presented.legal.find((l) => l.id === id)?.label ?? id;
    handRows.push({
      step: cur.presented.fullHand!.step,
      node: cur.gen.spot.node,
      conceptName: conceptName(cur.item.conceptKey),
      chosen: label(grade.chosen),
      best: label(grade.bestId),
      grade: grade.grade,
      evLoss: grade.evLoss,
      by,
    });
    await h.apply(grade.chosen, applied, by);
    fb.hand = { id: handId, number: handNo, applied: { id: applied, label: label(applied), by } };
    if (h.ended || !h.pending) {
      fb.continuation = 'ended';
      fb.hand.end = handEnd(h);
      handNext = null;
    } else {
      fb.continuation = by;
      // Deal-side work for the next decision starts now, while the feedback is read.
      handNext = prepareHandDecision(h.pending);
      handNext.catch(() => undefined);
    }
  }

  function handEnd(h: FullHand): HandEnd {
    const spot = h.finalSpot();
    const S = h.setup;
    const table = tableView(spot);
    // Villain cards face up; the chips of the last street are in the pot now.
    table.seats = table.seats.map((s) => ({ ...s, bet: 0, ...(s.seat === S.villain ? { cards: S.villainCards } : {}) }));
    const reason = h.end ?? 'unsupported';
    return {
      reason,
      message: HAND_END_MESSAGES[reason].replace('{villain}', S.villain),
      villain: S.villain,
      villainCards: S.villainCards,
      table,
      lines: historyText(spot),
      notes: [...h.notes],
      decisions: [...handRows],
      evLoss: round4(handRows.reduce((a, r) => a + r.evLoss, 0)),
    };
  }

  /** The model's hand group for the hero's combo at a postflop node (the classifier's when the model has none). */
  async function heroGroup(spot: Spot): Promise<HandGroup> {
    try {
      const postflopHistory = spot.history.filter((x: HistoryItem) => x.street !== 'preflop');
      const c = await deps.model.nodeContext({ depth: spot.depth, opener: spot.opener, board: spot.board, node: spot.node, postflopHistory });
      const g = c.heroGroups[comboIndex(spot.heroCards[0], spot.heroCards[1])];
      if (g) return g;
    } catch {
      // the model has no context for this node: use the classifier
    }
    return classifyHand(spot.heroCards, spot.board).defaultGroup;
  }

  /** Concept key, variant and strategy for a hero decision of the hand. */
  async function prepareHandDecision(p: PendingDecision): Promise<Prepared> {
    const spot = p.spot;
    const resultP = safeStrategy(spot);
    const gen: GeneratedSpot = { spot, conceptKey: '' };
    if (spot.board.length === 0) {
      gen.conceptKey = preflopConceptKeyForSpot(spot);
      gen.hand = handClassOf(spot.heroCards[0], spot.heroCards[1]);
    } else {
      const group = await heroGroup(spot);
      gen.handGroup = group;
      if (spot.board.length === 3) {
        gen.boardType = classifyFlop(spot.board);
        gen.conceptKey = flopConceptKey(spot.node, spot.opener, gen.boardType, group);
      } else {
        gen.turnTag = turnConceptTag(spot.board.slice(0, 3), spot.board[3]);
        gen.conceptKey = turnConceptKey(spot.node, spot.opener, gen.turnTag, group);
      }
    }
    const variant = options.mode === 'rated' ? 'rated' : derived.fsrs.has(gen.conceptKey) ? 'review' : 'new';
    return { item: { uid: `h${handNo}.${p.step}`, conceptKey: gen.conceptKey, variant }, gen, resultP };
  }

  async function nextHandDecision(): Promise<PresentedSpot | null> {
    if (current && !current.answered) {
      if (!current.failed) return current.presented;
      hand?.abort(); // the hero's spot could not be answered: this hand stops here
    }
    let prepP = handNext;
    handNext = null;
    if (!hand || hand.ended || !hand.pending) {
      prepP = null;
      // A new hand. Limits are only checked here, so a hand in progress always finishes.
      for (let tries = 0; tries < 5 && !prepP; tries++) {
        const limit = limitReached();
        if (limit) {
          await finish(limit);
          return null;
        }
        if (!handMatchups(options.positions, options.depth).length) {
          exhausted = true;
          current = null;
          return null;
        }
        handNo++;
        handId = `${sessionId}-h${handNo}`;
        handRows = [];
        const decks = Object.fromEntries(
          await Promise.all(trainedOpeners(options.depth ?? 30).map(async (op) => [op, await solvedDeck(options.depth ?? 30, op).catch(() => null)] as const)),
        );
        hand = new FullHand(
          dealHand({ seed: deps.seed, number: handNo, depth: options.depth, positions: options.positions, boardTypes: options.boardTypes, decks }),
          { getStrategy: deps.getStrategy, villainActions: deps.actions, untrainedStrategy: deps.untrainedStrategy },
          deps.seed,
        );
        await hand.start();
        if (hand.pending) prepP = prepareHandDecision(hand.pending);
      }
      if (!prepP) {
        current = null;
        return null;
      }
    }
    if (!prepP) prepP = prepareHandDecision(hand!.pending!);
    const prep = await prepP;
    const spot = prep.gen.spot;
    let guided: PresentedSpot['guided'] = [];
    if (options.style === 'guided') {
      try {
        guided = guidedQuestions(await prep.resultP, spot);
      } catch {
        guided = [];
      }
    }
    const presented: PresentedSpot = {
      spot,
      legal: legalActions(spot),
      variant: prep.item.variant,
      context: contextFor(prep.gen, prep.item.conceptKey),
      table: tableView(spot),
      historyText: historyText(spot),
      guided,
      fullHand: { id: handId, step: hand!.pending!.step, number: handNo },
      index: ++index,
    };
    const cur: Current = { ...prep, presented, answered: false };
    prep.resultP.catch(() => (cur.failed = true));
    current = cur;
    warmAhead(hand!.setup, spot, prep.resultP);
    return presented;
  }

  /**
   * While the hero thinks, starts the model's solve for the next street, so the villain's answer and
   * the next decision don't wait for it: the flop after a preflop decision, and the turn after the
   * flop lines the hero's answer can lead to (the BB's call of the bet it faces; the raiser's two
   * best options). The solves are cached by the model; requests queue behind the current spot's.
   */
  function warmAhead(S: HandSetup, spot: Spot, resultP: Promise<StrategyResult>): void {
    const warm = (board: Card[], node: Spot['node'], postflopHistory: HistoryItem[]) =>
      deps.model.nodeContext({ depth: S.depth, opener: S.opener, board, node, postflopHistory }).catch(() => undefined);
    const bbCheck = (street: 'flop' | 'turn'): HistoryItem => ({ street, seat: 'BB', action: { kind: 'check' } });
    const call: HistoryItem = { street: 'flop', seat: 'BB', action: { kind: 'call' } };
    if (spot.board.length === 0) {
      // Skip clear folds: the hand usually ends here, and a wasted flop solve would sit in the
      // worker's queue ahead of the next hand's requests.
      void resultP
        .then((r) => {
          if (r.bestId !== 'fold' || r.actions.some((a) => a.id !== 'fold' && a.freq >= 0.1)) void warm([...S.flop], 'flop_cbet', [bbCheck('flop')]);
        })
        .catch(() => undefined);
      return;
    }
    if (spot.board.length !== 3) return;
    const turnBoard = [...S.flop, S.turn];
    const flopItems = spot.history.filter((x) => x.street === 'flop');
    if (spot.node === 'flop_bb_vs_cbet' && flopItems.length === 2) {
      void warm(turnBoard, 'turn_barrel', [...flopItems, call, bbCheck('turn')]);
      return;
    }
    if (spot.node !== 'flop_cbet') return;
    void resultP
      .then(async (r) => {
        const top = [...r.actions].sort((a, b) => b.ev - a.ev).slice(0, 2);
        for (const a of top) {
          if (a.action.kind === 'check') await warm(turnBoard, 'turn_bb_probe', [...flopItems, { street: 'flop', seat: S.opener, action: a.action }]);
          else if (a.action.kind === 'bet') await warm(turnBoard, 'turn_barrel', [...flopItems, { street: 'flop', seat: S.opener, action: a.action }, call, bbCheck('turn')]);
        }
      })
      .catch(() => undefined);
  }

  async function flag(note: string): Promise<void> {
    await init;
    if (!current) throw new Error('No spot to flag');
    const spot = current.gen.spot;
    const body = { kind: 'flag' as const, spotId: spot.id, spot, note };
    const chosen = current.chosen;
    await append(createEvent(chosen ? { ...body, chosen } : body, ctx, deps.now()));
    flagged++;
  }

  function summary(): SessionSummary {
    let best = 0;
    let acceptable = 0;
    let mistakes = 0;
    let evLoss = 0;
    let counted = 0;
    const byConcept = new Map<string, { evLoss: number; count: number }>();
    const fresh = new Set<string>();
    for (const d of decisions) {
      if (d.grade === 'best') best++;
      else if (d.grade === 'acceptable') acceptable++;
      else mistakes++;
      if (d.variant === 'new') fresh.add(d.conceptKey);
      if (d.weight > 0) {
        counted++;
        evLoss += d.evLoss;
        const c = byConcept.get(d.conceptKey) ?? { evLoss: 0, count: 0 };
        c.evLoss += d.evLoss;
        c.count++;
        byConcept.set(d.conceptKey, c);
      }
    }
    const topLeaks = [...byConcept.entries()]
      .filter(([, v]) => v.evLoss > 0)
      .sort((a, b) => b[1].evLoss - a[1].evLoss || (a[0] < b[0] ? -1 : 1))
      .slice(0, 3)
      .map(([k, v]) => ({ conceptKey: k, conceptName: conceptName(k), evLoss: round4(v.evLoss), count: v.count }));
    const now = endedAt ?? deps.now();
    const endOfTomorrow = dayStartOf(now, deps.utcOffsetMinutes) + 2 * DAY_MS;
    let dueTomorrow = 0;
    if (derived) for (const s of derived.fsrs.values()) if (s.lastReview !== null && s.due < endOfTomorrow) dueTomorrow++;
    return {
      sessionId,
      startedAt,
      endedAt,
      decisions: decisions.length,
      best,
      acceptable,
      mistakes,
      evLoss: round4(evLoss),
      evLossPer100: counted ? round4((100 * evLoss) / counted) : 0,
      ratingStart,
      ratingEnd: derived ? derived.ratings.overall.rating.r : ratingStart,
      topLeaks,
      flagged,
      dueTomorrow,
      newIntroduced: fresh.size,
      ...(handMode ? { hands: handNo } : {}),
    };
  }

  async function finish(reason: EndReason): Promise<SessionSummary> {
    await init;
    if (endSummary) return endSummary;
    ended = true;
    endReason = reason;
    endedAt = deps.now();
    prefetched.clear();
    const s = summary();
    endSummary = s;
    await append(createEvent({ kind: 'session_end', summary: { ...s, endReason: reason } }, ctx, endedAt));
    return s;
  }

  return {
    sessionId,
    options,
    ready: () => init,
    next,
    strategy,
    answer,
    flag,
    summary: () => endSummary ?? summary(),
    end: () => finish('user'),
    status: () => ({
      started: true,
      ended,
      endReason,
      exhausted,
      nothingToRate,
      queued: source ? source.remaining() : 0,
      answered: decisions.length,
    }),
    moreNewAvailable: () => (options.mode === 'practice' ? moreNew.length : 0),
    continueWithNew: (count = options.newPerDay ?? Infinity) => {
      if (!practiceQueue || ended) return 0;
      const add = moreNew.splice(0, Math.max(0, count));
      practiceQueue.appendNew(add);
      if (add.length) exhausted = false;
      return add.length;
    },
  };
}

const round4 = (x: number): number => Math.round(x * 10000) / 10000;

/**
 * Applies one new decision (the latest event in the log) to the derived state in place, with the
 * same rules as deriveState: the overall rating and the concept difficulty move when the weight is
 * above 0, and the concept's FSRS card is reviewed for practice 'new' / 'review' decisions. Only
 * the parts the session reads are kept current (overall rating, difficulty, FSRS, decision list),
 * so an answer costs the same however long the log is. A test checks it against a full replay.
 */
export function applyDecision(derived: DerivedState, e: DecisionEvent): void {
  const ck = e.conceptKey;
  let diff = derived.difficulty.get(ck);
  if (!diff) {
    diff = newDifficulty(DEFAULT_DIFFICULTY_SEED);
    derived.difficulty.set(ck, diff);
  }
  const w = effectiveWeight(e);
  const evLoss = Math.max(0, e.evLoss);
  if (w > 0) {
    const overall = derived.ratings.overall;
    const score = gradeScore(e.grade);
    const before = overall.rating;
    overall.rating = rateDecision(before, overall.lastT, e.t, spotOpponent(diff), score, w, DEFAULT_TAU);
    overall.lastT = e.t;
    overall.games++;
    overall.history.push({ t: e.t, rating: overall.rating.r, rd: overall.rating.rd });
    derived.difficulty.set(ck, updateDifficulty(diff, before, score, w));
  }
  if (e.mode === 'practice' && (e.variant === 'new' || e.variant === 'review')) {
    const prev = derived.fsrs.get(ck) ?? newConceptState(ck, e.t);
    derived.fsrs.set(ck, scheduleConcept(prev, e.grade, e.t));
  }
  derived.decisions.push({
    id: e.id,
    t: e.t,
    sessionId: e.sessionId,
    conceptKey: ck,
    dims: e.dims,
    chosen: e.chosen,
    grade: e.grade,
    evLoss,
    bestId: e.bestId,
    mode: e.mode,
    variant: e.variant,
    weight: w,
    counted: w > 0,
  });
}

/** Plain explanation built from the StrategyResult when no postflop explainer is wired in. */
export function fallbackExplain(result: StrategyResult, grade: GradeResult, _spot: Spot): Explanation {
  const byId = new Map(result.actions.map((a) => [a.id, a]));
  const best = byId.get(grade.bestId)!;
  const chosen = byId.get(grade.chosen)!;
  const bb = (x: number) => (Math.round(x * 100) / 100).toFixed(2);
  const headline =
    grade.grade === 'best'
      ? `Best: ${best.label}. You chose it.`
      : `Best: ${best.label}. You chose ${chosen.label}: ${grade.grade} (-${bb(grade.evLoss)}bb).`;
  const short = result.actions.slice(0, 3).map((a) => `${a.label}: about ${bb(a.ev)}bb, played ${Math.round(a.freq * 100)}% of the time.`);
  const f = result.facts;
  const detail: string[] = [];
  if (f.heroHandClass) detail.push(`Your hand: ${f.heroHandClass}.`);
  if (typeof f.heroEquity === 'number') detail.push(`Equity against the opponent's range: ${Math.round(f.heroEquity * 100)}%.`);
  return {
    headline,
    short,
    detail,
    yourChoice: grade.grade === 'best' ? 'You picked the best play.' : `${chosen.label} loses about ${bb(grade.evLoss)}bb compared with ${best.label}.`,
    caveats: [result.source === 'solver' ? 'Solver output.' : 'Estimate (model v1).'],
  };
}

// ---------------------------------------------------------------------------------------------
// App wiring (used by src/ui/session-adapter.ts)

/** Modules the engine can deal right now. */
export { availableModules } from '../spots/curriculum';

/** Real dependencies: IndexedDB event log, the strategy layer, the clock and a fresh seed. */
export async function defaultDeps(): Promise<SessionDeps> {
  const [db, strategy, postflop, client] = await Promise.all([
    import('../data/db'),
    import('../strategy/index'),
    import('../strategy/postflop/index'),
    import('../strategy/client'),
  ]);
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  return {
    getStrategy: strategy.getStrategy,
    // Full hands: villain answers and the trainer-played follow-ups need only the actions.
    actions: client.postflopActions,
    untrainedStrategy: client.postflopActions,
    model: postflop.postflopModel,
    explainPostflop: postflop.explainPostflop,
    db: { append: (e) => db.appendEvent(e), all: () => db.allEvents() },
    now: () => Date.now(),
    seed,
    device: await db.getDeviceId(),
    utcOffsetMinutes: (t: number) => -new Date(t).getTimezoneOffset(),
  };
}
