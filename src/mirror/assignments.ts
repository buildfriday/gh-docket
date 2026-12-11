import type { Mirror } from './store.js';
import type { GitHub } from './github.js';
import { QuotaError } from './github.js';
import { FeedUnavailable, ensureSource, stamp } from './feeds.js';
import { actorLogin } from './ingest.js';

const PAGE = 100;
const now = () => stamp(Date.now());
const KINDS = new Set(['assigned', 'unassigned']);

export interface AssignmentEvent {
  repo: string; number: number; event: 'assigned' | 'unassigned'; actor: string | null; assignee: string; at: string; id: number | null;
}

/**
 * Store one assigned or unassigned event; true when it is new. The feed and the timeline repair can both deliver an
 * event, so a row is keyed by what it says, and the REST id fills in when the feed brings one the timeline stored.
 */
export function storeAssignment(m: Mirror, e: AssignmentEvent): boolean {
  const where = 'repo=? AND number=? AND at=? AND event=? AND assignee=?';
  const key = [e.repo, e.number, e.at, e.event, e.assignee] as const;
  const prev = m.get<{ id: number | null }>(`SELECT id FROM assignment_event WHERE ${where}`, ...key);
  if (prev) {
    if (prev.id === null && e.id !== null) m.run(`UPDATE assignment_event SET id=? WHERE ${where}`, e.id, ...key);
    return false;
  }
  m.run('INSERT INTO assignment_event (repo, number, event, actor, assignee, at, id) VALUES (?,?,?,?,?,?,?)',
    e.repo, e.number, e.event, e.actor, e.assignee, e.at, e.id);
  return true;
}

const eventsUrl = (repo: string, page: number) => `repos/${repo}/issues/events?per_page=${PAGE}&page=${page}`;

export interface EventsResult { caughtUp: boolean; pages: number; stored: number }

/**
 * A repo's issue-events feed, read for its assigned and unassigned events; every other type is skipped unstored.
 *
 * GitHub documents no `since`, sort, order or retention for this list (its parameters are `per_page` and `page`), and
 * it is observed newest first. So each pass reads from page 1 back to the checkpoint: the newest event, of any type,
 * that the last complete walk saw. The checkpoint moves to this walk's newest event only when the walk reaches the
 * old one, in the transaction that stores its last page; until then the source isn't caught up, and coverage says so.
 * A walk the deadline cuts short keeps its place (the next page, and its newest id in `target`) and resumes next pass.
 * New events push older ones onto later pages, so resuming at the same page number can read an event twice but never
 * skips one. A list that ends before the checkpoint has dropped events nobody read: the walk records that as an
 * error and moves on, since nothing will list them again.
 *
 * Page 1 of a fresh walk is conditional on the ETag of the last complete walk's page 1, so a quiet repo is a 304,
 * which costs no primary quota. Each event embeds its issue, so that ETag also changes when an issue on page 1 does.
 */
