import contentVersionFile from '../../content/version.json';
import { classifyFlop } from '../core/board';
import type { Card } from '../core/cards';
import { handClassOf } from '../core/hands';
import { rngFromString, shuffle, type Rng } from '../core/rng';
import { createEvent, effectiveWeight, weightFor, type DecisionDims, type DecisionEvent, type EventContext, type PokerEvent } from '../data/events';
import { DEFAULT_DIFFICULTY_SEED, newDifficulty, spotOpponent, updateDifficulty } from '../learn/difficulty';
import { newConceptState, scheduleConcept } from '../learn/fsrs';
import { DEFAULT_TAU, gradeScore, rateDecision } from '../learn/glicko2';
import { DAY_MS, deriveState, type DerivedState, type DeriveOptions, type UtcOffset } from '../learn/derive';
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
import { trainedOpeners } from '../spots/curriculum';
import type { SolvedDeck } from '../spots/solved';
import { type DealWishes, dealtId, generateSpot, type GeneratedSpot, type PostflopSource } from '../spots/generate';
import {
  type ConceptPicker,
  dayStartOf,
  focusCandidates,
  FocusPicker,
  instructiveness,
  interleave,
  planPractice,
  PracticeQueue,
  type QueueItem,
  RatedPicker,
  ratedCandidates,
} from '../spots/select';
import { legalActions } from '../strategy/actions';
import { SolverUnavailableError, UnsolvedSpotError } from '../strategy/errors';
import { streetOfBoard } from '../strategy/game';
import { gradeAction } from '../strategy/grade';
import type { NodeContextFn } from '../strategy/node-context';
import { explainPreflop } from '../strategy/preflop-coach';
import { explainPostflop } from '../strategy/solver/coach';
import type { ActionId, GradeResult, HandGroup, HistoryItem, Module, Seat, Spot, StrategyResult } from '../strategy/types';
import { type ActionsFn, dealHand, FullHand, HAND_END_MESSAGES, type HandSetup, handMatchups, type PendingDecision } from './fullHand';
import { guidedQuestions } from './guided';
import { historyText } from './historyText';
import { tableView } from './tableView';
import type {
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
 * mistake, or fresh spots from one part of the game; rated: fresh spots from introduced concepts), computes the strategy in the background,
 * grades answers, writes events and keeps the running summary.
 *
 * Everything random is seeded: each queue item deals its cards from its own RNG stream derived
 * from (seed, item id), so background prefetching never changes which spots are dealt.
 *
 * Flop and turn spots only ever come from solved boards. Without a connection the session goes on
 * with the boards saved on the device, and stops with a clear message when there are none.
 *
 * Full-hand mode ('hand' module, see fullHand.ts): when 'hand' is among the chosen modules, the
 * session plays whole hands instead of single spots, and the other modules are ignored. Each hero
 * decision is a normal graded decision with its normal concept key (FSRS and rating as usual, weight
 * 0.5 in practice and 1 in rated), and its event carries the hand id. After a best or acceptable
 * answer the hand goes on with the hero's action, after a mistake with the best action. Limits are checked between hands, so a hand in progress
 * always finishes.
 */

export interface SessionDb {
  append(event: PokerEvent): Promise<unknown>;
  all(): Promise<readonly unknown[]>;
}

export interface SessionDeps {
  getStrategy: (spot: Spot) => Promise<StrategyResult>;
  /** The options alone at a postflop spot: cheaper, for the villain's play in full hands. */
  actions: ActionsFn;
  nodeContext: NodeContextFn;
  /** The boards to deal from: every solved one, or only the `saved` ones. */
  deck: (depth: number, opener: Seat, saved: ReadonlySet<string> | null) => Promise<SolvedDeck | null>;
  /** The boards saved on this device while there is no connection, otherwise null. `lost`: a download just failed. */
  offlineBoards?: (lost: boolean) => Promise<ReadonlySet<string> | null>;
  db: SessionDb;
  now: () => number;
  seed: number;
  device?: string;
  contentVersion?: string;
  /** Local time offset for "today" (new-per-day limit, due tomorrow). Default UTC. */
  utcOffsetMinutes?: UtcOffset;
  sessionId?: string;
  /** Stored re-grades for past decisions (src/data/regrade.ts), so scheduling and ratings use current grades. */
  regrade?: (events: readonly unknown[]) => Promise<DeriveOptions['regrade']>;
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
  /** Boards saved on this device, while the session deals only from those. */
  offlineBoards?: number;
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
  result: StrategyResult;
}

