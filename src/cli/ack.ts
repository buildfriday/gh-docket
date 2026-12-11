import type { Config } from '../config.js';
import type { Run } from './common.js';
import { reactionProbe, issueReactionProbe } from '../owed/kinds.js';
import { openSession, base, checkActor, reactionCycle, failed } from '../write/cycle.js';
import { resolveTarget, liveComment, mirroredTitle } from '../write/targets.js';
import { emit } from './post.js';
import type { WriteOptions } from './post.js';

/**
 * `gh-docket ack TARGET`: a 👍 that settles an ask, as the writer. On a comment, or for an owed item about a card
 * handed to us, on the card. Then it stores the reaction answer owed reads, from the reader's read-back, so the item
 * leaves the list without waiting for a sync.
 */
export async function ack(config: Config, run: Run, o: WriteOptions): Promise<number> {
  const s = openSession(config, 'ack', o);
  if ('code' in s) return emit(run, s);
  const t = await resolveTarget(config, o.target, { repo: o.repo, who: o.who });
  if ('code' in t) return emit(run, { code: t.code, result: base('ack', s.actor, { message: t.message }) });
  const result = base('ack', s.actor, { repo: t.repo, number: t.number, target: t.id ? { type: t.type, id: t.id } : t.item ? { type: 'thread', id: `${t.repo}#${t.number}` } : null });
  if (t.type === 'review') {
    return emit(run, { code: 2, result: { ...result, status: 'refused', message: 'GitHub takes no reaction on a review; reply answers it. Nothing sent' } });
  }
  if (t.type === 'thread' && !t.item) {
    return emit(run, { code: 1, result: { ...result, message: 'ack takes a comment id or URL, or an owed item id (owed --json): a card handed to you is acked by its item id' } });
  }
  const stop = await checkActor(s, result);
  if (stop) return emit(run, stop);
  if (t.type === 'thread') {
    return emit(run, await reactionCycle(s, { repo: t.repo, number: t.number!, title: mirroredTitle(config, t.repo, t.number!), comment: null,
      after: t.after, probe: issueReactionProbe({ repo: t.repo, number: t.number! }), target: result.target }));
  }
  // GitHub keys a reaction by the comment's id alone, so a URL naming the wrong card would still land one. The live
  // read places the comment, and refuses one that isn't on the card the URL or the mirror says.
  let live;
  try { live = await liveComment(s.writer, t); } catch (e) { return emit(run, failed(result, e)); }
  if ('code' in live) return emit(run, { code: live.code, result: { ...result, message: live.message } });
  const kind = live.type === 'review-comment' ? 'review_comment' as const : 'comment' as const;
  return emit(run, await reactionCycle(s, {
    repo: live.repo, number: live.number, title: mirroredTitle(config, live.repo, live.number), comment: { id: live.id, kind }, after: null,
    probe: reactionProbe({ kind, id: live.id, repo: live.repo }), target: { type: live.type, id: live.id },
  }));
}
