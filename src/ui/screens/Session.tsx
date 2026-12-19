import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Feedback, PresentedSpot, SessionController } from '../../session/types';
import type { ActionId } from '../../strategy/types';
import { Modal, copyText, shortcutsBlocked } from '../components/Controls';
import { ReportButton } from '../components/ReportButton';
import { Table } from '../components/Table';
import { invalidateData } from '../data';
import { fmtClock, fmtLoss } from '../format';
import { GRADE_LABEL } from '../names';
import { loadPrompt, promptModuleNow } from '../integrations';
import { navigate } from '../router';
import { extras } from '../session-adapter';
import { type ActiveSession, sessionStore, toast, useStore } from '../store';
import { FeedbackPanel } from './Feedback';
import { continuationNote, HandEndPanel } from './HandEnd';
import { SummaryView } from './Summary';

/** What was on screen per session (kept while the session screen re-renders). */
interface SavedView {
  presented: PresentedSpot;
  feedback: Feedback | null;
  gIdx: number;
  gAnswers: Record<string, string>;
  gRevealed: boolean;
}
const SAVED = new Map<string, SavedView>();

const blurActive = () => (document.activeElement as HTMLElement | null)?.blur?.();

export default function SessionScreen() {
  const active = useStore(sessionStore);
  if (!active)
    return (
      <main class="page">
        <section class="panel">
          <h1>No session running</h1>
          <p class="muted">Start a session from the Train screen.</p>
          <button class="btn primary" onClick={() => navigate('home')}>
            Go to Train
          </button>
        </section>
      </main>
    );
  if (active.summary)
    return (
      <SummaryView
        summary={active.summary}
        demo={active.demo}
        onHome={() => {
          sessionStore.set(null);
          navigate('home');
        }}
      />
    );
  return <Running key={active.controller.sessionId} active={active} />;
}

