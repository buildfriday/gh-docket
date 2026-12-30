import { parseArgs } from 'node:util';
import type { Config } from '../config.js';
import type { Mirror } from '../mirror/store.js';
import { excludedRepos } from '../mirror/ingest.js';
import { sourceHealth, problemLines } from '../mirror/health.js';
import { Coverage, GhRead, outputFlags, prListFields, projection, requestedFields, type Pull, type Thread } from './gh-data.js';
import type { Answer } from './gh-read.js';
import { ftsQuery } from './search.js';

const options = {
  repo: { type: 'string', short: 'R' }, limit: { type: 'string', short: 'L' },
  ...outputFlags,
} as const;

function limitOf(values: { limit?: string }) {
  const limit = values.limit ?? '30';
  if (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(+limit)) throw new Error('expected a positive --limit');
  return +limit;
}

export function prList(config: Config, m: Mirror, args: string[]): Answer {
  const { values } = parseArgs({ args: args.slice(2), options: {
    ...options, state: { type: 'string', short: 's' }, head: { type: 'string', short: 'H' },
    base: { type: 'string', short: 'B' }, draft: { type: 'boolean', short: 'd' },
    author: { type: 'string', short: 'A' }, assignee: { type: 'string', short: 'a' },
    label: { type: 'string', short: 'l', multiple: true },
  } });
  const limit = limitOf(values);
  const repo = (values.repo ?? config.defaultRepo)?.toLowerCase();
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('expected --repo OWNER/REPO or defaultRepo');
  const state = values.state ?? 'open';
  if (!['open', 'closed', 'merged', 'all'].includes(state)) throw new Error('unsupported --state');
  const read = new GhRead(m, config, repo);
  read.list(repo, state);
  const fields = requestedFields(values, ['number', 'title', 'state']);
  const project = projection(fields, prListFields);
  const where = ['t.repo=?', 't.is_pr=1'];
  const params = [repo];
  if (state === 'merged') where.push('t.merged_at IS NOT NULL');
  else if (state !== 'all') { where.push('t.state=?'); params.push(state); }
  if ([values.author, values.assignee].some(v => v !== undefined && (!v || v.startsWith('@'))))
    throw new Error('use a literal login for --author or --assignee');
  if (values.author) { where.push('t.author=? COLLATE NOCASE'); params.push(values.author); }
  if (values.assignee) {
    where.push('EXISTS (SELECT 1 FROM thread_assignee a WHERE a.repo=t.repo AND a.number=t.number AND a.login=? COLLATE NOCASE)');
    params.push(values.assignee);
  }
  for (const label of values.label?.flatMap(l => l.split(',')) ?? []) {
    where.push('EXISTS (SELECT 1 FROM thread_label l WHERE l.repo=t.repo AND l.number=t.number AND l.name=? COLLATE NOCASE)');
    params.push(label);
  }

  const from = 'FROM thread t LEFT JOIN pull p USING(repo,number) WHERE ';
  if (values.head !== undefined || values.base !== undefined || values.draft) {
    // A missing or stale detail row can hide a match before LIMIT, even if every returned row is complete.
    if (state === 'all' || state === 'open') read.need('scan', 'detail');
    const gap = m.get<{ number: number }>(`SELECT t.number ${from}${where.join(' AND ')}
      AND (p.detail_at IS NULL OR p.detail_error IS NOT NULL OR p.updated_at < t.updated_at
        OR (p.state='OPEN') != (t.state='open')) LIMIT 1`, ...params);
    if (gap) read.problems.push(`PR detail for #${gap.number} cannot confirm the filter`);
    if (values.head !== undefined) { where.push('p.head_ref=?'); params.push(values.head); }
    if (values.base !== undefined) { where.push('p.base_ref=?'); params.push(values.base); }
    if (values.draft) where.push('p.draft=1');
  }
  const rows = m.all<Thread & Pull & { pr_state: string; pr_updated: string }>(
    `SELECT t.*,p.node_id,p.head_ref,p.head_sha,p.base_ref,p.draft,p.review_decision,p.reviews_total,
      p.state pr_state,p.updated_at pr_updated,p.detail_at,p.detail_error ${from}${where.join(' AND ')}
      ORDER BY t.created_at DESC,t.number DESC LIMIT ?`, ...params, limit);
  const data = rows.map(t => project(read, t, { ...t, state: t.pr_state, updated_at: t.pr_updated }));
  return { read, fields, data, jq: values.jq, text: values.json ? undefined
    : data.map(t => [t.number, t.title, t.state].join('\t')).join('\n') };
}

