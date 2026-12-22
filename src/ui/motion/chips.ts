import { hide, mid, put, px, thenRemove, type Run, type Scene } from './engine';
import { chip, chipEdge } from './props';

/** Degrees a chip of this size turns when it rolls x px. */
const rolled = (x: number, size: number) => (x / (Math.PI * size)) * 360;
/** How far t is from t0 to t1, 0 to 1. */
const part = (t: number, t0: number, t1: number) => Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
const ease = (u: number) => (u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u));
/** Keyframes read off a function of the time in ms. */
function sample(ms: number, frame: (t: number) => Keyframe): Keyframe[] {
  const n = Math.ceil(ms / 8);
  return Array.from({ length: n + 1 }, (_, i) => frame((i / n) * ms));
}

const chipAt = (s: Scene, x: number, layer = s.over) => put(layer, x - s.h / 2, s.h, {}, chip(s.h));

/** Letters keep a colour that suits what is behind them until a time read off their place. */
function holdInk(s: Scene, option: number, color: string, until: (x: number) => number) {
  for (const { el, x } of s.letters[option]) s.anim(el, [{ color }, { color }], until(x), { fill: 'none' });
}

/** The old selection closes round its middle, into a chip or down to the size of a stack. */
function close(s: Scene, ms: number, w = s.h, h = s.h, borderRadius = '50%') {
  const { a } = s, old = put(s.under, a.x, a.w), skin = s.surface(s.from, true), easing = 'cubic-bezier(.5,0,.6,1)';
  old.append(skin);
  thenRemove(s.anim(old, [{}, { left: px(mid(a) - w / 2), width: px(w), top: px(s.h - h), height: px(h) }], ms, { easing }), old);
  s.anim(skin, [{}, { borderRadius }], ms, { easing });
  holdInk(s, s.from, s.ink.on, () => ms * 0.6);
}
/** The face of a chip opens up as the old selection closes round it. */
const showFace = (s: Scene, el: HTMLElement, ms: number) =>
  s.anim(el.firstElementChild!, [{ clipPath: 'circle(0%)' }, { clipPath: 'circle(50%)' }], ms * 0.6, { delay: ms * 0.4 });

/** The new selection floods out of a chip that has come to rest at x. */
function openChip(s: Scene, at: number, ms: number, x: number, turn: number) {
  const { b, h } = s, cx = x - b.x, reach = Math.hypot(Math.max(cx, b.w - cx), h / 2) + 8;
  const rest = chipAt(s, x, s.under), transform = `rotate(${turn}deg)`;
  s.pill.before(rest);
  hide(s, rest, at);
  thenRemove(s.anim(rest, [{ transform }, { transform }], ms * 0.7, { delay: at }), rest);
  hide(s, s.pill, at);
  s.anim(s.pill, [{ clipPath: `circle(4px at ${cx}px 50%)` }, { clipPath: `circle(${reach}px at ${cx}px 50%)` }], ms, { delay: at, easing: 'cubic-bezier(.35,.3,.4,1)' });
  holdInk(s, s.to, s.ink.off, (lx) => at + (Math.abs(lx - x) / reach) * ms * 0.86);
}

/** One chip lying down, in the given place of a stack. */
const lying = (s: Scene, x: number, slot: number, w: number, thick: number, swapped = false, layer = s.over) =>
  put(layer, x - w / 2, w, { top: px(s.h - (slot + 1) * thick), height: px(thick) }, chipEdge(w, thick, (slot * 23 + (swapped ? 40 : 6)) % 60, swapped));
const growChip = (s: Scene, el: HTMLElement, k: number) =>
  s.anim(el.firstElementChild!, [{ clipPath: 'inset(0 50%)' }, { clipPath: 'inset(0)' }], 40, { delay: 15 + k * 6 });

const OPEN_STACK = 78;
/** The new selection fills a finished stack from the bottom up, then widens. */
function openStack(s: Scene, at: number, n: number, w: number, thick: number, swapped: (k: number) => boolean) {
  const { b, h } = s, x = mid(b), side = (b.w - w) / 2;
  for (let k = 0; k < n; k++) {
    const el = lying(s, x, k, w, thick, swapped(k), s.under);
    s.pill.before(el);
    hide(s, el, at);
    thenRemove(s.anim(el, [{}, {}], OPEN_STACK / 2, { delay: at }), el);
  }
  hide(s, s.pill, at);
  s.anim(s.pill, [
    { clipPath: `inset(${h - 4}px ${side}px 0 round 2px)`, easing: 'ease-in' },
    { clipPath: `inset(0 ${side}px 0 round 3px)`, offset: 0.45, easing: 'cubic-bezier(.2,.7,.3,1)' },
    { clipPath: 'inset(-8px)' },
  ], OPEN_STACK, { delay: at });
  holdInk(s, s.to, s.ink.off, (lx) => at + OPEN_STACK * (Math.abs(lx - x) < w / 2 ? 0.3 : 0.58));
}

