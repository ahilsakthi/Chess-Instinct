export const CHANGELOG_PATH: string;
export const MAX_BULLETS: number;
export const MAX_BULLET_CHARS: number;
export function findSection(markdown: string, tag: string): string[] | null;
export function countSections(markdown: string, tag: string): number;
export function problemsWith(tag: string, lines: string[] | null): string[];
export function bulletsOf(lines: string[]): string[];
export function composeBody(bullets: string[], floor: number | string | null): string;
export function main(args: string[]): number;
