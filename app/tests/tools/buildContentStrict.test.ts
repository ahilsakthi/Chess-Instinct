// H-4 (strict build fails on PENDING tablebase rows) and H-8 (release gate: GM_SOLITAIRE count > 0).
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import type { UciEngine } from '../../src/shared/types';
import { verifyContent } from '../../../tools/verify_content.ts';
import { buildContent, StrictBuildError } from '../../../tools/build_content.ts';
import { verifyEndgames } from '../../../tools/verify_endgames.ts';
import { offlineHttpClient } from '../../../tools/lib/http.ts';
import { hashItem, type ContentItemDoc } from '../../../tools/lib/content.ts';
import { HANGING_QUEEN_FEN, MATE_IN_ONE_FEN, MATE_IN_ONE_TB, endgame, exercise, makeContentDir, mockTablebase } from './helpers';

let engine: UciEngine;
beforeAll(async () => { engine = await createNodeEngine(); }, 60000);
afterAll(async () => { await engine?.quit(); });

const MATE_BOARD = MATE_IN_ONE_FEN.split(' ')[0]!;

async function prepare(items: unknown[], tbHttp: ReturnType<typeof mockTablebase> | typeof offlineHttpClient, mode: 'online' | 'offline') {
  const dir = makeContentDir(items);
  const tb = await verifyEndgames({ contentDir: dir, http: tbHttp, mode });
  const tablebasePath = join(dir, 'tablebase_results.json');
  writeFileSync(tablebasePath, JSON.stringify(tb));
  const report = await verifyContent({ contentDir: dir, depth: 8, analysers: [engine], http: tbHttp, tablebaseMode: mode, templateCoverage: async () => ({ status: 'PASS', messages: [] }) });
  const reportPath = join(dir, 'verify_report.json');
  writeFileSync(reportPath, JSON.stringify(report));
  const out = join(mkdtempSync(join(tmpdir(), 'gmf-strict-')), 'content.json');
  return { dir, tablebasePath, reportPath, out, tb };
}

const solitaire = () => exercise('gms-fixture', { fen: HANGING_QUEEN_FEN, best_move: 'Nxh4' }, { pillar: 'GM_SOLITAIRE' });

describe('build_content --strict (release gate)', () => {
  it('builds when every tablebase row is MATCH and a GM_SOLITAIRE exercise exists', async () => {
    const p = await prepare([solitaire(), endgame('kr-mate')], mockTablebase({ [MATE_BOARD]: MATE_IN_ONE_TB }), 'online');
    const res = buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, strict: true });
    expect(res.counts.gm_solitaire).toBe(1);
    expect(res.counts.tablebase_verified).toBe(1);
    expect(res.excluded).toEqual([]);
    expect(existsSync(p.out)).toBe(true);
  }, 60000);

  it('FAILS (and writes nothing) while any tablebase row is PENDING', async () => {
    const p = await prepare([solitaire(), endgame('kr-mate')], offlineHttpClient, 'offline');
    expect(p.tb.summary.pending).toBe(1);
    let err: unknown;
    try { buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, strict: true }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(StrictBuildError);
    const v = (err as StrictBuildError).violations.join('\n');
    expect(v).toMatch(/tablebase PENDING: kr-mate\/p1/);
    expect(v).not.toMatch(/https?:/); // error URLs are never echoed (L-8)
    expect(existsSync(p.out)).toBe(false);
    // non-strict still builds (local development)
    expect(buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, write: false }).content_items).toHaveLength(2);
  }, 60000);

  it('FAILS when the tablebase results file is missing or does not cover a claimed position', async () => {
    const p = await prepare([solitaire(), endgame('kr-mate')], mockTablebase({ [MATE_BOARD]: MATE_IN_ONE_TB }), 'online');
    expect(() => buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: join(p.dir, 'nope.json'), out: p.out, strict: true })).toThrow(/tablebase results file missing/);
    const empty = join(mkdtempSync(join(tmpdir(), 'gmf-empty-')), 'tablebase_results.json');
    writeFileSync(empty, JSON.stringify({ tool: 'verify_endgames', generated_at: 'x', mode: 'online', summary: {}, results: [] }));
    expect(() => buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: empty, out: p.out, strict: true })).toThrow(/kr-mate\/p1: tablebase claim has no MATCH row/);
  }, 60000);

  it('FAILS the release path when there are zero GM_SOLITAIRE exercises (H-8)', async () => {
    const p = await prepare([endgame('kr-mate')], mockTablebase({ [MATE_BOARD]: MATE_IN_ONE_TB }), 'online');
    expect(() => buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, strict: true })).toThrow(/GM_SOLITAIRE exercises: 0 < required 1/);
    // the requirement is tunable and non-strict builds are unaffected
    expect(() => buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, strict: true, minSolitaire: 0, write: false })).not.toThrow();
  }, 60000);

  it('FAILS when verification ran below the required depth, or an item was excluded', async () => {
    const p = await prepare([solitaire(), exercise('broken', { fen: HANGING_QUEEN_FEN, best_move: 'a3' }), endgame('kr-mate')], mockTablebase({ [MATE_BOARD]: MATE_IN_ONE_TB }), 'online');
    let err: StrictBuildError | undefined;
    try { buildContent({ contentDir: p.dir, reportPath: p.reportPath, tablebasePath: p.tablebasePath, out: p.out, strict: true, minDepth: 24 }); } catch (e) { err = e as StrictBuildError; }
    expect(err?.violations.join('\n')).toMatch(/item excluded: broken — FAILED_VERIFICATION/);
    expect(err?.violations.join('\n')).toMatch(/depth 8 < required 24/);
  }, 60000);
});