function Running({ active }: { active: ActiveSession }) {
  const c: SessionController = active.controller;
  const rated = active.options.mode === 'rated';

  const saved = SAVED.get(c.sessionId);
  const [presented, setPresented] = useState<PresentedSpot | null>(saved?.presented ?? null);
  const [loading, setLoading] = useState(!saved);
  const [error, setError] = useState<string | null>(null);
  const [strategyState, setStrategyState] = useState<'computing' | 'ready' | 'failed'>('computing');
  // guided questions
  const [gIdx, setGIdx] = useState(saved?.gIdx ?? 0);
  const [gAnswers, setGAnswers] = useState<Record<string, string>>(saved?.gAnswers ?? {});
  const [gRevealed, setGRevealed] = useState(saved?.gRevealed ?? false);
  // answering
  const [chosen, setChosen] = useState<ActionId | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(saved?.feedback ?? null);
  const [showDetail, setShowDetail] = useState(false);
  const [showRanges, setShowRanges] = useState(false);
  const [flagOpen, setFlagOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  /** Set when the engine has nothing to deal but the session is not over (see EmptyQueue). */
  const [empty, setEmpty] = useState<{ kind: 'rate' | 'done'; more: number } | null>(null);
  const actStart = useRef(0);
  const spotSeq = useRef(0);

  const guided = presented?.guided ?? [];
  const guidedDone = gIdx >= guided.length;

  const finish = useCallback(async () => {
    setEnding(true);
    try {
      const summary = await c.end();
      SAVED.delete(c.sessionId);
      invalidateData();
      sessionStore.set({ ...active, summary });
    } catch (err) {
      setError(`Could not end the session: ${(err as Error)?.message ?? err}`);
      setEnding(false);
    }
  }, [c, active]);

  /** Sessions have no length: leaving one ends it (every answer is already saved). */
  const leave = useCallback(async () => {
    sessionStore.set(null);
    SAVED.delete(c.sessionId);
    navigate('home');
    await c.end().catch(() => undefined);
    invalidateData();
  }, [c]);

  // Left by any other route (browser back, a link): end it too, so there is never an open session.
  useEffect(
    () => () => {
      const s = sessionStore.get();
      if (s && s.controller === c && !s.summary) {
        sessionStore.set(null);
        SAVED.delete(c.sessionId);
        void c
          .end()
          .catch(() => undefined)
          .then(() => invalidateData());
      }
    },
    [c],
  );

  const loadNext = useCallback(async () => {
    blurActive();
    setLoading(true);
    setError(null);
    try {
      const p = await c.next();
      if (!p) {
        const st = extras(c).status?.();
        if (st && !st.ended && (st.nothingToRate || st.exhausted)) {
          setEmpty({ kind: st.nothingToRate ? 'rate' : 'done', more: extras(c).moreNewAvailable?.() ?? 0 });
          return;
        }
        await finish();
        return;
      }
      setEmpty(null);
      const seq = ++spotSeq.current;
      setPresented(p);
      setGIdx(0);
      setGAnswers({});
      setGRevealed(false);
      setChosen(null);
      setFeedback(null);
      setShowDetail(false);
      setShowRanges(false);
      setStrategyState('computing');
      actStart.current = performance.now();
      c.strategy().then(
        () => seq === spotSeq.current && setStrategyState('ready'),
        (err) => {
          console.warn('Strategy failed', err);
          if (seq === spotSeq.current) setStrategyState('failed');
        },
      );
      window.scrollTo(0, 0);
    } catch (err) {
      console.error(err);
      setError(`Could not deal the next spot: ${(err as Error)?.message ?? err}`);
    } finally {
      setLoading(false);
    }
  }, [c, finish]);

  useEffect(() => {
    if (!saved) {
      void loadNext();
      return;
    }
    // Resuming: the spot is already on screen; only the background answer state is unknown.
    c.strategy().then(
      () => setStrategyState('ready'),
      () => setStrategyState('failed'),
    );
  }, []);

  useEffect(() => {
    if (presented) SAVED.set(c.sessionId, { presented, feedback, gIdx, gAnswers, gRevealed });
  }, [c, presented, feedback, gIdx, gAnswers, gRevealed]);

  // Preload the copy-prompt module once there is feedback, so copying runs inside the tap (iOS).
  useEffect(() => {
    if (feedback) void loadPrompt();
  }, [feedback]);

  const answerGuided = (optionId: string) => {
    if (!presented || gRevealed || guidedDone) return;
    const q = guided[gIdx];
    setGAnswers((a) => ({ ...a, [q.id]: optionId }));
    setGRevealed(true);
  };
  const continueGuided = () => {
    blurActive();
    setGRevealed(false);
    setGIdx((i) => i + 1);
    actStart.current = performance.now();
  };

  const answer = async (id: ActionId) => {
    if (!presented || chosen || feedback) return;
    blurActive();
    setChosen(id);
    const ms = Math.round(performance.now() - actStart.current);
    try {
      const fb = await c.answer(id, ms, guided.length ? gAnswers : undefined);
      setFeedback(fb);
    } catch (err) {
      console.error(err);
      toast(`Could not grade this answer: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
      setChosen(null);
    }
  };

  const copyForReview = () => {
    if (!feedback) return;
    const mod = promptModuleNow();
    if (!mod) {
      toast('Copy for AI Review is not available in this build yet.');
      return;
    }
    const text = mod.spotReviewPrompt(feedback);
    void copyText(text).then((ok) => {
      const url = ok ? mod.openClaudeUrl(text) : null;
      toast(ok ? 'Copied. Paste it into an AI chat to review the spot.' : 'Could not copy to the clipboard.', {
        timeout: url ? 6000 : 2600,
        action: url ? { label: 'Open Claude', run: () => window.open(url, '_blank', 'noopener') } : undefined,
      });
    });
  };

  // Keyboard shortcuts. The handler is refreshed on every render rather than in an effect, which
  // keeps quick key presses (Space twice) from acting on an older screen state.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  {
    const on = (e: KeyboardEvent) => {
      if (shortcutsBlocked(e) || !presented || loading) return;
      const k = e.key;
      const num = /^[1-9]$/.test(k) ? Number(k) - 1 : -1;
      if (feedback) {
        if (k === ' ' || k === 'Enter') {
          e.preventDefault();
          void loadNext();
        } else if (k === 'r' || k === 'R') setShowRanges(!showRanges);
        else if (k === 'd' || k === 'D') setShowDetail(!showDetail);
        else if (k === 'f' || k === 'F') {
          e.preventDefault();
          setFlagOpen(true);
        } else if (k === 'c' || k === 'C') copyForReview();
        return;
      }
      if (!guidedDone) {
        const q = guided[gIdx];
        if (gRevealed && (k === ' ' || k === 'Enter')) {
          e.preventDefault();
          continueGuided();
        } else if (!gRevealed && num >= 0 && num < q.options.length) {
          e.preventDefault();
          answerGuided(q.options[num].id);
        }
        return;
      }
      if (num >= 0 && num < Math.min(6, presented.legal.length)) {
        e.preventDefault();
        void answer(presented.legal[num].id);
      } else if ((k === 'f' || k === 'F') && !chosen) {
        e.preventDefault();
        setFlagOpen(true);
      }
    };
    keyHandler.current = on;
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  const ctx = presented?.context;
  const showConcept = !!ctx && (!rated || !!feedback);

  return (
    <div class="session">
      <div class="sr-only" role="status" aria-atomic="true">
        {feedback && [GRADE_LABEL[feedback.grade.grade], feedback.grade.grade !== 'best' && fmtLoss(feedback.grade.evLoss), feedback.explanation.headline].filter(Boolean).join(' ')}
      </div>
      <SessionHeader active={active} index={presented?.index ?? 0} hand={presented?.fullHand} onEnd={() => void finish()} onBack={() => void leave()} ending={ending} />
      {active.demo && <p class="demo-banner">Demo session: these spots and numbers are made up, and nothing is saved.</p>}
      {error && (
        <div class="page">
          <section class="panel">
            <p class="wrong">{error}</p>
            <div class="row">
              <button class="btn" onClick={() => void loadNext()}>
                Try again
              </button>
              <button class="btn ghost" onClick={() => void finish()}>
                End session
              </button>
            </div>
          </section>
        </div>
      )}
      {!presented && loading && !error && (
        <div class="page center-load">
          <span class="spinner" aria-label="Dealing" />
        </div>
      )}
      {empty && !error && (
        <EmptyQueue
          kind={empty.kind}
          more={empty.more}
          answered={presented !== null}
          onContinue={() => {
            const added = extras(c).continueWithNew?.() ?? 0;
            if (added > 0) void loadNext();
            else setEmpty({ ...empty, more: 0 });
          }}
          onEnd={() => void finish()}
          onHome={() => void leave()}
        />
      )}
      {presented && !empty && (
        <div class={`session-grid${loading ? ' dealing' : ''}`}>
          <div class="table-col">
            <div class="spot-meta row">
              <span class="chip">{ctx!.matchup}</span>
              {showConcept ? <span class="concept">{feedback || ctx!.module === 'preflop' || !ctx!.conceptName.includes(' · ') ? ctx!.conceptName : ctx!.conceptName.split(' · ').slice(0, -1).join(' · ')}</span> : <span class="concept dim">Concept hidden until you answer</span>}
              {presented.variant === 'relearn_exact' && <span class="chip close">Same spot again</span>}
            </div>
            {/* At the end of a full hand: the final table with the villain's cards, and the whole line. */}
            <Table view={feedback?.hand?.end?.table ?? presented.table} />
            <ol class="history">
              {(feedback?.hand?.end?.lines ?? presented.historyText).map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ol>
          </div>

          <div class="act-col">
            {!guidedDone && (
              <GuidedStep
                q={guided[gIdx]}
                step={gIdx + 1}
                total={guided.length}
                chosenId={gAnswers[guided[gIdx].id]}
                revealed={gRevealed}
                onAnswer={answerGuided}
                onContinue={continueGuided}
              />
            )}

            {guidedDone && !feedback && (
              <section class="panel decide">
                <div class="row">
                  <h2>Your action</h2>
                  <span class="spacer" />
                  {strategyState === 'computing' && <span class="spinner tiny" title="Working out the answer in the background" />}
                </div>
                <div class="actions">
                  {presented.legal.map((a, i) => (
                    <button
                      key={a.id}
                      class={`action-btn ${a.style}${chosen === a.id ? ' chosen' : ''}`}
                      disabled={!!chosen}
                      onClick={() => void answer(a.id)}
                    >
                      <span>{a.label}</span>
                      {i < 6 && <span class="sub kbd-hint">{i + 1}</span>}
                    </button>
                  ))}
                </div>
                {chosen && (
                  <p class="note row">
                    <span class="spinner tiny" /> Grading…
                  </p>
                )}
                {strategyState === 'failed' && !chosen && <p class="note wrong">The answer for this spot could not be computed. You can still answer or skip it.</p>}
                {strategyState === 'failed' && !chosen && (
                  <button class="btn small ghost" onClick={() => void loadNext()}>
                    {presented.fullHand ? 'Skip the rest of this hand' : 'Skip this spot'}
                  </button>
                )}
              </section>
            )}

            {feedback && (
              <>
                <FeedbackPanel fb={feedback} showDetail={showDetail} setShowDetail={setShowDetail} showRanges={showRanges} setShowRanges={setShowRanges} />
                {continuationNote(feedback) && <p class={`hand-continue ${feedback.continuation}`}>{continuationNote(feedback)}</p>}
                {feedback.hand?.end && <HandEndPanel end={feedback.hand.end} number={feedback.hand.number} />}
                <div class="fb-actions">
                  <button class="btn small" onClick={() => setFlagOpen(true)}>
                    Flag / I disagree <span class="kbd">F</span>
                  </button>
                  <button class="btn small" onClick={copyForReview}>
                    Copy for AI Review <span class="kbd">C</span>
                  </button>
                  <ReportButton feedback={feedback} />
                  <span class="spacer" />
                  <button class="btn primary next-btn" onClick={() => void loadNext()} disabled={loading}>
                    {loading ? <span class="spinner light" /> : nextLabel(feedback)} <span class="kbd">Space</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {flagOpen && (
        <FlagModal
          onClose={() => setFlagOpen(false)}
          onSend={async (note) => {
            try {
              await c.flag(note);
              toast('Flag saved. You can review it under Flags.');
              setFlagOpen(false);
            } catch (err) {
              toast(`Could not save the flag: ${(err as Error)?.message ?? err}`, { timeout: 5000 });
            }
          }}
        />
      )}
    </div>
  );
}

/** Shown when the engine has nothing to deal: nothing to rate yet, or nothing matches the filters. */
function EmptyQueue({
  kind,
  more,
  answered,
  onContinue,
  onEnd,
  onHome,
}: {
  kind: 'rate' | 'done';
  more: number;
  answered: boolean;
  onContinue: () => void;
  onEnd: () => void;
  onHome: () => void;
}) {
  const add = more;
  return (
    <div class="page">
      <section class="panel">
        {kind === 'rate' ? (
          <>
            <h2>Nothing to rate yet</h2>
            <p class="muted">
              Rated mode deals fresh spots only from concepts you have already met in Practice (within your filters). Play a Practice session first, or
              widen the filters.
            </p>
          </>
        ) : (
          <>
            <h2>Nothing to deal</h2>
            <p class="muted">
              {more > 0
                ? `Every due review is done. ${more} more new concept${more === 1 ? ' is' : 's are'} available if you want to keep going.`
                : 'No spots can be dealt for your filters right now. Widen the filters and start again.'}
            </p>
          </>
        )}
        <div class="row">
          {kind === 'done' && more > 0 && (
            <button class="btn primary" onClick={onContinue}>
              Continue with {add} new concept{add === 1 ? '' : 's'}
            </button>
          )}
          {answered ? (
            <button class={`btn${kind === 'done' && more > 0 ? '' : ' primary'}`} onClick={onEnd}>
              End session and see the summary
            </button>
          ) : (
            <button class={`btn${kind === 'done' && more > 0 ? '' : ' primary'}`} onClick={onHome}>
              Back to Train
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

/** Label of the button after feedback: full hands continue or deal the next hand. */
function nextLabel(fb: Feedback): string {
  if (!fb.continuation) return 'Next';
  return fb.continuation === 'ended' ? 'Next hand' : 'Continue hand';
}

function SessionHeader({
  active,
  index,
  hand,
  onEnd,
  onBack,
  ending,
}: {
  active: ActiveSession;
  index: number;
  hand?: PresentedSpot['fullHand'];
  onEnd: () => void;
  onBack: () => void;
  ending: boolean;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const o = active.options;
  const elapsed = now - active.startedAt;
  return (
    <header class="topbar session-bar">
      <button class="btn small ghost" onClick={onBack} aria-label="Back to Train (ends the session; your answers are saved)">
        ‹ Train
      </button>
      <span class="sb-progress">
        {hand?.number
          ? `Hand ${hand.number} · decision ${hand.step}`
          : index > 0
            ? `Spot ${index}`
            : 'Session'}
      </span>
      <span class="sb-time" title="Time in session">
        {fmtClock(elapsed)}
      </span>
      <span class={`chip ${o.mode === 'rated' ? 'close' : ''}`}>{o.mode === 'rated' ? 'Rated' : 'Practice'}</span>
      <span class="spacer" />
      <button class="btn small" onClick={onEnd} disabled={ending}>
        {ending ? <span class="spinner tiny" /> : 'End'}
      </button>
    </header>
  );
}

function GuidedStep({
  q,
  step,
  total,
  chosenId,
  revealed,
  onAnswer,
  onContinue,
}: {
  q: PresentedSpot['guided'][number];
  step: number;
  total: number;
  chosenId?: string;
  revealed: boolean;
  onAnswer: (id: string) => void;
  onContinue: () => void;
}) {
  const right = chosenId === q.correctId;
  return (
    <section class="panel guided">
      <div class="note">
        Question {step} of {total}
      </div>
      <h2>{q.prompt}</h2>
      <div class="opts">
        {q.options.map((o, i) => {
          const cls = revealed ? (o.id === q.correctId ? ' correct' : o.id === chosenId ? ' incorrect' : ' faded') : '';
          return (
            <button key={o.id} class={`btn opt${cls}`} disabled={revealed} onClick={() => onAnswer(o.id)}>
              {o.label}
              <span class="kbd">{i + 1}</span>
            </button>
          );
        })}
      </div>
      {revealed && (
        <div class="guided-explain">
          <p>
            <b class={right ? 'right' : 'wrong'}>{right ? 'Right.' : 'Not quite.'}</b> {q.explain}
          </p>
          <button class="btn primary" onClick={onContinue}>
            {step < total ? 'Next question' : 'Choose your action'} <span class="kbd">Space</span>
          </button>
        </div>
      )}
    </section>
  );
}

function FlagModal({ onClose, onSend }: { onClose: () => void; onSend: (note: string) => Promise<void> }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <Modal title="Flag this spot" onClose={onClose}>
      <p class="muted">Think the answer is wrong, or the explanation is unclear? Say why. Flags are kept with the spot so the content can be checked and corrected later.</p>
      <textarea ref={ref} rows={4} value={note} placeholder="e.g. Checking back looks better here because…" onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} />
      <div class="row modal-actions">
        <span class="spacer" />
        <button class="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          class="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onSend(note.trim());
            setBusy(false);
          }}
        >
          Save flag
        </button>
      </div>
    </Modal>
  );
}
