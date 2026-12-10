#!/usr/bin/env node
// The "what's new" list for one release (BRD D-26). The in-app update screen shows only these bullets, so a release
// without them would put a heading in front of the person installing it and nothing else.
//
//   node tools/changelog_section.mjs v1.0.17             -> the bullets, one per line
//   node tools/changelog_section.mjs v1.0.17 --floor 34  -> the bullets, a blank line, then "android-floor: 34"
//
// release.yml runs this in the build job (before the slow steps) and publishes what it prints as the release body.
// It exits 1 with an ::error:: line when the section is missing or breaks a rule the update screen depends on.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHANGELOG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md');
/** The update screen is a short list: six lines is the most it renders, so a section may not carry more. */
export const MAX_BULLETS = 6;
export const MAX_BULLET_CHARS = 200;

const VERSION_HEADING = /^##\s+(v\d{1,4}\.\d{1,3}\.\d{1,3})\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
const BULLET = /^\s*-\s+(.+?)\s*$/;

/** The raw lines of the `## <tag>` section, or null when there is none. */
export function findSection(markdown, tag) {
  const lines = String(markdown).split(/\r?\n/);
  const start = lines.findIndex((l) => { const m = VERSION_HEADING.exec(l); return m !== null && m[1] === tag; });
  if (start === -1) return null;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line)) break;
    out.push(line);
  }
  return out;
}

/** How many `## vX.Y.Z` sections a tag has (more than one makes the release body ambiguous). */
export function countSections(markdown, tag) {
  return String(markdown).split(/\r?\n/).filter((l) => { const m = VERSION_HEADING.exec(l); return m !== null && m[1] === tag; }).length;
}

/**
 * Everything wrong with a section, in the words the person fixing it needs. Empty means it is publishable:
 * one to six plain bullets, no URLs, no markdown that the update screen would have to strip.
 */
export function problemsWith(tag, sectionLines) {
  const problems = [];
  if (sectionLines === null) {
    problems.push(`CHANGELOG.md has no "## ${tag}" section, so there is no what-is-new list to show. Add it with 1-${MAX_BULLETS} "- " lines, one user-visible change each, commit that to main, then tag ${tag}.`);
    return problems;
  }
  const bullets = [];
  for (const line of sectionLines) {
    if (line.trim() === '') continue;
    const m = BULLET.exec(line);
    if (!m) { problems.push(`"## ${tag}" may contain only "- " bullet lines; found: ${line.trim().slice(0, 80)}`); continue; }
    bullets.push(m[1]);
  }
  if (bullets.length === 0) problems.push(`"## ${tag}" has no "- " bullets. The update screen would show nothing at all.`);
  if (bullets.length > MAX_BULLETS) problems.push(`"## ${tag}" has ${bullets.length} bullets; the update screen shows at most ${MAX_BULLETS}. Merge the least important ones.`);
  for (const b of bullets) {
    if (b.length > MAX_BULLET_CHARS) problems.push(`A bullet is ${b.length} characters (max ${MAX_BULLET_CHARS}): ${b.slice(0, 60)}...`);
    // The screen shows these words as they are: a link, a heading or markup would either leak build detail or be stripped.
    if (/https?:\/\//i.test(b)) problems.push(`A bullet contains a URL, which the update screen never shows: ${b.slice(0, 80)}`);
    if (/[#*`[\]<>]/.test(b)) problems.push(`A bullet contains markdown (one of # * \` [ ] < >), which the update screen strips: ${b.slice(0, 80)}`);
  }
  return problems;
}

/** The bullets of a validated section. */
export function bulletsOf(sectionLines) {
  return sectionLines.map((l) => BULLET.exec(l)).filter((m) => m !== null).map((m) => m[1]);
}

/** The release body: the bullets, then the floor line the updater parses and the screen drops. */
export function composeBody(bullets, floor) {
  const lines = bullets.map((b) => `- ${b}`);
  if (floor === null || floor === undefined) return `${lines.join('\n')}\n`;
  return `${lines.join('\n')}\n\nandroid-floor: ${floor}\n`;
}

function main(argv) {
  const tag = argv[0];
  const floorAt = argv.indexOf('--floor');
  const floor = floorAt === -1 ? null : argv[floorAt + 1];
  if (!tag || !VERSION_HEADING.test(`## ${tag}`)) {
    console.error(`::error::usage: node tools/changelog_section.mjs vMAJOR.MINOR.PATCH [--floor NN] (got ${JSON.stringify(tag)})`);
    return 2;
  }
  if (floor !== null && !/^\d{2}$/.test(floor)) {
    console.error(`::error::--floor must be a two-digit API level (got ${JSON.stringify(floor)})`);
    return 2;
  }
  let markdown;
  try {
    markdown = readFileSync(CHANGELOG_PATH, 'utf8');
  } catch {
    console.error(`::error::CHANGELOG.md is missing from the repository root. It is the release notes: every version needs a "## ${tag}" section with 1-${MAX_BULLETS} "- " bullets.`);
    return 1;
  }
  const problems = problemsWith(tag, findSection(markdown, tag));
  if (countSections(markdown, tag) > 1) problems.push(`CHANGELOG.md has more than one "## ${tag}" section; keep one.`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    return 1;
  }
  process.stdout.write(composeBody(bulletsOf(findSection(markdown, tag)), floor));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
