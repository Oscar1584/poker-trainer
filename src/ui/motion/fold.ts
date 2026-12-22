import { coverName, div, hide, put, thenRemove, type Box, type Run } from './engine';

/** A paper flap folds over at the crease and slaps down on the next choice. Each side carries its own name. */
export const fold: Run = (s) => {
  const { a, b, d } = s, crease = d > 0 ? (a.x + a.w + b.x) / 2 : (b.x + b.w + a.x) / 2;
  const up = 160, down = 300, end = 408;
  const hinge = (box: Box) => ({ transformOrigin: `${crease - box.x}px 50%` });
  const turn = (deg: number): Keyframe => ({ transform: `perspective(420px) rotateY(${deg}deg)` });

  const shade = put(s.over, b.x, b.w, { ...hinge(b), background: '#0006', borderRadius: s.surface(s.to, true).style.borderRadius });
  thenRemove(s.anim(shade, [{ transform: 'scaleX(0)', easing: 'ease-in' }, { transform: 'scaleX(.96)' }], down - 130, { delay: 130 }), shade);

  /** One side of the flap, with a tint between the paper and the name. */
  const side = (box: Box, option: number, background: string) => {
    const el = put(s.over, box.x, box.w, hinge(box)), face = s.face(option), tint = div({ position: 'absolute', inset: '0', background, borderRadius: 'inherit' });
    face.firstElementChild!.append(tint);
    el.append(face);
    return { el, tint };
  };
  const old = side(a, s.from, '#000');
  s.anim(old.tint, [{ opacity: 0 }, { opacity: 0.32 }], up);
  thenRemove(s.anim(old.el, [turn(0), turn(d * 90)], up, { easing: 'cubic-bezier(.4,0,1,.8)' }), old.el);

  const flap = side(b, s.to, 'var(--card-bg)'), at = (ms: number) => (ms - up) / (end - up);
  s.anim(flap.tint, [{ opacity: 0.14 }, { opacity: 0.14, offset: at(down) }, { opacity: 0 }], end - up, { delay: up });
  s.anim(flap.el, [
    { ...turn(-d * 90), easing: 'cubic-bezier(.2,.3,.8,.7)' },
    { ...turn(0), offset: at(down), easing: 'ease-out' },
    { ...turn(-d * 16), offset: at(342), easing: 'ease-in' },
    { ...turn(0), offset: at(382) },
    turn(0),
  ], end - up, { delay: up });

  // Until the flap lies flat, the option below it still looks unselected.
  hide(s, s.pill, end);
  coverName(s, down, end);
  return end;
};
