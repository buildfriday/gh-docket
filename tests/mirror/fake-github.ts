import { createHash } from 'node:crypto';

/** A synthetic GitHub for collector tests: list endpoints sorted by updated, `since` filtering, ETags. */
export interface FakeRow {
  id: number; number: number; updated_at: string; title?: string; body?: string; issue_url?: string; state?: 'open' | 'closed';
  /**
   * When the issue list last indexed this row: what `sort=updated` orders by and `since` filters on. GitHub's list
   * can lag the issue itself, so this trails updated_at until the index catches up. Defaults to updated_at.
   */
  indexed_at?: string;
  assignees?: string[];
  /** Set for a PR: the REST issue's pull_request field. */
  pr?: { merged_at: string | null };
  closed_at?: string | null;
  milestone?: { number: number; title: string } | null;
  /** The org's issue type, by name. */
  type?: string | null;
}

/** One issue event, as the repo issue-events list gives it. */
export interface FakeEvent { id: number; event: string; number: number; actor?: string; assignee?: string; created_at: string }

export interface FakeOptions {
  issues?: FakeRow[];
  /** The repo's issue events. Listed newest first (by id), as observed; GitHub documents no order. */
  events?: FakeEvent[];
  /** Whether `since` includes rows at exactly that second. GitHub's behaviour is not documented either way. */
  inclusive?: boolean;
  remaining?: number;
  /** GraphQL quota, when it differs from REST. */
  graphqlRemaining?: number;
  /** Called before each list response, with the request count so far; may edit rows. */
  beforeList?: (count: number, rows: FakeRow[]) => void;
  /** Answers a request itself when it returns a response (after rate_limit and user). */
  override?: (url: URL, init?: RequestInit) => Response | undefined;
}

export function fakeGitHub(options: FakeOptions) {
  const rows = options.issues ?? [];
  const events = options.events ?? [];
  const calls: string[] = [];
  let lists = 0;
  // A digest of the whole body: the tail of its base64 is the same for any two pages ending in alike rows.
  const etagOf = (data: unknown) => `"${createHash('sha1').update(JSON.stringify(data)).digest('hex')}"`;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const headers = { 'x-ratelimit-remaining': String(options.remaining ?? 4999), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
    if (url.pathname === '/rate_limit') {
      const r = { remaining: options.remaining ?? 4999, reset: Math.floor(Date.now() / 1000) + 3600 };
      return Response.json({ resources: { core: r, graphql: { ...r, remaining: options.graphqlRemaining ?? r.remaining } } });
    }
    if (url.pathname === '/user') return Response.json({ login: 'reader-bot' }, { headers });
    const answer = options.override?.(url, init);
    if (answer) return answer;
    if (/\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
      options.beforeList?.(++lists, rows);
      const since = url.searchParams.get('since') ?? '';
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const open = url.searchParams.get('state') === 'open';
      // `milestone=*` lists threads with any milestone.
      const anyMilestone = url.searchParams.get('milestone') === '*';
      const key = (r: FakeRow) => r.indexed_at ?? r.updated_at;
      const sorted = rows.filter(r => (options.inclusive === false ? key(r) > since : key(r) >= since) && (!open || (r.state ?? 'open') === 'open')
        && (!anyMilestone || !!r.milestone))
        .sort((a, b) => key(a).localeCompare(key(b)) || a.id - b.id);
      if (url.searchParams.get('direction') === 'desc') sorted.reverse();
      const body = sorted.slice((page - 1) * per, page * per).map(r => issue(r));
      const etag = etagOf(body);
      if ((init?.headers as Record<string, string> | undefined)?.['If-None-Match'] === etag) return new Response(null, { status: 304, headers });
      return Response.json(body, { headers: { ...headers, etag } });
    }
    const one = /\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(url.pathname);
    if (one) {
      const row = rows.find(r => r.number === Number(one[1]));
      if (row) return Response.json(issue(row), { headers: { ...headers, etag: etagOf(issue(row)) } });
    }
    if (/\/repos\/[^/]+\/[^/]+\/issues\/events$/.test(url.pathname)) {
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const body = [...events].sort((a, b) => b.id - a.id).slice((page - 1) * per, page * per).map(e => ({
        id: e.id, node_id: `IE_${e.id}`, event: e.event, created_at: e.created_at, actor: e.actor ? { login: e.actor } : null,
        ...(e.assignee ? { assignee: { login: e.assignee }, assigner: e.actor ? { login: e.actor } : null } : {}),
        issue: issue({ id: 100 + e.number, number: e.number, updated_at: e.created_at }),
      }));
      const etag = etagOf(body);
      if ((init?.headers as Record<string, string> | undefined)?.['If-None-Match'] === etag) return new Response(null, { status: 304, headers });
      return Response.json(body, { headers: { ...headers, etag } });
    }
    if (/\/issues\/comments$|\/pulls\/comments$/.test(url.pathname)) return Response.json([], { headers });
    return new Response('{"message":"Not Found"}', { status: 404, headers });
  }) as typeof globalThis.fetch;
  return { fetch, calls, rows, events };
}

export function issue(r: FakeRow) {
  return { id: r.id, number: r.number, title: r.title ?? `Thread ${r.number}`, body: r.body ?? '', state: r.state ?? 'open', html_url: `https://github.com/acme/widgets/issues/${r.number}`,
    repository_url: 'https://api.github.com/repos/acme/widgets', created_at: '2026-01-01T00:00:00Z', updated_at: r.updated_at, closed_at: r.closed_at ?? null,
    user: { login: 'someone', type: 'User' }, assignees: (r.assignees ?? []).map(login => ({ login })), labels: [], comments: 0,
    milestone: r.milestone ? { number: r.milestone.number, title: r.milestone.title, state: 'open' } : null,
    type: r.type ? { id: 1, name: r.type } : null,
    ...(r.pr ? { pull_request: { merged_at: r.pr.merged_at } } : {}) };
}

export const at = (base: string, seconds: number) => new Date(Date.parse(base) + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
