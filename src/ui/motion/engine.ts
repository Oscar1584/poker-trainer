import type { PlayMotion } from '../switch-motion';

type Style = Partial<CSSStyleDeclaration>;

/** Where an option sits, in px from the left of the control. */
export interface Box {
  x: number;
  w: number;
}

/** A letter of an option's name and the middle of it. */
interface Letter {
  el: HTMLElement;
  x: number;
}

/** A copy of the control for one animation to play with. Heights are measured from the top of the options. */
export interface Scene {
  /** The whole copy, with a layer for moving parts below the names and one for those above them. */
  stage: HTMLElement;
  under: HTMLElement;
  over: HTMLElement;
  /** The new selection without its name, already in its final place. */
  pill: HTMLElement;
  /** The names of the options, and their letters. */
  words: HTMLElement[];
  letters: Letter[][];
  from: number;
  to: number;
  /** The old and the new option. */
  a: Box;
  b: Box;
  /** Direction (1 is right) and distance between their middles. */
  d: number;
  dist: number;
  /** Width of the control and height of the options. */
  W: number;
  h: number;
  /** Text colours, plain and selected. */
  ink: { off: string; on: string };
  /** The background of option i, plain or selected. Fills whatever it is put in. */
  surface(i: number, on: boolean): HTMLElement;
  /** Option i as it looks when selected, name included. */
  face(i: number): HTMLElement;
  /** Times are in ms from the click. */
  anim(el: Element, frames: Keyframe[], ms: number, options?: KeyframeAnimationOptions & { delay?: number }): Animation;
}

/** Starts the animations and returns when the new selection lies finished in its place. */
export type Run = (s: Scene) => number;

export const px = (n: number) => `${n}px`;
export const mid = (b: Box) => b.x + b.w / 2;

export function div(style: Style = {}, html = ''): HTMLElement {
  const el = document.createElement('div');
  Object.assign(el.style, style);
  el.innerHTML = html;
  return el;
}

/** Adds a box to a layer. It is as tall as the layer unless the style says otherwise. */
export function put(layer: HTMLElement, x: number, w: number, style: Style = {}, html = ''): HTMLElement {
  const el = div({ position: 'absolute', top: '0', height: '100%', left: px(x), width: px(w), ...style }, html);
  layer.append(el);
  return el;
}

/** Keeps an element out of sight until ms. */
export const hide = (s: Scene, el: Element, ms: number) => s.anim(el, [{ visibility: 'hidden' }, { visibility: 'hidden' }], ms, { fill: 'none' });

/** The new option keeps its plain name until something covers it at `at`, and shows no name from then until ms. */
export function coverName(s: Scene, at: number, ms: number) {
  const word = s.words[s.to], color = s.ink.off;
  s.anim(word.firstElementChild!, [{ color }, { color }], ms, { fill: 'none' });
  s.anim(word, [{ visibility: 'visible' }, { visibility: 'hidden', offset: at / ms }, { visibility: 'hidden' }], ms, { fill: 'none' });
}

/** Removes an element when its animation is over. */
export function thenRemove(animation: Animation, el: Element) {
  animation.onfinish = () => el.remove();
}

