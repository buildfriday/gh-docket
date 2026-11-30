import { expect, it } from 'vitest';
import fs from 'node:fs';
import { COMMANDS } from '../../src/cli/help.js';
import { main } from '../../src/main.js';

it('documents every command dispatch runs and every flag each one reads', () => {
  const source = fs.readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
  const cases = [...source.matchAll(/case '([a-z-]+)':([\s\S]*?)(?=\n    case '|\n    default:)/g)].map(m => ({
    name: m[1], flags: [...m[2].matchAll(/(?:f\.flags\.has|flag\(f,)\s*\(?'([a-z-]+)'/g)].map(x => `--${x[1]}`),
  }));
  expect(cases.length).toBeGreaterThan(5);
  expect(COMMANDS.map(c => c.name).sort()).toEqual(cases.map(c => c.name).sort());
  for (const c of cases) {
    const documented = COMMANDS.find(d => d.name === c.name)!.flags.map(([f]) => f.split(' ')[0]);
    expect({ command: c.name, missing: c.flags.filter(f => !documented.includes(f)) }).toEqual({ command: c.name, missing: [] });
  }
});

it('prints a command\'s help instead of running it', async () => {
  const out: string[] = [];
  expect(await main(['owed', '--help'], t => { out.push(t); })).toBe(0);
  expect(out.join('\n')).toMatch(/^gh-docket owed \[--who LOGIN\]/);
  expect(out.join('\n')).not.toMatch(/gh-docket card/);
});
