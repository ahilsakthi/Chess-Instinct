// Minimal PDF 1.4 writer for the self-report (FR-STAT-04): text headings, wrapped paragraphs and simple ruled tables on
// A4 pages, using the built-in Helvetica / Helvetica-Bold fonts (no embedding, no dependencies, no network).
// Text is encoded as WinAnsi (Latin-1 plus typographic quotes/dashes); anything else becomes "?".
import { APP_NAME } from '../shared/branding';

export type PdfBlock =
  | { kind: 'h1' | 'h2' | 'p' | 'small'; text: string }
  | { kind: 'table'; header: string[]; rows: string[][]; widths?: number[] }
  | { kind: 'spacer'; height?: number };

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 50;
const CONTENT_W = PAGE_W - 2 * MARGIN;

const WIN_ANSI_EXTRA: Record<string, number> = {
  '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '•': 0x95, '–': 0x96, '—': 0x97, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '™': 0x99,
};
const REPLACE: Record<string, string> = { '→': '->', '←': '<-', '≥': '>=', '≤': '<=', '±': '±', '✓': 'v', '✗': 'x', '−': '-', '·': '·', '×': '×' };

/** Maps a JS string to WinAnsi byte values. */
export function toWinAnsi(text: string): number[] {
  const out: number[] = [];
  for (const raw of text) {
    const ch = REPLACE[raw] ?? raw;
    for (const c of ch) {
      const code = c.codePointAt(0)!;
      if (WIN_ANSI_EXTRA[c] !== undefined) out.push(WIN_ANSI_EXTRA[c]!);
      else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) out.push(code);
      else if (code === 0x09) out.push(0x20);
      else out.push(0x3f);
    }
  }
  return out;
}

// Approximate Helvetica advance widths (1/1000 em) — enough for safe word wrapping.
function charWidth(code: number, bold: boolean): number {
  const c = String.fromCharCode(code);
  let w: number;
  if (' ,.;:!|\'il'.includes(c)) w = 278;
  else if ('fjrt()[]-/'.includes(c)) w = 333;
  else if ('mMW'.includes(c)) w = 833;
  else if ('w%'.includes(c)) w = 722;
  else if (c >= 'A' && c <= 'Z') w = 667;
  else w = 556;
  return bold ? w * 1.06 : w;
}

export function textWidth(bytes: number[], size: number, bold = false): number {
  return bytes.reduce((a, b) => a + charWidth(b, bold), 0) * size / 1000;
}

function escapePdf(bytes: number[]): string {
  let s = '';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += '\\' + String.fromCharCode(b);
    else s += String.fromCharCode(b);
  }
  return s;
}

/** Greedy word wrap to `width` points. */
export function wrap(text: string, size: number, width: number, bold = false): number[][] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: number[][] = [];
  let cur: number[] = [];
  for (const w of words) {
    const wb = toWinAnsi(w);
    const cand = cur.length ? [...cur, 0x20, ...wb] : wb;
    if (textWidth(cand, size, bold) <= width || !cur.length) {
      // Hard-split a single word that is wider than the line.
      if (!cur.length && textWidth(wb, size, bold) > width) {
        let piece: number[] = [];
        for (const b of wb) {
          if (textWidth([...piece, b], size, bold) > width && piece.length) { lines.push(piece); piece = []; }
          piece.push(b);
        }
        cur = piece;
      } else cur = cand;
    } else {
      lines.push(cur);
      cur = wb;
    }
  }
  if (cur.length || !lines.length) lines.push(cur);
  return lines;
}

class PageWriter {
  pages: string[] = [];
  private ops: string[] = [];
  private y = PAGE_H - MARGIN;
  constructor(private readonly footer: string) { this.newPage(); }

  private newPage() {
    if (this.ops.length) this.finishPage();
    this.ops = [];
    this.y = PAGE_H - MARGIN;
  }
  private finishPage() {
    const n = this.pages.length + 1;
    const f = toWinAnsi(`${this.footer} - page ${n}`);
    this.ops.push(`BT /F1 8 Tf 0.4 g ${MARGIN} 28 Td (${escapePdf(f)}) Tj ET 0 g`);
    this.pages.push(this.ops.join('\n'));
  }
  ensure(h: number) { if (this.y - h < MARGIN + 10) this.newPage(); }
  text(bytes: number[], x: number, size: number, bold: boolean) { this.textAt(bytes, x, this.y, size, bold); }
  textAt(bytes: number[], x: number, y: number, size: number, bold: boolean) {
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdf(bytes)}) Tj ET`);
  }
  line(x1: number, y1: number, x2: number, y2: number) { this.ops.push(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`); }
  down(h: number) { this.y -= h; }
  get cursor() { return this.y; }
  done(): string[] { this.finishPage(); return this.pages; }
}

function layout(blocks: PdfBlock[], footer: string): string[] {
  const pw = new PageWriter(footer);
  for (const b of blocks) {
    if (b.kind === 'spacer') { pw.down(b.height ?? 8); continue; }
    if (b.kind === 'table') {
      const cols = Math.max(b.header.length, ...b.rows.map((r) => r.length));
      const weights = b.widths && b.widths.length === cols ? b.widths : Array.from({ length: cols }, () => 1);
      const total = weights.reduce((a, x) => a + x, 0);
      const widths = weights.map((w) => (w / total) * CONTENT_W);
      const size = 9;
      const lead = 12;
      const drawRow = (cells: string[], bold: boolean) => {
        const wrapped = widths.map((w, i) => wrap(cells[i] ?? '', size, w - 6, bold));
        const h = Math.max(1, ...wrapped.map((l) => l.length)) * lead + 4;
        pw.ensure(h + 2);
        const top = pw.cursor;
        let x = MARGIN;
        wrapped.forEach((lines, i) => {
          lines.forEach((ln, k) => pw.textAt(ln, x + 3, top - size - k * lead, size, bold));
          x += widths[i]!;
        });
        pw.line(MARGIN, top - h, MARGIN + CONTENT_W, top - h);
        pw.down(h);
      };
      pw.ensure(30);
      pw.line(MARGIN, pw.cursor, MARGIN + CONTENT_W, pw.cursor);
      drawRow(b.header, true);
      for (const r of b.rows) drawRow(r, false);
      pw.down(6);
      continue;
    }
    const size = b.kind === 'h1' ? 18 : b.kind === 'h2' ? 13 : b.kind === 'small' ? 8 : 10;
    const bold = b.kind === 'h1' || b.kind === 'h2';
    const lead = size * 1.35;
    if (bold) pw.down(b.kind === 'h1' ? 4 : 8);
    for (const ln of wrap(b.text, size, CONTENT_W, bold)) {
      pw.ensure(lead);
      pw.textAt(ln, MARGIN, pw.cursor - size, size, bold);
      pw.down(lead);
    }
    if (bold) pw.down(2);
  }
  return pw.done();
}

/** Builds a complete PDF 1.4 file. */
export function buildPdf(blocks: PdfBlock[], opts: { title?: string; footer?: string; creationDate?: Date } = {}): Uint8Array {
  const pages = layout(blocks, opts.footer ?? opts.title ?? 'Report');
  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add('');
  const pagesObj = add('');
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const content of pages) {
    const stream = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${stream} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const d = opts.creationDate ?? new Date(0);
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const info = add(`<< /Title (${escapePdf(toWinAnsi(opts.title ?? 'Report'))}) /Producer (${APP_NAME}) /CreationDate (${date}) >>`);

  let out = '%PDF-1.4\n%âãÏÓ\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}
