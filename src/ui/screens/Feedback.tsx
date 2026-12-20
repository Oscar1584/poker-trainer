import { useEffect, useRef, useState } from 'preact/hooks';
import { handClassOf } from '../../core/hands';
import type { Feedback } from '../../session/types';
import { RangesPanel } from '../components/RangesPanel';
import { fmtBB, fmtLoss, fmtPct, fmtSigned } from '../format';
import { checkBackUndervalued, confidenceForChoice } from '../../strategy/grade';
import { GRADE_LABEL, actionColor, confidenceInfo, sourceLabel } from '../names';

/** Grade, explanation, per-action table and the range grids for an answered spot. */
export function FeedbackPanel({
  fb,
  showDetail,
  setShowDetail,
  showRanges,
  setShowRanges,
}: {
  fb: Feedback;
  showDetail: boolean;
  setShowDetail: (v: boolean) => void;
  showRanges: boolean;
  setShowRanges: (v: boolean) => void;
}) {
  const { grade, result, explanation: ex } = fb;
  const confKey = confidenceForChoice(result, grade, fb.presented.spot.pot);
  const baseConf = confidenceInfo(confKey, result.source, grade.grade === 'mistake');
  // A borderline chart answer can still be graded a mistake: don't say "either is fine" then.
  const conf = checkBackUndervalued(result, grade)
    ? { label: baseConf.label, help: "Uncertain: the model doesn't count what a strong hand wins on later streets after checking back, so this check probably costs less than shown." }
    : confKey === 'close' && grade.grade === 'mistake' && result.source !== 'solver'
      ? { label: baseConf.label, help: 'Close: a borderline spot that small details can flip, but your choice is still outside the accepted answers.' }
      : baseConf;
  const [confOpen, setConfOpen] = useState(false);
  useEffect(() => setConfOpen(false), [fb]);
  // A section opened by its button or by its key (D, R) can land below the fold of the panel: bring it into view.
  const detailRef = useRef<HTMLDivElement>(null);
  const rangesRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showDetail) revealSection(detailRef.current);
  }, [showDetail]);
  useEffect(() => {
    if (showRanges) revealSection(rangesRef.current);
  }, [showRanges]);
  const maxAbs = Math.max(0.01, ...result.actions.map((a) => Math.abs(a.ev)));
  const heroClass = handClassOf(fb.presented.spot.heroCards[0], fb.presented.spot.heroCards[1]);
  const ratingDelta = fb.ratingBefore !== undefined && fb.ratingAfter !== undefined ? fb.ratingAfter - fb.ratingBefore : null;

  return (
    <section class={`panel feedback g-${grade.grade}`}>
      <div class="row grade-row">
        <span class={`grade ${grade.grade}`}>{GRADE_LABEL[grade.grade]}</span>
        {grade.grade !== 'best' && <span class="evloss">{fmtLoss(grade.evLoss)}</span>}
        <button
          type="button"
          class={`chip ${confKey} chip-btn`}
          title={conf.help}
          aria-expanded={confOpen}
          onClick={() => setConfOpen(!confOpen)}
        >
          {conf.label} <span aria-hidden="true">ⓘ</span>
        </button>
        {ratingDelta !== null && (
          <span class="chip" title="Your rating before and after this spot">
            {Math.round(fb.ratingBefore!)} → {Math.round(fb.ratingAfter!)}{' '}
            <b class={ratingDelta >= 0 ? 'right' : 'wrong'}>
              {ratingDelta >= 0 ? '+' : '−'}
              {Math.abs(Math.round(ratingDelta))}
            </b>
          </span>
        )}
      </div>
      {confOpen && <p class="conf-help">{conf.help}</p>}

      <p class="note">{sourceLabel(result)}{result.source === 'solver' && ' · You chose ' + result.actions.find(a => a.id === grade.chosen)?.label}</p>
      <p class="headline">{ex.headline}</p>
      {ex.prose
        ? ex.short.map((s, i) => (
            <p key={i} class="coach">
              {s}
            </p>
          ))
        : ex.short.length > 0 && (
            <ul class="bullets">
              {ex.short.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
      {ex.rule && (
        <p class="rule">
          <b>Next time · </b>
          {ex.rule}
        </p>
      )}

      {ex.comparison && (
        <details key={result.spotId}>
          <summary>{ex.comparison.question}</summary>
          <p class="coach">{ex.comparison.answer}</p>
        </details>
      )}
      <button type="button" class="linkish" aria-expanded={showDetail} onClick={() => setShowDetail(!showDetail)}>
        {showDetail ? 'Less detail' : 'Numbers & details'} <span class="kbd">D</span>
      </button>
      {showDetail && (
        <div class="detail" ref={detailRef}>
          <table class="data acts" aria-label="All options">
            <thead>
              <tr>
                <th>Option</th>
                <th class="num" title="Estimated value in bb, compared with folding now">
                  EV
                </th>
                <th>How often</th>
              </tr>
            </thead>
            <tbody>
              {result.actions.map((a) => {
                const mine = a.id === grade.chosen;
                const best = a.id === result.bestId;
                return (
                  <tr key={a.id} class={`${mine ? 'mine' : ''}${best ? ' best' : ''}`}>
                    <td>
                      <span class="swatch" style={{ background: actionColor(a.id) }} />
                      {a.label}
                      {best && <span class="tag good">best</span>}
                      {mine && <span class="tag">you</span>}
                    </td>
                    <td class="num">
                      {fmtSigned(a.ev)}
                      <div class="evtrack" style={{ justifyContent: a.ev < 0 ? 'flex-start' : 'flex-end' }} aria-hidden="true">
                        <i style={{ width: `${(Math.abs(a.ev) / maxAbs) * 100}%`, background: a.ev >= 0 ? 'var(--good)' : 'var(--bad)' }} />
                      </div>
                    </td>
                    <td class="freq">
                      <div class="bar" aria-hidden="true">
                        <i style={{ width: `${a.freq * 100}%` }} />
                      </div>
                      <span>{fmtPct(a.freq)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p class="note">EV compares each play with folding, in big blinds. Pot {fmtBB(fb.presented.spot.pot)}bb. {result.source === 'model-v1' ? 'Frequencies are estimates derived from EV.' : 'How often shows the share of times each option is used with this hand.'}</p>
          {ex.detail.length > 0 && (
            <ul class="bullets">
              {ex.detail.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
          {ex.yourChoice && (
            <p>
              <b>Your choice: </b>
              {ex.yourChoice}
            </p>
          )}
          {ex.caveats.length > 0 && (
            <ul class="caveats">
              {ex.caveats.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <button type="button" class="btn small" aria-expanded={showRanges} onClick={() => setShowRanges(!showRanges)}>
        {showRanges ? 'Hide ranges' : 'Show ranges'} <span class="kbd">R</span>
      </button>
      {showRanges && (
        <div ref={rangesRef}>
          <RangesPanel result={result} legal={fb.presented.legal} heroClass={heroClass} />
        </div>
      )}
    </section>
  );
}

/** Scrolls a newly opened section into view (no-op where scrollIntoView options are unsupported). */
function revealSection(el: HTMLElement | null): void {
  if (!el) return;
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  try {
    el.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  } catch {
    /* old browsers */
  }
}
