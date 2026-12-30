import type { Mirror } from './store.js';
import type { GitHub, GetResult } from './github.js';
import { QuotaError } from './github.js';
import type { Probe } from './probes.js';
import { stamp } from './feeds.js';

const COMMIT = /^[0-9a-f]{40}$/i;
/** Settled answers asked again directly each time, longest unasked first, once they have gone RECHECK_AFTER_MS without it. */
const RECHECKS = 5;
const RECHECK_AFTER_MS = 30 * 60_000;
/** How long a repo's branch list goes unused after it disagreed with a direct answer. */
export const DISTRUST_MS = 60 * 60_000;

interface Ask { repo: string; compare: boolean; refs: string[] }

/** What a branch or compare probe asks about, or null when its answer can change without a branch moving. */
function asks(probe: Probe): Ask | null {
  const m = /^repos\/([^/]+\/[^/]+)\/(branches|compare)\/([^?]+)/.exec(probe.path);
  if (!m) return null;
  let refs: string[];
  try { refs = m[3].split('...').map(decodeURIComponent); } catch { return null; }
  // OWNER:BRANCH is a branch in a fork, which this repo's list doesn't hold.
  if (m[2] === 'compare') return refs.length === 2 && !refs.some(r => r.includes(':')) ? { repo: m[1], compare: true, refs } : null;
  // Only whether the branch exists: the rest of the answer (its protection, say) changes with no push.
  return refs.length === 1 && probe.fields?.length === 1 && probe.fields[0] === 'name' ? { repo: m[1], compare: false, refs } : null;
}

