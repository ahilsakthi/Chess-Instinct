import type { CloudRow, PreviewGame } from '../shared/types';
import { sha256Hex } from './backup';

const results = new Set(['1-0', '0-1', '1/2-1/2', '*']);
const colors = new Set(['WHITE', 'BLACK']);
const digest = /^[a-f0-9]{64}$/i;
const unsafeName = /@|:\/\/|www\.|\b(?:mailto|tel|https?):|[\p{Cc}\p{Cf}]|[\p{L}\d-]+\.[\p{L}]{2,}\b/iu;
const utf8 = new TextEncoder();
// Eleven 96-character parts leave room for a four-byte key and one digest property.
const width = 96;
const parts = 11;
function nameFor(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || unsafeName.test(value)) return 'Opponent';
  let name = '';
  for (const char of value.trim()) {
    if (utf8.encode(name + char).length > 64) break;
    name += char;
  }
  return name.trim();
}

// The preview is informational only. Never use this unkeyed integrity check to authorize a restore.
function binding(playerId: string, checksum: string, body: string): Promise<string> {
  return sha256Hex(utf8.encode(JSON.stringify(['preview-v1', playerId, checksum.toLowerCase(), body])));
}

export function previewGames(games: readonly CloudRow[]): PreviewGame[] {
  return games.filter(g => g?.status === 'COMPLETED' && typeof g.result === 'string' && results.has(g.result)
    && typeof g.player_color === 'string' && colors.has(g.player_color))
    .map(g => ({ g, time: Date.parse(String(g.completed_at ?? g.started_at)) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a,b) => b.time - a.time || String(b.g.id).localeCompare(String(a.g.id)))
    .slice(0, 5)
    .map(({ g, time }) => ({ opponent: nameFor(g.opponent_name), result: String(g.result), color: String(g.player_color), date: new Date(time).toISOString().slice(0,10) }));
}

export async function previewProperties(playerId: string, checksum: string, games: readonly CloudRow[]): Promise<Record<string,string>> {
  if (!playerId.trim() || !digest.test(checksum)) return {};
  const recent = previewGames(games).map(g => [g.opponent, g.result, g.color, g.date]);
  while (recent.length) {
    const body = btoa(String.fromCharCode(...utf8.encode(JSON.stringify(recent))));
    if (body.length <= width * parts) {
      const props: Record<string,string> = { pVh: await binding(playerId, checksum, body) };
      for (let i = 0; i < body.length; i += width) props['pV' + i / width] = body.slice(i, i + width);
      return props;
    }
    recent.pop();
  }
  return {};
}

export async function readPreview(playerId: string, checksum: string, props: Record<string,string>): Promise<PreviewGame[]> {
  try {
    if (!playerId.trim() || !digest.test(checksum) || !digest.test(props.pVh ?? '')) return [];
    const count = Object.keys(props).filter(k => k.startsWith('pV') && k !== 'pVh').length;
    if (!count || count > parts) return [];
    let body = '';
    for (let i = 0; i < count; i++) {
      const part = props['pV' + i];
      if (!part || typeof part !== 'string' || part.length > width || (i < count - 1 && part.length !== width)) return [];
      body += part;
    }
    if (await binding(playerId, checksum, body) !== props.pVh) return [];
    const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0));
    const rows: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(rows) || rows.length > 5) return [];
    const games: PreviewGame[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 4 || !row.every(v => typeof v === 'string')) return [];
      const [opponent, result, color, date] = row as [string, string, string, string];
      if (nameFor(opponent) !== opponent || !results.has(result) || !colors.has(color)
        || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0,10) !== date) return [];
      games.push({ opponent, result, color, date });
    }
    return games;
  } catch {
    // Invalid optional metadata must never block downloading the authoritative save.
    return [];
  }
}
