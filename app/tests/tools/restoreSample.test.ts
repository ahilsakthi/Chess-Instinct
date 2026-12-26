import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('samples only completed restores once per sign-in in the current WebView', () => {
  const source = readFileSync('android/app/src/main/java/org/grandmasterforge/app/MainActivity.kt', 'utf8');
  const script = source.split('"""').find(s => s.includes("last('restore:identity')"));
  if (!script) throw new Error('Missing restore timing probe');
  const marks = new Map<string, number>();
  let now = 0;
  const performance = {
    mark(key: string) { marks.set(key, ++now); },
    getEntriesByName(key: string) { return marks.has(key) ? [{ startTime: marks.get(key) }] : []; },
  };
  const sample = () => runInNewContext(script, { performance });
  for (let attempt = 0; attempt < 2; attempt++) {
    performance.mark('restore:identity');
    performance.mark('restore:ready');
    expect(sample()).toBeNull();
    performance.mark('chess:playable');
    expect(sample()).toEqual([-1,-1,-1,-1,-1,-1,-1,-1,1,2]);
    expect(sample()).toBeNull();
  }
});
