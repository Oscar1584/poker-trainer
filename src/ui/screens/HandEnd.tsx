import type { Feedback, HandEnd } from '../../session/types';
import { CardText } from '../components/PlayingCard';
import { fmtLoss } from '../format';
import { GRADE_LABEL } from '../names';

/** Full-hand mode: the line the hand went on with after a graded decision. */
export function continuationNote(fb: Feedback): string | null {
  if (!fb.hand || !fb.continuation) return null;
  const label = fb.hand.applied.label.toLowerCase();
  if (fb.continuation === 'best') return `You took a mistake line; continuing on the best line: ${label}.`;
  if (fb.continuation === 'yours') return 'The hand continues on your line.';
  // Ended: say which action ended it when the trainer swapped in the best one.
  return fb.hand.applied.by === 'best' ? `The hand went on with the best action (${label}), and it is over.` : null;
}

/**
 * Full-hand mode: the end of a hand (why it ends, the villain's cards, untrained decisions the
 * trainer played, the graded decisions). The session screen shows the final table and the whole line
 * in place of the decision's table.
 */
export function HandEndPanel({ end, number }: { end: HandEnd; number: number }) {
  const graded = end.decisions.length;
  const mistakes = end.decisions.filter((d) => d.grade === 'mistake').length;
  return (
    <section class="panel hand-end" aria-live="polite">
      <div class="row">
        <h2>Hand {number} is over</h2>
        <span class="spacer" />
        <span class={`chip ${mistakes ? 'close' : 'clear'}`}>{end.evLoss < 0.005 ? 'No EV lost' : `${fmtLoss(end.evLoss)} this hand`}</span>
      </div>
      <p>{end.message}</p>
      <p class="hand-villain">
        {end.villain} had <CardText cards={end.villainCards} />
      </p>
      {end.notes.length > 0 && (
        <ul class="hand-notes">
          {end.notes.map((n, i) => (
            <li key={i} class="note">
              {n}
            </li>
          ))}
        </ul>
      )}
      <h3>
        {graded} decision{graded === 1 ? '' : 's'}
        {mistakes ? `, ${mistakes} mistake${mistakes === 1 ? '' : 's'}` : ''}
      </h3>
      <ol class="hand-decisions">
        {end.decisions.map((d) => (
          <li key={d.step}>
            <span class="hd-concept">{d.conceptName}</span>
            <span class="hd-choice">
              {d.chosen}
              {d.grade !== 'best' && <span class="dim"> (best: {d.best})</span>}
            </span>
            <span class={`grade-s ${d.grade}`}>{GRADE_LABEL[d.grade]}</span>
            <span class="hd-loss">{d.grade === 'best' ? '' : fmtLoss(d.evLoss)}</span>
            {d.by === 'best' && <span class="note hd-line">The hand went on with the best action.</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}
