import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ResearchScreen } from '../../src/screens/Research/ResearchScreen';
import type { StudyEvaluation } from '../../src/services/studyService';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppServices } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const TIME = '2026-12-10T00:00:00.000Z';
type Study = NonNullable<AppServices['study']>;

beforeEach(() => { resetUiStores(); useNav.getState().go('research', { studyId: 's' }); });

function fixture(options: { cloudMissing?: boolean } = {}) {
  const services = createDemoServices();
  let settings = { depth: 16, movetimeMs: 2000, multiPv: 3, strengthElo: null as number | null };
  const evaluations: StudyEvaluation[] = [];
  const saveAnalysisSettings = vi.fn<Study['saveAnalysisSettings']>(async (prefs) => { settings = { ...prefs }; return settings; });
  const evaluate = vi.fn<Study['evaluate']>(async (_id, _nodeId, config) => {
    const cloud = config?.source === 'LICHESS_CLOUD';
    if (cloud && options.cloudMissing) throw new Error('Lichess has no shared answer for this position yet.');
    const source = cloud ? 'LICHESS_CLOUD' : 'STOCKFISH';
    const line = { multipv: 1, depth: cloud ? 21 : 14, cp: 30, mate: null, pvUci: ['e2e4'] };
    const evaluation = { source, label: cloud ? 'Lichess shared Stockfish' : 'Stockfish on this device',
      cp: line.cp, mate: null, depth: line.depth, pvUci: line.pvUci, at: TIME,
      details: { engine: cloud ? 'LICHESS_CLOUD' as const : 'STOCKFISH_WASM' as const, engineVersion: null,
        requestedLines: config?.multiPv ?? 3, strengthElo: cloud ? null : config?.strengthElo ?? null,
        chosenUci: cloud || !config?.strengthElo ? null : 'g1f3',
        lines: cloud ? [line] : [line, { ...line, multipv: 2, cp: 10, pvUci: ['d2d4'] }] } };
    evaluations.push(evaluation);
    return evaluation;
  });
  const study: Pick<Study, 'sources' | 'analysisSettings' | 'saveAnalysisSettings' | 'evaluate' | 'tree'> = {
    sources: () => [{ id: 'STOCKFISH', label: 'Stockfish on this device', detail: 'Local.', available: true },
      { id: 'LICHESS_CLOUD', label: 'Lichess shared Stockfish', detail: 'Shared.', available: true }],
    analysisSettings: async () => settings, saveAnalysisSettings, evaluate,
    tree: async () => ({ study: { id: 's', title: 'My analysis', rootFen: START, sourceGameId: null, createdAt: TIME, updatedAt: TIME },
      nodes: [{ id: 'n', studyId: 's', parentId: null, uci: null, san: null, fen: START, comment: '', evaluations: [...evaluations] }] }),
  };
  services.study = study as Study;
  return { services, saveAnalysisSettings, evaluate };
}

it('saves controls, reloads them on mount and shows the engine’s separate practice move', async () => {
  const f = fixture();
  const mounted = renderUi(<ResearchScreen />, { services: f.services });
  await screen.findByRole('heading', { name: 'My analysis' });
  fireEvent.click(screen.getByText('Analysis tools', { exact: true }));
  fireEvent.change(await screen.findByLabelText('Analysis depth'), { target: { value: '21' } });
  fireEvent.change(screen.getByLabelText('Search time (seconds)'), { target: { value: '1.25' } });
  fireEvent.change(screen.getByLabelText('Candidate lines'), { target: { value: '4' } });
  fireEvent.change(screen.getByLabelText('Playing strength'), { target: { value: 'LIMITED' } });
  fireEvent.change(screen.getByLabelText('Practice Elo'), { target: { value: '1600' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save analysis settings' }));
  const saved = { depth: 21, movetimeMs: 1250, multiPv: 4, strengthElo: 1600 };
  await waitFor(() => expect(f.saveAnalysisSettings).toHaveBeenCalledExactlyOnceWith(saved));
  mounted.unmount();
  renderUi(<ResearchScreen />, { services: f.services });
  await screen.findByRole('heading', { name: 'My analysis' });
  fireEvent.click(screen.getByText('Analysis tools', { exact: true }));
  await waitFor(() => expect((screen.getByLabelText('Analysis depth') as HTMLInputElement).value).toBe('21'));
  expect((screen.getByLabelText('Practice Elo') as HTMLInputElement).value).toBe('1600');
  fireEvent.click(screen.getByRole('button', { name: 'Analyse position' }));
  await waitFor(() => expect(f.evaluate).toHaveBeenCalledExactlyOnceWith('s', 'n', { ...saved, source: 'STOCKFISH' }));
  const calculated = await screen.findByRole('region', { name: 'Stockfish on this device' });
  expect(within(calculated).getByText('d4')).toBeTruthy();
  expect(calculated.textContent).toMatch(/Practice choice.*Nf3/i);
});

it('shows on-device and shared Stockfish for the same node and identifies their shared family', async () => {
  const f = fixture();
  renderUi(<ResearchScreen />, { services: f.services });
  fireEvent.click(await screen.findByRole('button', { name: 'Compare Stockfish sources' }));
  expect(await screen.findByRole('region', { name: 'Lichess shared Stockfish' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Stockfish on this device' })).toBeTruthy();
  expect(screen.getByText(/Both sources use Stockfish/i)).toBeTruthy();
  expect(f.evaluate.mock.calls.map(([id, node, opts]) => [id, node, opts?.source])).toEqual([
    ['s', 'n', 'STOCKFISH'], ['s', 'n', 'LICHESS_CLOUD'],
  ]);
});

it('retains the local result when Lichess supplies no shared line', async () => {
  const f = fixture({ cloudMissing: true });
  renderUi(<ResearchScreen />, { services: f.services });
  fireEvent.click(await screen.findByRole('button', { name: 'Compare Stockfish sources' }));
  expect(await screen.findByText(/Lichess has no shared answer/i)).toBeTruthy();
  expect(await screen.findByRole('region', { name: 'Stockfish on this device' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Lichess shared Stockfish' })).toBeNull();
});
