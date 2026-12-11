import type { Mirror } from './store.js';
import { QuotaError } from './github.js';
import type { GitHub } from './github.js';
import { stamp } from './feeds.js';
import { touchThread } from './ingest.js';

export const FULL_EVERY_MS = 60 * 60_000;
/** Time a board page may take; a pass with less than this left stops paging and resumes next pass. */
const PAGE_MS = 4_000;

export interface BoardConfig { owner: string; number: number; statusField: string }
export interface BoardResult {
  mode: 'full' | 'incremental' | 'incremental+full'; items: number; changes: number; removed: number; fieldErrors: number;
  fullDone: boolean;
}
type ItemRow = { status: string | null; archived: number; repo: string | null; number: number | null };

const QUERY = `query($owner:String!,$number:Int!,$after:String,$q:String,$field:String!){
  organization(login:$owner){ projectV2(number:$number){
  items(first: 100, after: $after, query: $q) { pageInfo { hasNextPage endCursor } nodes {
    id updatedAt isArchived fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    content { __typename
      ... on Issue { number repository { nameWithOwner } }
      ... on PullRequest { number repository { nameWithOwner } } } } } } } }`;

/**
 * One page of board items. A GraphQL error names the item it belongs to (`…items.nodes.N…`): that item's
 * status is unknown, so it is returned separately and its stored status is kept. An error that names no
 * item means the page itself can't be trusted, and the pull stops.
 */
async function page(gh: GitHub, board: BoardConfig, after: string | null, filter: string | null) {
  const variables = { owner: board.owner, number: board.number, after, q: filter, field: board.statusField };
  const { data, errors } = await gh.graphql(QUERY, variables);
  const conn = data?.organization?.projectV2?.items;
  if (!conn) throw new Error(`Board not readable${errors[0]?.message ? `: ${String(errors[0].message).slice(0, 120)}` : ''}`);
  const bad = new Set<number>();
  for (const e of errors) {
    const path: unknown[] = Array.isArray(e.path) ? e.path : [];
    const at = path.indexOf('nodes');
    if (path[at - 1] !== 'items' || typeof path[at + 1] !== 'number') {
      throw new Error(`Board page error: ${String(e.message ?? 'unknown').slice(0, 120)}`);
    }
    bad.add(path[at + 1] as number);
  }
  const nodes: any[] = conn.nodes;
  const next = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor as string : null;
  return { good: nodes.filter((_, i) => !bad.has(i)), errored: nodes.filter((_, i) => bad.has(i)), next };
}

/** Store one page in one transaction: changed statuses, a seen stamp for every item read, errored items' old status kept. */
function store(m: Mirror, items: any[], errored: any[], at: string): number {
  let changes = 0;
  m.tx(() => {
    for (const item of items) {
      const repo = item.content?.repository?.nameWithOwner?.toLowerCase() ?? null;
      const number = item.content?.number ?? null;
      const status = item.fieldValueByName?.name ?? null;
      const prev = m.get<ItemRow>('SELECT status, archived, repo, number FROM project_item WHERE item_id=?', item.id);
      // Same item, same card: a draft converted to an issue, or an issue moved to another repo, keeps its item id.
      if (prev && prev.status === status && !!prev.archived === !!item.isArchived && prev.repo === repo && prev.number === number) {
        m.run('UPDATE project_item SET seen_at=?, updated_at=? WHERE item_id=?', at, item.updatedAt, item.id);
        continue;
      }
      // The item now points at another card (an issue moved to another repo): the card it left lost its board row.
      if (prev?.repo && prev.number && (prev.repo !== repo || prev.number !== number)) touchThread(m, prev.repo, prev.number);
      if (prev?.status !== status && repo && number) {
        m.run('INSERT INTO status_change VALUES (?,?,?,?,?,?)', repo, number, prev?.status ?? null, status, item.updatedAt, at);
      }
      m.run(`INSERT INTO project_item VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(item_id) DO UPDATE SET repo=excluded.repo, number=excluded.number,
        status=excluded.status, archived=excluded.archived, updated_at=excluded.updated_at, seen_at=excluded.seen_at, seq=excluded.seq`,
        item.id, repo, number, status, item.isArchived ? 1 : 0, item.updatedAt, at, m.next());
      changes++;
    }
    // Still on the board, status unreadable this time: keep what we knew.
    for (const item of errored) m.run('UPDATE project_item SET seen_at=? WHERE item_id=?', at, item.id);
  });
  return changes;
}

/**
 * Board status per card. `items(query: "updated:>=DATE")` filters by date only, so each pass pulls two days
 * back. Removals are seen only by a full pull, which is due hourly and resumable: each pass reads full-pull
 * pages until its deadline, saving the page cursor, so a 20-second read pass makes progress. A full pull
 * that started at S removes, when it reaches the last page, only items nobody has seen since S: every item
 * it read is stamped, and an item added behind its position meanwhile is new enough for the incremental pull.
 */
