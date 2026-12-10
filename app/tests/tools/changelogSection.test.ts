// D-26: tools/changelog_section.mjs is the release gate for the update screen's what-is-new list, and the body it
// composes is exactly what `plainNotes` shows. These tests hold both ends of that contract together.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plainNotes, releaseFloorSdk } from '../../src/platform/appUpdate';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/changelog_section.mjs');
const CHANGELOG = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf8');
const RELEASE_YML = readFileSync(join(REPO, '.github/workflows/release.yml'), 'utf8');

interface Section {
  MAX_BULLETS: number;
  MAX_BULLET_CHARS: number;
  findSection(markdown: string, tag: string): string[] | null;
  countSections(markdown: string, tag: string): number;
  problemsWith(tag: string, lines: string[] | null): string[];
  bulletsOf(lines: string[]): string[];
  composeBody(bullets: string[], floor: number | null): string;
}
let mod: Section;
beforeAll(async () => { mod = (await import(/* @vite-ignore */ new URL('file://' + SCRIPT).href)) as Section; });

const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
const tagsIn = (md: string) => [...md.matchAll(/^##\s+(v\d+\.\d+\.\d+)\s*$/gm)].map((m) => m[1]!);

describe('the CLI release.yml runs', () => {
  it('prints the bullets for a tag that has a section', () => {
    const r = run('v1.0.16');
    expect(r.status).toBe(0);
    const lines = r.stdout.trimEnd().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(mod.MAX_BULLETS);
    for (const l of lines) expect(l).toMatch(/^- \S/);
  });

  it('appends the android-floor line the updater parses when asked, and nothing else', () => {
    const r = run('v1.0.16', '--floor', '34');
    expect(r.status).toBe(0);
    expect(r.stdout.trimEnd().split('\n').at(-1)).toBe('android-floor: 34');
  });

  it('fails loudly, with instructions, for a tag with no section', () => {
    const r = run('v9.9.9');
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/::error::CHANGELOG\.md has no "## v9\.9\.9" section/);
    expect(r.stderr).toMatch(/Add it with 1-6 "- " lines/);
  });

  it('refuses a bad tag or a bad floor instead of publishing something half-formed', () => {
    expect(run().status).toBe(2);
    expect(run('1.2.3').status).toBe(2);
    expect(run('v1.0.16', '--floor', 'fourteen').status).toBe(2);
  });
});

describe('what a section may contain', () => {
  const tag = 'v1.2.3';
  const problems = (lines: string[] | null) => mod.problemsWith(tag, lines);

  it('accepts one to six plain bullets, and blank lines between them', () => {
    expect(problems(['- one', '', '- two'])).toEqual([]);
  });
  it('rejects a missing section, an empty one, and more than six bullets', () => {
    expect(problems(null)[0]).toMatch(/has no "## v1\.2\.3" section/);
    expect(problems(['', '   '])[0]).toMatch(/has no "- " bullets/);
    expect(problems(Array.from({ length: 7 }, (_, i) => `- change ${i}`))[0]).toMatch(/has 7 bullets; the update screen shows at most 6/);
  });
  it('rejects prose, a URL, markdown and an over-long line: the screen would strip or leak them', () => {
    expect(problems(['Install the APK first.'])[0]).toMatch(/may contain only "- " bullet lines/);
    expect(problems(['- see https://example.com'])[0]).toMatch(/contains a URL/);
    expect(problems(['- a **bold** change'])[0]).toMatch(/contains markdown/);
    expect(problems([`- ${'x'.repeat(mod.MAX_BULLET_CHARS + 1)}`])[0]).toMatch(/characters \(max/);
  });
});

describe('this repository', () => {
  it('every version section in CHANGELOG.md is publishable, and no tag appears twice', () => {
    const tags = tagsIn(CHANGELOG);
    expect(tags).toContain('v1.0.16');
    expect(tags).toContain('v1.0.15');
    for (const tag of tags) {
      expect(mod.countSections(CHANGELOG, tag)).toBe(1);
      expect(mod.problemsWith(tag, mod.findSection(CHANGELOG, tag))).toEqual([]);
    }
  });

  it('release.yml gates the tag on the changelog and publishes that body, never the sideload boilerplate', () => {
    expect(RELEASE_YML).toMatch(/node tools\/changelog_section\.mjs "\$GITHUB_REF_NAME"/);
    expect(RELEASE_YML).toMatch(/--notes-file release-notes\/notes\.md/);
    expect(RELEASE_YML).not.toMatch(/docs\/SIDELOAD\.md\), then run/);
    expect(RELEASE_YML).not.toMatch(/SHA-256 checksums are in SHA256SUMS\.txt\.\n/);
    expect(RELEASE_YML).not.toMatch(/Source code \(GPLv3/);
  });
});

describe('the body the workflow publishes is the list the app shows', () => {
  it('plainNotes(composeBody(bullets, floor)) is exactly the bullets, and the floor still parses', () => {
    const bullets = mod.bulletsOf(mod.findSection(CHANGELOG, 'v1.0.16')!);
    const body = mod.composeBody(bullets, 34);
    expect(plainNotes(body)).toEqual(bullets);
    expect(releaseFloorSdk(body)).toBe(34);
  });

  it('a body with no bullets yields an empty list even when it is the old boilerplate plus a floor', () => {
    const body = 'Install the **arm64-v8a** APK on your phone (see docs/SIDELOAD.md), then run docs/SMOKE_TEST.md.\nSource code (GPLv3, includes Stockfish): https://github.com/x/y\nandroid-floor: 34\n';
    expect(plainNotes(body)).toEqual([]);
    expect(releaseFloorSdk(body)).toBe(34);
  });
});
