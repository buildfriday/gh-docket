// Bundle the CLI into one ES module, so a read doesn't pay for compiling TypeScript at startup.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// The commit, as install.mjs names it; the package's version where there is no checkout.
function version() {
  try { return execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return JSON.parse(fs.readFileSync('package.json', 'utf8')).version; }
}

fs.rmSync('dist', { recursive: true, force: true });

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/gh-docket.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  define: { BUILD_VERSION: JSON.stringify(version()) },
  sourcemap: 'linked',
  logLevel: 'warning',
});
console.log('built dist/gh-docket.mjs');