/** Where every branch of a repo is now, from one conditional GET, or null when GitHub didn't give the whole list. */
async function branchHeads(m: Mirror, gh: GitHub, repo: string): Promise<Map<string, string> | null> {
  const key = `heads:${repo}`;
  const held = JSON.parse(m.meta(key) ?? 'null') as { etag: string; heads: Record<string, string> } | null;
  let r: GetResult;
  try { r = await gh.get(`repos/${repo}/git/matching-refs/heads/`, { etag: held?.etag ?? null }); }
  catch (e) { if (e instanceof QuotaError) throw e; return null; }
  if (r.status === 304 && held) return new Map(Object.entries(held.heads));
  if (r.status !== 200 || !Array.isArray(r.data) || !r.data.length || /rel="next"/.test(r.link ?? '')) return null;
  const heads = Object.fromEntries(r.data.map((x: any) => [String(x.ref).replace(/^refs\/heads\//, ''), String(x.object?.sha)]));
  if (r.etag) m.setMeta(key, JSON.stringify({ etag: r.etag, heads }));
  return new Map(Object.entries(heads));
}

/** The state of the branches an answer rests on, as one string: equal strings, equal answer. Null when that can't be told. */
function restsOn(ask: Ask, heads: Map<string, string>): string | null {
  if (!ask.compare) return heads.has(ask.refs[0]) ? 'there' : 'gone';
  const commits = ask.refs.map(r => COMMIT.test(r) ? r.toLowerCase() : heads.get(r));
  return commits.every(Boolean) ? commits.join('...') : null;
}

/**
 * Branch and compare probes answered without asking them. GitHub takes 1 to 3 seconds over each on a large repo, a 304
 * included, so asked one by one they were most of a pass; yet only a branch moving can change them, and one request lists
 * where every branch is. An answer is settled when the branches it rests on are where they were when it was last asked.
 *
 * The list is checked, not trusted: some settled answers are asked again directly every time, and when one contradicts the
 * list, with the branches read again and still unmoved, the repo's probes all go back to being asked for DISTRUST_MS.
 */
export class BranchAnswers {
  /** Keys of the probes that need no request. */
  readonly settled = new Set<string>();
  private readonly now = new Map<string, { ask: Ask; on: string }>();
  private readonly doubted: Probe[] = [];
  private constructor(private readonly m: Mirror, private readonly gh: GitHub) {}

  static async read(m: Mirror, gh: GitHub, due: Probe[]): Promise<BranchAnswers> {
    const out = new BranchAnswers(m, gh);
    const byRepo = new Map<string, Array<{ probe: Probe; ask: Ask }>>();
    for (const probe of due) {
      const ask = asks(probe);
      if (ask) (byRepo.get(ask.repo) ?? byRepo.set(ask.repo, []).get(ask.repo)!).push({ probe, ask });
    }
    for (const [repo, list] of byRepo) {
      if (list.length < 2 || Date.now() - Date.parse(m.meta(`heads_wrong:${repo}`) ?? '1970') < DISTRUST_MS) continue;
      // From before the read: a branch that moves while it runs must not look checked after it moved.
      const at = stamp(Date.now());
      const heads = await branchHeads(m, gh, repo);
      if (heads) m.tx(() => out.settle(list, heads, at));
    }
    return out;
  }

  private settle(list: Array<{ probe: Probe; ask: Ask }>, heads: Map<string, string>, at: string): void {
    const same: Array<{ key: string; asked: string }> = [];
    for (const { probe, ask } of list) {
      const on = restsOn(ask, heads);
      if (on === null) continue;
      this.now.set(probe.key, { ask, on });
      const held = this.m.get<{ path: string; status: number | null; error: string | null }>('SELECT path, status, error FROM probe WHERE key=?', probe.key);
      const last = this.last(probe.key);
      if (last?.on === on && held?.path === probe.path && held.status !== null && !held.error) same.push({ key: probe.key, asked: last.at });
    }
    same.sort((a, b) => a.asked.localeCompare(b.asked));
    const again = same.slice(0, RECHECKS).filter(s => Date.now() - Date.parse(s.asked) > RECHECK_AFTER_MS).length;
    for (const { key } of same.slice(again)) {
      this.m.run('UPDATE probe SET fetched_at=? WHERE key=?', at, key);
      this.settled.add(key);
    }
  }

  private last(key: string): { on: string; at: string } | null { return JSON.parse(this.m.meta(`asked:${key}`) ?? 'null'); }

  /** Note a direct answer, before it is stored: null for a 304. `kept` is the part of it that will be. */
  asked(probe: Probe, answer: { status: number; kept: string | null } | null): void {
    const now = this.now.get(probe.key);
    if (!now) return;
    const held = this.m.get<{ status: number | null; data: string | null }>('SELECT status, data FROM probe WHERE key=?', probe.key);
    const status = answer?.status ?? held?.status;
    const contradicts = now.ask.compare
      ? !!probe.fields && !!answer && this.last(probe.key)?.on === now.on && (answer.status !== held?.status || answer.kept !== held?.data)
      : (status === 404) !== (now.on === 'gone');
    if (contradicts) this.doubted.push(probe);
    // A contradicted answer isn't remembered, so nothing settles on it.
    this.m.setMeta(`asked:${probe.key}`, contradicts ? 'null' : JSON.stringify({ on: now.on, at: stamp(Date.now()) }));
  }

  /** Read the branches again for each contradiction: one that has moved since explains it, and otherwise the list was wrong. */
  async verify(): Promise<void> {
    const wrong: string[] = [];
    for (const repo of new Set(this.doubted.map(p => this.now.get(p.key)!.ask.repo))) {
      const heads = await branchHeads(this.m, this.gh, repo);
      const keys = this.doubted.filter(p => this.now.get(p.key)!.ask.repo === repo)
        .filter(p => { const { ask, on } = this.now.get(p.key)!; return !heads || restsOn(ask, heads) === on; }).map(p => p.key);
      if (!keys.length) continue;
      this.m.setMeta(`heads_wrong:${repo}`, stamp(Date.now()));
      wrong.push(...keys);
    }
    if (!this.now.size) return;
    const at = stamp(Date.now());
    this.m.run(`INSERT INTO source (key, last_attempt, last_success, caught_up_at, rows, calls, last_error) VALUES ('branch-answers',?,?,?,?,1,?)
      ON CONFLICT(key) DO UPDATE SET last_attempt=excluded.last_attempt, last_success=excluded.last_success,
      caught_up_at=excluded.caught_up_at, rows=excluded.rows, calls=calls+1, last_error=excluded.last_error`, at, at, at, this.settled.size,
      wrong.length ? `GitHub's branch list contradicted ${wrong.length} direct answers (${wrong.slice(0, 3).join(', ')}); asking each directly for an hour` : null);
  }
}