export async function walkAssignments(m: Mirror, gh: GitHub, repo: string, deadline: number): Promise<EventsResult> {
  const key = `assignments:${repo}`;
  ensureSource(m, key);
  m.run('UPDATE source SET last_attempt=? WHERE key=?', now(), key);
  const result: EventsResult = { caughtUp: false, pages: 0, stored: 0 };
  const first = eventsUrl(repo, 1);
  // A walk resumed from an earlier pass, then a fresh one for what arrived meanwhile; a fresh walk ends the call.
  for (;;) {
    const src = m.get<{ cursor: string | null; page: number; target: string | null }>('SELECT cursor, page, target FROM source WHERE key=?', key)!;
    const checkpoint = src.cursor === null ? null : Number(src.cursor);
    const resumed = src.target !== null;
    let top = resumed ? Number(src.target) : checkpoint;
    let page = resumed ? src.page : 1;
    let etag: string | null = null;
    for (;;) {
      if (Date.now() >= deadline) return result;
      const held = page === 1 ? m.get<{ etag: string }>('SELECT etag FROM http_etag WHERE url=?', first)?.etag ?? null : null;
      const response = await gh.get(eventsUrl(repo, page), { etag: held });
      if (response.status === 304) {
        const at = now();
        m.run('UPDATE source SET last_success=?, caught_up_at=?, last_error=NULL, calls=calls+1 WHERE key=?', at, at, key);
        return { ...result, caughtUp: true };
      }
      if (response.status !== 200 || !Array.isArray(response.data)) {
        const message = response.data?.message ? ` ${String(response.data.message).slice(0, 120)}` : '';
        throw new FeedUnavailable(`${key}: HTTP ${response.status}${message}`, response.status);
      }
      const rows: any[] = response.data;
      const ids = rows.map(e => Number(e.id)).filter(Number.isFinite);
      if (page === 1) {
        // Listed oldest first, page 1 would hold events older than the checkpoint and look caught up.
        if (ids.length > 1 && ids[0] < ids[ids.length - 1]) throw new FeedUnavailable(`${key}: events not listed newest first; none stored`, 200);
        if (ids.length) top = Math.max(top ?? 0, ...ids);
        etag = response.etag;
      }
      const atCheckpoint = checkpoint !== null && ids.some(id => id <= checkpoint);
      const reached = checkpoint === null || atCheckpoint || rows.length < PAGE;
      const gap = reached && checkpoint !== null && !atCheckpoint;
      const at = now();
      m.tx(() => {
        for (const e of rows) {
          const number = Number(e.issue?.number);
          if (!KINDS.has(e.event) || !Number.isInteger(number) || !e.created_at) continue;
          const stored = storeAssignment(m, {
            repo, number, event: e.event, actor: e.actor?.login ?? e.assigner?.login ?? null, assignee: e.assignee?.login ?? '',
            at: e.created_at, id: Number.isFinite(Number(e.id)) ? Number(e.id) : null,
          });
          if (stored) result.stored++;
        }
        if (reached) {
          // A walk resumed from an earlier pass didn't read page 1 now, so its old validator stays; that page has changed
          // since, so the next walk reads it whole and stores its validator then.
          if (etag) m.run('INSERT INTO http_etag VALUES (?,?,?) ON CONFLICT(url) DO UPDATE SET etag=excluded.etag, at=excluded.at', first, etag, at);
          const error = gap ? 'the list ended before the last checkpoint: events between were dropped unread' : null;
          m.run(`UPDATE source SET cursor=?, page=1, target=NULL, last_success=?, last_error=?, rows=rows+?, calls=calls+1${gap ? '' : ', caught_up_at=?'}
            WHERE key=?`, ...(gap
            ? [top === null ? null : String(top), at, error, rows.length, key]
            : [top === null ? null : String(top), at, error, rows.length, at, key]));
        } else {
          m.run('UPDATE source SET target=?, page=?, last_success=?, last_error=NULL, rows=rows+?, calls=calls+1 WHERE key=?',
            String(top ?? 0), page + 1, at, rows.length, key);
        }
      });
      result.pages++;
      if (!reached) { page++; continue; }
      if (!resumed) return { ...result, caughtUp: true };
      break;
    }
  }
}

/**
 * Timelines one GraphQL query reads, and cards a pass reads. A query costs one point of GraphQL quota up to 100
 * timelines (one request per timeline, divided by 100, at least 1), so a pass costs 2 points for its batches and 1 for
 * each card read again alone: 42 at most, only while cards are unexplained, and nothing once none is left.
 */
export const REPAIR_BATCH = 20;
export const REPAIR_CAP = 40;

/** Of assignee `a` on thread `t`: no stored event says who assigned them (none for that login, or its latest is an unassignment). */
const UNEXPLAINED = `COALESCE((SELECT e.event FROM assignment_event e WHERE e.repo=t.repo AND e.number=t.number AND lower(e.assignee)=lower(a.login)
  ORDER BY e.at DESC, e.event='assigned' DESC LIMIT 1), '') <> 'assigned'`;
const whose = (logins: string[]) => logins.length ? `lower(a.login) IN (${logins.map(() => '?').join(',')})` : '1';

/**
 * Open issues where one of `logins` (lowercase; every assignee when the list is empty) is assigned but no stored event
 * says who assigned them. Newest change first. A card whose timeline was read since it last changed is left out, since
 * reading it again would find the same.
 */
