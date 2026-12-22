import { coverName, div, hide, mid, put, px, thenRemove, type Box, type Run, type Scene } from './engine';
import { cardBack, cardFace, cardText, suit, wideBack } from './props';

/** Hands that differ from option to option. */
const FOURS = ['As Ks Qs Js', '9h 8h 7h 6h', 'Qd Jd Td 9d'];
const HOLE = ['As Ks', 'Qh Qc', 'Jd Td'];
const FIVES = ['Kc Kh Ks Ad Ah', '7h Jh Qh Kh Ah', '5d 6c 7h 8s 9h'];
const handFor = (s: Scene, hands: string[]) => hands[s.to % hands.length].split(' ');

const OUT = 'cubic-bezier(.2,.8,.2,1)';
const fill = { position: 'absolute', inset: '0' };

/** Time in ms, the frame, and the easing to the next one. */
type Key = [ms: number, frame: Keyframe, easing?: string];
/** Plays keys on an element. The first frame also holds before its time, and the last one stays. */
function play(s: Scene, el: Element, ...keys: Key[]): Animation {
  const end = keys[keys.length - 1][0];
  const frames = keys.map(([ms, frame, easing]): Keyframe => ({ ...frame, offset: ms / end, ...(easing && { easing }) }));
  return s.anim(el, [{ ...keys[0][1], offset: 0 }, ...frames], end, { fill: 'both' });
}
const playOut = (s: Scene, el: Element, ...keys: Key[]) => thenRemove(play(s, el, ...keys), el);

/** Place of a card, with a shadow that grows as it is lifted. */
const move = (x: number, y = 0, lift = 2): Keyframe => ({
  transform: `translate(${x}px,${y}px)`,
  filter: `drop-shadow(0 ${lift}px ${lift}px rgba(0,0,0,${Math.min(0.38, lift * 0.19)}))`,
});
/** Turn of a card in degrees: y round its long axis, x end over end, z flat on the table. 0 is face up, 180 face down. */
const turn = (y = 0, x = 0, z = 0): Keyframe => ({ transform: `perspective(420px) rotateZ(${z}deg) rotateX(${x}deg) rotateY(${y}deg)` });

/** A card with two sides: el is moved, turner is turned. */
function twoSided(s: Scene, box: Box, front: HTMLElement, back: HTMLElement, y = 0, h = s.h) {
  const el = put(s.over, box.x, box.w, { top: px(y), height: px(h) }), turner = div({ ...fill, transformStyle: 'preserve-3d' });
  el.append(turner);
  const [frontSide, backSide] = [front, back].map((face, i) => {
    const side = div({ ...fill, backfaceVisibility: 'hidden', transform: `rotateY(${i * 180}deg)` });
    side.append(face);
    turner.append(side);
    return side;
  });
  return { el, turner, frontSide, backSide };
}
const smallCard = (s: Scene, x: number, card: string, w: number, h: number) =>
  twoSided(s, { x: x - w / 2, w }, div(fill, cardFace(card, w, h)), div(fill, cardBack), (s.h - h) / 2, h);
/** Option i, selected, as a wide card. */
const wideCard = (s: Scene, box: Box, i: number) => twoSided(s, box, s.face(i), div(fill, wideBack));

/** The new selection and its name turn up from edge-on, with a little give at the end. Cards cover the plain name at `covered`. */
function reveal(s: Scene, covered: number, t0: number, t1: number, endOverEnd = false) {
  const way = s.d > 0 || endOverEnd ? 1 : -1, at = (deg: number) => (endOverEnd ? turn(0, deg * way) : turn(deg * way));
  coverName(s, covered, t0);
  hide(s, s.pill, t0);
  for (const el of [s.pill, s.words[s.to]]) {
    s.anim(el, [{ ...at(-90), easing: 'cubic-bezier(.2,.7,.5,1)' }, { ...at(8), offset: 0.7, easing: 'ease-in-out' }, at(0)], t1 - t0, { delay: t0, fill: 'none' });
  }
}
/** The old selection turns edge-on and is gone. */
function turnAway(s: Scene, ms: number, endOverEnd = true) {
  const old = wideCard(s, s.a, s.from);
  playOut(s, old.el, [0, {}], [ms, {}]);
  play(s, old.turner, [0, turn(), 'ease-in'], [ms, endOverEnd ? turn(0, 90) : turn(s.d * 90)]);
}

