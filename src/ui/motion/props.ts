/** Drawings, coloured by the look's variables. */
const SUITS: Record<string, string> = {
  s: 'M12 1.5C14 5.5 21.5 9 21.5 14.2c0 2.8-2 4.6-4.4 4.6-1.6 0-3-.7-4-2 .2 2.3 1 4.2 2.7 5.7H8.2c1.7-1.5 2.5-3.4 2.7-5.7-1 1.3-2.4 2-4 2-2.4 0-4.4-1.8-4.4-4.6C2.5 9 10 5.5 12 1.5z',
  h: 'M12 21.8C5 15.8 2 12 2 7.8 2 4.6 4.3 2.6 7 2.6c2 0 3.8 1.1 5 3 1.2-1.9 3-3 5-3 2.7 0 5 2 5 5.2 0 4.2-3 8-10 14z',
  d: 'M12 1.2C14 6 17 9.5 20.6 12 17 14.5 14 18 12 22.8 10 18 7 14.5 3.4 12 7 9.5 10 6 12 1.2z',
  c: 'M12 1.8a4.6 4.6 0 0 1 3.9 7 4.7 4.7 0 1 1 1.3 9.1c-1.7 0-3.2-.9-4-2.3.2 2.6.9 4.6 2.6 6.4H8.2c1.7-1.8 2.4-3.8 2.6-6.4-.8 1.4-2.3 2.3-4 2.3a4.7 4.7 0 1 1 1.3-9.1 4.6 4.6 0 0 1 3.9-7z',
};

const svg = (box: number, size: number, inner: string) => `<svg viewBox="0 0 ${box} ${box}" width="${size}" height="${size}" style="display:block">${inner}</svg>`;

/** Rank and colour of a card like 'As', ready to print. */
export const cardText = (card: string) => ({ rank: card[0] === 'T' ? '10' : card[0], ink: `var(--suit-${card[1]})` });
export const suit = (card: string, size: number) => svg(24, size, `<path d="${SUITS[card[1]]}" fill="${cardText(card).ink}"/>`);

/** A playing card face, w x h px. */
export function cardFace(card: string, w: number, h: number): string {
  const { rank, ink } = cardText(card), size = Math.min(h * 0.4, w * 0.56) * (rank === '10' ? 0.86 : 1);
  return `<div class="seg-card" style="color:${ink}"><b style="font-size:${Math.round(size)}px">${rank}</b>${suit(card, Math.round(Math.min(h * 0.42, w * 0.58)))}</div>`;
}
export const cardBack = '<div class="seg-card seg-back"></div>';
/** The back of a card as wide as an option. */
export const wideBack = '<div class="seg-card seg-back wide"></div>';

/** A clay chip seen from above. */
export function chip(size: number): string {
  const at = (r: number, deg: number) => [Math.cos, Math.sin].map((f) => (50 + r * f((deg * Math.PI) / 180)).toFixed(1)).join(' ');
  const spots = [0, 60, 120, 180, 240, 300].map((m) => `M${at(49, m - 11)}A49 49 0 0 1 ${at(49, m + 11)}L${at(36, m + 9)}A36 36 0 0 0 ${at(36, m - 9)}Z`).join('');
  return svg(100, size, `<circle cx="50" cy="50" r="49" fill="var(--chip-body)"/><path d="${spots}" fill="var(--chip-spot)"/><g fill="none" stroke-width="1.5"><circle cx="50" cy="50" r="48.4" stroke="#000" stroke-opacity=".28"/><circle cx="50" cy="50" r="34" stroke="var(--chip-spot)" stroke-dasharray="3 3.1"/><circle cx="50" cy="50" r="27" stroke="var(--chip-ink)" stroke-opacity=".55"/></g><path transform="translate(33.5 33) scale(1.38)" d="${SUITS.s}" fill="var(--chip-ink)"/>`);
}

/** The edge of a chip lying down, w x h px, turned by some degrees so that its spots do not line up with its neighbours'. */
export function chipEdge(w: number, h: number, turn: number, swapped: boolean): string {
  const [body, spot] = swapped ? ['--chip-spot', '--chip-body'] : ['--chip-body', '--chip-spot'];
  const at = (deg: number) => `${(50 + 50 * Math.sin((Math.min(90, Math.max(-90, deg)) * Math.PI) / 180)).toFixed(1)}%`;
  let stops = '';
  for (let deg = turn - 120; deg < 105; deg += 60) {
    if (deg > -105) stops += `,var(${body}) ${at(deg - 12)},var(${spot}) ${at(deg - 12)} ${at(deg + 12)},var(${body}) ${at(deg + 12)}`;
  }
  return `<div style="width:${w}px;height:${h}px;border-radius:2px;box-shadow:inset 0 0 0 .6px #0006,inset 0 -1.5px #0003;background:linear-gradient(90deg${stops})"></div>`;
}
