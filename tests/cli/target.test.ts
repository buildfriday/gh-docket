import { expect, it } from 'vitest';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { parseTarget } from '../../src/cli/tokens.js';

it('reads every accepted card form, and a bare number as the default repo', () => {
  const config = resolveConfig({ ...loadConfig(), defaultRepo: 'acme/widgets' });
  for (const [text, repo, number] of [['22206', 'acme/widgets', 22206], ['#22206', 'acme/widgets', 22206], ['gadgets#7', 'acme/gadgets', 7], ['Other/Gadgets#7', 'other/gadgets', 7]] as const) {
    expect(parseTarget(config, text)).toEqual({ repo, number });
  }
  expect(() => parseTarget(config, 'gadgets7')).toThrow();
});