interface Current extends Prepared {
  presented: PresentedSpot;
  answered: boolean;
  chosen?: ActionId;
  /** The answer being recorded (a second tap gets the same result instead of a second decision). */
  answerP?: Promise<Feedback>;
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
  const depth = options.depth ?? 30;
  const handMode = options.modules.includes('hand');
  const modules = options.modules.filter((m): m is Exclude<Module, 'hand'> => m !== 'hand');
  const { focus, positions, openers, nodes, boardTypes, groups } = options;
  const filter: ConceptFilter = { modules, positions, openers, nodes, boardTypes, groups };
  const queueRng: Rng = rngFromString(`${deps.seed}|queue`);
  const pickRng: Rng = rngFromString(`${deps.seed}|pick`);
  const itemRng = (uid: string, attempt: number): Rng => rngFromString(`${deps.seed}|${uid}|${attempt}`);

  let events: unknown[] = [];
  let derived: DerivedState;
  let ratingStart = 1500;
  let source: Source;
  let practiceQueue: PracticeQueue | null = null;
  let picker: ConceptPicker | null = null;
  /** Focused practice: the hands and flops answered wrong per concept, latest last, so new ones are dealt instead. */
  const missedBefore = new Map<string, string[]>();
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
  /** An item that could not be dealt because the solver data didn't load: next in line again. */
  let retry: QueueItem | null = null;
  const needsBoards = handMode || modules.some((m) => m !== 'preflop');
  /** The saved boards in use while there is no connection. */
  let offline: ReadonlySet<string> | null = null;
  // Full-hand mode
  let hand: FullHand | null = null;
  let handId = '';
  let handNo = 0;
  let handRows: HandDecisionRow[] = [];
  let handNext: Promise<Prepared> | null = null;

