import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const release = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8');
const auto = readFileSync(new URL('../../../.github/workflows/auto-release.yml', import.meta.url), 'utf8');
const verifier = fileURLToPath(new URL('../../../tools/check_signing_cert.mjs', import.meta.url));
const fingerprint = 'a1'.repeat(32);

describe('signer continuity', () => {
  const check = (pin: string, ...args: string[]) => spawnSync(process.execPath, [verifier, ...args], {
    env: { EXPECTED_CERT_SHA256: pin }, encoding: 'utf8',
  }).status;
  it('requires the pin before building and checks every signed output before copying', () => {
    expect(release).toMatch(/node tools\/check_signing_cert\.mjs --preflight[\s\S]*assembleRelease/);
    expect(release).toMatch(/for apk in [\s\S]*node tools\/check_signing_cert\.mjs "\$fp"[\s\S]*cp "\$apk"/);
    expect(check(fingerprint, '--preflight')).toBe(0);
    expect(check('A1:'.repeat(31) + 'A1', fingerprint)).toBe(0);
  });
  it.each(['', fingerprint.slice(2), fingerprint + 'ff', 'z'.repeat(64), ':' + fingerprint])('fails closed for invalid pin %s', pin => {
    expect(check(pin, '--preflight')).toBe(1);
    expect(check(pin, fingerprint)).toBe(1);
  });
  it('rejects a missing or different signer', () => {
    expect(check(fingerprint, '')).toBe(1);
    expect(check(fingerprint, 'bc'.repeat(32))).toBe(1);
  });
});

// Run the actual workflow decision code with an in-memory CLI. No process or network access.
describe('automatic tag recovery', () => {
  const sha = 'a'.repeat(40);
  const tag = 'v1.0.17';
  const previous = { name: 'v1.0.16', commit: { sha: 'b'.repeat(40) } };
  const existing = { name: tag, commit: { sha } };
  const script = auto.replace(/\r/g, '').split("node <<'NODE'\n")[1]?.split('\n          NODE')[0] ?? '';
  const dispatch = ['workflow', 'run', 'release.yml', '--repo', 'test/local', '--ref', tag];
  function fixture() {
    const state = {
      tags: [previous], releases: [] as string[], statuses: [] as string[], calls: [] as string[][],
      fail: '', tip: sha, ref: sha,
    };
    function execFileSync(cmd: string, args: string[]): string {
      expect(cmd).toBe('gh');
      const path = args[1] ?? '';
      if (state.fail && (state.fail === 'run' ? args[0] === 'workflow' : path.includes(state.fail))) throw new Error('lookup failed');
      if (path.endsWith('/git/ref/heads/main')) return state.tip;
      if (path.endsWith('/tags')) return JSON.stringify([state.tags]);
      if (path.endsWith('/git/refs')) {
        state.calls.push(args);
        state.tags.push(existing);
        return '';
      }
      if (path.endsWith('/git/ref/tags/' + tag)) return state.ref;
      if (path.endsWith('/releases')) return JSON.stringify([state.releases.map(tag_name => ({ tag_name }))]);
      if (path.includes('release.yml/runs?head_sha=' + sha)) {
        return JSON.stringify([{ workflow_runs: state.statuses.map(status => ({ status })) }]);
      }
      if (args[0] === 'workflow') {
        state.calls.push(args);
        return '';
      }
      throw new Error('Unexpected CLI invocation');
    }
    const run = () => {
      expect(script.length).toBeGreaterThan(100);
      runInNewContext(script, {
        require: () => ({ execFileSync }), process: { env: { SHA: sha, GITHUB_REPOSITORY: 'test/local' } },
      });
    };
    return { state, run };
  }
  it('resumes after a failed dispatch without allocating another version', () => {
    const { state, run } = fixture();
    state.fail = 'run';
    expect(run).toThrow('lookup failed');
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toContain('ref=refs/tags/' + tag);
    state.fail = '';
    state.statuses = ['completed'];
    run();
    expect(state.calls.slice(1)).toEqual([dispatch]);
  });
  it('dispatches a new tag once and ignores running, queued and existing releases', () => {
    const { state, run } = fixture();
    run();
    expect(state.calls[1]).toEqual(dispatch);
    for (const status of ['in_progress', 'queued', 'waiting']) {
      state.statuses = [status];
      run();
    }
    state.statuses = ['completed'];
    state.releases = [tag];
    run();
    expect(state.calls).toHaveLength(2);
  });
  it.each(['/tags', 'releases', 'release.yml/runs'])('fails closed on %s lookup errors', fail => {
    const { state, run } = fixture();
    state.fail = fail;
    state.tags.push(existing);
    expect(run).toThrow('lookup failed');
    expect(state.calls).toHaveLength(0);
  });
  it('skips stale commits and rejects moved tags', () => {
    const { state, run } = fixture();
    state.tip = previous.commit.sha;
    run();
    state.tip = sha;
    state.tags.push(existing);
    state.ref = previous.commit.sha;
    expect(run).toThrow(/tag/i);
    expect(state.calls).toHaveLength(0);
  });
});