export function needsHistory(m: Mirror, repos: string[], logins: string[]): Array<{ repo: string; number: number }> {
  const rows = m.all<{ repo: string; number: number }>(`SELECT t.repo, t.number FROM thread t
      JOIN thread_assignee a ON a.repo=t.repo AND a.number=t.number
      LEFT JOIN assignment_read r ON r.repo=t.repo AND r.number=t.number
    WHERE t.state='open' AND t.is_pr=0 AND (r.read_at IS NULL OR r.read_at < t.updated_at) AND ${whose(logins)} AND ${UNEXPLAINED}
    GROUP BY t.repo, t.number ORDER BY max(t.updated_at) DESC`, ...logins);
  const wanted = new Set(repos);
  return rows.filter(r => wanted.has(r.repo));
}

/** Whether one card still has an assignee among `logins` that no stored event explains: needsHistory's test, for one card. */
function unexplained(m: Mirror, repo: string, number: number, logins: string[]): boolean {
  return !!m.get(`SELECT 1 FROM thread t JOIN thread_assignee a ON a.repo=t.repo AND a.number=t.number
    WHERE t.repo=? AND t.number=? AND ${whose(logins)} AND ${UNEXPLAINED} LIMIT 1`, repo, number, ...logins);
}

/**
 * Before the check below, a card was marked read whatever a batched answer held, and some answers were shortened. Once
 * per store, forget every read: needsHistory then picks again exactly the cards that still leave an assignee
 * unexplained, and they are read under the check. Marked in `meta` in the same transaction, so it never runs twice; a
 * card a lone read can't explain then stays read until it changes.
 */
const RECHECK = 'assignment-recheck';
function recheckOnce(m: Mirror): void {
  if (m.meta(RECHECK)) return;
  m.tx(() => {
    m.run('DELETE FROM assignment_read');
    m.setMeta(RECHECK, now());
  });
}

const ASSIGNEE = '{ __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } }';
const TIMELINE = `timelineItems(itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT], last: 20) { nodes { __typename
  ... on AssignedEvent { createdAt actor { __typename login } assignee ${ASSIGNEE} }
  ... on UnassignedEvent { createdAt actor { __typename login } assignee ${ASSIGNEE} } } }`;

export interface RepairResult { read: number; alone: number; left: number; failed: string[] }
type Card = { repo: string; number: number };

/** One query for the timelines of `cards`: each card's issue node and the error GitHub gave for it, if any. */
async function readTimelines(gh: GitHub, cards: Card[]): Promise<Array<Card & { node: any; error: any }>> {
  const byRepo = new Map<string, number[]>();
  for (const c of cards) (byRepo.get(c.repo) ?? byRepo.set(c.repo, []).get(c.repo)!).push(c.number);
  const repoList = [...byRepo];
  const variables: Record<string, string> = {};
  const blocks = repoList.map(([repo, numbers], r) => {
    const [owner, name] = repo.split('/');
    variables[`o${r}`] = owner; variables[`n${r}`] = name;
    return `r${r}: repository(owner: $o${r}, name: $n${r}) { ${numbers.map(n => `i${n}: issue(number: ${n}) { ${TIMELINE} }`).join(' ')} }`;
  });
  const params = repoList.map((_, r) => `$o${r}: String!, $n${r}: String!`).join(', ');
  const { data, errors } = await gh.graphql(`query(${params}) { ${blocks.join('\n')} }`, variables);
  return repoList.flatMap(([repo, numbers], r) => numbers.map(number => ({
    repo, number, node: data?.[`r${r}`]?.[`i${number}`],
    error: errors.find(e => Array.isArray(e.path) && e.path[0] === `r${r}` && e.path[1] === `i${number}`),
  })));
}

