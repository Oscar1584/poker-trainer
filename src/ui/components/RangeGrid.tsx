import { GRID } from '../../core/hands';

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
  return (
    <div>
      {title && <h3>{title}</h3>}
      <div class="rgrid">
        {GRID.flat().map((hand) => {
          const { parts, weight } = cell(hand);
          let x = 0;
          return (
            <div
              key={hand}
              title={`${hand}${parts.length ? ': ' + parts.map((p) => `${p.label} ${Math.round(p.share * 100)}%`).join(', ') : ''}`}
              style={{ opacity: weight > 0 ? 0.35 + 0.65 * Math.min(1, weight) : 1, outline: hand === highlight ? '2px solid #ffe08a' : undefined, zIndex: hand === highlight ? 2 : undefined }}
            >
              {parts.map((p, i) => {
                const el = <i key={i} style={{ left: `${x * 100}%`, width: `${p.share * 100}%`, background: p.color }} />;
                x += p.share;
                return el;
              })}
              <span>{hand}</span>
            </div>
          );
        })}
      </div>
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
