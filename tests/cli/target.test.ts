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

it('reads GitHub issue and pull request URLs, and the comment a URL\'s anchor names', () => {
  const config = resolveConfig({ ...loadConfig(), defaultRepo: 'acme/widgets' });
  const url = 'https://github.com/Other/Gadgets';
  for (const [text, expected] of [
    [`${url}/issues/42`, {}],
    [`${url}/pull/42/files?w=1`, {}],
    [`${url}/issues/42#issuecomment-1001`, { commentId: 1001, commentKind: 'issue_comment' }],
    [`${url}/pull/42#issuecomment-1002`, { commentId: 1002, commentKind: 'issue_comment' }],
    [`${url}/pull/42#discussion_r2001`, { commentId: 2001, commentKind: 'review_comment' }],
    [`${url}/pull/42/files#r2002`, { commentId: 2002, commentKind: 'review_comment' }],
    [`${url}/pull/42#pullrequestreview-3001`, { commentId: 3001, commentKind: 'review' }],
    [`${url}/issues/42#event-4001`, {}],
  ] as const) {
    expect(parseTarget(config, text)).toEqual({ repo: 'other/gadgets', number: 42, ...expected });
  }
  for (const bad of [`${url}/42`, 'https://example.com/acme/widgets/issues/42', `${url}/commit/42`]) expect(() => parseTarget(config, bad)).toThrow();
});