function packModelRightsFixture(ids: string[], blockedId: string) {
  const read = <T,>(name: string): T => JSON.parse(readFileSync(new URL(`../../../content/${name}`, import.meta.url), 'utf8')) as T;
  const source = read<{ items: ContentItemDoc[] }>('middlegame/gm_solitaire.json').items;
  const docs = ids.map((id) => source.find((doc) => doc.id === id)!);
  const blocked = docs.find(({ id }) => id === blockedId)!;
  blocked.needs_source_check = true;
  delete blocked.source_checked_by;
  const dir = makeContentDir(docs), reportPath = join(dir, 'verify_report.json');
  const rubrics = read<Record<string, unknown>>('middlegame/_gm_solitaire_rubrics.json');
  writeFileSync(join(dir, 'middlegame/_gm_solitaire_rubrics.json'), JSON.stringify(Object.fromEntries(docs.map(({ id }) => [id, rubrics[id]]))));
  const report = read<Awaited<ReturnType<typeof verifyContent>>>('verify_report.json');
  report.items = docs.map((doc) => ({ ...report.items.find(({ id }) => id === doc.id)!, hash: hashItem(doc) }));
  writeFileSync(reportPath, JSON.stringify(report));
  const result = buildContent({ contentDir: dir, reportPath, out: join(dir, 'packed.json'), write: false });
  return { result, blocked };
}

it('cannot disclose a rights-blocked checkpoint through a published model game replay', () => {
  const first = 'gms-ruy-lopez-closed-m15-e5-wedge';
  const excluded = 'gms-ruy-lopez-closed-m18-kick-the-rook';
  const { result, blocked } = packModelRightsFixture([first, excluded], excluded);
  expect(result.content_items.find(({ id }) => id === excluded)).toMatchObject({ published: 0, body: expect.not.objectContaining({ model_checkpoint: expect.anything() }) });
  const published = result.content_items.find(({ id }) => id === first);
  expect(published).toMatchObject({ published: 1, body: { model_checkpoint: { recorded: null, nextExerciseId: null, replay: [] } } });
  expect(JSON.stringify(published)).not.toContain(blocked.positions[0]!.fen);
});

it('breaks the public replay before a rights-blocked middle checkpoint and keeps the later checkpoint playable', () => {
  const first = 'gms-nimzo-rubinstein-m14-trade-the-bishop';
  const excluded = 'gms-nimzo-rubinstein-m17-retreat-the-knight';
  const last = 'gms-nimzo-rubinstein-m28-double-on-e5';
  const { result, blocked } = packModelRightsFixture([first, excluded, last], excluded);
  const firstPublished = result.content_items.find(({ id }) => id === first);
  expect(firstPublished).toMatchObject({ published: 1, body: { model_checkpoint: { checkpoint: 1, checkpoints: 1, recorded: null, nextExerciseId: null, replay: [] } } });
  expect(JSON.stringify(firstPublished)).not.toContain(blocked.positions[0]!.fen);
  expect(result.content_items.find(({ id }) => id === last)).toMatchObject({ published: 1, body: { model_checkpoint: { checkpoint: 1, checkpoints: 1, moveNumber: 28 } } });
});
