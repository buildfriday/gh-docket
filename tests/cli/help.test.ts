import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import { COMMANDS } from '../../src/cli/help.js';
import { main } from '../../src/main.js';

afterEach(() => { delete process.env.GH_DOCKET_NAME; });
const source = fs.readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
const cases = [...source.matchAll(/case '([a-z-]+)':([\s\S]*?)(?=\n    case '|\n    default:)/g)].map(m => ({
  name: m[1], flags: [...m[2].matchAll(/(?:f\.flags\.has|flag\(f,)\s*\(?'([a-z-]+)'/g)].map(x => `--${x[1]}`),
}));
async function run(args: string[]) {
  const out: string[] = [];
  const code = await main(args, t => { out.push(t); });
  return { code, lines: out.join('\n').split('\n') };
}

it('documents every command dispatch runs and every flag each one reads', () => {
  expect(cases.length).toBeGreaterThan(5);
  expect(COMMANDS.map(c => c.name).sort()).toEqual(cases.map(c => c.name).sort());
  for (const c of cases) {
    const documented = COMMANDS.find(d => d.name === c.name)!.flags.map(([f]) => f.split(' ')[0]);
    expect({ command: c.name, missing: c.flags.filter(f => !documented.includes(f)) }).toEqual({ command: c.name, missing: [] });
  }
});

it('answers --help with a task table of 25 lines at most, a row for every command, under the name it was invoked as', async () => {
  process.env.GH_DOCKET_NAME = 'ghx';
  const { code, lines } = await run(['--help']);
  expect(code).toBe(0);
  expect(lines.length).toBeLessThanOrEqual(25);
  expect(lines[0]).toMatch(/^ghx: /);
  for (const c of cases) expect(lines.some(l => l.includes(`ghx ${c.name}`))).toBe(true);
  expect(lines.some(l => /ghx cards .*--wait/.test(l))).toBe(true);
  expect(lines.join('\n')).not.toMatch(/gh-docket (?!\/)/);
  expect((await run(['owed', '--help'])).lines[0]).toMatch(/^ghx owed \[--who LOGIN\]/);
  delete process.env.GH_DOCKET_NAME;
  expect((await run(['--help'])).lines[0]).toMatch(/^gh-docket: /);
});

it('answers a gh command with one line naming the command that answers it, or saying gh holds it, and exit 1', async () => {
  process.env.GH_DOCKET_NAME = 'ghx';
  const expected: Array<[string[], string]> = [
    [['issue', 'view', '22400'], 'ghx: use "ghx card 22400"'],
    [['pr', 'view', '5'], 'ghx: use "ghx card 5"'],
    [['issue', 'view', '5', '-R', 'acme/widgets', '--comments'], 'ghx: use "ghx card acme/widgets#5"'],
    [['issue', 'list', '--state', 'open'], 'ghx: use "ghx list"'],
    [['pr', 'list'], 'ghx: use "ghx list --prs"'],
    [['api', 'repos/o/r/issues/comments/9'], 'ghx: use "ghx comment 9"'],
    [['api', '-X', 'GET', '/repos/o/r/pulls/comments/77', '--jq', '.body'], 'ghx: use "ghx comment 77"'],
    [['search', 'issues', 'flaky', 'build'], 'ghx: use "ghx search flaky build"'],
    [['issue', 'comment', '5', '--body', 'hi'], 'ghx: use "ghx post 5 --body FILE"'],
    [['api', '-X', 'POST', 'repos/o/r/issues/5/comments', '-f', 'body=hi'], 'ghx: use "ghx post o/r#5 --body FILE"'],
    [['api', '-X', 'PATCH', 'repos/o/r/issues/comments/9', '-f', 'body=x'], 'ghx: ghx doesn\'t do this; use "gh api'],
    [['api', 'repos/o/r/issues/comments/9', '-f', 'body=x'], 'ghx: ghx doesn\'t do this; use "gh api'],
    [['api', '--method', 'DELETE', 'repos/o/r/issues/comments/9'], 'ghx: ghx doesn\'t do this; use "gh api'],
    [['pr', 'close', '5'], 'ghx: ghx doesn\'t do this; use "gh pr close 5"'],
    [['pr', 'checks', '5'], 'ghx: the mirror doesn\'t hold this; use "gh pr checks 5"'],
    [['pr', 'diff', '5'], 'ghx: the mirror doesn\'t hold this; use "gh pr diff 5"'],
    [['run', 'view', '123'], 'ghx: the mirror doesn\'t hold this; use "gh run view 123"'],
    [['api', 'repos/o/r/contents/README.md'], 'ghx: the mirror doesn\'t hold this; use "gh api repos/o/r/contents/README.md"'],
  ];
  for (const [args, line] of expected) {
    const r = await run(args);
    expect({ args, code: r.code, lines: r.lines.length, first: r.lines[0].startsWith(line) }).toEqual({ args, code: 1, lines: 1, first: true });
  }
  // gh-docket's own issue command still runs.
  expect((await run(['issue', '5'])).lines.join('\n')).not.toMatch(/gh's syntax|use "gh /);
});

it('prints a command\'s help instead of running it', async () => {
  const out: string[] = [];
  expect(await main(['owed', '--help'], t => { out.push(t); })).toBe(0);
  expect(out.join('\n')).toMatch(/^gh-docket owed \[--who LOGIN\]/);
  expect(out.join('\n')).not.toMatch(/gh-docket card/);
});
