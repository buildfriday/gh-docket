import { pathToFileURL } from 'node:url';
import type { Config } from '../config.js';
import type { Kind, Pack, ReplyReader, SeedQuery } from './types.js';
import { genericKinds } from './kinds.js';

export interface Loaded {
  replyReaders?: ReplyReader[];
  kinds: Kind[]; seeds: SeedQuery[]; agents: Record<string, string[]>; bots: string[]; packs: string[]; errors: string[]; team?: string[];
}

/** The tiny loader: generic kinds plus every configured pack, imported by path. */
export async function loadPacks(config: Config): Promise<Loaded> {
  const out: Loaded = {
    kinds: [...genericKinds], seeds: [], agents: structuredClone(config.owed.agents ?? {}), bots: [...(config.owed.bots ?? [])],
    packs: [], errors: [], team: [],
  };
  for (const file of config.owed.packs ?? []) {
    try {
      const mod = await import(pathToFileURL(file).href);
      const pack: Pack = mod.default ?? mod;
      if (pack.readReply) (out.replyReaders ??= []).push(pack.readReply);
      out.packs.push(pack.name ?? file);
      for (const k of pack.kinds ?? []) out.kinds.push({ priority: 10, ...k });
      out.seeds.push(...(pack.seeds ?? []));
      const accounts = pack.accounts?.(config.owed.settings ?? {});
      for (const [person, agents] of Object.entries(accounts?.agents ?? {})) {
        out.agents[person] = [...new Set([...(out.agents[person] ?? []), ...agents])];
      }
      out.bots.push(...(accounts?.bots ?? []));
      for (const login of pack.team?.(config.owed.settings ?? {}) ?? []) {
        if (!out.team!.some(t => t.toLowerCase() === login.toLowerCase())) out.team!.push(login);
      }
    } catch (e) { out.errors.push(`pack ${file}: ${(e as Error).message}`); }
  }
  return out;
}

/** A person and their agents. Asking about an agent means its person. */
export function usFor(who: string, agents: Record<string, string[]>): Set<string> {
  const lower = who.toLowerCase();
  for (const [person, list] of Object.entries(agents)) {
    if (list.some(a => a.toLowerCase() === lower)) return new Set([person, ...list].map(s => s.toLowerCase()));
  }
  const ownAgents = agents[who] ?? Object.entries(agents).find(([p]) => p.toLowerCase() === lower)?.[1] ?? [];
  return new Set([lower, ...ownAgents].map(s => s.toLowerCase()));
}
