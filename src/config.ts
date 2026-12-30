import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where the GitHub token comes from. Never argv: a file (optionally a JSON field), an env var, or a command. */
export interface TokenSource { file?: string; field?: string; env?: string; command?: string[] }

/**
 * The opt-in write verbs (ack, reply, post): off while null. `as` is the default writer, `writers` each writer's token
 * source by login, `gates` the commands every write runs before and after (docs/writes.md).
 */
export interface WriteConfig { as: string; writers: Record<string, TokenSource>; gates: string[][] }

export interface Config {
  /** The mirror database. */
  store: string;
  /** The org whose repositories are mirrored. */
  org: string;
  /** Explicit repo names (without owner), or "all" for every repo the token can read. */
  repos: string[] | 'all';
  exclude: string[];
  /** The login GitHub's /user must return before any read is published. */
  reader: string;
  token: TokenSource;
  /**
   * Another token to read whether each PR's checks pass and what conflicts, and nothing else. GitHub gives a fine-grained
   * token no way to read checks, so with one as `token` they show as unknown until this names a token that can.
   */
  checks: { reader: string; token: TokenSource } | null;
  /** Stop a pass when REST or GraphQL remaining drops below this. Leaves the rest for other users of the token. */
  apiFloor: number;
  /** A backfill pass stops this far above apiFloor, so reads that sync on demand still have quota. */
  backfillReserve: number;
  /** A read older than this syncs first (sync on read). */
  freshnessMs: number;
  /** Upper bound for a sync triggered by a read. */
  syncOnReadMs: number;
  /** Sync budget for `owed --team`: every roster member's probe answers are rechecked, so it needs longer. */
  teamSyncMs: number;
  /** Project (v2) whose single-select status field is mirrored per card. */
  project: { owner: string; number: number; statusField: string } | null;
  usageLog: string | null;
  /** The head feeds start this many days back; older history is backfill. */
  seedDays: number;
  /** A bare card number means this repo (owner/repo). */
  defaultRepo: string | null;
  /** A PR whose head branch matches links to that card number in the same repo, beside closing references. */
  branchPattern: string | null;
  /** Probe GETs allowed per sync pass. */
  maxProbes: number;
  /** External command for the local join: receives card keys as JSON on stdin, returns JSON keyed by card. */
  localJoin: string[] | null;
  /** The command that runs GitHub's CLI, such as ["gh"], for gh-style reads the mirror can't answer. Null names the command instead. */
  liveReads: string[] | null;
  write: WriteConfig | null;
  owed: {
    who: string | null;
    /** Our own agents, by the person they act for: { person: [agentLogin] }. A pack adapter may add to it. */
    agents: Record<string, string[]>;
    /** Accounts that are bots even without GitHub's [bot] suffix. */
    bots: string[];
    /** Unanswered mentions older than this are out of scope; an older last comment on an assigned card goes to the backlog. */
    mentionDays: number;
    /** A review round older than this many days is listed in the backlog, not as owed. */
    reviewDays: number;
    /** Regexes: a comment matching one says it needs nothing ("no action needed"). */
    fyiPatterns: string[];
    /** Regexes for our own routine notes (a merge report, say): they are not a reply to anyone. */
    notReplyPatterns: string[];
    /** Regexes for branch names no PR heads or targets (test branches, say), so an ask naming one waits for a note naming it. */
    branchNames: string[];
    /** ES modules exporting `kinds`. Loaded by path. */
    packs: string[];
    /** Pack-specific settings, passed through untouched. */
    settings: Record<string, unknown>;
  };
}

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'gh-docket', 'config.json');
const CONFIG_DOCS = 'https://github.com/buildfriday/gh-docket/blob/main/docs/configuration.md';

