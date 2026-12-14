import { parseArgs } from 'node:util';
import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { age, type Run } from './common.js';
import { GhRead, projection, viewFields } from './gh-data.js';
import { parseTarget } from './tokens.js';

function view(config: Config, m: Mirror, args: string[]) {
  const pr = args[0] === 'pr';
  const { values, positionals } = parseArgs({ args: args.slice(2), allowPositionals: true, options: {
    repo: { type: 'string', short: 'R' }, json: { type: 'string' },
  } });
  if (positionals.length !== 1) throw new Error('expected one issue or PR number');
  const [target] = positionals;
  const repo = values.repo?.toLowerCase();
  if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('expected --repo OWNER/REPO');
  const ref = parseTarget(config, repo && /^#?\d+$/.test(target) ? repo + '#' + target.replace('#', '') : target);
  if (repo && ref.repo !== repo) throw new Error('target and --repo disagree');
  const fields = values.json?.split(',') ?? ['number', 'title', 'state', 'url', 'body'];
  const project = projection(fields, viewFields(pr));
  const read = new GhRead(m, config, ref.repo);
  const thread = read.thread(ref.number, pr);
  const data = project(read, thread);
  return { read, text: values.json ? JSON.stringify(data)
    : `${ref.repo}#${data.number}  ${data.title} (${data.state})\n${data.url}\n\n${data.body}` };
}

/** No implicit sync. A fallback is advice for the caller, never a subprocess running gh. */
export function ghRead(config: Config, args: string[], run: Run, warn: (text: string) => void): number {
  const m = Mirror.reader(config.store);
  try {
    const { text, ageMs, problems } = m.snapshot(() => {
      const result = view(config, m, args);
      return { text: result.text, ...result.read.health() };
    });
    run.dataAgeMs = ageMs;
    run.write(text);
    warn(`data ${age(ageMs)} old`);
    if (problems.length) { warn(problems.join(' · ')); return 2; }
    return 0;
  } finally { m.close(); }
}