/**
 * Read the assignment history of cards the feed can't account for (see needsHistory): history from before the feed's
 * first pass, or a reassignment it missed. A pass reads up to REPAIR_CAP timelines, REPAIR_BATCH to a GraphQL query, the
 * last 20 assignment events of each.
 *
 * GitHub can shorten a heavy query's timelines with no error: it returns some issues' oldest events only, and a
 * `totalCount` shortened to match, so nothing in the answer tells. What does: after a batched answer is stored, every
 * current assignee the pass cares about should have an assignment as their latest stored event (needsHistory's test).
 * A card that passes is marked read. One that fails is read again alone in the same pass, time permitting, and that
 * read marks it read whatever it holds, so a card nobody can explain isn't read forever.
 * A shortened answer that happens to end on an assignment of the same person passes, though a later reassignment may be
 * missing; small batches make that rarer, and the feed stores every assignment from its first pass on. A card GitHub no longer has (moved, deleted) is marked read too, as there is nothing to find. Each card's events and
 * its mark are stored in one transaction. `assignment-history` in `source` is done while no card is left, and coverage
 * treats it as a seed.
 */
export async function repairAssignments(
  m: Mirror, gh: GitHub, repos: string[], logins: string[], deadline: number, options: { skip?: string | null; cap?: number } = {},
): Promise<RepairResult> {
  recheckOnce(m);
  const wanted = needsHistory(m, repos, logins);
  const result: RepairResult = { read: 0, alone: 0, left: wanted.length, failed: [] };
  const record = () => {
    m.run(`INSERT INTO source (key, cursor, target, done, last_attempt, last_success, rows, calls, last_error)
      VALUES ('assignment-history', NULL, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET target=excluded.target, done=excluded.done, last_attempt=excluded.last_attempt,
        last_success=COALESCE(excluded.last_success, source.last_success), rows=rows+excluded.rows, calls=calls+1, last_error=excluded.last_error`,
      String(result.left), result.left ? 0 : 1, now(), options.skip ? null : now(), result.read,
      options.skip ?? (result.failed.length ? result.failed.slice(0, 5).join(', ') : null));
  };
  if (options.skip) { record(); return result; }
  const markRead = (c: Card, at: string) =>
    m.run('INSERT INTO assignment_read VALUES (?,?,?) ON CONFLICT(repo, number) DO UPDATE SET read_at=excluded.read_at', c.repo, c.number, at);
  /** Read and store `cards`; those a batched answer leaves unexplained are returned, unmarked. */
  const read = async (cards: Card[], trusted: boolean): Promise<Card[]> => {
    let answers: Awaited<ReturnType<typeof readTimelines>>;
    try { answers = await readTimelines(gh, cards); }
    catch (e) {
      if (e instanceof QuotaError) throw e;
      result.failed.push(`query: ${String((e as Error).message).slice(0, 120)}`);
      return [];
    }
    const at = now();
    const again: Card[] = [];
    for (const { node, error, ...c } of answers) {
      if (!node) {
        if (error?.type === 'NOT_FOUND') { markRead(c, at); result.read++; }
        else result.failed.push(`${c.repo}#${c.number}: ${String(error?.message ?? 'not returned').slice(0, 80)}`);
        continue;
      }
      // A field error inside the timeline leaves it partial: store nothing and read it again next pass.
      if (error) { result.failed.push(`${c.repo}#${c.number}: ${String(error.message ?? 'field error').slice(0, 80)}`); continue; }
      const marked = m.tx(() => {
        for (const e of node.timelineItems?.nodes ?? []) {
          const event = e?.__typename === 'AssignedEvent' ? 'assigned' : e?.__typename === 'UnassignedEvent' ? 'unassigned' : null;
          if (!event || !e.createdAt) continue;
          storeAssignment(m, { ...c, event, actor: actorLogin(e.actor), assignee: actorLogin(e.assignee) ?? '', at: e.createdAt, id: null });
        }
        if (!trusted && unexplained(m, c.repo, c.number, logins)) return false;
        markRead(c, at);
        return true;
      });
      if (marked) result.read++; else again.push(c);
    }
    return again;
  };
  const take = wanted.slice(0, options.cap ?? REPAIR_CAP);
  const again: Card[] = [];
  for (let i = 0; i < take.length; i += REPAIR_BATCH) {
    if (Date.now() >= deadline) break;
    again.push(...await read(take.slice(i, i + REPAIR_BATCH), false));
  }
  for (const c of again) {
    if (Date.now() >= deadline) break;
    await read([c], true);
    result.alone++;
  }
  result.left = wanted.length - result.read;
  record();
  return result;
}
