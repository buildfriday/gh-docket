import type { Config } from '../config.js';
import type { Mirror } from '../mirror/store.js';
import { sourceHealth, problemLines } from '../mirror/health.js';

/** A thread's milestone; 'unknown' when none is stored and the repo's milestone seed hasn't finished, so none may be read yet. */
export type Milestone = { number: number; title: string } | null | 'unknown';

export const milestonesSeeded = (m: Pick<Mirror, 'get'>, repo: string): boolean =>
  !!m.get<{ done: number }>('SELECT done FROM source WHERE key=?', `milestones:${repo}`)?.done;

export function milestoneOf(row: { milestone_number?: number | null; milestone_title?: string | null }, seeded: boolean): Milestone {
  if (row.milestone_number !== null && row.milestone_number !== undefined) return { number: row.milestone_number, title: row.milestone_title ?? '' };
  return seeded ? null : 'unknown';
}

/** `#N` in the default repo, `REPO#N` in the configured org, `OWNER/REPO#N` elsewhere: the shortest form parseTarget reads back. */
export function shortRef(config: Pick<Config, 'org' | 'defaultRepo'>, r: { repo: string; number: number }): string {
  if (r.repo === config.defaultRepo?.toLowerCase()) return `#${r.number}`;
  const [owner, name] = r.repo.split('/');
  return `${owner === config.org.toLowerCase() ? name : r.repo}#${r.number}`;
}

/**
 * What a card read rests on beyond the head feeds, and what of it isn't current: the board when one is configured (its
 * column), a repo's milestone seed when a card shown there has no milestone yet, and for open PRs the scan, the detail
 * and the thread check (decision, head, unresolved threads). The same tests owed's coverage applies.
 */
export function cardProblems(
  m: Pick<Mirror, 'get'>, config: Pick<Config, 'project' | 'freshnessMs'>,
  shown: { milestoneUnknown: string[]; openPrRepos: string[]; withoutDetail: string[] }, now = Date.now(),
): string[] {
  const keys: string[] = [];
  if (config.project) keys.push('board');
  for (const repo of new Set(shown.milestoneUnknown)) keys.push(`milestones:${repo}`);
  if (shown.openPrRepos.length) {
    keys.push('threads');
    for (const repo of new Set(shown.openPrRepos)) keys.push(`scan:${repo}`, `detail:${repo}`);
  }
  const lines = problemLines(keys.map(key => sourceHealth(m, key, config.freshnessMs, now)));
  if (shown.withoutDetail.length) {
    const more = shown.withoutDetail.length > 4 ? ` and ${shown.withoutDetail.length - 4} more` : '';
    lines.push(`no PR detail yet: ${shown.withoutDetail.slice(0, 4).join(', ')}${more}`);
  }
  return lines;
}

export const day = (iso: string | null | undefined): string => iso ? iso.slice(5, 16).replace('T', ' ') : '?';

const CHECKS: Record<string, string> = {
  SUCCESS: 'checks pass', FAILURE: 'checks failing', ERROR: 'checks failing', PENDING: 'checks running', EXPECTED: 'checks running', NONE: 'no checks',
};
/** An open PR's checks and whether it merges cleanly, as of the last pass, in words. An answer the mirror lacks says so. */
export function prHealth(p: { state: string; checks: string | null; mergeable: string | null; baseRef: string | null }): string[] {
  if (p.state !== 'open') return [];
  const merge = p.mergeable === 'CONFLICTING' ? `conflicts with ${p.baseRef ?? 'its base'}` : p.mergeable === 'MERGEABLE' ? 'no conflicts' : 'conflicts unknown';
  return [CHECKS[p.checks ?? ''] ?? 'checks unknown', merge];
}
