import { sourceName } from '../config.js';
import type { Config } from '../config.js';

/**
 * Reader tokens: each reader keeps its own. A token binds the source principal, the store
 * generation and the exact query to a committed sequence, so replaying it returns the same changes
 * and a rebuilt store or a different query is refused instead of answering "no changes".
 */
export interface Token { v: 1; source: string; generation: string; query: string; sequence: number }

export const encodeToken = (config: Config, generation: string, query: string, sequence: number): string =>
  Buffer.from(JSON.stringify({ v: 1, source: sourceName(config), generation, query, sequence })).toString('base64url');

export function decodeToken(config: Config, text: string, generation: string, query: string, current: number): number {
  if (text === 'last') throw new Error('Use an explicit reader token; --since last is unsupported');
  let t: Token;
  try {
    t = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch { throw new Error('Invalid reader token; request a full snapshot'); }
  if (!t || t.v !== 1 || t.source !== sourceName(config) || t.generation !== generation || t.query !== query
    || !Number.isSafeInteger(t.sequence) || t.sequence < 0 || t.sequence > current) {
    throw new Error('Reader token does not match this store or query; request a full snapshot');
  }
  return t.sequence;
}

/** What a comment anchor in a GitHub URL names: a comment on the conversation, a review comment, or a review. */
export type CommentKind = 'issue_comment' | 'review_comment' | 'review';
export interface Target { repo: string; number: number; commentId?: number; commentKind?: CommentKind }

const ANCHORS: Record<string, CommentKind> = {
  'issuecomment-': 'issue_comment', discussion_r: 'review_comment', r: 'review_comment', 'pullrequestreview-': 'review',
};
const URL_FORM = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/([1-9]\d*)(?:\/[^?#]*)?(?:\?[^#]*)?(?:#(.*))?$/i;

export const TARGET_FORMS = '[OWNER/REPO#|REPO#|#]N or a GitHub issue or pull request URL';

/**
 * `N` or `#N` (the configured default repo), `REPO#N` (a repo in the configured org), `OWNER/REPO#N`, or a GitHub URL
 * to an issue or pull request, with any trailing path (`/files`) and query. A URL's anchor can name a comment:
 * `#issuecomment-ID` on the conversation, `#discussion_rID` or `#rID` (the files view) on the diff, and
 * `#pullrequestreview-ID` a review. Any other anchor is ignored.
 */
export function parseTarget(config: Config, text: string | undefined): Target {
  const s = (text ?? '').trim();
  const url = URL_FORM.exec(s);
  if (url) {
    const out: Target = { repo: `${url[1]}/${url[2]}`.toLowerCase(), number: Number(url[3]) };
    const anchor = url[4] ? /^(issuecomment-|discussion_r|r|pullrequestreview-)([1-9]\d*)$/.exec(url[4]) : null;
    if (anchor) { out.commentId = Number(anchor[2]); out.commentKind = ANCHORS[anchor[1]]; }
    return out;
  }
  // A repo needs its `#`; without one the repo pattern would swallow leading digits of a bare number.
  const m = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#)?([1-9]\d*)$/.exec(s);
  if (!m) throw new Error(`Expected ${TARGET_FORMS}`);
  const repo = m[2] ? `${m[1] ?? config.org}/${m[2]}` : config.defaultRepo;
  if (!repo) throw new Error('A bare number needs defaultRepo in config');
  return { repo: repo.toLowerCase(), number: Number(m[3]) };
}

/** A card as `cards` takes it in any shell: a bare number in the default repo, since a word starting with # is a comment in sh. */
export const cardRef = (repo: string, number: number, config: Config) => {
  if (repo === config.defaultRepo?.toLowerCase()) return String(number);
  const [owner, name] = repo.split('/');
  return `${owner === config.org.toLowerCase() ? name : repo}#${number}`;
};
