import type { Config } from '../config.js';
import type { Run } from './common.js';
import { REPLY_HEADER } from '../owed/query.js';
import { openSession, base, checkActor, commentCycle, failed } from '../write/cycle.js';
import { resolveTarget, liveComment, readBody, mirroredTitle } from '../write/targets.js';
import { emit, stdin } from './post.js';
import type { WriteOptions } from './post.js';

/**
 * `gh-docket reply TARGET --body FILE`: answer a comment or a review where it was made. In a conversation the comment
 * opens with the header GitHub's own reply writes, naming whom it answers; in a review thread it is a reply in that
 * thread, which needs none.
 */
export async function reply(config: Config, run: Run, o: WriteOptions): Promise<number> {
  const s = openSession(config, 'reply', o);
  if ('code' in s) return emit(run, s);
  const t = await resolveTarget(config, o.target, { repo: o.repo, who: o.who });
  if ('code' in t) return emit(run, { code: t.code, result: base('reply', s.actor, { message: t.message }) });
  const result = base('reply', s.actor, { repo: t.repo, number: t.number, target: t.id ? { type: t.type, id: t.id } : null });
  if (t.type === 'thread') {
    return emit(run, { code: 2, result: { ...result, status: 'refused', message: 'reply answers a comment or a review; to comment on the card, use post. Nothing sent' } });
  }
  const text = readBody(o.body, o.readStdin ?? stdin);
  if ('code' in text) return emit(run, { code: text.code, result: { ...result, message: text.message } });
  if (REPLY_HEADER.test(text.body)) return emit(run, { code: 1, result: { ...result, message: 'the body opens with a reply header already; reply writes it' } });
  const stop = await checkActor(s, result);
  if (stop) return emit(run, stop);
  let live;
  try { live = await liveComment(s.writer, t); } catch (e) { return emit(run, failed(result, e)); }
  if ('code' in live) return emit(run, { code: live.code, result: { ...result, message: live.message } });
  const replyTo = { id: live.id, author: live.author, url: live.url };
  const target = { type: live.type, id: live.id };
  const title = mirroredTitle(config, live.repo, live.number);
  if (live.type === 'review-comment') {
    return emit(run, await commentCycle(s, { verb: 'reply', repo: live.repo, number: live.number, title, body: text.body, replyTo, target,
      thread: { type: 'review-thread', root: live.root! } }));
  }
  const header = `<sub>↳ In reply to [@${live.author ?? 'ghost'}](${live.url})</sub>\n\n`;
  return emit(run, await commentCycle(s, { verb: 'reply', repo: live.repo, number: live.number, title, body: header + text.body, replyTo, target,
    thread: { type: 'conversation' } }));
}
