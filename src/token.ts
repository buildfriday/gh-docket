import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { TokenSource } from './config.js';

export class CredentialError extends Error {}

/** Resolve the token from its configured source. Errors name where it looked; the value never enters argv, logs or errors. */
export function readToken(source: TokenSource): string {
  const where = source.file ? `the token file ${source.file}${source.field ? ` (field ${source.field})` : ''}`
    : source.env ? `env ${source.env}` : source.command?.length ? `the token command ${source.command[0]}` : 'the config (token is empty)';
  let value: unknown;
  try {
    if (source.file) {
      const text = readFileSync(source.file, 'utf8');
      value = source.field === undefined && !text.trimStart().startsWith('{') ? text.trim()
        : JSON.parse(text)[source.field ?? 'value'];
    } else if (source.env) {
      value = process.env[source.env];
    } else if (source.command?.length) {
      value = execFileSync(source.command[0], source.command.slice(1), {
        encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    }
  } catch { throw new CredentialError(source.command?.length ? `${where} failed` : `Could not read ${where}`); }
  if (typeof value !== 'string' || !value || value.startsWith('PASTE')) throw new CredentialError(`No token in ${where}`);
  return value;
}
