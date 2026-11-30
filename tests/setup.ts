import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfig } from '../src/config.js';

/** Synthetic org and logins only. Child processes inherit GH_DOCKET_CONFIG, so they read the same settings. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-config-'));
const file = path.join(dir, 'gh-docket.json');
fs.writeFileSync(file, JSON.stringify({
  store: path.join(dir, 'store', 'github.sqlite'),
  org: 'acme', reader: 'reader-bot', token: { env: 'GH_DOCKET_TEST_TOKEN_NEVER_SET' }, usageLog: null,
}));
process.env.GH_DOCKET_CONFIG = file;
setConfig(undefined);
