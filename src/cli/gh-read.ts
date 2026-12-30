import { parseArgs } from 'node:util';
import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { age } from './common.js';
import { type Coverage, GhRead, outputFlags, projection, requestedFields, viewFields } from './gh-data.js';
import { prList, searchIssues } from './gh-list.js';
import { parseTarget } from './tokens.js';
import { api } from './gh-api.js';
import { filterJson } from './gh-jq.js';

export interface Answer {
  read: Coverage; data: unknown; fields: string[]; text?: string; jq?: string; pages?: unknown[]; note?: string;
}

function view(config: Config, m: Mirror, args: string[]): Answer {
  const pr = args[0] === 'pr';
  const { values, positionals } = parseArgs({ args: args.slice(2), allowPositionals: true, options: {
    repo: { type: 'string', short: 'R' }, ...outputFlags,
  } });
  if (positionals.length !== 1) throw new Error('expected one issue or PR number');
  const [target] = positionals;
  const repo = values.repo?.toLowerCase();
  if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('expected --repo OWNER/REPO');
  const ref = parseTarget(config, repo && /^#?\d+$/.test(target) ? repo + '#' + target.replace('#', '') : target);
  if (repo && ref.repo !== repo) throw new Error('target and --repo disagree');
  const fields = requestedFields(values, ['number', 'title', 'state', 'url', 'body']);
  const project = projection(fields, viewFields(pr));
  const read = new GhRead(m, config, ref.repo);
  const thread = read.thread(ref.number, pr);
  const data = project(read, thread);
  return { read, data, fields, jq: values.jq, text: values.json ? undefined
    : `${ref.repo}#${data.number}  ${data.title} (${data.state})\n${data.url}\n\n${data.body}` };
}

function snapshot(config: Config, args: string[]) {
  const m = Mirror.reader(config.store);
  try {
    return m.snapshot(() => {
      const query = args[0] === 'api' ? api : args[0] === 'search' ? searchIssues : args[1] === 'list' ? prList : view;
      const result = query(config, m, args);
      return { ...result, ...result.read.health() };
    });
  } finally { m.close(); }
}

/**
 * One gh-style read from the mirror, which never syncs. `problems` is empty when the answer is current and whole; otherwise it
 * starts with the data's age, and the caller decides between this output and gh.
 */
export function ghRead(config: Config, args: string[]): { output?: string; problems: string[]; ageMs: number | null } {
  const answer = snapshot(config, args);
  const output = answer.jq === undefined ? answer.text ?? JSON.stringify(answer.data)
    : filterJson(answer.jq, answer.fields, answer.pages ?? [answer.data]);
  const { ageMs, problems } = answer;
  if (problems.length) {
    const freshness = ageMs === null ? 'data age unknown' : `data ${age(ageMs)} old`;
    problems.unshift(freshness + (answer.note ? ' · ' + answer.note : ''));
  }
  return { ...(output !== undefined && answer.text !== '' ? { output } : {}), problems, ageMs };
}
