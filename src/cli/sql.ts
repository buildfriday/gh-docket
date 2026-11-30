import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import type { Run } from './common.js';

/** Read-only SQL over the mirror, one row of JSON per line. The connection itself is read-only. */
export function sql(config: Config, run: Run, text: string): number {
  if (!text.trim()) { run.write('Expected: gh-docket sql "SELECT ..."'); return 1; }
  const m = Mirror.reader(config.store);
  try {
    for (const row of m.db.prepare(text).iterate()) run.write(JSON.stringify(row));
    return 0;
  } finally { m.close(); }
}
