// Manual only. Each target spends a live gh view, plus two paginated GETs with --rest.
// Run npm run build first. This always compares the adjacent bundle, even with an older ghx on PATH.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const bundle = fileURLToPath(new URL('../dist/gh-docket.mjs', import.meta.url));
const [repo, ...args] = process.argv.slice(2);
const targets = args.filter(a => a !== '--rest');
if (!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(repo) || !targets.length || targets.some(t => !/^(issue|pr):[1-9]\d*$/.test(t))) {
  console.error('Usage: node scripts/compare-gh.mjs OWNER/REPO issue:1 pr:2 ... [--rest]');
  process.exit(1);
}
if (!existsSync(bundle)) throw new Error('Run npm run build first');

// Compare a fixed projection on both sides. A missing ghx key must still show up in the diff.
const keys = names => Object.fromEntries(names.split(' ').map(k => [k, true]));
const login = keys('login');
const tags = { labels: keys('name'), assignees: login, milestone: keys('number title') };
const common = {
  ...keys('number title body state closed createdAt updatedAt closedAt url'), ...tags,
  author: keys('login is_bot'), projectItems: { status: keys('name') },
  comments: { ...keys('body createdAt url'), author: login },
};
const issue = { ...common, stateReason: true, issueType: keys('name') };
const pull = {
  ...common, ...keys('id headRefName headRefOid baseRefName isDraft mergedAt reviewDecision'),
  reviews: { ...keys('id state body submittedAt'), author: login, commit: keys('oid') },
};
const user = keys('login type');
const resource = { ...keys('number title body state url html_url created_at updated_at closed_at comments'), user, ...tags };
const comment = { ...keys('id body url html_url created_at updated_at'), user };

function* commands() {
  for (const target of targets) {
    const [kind, n] = target.split(':');
    const pr = kind === 'pr';
    const view = pr ? pull : issue;
    yield [target, [kind, 'view', n, '-R', repo, '--json', Object.keys(view).join(',')], view];
    if (!args.includes('--rest')) continue;
    const path = `repos/${repo}/${pr ? 'pulls' : 'issues'}/${n}`;
    yield [target + ' REST', ['api', path, '--paginate'], pr
      ? { ...resource, ...keys('node_id draft merged merged_at'), head: keys('ref sha'), base: keys('ref') }
      : { ...resource, ...keys('id state_reason') }];
    yield [target + ' comments', ['api', path + '/comments', '--paginate', '--slurp'], pr
      ? { ...comment, ...keys('pull_request_url pull_request_review_id path commit_id original_commit_id in_reply_to_id') }
      : { ...comment, issue_url: true }];
  }
}

function read(local, argv) {
  const result = spawnSync(local ? process.execPath : 'gh',
    local ? ['--disable-warning=ExperimentalWarning', bundle, ...argv] : argv,
    { encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${local ? 'ghx' : 'gh'} exit ${result.status}: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

// Keep issue text, logins and other payloads out of the report.
function* diff(expected, actual, shape, path = '$') {
  if (expected === actual) return;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) yield `${path}.length gh=${expected.length} ghx=${actual.length}`;
    const key = path.endsWith('.labels') ? 'name' : path.endsWith('.assignees') ? 'login' : null;
    const order = rows => key ? rows.toSorted((a, b) => a[key].localeCompare(b[key])) : rows;
    const left = order(expected), right = order(actual);
    for (let i = 0; i < Math.min(left.length, right.length); i++) yield* diff(left[i], right[i], shape, path + '[' + i + ']');
  } else if (shape !== true && expected && actual && typeof expected === 'object' && typeof actual === 'object'
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    for (const [k, child] of Object.entries(shape)) yield* diff(expected[k], actual[k], child, path + '.' + k);
  } else {
    const type = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    yield type(expected) === type(actual) ? path + ' differs' : `${path} gh=${type(expected)} ghx=${type(actual)}`;
  }
}

let failures = 0, total = 0;
for (const [label, argv, shape] of commands()) {
  total++;
  try {
    // Skip the live call if the mirror is missing or stale.
    const actual = read(true, argv);
    const differences = [...diff(read(false, argv), actual, shape)];
    if (differences.length) failures++;
    console.log(label, differences.length ? differences.join(', ') : 'OK');
  } catch (e) {
    failures++;
    console.error(label, e.message);
  }
}
console.log(`${total - failures}/${total} matched`);
process.exitCode = failures ? 1 : 0;
