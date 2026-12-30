import type { Mirror } from './store.js';
import type { GitHub } from './github.js';
import { QuotaError } from './github.js';
import { stamp } from './feeds.js';
import { pool } from './pool.js';
import { BranchAnswers } from './branch-answers.js';

/**
 * A GET a kind needs answered during sync (ancestry, a branch head, reactions), so owed stays a local read.
 * `ok` lists the HTTP statuses that answer the question (default 200; a branch probe adds 404, "gone"). Any
 * other status is recorded as an error and the last valid answer, with its age, stays.
 */
export interface Probe {
  key: string; path: string;
  /** The statuses that are answers (default 200); anything else is an error and the old answer stands. */
  ok?: number[];
  /** The answer's top-level fields to store (each element's, for a list); unlisted, the whole answer is kept. */
  fields?: string[];
}
export interface ProbeRow {
  key: string; path: string; status: number | null; data: any;
  first_status: number | null; first_data: any; first_at: string | null; fetched_at: string | null; error: string | null;
}
type StoredProbe = { etag: string | null; path: string; fetched_at: string | null; error: string | null };

export function readProbe(m: { get: Mirror['get'] }, key: string): ProbeRow | null {
  const row = m.get<any>('SELECT * FROM probe WHERE key=?', key);
  if (!row) return null;
  const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return { ...row, data: parse(row.data), first_data: parse(row.first_data) };
}

/** Only the named top-level fields of an answer, or of each element of a list answer. */
export function keep(data: unknown, fields: string[]): unknown {
  if (Array.isArray(data)) return data.map(d => keep(d, fields));
  if (!data || typeof data !== 'object') return data;
  return Object.fromEntries(fields.filter(f => f in data).map(f => [f, (data as Record<string, unknown>)[f]]));
}

/** An answer as the store holds it. */
const keptText = (probe: Probe, data: unknown): string | null => {
  const kept = probe.fields ? keep(data, probe.fields) : data;
  return kept === null || kept === undefined ? null : JSON.stringify(kept);
};

/** Store one probe's answer, keeping the first successful answer beside the latest. */
export function storeProbeAnswer(m: Mirror, probe: Probe, answer: { status: number; data: unknown; etag: string | null }, at: string): void {
  const data = keptText(probe, answer.data);
  m.run(`INSERT INTO probe (key,path,status,data,etag,first_status,first_data,first_at,fetched_at,error) VALUES (?,?,?,?,?,?,?,?,?,NULL)
    ON CONFLICT(key) DO UPDATE SET path=excluded.path, status=excluded.status, data=excluded.data, etag=excluded.etag,
    fetched_at=excluded.fetched_at, error=NULL,
    first_status=COALESCE(probe.first_status, excluded.first_status), first_data=COALESCE(probe.first_data, excluded.first_data),
    first_at=COALESCE(probe.first_at, excluded.first_at)`,
    probe.key, probe.path, answer.status, data, answer.etag, answer.status, data, at, at);
}

/**
 * Fetch declared probes: conditional on the stored ETag, so an unchanged answer is a free 304.
 * Only GETs under the mirrored org are allowed. The first successful answer is kept beside the latest,
 * for "what was true when we first saw it".
 */
export async function runProbes(
  m: Mirror, gh: GitHub, probes: Probe[], org: string, deadline: number, max: number,
  maxAgeMs = 10 * 60_000, maxRechecks = 40, concurrency = 6,
): Promise<{ fetched: number; unchanged: number; settled: number; errors: number; skipped: number; unanswered: number }> {
  // `unanswered` counts skipped probes with no answer at all; a skipped re-check still has its last one.
  // `settled` counts the answers no branch move could have changed, which cost no request of their own.
  const out = { fetched: 0, unchanged: 0, settled: 0, errors: 0, skipped: 0, unanswered: 0 };
  const prefix = `repos/${org.toLowerCase()}/`;
  const unique = [...new Map(probes.map(p => [p.key, p])).values()];
  // Answered recently with the same question: not asked again this pass. Unanswered questions go first,
  // then re-checks oldest first, at most maxRechecks a pass so a refresh spreads over several passes.
  const unanswered = (prev: { path: string; fetched_at: string | null } | undefined, probe: Probe) =>
    !prev || prev.path !== probe.path || !prev.fetched_at;
  const stored = (key: string) => m.get<StoredProbe>('SELECT etag, path, fetched_at, error FROM probe WHERE key=?', key);
  const due = unique.map(p => ({ p, prev: stored(p.key) }))
    .filter(({ p, prev }) => unanswered(prev, p) || !!prev!.error || Date.now() - Date.parse(prev!.fetched_at!) > maxAgeMs)
    .sort((a, b) => Number(!unanswered(a.prev, a.p)) - Number(!unanswered(b.prev, b.p))
      || (a.prev?.fetched_at ?? '').localeCompare(b.prev?.fetched_at ?? ''));
  const storeError = (probe: Probe, message: string, at: string) => m.run(
    'INSERT INTO probe (key,path,error,fetched_at) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET error=excluded.error',
    probe.key, probe.path, message, at);
  const branches = await BranchAnswers.read(m, gh, Date.now() < deadline ? due.map(d => d.p).filter(p => p.path.toLowerCase().startsWith(prefix)) : []);
  out.settled = branches.settled.size;
  let started = 0, rechecks = 0;
  const one = async ({ p: probe, prev }: (typeof due)[number]) => {
    const isNew = unanswered(prev, probe);
    if (started >= max || Date.now() >= deadline || (!isNew && rechecks >= maxRechecks)) {
      out.skipped++;
      if (isNew) out.unanswered++;
      return;
    }
    started++;
    if (!isNew) rechecks++;
    if (!probe.path.toLowerCase().startsWith(prefix) || /[?&]access_token=/i.test(probe.path)) { out.errors++; return; }
    const etag = prev && prev.path === probe.path ? prev.etag : null;
    const at = stamp(Date.now());
    try {
      const r = await gh.get(probe.path, { etag });
      if (r.status === 304) branches.asked(probe, null);
      else if ((probe.ok ?? [200]).includes(r.status)) branches.asked(probe, { status: r.status, kept: keptText(probe, r.data) });
      if (r.status === 304) { m.run('UPDATE probe SET fetched_at=?, error=NULL WHERE key=?', at, probe.key); out.unchanged++; return; }
      if (!(probe.ok ?? [200]).includes(r.status)) {
        const message = `HTTP ${r.status}${r.data?.message ? ` ${String(r.data.message).slice(0, 120)}` : ''}`;
        storeError(probe, message, at);
        out.errors++;
        return;
      }
      storeProbeAnswer(m, probe, r, at);
      out.fetched++;
    } catch (e) {
      if (e instanceof QuotaError) throw e;
      storeError(probe, String((e as Error).message).slice(0, 200), at);
      out.errors++;
    }
  };
  await pool(due.filter(d => !branches.settled.has(d.p.key)), concurrency, one);
  await branches.verify();
  return out;
}
