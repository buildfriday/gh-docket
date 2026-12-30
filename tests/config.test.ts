import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveConfig, setConfig } from '../src/config.js';

it('refuses a config key it does not read, at the top and under owed', () => {
  expect(resolveConfig({ freshnessMs: 60_000, owed: { mentionDays: 7 } }).freshnessMs).toBe(60_000);
  expect(() => resolveConfig({ freshnesMs: 60_000 } as never)).toThrow('Unknown gh-docket config key: freshnesMs');
  expect(() => resolveConfig({ owed: { mentionDay: 7 } } as never)).toThrow('Unknown gh-docket config key: owed.mentionDay');
  // A misspelt gates key would let writes go out unchecked.
  const writers = { 'agent-a': { env: 'X' } };
  expect(() => resolveConfig({ write: { as: 'agent-a', writers, gate: [['node', 'g.mjs']] } } as never)).toThrow('Unknown gh-docket config key: write.gate');
  expect(() => resolveConfig({ write: { as: 'agent-b', writers, gates: [] } } as never)).toThrow('write.as (agent-b) must name one of write.writers');
  expect(() => resolveConfig({ write: { as: 'agent-a', writers, gates: ['node g.mjs'] } } as never)).toThrow('write.gates holds commands');
  expect(resolveConfig({}).write).toBeNull();
  expect(() => resolveConfig({ checks: { reader: 'dev-a', token: { env: 'X' }, login: 'dev-a' } } as never)).toThrow('Unknown gh-docket config key: checks.login');
  expect(() => resolveConfig({ checks: { reader: 'dev-a' } } as never)).toThrow('checks needs reader');
});

const configured = process.env.GH_DOCKET_CONFIG;
afterEach(() => { process.env.GH_DOCKET_CONFIG = configured; setConfig(undefined); });

it('names the config file when it is missing or lacks the org and reader, instead of running on empty defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-config-'));
  process.env.GH_DOCKET_CONFIG = path.join(dir, 'absent.json');
  setConfig(undefined);
  expect(() => loadConfig()).toThrow(`No config at ${path.join(dir, 'absent.json')}`);

  const half = path.join(dir, 'half.json');
  fs.writeFileSync(half, JSON.stringify({ org: 'acme' }));
  process.env.GH_DOCKET_CONFIG = half;
  setConfig(undefined);
  expect(() => loadConfig()).toThrow(`${half} needs reader`);
  fs.rmSync(dir, { recursive: true, force: true });
});