type Hit = Pick<Thread, 'repo' | 'number' | 'title' | 'state' | 'html_url' | 'created_at' | 'updated_at' | 'closed_at'>;
const searchFields: Record<string, (t: Hit, m: Mirror) => unknown> = {
  number: t => t.number, title: t => t.title, state: t => t.state, url: t => t.html_url,
  createdAt: t => t.created_at, updatedAt: t => t.updated_at,
  // gh search prints Go's zero time for an open issue, where gh issue view prints null.
  closedAt: t => t.closed_at ?? '0001-01-01T00:00:00Z',
  labels: (t, m) => m.all<{ name: string }>('SELECT name FROM thread_label WHERE repo=? AND number=? ORDER BY name', t.repo, t.number),
};

export function searchIssues(config: Config, m: Mirror, args: string[]): Answer {
  const { values, positionals } = parseArgs({ args: args.slice(2), allowPositionals: true, options: {
    ...options, state: { type: 'string' }, repo: { type: 'string', short: 'R', multiple: true },
  } });
  const limit = limitOf(values);
  const fields = requestedFields(values, ['number', 'title', 'state']);
  for (const f of fields) if (!Object.hasOwn(searchFields, f)) throw new Error('unsupported search field: ' + f);
  const words: string[] = [];
  if (values.repo && values.repo.length > 1) throw new Error('expected one --repo');
  let repo = values.repo?.[0].toLowerCase(), state = values.state;
  for (const arg of positionals) {
    if (arg.startsWith('repo:') && repo === undefined) repo = arg.slice(5).toLowerCase();
    else if (/^(is|state):(open|closed)$/.test(arg) && !state) state = arg.split(':')[1];
    else if (arg === 'is:issue' || arg === 'type:issue') continue;
    else if (arg.includes(':') || arg.startsWith('-')) throw new Error(`unsupported search qualifier: ${arg}`);
    else words.push(/\s/.test(arg) && !arg.includes('"') ? `"${arg}"` : arg);
  }
  if (!words.join('').trim() || (state !== undefined && !['open', 'closed'].includes(state)))
    throw new Error('expected search words and optional --state open|closed');
  const read = new Coverage(m, config);
  const excluded = excludedRepos(config);
  const scope = m.all<{ name: string; readable: number }>('SELECT name, readable FROM repo WHERE seen_at IS NOT NULL')
    .filter(r => (repo === undefined || repo === r.name) && !excluded.has(r.name));
  if (!scope.length) throw new Error(repo ? `${repo} isn't mirrored` : 'no repositories in mirror scope');
  if (!repo) read.problems.push(...problemLines([sourceHealth(m, 'repos', 3600000 + config.freshnessMs)]));
  for (const r of scope) {
    if (!r.readable) read.problems.push('unreadable repo:' + r.name);
    read.list(r.name, state ?? 'all');
  }
  // Thread ids occupy every fourth FTS rowid. Keep rowid intact so SQLite indexes the materialized
  // hits. Selecting rowid/4 instead causes a scan of every hit for every thread.
  const rows = m.all<Hit>(`WITH hits AS MATERIALIZED (
      SELECT rowid id,rank FROM fts WHERE fts MATCH ? AND rowid%4=0)
    SELECT t.number,t.title,t.state,t.html_url,t.repo,t.created_at,t.updated_at,t.closed_at FROM thread t JOIN hits h ON h.id=t.id*4
    WHERE t.is_pr=0 AND t.repo IN (SELECT value FROM json_each(?)) AND (? IS NULL OR t.state=?)
    ORDER BY h.rank,t.number DESC LIMIT ?`, ftsQuery(words.join(' ')), JSON.stringify(scope.map(r => r.name)),
    state ?? null, state ?? null, limit);
  const data = rows.map(row => Object.fromEntries(fields.map(f => [f, searchFields[f](row, m)])));
  return { read, fields, data, jq: values.jq, note: 'local title/body ranking in ' + (repo ?? 'mirrored repositories'),
    text: values.json ? undefined : rows.map(t => [t.repo, t.number, t.title, t.state].join('\t')).join('\n') };
}
