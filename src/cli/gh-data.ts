import type { Config } from '../config.js';
import type { Mirror } from '../mirror/store.js';
import { excludedRepos } from '../mirror/ingest.js';
import { sourceHealth, problemLines } from '../mirror/health.js';
import { commentsComplete } from './issue.js';

export interface Thread {
  repo: string; number: number; id: number; is_pr: number; state: string; state_reason: string | null;
  title: string; body: string | null; author: string | null; author_type: string | null; html_url: string;
  created_at: string; updated_at: string; closed_at: string | null; merged_at: string | null;
  comments: number; reconciled_at: string | null; milestone_number: number | null; milestone_title: string | null;
  issue_type: string | null;
}
export interface Pull {
  node_id: string; head_ref: string; head_sha: string; base_ref: string; draft: number; state: string;
  review_decision: string | null; reviews_total: number; detail_at: string; detail_error: string | null; updated_at: string;
}
export interface Comment {
  id: number; author: string | null; author_type: string | null; body: string; created_at: string;
  updated_at: string; html_url: string;
}
interface Review {
  node_id: string; author: string | null; state: string; body: string; submitted_at: string;
  commit_oid: string | null;
}

/** Track the dependencies of this projection only. A stale board doesn't affect --json title. */
export class Coverage {
  readonly keys = new Set<string>();
  readonly problems: string[] = [];
  constructor(readonly m: Mirror, readonly config: Config) {}
  list(repo: string, state: string) {
    this.keys.add('issues:' + repo);
    if (state === 'open' || state === 'all') this.keys.add('open:' + repo);
    if (state !== 'open') this.keys.add('issues-backfill:' + repo);
  }
  health() {
    const sources = [...this.keys].map(key => sourceHealth(this.m, key, this.config.freshnessMs));
    const ages = sources.flatMap(s => s.ageMs === null ? [] : [s.ageMs]);
    return { ageMs: ages.length ? Math.max(...ages) : null, problems: [...this.problems, ...problemLines(sources)] };
  }
}

export class GhRead extends Coverage {
  constructor(m: Mirror, config: Config, readonly repo: string) {
    super(m, config);
    const row = m.get<{ readable: number }>('SELECT readable FROM repo WHERE name=? AND seen_at IS NOT NULL', repo);
    if (!row?.readable || excludedRepos(config).has(repo)) this.problems.push(`repo:${repo} isn't mirrored or readable`);
    this.need('issues');
  }
  need(...feeds: string[]) {
    for (const feed of feeds) this.keys.add(feed + ':' + this.repo);
  }
  thread(number: number, pr: boolean) {
    const t = this.m.get<Thread>('SELECT * FROM thread WHERE repo=? AND number=?', this.repo, number);
    if (!t) throw new Error(`${this.repo}#${number} isn't in the mirror`);
    if (pr && !t.is_pr) throw new Error(`${this.repo}#${number} isn't a PR`);
    return t;
  }
  detail(t: Thread, p = this.m.get<Pull>('SELECT * FROM pull WHERE repo=? AND number=?', this.repo, t.number)) {
    if (t.state === 'open') this.need('scan', 'detail');
    if (!p?.detail_at || !p.state) throw new Error(`missing PR detail for #${t.number}`);
    if (p.detail_error || p.state !== state(t) || p.updated_at < t.updated_at)
      this.problems.push(`failed or outdated PR detail for #${t.number}`);
    return p;
  }
  comments(t: Thread) {
    this.need('comments');
    const rows = this.m.all<Comment>('SELECT * FROM comment WHERE repo=? AND number=? AND deleted=0 ORDER BY id', this.repo, t.number);
    if (!commentsComplete(this.m, this.repo, t)) this.need('comments-backfill');
    if (t.comments !== rows.length) this.problems.push(`#${t.number} has ${rows.length} of ${t.comments} expected comments`);
    return rows;
  }
  labels(t: Thread) {
    return this.m.all<{ name: string }>('SELECT name FROM thread_label WHERE repo=? AND number=? ORDER BY name', this.repo, t.number);
  }
  assignees(t: Thread) {
    return this.m.all<{ login: string }>('SELECT login FROM thread_assignee WHERE repo=? AND number=? ORDER BY login', this.repo, t.number);
  }
  milestone(t: Thread) {
    if (t.milestone_number !== null) return { number: t.milestone_number, title: t.milestone_title };
    this.need('milestones');
    return null;
  }
  issueType(t: Thread) {
    if (t.issue_type) return { name: t.issue_type };
    // Schema 6 seeded open threads again. An old closed row may never have been read since migration.
    if (!t.reconciled_at && !t.is_pr) {
      if (t.state === 'open') this.need('open');
      else this.problems.push(`issueType unknown for #${t.number}`);
    }
    return null;
  }
  projects(t: Thread) {
    if (!this.config.project) throw new Error('projectItems needs a configured board');
    this.keys.add('board');
    return this.m.all<{ status: string | null }>('SELECT status FROM project_item WHERE repo=? AND number=? AND archived=0',
      this.repo, t.number).map(row => ({ status: { name: row.status ?? '' } }));
  }
  reviews(t: Thread, p: Pull) {
    const rows = this.m.all<Review>('SELECT * FROM review WHERE repo=? AND number=? ORDER BY submitted_at,id', this.repo, t.number);
    if (p.reviews_total !== rows.length) this.problems.push(`incomplete reviews for #${t.number}`);
    // gh's review query omits the URL even though its conversation comment query includes it.
    return rows.map(r => ({ id: r.node_id, author: actor(r.author), body: r.body, submittedAt: r.submitted_at,
      state: r.state, commit: { oid: r.commit_oid ?? '' } }));
  }
  requests(t: Thread) {
    const rows = this.m.all<{ reviewer: string }>('SELECT reviewer FROM review_request WHERE repo=? AND number=?', this.repo, t.number);
    if (rows.length >= 100) this.problems.push(`reviewRequests may be capped for #${t.number}`);
    const owner = this.repo.split('/')[0];
    return rows.filter(r => !r.reviewer.endsWith('[bot]')).map(({ reviewer }) => reviewer.startsWith('team:')
      ? { __typename: 'Team', slug: owner + '/' + reviewer.slice(5) } : { __typename: 'User', login: reviewer });
  }
  closing(t: Thread) {
    const rows = this.m.all<{ repo: string; number: number }>(
      "SELECT issue_repo repo, issue_number number FROM link WHERE pr_repo=? AND pr_number=? AND via='closing'", this.repo, t.number);
    if (rows.length >= 100) this.problems.push(`closingIssuesReferences may be capped for #${t.number}`);
    return rows.map(({ repo, number }) => {
      const [login, name] = repo.split('/');
      return { number, url: `https://github.com/${repo}/issues/${number}`, repository: { name, owner: { login } } };
    });
  }
}