const SURFACE = ['background', 'borderWidth', 'borderStyle', 'borderColor', 'borderRadius', 'boxShadow'] as const;
const TEXT = ['color', 'textShadow', 'textTransform', 'letterSpacing', 'lineHeight', 'fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'fontStretch', 'padding', 'borderWidth', 'borderStyle'] as const;
const read = (css: CSSStyleDeclaration, props: readonly (typeof SURFACE | typeof TEXT)[number][]): Style => Object.fromEntries(props.map((p) => [p, css[p]]));

/** Reads how every option looks plain and selected, off a hidden copy so that transitions and hover play no part. */
function readLooks(seg: HTMLElement) {
  const copy = seg.cloneNode(true) as HTMLElement;
  Object.assign(copy.style, { position: 'absolute', visibility: 'hidden' });
  seg.after(copy);
  const buttons = [...copy.querySelectorAll('button')];
  const { overflow, borderTopLeftRadius } = getComputedStyle(seg);
  const corner = px(Math.max(0, parseFloat(borderTopLeftRadius) - seg.clientLeft));
  const state = (on: boolean) =>
    buttons.map((b, i) => {
      b.style.transition = 'none';
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
      const css = getComputedStyle(b), surface = read(css, SURFACE);
      // A control that clips its options rounds the outer ones.
      if (overflow !== 'visible' && i === 0) surface.borderTopLeftRadius = surface.borderBottomLeftRadius = corner;
      if (overflow !== 'visible' && i === buttons.length - 1) surface.borderTopRightRadius = surface.borderBottomRightRadius = corner;
      return { surface, text: read(css, TEXT), opacity: css.opacity };
    });
  const looks = { off: state(false), on: state(true) };
  copy.remove();
  return looks;
}

/** The letters of a button with their left edges and widths, kerning included. Null when the text is missing or wraps. */
function readLetters(button: HTMLElement) {
  const text = button.firstChild;
  if (!(text instanceof Text) || !text.data) return null;
  const range = document.createRange();
  let at = 0;
  const found = [...text.data].map((char) => {
    range.setStart(text, at);
    range.setEnd(text, (at += char.length));
    const { left, right, top } = range.getBoundingClientRect();
    return { char, left, right, top };
  });
  if (found.some((l) => Math.abs(l.top - found[0].top) > 2)) return null;
  return found.map((l, i) => ({ ...l, width: (found[i + 1]?.left ?? l.right) - l.left }));
}

/** Lays the copy out over the control. Null when the options do not stand in one row. */
function build(seg: HTMLElement, from: number, to: number) {
  const buttons = [...seg.querySelectorAll('button')];
  const rects = buttons.map((b) => b.getBoundingClientRect());
  const texts = buttons.map(readLetters);
  if (!rects[from] || !rects[to] || rects.some((r) => Math.abs(r.top - rects[0].top) > 2) || texts.includes(null)) return null;

  // Moving parts are painted from whole pixels, so the copy stands on whole pixels too.
  const snap = (n: number) => Math.round(n * devicePixelRatio) / devicePixelRatio;
  const outer = seg.getBoundingClientRect(), left = snap(outer.left), top = snap(outer.top);
  const boxes = rects.map((r): Box => ({ x: snap(r.left) - left - seg.clientLeft, w: snap(r.right) - snap(r.left) }));
  const h = snap(rects[to].bottom) - snap(rects[to].top);
  const looks = readLooks(seg), look = (i: number, on: boolean) => looks[on ? 'on' : 'off'][i];

  const nudges: Style[] = [];
  const word = (i: number, on: boolean) => {
    const el = div({ ...look(i, on).text, borderColor: 'transparent', ...nudges[i] });
    el.className = 'seg-word';
    const letters = texts[i]!.map(({ char, left: x, width }): Letter => {
      const letter = document.createElement('i');
      letter.textContent = char;
      letter.style.width = px(width);
      el.append(letter);
      return { el: letter, x: x - left - seg.clientLeft + width / 2 };
    });
    return { el, letters };
  };
  const surface = (i: number, on: boolean) => div({ position: 'absolute', inset: '0', ...look(i, on).surface });

  const stage = div({
    ...read(getComputedStyle(seg), SURFACE),
    left: px(left - outer.left - seg.clientLeft),
    top: px(top - outer.top - seg.clientTop),
    width: px(snap(outer.right) - left),
    height: px(snap(outer.bottom) - top),
  });
  stage.className = 'seg-stage';
  stage.setAttribute('aria-hidden', 'true');
  const row = { top: px(snap(rects[to].top) - top - seg.clientTop), width: '100%', height: px(h) };
  const [under, middle, over] = [0, 1, 2].map(() => put(stage, 0, 0, row));
  /** Puts part of option i in its place in a layer. */
  const place = (layer: HTMLElement, i: number, part: HTMLElement) => {
    const el = put(layer, boxes[i].x, boxes[i].w, { opacity: look(i, i === to).opacity });
    el.append(part);
    return el;
  };
  const keys = buttons.map((_, i) => place(under, i, surface(i, false)));
  const pill = place(under, to, surface(to, true));
  const names = buttons.map((_, i) => word(i, i === to));
  const words = names.map(({ el }, i) => place(middle, i, el));
  seg.prepend(stage);
  // Text is painted from a whole pixel as well: move each name by the fraction that puts it where the real one is.
  names.map(({ letters }) => letters[0].el.getBoundingClientRect()).forEach((rect, i) => {
    const real = texts[i]![0], x = real.left - rect.left, y = snap(real.top) - rect.top;
    nudges[i] = { margin: `${y}px ${-x}px ${-y}px ${x}px` };
    Object.assign(names[i].el.style, nudges[i]);
  });

  const a = boxes[from], b = boxes[to], gap = mid(b) - mid(a);
  let length = 0;
  const scene: Scene = {
    stage, under, over, pill, words, from, to, a, b, h, surface,
    letters: names.map(({ letters }) => letters),
    d: Math.sign(gap),
    dist: Math.abs(gap),
    W: seg.clientWidth,
    ink: { off: look(to, false).text.color!, on: look(to, true).text.color! },
    face(i) {
      const el = div({ position: 'absolute', inset: '0' });
      el.append(surface(i, true), word(i, true).el);
      return el;
    },
    anim(el, frames, ms, { delay = 0, ...options } = {}) {
      length = Math.max(length, delay + ms);
      return el.animate(frames, { easing: 'linear', fill: 'backwards', ...options, duration: ms, delay });
    },
  };
  return { scene, keys, length: () => length };
}

const running = new WeakMap<HTMLElement, () => void>();

/** Turns an animation into a function that plays it over a control. */
export const player = (run: Run): PlayMotion => (seg, from, to) => {
  running.get(seg)?.();
  const built = typeof seg.animate === 'function' ? build(seg, from, to) : null;
  if (!built) return;
  const { scene, keys, length } = built, { stage, anim } = scene;
  const size = () => `${seg.offsetWidth} ${seg.offsetHeight}`, before = size();
  seg.classList.add('moving');

  const down = run(scene);
  // Options that are separate keys have a shadow of their own: it comes in as the old selection leaves and goes once the new one covers it.
  anim(keys[from].firstElementChild!, [{ boxShadow: scene.surface(from, true).style.boxShadow }, {}], 60);
  anim(keys[to], [{}, { opacity: 0 }], 30, { delay: down - 30, fill: 'both' });

  const clock = stage.animate(null, length());
  const stop = () => {
    clock.cancel();
    observer.disconnect();
    stage.remove();
    seg.classList.remove('moving');
    running.delete(seg);
  };
  // Also fires when the control is taken off the page.
  const observer = new ResizeObserver(() => size() !== before && stop());
  observer.observe(seg);
  clock.onfinish = stop;
  running.set(seg, stop);
};
