/** A synthetic GitHub for collector tests: list endpoints sorted by updated, `since` filtering, ETags. */
export interface FakeRow { id: number; number: number; updated_at: string; title?: string; body?: string; issue_url?: string; state?: 'open' | 'closed' }

export interface FakeOptions {
  issues?: FakeRow[];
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
  const calls: string[] = [];
  let lists = 0;
  const etagOf = (data: unknown) => `"${Buffer.from(JSON.stringify(data)).toString('base64').slice(-24)}"`;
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
      const sorted = rows.filter(r => (options.inclusive === false ? r.updated_at > since : r.updated_at >= since) && (!open || (r.state ?? 'open') === 'open'))
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id - b.id);
      const body = sorted.slice((page - 1) * per, page * per).map(r => issue(r));
      const etag = etagOf(body);
      if ((init?.headers as Record<string, string> | undefined)?.['If-None-Match'] === etag) return new Response(null, { status: 304, headers });
      return Response.json(body, { headers: { ...headers, etag } });
    }
    if (/\/issues\/comments$|\/pulls\/comments$/.test(url.pathname)) return Response.json([], { headers });
    return new Response('{"message":"Not Found"}', { status: 404, headers });
  }) as typeof globalThis.fetch;
  return { fetch, calls, rows };
}

export function issue(r: FakeRow) {
  return { id: r.id, number: r.number, title: r.title ?? `Thread ${r.number}`, body: r.body ?? '', state: r.state ?? 'open', html_url: `https://github.com/acme/widgets/issues/${r.number}`,
    created_at: '2026-01-01T00:00:00Z', updated_at: r.updated_at, user: { login: 'someone', type: 'User' }, assignees: [], labels: [], comments: 0 };
}

export const at = (base: string, seconds: number) => new Date(Date.parse(base) + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
