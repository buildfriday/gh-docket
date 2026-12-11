/**
 * A synthetic GitHub that holds comments, review comments, reviews and reactions, and takes the write calls the write
 * verbs make: a conversation comment, a reply in a review thread, and a reaction on a comment, a review comment or an
 * issue. It tells tokens apart by their Authorization header, so the reader and each writer see what GitHub would show
 * them, and it can lose a write's answer, before or after the write lands, or fail the reads that follow.
 */
export interface FakeComment {
  id: number; repo: string; number: number; user: string; body: string; created_at: string; updated_at?: string;
  /** Set for a review comment. */
  review?: { in_reply_to_id?: number | null };
}
export interface FakeReaction { id: number; user: string; content: string; created_at: string }

export interface WriteFakeOptions {
  /** Token value to the login its /user returns. */
  tokens: Record<string, string>;
  threads?: Array<{ repo: string; number: number; title: string }>;
  comments?: FakeComment[];
  reviews?: Array<{ id: number; repo: string; number: number; user: string }>;
  /** Repos the reader's token can't see: every GET there answers 404 to it. */
  hiddenFromReader?: string[];
  readerLogin?: string;
  /** Comments a list returns per page, to exercise paging. */
  perPage?: number;
}

export function writeFake(o: WriteFakeOptions) {
  const comments = [...(o.comments ?? [])];
  const reactions = new Map<string, FakeReaction[]>();
  const calls: Array<{ method: string; path: string; as: string | null }> = [];
  let nextId = 900_000;
  const state = {
    /** The next write is lost: its answer 'after' it lands, its request 'before', or a 502 after it lands. */
    drop: null as null | 'after' | 'before' | 'error-after',
    /** Reads of one comment or one reaction list that fail with a 500, after the next write. */
    failReads: 0,
    /** One page of every list read answers this instead of its rows: an error, or a body that isn't a list. */
    brokenPage: null as null | { page: number; status: number; body: unknown },
  };
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const html = (c: FakeComment) => c.review
    ? `https://github.com/${c.repo}/pull/${c.number}#discussion_r${c.id}`
    : `https://github.com/${c.repo}/issues/${c.number}#issuecomment-${c.id}`;
  const rest = (c: FakeComment) => ({
    id: c.id, body: c.body, user: { login: c.user, type: 'User' }, created_at: c.created_at, updated_at: c.updated_at ?? c.created_at,
    html_url: html(c),
    ...(c.review ? { pull_request_url: `https://api.github.com/repos/${c.repo}/pulls/${c.number}`, in_reply_to_id: c.review.in_reply_to_id ?? undefined,
      path: 'src/a.ts', line: 3, pull_request_review_id: 1 } : { issue_url: `https://api.github.com/repos/${c.repo}/issues/${c.number}` }),
  });
  const reactionsOf = (key: string) => reactions.get(key) ?? reactions.set(key, []).get(key)!;
  const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
    Response.json(data, { status, headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600), ...extra } });
  const notFound = () => json({ message: 'Not Found' }, 404);
  const page = (url: URL, rows: unknown[]) => {
    const per = Math.min(o.perPage ?? 100, Number(url.searchParams.get('per_page') ?? 30));
    const n = Number(url.searchParams.get('page') ?? 1);
    if (state.brokenPage?.page === n) return json(state.brokenPage.body, state.brokenPage.status);
    const last = Math.max(1, Math.ceil(rows.length / per));
    const link: Record<string, string> = last > 1 ? { link: `<${url.origin}${url.pathname}?per_page=${per}&page=${last}>; rel="last"` } : {};
    return json(rows.slice((n - 1) * per, n * per), 200, link);
  };

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const token = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace(/^Bearer /, '');
    const as = o.tokens[token] ?? null;
    calls.push({ method, path: url.pathname + url.search, as });
    if (!as) return json({ message: 'Bad credentials' }, 401);
    if (url.pathname === '/user') return json({ login: as });
    const repoOf = /^\/repos\/([^/]+\/[^/]+)\//.exec(url.pathname)?.[1] ?? '';
    const isReader = as === (o.readerLogin ?? 'reader-bot');
    if (isReader && (o.hiddenFromReader ?? []).includes(repoOf)) return notFound();
    const p = url.pathname.replace(`/repos/${repoOf}`, '');
    let m: RegExpExecArray | null;

    if (method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const lost = state.drop;
      state.drop = null;
      if (lost === 'before') throw new TypeError('fetch failed');
      let answer: Response;
      if ((m = /^\/issues\/(\d+)\/comments$/.exec(p))) {
        const c: FakeComment = { id: ++nextId, repo: repoOf, number: Number(m[1]), user: as, body: body.body, created_at: now() };
        comments.push(c);
        answer = json(rest(c), 201);
      } else if ((m = /^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(p))) {
        const root = comments.find(c => c.id === Number(m![2]) && c.review);
        if (!root || root.review!.in_reply_to_id) return json({ message: 'Validation Failed' }, 422);
        const c: FakeComment = { id: ++nextId, repo: repoOf, number: Number(m[1]), user: as, body: body.body, created_at: now(), review: { in_reply_to_id: root.id } };
        comments.push(c);
        answer = json(rest(c), 201);
      } else if ((m = /^\/(issues|pulls)\/comments\/(\d+)\/reactions$|^\/issues\/(\d+)\/reactions$/.exec(p))) {
        const key = m[3] ? `issue:${repoOf}#${m[3]}` : `${m[1]}:${m[2]}`;
        const list = reactionsOf(key);
        const prev = list.find(r => r.user === as && r.content === body.content);
        if (prev) answer = json({ ...prev, user: { login: prev.user } }, 200);
        else {
          const r = { id: ++nextId, user: as, content: body.content, created_at: now() };
          list.push(r);
          answer = json({ ...r, user: { login: r.user } }, 201);
        }
      } else return notFound();
      if (lost === 'after') throw new TypeError('fetch failed');
      if (lost === 'error-after') return json({ message: 'Bad Gateway' }, 502);
      return answer;
    }

    const failing = () => {
      if (state.failReads <= 0) return null;
      state.failReads--;
      return json({ message: 'Server Error' }, 500);
    };
    if ((m = /^\/issues\/(\d+)$/.exec(p))) {
      const t = (o.threads ?? []).find(x => x.repo === repoOf && x.number === Number(m![1]));
      return t ? json({ number: t.number, title: t.title, state: 'open' }) : notFound();
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(p))) return page(url, comments.filter(c => !c.review && c.repo === repoOf && c.number === Number(m![1])).map(rest));
    if ((m = /^\/pulls\/(\d+)\/comments$/.exec(p))) return page(url, comments.filter(c => c.review && c.repo === repoOf && c.number === Number(m![1])).map(rest));
    if ((m = /^\/(issues|pulls)\/comments\/(\d+)$/.exec(p))) {
      const c = comments.find(x => x.id === Number(m![2]) && !!x.review === (m![1] === 'pulls') && x.repo === repoOf);
      return failing() ?? (c ? json(rest(c)) : notFound());
    }
    if ((m = /^\/pulls\/(\d+)\/reviews\/(\d+)$/.exec(p))) {
      const r = (o.reviews ?? []).find(x => x.id === Number(m![2]) && x.repo === repoOf);
      return r ? json({ id: r.id, user: { login: r.user }, pull_request_url: `https://api.github.com/repos/${r.repo}/pulls/${r.number}`, html_url: `https://github.com/${r.repo}/pull/${r.number}#pullrequestreview-${r.id}` }) : notFound();
    }
    if ((m = /^\/(issues|pulls)\/comments\/(\d+)\/reactions$|^\/issues\/(\d+)\/reactions$/.exec(p))) {
      const key = m[3] ? `issue:${repoOf}#${m[3]}` : `${m[1]}:${m[2]}`;
      return failing() ?? page(url, reactionsOf(key).map(r => ({ ...r, user: { login: r.user } })));
    }
    return notFound();
  }) as typeof globalThis.fetch;

  return { fetch, calls, comments, reactions, state, writes: () => calls.filter(c => c.method === 'POST').length };
}
