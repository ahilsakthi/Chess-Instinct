import type { Db } from '../shared/platform';
import { migrate } from './migrate';

/** Prepare only an empty schema during sign-in. Never cache a player database. */
export function prepareRestoreDb(open: (bytes?: Uint8Array) => Promise<Db>): {
  warm(): Promise<void>;
  open(bytes?: Uint8Array): Promise<Db>;
} {
  let template: Promise<Uint8Array> | undefined;
  const build = async (): Promise<Uint8Array> => {
    const empty = await open();
    try {
      await migrate(empty);
      return await empty.exportBytes();
    } finally { await empty.close(); }
  };
  return {
    async warm() {
      const work = template ??= build();
      try { await work; }
      catch (error) {
        if (template === work) template = undefined;
        throw error;
      }
    },
    async open(bytes) {
      if (bytes !== undefined || !template) return open(bytes);
      const work = template;
      template = undefined;
      // An optional warmup failure must leave the normal migration path usable.
      return open(await work.catch(() => undefined));
    },
  };
}