function defaults(storeDir: string): Config {
  return {
    store: path.join(storeDir, 'github.sqlite'),
    org: '', repos: 'all', exclude: [], reader: '', token: { env: 'GH_DOCKET_TOKEN' }, checks: null,
    apiFloor: 2000, backfillReserve: 1500, freshnessMs: 5 * 60_000, syncOnReadMs: 20_000, teamSyncMs: 60_000, project: null,
    usageLog: path.join(storeDir, 'usage.jsonl'),
    seedDays: 60, defaultRepo: null, branchPattern: null, maxProbes: 80, localJoin: null, liveReads: null, write: null,
    owed: {
      who: null, agents: {}, bots: [], mentionDays: 30, reviewDays: 90,
      fyiPatterns: [], notReplyPatterns: [], branchNames: [], packs: [], settings: {},
    },
  };
}

let cached: Config | undefined;
let override: Config | undefined;

/**
 * Merge a parsed config file over the defaults. Missing keys take defaults; an unknown key is an error,
 * so a misspelt one isn't silently ignored.
 */
export function resolveConfig(
  raw: Partial<Omit<Config, 'owed'>> & { owed?: Partial<Config['owed']> },
  base = path.join(os.homedir(), '.gh-docket'),
): Config {
  const storeDir = raw.store ? path.dirname(raw.store) : base;
  const d = defaults(storeDir);
  const unknownOwed = Object.keys(raw.owed ?? {}).filter(k => !(k in d.owed)).map(k => `owed.${k}`);
  const writeKeys = ['as', 'writers', 'gates'];
  const unknownWrite = raw.write ? Object.keys(raw.write).filter(k => !writeKeys.includes(k)).map(k => `write.${k}`) : [];
  const unknownChecks = Object.keys(raw.checks ?? {}).filter(k => k !== 'reader' && k !== 'token').map(k => `checks.${k}`);
  const unknown = [...Object.keys(raw).filter(k => !(k in d)), ...unknownOwed, ...unknownWrite, ...unknownChecks];
  if (unknown.length) throw new Error(`Unknown gh-docket config key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
  const write: WriteConfig | null = raw.write
    ? { as: raw.write.as ?? '', writers: raw.write.writers ?? {}, gates: raw.write.gates ?? [] } : null;
  if (write && !(write.as in write.writers)) throw new Error(`write.as (${write.as || 'empty'}) must name one of write.writers`);
  if (write && !write.gates.every(g => Array.isArray(g) && g.length > 0 && g.every(a => typeof a === 'string'))) {
    throw new Error('write.gates holds commands, each an array of strings with the executable first');
  }
  if (raw.checks && !(raw.checks.reader && raw.checks.token)) throw new Error('checks needs reader (a login) and token (where its token comes from)');
  if (raw.liveReads && !(Array.isArray(raw.liveReads) && raw.liveReads.length && raw.liveReads.every(a => typeof a === 'string'))) {
    throw new Error('liveReads holds a command: an array of strings with the executable first');
  }
  return { ...d, ...raw, write, owed: { ...d.owed, ...(raw.owed ?? {}) } } as Config;
}

export function configPath(): string { return process.env.GH_DOCKET_CONFIG || DEFAULT_CONFIG_PATH; }

export function loadConfig(): Config {
  if (override) return override;
  if (cached) return cached;
  const file = configPath();
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      const howTo = `Write one with at least org, reader and token (${CONFIG_DOCS}), or set GH_DOCKET_CONFIG to yours.`;
      throw new Error(`No config at ${file}. ${howTo}`);
    }
    throw new Error(`gh-docket config ${file} is not valid JSON`);
  }
  const config = resolveConfig(raw as Partial<Config>);
  // Empty, these fail later and obscurely: a sync reading nothing, a reader check that can never match.
  const missing = (['org', 'reader'] as const).filter(k => !config[k]);
  if (missing.length) throw new Error(`${file} needs ${missing.join(' and ')} (${CONFIG_DOCS})`);
  cached = config;
  return cached;
}

/** Tests and embedders set the config directly instead of through a file. */
export function setConfig(config: Config | undefined): void { override = config; cached = undefined; }

export function sourceName(config = loadConfig()): string { return `github:${config.reader}`; }