/** The switch tips, and the selection closes into a chip that rolls down the slope, bumps the end and opens. */
export const tiltRoll: Run = (s) => {
  const { a, b, d, h } = s, x0 = mid(a), x1 = d > 0 ? b.x + b.w - h / 2 : b.x + h / 2, dx = x1 - x0;
  const closed = 80, hit = closed + 150 + Math.min(Math.abs(dx), 300) * 0.38, at = hit + 42, open = 72, level = at + open + 45;
  const el = chipAt(s, x0);
  close(s, closed);
  showFace(s, el, closed);
  thenRemove(s.anim(el, sample(at, (t) => {
    const x = t < hit ? dx * part(t, closed, hit) ** 1.75 : dx - d * 6 * Math.sin(Math.PI * part(t, hit, at));
    return { transform: `translateX(${x.toFixed(2)}px) rotate(${rolled(x, h).toFixed(2)}deg)` };
  }), at), el);
  openChip(s, at, open, x1, rolled(dx, h));

  // The tilt is a weight on a spring, which gets stiffer once the chip has hit the end.
  const step = 2, tilt = [0];
  for (let t = step, angle = 0, speed = 0; t <= level; t += step) {
    const stiff = t < hit ? 1 : 1.8;
    speed += (9 * stiff ** 2 * ((t < hit ? 6 * d : 0) - angle) - 4.2 * stiff * speed - (t >= hit && t < hit + 16 ? 28 * d : 0)) * (step / 100);
    angle += speed * (step / 100);
    tilt.push(angle);
  }
  s.anim(s.stage, sample(level, (t) => {
    const jolt = t < hit ? 0 : d * 3.5 * Math.exp(-(t - hit) / 35) * Math.min(1, (t - hit) / 10), rest = 1 - part(t, level - 30, level);
    return { transform: `translateX(${jolt * rest}px) rotate(${(tilt[Math.round(t / step)] ?? 0) * rest}deg)` };
  }), level);
  return at + open;
};

/** A line of chips is fanned out from the old choice to the new one and swept up at the far end. */
export const spread: Run = (s) => {
  const { d, dist } = s, x0 = mid(s.a), n = Math.round(Math.min(11, Math.max(5, dist / 17)));
  // The sweep sets off before the last chip is down, so the names are not covered for long.
  const closed = 65, out = 215, back = 120, at = 350, open = 76;
  const lead = (t: number) => dist * (1 - (1 - part(t, closed, out)) ** 1.8), tail = (t: number) => (dist * (ease(part(t, back, at)) + part(t, back, at))) / 2;
  const tilt = (i: number) => ((i * 47) % 50) - 25;
  close(s, closed);
  for (let i = 0; i < n; i++) {
    const mine = (dist * i) / (n - 1), next = (dist * (i + 1)) / (n - 1), last = i === n - 1, el = chipAt(s, x0);
    if (last) showFace(s, el, closed);
    el.style.filter = 'drop-shadow(0 0 1px #0009)';
    thenRemove(s.anim(el, sample(at, (t) => {
      const x = d * Math.max(Math.min(lead(t), mine), tail(t)), covered = !last && (t < closed || lead(t) < mine || tail(t) > next);
      return { transform: `translateX(${x}px) rotate(${tilt(i) + x * 0.25}deg)`, visibility: covered ? 'hidden' : 'visible' };
    }), at), el);
  }
  openChip(s, at, open, mid(s.b), tilt(n - 1) + d * dist * 0.25);
  return at + open;
};

/** A stack is shoved over from the bottom. The chips above lag behind, then settle in turn. */
export const stackSlide: Run = (s) => {
  const { a, b, d, h } = s, n = 5, w = Math.min(44, a.w, b.w), thick = h / n, dx = d * s.dist;
  const closed = 70, slide = 215, at = closed + slide + 65;
  close(s, closed, w, h, '3px');
  for (let k = 0; k < n; k++) {
    const el = lying(s, mid(a), k, w, thick), go = closed + k * 11, stop = go + slide;
    growChip(s, el, k);
    thenRemove(s.anim(el, [
      { transform: 'none' },
      { transform: 'none', offset: go / at, easing: 'cubic-bezier(.5,0,.4,1)' },
      { transform: `translateX(${dx + d * k * 1.8}px)`, offset: stop / at, easing: 'ease-in-out' },
      { transform: `translateX(${dx}px)`, offset: (stop + 20) / at },
      { transform: `translateX(${dx}px)` },
    ], at), el);
  }
  openStack(s, at, n, w, thick, () => false);
  return at + OPEN_STACK;
};

/** Two short stacks slide over together and are riffled into one. */
export const chipRiffle: Run = (s) => {
  const { a, b, d, h } = s, n = 4, w = Math.min(38, a.w / 2, b.w / 2), thick = h / (2 * n), dx = d * s.dist;
  const closed = 68, stop = closed + 172, at = stop + 112;
  close(s, closed, 2 * w, h / 2, '3px');
  for (const side of [-1, 1]) {
    for (let k = 0; k < n; k++) {
      const slot = 2 * k + (side > 0 ? 1 : 0), el = lying(s, mid(a), slot, w, thick, side > 0), go = stop - 25 + k * 23;
      growChip(s, el, k);
      el.style.transformOrigin = side < 0 ? '0 100%' : '100% 100%';
      thenRemove(s.anim(el, sample(at, (t) => {
        const u = ease(part(t, go, go + 62)), bend = side * 13 * part(t, stop - 60, stop - 15) * (1 - u) * ((k + 1) / n);
        const x = side * (w / 2 + 0.5) * (1 - u) + dx * ease(part(t, closed, stop));
        return { transform: `translate(${x}px,${thick * (slot - k) * (1 - u)}px) rotate(${bend}deg)` };
      }), at), el);
    }
  }
  openStack(s, at, 2 * n, w, thick, (k) => k % 2 === 1);
  return at + OPEN_STACK;
};
