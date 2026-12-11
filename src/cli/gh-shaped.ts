/**
 * A `gh` command typed at gh-docket, as an agent used to gh will: the one line saying which command answers it from the
 * mirror, or that the mirror doesn't hold it and gh does. null when `args` isn't gh-shaped, so `issue 5` still reaches
 * the issue command.
 */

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
  const notOurs = `${name}: ${name} doesn't do this; use "gh ${args.join(' ')}"`;
  const target = () => {
    const t = words.slice(1).find(w => TARGET.test(w));
    if (!t) return 'N';
    return repo && /^#?\d+$/.test(t) ? `${repo}#${t.replace('#', '')}` : t;
  };

  if ((cmd === 'issue' && ISSUE_VERBS.has(sub)) || cmd === 'pr') {
    if (sub === 'view') return use(`card ${target()}`);
    if (sub === 'list') return use(cmd === 'pr' ? 'list --prs' : 'list');
    // gh takes a comment's text as an argument; post takes it from a file or stdin.
    if (sub === 'comment') return use(`post ${target()} --body FILE`);
    // The other reads gh has here (checks, diffs, status) aren't mirrored; the rest are gh's writes.
    return sub === 'checks' || sub === 'diff' || sub === 'status' ? gh : notOurs;
  }
  if (cmd === 'run') return gh;
  if (cmd === 'search' && (sub === 'issues' || sub === 'prs')) return use(`search ${words.slice(1).join(' ') || 'TEXT'}`);
  if (cmd === 'api') {
    // A method other than GET, or a field (which makes gh POST), is a write: never a read's answer.
    const method = args.find((a, i) => args[i - 1] === '-X' || args[i - 1] === '--method') ?? args.find(a => a.startsWith('--method='))?.slice(9);
    const writes = (method ? method.toUpperCase() !== 'GET' : false)
      || args.some(a => /^(?:-[fF]|--field|--raw-field|--input)(?:=|$)/.test(a));
    // The endpoint, wherever it sits among values of flags like -X GET or --jq.
    const endpoint = words.find(w => /^(?:\/?repos\/|https:\/\/api\.github\.com\/)/i.test(w)) ?? '';
    const path = endpoint.replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '').replace(/\?.*$/, '');
    if (writes) {
      const onThread = path.match(/^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/comments$/i);
      return onThread ? use(`post ${onThread[1]}#${onThread[2]} --body FILE`) : notOurs;
    }
    const comment = path.match(/^repos\/[\w.-]+\/[\w.-]+\/(?:issues|pulls)\/comments\/(\d+)$/i);
    if (comment) return use(`comment ${comment[1]}`);
    const thread = path.match(/^repos\/([\w.-]+\/[\w.-]+)\/(?:issues|pulls)\/(\d+)$/i);
    if (thread) return use(`card ${thread[1]}#${thread[2]}`);
    return gh;
  }
  return null;
}
