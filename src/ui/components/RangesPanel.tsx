import { useEffect, useRef, useState } from 'preact/hooks';
import { handClassOf } from '../../core/hands';
import type { Feedback } from '../../session/types';
import type { RangeCell, RangeDisplay } from '../../strategy/types';
import { revealSection, Seg } from './Controls';
import { HAND_GROUPS, actionColor } from '../names';
import { type CellPart, RangeGrid } from './RangeGrid';

type ColorBy = 'actions' | 'hit';

const IN_RANGE = '#3d6f8f';

function cellParts(cell: RangeCell | undefined, by: ColorBy, labels: Map<string, string>): { parts: CellPart[]; weight: number } {
  if (!cell || cell.weight <= 0) return { parts: [], weight: 0 };
  if (by === 'actions' && cell.actions) {
    const parts = Object.entries(cell.actions)
      .filter(([, v]) => v > 0.001)
      .sort(([a], [b]) => order(a) - order(b))
      .map(([id, share]) => ({ share, color: actionColor(id), label: labels.get(id) ?? id }));
    return { parts, weight: cell.weight };
  }
  if (by === 'hit' && cell.hit) {
    const parts = HAND_GROUPS.filter((g) => (cell.hit![g.id] ?? 0) > 0.001).map((g) => ({ share: cell.hit![g.id]!, color: g.color, label: g.label }));
    return { parts, weight: cell.weight };
  }
  return { parts: [{ share: 1, color: IN_RANGE, label: 'In range' }], weight: cell.weight };
}

/** Passive actions first, then bets from small to large, all-in last (fold before everything). */
function order(id: string): number {
  if (id === 'fold') return 0;
  if (id === 'check' || id === 'call') return 1;
  if (id === 'allin') return 9;
  if (id.includes('small') || id === 'raise:open') return 2;
  if (id.includes('medium') || id === 'raise:3bet') return 3;
  if (id.includes('large')) return 4;
  return 5;
}

function hasActions(d?: RangeDisplay) {
  return !!d && Object.values(d.classes).some((c) => c.actions);
}
function hasHit(d?: RangeDisplay) {
  return !!d && Object.values(d.classes).some((c) => c.hit);
}

export function RangesPanel({ fb: { result, presented } }: { fb: Feedback }) {
  const { legal, spot } = presented;
  const hero = result.display?.hero;
  const villain = result.display?.villain;
  const canActions = hasActions(hero) || hasActions(villain);
  const canHit = hasHit(hero) || hasHit(villain);
  const [by, setBy] = useState<ColorBy>(canActions ? 'actions' : 'hit');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => revealSection(ref.current), []);
  if (!hero && !villain) return <p class="note">No range data for this spot.</p>;
  const labels = new Map<string, string>(legal.map((l) => [l.id, l.label]));
  for (const a of result.actions) labels.set(a.id, a.label);

  const hitLegend = HAND_GROUPS.map((g) => ({ color: g.color, label: g.label }));
  const legendFor = (d: RangeDisplay) => {
    if (by === 'actions' && hasActions(d))
      return [...new Set(Object.values(d.classes).flatMap((c) => Object.keys(c.actions ?? {})))]
        .sort((a, b) => order(a) - order(b))
        .map((id) => ({ color: actionColor(id), label: labels.get(id) ?? id }));
    if (by === 'hit' && hasHit(d)) return hitLegend;
    return [{ color: IN_RANGE, label: 'In range' }];
  };

  return (
    <div class="ranges" ref={ref}>
      {canActions && canHit && (
        <div class="row">
          <span class="note">Colour by</span>
          <Seg<ColorBy>
            label="Colour the grids by"
            value={by}
            onChange={setBy}
            options={[
              { id: 'actions', label: 'Actions' },
              { id: 'hit', label: 'How the board hits' },
            ]}
          />
        </div>
      )}
      <div class="ranges-grid">
        {hero && (
          <RangeGrid
            title={hero.label}
            highlight={handClassOf(spot.heroCards[0], spot.heroCards[1])}
            cell={(h) => cellParts(hero.classes[h], by, labels)}
            legend={legendFor(hero)}
          />
        )}
        {villain && (
          <RangeGrid
            title={villain.label}
            cell={(h) => cellParts(villain.classes[h], by, labels)}
            legend={legendFor(villain)}
          />
        )}
      </div>
      <p class="note">Faded cells are only partly in the range (card removal or mixed frequencies). Your hand is outlined.</p>
    </div>
  );
}
