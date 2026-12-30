import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { excludedRepos, repoKey } from '../mirror/ingest.js';
import { sourceHealth, problemLines } from '../mirror/health.js';
import { ensureFresh } from './fresh.js';
import { age } from './common.js';
import type { Run } from './common.js';
import { cardsData, cardLines } from './cards.js';
import { shortRef } from './reads.js';

export interface ListOptions {
  status?: string; assignee?: string; milestone?: string; label?: string; state?: string; repo?: string;
  prs: boolean; issues: boolean; json: boolean; noSync: boolean;
}

const STATES = new Set(['open', 'closed', 'all']);

/**
 * `gh-docket list`: the cards matching every filter given, one line each. Whether the list is whole rests on different
 * sources per filter, and each is checked the way owed's coverage checks it: the issues feed always; the open seed for
 * open cards; for closed cards the issues backfill, or with --milestone the milestone seed, which lists every thread
 * with a milestone whatever its age; the milestone seed for --milestone; the board for --status.
 */
export async function list(config: Config, run: Run, options: ListOptions): Promise<number> {
  const state = options.state ?? 'open';
  if (!STATES.has(state)) { run.write('--state is open, closed or all'); return 1; }
  if (options.prs && options.issues) { run.write('--prs and --issues together match nothing; give one or neither'); return 1; }
  if (options.status !== undefined && !config.project) { run.write('--status reads the board: set project in config'); return 1; }
  const sync = await ensureFresh(config, run, options.noSync);
  const m = Mirror.reader(config.store);
  try {
    return m.snapshot(() => {
      const exclude = excludedRepos(config);
      const known = m.all<{ name: string; readable: number; error: string | null }>('SELECT name, readable, error FROM repo WHERE seen_at IS NOT NULL')
        .filter(r => !exclude.has(r.name));
      const wanted = options.repo ? repoKey(options.repo.includes('/') ? options.repo : `${config.org}/${options.repo}`) : null;
      const scope = wanted ? [wanted] : known.map(r => r.name);
      const problems: string[] = [];
      if (wanted && !known.some(r => r.name === wanted)) problems.push(`${wanted} isn't mirrored`);
      for (const r of known) if (scope.includes(r.name) && !r.readable) problems.push(`failed: repo:${r.name} (${r.error ?? 'unreadable'})`);

      // The board columns --status names: a case-insensitive part of the name, so a column's emoji prefix needn't be typed.
      const columns = options.status === undefined ? null : m
        .all<{ status: string }>('SELECT DISTINCT status FROM project_item WHERE status IS NOT NULL AND archived=0 ORDER BY status')
        .map(r => r.status);
      const matched = columns && columns.filter(c => c.toLowerCase().includes(options.status!.toLowerCase()));

      const where = ['t.repo IN (SELECT value FROM json_each(?))'];
      const params: Array<string | number> = [JSON.stringify(scope)];
      if (state !== 'all') { where.push('t.state=?'); params.push(state); }
      if (options.prs || options.issues) { where.push('t.is_pr=?'); params.push(options.prs ? 1 : 0); }
      if (matched) {
        where.push(`EXISTS (SELECT 1 FROM project_item p WHERE p.repo=t.repo AND p.number=t.number AND p.archived=0
          AND p.status IN (SELECT value FROM json_each(?)))`);
        params.push(JSON.stringify(matched));
      }
      if (options.assignee?.toLowerCase() === 'none') where.push('NOT EXISTS (SELECT 1 FROM thread_assignee a WHERE a.repo=t.repo AND a.number=t.number)');
      else if (options.assignee) {
        where.push('EXISTS (SELECT 1 FROM thread_assignee a WHERE a.repo=t.repo AND a.number=t.number AND lower(a.login)=lower(?))');
        params.push(options.assignee);
      }
      if (options.label) {
        where.push('EXISTS (SELECT 1 FROM thread_label l WHERE l.repo=t.repo AND l.number=t.number AND lower(l.name)=lower(?))');
        params.push(options.label);
      }
      if (options.milestone?.toLowerCase() === 'none') where.push('t.milestone_number IS NULL');
      else if (options.milestone) {
        where.push('(lower(t.milestone_title)=lower(?) OR t.milestone_number=?)');
        params.push(options.milestone, /^\d+$/.test(options.milestone) ? Number(options.milestone) : -1);
      }
      const refs = m.all<{ repo: string; number: number }>(`SELECT t.repo, t.number FROM thread t WHERE ${where.join(' AND ')}
        ORDER BY t.repo, t.number`, ...params);
      const { cards } = cardsData(m, refs);

      const keys = new Set<string>();
      for (const repo of scope) {
        keys.add(`issues:${repo}`);
        if (state !== 'closed') keys.add(`open:${repo}`);
        if (state !== 'open') keys.add(options.milestone && options.milestone.toLowerCase() !== 'none' ? `milestones:${repo}` : `issues-backfill:${repo}`);
        if (options.milestone) keys.add(`milestones:${repo}`);
      }
      if (matched) keys.add('board');
      const sources = [...keys].map(key => sourceHealth(m, key, config.freshnessMs));
      problems.push(...problemLines(sources));
      // A card on the board in a matching column but not in the mirror has a state nobody can check.
      if (matched?.length) {
        const unseen = m.all<{ repo: string; number: number }>(`SELECT DISTINCT p.repo, p.number FROM project_item p
          WHERE p.archived=0 AND p.status IN (SELECT value FROM json_each(?)) AND p.repo IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM thread t WHERE t.repo=p.repo AND t.number=p.number) ORDER BY p.repo, p.number`,
          JSON.stringify(matched), JSON.stringify(scope));
        if (unseen.length) {
          const more = unseen.length > 4 ? ` and ${unseen.length - 4} more` : '';
          problems.push(`on the board but not in the mirror: ${unseen.slice(0, 4).map(r => shortRef(config, r)).join(', ')}${more}`);
        }
      }
      const ages = sources.map(s => s.ageMs).filter((a): a is number => a !== null);
      const dataAgeMs = ages.length ? Math.max(...ages) : null;
      run.dataAgeMs = dataAgeMs;
      run.problems.push(...problems);
      const code = problems.length ? 2 : 0;
      if (options.json) {
        run.write(JSON.stringify({ cards, count: cards.length, columns: matched, problems, dataAgeMs, sync }));
        return code;
      }
      const filters = [state, matched ? `column ${matched.length ? matched.join(' or ') : `matching "${options.status}"`}` : null,
        options.assignee ? (options.assignee.toLowerCase() === 'none' ? 'unassigned' : `assigned ${options.assignee}`) : null,
        options.milestone ? `milestone ${options.milestone}` : null, options.label ? `label ${options.label}` : null,
        options.prs ? 'PRs' : options.issues ? 'issues' : null, wanted ? wanted : null].filter(Boolean);
      run.write(`${cards.length} card${cards.length === 1 ? '' : 's'} · ${filters.join(' · ')}`);
      if (matched && !matched.length) run.write(`no board column contains "${options.status}"; the columns are ${columns!.join(', ')}`);
      for (const c of cards) run.write(cardLines(config, c)[0]);
      for (const p of problems) run.write(`INCOMPLETE ${p}`);
      const syncNote = sync && !sync.ok ? ` · sync ${sync.stoppedBy}` : '';
      run.write(`data ${age(dataAgeMs)} old${syncNote}`);
      return code;
    });
  } finally { m.close(); }
}
