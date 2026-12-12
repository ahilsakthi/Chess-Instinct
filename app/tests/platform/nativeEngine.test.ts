import { createNativeEngine } from '../../src/platform/nativeEngine';
import { STANDARD_START_FEN } from '../../src/domain/startPosition';

vi.mock('../../src/platform/plugins', () => {
  let output: ((event: { lines: string[] }) => void) | undefined;
  const emit = (...lines: string[]) => output?.({ lines });

  return {
    hasNativePlugin: () => true,
    Stockfish: {
      async isAvailable() { return { available: true }; },
      async addListener(event: string, listener: typeof output) {
        if (event === 'output') output = listener;
        return { async remove() {} };
      },
      async start() {},
      async quit() {},
      async send({ command }: { command: string }) {
        if (command === 'uci') emit('uciok');
        if (command === 'isready') emit('readyok');
        if (command.includes('\ngo')) {
          if (command.includes('movetime 42')) throw new Error('Native dispatch failed');
          emit(
            'info depth 8 multipv 1 score cp 37 nodes 70 pv e2e4',
            'info depth 8 multipv 2 score cp 24 nodes 100 pv d2d4',
            'info depth 9 multipv 1 score cp 39 nodes 120 pv e2e4',
            'bestmove e2e4',
          );
        }
      },
    },
    Lc0: {},
  };
});

it('removes the native response timeout when dispatch fails and can accept the next search', async () => {
  vi.useFakeTimers();
  const engine = await createNativeEngine();
  try {
    await expect(engine.analyse(STANDARD_START_FEN, { movetimeMs: 42 })).rejects.toThrow('Native dispatch failed');
    const pendingTimers = vi.getTimerCount();
    await expect(engine.analyse(STANDARD_START_FEN, { depth: 8 })).resolves.toMatchObject({ bestMove: 'e2e4' });
    expect(pendingTimers).toBe(0);
  } finally {
    await engine.quit();
    vi.useRealTimers();
  }
});

it('returns native comparison scores from the same search depth', async () => {
  const engine = await createNativeEngine();
  try {
    const result = await engine.analyse(STANDARD_START_FEN, { depth: 9, multiPv: 2 });
    expect(result.depth).toBe(8);
    expect(result.lines.map(({ depth, cp }) => [depth, cp])).toEqual([[8, 37], [8, 24]]);
    expect(result.bestMove).toBe('e2e4');
    expect(result.nodes).toBe(120);
  } finally {
    await engine.quit();
  }
});
