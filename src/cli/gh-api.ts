import { parseArgs } from 'node:util';
import type { Config } from '../config.js';
import type { Mirror } from '../mirror/store.js';
import { GhRead, type Comment, type Thread } from './gh-data.js';
import type { Answer } from './gh-read.js';
import { invokedName } from './help.js';

interface ReviewComment extends Comment {
  review_id: number; in_reply_to: number | null; path: string; original_commit_id: string;
}
const user = (r: Thread | Comment) => r.author ? { login: r.author, type: r.author_type } : null;

function resource(read: GhRead, t: Thread, pull: boolean, url: string) {
  const common = {
    number: t.number, url, html_url: t.html_url, title: t.title, body: t.body, state: t.state, user: user(t),
    updated_at: t.updated_at, closed_at: t.closed_at, comments: t.comments,
    labels: read.labels(t), assignees: read.assignees(t), milestone: read.milestone(t),
  };
  // The issues feed supplies the issue id even for PRs. It isn't the numeric pull id.
  if (!pull) return {
    ...common, id: t.id, state_reason: t.state_reason, created_at: t.created_at,
    ...(t.is_pr ? { pull_request: { merged_at: t.merged_at, html_url: t.html_url } } : {}),
    ...(t.issue_type ? { type: { name: t.issue_type } } : {}),
  };
  const p = read.detail(t);
  return {
    ...common, node_id: p.node_id, merged: !!t.merged_at, merged_at: t.merged_at, draft: !!p.draft,
    head: { ref: p.head_ref, sha: p.head_sha }, base: { ref: p.base_ref },
  };
}

function reviewComments(read: GhRead, t: Thread) {
  read.need('review_comments');
  // Reconciliation only covers the conversation. An old diff needs its own history.
  const start = read.m.meta('head_start:review_comments:' + read.repo);
  if (!start || t.created_at < start) read.need('review_comments-backfill');
  return read.m.all<ReviewComment>('SELECT * FROM review_comment WHERE repo=? AND number=? AND deleted=0 ORDER BY id',
    read.repo, t.number);
}
function restComment(c: Comment | ReviewComment, root: string, url: string) {
  const common = {
    id: c.id, user: user(c), body: c.body, created_at: c.created_at, updated_at: c.updated_at, html_url: c.html_url,
    url: root + '/comments/' + c.id,
  };
  if (!('review_id' in c)) return { ...common, issue_url: url };
  // GitHub can remap commit_id without advancing updated_at, so even a caught-up feed can hold
  // the previous commit. Only the original is stable. Ingest also coalesces line and original_line.
  return { ...common, pull_request_url: url, pull_request_review_id: c.review_id, path: c.path,
    original_commit_id: c.original_commit_id,
    ...(c.in_reply_to === null ? {} : { in_reply_to_id: c.in_reply_to }) };
}

export function api(config: Config, m: Mirror, args: string[]): Answer {
  const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
    method: { type: 'string', short: 'X' }, paginate: { type: 'boolean' }, slurp: { type: 'boolean' },
    jq: { type: 'string', short: 'q' },
  } });
  const { paginate, slurp, jq } = values;
  if ((values.method ?? 'GET').toUpperCase() !== 'GET') throw new Error('only GET is mirrored');
  if (slurp && (!paginate || jq !== undefined)) throw new Error('--slurp requires --paginate and cannot be used with --jq');
  const match = /^(?:https:\/\/api\.github\.com\/|\/)?repos\/([\w.-]+\/[\w.-]+)\/(issues|pulls)\/([1-9]\d*)(\/comments)?\/?(?:\?([^#]*))?$/i.exec(positionals[0]);
  if (positionals.length !== 1 || !match) {
    const id = /\/(?:issues|pulls)\/comments\/(\d+)(?:\?|$)/.exec(positionals[0])?.[1];
    throw new Error('REST endpoint not mirrored' + (id ? `. For the comment body use ${invokedName()} comment ${id}` : ''));
  }
  const [, repo, kind, number, comments, query] = match;
  const params = new URLSearchParams(query);
  for (const [key, value] of params) {
    if (!comments || !['page', 'per_page'].includes(key) || params.getAll(key).length !== 1 ||
      !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(+value)) throw new Error(`unsupported query parameter: ${key}`);
  }
  const read = new GhRead(m, config, repo.toLowerCase());
  const pull = kind.toLowerCase() === 'pulls';
  const t = read.thread(+number, pull);
  const root = `https://api.github.com/repos/${read.repo}/${kind.toLowerCase()}`;
  const url = root + '/' + t.number;
  if (!comments) {
    const data = resource(read, t, pull, url);
    return { read, data: slurp ? [data] : data, jq, fields: Object.keys(data) };
  }

  // gh requests 100 per page with --paginate, unless the endpoint specified another size.
  const size = Number(params.get('per_page') ?? (paginate ? 100 : 30));
  if (size > 100) throw new Error('per_page exceeds 100');
  const start = (Number(params.get('page') ?? 1) - 1) * size;
  const rows = pull ? reviewComments(read, t) : read.comments(t);
  const data = rows.slice(start, paginate ? undefined : start + size).map(c => restComment(c, root, url));
  const fields = ['id', 'user', 'body', 'created_at', 'updated_at', 'html_url', 'url', ...(pull
    ? ['pull_request_url', 'pull_request_review_id', 'path', 'original_commit_id', 'in_reply_to_id']
    : ['issue_url'])];
  if (!slurp && jq === undefined) return { read, data, fields };
  const pages = [];
  for (let i = 0; i < data.length || i === 0; i += size) pages.push(data.slice(i, i + size));
  return { read, data: pages, jq, fields, pages };
}
