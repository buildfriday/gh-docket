import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { makeRun, logUsage, parseFlags, flag, VERSION } from './cli/common.js';
import type { Run } from './cli/common.js';
import { status } from './cli/status.js';
import { syncPass } from './mirror/sync.js';
import type { SyncReport } from './mirror/sync.js';
import { COMMANDS, helpFor, rootHelp, invokedName, ghHelp } from './cli/help.js';
import { fallback, ghShaped, isGhRead, unsupportedRead } from './cli/gh-shaped.js';

const isWriteVerb = (cmd: string): cmd is 'ack' | 'reply' | 'post' => cmd === 'ack' || cmd === 'reply' || cmd === 'post';

export function printSync(run: Run, r: SyncReport): void {
  if (r.skipped) { run.write(`sync skipped: ${r.skipped}`); return; }
  const outcome = `${r.ok ? 'ok' : 'stopped'}${r.stoppedBy ? ` (${r.stoppedBy})` : ''}`;
  const board = r.board ? `, board ${r.board}` : '';
  const backfill = r.backfillDone === null ? '' : r.backfillDone ? ', backfill complete' : ', backfill continuing';
  const work = `${r.repos} repos, ${r.rows} rows read, ${r.changed} changed, ${r.detail} PR details, ${r.probes} probes${board}${backfill}`;
  const cost = `${r.apiCalls} calls in ${(r.elapsedMs / 1000).toFixed(1)}s; quota REST ${r.rest ?? '?'} · GraphQL ${r.graphql ?? '?'}`;
  const notes = `${r.error ? `\n  ${r.error}` : ''}${r.retryAt ? `\n  retry after ${r.retryAt}` : ''}`;
  run.write(`sync ${outcome}: ${work}; ${cost}${notes}`);
}

async function dispatch(config: Config, args: string[], run: Run): Promise<number> {
  const [cmd, ...rest] = args;
  const f = parseFlags(rest, ['json', 'backfill', 'loop', 'comments', 'refresh', 'force', 'no-sync', 'all', 'team', 'full', 'prs', 'issues', 'dry-run']);
  if (isWriteVerb(cmd)) {
    const options = COMMANDS.find(c => c.name === cmd)!.flags;
    for (const [name, value] of f.flags) {
      const option = options.find(([syntax]) => syntax.split(' ', 1)[0] === `--${name}`);
      if (!option) throw new Error(`Unknown option for ${cmd}: --${name}`);
      if (option[0].includes(' ') && (value === true || !value.trim())) throw new Error(`Expected ${option[0]}`);
      if (!option[0].includes(' ') && value !== true) throw new Error(`${option[0]} takes no value`);
    }
    if (f.positional.length > 1) throw new Error(`${cmd} takes one target`);
  }
  switch (cmd) {
    case 'status': return status(config, run, f.flags.has('json'));
    case 'sync': {
      const budget = Number(flag(f, 'budget') ?? 60) * 1000;
      const r = await syncPass(config, { budgetMs: budget, waitMs: Math.min(budget, 30_000), backfill: f.flags.has('backfill'), newRepos: true,
        // Run on a schedule, a sync keeps the configured person's list ready, so their reads never recheck.
        warmFor: config.owed.who, repos: flag(f, 'repo')?.split(','), log: line => process.stderr.write(line + '\n') });
      run.apiCalls += r.apiCalls;
      run.pass = { stoppedBy: r.stoppedBy, rest: r.rest, graphql: r.graphql };
      if (f.flags.has('json')) run.write(JSON.stringify(r)); else printSync(run, r);
      return r.ok && !r.stoppedBy ? 0 : r.ok || r.stoppedBy === 'lock' || r.stoppedBy === 'quota' || r.stoppedBy === 'backoff' ? 2 : 1;
    }
    case 'backfill': {
      const { backfill } = await import('./cli/backfill.js');
      return backfill(config, run, { loop: f.flags.has('loop'), seconds: Number(flag(f, 'budget') ?? 4) });
    }
    case 'owed': {
      const { owed } = await import('./cli/owed.js');
      return owed(config, run, {
        who: flag(f, 'who'), json: f.flags.has('json'), noSync: f.flags.has('no-sync'),
        all: f.flags.has('all'), team: f.flags.has('team'),
      });
    }
    case 'card': {
      const { card } = await import('./cli/card.js');
      return card(config, run, {
        target: f.positional[0], json: f.flags.has('json'), since: flag(f, 'since'), noSync: f.flags.has('no-sync'),
        full: f.flags.has('full'), refresh: f.flags.has('refresh'),
      });
    }
    case 'cards': {
      const { cards } = await import('./cli/cards.js');
      return cards(config, run, {
        refs: f.positional, json: f.flags.has('json'), since: flag(f, 'since'), wait: flag(f, 'wait'), noSync: f.flags.has('no-sync'),
      });
    }
    case 'comment': {
      const { comment } = await import('./cli/comment.js');
      return comment(config, run, { target: f.positional[0], json: f.flags.has('json'), refresh: f.flags.has('refresh'), repo: flag(f, 'repo') });
    }
    case 'issue': {
      const { issue } = await import('./cli/issue.js');
      return issue(config, run, {
        target: f.positional[0], comments: f.flags.has('comments'), since: flag(f, 'since'),
        refresh: f.flags.has('refresh'), force: f.flags.has('force'),
      });
    }
    case 'list': {
      const { list } = await import('./cli/list.js');
      return list(config, run, {
        status: flag(f, 'status'), assignee: flag(f, 'assignee'), milestone: flag(f, 'milestone'), label: flag(f, 'label'),
        state: flag(f, 'state'), repo: flag(f, 'repo'), prs: f.flags.has('prs'), issues: f.flags.has('issues'),
        json: f.flags.has('json'), noSync: f.flags.has('no-sync'),
      });
    }
    case 'ack': {
      const { ack } = await import('./cli/ack.js');
      return ack(config, run, { target: f.positional[0], as: flag(f, 'as'), dryRun: f.flags.has('dry-run'), repo: flag(f, 'repo'), who: flag(f, 'who') });
    }
    case 'reply': {
      const { reply } = await import('./cli/reply.js');
      return reply(config, run, {
        target: f.positional[0], body: flag(f, 'body'), as: flag(f, 'as'), dryRun: f.flags.has('dry-run'), repo: flag(f, 'repo'), who: flag(f, 'who'),
      });
    }
    case 'post': {
      const { post } = await import('./cli/post.js');
      return post(config, run, { target: f.positional[0], body: flag(f, 'body'), as: flag(f, 'as'), dryRun: f.flags.has('dry-run') });
    }
    case 'search': {
      const { search } = await import('./cli/search.js');
      return search(config, run, {
        text: f.positional.join(' '), json: f.flags.has('json'), limit: Number(flag(f, 'limit') ?? 20), repo: flag(f, 'repo') ?? undefined,
      });
    }
    case 'stats': {
      const { stats } = await import('./cli/stats.js');
      return stats(config, run, { json: f.flags.has('json'), days: Number(flag(f, 'days') ?? 0) });
    }
    case 'sql': {
      const { sql } = await import('./cli/sql.js');
      return sql(config, run, f.positional.join(' '));
    }
    default:
      run.problems.push('unknown command');
      run.write(`Unknown command: ${cmd}\n\n${rootHelp(invokedName())}`);
      return 1;
  }
}

