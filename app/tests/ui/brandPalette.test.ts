import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Mrityun Labs, ML - Face, version 2, December 2026, slides 18–21.
const palette = new Set('1C1C3C 34345C 5B5B76 A3A3B8 FF8C42 E06F24 FFB07A 2EC4B6 1E9C90 A6ECE5 FFF8F1 FFFFFF E2E6EC C62E2E'.split(' '));
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

it('distinguishes orange data marks and form fields from the card surface', () => {
  const charts = read('../../src/styles.css');
  const theme = read('../../src/styles/v15.css');
  expect(charts).toMatch(/\.chart-bar-neg, \.chart-pt-bad\s*\{[^}]*stroke: var\(--chart\)/);
  expect(theme).toMatch(/\.keypad-entry input\s*\{[^}]*border: 1px solid var\(--control-border\)/);
});

it.each(['../../index.html', '../../public/favicon.svg', '../../src/styles.css', '../../src/styles/v15.css'])('uses only the supplied brand colours in %s', path => {
  const css = read(path).replace(/%23/gi, '#');
  const colors = [...css.matchAll(/#([a-f0-9]{6}|[a-f0-9]{3})\b/gi)].map(m => m[1]!.toUpperCase())
    .map(c => c.length === 3 ? [...c].map(x => x + x).join('') : c);
  expect([...new Set(colors.filter(c => !palette.has(c)))]).toEqual([]);
  expect(css).not.toMatch(/(?:rgba?|hsla?|color-mix)\(/i);
});
it('uses dark type over the orange action colour', () => {
  const css = read('../../src/styles/v15.css');
  expect(css).toContain('--action-text: var(--midnight)');
  expect(css).toContain('--action: var(--smile-orange)');
  expect(css).not.toMatch(/\bcolor:\s*var\(--(?:smile-orange|ai-teal|mist)\)/);
});

it('bundles Inter locally for headings, body, notation and board coordinates', () => {
  const base = read('../../src/styles.css');
  const theme = read('../../src/styles/v15.css');
  const font = readFileSync('app/src/fonts/inter-latin-wght-normal.woff2');
  expect(font.subarray(0,4).toString()).toBe('wOF2');
  expect(read('../../public/fonts/Inter-OFL.txt')).toContain('SIL Open Font License');
  expect(base).toContain('url("./fonts/inter-latin-wght-normal.woff2")');
  expect(base).toMatch(/code\s*\{[^}]*font-family: var\(--font\)/);
  expect(theme).toContain('--font: Inter,');
  expect(theme).toMatch(/\.lesson-feature h2\s*\{[^}]*font-family: var\(--font\)[^}]*font-weight: 800/);
  expect(theme).toMatch(/\.cg-wrap coords coord\s*\{[^}]*font-family: var\(--font\)/);
});
