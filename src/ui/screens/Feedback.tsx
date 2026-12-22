import { useEffect, useRef, useState } from 'preact/hooks';
import type { Feedback } from '../../session/types';
import { revealSection } from '../components/Controls';
import { RangesPanel } from '../components/RangesPanel';
import type { Point } from '../../strategy/explanation';
import { fmtBB, fmtLoss, fmtPct, fmtSigned } from '../format';
import { confidenceForChoice } from '../../strategy/grade';
import { GRADE_LABEL, actionColor, answerDoubt, sourceLabel } from '../names';

/** Grade, explanation, per-action table and the range grids for an answered spot. */
export function FeedbackPanel({
  fb,
  showDetail,
  setShowDetail,
  showRanges,
  setShowRanges,
  rangesBeside,
}: {
  fb: Feedback;
  showDetail: boolean;
  setShowDetail: (v: boolean) => void;
  showRanges: boolean;
  setShowRanges: (v: boolean) => void;
  /** There is room to show the ranges next to this panel, so the session screen does. */
  rangesBeside: boolean;
}) {
  const { grade, result, explanation: ex } = fb;
  const doubt = answerDoubt(confidenceForChoice(result, grade), result.source, grade.grade === 'mistake');
  const [doubtOpen, setDoubtOpen] = useState(false);
  useEffect(() => setDoubtOpen(false), [fb]);
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showDetail) revealSection(detailRef.current);
  }, [showDetail]);
  const maxAbs = Math.max(0.01, ...result.actions.map((a) => Math.abs(a.ev)));
  const ratingDelta = fb.ratingBefore !== undefined && fb.ratingAfter !== undefined ? fb.ratingAfter - fb.ratingBefore : null;

  return (
    <section class={`panel feedback g-${grade.grade}`}>
      <div class="row grade-row">
        <span class={`grade ${grade.grade}`}>{GRADE_LABEL[grade.grade]}</span>
        {grade.grade !== 'best' && <span class="evloss">{fmtLoss(grade.evLoss)}</span>}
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
      <p class="headline">{ex.headline}</p>
      <Lesson point={ex.why} />
      {ex.other && <Lesson point={ex.other} />}
      <p class="takeaway">
        <b>Remember: </b>
        {ex.takeaway}
      </p>
      <div class="row answer-source">
        <span class="note">{sourceLabel(result)}</span>
        {doubt && (
          <button type="button" class="chip chip-btn" title={doubt.help} aria-expanded={doubtOpen} onClick={() => setDoubtOpen(!doubtOpen)}>
            {doubt.label} <span aria-hidden="true">ⓘ</span>
          </button>
        )}
      </div>
      {doubt && doubtOpen && <p class="doubt-help">{doubt.help}</p>}
      <table class="data acts" aria-label="All options">
        <thead>
          <tr>
            <th>Option</th>
            <th class="num" title="Expected value in bb, compared with folding now">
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
      {ex.comparison && (
        <details key={result.spotId}>
          <summary>{ex.comparison.question}</summary>
          <p>{ex.comparison.answer}</p>
        </details>
      )}
      <div class="row">
        <button type="button" class="linkish" aria-expanded={showDetail} onClick={() => setShowDetail(!showDetail)}>
          {showDetail ? 'Less detail' : 'More detail'} <span class="kbd">D</span>
        </button>
        <button type="button" class="btn small" aria-expanded={showRanges} onClick={() => setShowRanges(!showRanges)}>
          {showRanges ? 'Hide ranges' : 'Show ranges'} <span class="kbd">R</span>
        </button>
      </div>
      {showDetail && (
        <div class="detail" ref={detailRef}>
          <p class="note">EV compares each play with folding, in big blinds. Pot {fmtBB(fb.presented.spot.pot)}bb. How often shows the share of times each option is used with this hand.</p>
          {ex.detail.length > 0 && (
            <ul class="bullets">
              {ex.detail.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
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
      {showRanges && !rangesBeside && <RangesPanel fb={fb} />}
    </section>
  );
}

function Lesson({ point }: { point: Point }) {
  return (
    <div class="lesson">
      <h3>{point.title}</h3>
      <p>{point.text}</p>
    </div>
  );
}
