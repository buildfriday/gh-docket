import type { Mirror } from './store.js';
import type { GitHub } from './github.js';
import { walkOpen } from './detail.js';

/**
 * Whether each open PR's checks pass and whether it merges cleanly into its base. Neither moves the PR's updatedAt or
 * any feed, so every pass reads both for every open PR. The read is its own, beside the open-PR scan and never part of
 * it: working out mergeability is the slow part (7.4 s for 100 PRs just after the base branch moved, against GitHub's
 * 10 s limit), and owed can't answer without the scan.
 */
export interface PrChecks { number: number; headRefOid: string; checks: string | null; mergeable: string | null }

/** 50 a page keeps the slowest page seen at 4 s. A page that fails is asked once more: GitHub has worked it out by then. */
const PAGE = { fields: 'number headRefOid mergeable statusCheckRollup { state }', size: 50, attempts: 2 };

/**
 * `checks` is the state of the head's checks as a whole (SUCCESS, FAILURE, ERROR, PENDING, EXPECTED), or NONE when it has
 * none. `mergeable` is MERGEABLE or CONFLICTING. Null means not known: GitHub is still working mergeability out, as it
 * does for every PR into a branch that just moved, or the field failed. It never means passing or clean. `error` is the
 * first field that failed: a token GitHub doesn't let read checks fails on every PR, with everything else answered.
 */
export async function readChecks(gh: GitHub, repo: string): Promise<{ rows: PrChecks[]; error: string | null }> {
  const rows = new Map<number, PrChecks>();
  let error: string | null = null;
  await walkOpen(gh, repo, PAGE, (nodes, errors) => {
    if (errors.length) error ??= String(errors[0]?.message ?? 'field error').slice(0, 200);
    // A field that failed comes back null, as a head with no checks does. Only its error tells them apart.
    const failed = (i: number, field: string) => errors.some(e => !Array.isArray(e.path) || (e.path[3] === i && e.path[4] === field));
    nodes.forEach((n, i) => {
      const none = n.statusCheckRollup === null && !failed(i, 'statusCheckRollup');
      rows.set(n.number, {
        number: n.number, headRefOid: n.headRefOid, checks: none ? 'NONE' : n.statusCheckRollup?.state ?? null,
        mergeable: n.mergeable === 'MERGEABLE' || n.mergeable === 'CONFLICTING' ? n.mergeable : null,
      });
    });
  });
  return { rows: [...rows.values()], error };
}

/**
 * Store what was read, for the heads it was read for: a PR pushed to since waits for the next pass. Checks finishing is
 * news, so it gives the PR a new sequence and `cards --wait` returns. Mergeability isn't: one merge into the base
 * branch changes it for every PR there at once.
 */
export function storeChecks(m: Mirror, repo: string, rows: PrChecks[]): void {
  m.tx(() => {
    const stored = new Map(m.all<{ number: number; head_sha: string | null; checks: string | null; mergeable: string | null }>(
      "SELECT number, head_sha, checks, mergeable FROM pull WHERE repo=? AND state='OPEN'", repo).map(p => [p.number, p]));
    for (const r of rows) {
      const p = stored.get(r.number);
      if (!p || p.head_sha !== r.headRefOid || (p.checks === r.checks && p.mergeable === r.mergeable)) continue;
      const seq = r.checks && r.checks !== p.checks ? m.next() : null;
      m.run('UPDATE pull SET checks=?, mergeable=?, seq=coalesce(?, seq) WHERE repo=? AND number=?', r.checks, r.mergeable, seq, repo, r.number);
    }
  });
}

/** How long stored answers stand while the read keeps failing. After that they say nothing about now. */
export const CHECKS_STAND_MS = 15 * 60_000;

/** The read failed: once the last good one is too old, every answer from it goes back to unknown. */
export function forgetOldChecks(m: Mirror, repo: string, now = Date.now()): void {
  const at = m.get<{ caught_up_at: string | null }>('SELECT caught_up_at FROM source WHERE key=?', `checks:${repo}`)?.caught_up_at;
  if (at && now - Date.parse(at) <= CHECKS_STAND_MS) return;
  m.run('UPDATE pull SET checks=NULL, mergeable=NULL WHERE repo=? AND (checks IS NOT NULL OR mergeable IS NOT NULL)', repo);
}