export async function syncBoard(m: Mirror, gh: GitHub, board: BoardConfig, deadline: number,
  options: { pageFits?: () => boolean } = {}): Promise<BoardResult> {
  const pageFits = options.pageFits ?? (() => deadline - Date.now() >= PAGE_MS);
  const src = m.get<{ last_success: string | null; cursor: string | null }>("SELECT last_success, cursor FROM source WHERE key='board'");
  const full = m.get<{ cursor: string | null; target: string | null }>("SELECT cursor, target FROM source WHERE key='board-full'");
  const lastFull = src?.cursor ? Date.parse(src.cursor) : 0;
  const result: BoardResult = { mode: 'incremental', items: 0, changes: 0, removed: 0, fieldErrors: 0, fullDone: false };

  if (src?.last_success) {
    const since = stamp(Date.parse(src.last_success) - 2 * 86_400_000).slice(0, 10);
    let after: string | null = null;
    do {
      if (Date.now() >= deadline) throw new Error('Board pull ran out of time; previous board kept');
      const p = await page(gh, board, after, `updated:>=${since}`);
      result.changes += store(m, p.good, p.errored, stamp(Date.now()));
      result.items += p.good.length + p.errored.length;
      result.fieldErrors += p.errored.length;
      after = p.next;
    } while (after);
    const at = stamp(Date.now());
    m.run(`UPDATE source SET last_success=?, caught_up_at=?, last_error=?, rows=rows+?, calls=calls+1 WHERE key='board'`, at, at,
      result.fieldErrors ? `${result.fieldErrors} items' status unreadable this pass; their old status kept` : null, result.items);
  }

  // The full pull: due hourly, or already under way.
  if (full?.target || Date.now() - lastFull > FULL_EVERY_MS) {
    result.mode = src?.last_success ? 'incremental+full' : 'full';
    const startedAt = full?.target ?? stamp(Date.now());
    let after = full?.target ? full.cursor : null;
    if (!full?.target) {
      // Items whose status couldn't be read, counted across every pass of this full pull.
      m.setMeta('board_full_errors', '0');
      m.run(`INSERT INTO source (key, cursor, target) VALUES ('board-full', NULL, ?)
        ON CONFLICT(key) DO UPDATE SET cursor=NULL, target=excluded.target, last_error=NULL`, startedAt);
    }
    for (;;) {
      if (!pageFits()) return result; // resumes next pass from the saved cursor
      let p: Awaited<ReturnType<typeof page>>;
      try { p = await page(gh, board, after, null); }
      catch (e) {
        // Retrying a saved cursor GitHub stopped accepting would fail every pass, and the pull would never end.
        // The board is a few pages, so a failed page starts the pull over next pass instead.
        if (!(e instanceof QuotaError)) m.run(`UPDATE source SET cursor=NULL, target=NULL WHERE key='board-full'`);
        throw e;
      }
      const at = stamp(Date.now());
      result.changes += store(m, p.good, p.errored, at);
      result.items += p.good.length + p.errored.length;
      result.fieldErrors += p.errored.length;
      if (p.errored.length) m.setMeta('board_full_errors', String(Number(m.meta('board_full_errors') ?? 0) + p.errored.length));
      after = p.next;
      m.run(`UPDATE source SET cursor=?, rows=rows+?, calls=calls+1, last_attempt=? WHERE key='board-full'`,
        after, p.good.length + p.errored.length, at);
      if (!after) break;
    }
    const at = stamp(Date.now());
    const errors = Number(m.meta('board_full_errors') ?? 0);
    m.tx(() => {
      for (const row of m.all<{ item_id: string; repo: string | null; number: number | null }>(
        'SELECT item_id, repo, number FROM project_item WHERE seen_at IS NULL OR seen_at < ?', startedAt)) {
        m.run('DELETE FROM project_item WHERE item_id=?', row.item_id);
        // A deleted row carries no sequence, so the card's thread takes one: a reader waiting on the card sees it leave.
        if (row.repo && row.number) touchThread(m, row.repo, row.number);
        result.removed++;
      }
      m.run(`INSERT INTO source (key, cursor, last_success, caught_up_at, calls, last_error) VALUES ('board', ?, ?, ?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET cursor=excluded.cursor, last_success=excluded.last_success, caught_up_at=excluded.caught_up_at,
          calls=calls+1, last_error=excluded.last_error`,
        at, at, at, errors ? `${errors} items' status unreadable in the full pull; their old status kept` : null);
      m.run(`UPDATE source SET cursor=NULL, target=NULL, last_success=? WHERE key='board-full'`, at);
    });
    result.fullDone = true;
  }
  return result;
}