const state = (t: Thread) => t.merged_at ? 'MERGED' : t.state.toUpperCase();
// gh prefixes app authors, but serializes the GraphQL login alone on comments and reviews.
const actor = (login: string | null) => ({ login: (login ?? '').replace(/\[bot\]$/, '') });
function author(t: Thread) {
  const bot = t.author_type === 'Bot';
  return { login: (bot ? 'app/' : '') + actor(t.author).login, is_bot: bot };
}

type Field = (t: Thread, read: GhRead, detail: () => Pull) => unknown;
export const outputFlags = {
  json: { type: 'string', multiple: true }, jq: { type: 'string', short: 'q' },
} as const;

export function requestedFields(values: { json?: string[]; jq?: string }, defaults: string[]) {
  if (values.jq !== undefined && !values.json) throw new Error('--jq requires --json');
  return values.json ? [...new Set(values.json.flatMap(group => group.split(',')))] : defaults;
}

const shared: Record<string, Field> = {
  number: (t: Thread) => t.number, title: (t: Thread) => t.title, body: (t: Thread) => t.body ?? '',
  state, closed: (t: Thread) => t.state === 'closed', author, url: (t: Thread) => t.html_url,
  updatedAt: (t: Thread) => t.updated_at, closedAt: (t: Thread) => t.closed_at,
  milestone: (t: Thread, read: GhRead) => read.milestone(t),
};
const prFields: Record<string, Field> = {
  mergedAt: t => t.merged_at,
  id: (_, read, detail) => detail().node_id,
  headRefName: (_, read, detail) => detail().head_ref,
  headRefOid: (_, read, detail) => detail().head_sha,
  baseRefName: (_, read, detail) => detail().base_ref,
  reviewDecision: (_, read, detail) => detail().review_decision ?? '',
  isDraft: (_, read, detail) => !!detail().draft,
};
export const prListFields = { ...shared, ...prFields };

export function viewFields(pr: boolean): Record<string, Field> {
  return {
    ...shared,
    ...(pr ? prFields : {
      // An issue and its PR can be created in different seconds. Only the issues feed supplies this column.
      createdAt: (t: Thread) => {
        if (t.is_pr) throw new Error('PR createdAt is not mirrored');
        return t.created_at;
      },
      stateReason: (t: Thread) => t.state_reason?.toUpperCase() ?? '',
      issueType: (t: Thread, read: GhRead) => read.issueType(t) }),
    labels: (t, read) => read.labels(t), assignees: (t, read) => read.assignees(t),
    comments: (t, read) => read.comments(t).map(c => ({
      author: actor(c.author), body: c.body, createdAt: c.created_at, url: c.html_url,
    })),
    projectItems: (t, read) => read.projects(t),
    ...(pr ? {
      reviews: (t: Thread, read: GhRead, detail: () => Pull) => read.reviews(t, detail()),
      reviewRequests: (t: Thread, read: GhRead, detail: () => Pull) => { detail(); return read.requests(t); },
      closingIssuesReferences: (t: Thread, read: GhRead, detail: () => Pull) => { detail(); return read.closing(t); },
    } : {}),
  };
}

export function projection(fields: string[], available: Record<string, Field>) {
  const missing = fields.filter(f => !Object.hasOwn(available, f));
  if (missing.length) throw new Error(`not mirrored: ${missing.join(', ')}`);
  return (read: GhRead, t: Thread, stored?: Pull) => {
    let pull: Pull | undefined;
    const detail = () => pull ??= read.detail(t, stored);
    return Object.fromEntries(fields.map(f => [f, available[f](t, read, detail)]));
  };
}
