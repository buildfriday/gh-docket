function apiWrite(args: string[]) {
  const method = args.find((a, i) => args[i - 1] === '-X' || args[i - 1] === '--method')
    ?? args.find(a => a.startsWith('--method='))?.slice(9) ?? args.find(a => /^-X./.test(a))?.slice(2);
  return method ? method.toUpperCase() !== 'GET' : args.some(a => /^(?:-[fF]|--(?:field|raw-field|input)(?:=|$))/.test(a));
}

export function isGhRead(args: string[]): boolean {
  const [cmd, sub] = args;
  if (cmd === 'api') return !apiWrite(args) && !args.includes('graphql');
  if (cmd === 'pr' && sub === 'list' || cmd === 'search' && sub === 'issues') return true;
  return (cmd === 'issue' || cmd === 'pr') && sub === 'view';
}

export function fallback(args: string[]) {
  // Never replay header or form values in diagnostics.
  if (args[0] === 'api' && args.some(a => /^(?:-[HfF]|--(?:header|field|raw-field|input)(?:=|$))/.test(a))) {
    const endpoint = args.includes('graphql') ? 'graphql' : args.find(a => /^\/?repos\//.test(a))?.split('?')[0];
    return 'gh api ' + (endpoint ?? 'ENDPOINT') + ' (with your original options)';
  }
  const quote = (s: string) => /^[\w.,=/:-]+$/.test(s) ? s : "'" + s.replaceAll("'", "''") + "'";
  return 'gh ' + args.map(quote).join(' ');
}

/** These reads have no equivalent response in the mirror. They need no config to redirect. */
export function unsupportedRead([cmd, sub, ...args]: string[]) {
  return (cmd === 'pr' && ['diff', 'checks', 'status'].includes(sub))
    || (cmd === 'issue' && ['list', 'status'].includes(sub))
    || (cmd === 'run' && ['view', 'list', 'watch'].includes(sub))
    || (cmd === 'search' && sub === 'prs')
    // With words after it, as gh takes it. To search the mirror for the word itself, quote the phrase: search "code review".
    || (cmd === 'search' && ['code', 'commits', 'repos'].includes(sub) && args.length > 0)
    || (cmd === 'api' && (sub === 'graphql' || args.includes('graphql')));
}

const ISSUE_VERBS = new Set(['comment', 'create', 'close', 'reopen', 'edit', 'delete', 'develop', 'lock',
  'unlock', 'pin', 'unpin', 'transfer']);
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
  const notOurs = `${name}: ${name} doesn't do this; use "${fallback(args)}"`;
  const target = () => {
    const t = words.slice(1).find(w => TARGET.test(w));
    if (!t) return 'N';
    return repo && /^#?\d+$/.test(t) ? `${repo}#${t.replace('#', '')}` : t;
  };

  if ((cmd === 'issue' && ISSUE_VERBS.has(sub)) || cmd === 'pr') {
    // gh takes a comment's text as an argument; post takes it from a file or stdin.
    if (sub === 'comment') return use(`post ${target()} --body FILE`);
    return notOurs;
  }
  if (cmd === 'run') return notOurs;
  if (cmd === 'api') {
    // The endpoint, wherever it sits among values of flags like -X GET or --jq.
    const endpoint = words.find(w => /^(?:\/?repos\/|https:\/\/api\.github\.com\/)/i.test(w)) ?? '';
    const path = endpoint.replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '').replace(/\?.*$/, '');
    const onThread = path.match(/^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/comments$/i);
    return onThread ? use(`post ${onThread[1]}#${onThread[2]} --body FILE`) : notOurs;
  }
  return null;
}