/** Cards cover the new choice face down, turn up one by one, then turn again to show its name. */
export const cardFlip: Run = (s) => {
  const { a, b, d, h } = s, n = Math.max(3, Math.min(4, Math.round(b.w / 34))), step = b.w / n, w = Math.min(33, step - 1), tall = 44;
  const start = (order: number) => 90 + order * 28, turned = 250, end = start(n - 1) + turned;
  const shown = (k: number): Keyframe => {
    const rest = k < n ? `${100 - (100 * k) / n}%` : '-8px';
    return { clipPath: d > 0 ? `inset(-8px ${rest} -8px -8px)` : `inset(-8px -8px -8px ${rest})` };
  };
  coverName(s, 40, end);
  // Each card is taken away once it lies flat, and the same share of the finished option shows instead.
  s.pill.append(s.face(s.to));
  play(s, s.pill, [0, shown(0), 'step-end'], ...Array.from({ length: n }, (_, k): Key => [start(k) + turned, shown(k + 1), 'step-end']));
  handFor(s, FOURS).slice(0, n).forEach((face, k) => {
    const t = start(d > 0 ? k : n - 1 - k), x = b.x + step * (k + 0.5), card = smallCard(s, x, face, w, tall);
    // The card's share of the new selection, which takes the place of its back.
    const name = put(card.turner, (w - step) / 2, step + 0.6, { top: px((tall - h) / 2), height: px(h), overflow: 'hidden', backfaceVisibility: 'hidden', transform: 'rotateY(180deg)' });
    put(name, -k * step, b.w).append(s.face(s.to));
    playOut(s, card.el, [0, move(mid(a) - x), OUT], [t + 18, move(0, 0, 3)], [t + 205, move(0, 0, 3)], [t + 235, move(0, 0, 0)], [t + turned, move(0, 0, 0)]);
    play(s, card.turner, [t, turn(d * 180), 'ease-in-out'], [t + 105, turn(0)], [t + 165, turn(0), 'cubic-bezier(.4,0,.4,1.3)'], [t + turned, turn(-d * 180)]);
    play(s, card.backSide, [t + 135, { opacity: 1 }], [t + 136, { opacity: 0 }]);
    play(s, name, [t + 135, { opacity: 0 }], [t + 136, { opacity: 1 }]);
  });
  turnAway(s, 85);
  return end;
};

/** The card slides over face down, one corner is lifted for a look at two cards, then it is turned up. */
export const peek: Run = (s) => {
  const { a, b, d, h } = s, size = Math.min(42, h), card = wideCard(s, b, s.from);
  const slid = 160, up = 215, down = 265, flat = 295, edge = 340, end = 425;
  const at = ({ x, w }: Box): Keyframe => ({ left: px(x), width: px(w) });
  playOut(s, card.el, [0, at(a), OUT], [slid, at(b)], [edge, at(b)]);
  play(s, card.turner, [0, turn(), 'ease-in-out'], [135, turn(d * 180)], [flat - 5, turn(d * 180), 'ease-in'], [edge, turn(d * 180, -90)]);

  /** The corner is lifted by n px along both edges and put down again. */
  const lift = (frame: (n: number) => Keyframe): Key[] => [[142, frame(0), OUT], [up, frame(size)], [down, frame(size), 'ease-in'], [flat, frame(0)]];
  play(s, card.backSide, ...lift((n) => ({ clipPath: `polygon(0 0,100% 0,100% calc(100% - ${n}px),calc(100% - ${n}px) 100%,0 100%)` })));
  handFor(s, HOLE).forEach((face, i) => {
    const shift = i ? 0 : 20, { rank, ink } = cardText(face);
    const flap = put(s.over, b.x + b.w - size - shift, size, { top: px(h - size), height: px(size), background: 'var(--card-bg)', color: ink, borderRadius: '5px 0 0' },
      `<b style="position:absolute;left:4px;top:2px;font:700 18px/1 Georgia,serif">${rank}</b><div style="position:absolute;left:4px;top:19px">${suit(face, 10)}</div>`);
    playOut(s, flap, ...lift((n) => ({ transform: `translate(${size - n}px,${size - n}px)`, clipPath: `polygon(0 0,${n + shift}px 0,${shift}px ${n}px,0 ${n}px)` })));
  });
  reveal(s, 70, edge, end, true);
  return end;
};

