import { readToken } from '../token.js';
import type { TokenSource } from '../config.js';

export class GitHubError extends Error {
  constructor(message: string, readonly status: number | null = null, readonly retryAt: string | null = null) { super(message); }
}
/** The pass must stop: the quota floor was reached or GitHub asked us to back off. */
export class QuotaError extends GitHubError {
  /** Which quota is below its floor; null when GitHub asked us to back off, which stops every request. */
  constructor(
    message: string, status: number | null = null, retryAt: string | null = null, readonly floor: 'REST' | 'GraphQL' | null = null,
  ) { super(message, status, retryAt); }
}

const aMinuteFromNow = () => new Date(Date.now() + 60_000).toISOString();
/**
 * Longest one request may wait. GitHub ends any API request it takes over 10 s to process, so a request still open at
 * 20 s has stalled. Without this a stalled connection held its pass until the pass deadline (100 of 1,095 scheduled
 * passes, 15 to 17 Dec 2026), because fetch itself waits minutes for an answer.
 */
export const REQUEST_TIMEOUT_MS = 20_000;

export interface Limit { remaining: number | null; resetAt: number | null }
export interface GetResult { status: number; data: any; etag: string | null; link: string | null }
export interface ClientOptions {
  token: TokenSource | (() => string);
  reader: string;
  floor: number;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  base?: string;
  requestTimeoutMs?: number;
}

/**
 * Read-only GitHub access: GET and GraphQL queries, nothing else.
 * Every pass confirms the principal before it reads, stops below the quota floor,
 * and obeys Retry-After. Error text never carries the credential.
 */
