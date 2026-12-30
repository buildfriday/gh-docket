// Install gh-docket on this machine from a committed checkout: run the tests, build, copy the bundle to a folder named
// for the commit, and point the entry points (sh, PowerShell, cmd) at it. Editing or rebuilding this checkout
// afterwards never changes the installed command; install again to move it.
//
//   node install.mjs [--bin DIR] [--apps DIR] [--config FILE] [--alias NAME ...] [--keep N] [--copy FILE]
//
// --copy also writes the bundle to one fixed path, replaced by each install, for accounts that can't read apps
// (a scheduled task under another user). They run it with node and set GH_DOCKET_CONFIG and GH_DOCKET_NAME themselves.
// Defaults come from install.local.json beside this file (not committed): { bin, apps, config, aliases, keep, copy }.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const localFile = path.join(root, 'install.local.json');
const local = fs.existsSync(localFile) ? JSON.parse(fs.readFileSync(localFile, 'utf8')) : {};
const fail = message => { console.error(`install: ${message}`); process.exit(1); };
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : local[name]; };
const slash = p => p && path.resolve(p).replaceAll('\\', '/');

const bin = slash(opt('bin')), apps = slash(opt('apps')), config = slash(opt('config')), copy = slash(opt('copy'));
const aliases = [...new Set([...args.flatMap((a, i) => (a === '--alias' ? [args[i + 1]] : [])), ...(local.aliases ?? [])])];
const keep = Number(opt('keep') ?? 3);
// A name goes into each entry point's script and is what the help prints, so keep it to a plain command name.
for (const a of aliases) if (!/^[\w.-]{1,40}$/.test(a ?? '')) fail(`alias ${a} is not a plain command name`);
if (!bin || !apps || !config) fail('needs --bin, --apps and --config, or install.local.json');
if (!fs.existsSync(config)) fail(`config ${config} does not exist`);

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const dirty = git('status', '--porcelain', '--', 'src', 'build.mjs', 'package.json', 'package-lock.json');
if (dirty) fail(`commit first, so the install is a known version:\n${dirty}`);
const sha = git('rev-parse', '--short=10', 'HEAD');

const node = (script, extra = [], env = {}) => spawnSync(process.execPath, [script, ...extra],
  { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
const tests = node(path.join(root, 'node_modules/vitest/vitest.mjs'), ['run']);
if (tests.status !== 0) fail(`tests failed:\n${tests.stdout}${tests.stderr}`);
const built = node(path.join(root, 'build.mjs'));
if (built.status !== 0) fail(`build failed:\n${built.stdout}${built.stderr}`);

const dir = `${apps}/${sha}`;
fs.mkdirSync(dir, { recursive: true });
for (const f of ['gh-docket.mjs', 'gh-docket.mjs.map']) fs.copyFileSync(path.join(root, 'dist', f), `${dir}/${f}`);
const entry = `${dir}/gh-docket.mjs`;

// The installed bundle must start and read the live config and store before any entry point moves to it.
const help = node(entry, ['--help'], { GH_DOCKET_CONFIG: config, GH_DOCKET_NAME: 'gh-docket' });
if (help.status !== 0 || !help.stdout.includes('gh-docket owed')) fail(`${entry} --help failed:\n${help.stdout}${help.stderr}`);
const status = node(entry, ['status', '--json'], { GH_DOCKET_CONFIG: config });
try { JSON.parse(status.stdout); } catch { fail(`${entry} status --json gave no JSON:\n${status.stdout}${status.stderr}`); }

const note = `gh-docket ${sha}, installed by ${root.replaceAll('\\', '/')}/install.mjs. Install again from there; don't edit.`;
// The installed config is the default; GH_DOCKET_CONFIG already set in the caller's environment still wins, as the docs say.
// Every name runs the same bundle, so each entry point passes its own in GH_DOCKET_NAME for the help to print.
const shims = name => ({
  '': `#!/bin/sh\n# ${note}\nGH_DOCKET_CONFIG="\${GH_DOCKET_CONFIG:-${config}}"\nGH_DOCKET_NAME='${name}'\nexport GH_DOCKET_CONFIG GH_DOCKET_NAME\nexec node --disable-warning=ExperimentalWarning '${entry}' "$@"\n`,
  '.ps1': `# ${note}
# PowerShell binds unquoted --json number,state as an array for scripts, but as one string for gh.exe.
# Preserve arrays of targets for native commands such as cards.
if ($args.Count -ge 2 -and ($args[0] -in 'pr','api' -or
    ($args[0] -eq 'issue' -and $args[1] -eq 'view') -or ($args[0] -eq 'search' -and $args[1] -eq 'issues'))) {
  for ($i = 1; $i -lt $args.Count; $i++) {
    if ($args[$i] -is [array]) { $args[$i] = $args[$i] -join ',' }
  }
}
$prior = $env:GH_DOCKET_CONFIG
$priorName = $env:GH_DOCKET_NAME
if (-not $prior) { $env:GH_DOCKET_CONFIG = '${config}' }
$env:GH_DOCKET_NAME = '${name}'
try { & node --disable-warning=ExperimentalWarning '${entry}' @args } finally { $env:GH_DOCKET_CONFIG = $prior; $env:GH_DOCKET_NAME = $priorName }
exit $LASTEXITCODE
`,
  '.cmd': `@echo off\r\nrem ${note}\r\nsetlocal\r\nif not defined GH_DOCKET_CONFIG set "GH_DOCKET_CONFIG=${config}"\r\nset "GH_DOCKET_NAME=${name}"\r\nnode --disable-warning=ExperimentalWarning "${entry}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
});
fs.mkdirSync(bin, { recursive: true });
for (const name of ['gh-docket', ...aliases]) {
  for (const [ext, text] of Object.entries(shims(name))) {
    const file = `${bin}/${name}${ext}`;
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    if (!ext) fs.chmodSync(file, 0o755);
  }
}

if (copy) {
  // The rename replaces it whole, so a run starting now reads the old bundle or the new one.
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(entry, `${copy}.tmp`);
  fs.renameSync(`${copy}.tmp`, copy);
}

// Keep the newest few installs (an entry point can be pointed back at one by hand); older ones go.
const installs = fs.readdirSync(apps, { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== sha)
  .map(d => ({ name: d.name, at: fs.statSync(`${apps}/${d.name}`).mtimeMs })).sort((a, b) => b.at - a.at);
for (const old of installs.slice(Math.max(0, keep - 1))) fs.rmSync(`${apps}/${old.name}`, { recursive: true, force: true });

console.log(`installed gh-docket ${sha}: ${entry}`);
if (copy) console.log(`copy for other accounts: ${copy}`);
console.log(`entry points in ${bin}: ${['gh-docket', ...aliases].join(', ')} (sh, .ps1, .cmd)`);