/** A hand of five opens into a fan on the way over, closes and turns into the new choice. */
export const fan: Run = (s) => {
  const across = 215, shut = 320, edge = 354, end = 430, hand = put(s.over, mid(s.b) - 15, 30);
  playOut(s, hand, [0, move(-s.d * s.dist), 'cubic-bezier(.65,0,.35,1)'], [across, move(0, 4, 6)], [shut, move(0, 0, 3)], [edge, move(0)]);
  handFor(s, FIVES).forEach((face, k) => {
    const card = put(hand, 0, 30, { top: px((s.h - 42) / 2), height: '42px', transformOrigin: '50% 135%' }, cardFace(face, 30, 42)), z = (k - 2) * 19;
    const at = (deg: number, y = 0): Keyframe => ({ transform: `perspective(420px) rotate(${deg}deg) rotateY(${y}deg)` });
    play(s, card, [20, at(0), 'cubic-bezier(.3,1.6,.5,1)'], [195 + k * 7, at(z)], [262, at(z * 1.04), 'cubic-bezier(.6,0,.8,.7)'], [shut, at(0), 'ease-in'], [edge, at(0, 90)]);
  });
  turnAway(s, 80, false);
  reveal(s, 130, edge, end);
  return end;
};

/** Two half packs drop into each other card by card, are pushed square and turned up. */
export const riffle: Run = (s) => {
  const x = mid(s.b), dropped = 300, square = 332, edge = 368, end = 442;
  turnAway(s, 85);
  for (let k = 0; k < 8; k++) {
    const side = k % 2 ? 1 : -1, level = k >> 1, card = smallCard(s, x, 'As', 31, 43), t = 76 + k * 19, up = -level * 1.6;
    // At the ends of the switch the outer pack stays closer in.
    const apart = Math.min(36, Math.max(8, (side > 0 ? s.W - x : x) - 14)), near = Math.min(apart, 18 - level * 3.5);
    const at = (dx: number, y: number, lift = 0.5) => move(side * dx, y, lift), lean = (z: number) => turn(180, 0, side * z);
    playOut(s, card.el,
      [0, move(-s.d * s.dist + side * 14, up, 0.3), OUT], [88 + k * 2, at(apart, up - 5)],
      [t + 18, at(apart, up - 5), 'ease-in'], [t + 88, at(near, up / 2)],
      [dropped, at(near, up / 2), 'cubic-bezier(.5,0,.8,.6)'], [square, at(0, 0, 0.3)], [edge, at(0, 0, 0.3)]);
    play(s, card.turner,
      [0, turn(180), OUT], [88, lean(-17)], [t + 18, lean(-17), 'ease-in'], [t + 88, lean(-5)],
      [dropped, lean(-5)], [square, turn(180), 'ease-in'], [edge, turn(180 + s.d * 90)]);
  }
  reveal(s, 60, edge, end);
  return end;
};

/** The top half of the pack is carried over, then the bottom half goes on top of it. */
export const cut: Run = (s) => {
  const { a, b, d } = s, landed = 355, end = 420;
  const at = (p: number, peak: number): Keyframe => {
    const q = p * p * (3 - 2 * p), up = 4 * p * (1 - p);
    return {
      left: px(a.x + (b.x - a.x) * q),
      width: px(a.w + (b.w - a.w) * q),
      transform: `translateY(${-peak * up}px) rotate(${d * up * 4}deg)`,
      filter: `drop-shadow(0 ${1 + up * 9}px ${2 + up * 6}px rgba(0,0,0,.4))`,
    };
  };
  const carry = (peak: number, t0: number, t1: number) => Array.from({ length: 9 }, (_, i): Key => [t0 + ((t1 - t0) * i) / 8, at(i / 8, peak)]);
  /** The edges of the cards below the top one, n px thick together. */
  const edges = (n: number): Keyframe => ({
    boxShadow: [1, 2, 3, 4, 5, 6].map((i) => `0 ${(i * n) / 6}px 0 ${i % 2 ? 'var(--card-bg)' : 'color-mix(in srgb,var(--card-bg) 45%,#000)'}`).join(','),
  });
  const half = (i: number) => {
    const { el, frontSide } = wideCard(s, a, i), pack = div({ ...fill, borderRadius: s.surface(i, true).style.borderRadius });
    frontSide.prepend(pack);
    return { el, pack };
  };
  const second = half(s.to), first = half(s.from);
  playOut(s, first.el, ...carry(16, 0, 200), [landed + 15, at(1, 0)]);
  play(s, first.pack, [0, edges(0)], [40, edges(6)]);
  playOut(s, second.el, ...carry(30, 160, landed), [end, { ...at(1, 0), filter: 'drop-shadow(0 0 0 #0000)' }]);
  play(s, second.pack, [0, edges(0)], [40, edges(6)], [landed, edges(6), 'ease-out'], [end, edges(0)]);
  play(s, second.el, [194, { zIndex: 0 }], [195, { zIndex: 2 }]);
  hide(s, s.pill, end);
  coverName(s, landed, end);
  return end;
};
