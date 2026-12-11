import { readToken } from '../token.js';
import type { TokenSource } from '../config.js';
import { GitHubError, QuotaError } from '../mirror/github.js';

/** The request went out and no answer says whether it landed: look before sending it again. */
export class WriteUncertain extends Error {}
/** The token belongs to another account than the writer the call named: nothing was sent. */
export class WrongAccount extends Error {}

export interface WriterOptions {
  token: TokenSource | (() => string);
  /** The login the call names; every write refuses unless the token's /user says the same. */
  login: string;
  fetch?: typeof globalThis.fetch;
  base?: string;
}
export interface Answer { status: number; data: any; link: string | null }

/**
 * GitHub access for the write verbs, with the writer's token. Its own class, so the read client keeps refusing every
 * mutation. Before anything else it checks /user against the writer the call named. It honors Retry-After and the
 * secondary limit by stopping, and it never repeats a write: a write whose answer is lost is WriteUncertain.
 * Error text never carries the credential.
 */
export class GitHubWriter {
  calls = 0;
  private token: string | undefined;
  private verified = false;
  private readonly request: typeof globalThis.fetch;
  private readonly base: string;
  constructor(private readonly options: WriterOptions) {
    this.request = options.fetch ?? globalThis.fetch;
    this.base = options.base ?? 'https://api.github.com';
  }
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    if (!this.token) this.token = typeof this.options.token === 'function' ? this.options.token() : readToken(this.options.token);
    return {
      Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gh-docket', ...extra,
    };
  }
  /** Stop on a back-off: a Retry-After, a 429, an exhausted quota or a secondary limit. Nothing is retried. */
  private static backoff(response: Response, data: unknown): QuotaError | null {
    const retry = response.headers.get('retry-after');
    const message = (data as { message?: unknown } | null)?.message;
    const secondary = typeof message === 'string' && /secondary rate limit|abuse detection/i.test(message);
    const exhausted = response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
    if (!retry && response.status !== 429 && !secondary && !exhausted) return null;
    const at = retry ? (/^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry)) : Date.now() + 60_000;
    return new QuotaError(`GitHub asked us to back off (HTTP ${response.status})`, response.status,
      new Date(Number.isFinite(at) ? at : Date.now() + 60_000).toISOString());
  }
  private static async parse(response: Response): Promise<any> {
    const text = await response.text().catch(() => '');
    try { return text ? JSON.parse(text) : null; } catch { return undefined; }
  }

  /** The token's login must be the writer the call named; the actual login, when it isn't. */
  async verify(): Promise<void> {
    if (this.verified) return;
    const r = await this.get('user');
    const login = r.status === 200 ? String(r.data?.login ?? '') : '';
    if (login.toLowerCase() !== this.options.login.toLowerCase()) {
      throw new WrongAccount(login ? `the writer token for ${this.options.login} is ${login}'s; nothing sent`
        : `the writer token for ${this.options.login} was refused (HTTP ${r.status}); nothing sent`);
    }
    this.verified = true;
  }

  async get(path: string): Promise<Answer> {
    const url = path.startsWith('http') ? path : `${this.base}/${path}`;
    this.calls++;
    let response: Response;
    try { response = await this.request(url, { method: 'GET', headers: this.headers(), redirect: 'follow' }); }
    catch { throw new GitHubError('GitHub transport failed'); }
    const data = await GitHubWriter.parse(response);
    const stop = GitHubWriter.backoff(response, data);
    if (stop) throw stop;
    if (response.status === 401) throw new GitHubError('GitHub rejected the writer credential (401)', 401);
    if (response.status >= 500) throw new GitHubError(`GitHub HTTP ${response.status}`, response.status);
    return { status: response.status, data: data ?? null, link: response.headers.get('link') };
  }

  /**
   * One write, sent once. A 2xx with a readable answer comes back as is, and so does a 4xx (GitHub refused; nothing was
   * written). A failed transport, a 5xx or an unreadable 2xx means the write may have landed: WriteUncertain.
   */
  async send(method: 'POST', path: string, body: unknown): Promise<Answer> {
    if (!this.verified) throw new WrongAccount('the writer was not checked against /user; nothing sent');
    const url = `${this.base}/${path}`;
    this.calls++;
    let response: Response;
    try {
      response = await this.request(url, {
        method, headers: this.headers({ 'Content-Type': 'application/json; charset=utf-8' }), body: JSON.stringify(body), redirect: 'error',
      });
    } catch { throw new WriteUncertain('the request went out and no answer came back'); }
    const data = await GitHubWriter.parse(response);
    if (response.status >= 500) throw new WriteUncertain(`GitHub answered HTTP ${response.status}`);
    if (response.ok && (!Number.isSafeInteger(data?.id) || data.id <= 0))
      throw new WriteUncertain(`GitHub answered HTTP ${response.status} without a valid object id`);
    const stop = GitHubWriter.backoff(response, data);
    if (stop) throw stop;
    if (response.status === 401) throw new GitHubError('GitHub rejected the writer credential (401)', 401);
    return { status: response.status, data, link: response.headers.get('link') };
  }
}
