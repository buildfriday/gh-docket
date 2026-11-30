import { expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { readToken } from '../src/token.js';

it('says where it looked for the token, never what it found', () => {
  delete process.env.GH_DOCKET_TEST_UNSET_TOKEN;
  expect(() => readToken({ env: 'GH_DOCKET_TEST_UNSET_TOKEN' })).toThrow('No token in env GH_DOCKET_TEST_UNSET_TOKEN');
  const file = path.join(os.tmpdir(), 'gh-docket-no-such-token-file');
  expect(() => readToken({ file })).toThrow(`Could not read the token file ${file}`);
});
