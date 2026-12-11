import type { Config } from '../config.js';
import { Mirror } from './store.js';
import { GitHub, GitHubError } from './github.js';
import { WriterLock, lockFile } from './lock.js';
import { reconcileThread, repoKey } from './ingest.js';
import { stamp } from './feeds.js';

/**
 * A complete read of one thread: the issue, every comment page, then the issue again. If anything
 * moved during the read it fails, and nothing is published.
 */
export async function readThread(gh: GitHub, repo: string, number: number): Promise<{ issue: any; comments: any[] }> {
  await gh.verify();
  const first = await gh.get(`repos/${repo}/issues/${number}`);
  if (first.status !== 200) throw new GitHubError(`${repo}#${number}: HTTP ${first.status}`, first.status);
  const comments: any[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const r = await gh.get(`repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (r.status !== 200 || !Array.isArray(r.data)) {
      throw new GitHubError(`${repo}#${number} comments page ${page}: HTTP ${r.status}`, r.status);
    }
    for (const c of r.data) {
      if (seen.has(c.id)) throw new GitHubError('Comments changed during the read; retry');
      seen.add(c.id);
      comments.push(c);
    }
    if (r.data.length < 100) break;
  }
  const last = await gh.get(`repos/${repo}/issues/${number}`);
  if (last.status !== 200) throw new GitHubError(`${repo}#${number}: HTTP ${last.status}`, last.status);
  const moved = last.data.updated_at !== first.data.updated_at || comments.length !== last.data.comments;
  if (moved) throw new GitHubError('Thread changed during the read; retry');
  return { issue: last.data, comments };
}

export interface ReconcileResult { ok: boolean; error: string | null; changed: number; removed: number; apiCalls: number }

/** `issue --refresh` and `card --refresh`: the only write path that may remove comments, and only after a complete read. */
export async function reconcile(
  config: Config, repo: string, number: number, options: { fetch?: typeof globalThis.fetch; waitMs?: number } = {},
): Promise<ReconcileResult> {
  const lock = new WriterLock(lockFile(config.store));
  const gh = new GitHub({ token: config.token, reader: config.reader, floor: config.apiFloor, fetch: options.fetch });
  try {
    await lock.acquire(options.waitMs ?? 10_000);
    const { issue, comments } = await readThread(gh, repo, number);
    const m = Mirror.writer(config.store);
    try {
      const withUrls = comments.map(c => ({ ...c, issue_url: c.issue_url ?? `x/${number}` }));
      const r = m.tx(() => reconcileThread(m, repoKey(repo), issue, withUrls, stamp(Date.now())));
      return { ok: true, error: null, ...r, apiCalls: gh.calls };
    } finally { m.close(); }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'reconcile failed', changed: 0, removed: 0, apiCalls: gh.calls };
  } finally { lock.release(); }
}
