import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHIP_COLOURS, LOOKS, MOTIONS } from '../src/ui/looks';
import { loadPlayer } from '../src/ui/motion';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/ui/store';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../src/ui/looks.css');
const baseCss = read('../src/ui/styles.css');

function colours(look: string): Record<string, string> {
  const block = css.match(new RegExp(`^\\[data-look="${look}"\\] \\{(.*?)^\\}`, 'ms'))?.[1] ?? '';
  return Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{3,6});/g)].map((m) => [m[1], m[2]]));
}

function luminance(hex: string): number {
  const full = hex.length === 4 ? hex.replace(/[0-9a-f]/g, '$&$&') : hex;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('looks', () => {
  it.each(LOOKS.filter((l) => l.id !== DEFAULT_SETTINGS.look).map((l) => l.id))('%s keeps text readable', (look) => {
    const c = colours(look);
    for (const ink of ['text', 'text-2', 'accent', 'good', 'ok', 'warn', 'bad', 'suit-h-text', 'suit-d-text']) {
      for (const paper of ['bg-2', 'bg-3']) expect(contrast(c[ink], c[paper]), `${ink} on ${paper}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(c['on-accent'], c['accent-2'])).toBeGreaterThanOrEqual(4.5);
  });

  it('has a style for every choice, and the defaults are choices', () => {
    for (const { id } of LOOKS) expect(css).toContain(`[data-look="${id}"] {`);
    for (const { id } of CHIP_COLOURS) if (id !== 'auto') expect(baseCss).toContain(`[data-chip="${id}"] {`);
    for (const [key, list] of [['look', LOOKS], ['chip', CHIP_COLOURS], ['motion', MOTIONS]] as const) {
      expect(list.map((x) => x.id)).toContain(DEFAULT_SETTINGS[key]);
      for (const { id } of list) expect(sanitizeSettings({ [key]: id })[key]).toBe(id);
    }
    expect(sanitizeSettings({ look: '"] {}', chip: 4 })).toEqual(DEFAULT_SETTINGS);
  });

  it('ships every font file it names', () => {
    const files = [...read('../src/ui/look-fonts.css').matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(existsSync(new URL(`../node_modules/${file}`, import.meta.url)), file).toBe(true);
  });

  it('has an animation for every choice except the plain one', async () => {
    for (const { id } of MOTIONS) if (id !== 'plain') expect(await loadPlayer(id)).toBeTypeOf('function');
    await expect(loadPlayer('unknown')).rejects.toThrow();
  });
});