/** A write verb's exit 2 is a refusal it explains; a read's is an answer with a gap, or no answer at all. */
const outcome = (cmd: string, code: number, bytes: number) => code === 0 ? 'call'
  : code !== 2 ? 'failed' : isWriteVerb(cmd) || !bytes ? 'refused' : 'incomplete';

/** One usage line for a command answered before it needs its config: help, the version, or advice to use gh. */
function logEarly(args: string[], cmd: string, exit: number, event: 'call' | 'refused', why?: string): void {
  try { logUsage(loadConfig(), args, { cmd, ms: 0, bytes: 0, dataAgeMs: null, apiCalls: 0, exit, event, why }); } catch { /* no config, no log */ }
}

export async function main(args: string[], write = (text: string) => { process.stdout.write(text + '\n'); },
  warn = (text: string) => { process.stderr.write(text + '\n'); }): Promise<number> {
  const compat = isGhRead(args);
  if (args[0] === '--version') { write(`gh-docket ${VERSION}`); logEarly(args, 'version', 0, 'call'); return 0; }
  // Help never runs the command: `gh-docket owed --help` must not sync.
  const asksHelp = args.includes('--help') || args.includes('-h') || args[0] === 'help';
  if (args.length === 0 || asksHelp) {
    logEarly(args, 'help', 0, 'call');
    if (compat || args[0] === 'pr' || (args[0] === 'help' && isGhRead(args.slice(1)))) {
      write(ghHelp(invokedName()));
      return 0;
    }
    const named = COMMANDS.find(c => c.name === (args[0] === 'help' ? args[1] : args[0]));
    write(named ? helpFor(named, invokedName()) : rootHelp(invokedName()));
    return 0;
  }
  if (unsupportedRead(args)) {
    warn(`${invokedName()}: unsupported read. Use ${fallback(args)}`);
    logEarly(args, args[0], 2, 'refused', `unsupported ${args.slice(0, 2).join(' ')}`);
    return 2;
  }
  const shaped = !compat && ghShaped(args, invokedName());
  if (shaped) {
    write(shaped);
    logEarly(args, args[0], 1, 'refused', `gh syntax: ${args.slice(0, 2).join(' ')}`);
    return 1;
  }
  const started = performance.now();
  const run = makeRun(write);
  let config: Config | undefined;
  let code = 1;
  const keep = (text: string) => { run.problems.push(text); warn(text); };
  try {
    config = loadConfig();
    if (compat) {
      const { ghRead } = await import('./cli/gh-read.js');
      code = ghRead(config, args, run, keep);
    } else code = await dispatch(config, args, run);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (compat) {
      keep(message);
      code = 2;
    } else if (isWriteVerb(args[0])) {
      run.problems.push(message);
      const { base } = await import('./write/cycle.js');
      run.write(JSON.stringify(base(args[0], null, { message })));
    } else {
      run.problems.push(message);
      run.write(`gh-docket: ${message}`);
    }
  } finally {
    if (compat && code === 2) warn(`use ${fallback(args)}`);
    if (config) logUsage(config, args, {
      cmd: args[0], ms: Math.round(performance.now() - started), bytes: run.bytes, dataAgeMs: run.dataAgeMs,
      apiCalls: run.apiCalls, exit: code, ...(run.pass ? { pass: run.pass } : {}),
      event: outcome(args[0], code, run.bytes),
      ...(code !== 0 && run.problems.length ? { why: run.problems.join(' · ') } : {}),
    });
  }
  return code;
}

const entry = process.argv[1] ?? '';
if (/main\.(ts|js|mjs)$|gh-docket\.mjs$/.test(entry)) main(process.argv.slice(2)).then(code => { process.exitCode = code; });