import { previewGames, previewProperties, readPreview } from '../../src/services/drivePreview';

const sum = 'ab'.repeat(32);
const games = Array.from({length: 7}, (_, i) => ({
  id: String(i), status: 'COMPLETED', opponent_name: '王♟'.repeat(20),
  result: i === 6 ? '*' : '1/2-1/2', player_color: 'BLACK',
  started_at: '2026-01-0' + (i + 1) + 'T01:00:00Z',
}));

it('round trips five recent games in bounded properties with UTF-8 names', async () => {
  const props = await previewProperties('owner', sum, games);
  expect(Object.keys(props).length).toBeLessThanOrEqual(12);
  for (const [k,v] of Object.entries(props)) expect(new TextEncoder().encode(k+v).length).toBeLessThanOrEqual(100);
  const rows = await readPreview('owner', sum.toUpperCase(), { ...props, previousId: 'older' });
  expect(rows).toEqual(previewGames(games));
  expect(rows).toHaveLength(5);
  expect(rows[0]).toEqual({ opponent: '王♟'.repeat(10) + '王', result: '*', color: 'BLACK', date: '2026-01-07' });
  expect(rows[4]?.date).toBe('2026-01-03');
});

it('rejects stale, foreign, truncated or corrupted metadata', async () => {
  const props = await previewProperties('owner', sum, games);
  expect(await readPreview('other', sum, props)).toEqual([]);
  expect(await readPreview('owner', 'c'.repeat(64), props)).toEqual([]);
  const invalid: Record<string,string>[] = [{}, {...props, pV0: ''}, {...props, pV1: 'a'.repeat(96)}, {...props, pV11:'extra'}];
  for (const bad of invalid) {
    expect(await readPreview('owner', sum, bad)).toEqual([]);
  }
});

it('omits unfinished games, invalid records, account details and links', async () => {
  const rows = previewGames([
    {...games[0],status:'ACTIVE'}, {...games[0],started_at:'bad'}, {...games[0],result:'bad'},
    {...games[0],opponent_name:'a@example.invalid'}, {...games[1],opponent_name:'https://example.invalid'},
  ]);
  expect(rows.map(r=>r.opponent)).toEqual(['Opponent','Opponent']);
  expect(await previewProperties('owner', sum, [])).toEqual({});
});
