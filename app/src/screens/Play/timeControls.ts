import type { TimeControl } from '../../shared/types';

export interface TimePreset extends TimeControl { label: string; classical: boolean; note?: string; }

/** FR-RULE-03 presets; Classical first and emphasised. */
export const TIME_PRESETS: TimePreset[] = [
  { preset: '90+30', label: '90 + 30', initialSec: 5400, incrementSec: 30, classical: true, note: '90 minutes, +30 s per move' },
  { preset: '90/40+30+30', label: '90/40 + 30 + 30', initialSec: 5400, incrementSec: 30, classical: true, note: '90 min for 40 moves, then +30 min; +30 s per move from move 1' },
  { preset: '25+10', label: '25 + 10', initialSec: 1500, incrementSec: 10, classical: false },
  { preset: '15+10', label: '15 + 10', initialSec: 900, incrementSec: 10, classical: false, note: 'Rapid' },
  { preset: '5+0', label: '5 + 0', initialSec: 300, incrementSec: 0, classical: false },
  { preset: '10+0', label: '10 + 0', initialSec: 600, incrementSec: 0, classical: false },
];
