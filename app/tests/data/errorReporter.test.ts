import { ErrorReporter } from '../../src/services/errorReporter';
import { FakeTime, MemorySecretStore, seqIds } from './helpers';
import type { CloudErrorEvent } from '../../src/shared/types';

it('retains a pre-sign-in crash encrypted and flushes the original time/build after sign-in', async () => {
  const secrets = new MemorySecretStore(), time = new FakeTime(), stored: CloudErrorEvent[] = [];
  let player: string | null = null;
  const reporter = new ErrorReporter({ secrets, time, ids: seqIds(), build: 'new', playerId: async () => player,
    record: async (event) => { stored.push(event); },
  });
  const crash = { id: 'native-crash', time: '2026-11-20T00:00:00Z', build: 'older', screen: 'Android', action: 'previous-process-crash', message: 'Runtime failure' };
  await reporter.report(crash);
  expect(stored).toHaveLength(0);
  player = 'A'; await reporter.flush(); await reporter.flush();
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject(crash);
});

it('does not move one account’s queued errors to another account and redacts identifiable values', async () => {
  const secrets = new MemorySecretStore(), time = new FakeTime(), stored: CloudErrorEvent[] = [];
  let player = 'A', failing = true;
  const reporter = new ErrorReporter({ secrets, time, ids: seqIds(), build: 'test', playerId: async () => player,
    record: async (event) => { if (failing) throw new Error('storage unavailable'); stored.push(event); },
  });
  await expect(reporter.report({ screen: 'Settings', action: 'save', message: 'Contact person@example.com, bearer secret-token' })).rejects.toThrow();
  player = 'B'; failing = false; await reporter.flush(); expect(stored).toHaveLength(0);
  player = 'A'; await reporter.flush(); expect(stored).toHaveLength(1);
  expect(stored[0]?.message).not.toContain('person@example.com');
  expect(stored[0]?.message).not.toContain('secret-token');
});

it('exports only fixed troubleshooting categories without free text, names, identifiers or private game data', async () => {
  const { problemReport } = await import('../../src/services/errorReporter');
  const sample = { time: '2026-12-12T08:44:00.000Z', build: 'v1.0.17 (1000017)', screen:'Background', action:'Save or sync' };
  const text = problemReport([sample, { time:'private',build:'private',screen:'private',action:'private' }]);
  expect(text).toContain('2026-12-12');
  expect(text).toContain('Save or sync');
  expect(text).toContain('v1.0.17');
  expect(text).not.toContain('private');
  expect(text).not.toContain('08:44');
});