export class GitHub {
  calls = 0;
  bytes = 0;
  readonly rest: Limit = { remaining: null, resetAt: null };
  readonly graphqlLimit: Limit = { remaining: null, resetAt: null };
  private token: string | undefined;
  private verified = false;
  private readonly request: typeof globalThis.fetch;
  private readonly base: string;
  constructor(private readonly options: ClientOptions) {
    this.request = options.fetch ?? globalThis.fetch;
    this.base = options.base ?? 'https://api.github.com';
  }
  private credential(): string {
    if (!this.token) this.token = typeof this.options.token === 'function' ? this.options.token() : readToken(this.options.token);
    return this.token;
  }
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.credential()}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gh-docket', ...extra,
    };
  }
  private track(limit: Limit, response: Response): void {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const reset = response.headers.get('x-ratelimit-reset');
    if (remaining !== null && /^\d+$/.test(remaining)) limit.remaining = Number(remaining);
    if (reset !== null && /^\d+$/.test(reset)) limit.resetAt = Number(reset) * 1000;
  }
  private floorCheck(limit: Limit, name: string): void {
    if (limit.remaining !== null && limit.remaining < this.options.floor && limit.resetAt && limit.resetAt > Date.now()) {
      throw new QuotaError(`${name} quota ${limit.remaining} is below the floor ${this.options.floor}`,
        null, new Date(limit.resetAt).toISOString(), name === 'GraphQL' ? 'GraphQL' : 'REST');
    }
  }
  private backoff(response: Response, limit: Limit): string | null {
    const retry = response.headers.get('retry-after');
    if (retry) {
      const at = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
      return new Date(Number.isFinite(at) ? Math.max(Date.now() + 1000, at) : Date.now() + 60_000).toISOString();
    }
    const noneLeft = () => limit.remaining === 0 || response.headers.get('x-ratelimit-remaining') === '0';
    if (response.status === 429 || (response.status === 403 && noneLeft())) {
      return new Date(limit.resetAt && limit.resetAt > Date.now() ? limit.resetAt : Date.now() + 60_000).toISOString();
    }
    return null;
  }
  /**
   * A secondary rate limit: a 403 or 429 whose message says so, with quota left and maybe no Retry-After.
   * GitHub asks for at least a minute's wait; reading on would mark repos unreadable and dig in deeper.
   */
  private static secondary(status: number, body: unknown): boolean {
    const message = typeof body === 'string' ? body : (body as { message?: unknown } | null)?.message;
    return (status === 403 || status === 429) && typeof message === 'string' && /secondary rate limit|abuse detection/i.test(message);
  }
  private async send(url: string, init: RequestInit): Promise<Response> {
    this.calls++;
    const ms = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(ms);
    const signal = this.options.signal ? AbortSignal.any([this.options.signal, timeout]) : timeout;
    try { return await this.request(url, { ...init, signal, redirect: 'follow' }); }
    catch {
      if (this.options.signal?.aborted) throw new GitHubError('Deadline reached');
      throw new GitHubError(timeout.aborted ? `GitHub didn't answer ${new URL(url).pathname} within ${ms / 1000} s` : 'GitHub transport failed');
    }
  }
  private async body(response: Response): Promise<any> {
    let text: string;
    // The request's signal also covers the body, so a stall mid-answer ends here.
    try { text = await response.text(); }
    catch { throw new GitHubError(this.options.signal?.aborted ? 'Deadline reached' : 'GitHub stopped partway through an answer'); }
    this.bytes += text.length;
    try { return JSON.parse(text); } catch { throw new GitHubError(`Invalid JSON from GitHub (HTTP ${response.status})`, response.status); }
  }

  /** Learn both quotas without spending either (rate_limit is free). */
  async limits(): Promise<void> {
    const response = await this.send(`${this.base}/rate_limit`, { headers: this.headers() });
    if (!response.ok) { await response.body?.cancel(); throw new GitHubError(`rate_limit HTTP ${response.status}`, response.status); }
    const data = await this.body(response);
    this.calls--; // not counted against any quota
    for (const [key, limit] of [['core', this.rest], ['graphql', this.graphqlLimit]] as const) {
      const r = data?.resources?.[key];
      if (r) { limit.remaining = r.remaining; limit.resetAt = r.reset * 1000; }
    }
  }

  /** Confirm the token is the configured reader before any read is used. */
  async verify(): Promise<void> {
    if (this.verified) return;
    const r = await this.get('user');
    if (r.status !== 200 || r.data?.login !== this.options.reader) {
      throw new GitHubError(`Reader principal is not ${this.options.reader}; nothing read`, r.status);
    }
    this.verified = true;
  }

  async get(path: string, options: { etag?: string | null } = {}): Promise<GetResult> {
    this.floorCheck(this.rest, 'REST');
    const url = path.startsWith('http') ? path : `${this.base}/${path}`;
    const response = await this.send(url, { method: 'GET', headers: this.headers(options.etag ? { 'If-None-Match': options.etag } : {}) });
    this.track(this.rest, response);
    if (response.status === 304) return { status: 304, data: null, etag: options.etag ?? null, link: response.headers.get('link') };
    if (response.status === 401) { await response.body?.cancel(); throw new GitHubError('GitHub rejected the credential (401)', 401); }
    const retryAt = this.backoff(response, this.rest);
    if (retryAt) {
      await response.body?.cancel();
      throw new QuotaError(`GitHub asked us to back off (HTTP ${response.status})`, response.status, retryAt);
    }
    if ([404, 410, 403, 422, 451].includes(response.status)) {
      const data = await this.body(response).catch(() => null);
      if (GitHub.secondary(response.status, data)) {
        throw new QuotaError('GitHub secondary rate limit (HTTP 403)', response.status, aMinuteFromNow());
      }
      return { status: response.status, data, etag: null, link: null };
    }
    if (!response.ok) { await response.body?.cancel(); throw new GitHubError(`GitHub HTTP ${response.status}`, response.status); }
    const data = await this.body(response);
    return { status: response.status, data, etag: response.headers.get('etag'), link: response.headers.get('link') };
  }

  /** A GraphQL query. Partial data is returned with its errors; the caller decides per field. */
  async graphql(query: string, variables: Record<string, unknown> = {}): Promise<{ data: any; errors: any[] }> {
    const mutation = /^\s*mutation\b/i.test(query) || /\bmutation\s*[({]/i.test(query.replace(/#[^\n]*/g, ''));
    if (mutation) throw new GitHubError('gh-docket never sends mutations');
    this.floorCheck(this.graphqlLimit, 'GraphQL');
    const response = await this.send(`${this.base}/graphql`, {
      method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ query, variables }),
    });
    this.track(this.graphqlLimit, response);
    if (response.status === 401) { await response.body?.cancel(); throw new GitHubError('GitHub rejected the credential (401)', 401); }
    const retryAt = this.backoff(response, this.graphqlLimit);
    if (retryAt) {
      await response.body?.cancel();
      // GraphQL's own quota ran out (no Retry-After, none remaining): stop GraphQL work only, as at the floor, so the
      // REST feeds and probes keep running. A Retry-After or a 429 is a backoff for every request.
      if (!response.headers.get('retry-after') && response.status === 403) {
        throw new QuotaError('GraphQL quota exhausted', null, retryAt, 'GraphQL');
      }
      throw new QuotaError(`GitHub asked us to back off (GraphQL HTTP ${response.status})`, response.status, retryAt);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      if (GitHub.secondary(response.status, text)) {
        throw new QuotaError('GitHub secondary rate limit (GraphQL)', response.status, aMinuteFromNow());
      }
      throw new GitHubError(`GitHub GraphQL HTTP ${response.status}`, response.status);
    }
    const body = await this.body(response);
    const errors: any[] = body.errors ?? [];
    // GraphQL's quota is spent: a GraphQL-only stop, like the floor, not a backoff that would stop REST too.
    if (errors.some(e => e.type === 'RATE_LIMITED')) {
      const resetAt = new Date(this.graphqlLimit.resetAt ?? Date.now() + 60_000).toISOString();
      throw new QuotaError('GraphQL rate limited', null, resetAt, 'GraphQL');
    }
    if (!body.data && errors.length) throw new GitHubError(`GraphQL error: ${String(errors[0]?.message ?? 'unknown').slice(0, 200)}`);
    return { data: body.data, errors };
  }
}