  const init = (async () => {
    events = [...(await deps.db.all())];
    const now = deps.now();
    derived = deriveState(events, { now, regrade: await deps.regrade?.(events) });
    ratingStart = derived.ratings.overall.rating.r;
    if (handMode) {
      const none = handMatchups(positions, depth).length === 0;
      source = { take: () => null, peek: () => null, remaining: () => (none ? 0 : Infinity) };
    } else if (options.mode === 'practice' && !focus) {
      const plan = planPractice({ derived, now, newPerDay: options.newPerDay, filter, utcOffsetMinutes: deps.utcOffsetMinutes });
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
      const cands = focus ? focusCandidates(derived, filter, focus.pick) : ratedCandidates(derived, filter);
      nothingToRate = !focus && cands.length === 0;
      const p = focus ? new FocusPicker(cands, derived.decisions, focus.pick, pickRng) : new RatedPicker(cands, derived.decisions, pickRng);
      picker = p;
      if (focus) {
        const wrong = new Set(derived.decisions.filter((d) => d.grade === 'mistake').map((d) => d.id));
        for (const e of events as PokerEvent[]) if (e.kind === 'decision' && wrong.has(e.id)) noteMissed(e.conceptKey, e.spot);
      }
      let upcoming: QueueItem | null = null;
      let n = 0;
      const pick = (now: number): QueueItem | null => {
        const k = p.next(now, undealable);
        return k ? { uid: `r${n++}`, conceptKey: k, variant: focus ? 'review' : 'rated' } : null;
      };
      source = {
        take: (now) => {
          const it = upcoming ?? pick(now);
          upcoming = null;
          // Set now, not when it was picked: the answer in between may have been the concept's first.
          if (it && focus) it.variant = practiceVariant(it.conceptKey);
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

  function noteMissed(conceptKey: string, spot: Spot): void {
    missedBefore.set(conceptKey, [...(missedBefore.get(conceptKey) ?? []), dealtId(spot)]);
  }

  const practiceVariant = (conceptKey: string): 'new' | 'review' => (derived.fsrs.has(conceptKey) ? 'review' : 'new');

  async function append(e: PokerEvent): Promise<void> {
    await deps.db.append(e);
    events.push(e);
  }

  const spotSource: PostflopSource = {
    nodeContext: deps.nodeContext,
    deck: async (d, opener) => {
      if (offline && !offline.size)
        throw new SolverUnavailableError('You are offline and no boards are saved on this device. You can still train Preflop. To train flops and turns offline, save boards in Settings while you are connected.');
      return deps.deck(d, opener, offline);
    },
  };

  /** Deals with the connection there is: when a download fails, deals again from the boards saved on this device. */
  async function dealing<T>(deal: () => Promise<T>): Promise<T> {
    if (needsBoards) offline = (await deps.offlineBoards?.(false)) ?? null;
    try {
      return await deal();
    } catch (err) {
      if (!(err instanceof SolverUnavailableError) || offline) throw err;
      offline = (await deps.offlineBoards?.(true)) ?? null;
      if (!offline) throw err;
      return deal();
    }
  }

  /** Concepts that can't be dealt in this session: no answered spot was found for them. */
  const undealable = new Set<string>();

  /** Deals the item's spot (with instructive re-draws for postflop) and looks up its answer. */
  async function prepare(item: QueueItem): Promise<Prepared | null> {
    if (item.repeat) return { item, gen: item.repeat.generated, result: item.repeat.result };
    const isPreflop = parseConceptKey(item.conceptKey).module === 'preflop';
    const wishes: DealWishes = { boardTypes, avoid: missedBefore.get(item.conceptKey) };
    let best: { gen: GeneratedSpot; result: StrategyResult; score: number } | null = null;
    for (let attempt = 0; attempt < MAX_INSTRUCTIVE_TRIES; attempt++) {
      const rng = itemRng(item.uid, attempt);
      let gen: GeneratedSpot;
      try {
        gen = await generateSpot(item.conceptKey, rng, spotSource, depth, wishes);
      } catch (err) {
        if (!(err instanceof UnsolvedSpotError)) throw err;
        // No hand of this group on any board: skip the concept, for the whole session unless more boards can load.
        if (!offline) undealable.add(item.conceptKey);
        break;
      }
      let result: StrategyResult;
      try {
        result = await deps.getStrategy(gen.spot);
      } catch (err) {
        if (!(err instanceof UnsolvedSpotError)) throw err;
        continue; // no answer for this deal: try another one
      }
      if (isPreflop) return { item, gen, result };
      const score = instructiveness(result, gen.spot.pot);
      if (!best || score > best.score) best = { gen, result, score };
      if (rng() < score) break;
    }
    if (!best) return null;
    return { item, gen: best.gen, result: best.result };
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
    p.catch(() => prefetched.delete(it.uid));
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
    // A concept that can't be dealt is skipped and not picked again. Without a connection it may be
    // picked again, because more boards can load later, so a picker gets only a few skips then.
    const maxSkips = picker ? 20 : Infinity;
    for (let skips = 0; skips < maxSkips; ) {
      const item = retry ?? source.take(deps.now());
      retry = null;
      if (!item) {
        exhausted = options.mode === 'practice';
        current = null;
        return null;
      }
      exhausted = false;
      if (!item.repeat && undealable.has(item.conceptKey)) continue;
      let prep: Prepared | null;
      try {
        prep = await dealing(() => prepareCached(item));
      } catch (err) {
        retry = item;
        throw err;
      }
      if (!prep) {
        if (!undealable.has(item.conceptKey)) skips++;
        continue;
      }
      if (picker) picker.record(item.conceptKey, deps.now());
      const spot = prep.gen.spot;
      const presented: PresentedSpot = {
        spot,
        legal: legalActions(spot),
        variant: item.variant,
        context: contextFor(prep.gen, item.conceptKey),
        table: tableView(spot),
        historyText: historyText(spot),
        guided: options.style === 'guided' ? guidedQuestions(prep.result, spot) : [],
        index: ++index,
      };
      current = { ...prep, presented, answered: false };
      prefetchNext();
      return presented;
    }
    exhausted = options.mode === 'practice';
    current = null;
    return null;
  }

  function strategy(): StrategyResult {
    if (!current) throw new Error('No spot is being shown');
    return current.result;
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
    const { result } = cur;
    const grade = gradeAction(result, actionId, spot.pot);
    const explanation = (result.source === 'chart' ? explainPreflop : explainPostflop)(result, grade, spot);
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
    if (grade.grade === 'mistake') {
      practiceQueue?.requeueExact(cur.item.conceptKey, cur.gen, result, cur.item.repeat?.repeats ?? 0);
      if (picker instanceof FocusPicker) {
        noteMissed(cur.item.conceptKey, spot);
        picker.missed(cur.item.conceptKey);
        // The next spot may have been dealt before this answer: deal it again if it could be the same one.
        const upcoming = source.peek(now);
        if (upcoming?.conceptKey === cur.item.conceptKey && prefetched.delete(upcoming.uid)) prefetchNext();
      }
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

  /** Concept key, variant and strategy for a hero decision of the hand. */
  async function prepareHandDecision(p: PendingDecision): Promise<Prepared> {
    const spot = p.spot;
    const result = await deps.getStrategy(spot);
    const gen: GeneratedSpot = { spot, conceptKey: '' };
    if (spot.board.length === 0) {
      gen.conceptKey = preflopConceptKeyForSpot(spot);
      gen.hand = handClassOf(spot.heroCards[0], spot.heroCards[1]);
    } else {
      const group = result.facts.heroHandGroup as HandGroup;
      gen.handGroup = group;
      if (spot.board.length === 3) {
        gen.boardType = classifyFlop(spot.board);
        gen.conceptKey = flopConceptKey(spot.node, spot.opener, gen.boardType, group);
      } else {
        gen.turnTag = turnConceptTag(spot.board.slice(0, 3), spot.board[3]);
        gen.conceptKey = turnConceptKey(spot.node, spot.opener, gen.turnTag, group);
      }
    }
    const variant = options.mode === 'rated' ? 'rated' : practiceVariant(gen.conceptKey);
    return { item: { uid: `h${handNo}.${p.step}`, conceptKey: gen.conceptKey, variant }, gen, result };
  }

  /** Deals a hand and plays it up to the hero's first decision. */
  async function startHand(number: number): Promise<FullHand> {
    const decks = Object.fromEntries(await Promise.all(trainedOpeners(depth).map(async (opener) => [opener, await spotSource.deck(depth, opener)] as const)));
    const setup = dealHand({ seed: deps.seed, number, depth, positions, boardTypes, decks });
    const h = new FullHand(setup, deps.actions, deps.seed);
    await h.start();
    return h;
  }

  async function nextHandDecision(): Promise<PresentedSpot | null> {
    if (current && !current.answered) return current.presented;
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
        if (!handMatchups(positions, depth).length) {
          exhausted = true;
          current = null;
          return null;
        }
        handNo++;
        try {
          hand = await dealing(() => startHand(handNo));
        } catch (err) {
          if (err instanceof UnsolvedSpotError) continue; // no board around the dealt cards
          handNo--; // the same hand comes again on the next try
          throw err;
        }
        handId = `${sessionId}-h${handNo}`;
        handRows = [];
        if (hand.pending) prepP = prepareHandDecision(hand.pending);
      }
      exhausted = !prepP;
      if (!prepP) {
        current = null;
        return null;
      }
    }
    const prep = await (prepP ?? prepareHandDecision(hand!.pending!));
    const spot = prep.gen.spot;
    const presented: PresentedSpot = {
      spot,
      legal: legalActions(spot),
      variant: prep.item.variant,
      context: contextFor(prep.gen, prep.item.conceptKey),
      table: tableView(spot),
      historyText: historyText(spot),
      guided: options.style === 'guided' ? guidedQuestions(prep.result, spot) : [],
      fullHand: { id: handId, step: hand!.pending!.step, number: handNo },
      index: ++index,
    };
    current = { ...prep, presented, answered: false };
    warmAhead(hand!.setup, spot, prep.result);
    return presented;
  }

  /**
   * While the hero thinks, loads the next street's solver files, so the villain's answer and the next
   * decision don't wait for them: the flop after a preflop decision, and the turn after the flop
   * lines the hero's answer can lead to (the BB's call of the bet it faces; the raiser's two best
   * options).
   */
  function warmAhead(S: HandSetup, spot: Spot, { bestId, actions }: StrategyResult): void {
    const warm = (board: Card[], node: Spot['node'], postflopHistory: HistoryItem[]) =>
      deps.nodeContext({ depth: S.depth, opener: S.opener, board, node, postflopHistory }).catch(() => undefined);
    const bbCheck = (street: 'flop' | 'turn'): HistoryItem => ({ street, seat: 'BB', action: { kind: 'check' } });
    const call: HistoryItem = { street: 'flop', seat: 'BB', action: { kind: 'call' } };
    if (spot.board.length === 0) {
      // Skip clear folds: the hand usually ends here.
      if (bestId !== 'fold' || actions.some((a) => a.id !== 'fold' && a.freq >= 0.1)) void warm([...S.flop], 'flop_cbet', [bbCheck('flop')]);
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
    for (const { action } of [...actions].sort((a, b) => b.ev - a.ev).slice(0, 2)) {
      const line: HistoryItem[] = [...flopItems, { street: 'flop', seat: S.opener, action }];
      if (action.kind === 'check') void warm(turnBoard, 'turn_bb_probe', line);
      else if (action.kind === 'bet') void warm(turnBoard, 'turn_barrel', [...line, call, bbCheck('turn')]);
    }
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
      ...(offline ? { offlineBoards: offline.size } : {}),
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

// ---------------------------------------------------------------------------------------------
// App wiring (used by src/ui/session-adapter.ts)

/** Real dependencies: the event log, the strategy worker, the solved boards, the clock and a fresh seed. */
export async function defaultDeps(): Promise<SessionDeps> {
  const [db, strategy, client, solved, boards, regrades] = await Promise.all([
    import('../data/db'),
    import('../strategy/index'),
    import('../strategy/client'),
    import('../spots/solved'),
    import('../data/boards'),
    import('../data/regrade'),
  ]);
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  return {
    getStrategy: strategy.getStrategy,
    actions: client.postflopActions,
    nodeContext: client.nodeContext,
    deck: solved.solvedDeck,
    offlineBoards: boards.offlineBoards(),
    db: { append: (e) => db.appendEvent(e), all: () => db.allEvents() },
    regrade: async (events) => (await regrades.storedRegrades(events)).regrade,
    now: () => Date.now(),
    seed,
    device: await db.getDeviceId(),
    utcOffsetMinutes: (t: number) => -new Date(t).getTimezoneOffset(),
  };
}
