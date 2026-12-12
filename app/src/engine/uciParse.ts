import type { PvLine } from '../shared/types';

function parseFiniteNum(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Parses a UCI "info ... pv ..." line into a PvLine (null if not a PV line). */
export function parseInfoLine(line: string): PvLine | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('info')) return null;
  const t = trimmed.split(/\s+/);
  if (t[0] !== 'info' || t[1] === 'string') return null;
  const pi = t.indexOf('pv');
  if (pi < 0 || pi + 1 >= t.length) return null;
  const head = t.slice(0, pi);
  if (head.includes('lowerbound') || head.includes('upperbound')) return null;

  const optNum = (k: string): number | undefined | null => {
    const i = head.indexOf(k);
    if (i < 0) return undefined;
    return parseFiniteNum(head[i + 1]);
  };

  const depthRaw = optNum('depth');
  if (depthRaw === null || (depthRaw !== undefined && depthRaw < 0)) return null;
  const depth = depthRaw ?? 0;

  const multipvRaw = optNum('multipv');
  if (multipvRaw === null || (multipvRaw !== undefined && multipvRaw < 1)) return null;
  const multipv = multipvRaw ?? 1;

  const nodesRaw = optNum('nodes');
  if (nodesRaw === null || (nodesRaw !== undefined && nodesRaw < 0)) return null;

  const npsRaw = optNum('nps');
  if (npsRaw === null || (npsRaw !== undefined && npsRaw < 0)) return null;

  let cp: number | null = null;
  let mate: number | null = null;
  const si = head.indexOf('score');
  if (si >= 0) {
    const kind = head[si + 1];
    if (kind === 'cp') {
      cp = parseFiniteNum(head[si + 2]);
      if (cp === null) return null;
    } else if (kind === 'mate') {
      mate = parseFiniteNum(head[si + 2]);
      if (mate === null) return null;
    }
  }

  return { moves: t.slice(pi + 1), cp, mate, depth, multipv };
}

/** Extracts `nodes N` from any UCI info line (null if absent or malformed). */
export function parseNodes(line: string): number | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('info')) return null;
  const t = trimmed.split(/\s+/);
  if (t[0] !== 'info' || t[1] === 'string') return null;
  const pi = t.indexOf('pv');
  const head = pi >= 0 ? t.slice(0, pi) : t;
  const ni = head.indexOf('nodes');
  if (ni < 0) return null;
  const n = parseFiniteNum(head[ni + 1]);
  return n !== null && n >= 0 ? n : null;
}

/** Parses "bestmove e2e4 [ponder ...]" → "e2e4"; "(none)"/"0000" → null; non-bestmove → undefined. */
export function parseBestMove(line: string): string | null | undefined {
  if (!line.startsWith('bestmove')) return undefined;
  const mv = line.split(/\s+/)[1];
  return !mv || mv === '(none)' || mv === '0000' ? null : mv;
}

/** Keep candidate scores comparable if a search stops during its last iteration. */
export function collectSearchLines(multiPv: number): {
  add(line: string): void;
  result(): { lines: PvLine[]; depth: number; nodes: number | undefined };
} {
  const byDepth = new Map<number, Map<number, PvLine>>();
  let nodes: number | undefined;
  return {
    add(line) {
      const count = parseNodes(line);
      if (count !== null) nodes = count;
      const pv = parseInfoLine(line);
      if (!pv || pv.multipv > multiPv) return;
      let lines = byDepth.get(pv.depth);
      if (!lines) {
        lines = new Map();
        byDepth.set(pv.depth, lines);
      }
      lines.set(pv.multipv, pv);
    },
    result() {
      let chosen: Map<number, PvLine> | undefined;
      let depth = 0;
      for (const [candidateDepth, lines] of byDepth) {
        if (!chosen || lines.size > chosen.size || (lines.size === chosen.size && candidateDepth > depth)) {
          chosen = lines;
          depth = candidateDepth;
        }
      }
      const lines = chosen ? [...chosen.values()].sort((a, b) => a.multipv - b.multipv) : [];
      return { lines, depth, nodes };
    },
  };
}
