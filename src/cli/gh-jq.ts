import { spawnSync } from 'node:child_process';

// The allowed paths are independent of the data. Even an empty page must reject .[].user.email.
const children: Record<string, string[]> = {
  user: ['login', 'type'], author: ['login', 'is_bot'], labels: ['name'], assignees: ['login'],
  head: ['ref', 'sha'], base: ['ref'], milestone: ['number', 'title'], pull_request: ['merged_at', 'html_url'],
  projectItems: ['status', 'status.name'], type: ['name'], issueType: ['name'],
  comments: ['author', 'author.login', 'body', 'createdAt', 'url'],
  reviews: ['id', 'author', 'author.login', 'body', 'submittedAt', 'state', 'commit', 'commit.oid'],
  reviewRequests: ['__typename', 'login', 'slug'],
  closingIssuesReferences: ['number', 'url', 'repository', 'repository.name', 'repository.owner', 'repository.owner.login'],
};

/** Check static selectors before jq can turn an unknown field into null. Leave evaluation and syntax errors to jq. */
function checkSelectors(expr: string, fields: string[]) {
  const paths = new Set(fields.flatMap(f => [f, ...(children[f] ?? []).map(k => f + '.' + k)]));
  const tokens = expr.match(/"(?:\\.|[^"\\])*"|\.[a-zA-Z_]\w*|\[-?\d*(?::-?\d*)?\]|\w+|\S/g) ?? [];
  const unsupported = () => { throw new Error('cannot verify this --jq expression. Use gh or omit --jq and pipe the result to jq'); };
  const property = (base: string, name: string) => {
    const path = base ? base + '.' + name : name;
    if (!paths.has(path)) throw new Error(`--jq field not mirrored or selected: ${path}`);
    return path;
  };
  let i = 0;
  function check(input: string, end = ''): string {
    let scope = input, result = input;
    while (i < tokens.length) {
      const token = tokens[i++];
      if (token === end) return result;
      if (token === '|') { scope = result; continue; }
      if (token === ',') { scope = result = input; continue; }
      if (token === '{' || token === '(' || token === '[') {
        // Bracket lookups can compute arbitrary keys.
        if (token === '[' && i > 1 && !['(', '[', ',', ':', '|'].includes(tokens[i - 2])) unsupported();
        result = check(scope, token === '{' ? '}' : token === '(' ? ')' : ']');
        continue;
      }
      if (token.startsWith('.')) {
        // A selector on a computed value need not have the original input's shape.
        if ([')', ']', '}'].includes(tokens[i - 2])) unsupported();
        result = scope;
        if (token !== '.') result = property(result, token.slice(1));
        while (i < tokens.length) {
          const next = tokens[i];
          if (next.startsWith('.') && next !== '.') result = property(result, next.slice(1));
          else if (next === '[' || (token === '.' && next.startsWith('"'))) unsupported();
          else if (!next.startsWith('[') && next !== '?') break;
          i++;
        }
        continue;
      }
      if (end === '}' && ['{', ','].includes(tokens[i - 2])) {
        if (tokens[i] !== ':') property(scope, token.replace(/^"|"$/g, ''));
        continue;
      }
      if (token.startsWith('"')) {
        // Support interpolation of literal paths, e.g. "\(.user.login) \(.body)".
        const rest = token.replace(/\\\((\.[\w.]+)\)/g, (_, path: string) => {
          path.slice(1).split('.').reduce(property, scope);
          return '';
        });
        if (rest.includes('\\(')) unsupported();
        continue;
      }
      if (tokens[i] === '(' && /^(select|map|sort_by|unique_by|group_by|any|all|contains|startswith|endswith|test|join)$/.test(token)) {
        i++;
        const mapped = check(scope, ')');
        result = token === 'map' ? mapped : scope;
        continue;
      }
      if (!/^(length|first|last|reverse|sort|unique|add|empty|tostring|tonumber|ascii_downcase|ascii_upcase|true|false|null|and|or|not|tsv|csv|json|\d+|\[.*\]|[:?@=!<>+*/-])$/.test(token)) unsupported();
    }
    return result;
  }
  check('');
}

export function filterJson(expr: string, fields: string[], pages: unknown[]): string | undefined {
  if (!expr.trim()) throw new Error('expected --jq EXPR');
  checkSelectors(expr, fields);
  // Windows jq otherwise rewrites every LF in raw strings, including the LF in an existing CRLF.
  const result = spawnSync('jq', [process.platform === 'win32' ? '-bcr' : '-cr', '--', expr], {
    input: pages.map(p => JSON.stringify(p)).join('\n'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10_000,
  });
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('jq missing from PATH. Omit --jq or use | jq where available');
  if (result.error || result.status !== 0) throw new Error('jq failed: ' + (result.error?.message ?? result.stderr.trim()));
  // Run.write supplies one newline. An empty result stream differs from one empty string.
  return result.stdout ? result.stdout.replace(/\n$/, '') : undefined;
}
