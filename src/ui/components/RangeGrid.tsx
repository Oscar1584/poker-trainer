import { useState } from 'preact/hooks';
import { GRID } from '../../core/hands';

const hands = GRID.flat();

/** One coloured segment inside a grid cell: share of the cell's combos (0..1) and a colour. */
export interface CellPart {
  share: number;
  color: string;
  label: string;
}

/**
 * 13x13 hand grid. `cell(hand)` returns stacked parts (left to right) and an optional opacity
 * used to show how much of the class is in the range (e.g. after card removal or partial weights).
 */
export function RangeGrid({
  cell,
  highlight,
  legend,
  title,
}: {
  cell: (hand: string) => { parts: CellPart[]; weight: number };
  highlight?: string;
  legend?: { color: string; label: string }[];
  title?: string;
}) {
  const [selected, select] = useState(highlight ?? hands[0]);
  const describe = (hand: string, parts: CellPart[]) => hand + ': ' + (parts.length
    ? parts.map(p => p.label + ' ' + Math.round(p.share * 1000) / 10 + '%').join(', ')
    : 'Outside the range');
  return (
    <div>
      {title && <h3>{title}</h3>}
      <div class="range-scroll">
        <div class="rgrid" role="group" aria-label={title ?? 'Hand range'}>
          {hands.map((hand, index) => {
            const { parts, weight } = cell(hand);
            const label = describe(hand, parts);
            let x = 0;
            return (
              <button
                type="button"
                key={hand}
                aria-label={label}
                aria-pressed={selected === hand}
                class={hand === highlight ? 'hero-hand' : ''}
                title={label}
                tabIndex={hand === selected ? 0 : -1}
                onClick={() => select(hand)}
                onFocus={() => select(hand)}
                onKeyDown={e => {
                  const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -13, ArrowDown: 13 }[e.key];
                  if (!offset) return;
                  e.preventDefault();
                  const next = e.currentTarget.parentElement?.children[index + offset];
                  if (next instanceof HTMLButtonElement) next.focus();
                }}
              >
                {parts.map((p, i) => {
                  const el = <i key={i} style={{ left: `${x * 100}%`, width: `${p.share * 100}%`, background: p.color, opacity: 0.35 + 0.65 * Math.min(1, weight) }} />;
                  x += p.share;
                  return el;
                })}
                <span>{hand}</span>
              </button>
            );
          })}
        </div>
      </div>
      <p class="range-readout">{describe(selected, cell(selected).parts)}</p>
      {legend && (
        <div class="legend">
          {legend.map((l) => (
            <span key={l.label}>
              <i style={{ background: l.color }} />
              {l.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
