import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { BoardSurface } from '../../src/components/board/BoardSurface';
import { START_FEN } from '../../src/ui/chess';
import { recorder, renderUi } from './helpers';

const PALETTE = new Set(['#1C1C3C', '#34345C', '#5B5B76', '#A3A3B8', '#FF8C42', '#FFB07A', '#E06F24',
  '#2EC4B6', '#1E9C90', '#A6ECE5', '#FFF8F1', '#FFFFFF', '#E2E6EC', '#C62E2E']);
const colors = (source: string) => [...source.matchAll(/#[0-9a-f]{3,8}\b/gi)].map(([color]) => color.toUpperCase());
const boardCss = () => readFileSync('app/src/styles/board-brand.css', 'utf8');

it('loads only local brand board and piece art and keeps all four stored boards distinct', () => {
  const main = readFileSync('app/src/main.tsx', 'utf8');
  expect(main).not.toMatch(/chessground\.(?:brown|cburnett)\.css/);
  expect(main.indexOf("import './styles/board-brand.css'")).toBeGreaterThan(main.indexOf("import './styles/v15.css'"));
  const css = boardCss();
  expect(colors(css).every((color) => PALETTE.has(color) && color !== '#C62E2E')).toBe(true);
  const pairs = [
    ['classic', '#FFF8F1', '#FFB07A'], ['paper', '#FFFFFF', '#A3A3B8'],
    ['green', '#A6ECE5', '#1E9C90'], ['blue', '#FFF8F1', '#5B5B76'],
  ];
  for (const [theme, light, dark] of pairs) {
    const rule = css.match(new RegExp(`\\[data-board=['"]${theme}['"]\\][^{]*\\{([^}]+)\\}`));
    expect(colors(rule?.[1] ?? '')).toEqual([light, dark]);
  }
  expect(css).toMatch(/\[data-pieces=['"]bold['"]\]\s+\.cg-wrap\s+piece\s*\{/);
});

it('contains approved SVG paint in all 12 local piece images', () => {
  const assets = [...boardCss().matchAll(/piece\.(\w+)\.(white|black)\s*\{[^}]*data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g)];
  expect(assets.map(([,role, side]) => `${role}.${side}`).sort()).toEqual(
    ['pawn','bishop','knight','rook','queen','king'].flatMap((role) => [`${role}.white`, `${role}.black`]).sort());
  for (const [, , , icon] of assets) {
    const palette = colors(Buffer.from(icon!, 'base64').toString());
    expect(palette).toContain('#1C1C3C');
    expect(palette.every((color) => PALETTE.has(color) && color !== '#C62E2E')).toBe(true);
  }
});

it('gives dark pieces a Cream perimeter on the Slate board in both piece styles', () => {
  const css = boardCss();
  expect(css).toMatch(/\.cg-wrap piece\.black\s*\{\s*--board-piece-outline:\s*#FFF8F1/);
  const rule = css.match(/\[data-board=['"]blue['"]\]\s+\.cg-wrap piece\.black\s*\{([^}]+)\}/)?.[1] ?? '';
  for (const direction of ['1px 0', '-1px 0', '0 1px', '0 -1px']) {
    expect(rule).toContain(`drop-shadow(${direction} 0 var(--board-piece-outline))`);
  }
});

it('outlines annotation arrows and circles against every board tile without changing their brush paint', () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(boardCss());
  // Use the outer SVG: inner groups use normalized square units, not screen pixels.
  const rule = [...sheet.cssRules].find((entry) => entry instanceof CSSStyleRule
    && entry.selectorText === '.cg-wrap svg.cg-shapes') as CSSStyleRule | undefined;
  const filter = rule?.style.getPropertyValue('filter') ?? '';
  for (const paint of ['#FFF8F1', '#1C1C3C']) {
    expect(filter.toUpperCase().match(new RegExp(paint, 'g'))).toHaveLength(4);
  }
  expect(filter).not.toMatch(/\.\d+px/);
  expect(rule?.style.getPropertyValue('stroke')).toBe('');
  expect(rule?.style.getPropertyValue('fill')).toBe('');
  const luminance = (hex: string) => hex.slice(1).match(/../g)!.map((part) => parseInt(part, 16) / 255)
    .map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
    .reduce((total, n, i) => total + n * [.2126, .7152, .0722][i]!, 0);
  const contrast = (a: string, b: string) => {
    const values = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (values[1]! + .05) / (values[0]! + .05);
  };
  for (const tile of ['#FFF8F1', '#FFB07A', '#FFFFFF', '#A3A3B8', '#A6ECE5', '#1E9C90', '#5B5B76']) {
    expect(Math.max(contrast('#FFF8F1', tile), contrast('#1C1C3C', tile))).toBeGreaterThanOrEqual(3);
  }
});

it('uses only approved paints in the chessground drawing configuration', () => {
  const board = recorder();
  renderUi(<BoardSurface fen={START_FEN} orientation="WHITE" movableColor={null} dests={new Map()} draggable={false} showDests={false} />,
    { adapter: board.factory });
  const brushes = board.last().drawable?.brushes;
  expect(brushes).toMatchObject({ green: { color: '#2EC4B6' }, blue: { color: '#1C1C3C' }, yellow: { color: '#FF8C42' }, red: { color: '#C62E2E' } });
  expect(Object.keys(brushes ?? {})).toHaveLength(13);
  expect(Object.entries(brushes ?? {}).filter(([, brush]) => brush.color === '#C62E2E').map(([key]) => key)).toEqual(['red']);
  expect(Object.values(brushes ?? {}).every((brush) => PALETTE.has(brush.color))).toBe(true);
});
