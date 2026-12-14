function apiWrite(args: string[]) {
  const method = args.find((a, i) => args[i - 1] === '-X' || args[i - 1] === '--method')
    ?? args.find(a => a.startsWith('--method='))?.slice(9) ?? args.find(a => /^-X./.test(a))?.slice(2);
  return method ? method.toUpperCase() !== 'GET' : args.some(a => /^(?:-[fF]|--(?:field|raw-field|input)(?:=|$))/.test(a));
}

export function isGhRead(args: string[]): boolean {
  const [cmd, sub] = args;
  if (cmd === 'api') return !apiWrite(args);
  if (cmd === 'pr' && sub === 'list' || cmd === 'search' && sub === 'issues') return true;
  return (cmd === 'issue' || cmd === 'pr') && sub === 'view';
}

export function fallback(args: string[]) {
  // Never replay header or form values in diagnostics.
  if (args[0] === 'api' && args.some(a => /^(?:-[HfF]|--(?:header|field|raw-field|input)(?:=|$))/.test(a))) {
    return 'gh api ' + (args.find(a => /^\/?repos\//.test(a))?.split('?')[0] ?? 'ENDPOINT') + ' (with your original options)';
  }
  const quote = (s: string) => /^[\w.,=/:-]+$/.test(s) ? s : "'" + s.replaceAll("'", "''") + "'";
  return 'gh ' + args.map(quote).join(' ');
}

/** gh's issue and pr subcommands; `issue` followed by anything else is gh-docket's own issue command. */
const ISSUE_VERBS = new Set(['view', 'list', 'comment', 'create', 'close', 'reopen', 'edit', 'delete', 'develop', 'lock',
  'unlock', 'pin', 'unpin', 'status', 'transfer']);
const TARGET = /^(?:#?\d+|[\w.-]+(?:\/[\w.-]+)?#\d+|https?:\/\/\S+)$/i;

export function ghShaped(args: string[], name: string): string | null {
  const [cmd, sub] = args;
  let repo: string | null = null;
  const words: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-R' || a === '--repo') { repo = args[++i] ?? null; continue; }
    if (a.startsWith('--repo=')) { repo = a.slice(7); continue; }
    if (!a.startsWith('-')) words.push(a);
  }
  const use = (command: string) => `${name}: use "${name} ${command}" (that was gh's syntax)`;
  const gh = `${name}: the mirror doesn't hold this; use "gh ${args.join(' ')}"`;
  const notOurs = `${name}: ${name} doesn't do this; use "${fallback(args)}"`;
  const target = () => {
    const t = words.slice(1).find(w => TARGET.test(w));
    if (!t) return 'N';
    return repo && /^#?\d+$/.test(t) ? `${repo}#${t.replace('#', '')}` : t;
  };

  if ((cmd === 'issue' && ISSUE_VERBS.has(sub)) || cmd === 'pr') {
    if (sub === 'list') return use('list');
    // gh takes a comment's text as an argument; post takes it from a file or stdin.
    if (sub === 'comment') return use(`post ${target()} --body FILE`);
    // The other reads gh has here (checks, diffs, status) aren't mirrored; the rest are gh's writes.
    return sub === 'checks' || sub === 'diff' || sub === 'status' ? gh : notOurs;
  }
  if (cmd === 'run') return gh;
  if (cmd === 'search' && sub === 'prs') return use(`search ${words.slice(1).join(' ') || 'TEXT'}`);
  if (cmd === 'api') {
    // The endpoint, wherever it sits among values of flags like -X GET or --jq.
    const endpoint = words.find(w => /^(?:\/?repos\/|https:\/\/api\.github\.com\/)/i.test(w)) ?? '';
    const path = endpoint.replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '').replace(/\?.*$/, '');
    const onThread = path.match(/^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/comments$/i);
    return onThread ? use(`post ${onThread[1]}#${onThread[2]} --body FILE`) : notOurs;
  }
  return null;
}
