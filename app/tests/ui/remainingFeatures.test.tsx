import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { pickFile } from '../../src/platform/backupShare';
import { liveGame,renderUi } from './helpers';
import { playUci } from '../../src/domain/drawRules';
import { START_FEN } from '../../src/ui/chess';

vi.mock('../../src/platform/backupShare',async (original) => ({ ...await original<typeof import('../../src/platform/backupShare')>(),pickFile: vi.fn() }));
beforeEach(() => { resetUiStores(); vi.mocked(pickFile).mockReset(); });

test('F172 a scouting PGN file reaches the real dossier boundary without a username lookup',async () => {
  const s = createDemoServices(), pgn = '[White "Sam"]\n[Black "Alex"]\n[Result "1-0"]\n\n1. e4 e5 1-0';
  s.training.scouting.buildDossier = vi.fn(async () => ({ id: 'd',opponentName: 'Sam',summary: ['One saved game.'],drillCount: 1,minutes: 5 }));
  vi.mocked(pickFile).mockResolvedValue({ name: 'sam-games.pgn',bytes: new TextEncoder().encode(pgn) });
  useNav.setState({ params: { tab: 'scouting' } }); renderUi(<OpeningsScreen />, { services: s });
  fireEvent.change(screen.getByLabelText('Opponent name'),{ target: { value: 'Sam' } });
  fireEvent.change(screen.getByLabelText('Lichess username (online)'),{ target: { value: 'old-username' } });
  fireEvent.click(screen.getByRole('button',{ name: 'Choose opponent PGN file' }));
  expect(await screen.findByText('sam-games.pgn')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Build prep' }));
  await waitFor(() => expect(s.training.scouting.buildDossier).toHaveBeenCalledWith({ opponentName: 'Sam',lichessUsername: undefined,pgnText: pgn }));
  expect(await screen.findByText('One saved game.')).toBeTruthy();
});

test('F014 live scoresheet numbers moves and reports repetition without analysis controls',async () => {
  const ucis = ['g1f3','g8f6','f3g1','f6g8','g1f3','g8f6','f3g1','f6g8'];
  let fen = START_FEN;
  const sans = ['Nf3','Nf6','Ng1','Ng8','Nf3','Nf6','Ng1','Ng8'];
  const moves = ucis.map((uci,i) => { fen = playUci(fen,uci); return { ply: i + 1,uci,san: sans[i]!,side: i % 2 ? 'BLACK' as const : 'WHITE' as const }; });
  const g = liveGame({ fen,moves,claimable: ['THREEFOLD'] });
  renderUi(<LiveGame initial={g} onExit={() => undefined} />);
  fireEvent.click(screen.getByText('Moves · move 5'));
  const score = screen.getByRole('region',{ name: 'Live scoresheet' });
  expect(score.textContent).toContain('Nf3'); expect(score.textContent).toContain('Ng8');
  expect(score.textContent).toContain('This position has appeared 3 times.');
  expect(score.textContent).toContain('A repetition draw can be claimed.');
  expect(score.querySelector('button')).toBeNull();
});

test('F014 a Black-to-move setup keeps its actual move number',async () => {
  const start = playUci(START_FEN,'e2e4').replace('0 1','0 12');
  const fen = playUci(start,'e7e5');
  renderUi(<LiveGame initial={liveGame({ startingFen: start,fen,moves: [{ ply: 1,uci: 'e7e5',san: 'e5',side: 'BLACK' }] })} onExit={() => undefined} />);
  fireEvent.click(screen.getByText('Moves · move 13'));
  expect(screen.getByRole('region',{ name: 'Live scoresheet' }).textContent).toContain('12.');
  expect(screen.getByRole('region',{ name: 'Live scoresheet' }).textContent).toContain('e5');
});
