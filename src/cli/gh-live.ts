import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

/** gh commands that only read, whatever flags follow. A verb that isn't here is never run. */
const READS: Record<string, string[]> = {
  issue: ['view', 'list', 'status'], pr: ['view', 'list', 'diff', 'checks', 'status'], run: ['view', 'list', 'watch'],
  search: ['issues', 'prs', 'code', 'commits', 'repos'], release: ['view', 'list'], repo: ['view', 'list'], label: ['list'],
  workflow: ['view', 'list'], ruleset: ['view', 'list', 'check'], project: ['view', 'list', 'item-list', 'field-list'],
};

const text = (short?: string) => ({ type: 'string', multiple: true, ...(short ? { short } : {}) }) as const;
const on = (short?: string) => ({ type: 'boolean', ...(short ? { short } : {}) }) as const;
const API_FLAGS = {
  method: text('X'), header: text('H'), field: text('F'), 'raw-field': text('f'), jq: text('q'), template: text('t'), cache: text(),
  hostname: text(), paginate: on(), slurp: on(), include: on('i'), silent: on(), verbose: on(),
} as const;

/**
 * gh api sends a POST as soon as a field is given, takes the last -X of several, and GitHub can take a method from a
 * header. So a call counts as a read only when every flag is known here, every method is GET and no header could change it.
 */
function apiReads(args: string[]): boolean {
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options: API_FLAGS }); } catch { return false; }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) return false;
  if (!(values.header ?? []).every(h => /^(?:accept|x-github-api-version|if-none-match)\s*:/i.test(h))) return false;
  const form = [...(values.field ?? []), ...(values['raw-field'] ?? [])];
  if (/^(?:https:\/\/api\.github\.com)?\/?graphql$/i.test(positionals[0])) {
    // The query itself says whether it writes, so it has to be here to read: not in a file (query=@FILE).
    const queries = form.filter(f => f.startsWith('query='));
    return !values.method && queries.length === 1 && !queries[0].startsWith('query=@') && !/\b(?:mutation|subscription)\b/i.test(queries[0]);
  }
  return values.method ? values.method.every(m => m.toUpperCase() === 'GET') : form.length === 0;
}

/** Whether these arguments, given to gh, can only read. When in doubt, no: the caller is told the command instead. */
export function isLiveRead([cmd, sub, ...rest]: string[]): boolean {
  if (cmd === 'api') return apiReads([sub, ...rest].filter(a => a !== undefined));
  // One word after search is a search of the mirror for that word: gh's form has more after it.
  if (cmd === 'search' && !rest.length) return false;
  return Object.hasOwn(READS, cmd) && READS[cmd].includes(sub);
}

/**
 * The same read, aimed where the mirror would have looked. gh takes a bare number's repo from the working directory and
 * searches all of GitHub, so unless the caller named a repo or an owner, gh gets defaultRepo and the mirrored org.
 */
export function aimed(args: string[], org: string, defaultRepo: string | null): { args: string[]; repo: string | null } {
  const [cmd, sub, ...rest] = args;
  const names = (flags: RegExp) => rest.some(a => flags.test(a));
  if (cmd === 'search') {
    const scoped = names(/^(?:-R|--(?:repo|owner)(?:=|$))/) || names(/(?:^|\s)(?:repo|org|user):/);
    return { args: scoped ? args : [cmd, sub, '--owner', org, ...rest], repo: null };
  }
  // With no number or URL, gh reads the PR of the branch that's checked out, which only the working directory knows.
  const branch = cmd === 'pr' && ['view', 'diff', 'checks'].includes(sub) && !names(/^#?\d+$|^https?:/);
  return { args, repo: branch ? null : defaultRepo };
}

export interface Live { code: number; bytes: number }

/**
 * Run gh for a read the mirror can't answer, as the caller would have: their login, their stdin, gh's own output and exit
 * code. Null when gh couldn't start (not installed, or a sandbox that refuses it). Output streams, since `run watch` and
 * `pr checks --watch` print for minutes.
 */
export function runGh(command: string[], args: string[], repo: string | null, write: (chunk: Buffer) => void): Promise<Live | null> {
  // GH_REPO is gh's own default repo: -R and a URL still win over it, and so does one the caller set.
  const env = { ...(repo ? { GH_REPO: repo } : {}), ...process.env };
  return new Promise(resolve => {
    let child;
    try { child = spawn(command[0], [...command.slice(1), ...args], { stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true, env }); }
    catch { resolve(null); return; }
    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; write(chunk); });
    child.on('error', () => resolve(null));
    child.on('close', code => resolve({ code: code ?? 1, bytes }));
  });
}
