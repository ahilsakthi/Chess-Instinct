// M-8 (OTB import, PGN export, trap alerts, share-to-app), M-4 (About shows NOTICES.md), M-7 UI (Novelty job).
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { parseSharedPgnUrl } from '../../src/platform/deepLinks';
import { AboutScreen } from '../../src/screens/About/AboutScreen';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav, useUi } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

const GOOD = '[Event "Club"]\n[White "Me"]\n[Black "Them"]\n[Result "1-0"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0\n';
const LIVE = GOOD.replace('"1-0"]', '"*"]').replace(' 1-0\n', ' *\n');

describe('OTB PGN import (FR-LICH-05)', () => {
  it('imports pasted PGN through lichess.importPgn and reports it', async () => {
    const s = createDemoServices();
    const spy = vi.spyOn(s.lichess, 'importPgn');
    useNav.setState({ route: 'review', params: {} });
    renderUi(<ReviewScreen />, { services: s });
    fireEvent.change(screen.getByLabelText('Game moves'), { target: { value: GOOD } });
    fireEvent.change(screen.getByLabelText('I played'), { target: { value: 'WHITE' } });
    fireEvent.click(screen.getByRole('button', { name: /import game/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(GOOD, { playerColor: 'WHITE' }));
    expect((await screen.findByRole('status', { name: /import result/i })).textContent).toMatch(/imported 1 game/i);
  });

  it('refuses a game with Result "*" and shows why (Invariant 5)', async () => {
    renderUi(<ReviewScreen />);
    fireEvent.change(screen.getByLabelText('Game moves'), { target: { value: LIVE } });
    fireEvent.click(screen.getByRole('button', { name: /import game/i }));
    const r = await screen.findByRole('status', { name: /import result/i });
    expect(r.textContent).toMatch(/imported 0 games/i);
    expect(r.textContent).toMatch(/no final result/i);
  });

  it('a PGN shared from another app lands in the box', async () => {
    useUi.getState().setSharedPgn(GOOD);
    renderUi(<ReviewScreen />);
    await waitFor(() => expect((screen.getByLabelText('Game moves') as HTMLTextAreaElement).value).toBe(GOOD));
    expect(useUi.getState().sharedPgn).toBe(GOOD); // retained until successfully imported
  });

  it('import button is disabled until there is text', () => {
    renderUi(<ReviewScreen />);
    expect((screen.getByRole('button', { name: /import game/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('share-to-app deep link', () => {
  it('extracts a PGN from grandmasterforge://import and ignores everything else', () => {
    const url = `grandmasterforge://import?pgn=${encodeURIComponent(GOOD)}`;
    expect(parseSharedPgnUrl(url)).toBe(GOOD);
    expect(parseSharedPgnUrl('grandmasterforge://oauth/callback?code=1')).toBeNull();
    expect(parseSharedPgnUrl('grandmasterforge://import')).toBeNull();
    expect(parseSharedPgnUrl(`grandmasterforge://import?pgn=${encodeURIComponent('hello world')}`)).toBeNull();
    expect(parseSharedPgnUrl(`https://evil.example/import?pgn=${encodeURIComponent(GOOD)}`)).toBeNull();
  });
});

describe('PGN export (FR-LICH-10)', () => {
  it('Review exposes Export PGN through files.exportGamePgn with honest feedback', async () => {
    const s = createDemoServices({ exportFile: async () => ({ ok: false, via: 'share', cancelled: true }) });
    const spy = vi.spyOn(s.files, 'exportGamePgn');
    useNav.setState({ route: 'review', params: { gameId: 'sample-1' } });
    renderUi(<ReviewScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /save the game as a file/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('sample-1'));
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(screen.queryByText(/^shared /i)).toBeNull();
  });

  it('sends the game to a study by id or link', async () => {
    const s = createDemoServices();
    const spy = vi.spyOn(s.lichess.studies, 'pushGame');
    useNav.setState({ route: 'review', params: { gameId: 'sample-1' } });
    renderUi(<ReviewScreen />, { services: s });
    fireEvent.change(await screen.findByLabelText(/lichess study link or code/i), { target: { value: 'https://lichess.org/study/AbCd1234/xyz' } });
    fireEvent.click(screen.getByRole('button', { name: /send to lichess/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('sample-1', 'AbCd1234'));
    expect(await screen.findByText(/sent to your lichess study/i)).toBeTruthy();
  });
});

describe('About (M-4)', () => {
  it('shows the product and developer credits without software licence text or source links', () => {
    const { container } = renderUi(<AboutScreen />);
    expect(screen.getByRole('heading', { name: 'Chess Boy' })).toBeTruthy();
    expect(screen.getByText('Mrityun Labs')).toBeTruthy();
    expect(screen.getByText('Ahil Prasanth S')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).not.toMatch(/software licence|GPL|source code/i);
  });
});

describe('Openings: trap alerts, model games, Novelty job', () => {
  it('lists trap alerts on the Arsenals tab', async () => {
    renderUi(<OpeningsScreen />);
    expect(await screen.findByText(/traps to know/i)).toBeTruthy();
    expect(screen.getByText(/bishop pin on g4/i)).toBeTruthy();
  });

  it('shows the trap alert and model game before drilling a line', async () => {
    const s = createDemoServices();
    const session = await s.training.srs.buildSession();
    s.training.srs.buildSession = async () => ({ ...session, cards: session.cards.map((c) => ({ ...c, firstTime: false, traps: ['A bishop pin on g4 (that is why h3 matters)'] })) });
    renderUi(<OpeningsScreen />, { services: s });
    fireEvent.click(screen.getByRole('tab', { name: 'Practice' }));
    expect((await screen.findByRole('note', { name: /trap alert/i })).textContent).toMatch(/h3 matters/);
    expect(await screen.findByLabelText(/model games for this line/i)).toBeTruthy();
  });

  it('Novelty Lab starts the background job, shows progress and can cancel', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const s = createDemoServices();
      type St = { state: 'IDLE' | 'RUNNING' | 'CANCELLED'; root: string | null; lookups: number; found: number; lines: never[]; complete: boolean; message: null };
      let st: St = { state: 'IDLE', root: null, lookups: 0, found: 0, lines: [], complete: false, message: null };
      s.training.openings.noveltyStart = vi.fn(async () => { st = { ...st, state: 'RUNNING', root: 'C50', lookups: 7, found: 1 }; return st; });
      s.training.openings.noveltyStatus = () => st;
      const cancel = vi.fn(() => { st = { ...st, state: 'CANCELLED' }; });
      s.training.openings.noveltyCancel = cancel;
      renderUi(<OpeningsScreen />, { services: s });
      fireEvent.click(screen.getByRole('tab', { name: 'New ideas' }));
      fireEvent.click(screen.getByRole('button', { name: 'Scan' }));
      expect((await screen.findByRole('status')).textContent).toMatch(/looked at 7 positions/i);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
      expect(cancel).toHaveBeenCalled();
      expect(await screen.findByText(/cancelled/i)).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('Novelty Lab shows the lines when the job is done', async () => {
    renderUi(<OpeningsScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'New ideas' }));
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }));
    expect(await screen.findByText(/scores 63%/)).toBeTruthy();
  });
});
