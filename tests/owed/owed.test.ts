import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { computeOwed, computeTeam, queryFor } from '../../src/owed/engine.js';
import { genericKinds, reviewRound } from '../../src/owed/kinds.js';
import { loadPacks, type Loaded } from '../../src/owed/load.js';
import { owed } from '../../src/cli/owed.js';
import { makeRun } from '../../src/cli/common.js';
import { parseTarget } from '../../src/cli/tokens.js';

const REPO = 'acme/widgets';
const NOW = Date.parse('2026-06-10T12:00:00Z');
const T = (day: number, hour = 12) => new Date(Date.UTC(2026, 5, day, hour)).toISOString().replace('.000Z', 'Z');
const loaded: Loaded = { kinds: genericKinds, seeds: [], agents: { 'dev-a': ['agent-a'] }, bots: ['ci-bot'], packs: [], errors: [] };

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function store(file?: string) {
  if (!file) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-')); dirs.push(d); file = path.join(d, 'github.sqlite'); }
  const m = Mirror.writer(file);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, T(1));
  const sources = ['issues', 'comments', 'review_comments', 'assignments'].map(f => `${f}:${REPO}`).concat(['threads', `scan:${REPO}`, `detail:${REPO}`, 'probes']);
  for (const key of sources) m.run('INSERT INTO source (key, caught_up_at, last_success) VALUES (?,?,?)', key, new Date(NOW - 60_000).toISOString(), T(10));
  m.run('INSERT INTO source (key, done) VALUES (?,1), (?,1)', `open:${REPO}`, 'assignment-history');
  return m;
}
function pr(m: Mirror, number: number, author: string, head: string) {
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,1,'open',?,?,?,?,?,?)`,
    REPO, number, number, `PR ${number}`, author, T(1), T(9), `https://github.com/${REPO}/pull/${number}`, m.next());
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,?,?,?,0,'OPEN',0,?,?)`, REPO, number, author, head, T(10), m.next());
}
function commit(m: Mirror, number: number, oid: string, position: number, author: string, at: string, parents = 1) {
  m.run('INSERT INTO pr_commit VALUES (?,?,?,?,?,?,?,?,?)', REPO, number, oid, position, author, at, at, parents, `commit ${oid}`);
}
function review(m: Mirror, number: number, id: number, author: string, state: string, oid: string, at: string, body = 'Please change this') {
  m.run('INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id, REPO, number, author, state, body, oid, at, `https://github.com/${REPO}/pull/${number}#pullrequestreview-${id}`, m.next());
}
function comment(m: Mirror, number: number, id: number, author: string, body: string, at: string) {
  m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?)',
    id, REPO, number, author, body, at, at, `https://github.com/${REPO}/issues/${number}#issuecomment-${id}`, m.next());
}
function issue(m: Mirror, number: number, assignees: string[] = [], state: 'open' | 'closed' = 'open') {
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, closed_at, html_url, seq) VALUES (?,?,?,0,?,'Card','rev-b',?,?,?,?,?)`,
    REPO, number, number, state, T(1), T(9), state === 'closed' ? T(8) : null, `https://github.com/${REPO}/issues/${number}`, m.next());
  for (const login of assignees) m.run('INSERT INTO thread_assignee VALUES (?,?,?)', REPO, number, login);
}
/** The stored answer of the reaction probe on an issue comment: one reaction. */
function react(m: Mirror, commentId: number, content: string, login: string) {
  m.run(`INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data`,
    `reactions:comment:${commentId}`, `repos/${REPO}/issues/comments/${commentId}/reactions`, JSON.stringify([{ content, user: { login } }]), T(10));
}
/** A quoted link to the original comment. */
const replyHeader = (login: string, number: number, id: number) =>
  `> [@${login}](https://github.com/${REPO}/issues/${number}#issuecomment-${id})`;
const owedIds = (m: Mirror) => computeOwed(m, loadConfig(), loaded, 'dev-a', NOW).owed.map(i => `${i.kind}:${i.number}:${i.eventId}`);

describe('review round', () => {
  it('stays open after a merge-only push and closes on our next real commit, by commit order not date', () => {
    const m = store();
    pr(m, 10, 'dev-a', 'c1');
    commit(m, 10, 'c1', 1, 'dev-a', T(2));
    review(m, 10, 501, 'rev-b', 'CHANGES_REQUESTED', 'c1', T(3));
    expect(owedIds(m)).toEqual(['review-round:10:501']);

    commit(m, 10, 'm1', 2, 'dev-a', T(4), 2);
    m.run('UPDATE pull SET head_sha=? WHERE number=10', 'm1');
    expect(owedIds(m)).toEqual(['review-round:10:501']);

    // Committed before the review was submitted, pushed after it: dated earlier, ordered later.
    commit(m, 10, 'c2', 3, 'agent-a', T(2, 18));
    m.run('UPDATE pull SET head_sha=? WHERE number=10', 'c2');
    expect(owedIds(m)).toEqual([]);
    m.close();
  });

  it('never opens on an approval, on a bot review or on our own review', () => {
    const m = store();
    pr(m, 11, 'dev-a', 'c1');
    commit(m, 11, 'c1', 1, 'dev-a', T(2));
    review(m, 11, 601, 'rev-b', 'APPROVED', 'c1', T(3), 'Looks good, one nit');
    review(m, 11, 602, 'ci-bot', 'CHANGES_REQUESTED', 'c1', T(3));
    review(m, 11, 603, 'agent-a', 'COMMENTED', 'c1', T(3));
    expect(owedIds(m)).toEqual([]);
    m.close();
  });

  it('closes on our reply after the review, but not on one before it', () => {
    const m = store();
    pr(m, 12, 'dev-a', 'c1');
    commit(m, 12, 'c1', 1, 'dev-a', T(2));
    comment(m, 12, 701, 'dev-a', 'Ready for review', T(2, 13));
    review(m, 12, 702, 'rev-b', 'CHANGES_REQUESTED', 'c1', T(3));
    expect(owedIds(m)).toEqual(['review-round:12:702']);
    comment(m, 12, 703, 'agent-a', 'Done in the next push', T(4));
    expect(owedIds(m)).toEqual([]);
    m.close();
  });
});

describe('rule edges', () => {
  it('lists an inline review comment that names us once, as the review, not also as a mention', () => {
    const m = store();
    pr(m, 60, 'dev-a', 'c1');
    commit(m, 60, 'c1', 1, 'dev-a', T(2));
    review(m, 60, 6001, 'rev-b', 'COMMENTED', 'c1', T(3), '');
    m.run(`INSERT INTO review_comment (id, repo, number, review_id, path, author, body, created_at, updated_at, html_url, seq) VALUES (6002,?,60,6001,'a.ts','rev-b','@dev-a why this?',?,?,'u',?)`, REPO, T(3), T(3), m.next());
    m.run(`INSERT INTO review_thread (node_id, repo, number, resolved, outdated, path, first_comment_id, seq) VALUES ('rt1',?,60,0,0,'a.ts',6002,?)`, REPO, m.next());
    expect(owedIds(m)).toEqual(['review-round:60:6001']);
    m.close();
  });

  it('keeps an ask made after the close, and drops only a remark made as it closed', () => {
    const m = store();
    const closed = T(5);
    const after = (s: number) => new Date(Date.parse(closed) + s * 1000).toISOString().replace('.000Z', 'Z');
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, closed_at, html_url, seq) VALUES (?,70,70,0,'closed','Card','rev-b',?,?,?,'u',?)`, REPO, T(1), after(60), closed, m.next());
    comment(m, 70, 7001, 'rev-b', 'Closing, thanks @dev-a', after(2));
    comment(m, 70, 7002, 'rev-b', '@dev-a can you check the boxes off up top?', after(36));
    expect(owedIds(m)).toEqual(['unanswered-mention:70:7002']);
    m.close();
  });

  it('does not take a commit GitHub matched to no account as our answer to a review', () => {
    const m = store();
    pr(m, 80, 'dev-a', 'c2');
    commit(m, 80, 'c1', 1, 'dev-a', T(2));
    review(m, 80, 8001, 'rev-b', 'CHANGES_REQUESTED', 'c1', T(3));
    m.run('INSERT INTO pr_commit VALUES (?,80,?,2,NULL,?,?,1,?)', REPO, 'c2', T(4), T(4), 'commit c2');
    expect(owedIds(m)).toEqual(['review-round:80:8001']);
    m.close();
  });
});

describe('review window', () => {
  it('lists a review round past the window in the backlog, and one inside it as owed', () => {
    const m = store();
    const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString().replace('.000Z', 'Z');
    for (const [number, days] of [[14, 89], [15, 91]]) {
      pr(m, number, 'dev-a', 'c1');
      commit(m, number, 'c1', 1, 'dev-a', daysAgo(days + 1));
      review(m, number, 1000 + number, 'rev-b', 'CHANGES_REQUESTED', 'c1', daysAgo(days));
    }
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => i.number)).toEqual([14]);
    expect(r.backlog.map(i => i.number)).toEqual([15]);
    expect(r.backlog[0].why).toMatch(new RegExp(`^from ${daysAgo(91).slice(0, 10)}, past the 90-day review window: rev-b changes requested`));
    m.close();
  });
});

describe('review request window', () => {
  it('dates a request from the latest request to us: a re-request on an old PR is owed, an old request is backlog', () => {
    const m = store();
    const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString().replace('.000Z', 'Z');
    // Three PRs opened 300 days ago: asked 200 days ago, re-asked 2 days ago, and asked at a time the mirror doesn't know.
    for (const [number, asked] of [[16, daysAgo(200)], [17, daysAgo(2)], [18, '']] as const) {
      pr(m, number, 'rev-b', 'c1');
      m.run('UPDATE thread SET created_at=? WHERE number=?', daysAgo(300), number);
      m.run("INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,?,'dev-a',?)", REPO, number, asked);
    }
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => `${i.kind}:${i.number}`)).toEqual(['review-requested:17']);
    // Newest first.
    expect(r.backlog.map(i => [i.number, i.openedAt])).toEqual([[16, daysAgo(200)], [18, daysAgo(300)]]);
    expect(r.backlog[0].why).toBe(`from ${daysAgo(200).slice(0, 10)}, past the 90-day review window: dev-a requested by rev-b`);
    m.close();
  });
});

describe('requested review', () => {
  it('is settled while one of us has asked for changes on the head, and owed again on a new request', () => {
    const m = store();
    pr(m, 120, 'rev-b', 'c1');
    commit(m, 120, 'c1', 1, 'rev-b', T(2));
    m.run("INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,120,'dev-a',?)", REPO, T(3));
    expect(owedIds(m)).toEqual(['review-requested:120:requested']);
    // The person was asked; their agent asked for changes on the head.
    review(m, 120, 1201, 'agent-a', 'CHANGES_REQUESTED', 'c1', T(4));
    expect(owedIds(m)).toEqual([]);
    const settled = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW).settled;
    expect(settled.map(i => [i.kind, i.number, i.why])).toEqual([['review-requested', 120, 'changes requested at head; the author moves next']]);
    // A reply in one of its threads is a COMMENTED review: no verdict, so the turn stays with the author.
    review(m, 120, 1202, 'agent-a', 'COMMENTED', 'c1', T(4, 13), '');
    expect(owedIds(m)).toEqual([]);
    // The author merges the base in: the code reviewed is unchanged.
    commit(m, 120, 'm1', 2, 'rev-b', T(5), 2);
    m.run("UPDATE pull SET head_sha='m1' WHERE number=120");
    expect(owedIds(m)).toEqual([]);
    // Asked again after the review: a new ask.
    m.run('UPDATE review_request SET requested_at=? WHERE number=120', T(4, 18));
    expect(owedIds(m)).toEqual(['review-requested:120:requested']);
    m.close();
  });

  it('is backlog once the author pushes after our request for changes without asking again, and owed when they ask', () => {
    const m = store();
    pr(m, 124, 'rev-b', 'c3');
    commit(m, 124, 'c1', 1, 'rev-b', T(2));
    m.run("INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,124,'dev-a',?)", REPO, T(3));
    review(m, 124, 1241, 'agent-a', 'CHANGES_REQUESTED', 'c1', T(4));
    // Two commits and a merge of the base since the reviewed one; the merge isn't counted.
    commit(m, 124, 'c2', 2, 'rev-b', T(5));
    commit(m, 124, 'm1', 3, 'rev-b', T(5, 13), 2);
    commit(m, 124, 'c3', 4, 'rev-b', T(6));
    // The PR's card is ours too: it is one backlog row, the request's, not also the card's.
    issue(m, 125, ['dev-a']);
    m.run(`INSERT INTO link VALUES (?,124,?,125,'closing')`, REPO, REPO);
    const rows = () => {
      const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
      const row = (i: { kind: string; number: number; openedAt: string | null; why: string }) => [`${i.kind}:${i.number}`, i.openedAt, i.why];
      return { owed: r.owed.map(row), backlog: r.backlog.map(row), settled: r.settled.map(i => `${i.kind}:${i.number}`) };
    };
    expect(rows()).toEqual({ owed: [], settled: [],
      backlog: [['review-requested:124', T(4), `rev-b pushed 2 commits since agent-a requested changes ${T(4).slice(0, 10)}; no re-request`]] });
    // The reviewed commit gone from the stored history, and the head isn't it: commits came, how many isn't known.
    m.run('DELETE FROM pr_commit WHERE number=124');
    expect(rows().backlog).toEqual([['review-requested:124', T(4), `rev-b pushed commits since agent-a requested changes ${T(4).slice(0, 10)}; no re-request`]]);
    // Gone from the history but still the head: it covers the head.
    m.run("UPDATE pull SET head_sha='c1' WHERE number=124");
    expect(rows().settled).toEqual(['review-requested:124']);
    // The author asks again: owed, dated from that request.
    m.run('UPDATE review_request SET requested_at=? WHERE number=124', T(6, 18));
    expect(rows().owed).toEqual([['review-requested:124', T(6, 18), 'dev-a requested by rev-b']]);
    m.close();
  });

  it('stays owed when one of us asked for changes but no stored request event dates the request, pushed to since or not', () => {
    const m = store();
    pr(m, 123, 'rev-b', 'c1');
    commit(m, 123, 'c1', 1, 'rev-b', T(2));
    // Pending, but none of the stored request events names the reviewer: it may be a re-request after the review.
    m.run("INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,123,'dev-a','')", REPO);
    review(m, 123, 1231, 'agent-a', 'CHANGES_REQUESTED', 'c1', T(4));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => [i.kind, i.number, i.openedAt])).toEqual([['review-requested', 123, T(1)]]);
    expect(r.settled).toEqual([]);
    commit(m, 123, 'c2', 2, 'rev-b', T(5));
    m.run("UPDATE pull SET head_sha='c2' WHERE number=123");
    const pushed = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(pushed.owed.map(i => [i.kind, i.number, i.openedAt, i.why])).toEqual([['review-requested', 123, T(1), 'dev-a requested by rev-b']]);
    expect(pushed.backlog).toEqual([]);
    m.close();
  });

  it('stays owed, unchanged, after an approval or a comment review by our agent', () => {
    const m = store();
    for (const [number, state] of [[121, 'APPROVED'], [122, 'COMMENTED']] as const) {
      pr(m, number, 'rev-b', 'c1');
      commit(m, number, 'c1', 1, 'rev-b', T(2));
      m.run("INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,?,'dev-a',?)", REPO, number, T(3));
      review(m, number, number * 10, 'agent-a', state, 'c1', T(4), 'Reads fine to me');
    }
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => [i.kind, i.number, i.openedAt, i.why])).toEqual([
      ['review-requested', 121, T(3), 'dev-a requested by rev-b'], ['review-requested', 122, T(3), 'dev-a requested by rev-b']]);
    expect(r.settled).toEqual([]);
    m.close();
  });
});

describe('card comment on our PR', () => {
  it('is answered on its own card or the PR, not by our note on another card or a routine merge note', () => {
    const m = store();
    const config = resolveConfig({ ...loadConfig(), owed: { ...loadConfig().owed, notReplyPatterns: ['^Merged `[^`]+` into `'] } });
    const ids = () => computeOwed(m, config, loaded, 'dev-a', NOW).owed.map(i => `${i.kind}:${i.number}:${i.eventId}`);
    pr(m, 30, 'agent-a', 'c1');
    commit(m, 30, 'c1', 1, 'agent-a', T(2));
    for (const card of [31, 32]) {
      m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,0,'open','Card',?,?,?,?,?)`,
        REPO, card, card, 'dev-a', T(1), T(9), `https://github.com/${REPO}/issues/${card}`, m.next());
      m.run(`INSERT INTO link VALUES (?,30,?,?,'closing')`, REPO, REPO, card);
    }
    comment(m, 31, 901, 'rev-b', '@dev-a a few nits on the PR', T(3));
    comment(m, 32, 902, 'agent-a', 'Steps to reproduce on a dev environment', T(4));
    comment(m, 31, 903, 'agent-a', 'Merged `main` into `30-branch` (3 commits, 0 conflict files).', T(5));
    expect(ids()).toEqual(['review-round:30:901']);
    comment(m, 31, 904, 'agent-a', '@rev-b fixed both nits', T(6));
    expect(ids()).toEqual([]);
    m.close();
  });

  it('is answered by a routine note that reports doing what it asked: one naming every value the pattern captures', () => {
    const m = store();
    const config = resolveConfig({ ...loadConfig(), owed: { ...loadConfig().owed, notReplyPatterns: ['^Merged `([^`]+)` into `([^`]+)`'], branchNames: ['^test-'] } });
    const ids = () => computeOwed(m, config, loaded, 'dev-a', NOW).owed.map(i => `${i.kind}:${i.number}:${i.eventId}`);
    pr(m, 37, 'agent-a', 'c1');
    commit(m, 37, 'c1', 1, 'agent-a', T(2));
    card(m, 37, 38);
    comment(m, 38, 921, 'rev-b', '@dev-a `38-stay-line` conflicts with main, so it is not on `test-a`. Please merge main into the branch, then into `test-a`.', T(3));
    comment(m, 38, 922, 'rev-b', '@dev-a the empty state still shows a spinner', T(3, 13));
    expect(ids()).toEqual(['review-round:37:921', 'review-round:37:922']);
    comment(m, 38, 923, 'agent-a', 'Merged `main` into `38-stay-line` (12 commits, 3 conflict files).', T(4));
    // One of the two merges asked for: `test-a` (a branch by owed.branchNames, as no PR names it) has no note yet.
    expect(ids()).toEqual(['review-round:37:921', 'review-round:37:922']);
    comment(m, 38, 924, 'agent-a', 'Merged `38-stay-line` into `test-a` (12 commits, 2 conflict files).', T(5));
    // Both merges reported; the spinner ask names no branch, so it still waits.
    expect(ids()).toEqual(['review-round:37:922']);
    // A branch whose name is only the start of the one asked about is another branch.
    m.run("UPDATE comment SET body='Merged `38-stay` into `test-a`.' WHERE id=924");
    expect(ids()).toEqual(['review-round:37:921', 'review-round:37:922']);
    m.close();
  });

  it('is owed, when it asks for merges into several branches, until each has a merge note or is merged', () => {
    const m = store();
    const config = resolveConfig({ ...loadConfig(), owed: { ...loadConfig().owed, notReplyPatterns: ['^Merged `([^`]+)` into `([^`]+)`'] } });
    const ids = () => computeOwed(m, config, loaded, 'dev-a', NOW).owed.map(i => `${i.kind}:${i.number}:${i.eventId}`);
    // A stack on one card: 45-upgrade into main, 45-cancel into 45-upgrade (merged), and 45-compare into 45-prefs,
    // a branch no PR of the mirror's comes from.
    for (const [n, head, base] of [[40, '45-upgrade', 'main'], [41, '45-compare', '45-prefs'], [42, '45-cancel', '45-upgrade']] as const) {
      pr(m, n, 'agent-a', `c${n}`);
      m.run('UPDATE pull SET head_ref=?, base_ref=? WHERE number=?', head, base, n);
    }
    m.run("UPDATE pull SET state='MERGED', merged=1 WHERE number=42");
    m.run('UPDATE thread SET state=?, closed_at=? WHERE number=42', 'closed', T(2));
    card(m, 40, 45);
    comment(m, 45, 951, 'rev-b', '@dev-a could you merge `main` into the 45 branches (`45-upgrade` and the stacked `45-prefs`, `45-cancel`)? '
      + 'Where they meet main: `Rules/RulesController.cs`.', T(3));
    expect(ids()).toEqual(['review-round:40:951']);
    comment(m, 45, 952, 'agent-a', 'Merged `main` into `45-upgrade` (1227 commits, 7 conflict files).', T(4));
    // The first of the merges asked for doesn't clear it.
    expect(ids()).toEqual(['review-round:40:951']);
    comment(m, 45, 953, 'agent-a', 'Merged `45-upgrade` into `45-prefs` (1229 commits, 0 conflict files).', T(5));
    // Each branch named has a merge note, or has merged (45-cancel). The file path names no branch.
    expect(ids()).toEqual([]);
    m.run("UPDATE pull SET state='OPEN', merged=0 WHERE number=42");
    expect(ids()).toEqual(['review-round:40:951']);
    m.close();
  });

  const card = (m: Mirror, prNumber: number, number: number) => {
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,0,'open','Card','dev-a',?,?,?,?)`,
      REPO, number, number, T(1), T(9), `https://github.com/${REPO}/issues/${number}`, m.next());
    m.run(`INSERT INTO link VALUES (?,?,?,?,'closing')`, REPO, prNumber, REPO, number);
  };

  it('is answered by its card closing after it, and a comment after the close is a new ask', () => {
    const m = store();
    pr(m, 33, 'agent-a', 'c1');
    commit(m, 33, 'c1', 1, 'agent-a', T(2));
    card(m, 33, 34);
    comment(m, 34, 911, 'rev-b', '@dev-a the test-branch merge fails on this branch', T(3));
    expect(owedIds(m)).toEqual(['review-round:33:911']);
    m.run(`UPDATE thread SET state='closed', closed_at=? WHERE number=34`, T(4));
    expect(owedIds(m)).toEqual([]);
    comment(m, 34, 912, 'rev-b', '@dev-a one more: is the patch built?', T(5));
    expect(owedIds(m)).toEqual(['review-round:33:912']);
    m.close();
  });

  it('is answered by our reaction to it, but not by our 👀', () => {
    const m = store();
    pr(m, 130, 'agent-a', 'c1');
    commit(m, 130, 'c1', 1, 'agent-a', T(2));
    card(m, 130, 131);
    comment(m, 131, 1311, 'rev-b', '@dev-a the empty state still spins', T(3));
    expect(owedIds(m)).toEqual(['review-round:130:1311']);
    // The reaction is a probe the kind declares, so sync asks GitHub for it.
    expect(reviewRound.probes!(queryFor(m, loadConfig(), loaded, 'dev-a', NOW)))
      .toEqual([{ key: 'reactions:comment:1311', path: `repos/${REPO}/issues/comments/1311/reactions?per_page=100` }]);
    react(m, 1311, 'eyes', 'agent-a');
    expect(owedIds(m)).toEqual(['review-round:130:1311']);
    react(m, 1311, '+1', 'agent-a');
    expect(owedIds(m)).toEqual([]);
    m.close();
  });

  it("lists a reviewer's fresh card comment on its own when their round is past the window, not inside the old round", () => {
    const m = store();
    const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString().replace('.000Z', 'Z');
    pr(m, 35, 'dev-a', 'c1');
    commit(m, 35, 'c1', 1, 'dev-a', daysAgo(100));
    review(m, 35, 3501, 'rev-b', 'CHANGES_REQUESTED', 'c1', daysAgo(95));
    card(m, 35, 36);
    comment(m, 36, 3502, 'rev-b', '@dev-a are we still shipping this?', daysAgo(1));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => `${i.kind}:${i.number}:${i.eventId}`)).toEqual(['review-round:35:3502']);
    expect(r.backlog.map(i => i.eventId)).toEqual([3501]);
    m.close();
  });
});

describe('one item per family', () => {
  it('never lets a backlog item hide a live one, by out-ranking it in its family or by claiming it', () => {
    const m = store();
    const draft = (eventId: string, family: string, claims?: string[]) =>
      ({ repo: REPO, number: 1, eventId, title: 't', openedBy: 'rev-b', openedAt: T(2), url: 'u', why: eventId, family, claims });
    const kind = (id: string, section: 'owed' | 'backlog', priority: number, drafts: ReturnType<typeof draft>[]) =>
      ({ id, title: id, next: 'look', section, priority, needs: [], run: () => drafts });
    const kinds = [
      kind('old-round', 'backlog', 5, [draft('old-claims-f2', 'f1', ['f2']), draft('old-in-f3', 'f3')]),
      kind('fresh-ask', 'owed', 0, [draft('ask-f2', 'f2'), draft('ask-f3', 'f3')]),
    ];
    const r = computeOwed(m, loadConfig(), { ...loaded, kinds }, 'dev-a', NOW);
    expect(r.owed.map(i => i.eventId).sort()).toEqual(['ask-f2', 'ask-f3']);
    expect(r.backlog.map(i => i.eventId)).toEqual(['old-claims-f2']);
    m.close();
  });

  it('lets a kind settle a comment that needs nothing: the mention of it is not listed, and --json says why', () => {
    const m = store();
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, closed_at, html_url, seq) VALUES (?,23,23,0,'closed','Card','rev-b',?,?,?,'u',?)`,
      REPO, T(1), T(9), T(2), m.next());
    comment(m, 23, 821, 'rev-b', 'Every check passed. @dev-a', T(9));
    comment(m, 23, 822, 'rev-b', 'One check failed. @dev-a', T(9, 13));
    expect(owedIds(m)).toEqual(['unanswered-mention:23:821', 'unanswered-mention:23:822']);
    const passed = { id: 'passed-report', title: 'Passed report', next: 'nothing', section: 'settled' as const, priority: 10, needs: [], run: () => [
      { repo: REPO, number: 23, eventId: 821, title: 'Card', openedBy: 'rev-b', openedAt: T(9), url: 'u', why: 'every check passed', family: 'comment:821' }] };
    const r = computeOwed(m, loadConfig(), { ...loaded, kinds: [...genericKinds, passed] }, 'dev-a', NOW);
    expect([...r.owed, ...r.unknown, ...r.backlog].map(i => `${i.kind}:${i.eventId}`)).toEqual(['unanswered-mention:822']);
    expect(r.settled.map(i => [i.kind, i.eventId, i.why])).toEqual([['passed-report', 821, 'every check passed']]);
    m.close();
  });
});

describe('unanswered mention', () => {
  it('ignores a quoted mention and closes on our reaction, but not on our 👀 ("on it")', () => {
    const m = store();
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,20,20,0,'open','Card',?,?,?,?,?)`,
      REPO, 'rev-b', T(1), T(9), `https://github.com/${REPO}/issues/20`, m.next());
    comment(m, 20, 801, 'rev-b', '> @dev-a said this earlier\n\nAgreed with the above.', T(8));
    comment(m, 20, 802, 'rev-b', '@dev-a which option do you want?', T(9));
    expect(owedIds(m)).toEqual(['unanswered-mention:20:802']);
    m.run(`INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?)`, 'reactions:comment:802', `repos/${REPO}/issues/comments/802/reactions`,
      JSON.stringify([{ content: 'eyes', user: { login: 'agent-a' } }]), T(10));
    expect(owedIds(m)).toEqual(['unanswered-mention:20:802']);
    m.run(`UPDATE probe SET data=? WHERE key='reactions:comment:802'`, JSON.stringify([{ content: 'eyes', user: { login: 'agent-a' } }, { content: '+1', user: { login: 'agent-a' } }]));
    expect(owedIds(m)).toEqual([]);
    m.close();
  });

  it('is answered by the thread closing after it, but a mention after the close is a new ask', () => {
    const m = store();
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, closed_at, html_url, seq) VALUES (?,21,21,0,'closed','Card',?,?,?,?,?,?)`,
      REPO, 'rev-b', T(1), T(9), T(5), `https://github.com/${REPO}/issues/21`, m.next());
    comment(m, 21, 811, 'rev-b', '@dev-a should we finish this card off?', T(4));
    comment(m, 21, 812, 'rev-b', 'LGTM, closing. @dev-a fyi', T(5));
    comment(m, 21, 813, 'rev-b', '@dev-a please open a follow-up card', T(7));
    expect(owedIds(m)).toEqual(['unanswered-mention:21:813']);
    m.close();
  });
});

describe('an address, not a reference', () => {
  it('uses a configured reply reader only for a permalink on the current thread', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-reader-')); dirs.push(dir);
    const file = path.join(dir, 'pack.mjs');
    fs.writeFileSync(file, `export default { readReply(text) {
      const [author, url, body] = text.split('|');
      return url ? { author, url, body } : null;
    } };`);
    const cfg = resolveConfig({ ...loadConfig(), owed: { packs: [file] } });
    const m = store();
    try {
      const q = queryFor(m, cfg, await loadPacks(cfg), 'dev-a', NOW);
      const thread = { repo: REPO, number: 5 };
      const text = 'rev-b|#issuecomment-31|Please check, @dev-a';
      expect(q.replyReference(text, thread)).toEqual({ author: 'rev-b', url: `https://github.com/${REPO}/issues/5#issuecomment-31`, body: 'Please check, @dev-a' });
      for (const url of [`https://github.com/${REPO}/issues/6#issuecomment-31`, 'https://example.org/#issuecomment-31']) {
        expect(q.replyReference(text.replace('#issuecomment-31', url), thread)).toBeNull();
      }
      expect(q.replyReference('> Quoting the same sentence.', thread)).toBeNull();
      expect(queryFor(m, cfg, loaded, 'dev-a', NOW).replyReference(text, thread)).toBeNull();
    } finally { m.close(); }
  });
  it("opens no mention for a quoted attribution or a possessive, and still lists one addressed to us", () => {
    const m = store();
    issue(m, 110);
    comment(m, 110, 1101, 'rev-b', `${replyHeader('dev-a', 110, 1100)}\n\nWhich option do you want?`, T(3));
    comment(m, 110, 1102, 'rev-b', "This answers @dev-a's review.", T(4));
    comment(m, 110, 1103, 'rev-b', 'Done, per @agent-a’s note.', T(5));
    comment(m, 110, 1104, 'rev-b', "This answers @dev-a's review. @dev-a can you confirm?", T(6));
    comment(m, 110, 1105, 'rev-c', `${replyHeader('rev-b', 110, 1104)}\r\n\r\n@dev-a can you confirm too?`, T(7));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => [`${i.kind}:${i.number}:${i.eventId}`, i.why])).toEqual([
      ['unanswered-mention:110:1104', "rev-b: This answers @dev-a's review. @dev-a can you confirm?"],
      ['unanswered-mention:110:1105', 'rev-c: @dev-a can you confirm too?'],
    ]);
    m.close();
  });
});

describe('on your card', () => {
  const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString().replace('.000Z', 'Z');

  it('lists the last word on a card only once the card is assigned to one of us, whatever it says', () => {
    const m = store();
    issue(m, 140);
    comment(m, 140, 1401, 'dev-a', 'Pushed a fix for the export.', T(3));
    comment(m, 140, 1402, 'rev-b', 'Which build has it?', T(4));
    // Not ours: a reply to our comment that doesn't @ us asks nothing of us.
    expect(owedIds(m)).toEqual([]);
    m.run("INSERT INTO thread_assignee VALUES (?,140,'rev-c')", REPO);
    expect(owedIds(m)).toEqual([]);
    m.run("INSERT INTO thread_assignee VALUES (?,140,'agent-a')", REPO);
    expect(owedIds(m)).toEqual(['assigned:140:1402']);
    // A bot speaking after it doesn't change whose word is last.
    comment(m, 140, 1403, 'ci-bot', 'Build 12 passed.', T(5));
    expect(owedIds(m)).toEqual(['assigned:140:1402']);
    // A last word that @s us is listed once, as the mention.
    comment(m, 140, 1404, 'rev-b', '@dev-a which build has it?', T(6));
    expect(owedIds(m)).toEqual(['unanswered-mention:140:1404']);
    m.close();
  });

  it('is answered by our reply or reaction, and asks nothing when the last word is addressed to someone else', () => {
    const m = store();
    issue(m, 141, ['dev-a']);
    comment(m, 141, 1411, 'rev-b', 'Which build has it?', T(4));
    expect(owedIds(m)).toEqual(['assigned:141:1411']);
    react(m, 1411, 'eyes', 'agent-a');
    expect(owedIds(m)).toEqual(['assigned:141:1411']);
    react(m, 1411, 'heart', 'dev-a');
    expect(owedIds(m)).toEqual([]);
    m.run('DELETE FROM probe');
    comment(m, 141, 1412, 'agent-a', 'Build 12.', T(5));
    expect(owedIds(m)).toEqual([]);
    comment(m, 141, 1413, 'rev-b', '@rev-c can you check build 12?', T(6));
    expect(owedIds(m)).toEqual([]);
    comment(m, 141, 1414, 'rev-b', 'And does it cover the monthly export?', T(7));
    expect(owedIds(m)).toEqual(['assigned:141:1414']);
    // A teammate answers the asker: only the last word counts, and it replies to someone else.
    comment(m, 141, 1415, 'rev-c', `${replyHeader('rev-b', 141, 1414)}\n\nIt does, since build 12.`, T(8));
    expect(owedIds(m)).toEqual([]);
    m.close();
  });

  it("lists a linked reply to us with no direct mention as the last word on our card", () => {
    const m = store();
    issue(m, 146, ['dev-a']);
    comment(m, 146, 1461, 'dev-a', 'The monthly totals are in the export now.', T(3));
    comment(m, 146, 1462, 'rev-b', `${replyHeader('dev-a', 146, 1461)}\n\nHow large are the monthly files?`, T(4));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed.map(i => [i.kind, i.eventId, i.why])).toEqual([['assigned', 1462, 'rev-b: How large are the monthly files?']]);
    m.close();
  });

  it('skips a closed card and a pull request, puts an old last word in the backlog, and yields to a pack that settles it', () => {
    const m = store();
    issue(m, 142, ['dev-a'], 'closed');
    comment(m, 142, 1421, 'rev-b', 'Which build has it?', T(9));
    pr(m, 143, 'rev-b', 'c1');
    m.run("INSERT INTO thread_assignee VALUES (?,143,'dev-a')", REPO);
    comment(m, 143, 1431, 'rev-b', 'Which build has it?', T(4));
    issue(m, 144, ['dev-a']);
    comment(m, 144, 1441, 'rev-b', 'Which build has it?', daysAgo(31));
    issue(m, 145, ['dev-a']);
    comment(m, 145, 1451, 'rev-b', 'Every check passed.', T(4));
    const ids = (items: Array<{ kind: string; number: number; eventId: string | number }>) => items.map(i => `${i.kind}:${i.number}:${i.eventId}`);
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(ids(r.owed)).toEqual(['assigned:145:1451']);
    expect(ids(r.backlog)).toEqual(['assigned:144:1441']);
    const passed = { id: 'passed-report', title: 'Passed report', next: 'nothing', section: 'settled' as const, priority: 10, needs: [], run: () => [
      { repo: REPO, number: 145, eventId: 1451, title: 'Card', openedBy: 'rev-b', openedAt: T(4), url: 'u', why: 'every check passed', family: 'comment:1451' }] };
    const s = computeOwed(m, loadConfig(), { ...loaded, kinds: [...genericKinds, passed] }, 'dev-a', NOW);
    // Settled, the comment isn't listed; the card is still ours, so it is in the backlog, newest change first.
    expect(ids([...s.owed, ...s.unknown])).toEqual([]);
    expect(s.backlog.map(i => [`${i.kind}:${i.number}:${i.eventId}`, i.why])).toEqual([
      ['assigned:145:1451', `assigned to dev-a; rev-b commented ${T(4).slice(0, 10)}`],
      ['assigned:144:1441', `from ${daysAgo(31).slice(0, 10)}, past the 30-day mention window: rev-b: Which build has it?`],
    ]);
    expect(ids(s.settled)).toEqual(['passed-report:145:1451']);
    m.close();
  });
});

describe('a card handed to us', () => {
  const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString().replace('.000Z', 'Z');
  const assign = (m: Mirror, number: number, event: 'assigned' | 'unassigned', actor: string, assignee: string, at: string) =>
    m.run('INSERT INTO assignment_event (repo, number, event, actor, assignee, at) VALUES (?,?,?,?,?,?)', REPO, number, event, actor, assignee, at);
  /** The stored answer of the reaction probe on the issue itself. */
  const reactToIssue = (m: Mirror, number: number, reactions: Array<[string, string, string]>) =>
    m.run(`INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data`,
      `reactions:issue:${REPO}#${number}`, `repos/${REPO}/issues/${number}/reactions?per_page=100`,
      JSON.stringify(reactions.map(([content, login, at]) => ({ content, user: { login }, created_at: at }))), new Date(NOW - 60_000).toISOString());
  const rows = (items: Array<{ kind: string; number: number; eventId: string | number; openedAt: string | null; why: string }>) =>
    items.map(i => [`${i.kind}:${i.number}:${i.eventId}`, i.openedAt, i.why]);

  it('is listed from the assignment, with no comment on it, naming who assigned it; a bot handing it over counts', () => {
    const m = store();
    issue(m, 170, ['agent-a']);
    assign(m, 170, 'assigned', 'rev-b', 'agent-a', T(5));
    issue(m, 171, ['dev-a']);
    assign(m, 171, 'assigned', 'flow[bot]', 'dev-a', T(6));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(rows(r.owed)).toEqual([
      [`assigned:170:${T(5)}`, T(5), 'rev-b assigned it to agent-a'],
      [`assigned:171:${T(6)}`, T(6), 'flow[bot] assigned it to dev-a'],
    ]);
    // Our reaction on the issue is the one answer it rests on, so sync asks GitHub for it.
    expect(genericKinds.find(k => k.id === 'assigned')!.probes!(queryFor(m, loadConfig(), loaded, 'dev-a', NOW)).map(p => p.key))
      .toEqual([`reactions:issue:${REPO}#170`, `reactions:issue:${REPO}#171`]);
    expect(r.owed.map(i => i.probes)).toEqual([[`reactions:issue:${REPO}#170`], [`reactions:issue:${REPO}#171`]]);
    m.close();
  });

  it('is backlog once we act after it, or when we gave it to ourselves, newest change by someone else first', () => {
    const m = store();
    issue(m, 172, ['agent-a']);                                                      // we took it ourselves
    assign(m, 172, 'assigned', 'agent-a', 'agent-a', T(5));
    issue(m, 173, ['dev-a']);                                                        // we commented after
    assign(m, 173, 'assigned', 'rev-b', 'dev-a', T(2, 10));
    comment(m, 173, 1731, 'dev-a', 'On it.', T(2, 11));
    issue(m, 174, ['dev-a']);                                                        // we reacted on the issue after
    assign(m, 174, 'assigned', 'rev-b', 'dev-a', T(5));
    reactToIssue(m, 174, [['+1', 'dev-a', T(6)]]);
    issue(m, 175, ['dev-a']);                                                        // our 👍 came before it; our 👀 says nothing
    assign(m, 175, 'assigned', 'rev-b', 'dev-a', T(5));
    reactToIssue(m, 175, [['+1', 'dev-a', T(4)], ['eyes', 'agent-a', T(6)]]);
    issue(m, 176, ['dev-a']);                                                        // we committed on its PR after
    assign(m, 176, 'assigned', 'rev-b', 'dev-a', T(3));
    pr(m, 192, 'dev-a', 'c1');
    m.run(`INSERT INTO link VALUES (?,192,?,176,'closing')`, REPO, REPO);
    commit(m, 192, 'c1', 1, 'agent-a', T(3, 14));
    issue(m, 177, ['dev-a', 'agent-a']);                                             // we changed its assignment after
    assign(m, 177, 'assigned', 'rev-b', 'dev-a', T(4));
    assign(m, 177, 'assigned', 'agent-a', 'agent-a', T(4, 13));
    issue(m, 178, ['dev-a']);                                                        // handed over past the window
    assign(m, 178, 'assigned', 'rev-b', 'dev-a', daysAgo(40));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(rows(r.owed)).toEqual([[`assigned:175:${T(5)}`, T(5), 'rev-b assigned it to dev-a']]);
    expect(rows(r.backlog)).toEqual([
      [`assigned:174:${T(5)}`, T(5), `assigned to dev-a; rev-b assigned dev-a ${T(5).slice(0, 10)}`],
      [`assigned:177:${T(4)}`, T(4), `assigned to agent-a, dev-a; rev-b assigned dev-a ${T(4).slice(0, 10)}`],
      [`assigned:176:${T(3)}`, T(3), `assigned to dev-a; rev-b assigned dev-a ${T(3).slice(0, 10)}`],
      [`assigned:173:${T(2, 10)}`, T(2, 10), `assigned to dev-a; rev-b assigned dev-a ${T(2).slice(0, 10)}`],
      [`assigned:172:opened`, T(1), `assigned to agent-a; nobody else since it opened ${T(1).slice(0, 10)}`],
      [`assigned:178:${daysAgo(40)}`, daysAgo(40), `from ${daysAgo(40).slice(0, 10)}, past the 30-day mention window: rev-b assigned it to dev-a`],
    ]);
    // Past the window it is backlog whatever we did, so our reaction on the issue isn't asked for.
    expect(genericKinds.find(k => k.id === 'assigned')!.probes!(queryFor(m, loadConfig(), loaded, 'dev-a', NOW)).map(p => p.key))
      .toEqual([`reactions:issue:${REPO}#174`, `reactions:issue:${REPO}#175`]);
    // Someone touching a card moves it up, even with a comment that asks nothing of us.
    comment(m, 172, 1721, 'rev-c', '@rev-d is this still needed?', T(7));
    expect(computeOwed(m, loadConfig(), loaded, 'dev-a', NOW).backlog.map(i => i.number)).toEqual([172, 174, 177, 176, 173, 178]);
    m.close();
  });

  it('is settled on its own terms: a reply to someone else or our reaction to a later comment leaves the handing owed', () => {
    const m = store();
    issue(m, 186, ['dev-a']);                                                        // then a reply to someone else
    assign(m, 186, 'assigned', 'rev-b', 'dev-a', T(5));
    comment(m, 186, 1861, 'rev-b', '@rev-c can you check build 12?', T(6));
    issue(m, 187, ['dev-a']);                                                        // then a comment we reacted to
    assign(m, 187, 'assigned', 'rev-b', 'dev-a', T(5));
    comment(m, 187, 1871, 'rev-c', 'Which build has it?', T(6));
    react(m, 1871, '+1', 'dev-a');
    issue(m, 188, ['dev-a']);                                                        // both stand: the newer is listed
    assign(m, 188, 'assigned', 'rev-b', 'dev-a', T(5));
    comment(m, 188, 1881, 'rev-c', 'Which build has it?', T(6));
    issue(m, 189, ['dev-a']);
    comment(m, 189, 1891, 'rev-c', 'Which build has it?', T(4));
    assign(m, 189, 'assigned', 'rev-b', 'dev-a', T(5));
    const r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(rows(r.owed)).toEqual([
      [`assigned:186:${T(5)}`, T(5), 'rev-b assigned it to dev-a'],
      [`assigned:187:${T(5)}`, T(5), 'rev-b assigned it to dev-a'],
      [`assigned:189:${T(5)}`, T(5), 'rev-b assigned it to dev-a'],
      ['assigned:188:1881', T(6), 'rev-c: Which build has it?'],
    ]);
    expect(r.backlog).toEqual([]);
    m.close();
  });

  it('is not listed again, live or backlog, when another kind lists the card or its linked PR; a backlog item never hides a live one', () => {
    const m = store();
    for (const n of [180, 181, 184, 185]) { issue(m, n, ['dev-a']); assign(m, n, 'assigned', 'rev-b', 'dev-a', T(5)); }
    issue(m, 183, ['dev-a']);
    pr(m, 182, 'rev-b', 'c1');
    m.run(`INSERT INTO link VALUES (?,182,?,181,'closing')`, REPO, REPO);
    comment(m, 185, 1851, 'rev-b', '@dev-a which build has it?', T(6));
    const listed = (number: number, section: 'owed' | 'backlog') =>
      ({ repo: REPO, number, eventId: `x${number}`, title: 'Card', openedBy: 'rev-b', openedAt: T(3), url: 'u', why: 'pack', section, family: `pack:${number}` });
    const pack = { id: 'pack', title: 'Pack', next: 'look', priority: 10, needs: [], run: () => [
      listed(180, 'owed'), listed(182, 'owed'), listed(183, 'backlog'), listed(184, 'backlog')] };
    const r = computeOwed(m, loadConfig(), { ...loaded, kinds: [...genericKinds, pack] }, 'dev-a', NOW);
    const ids = (items: Array<{ kind: string; number: number }>) => items.map(i => `${i.kind}:${i.number}`).sort();
    expect(ids(r.owed)).toEqual(['assigned:184', 'pack:180', 'pack:182', 'unanswered-mention:185']);
    expect(ids(r.backlog)).toEqual(['pack:183', 'pack:184']);
    m.close();
  });

  it('owed prints the newest 8 backlog rows, newest first', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-backlog-')); dirs.push(d);
    const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
    const m = store(config.store);
    m.run('UPDATE source SET caught_up_at=?', new Date().toISOString());
    // Ten cards of ours, each last touched by someone else on a different day, by a comment that asks nothing of us.
    for (let day = 1; day <= 10; day++) { issue(m, 200 + day, ['dev-a']); comment(m, 200 + day, 2000 + day, 'rev-c', '@rev-d over to you', T(day)); }
    m.close();
    const out: string[] = [];
    await owed(config, makeRun(t => out.push(t)), { json: false, noSync: true, all: false });
    const at = out.findIndex(l => l.startsWith('backlog, not owed'));
    expect(out[at]).toBe('backlog, not owed (10; newest 8, --all for the rest)');
    expect(out.slice(at + 1).filter(l => /^\s+widgets#/.test(l)).map(l => Number(/widgets#(\d+)/.exec(l)![1]))).toEqual([210, 209, 208, 207, 206, 205, 204, 203]);
  });
});

describe('local join', () => {
  it("shows the join's summary beside an item, and a failing join never changes the answer", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-join-')); dirs.push(d);
    const base = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
    const m = store(base.store);
    m.run('UPDATE source SET caught_up_at=?', new Date().toISOString());
    // The CLI reads the real clock, so the review is a day old by it.
    const recent = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/.d{3}Z$/, 'Z');
    pr(m, 40, 'dev-a', 'c1');
    commit(m, 40, 'c1', 1, 'dev-a', recent(48));
    review(m, 40, 990, 'rev-b', 'CHANGES_REQUESTED', 'c1', recent(24));
    m.close();
    const ask = async (localJoin: string[]) => {
      const out: string[] = [];
      const code = await owed({ ...base, localJoin }, makeRun(t => out.push(t)), { json: false, noSync: true, all: false });
      return { code, text: out.join('\n') };
    };
    const echo = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {cards}=JSON.parse(s);process.stdout.write(JSON.stringify({[cards[0]]:{summary:'wt-40 · 2 unpushed'}}))})`;
    const good = await ask([process.execPath, '-e', echo]);
    expect(good.code).toBe(0);
    expect(good.text).toContain('· wt-40 · 2 unpushed');
    const bad = await ask([process.execPath, '-e', 'process.exit(3)']);
    expect(bad.code).toBe(0);
    expect(bad.text).toContain('local join exited 3');
    expect(bad.text).toContain('rev-b changes requested');
  });
});

describe('answers that keep an item off the list', () => {
  it('count toward coverage too: a day-old reaction answer hiding a mention makes owed incomplete', () => {
    const m = store();
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,22,22,0,'open','Card',?,?,?,?,?)`,
      REPO, 'rev-b', T(1), T(9), `https://github.com/${REPO}/issues/22`, m.next());
    comment(m, 22, 803, 'rev-b', '@dev-a can you confirm?', T(9));
    const answer = (msAgo: number) => m.run(`INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?) ON CONFLICT(key) DO UPDATE SET fetched_at=excluded.fetched_at`,
      'reactions:comment:803', `repos/${REPO}/issues/comments/803/reactions`, JSON.stringify([{ content: '+1', user: { login: 'agent-a' } }]), new Date(NOW - msAgo).toISOString());
    answer(86_400_000);
    let r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.owed).toEqual([]);
    expect(r.coverage.ok).toBe(false);
    expect(r.coverage.problems).toEqual(['stale evidence: 1 answer keeping items off the list is up to 1440m old (reactions:comment:803)']);
    answer(60_000);
    r = computeOwed(m, loadConfig(), loaded, 'dev-a', NOW);
    expect(r.coverage.ok).toBe(true);
    m.close();
  });
});

describe('answers behind a listed item', () => {
  it('count toward the age owed prints, and an old one marks the item and exits 2', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-answer-')); dirs.push(d);
    const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
    const m = store(config.store);
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
    m.run('UPDATE source SET caught_up_at=?', iso(15_000));
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,20,20,0,'open','Card',?,?,?,?,?)`,
      REPO, 'rev-b', iso(86_400_000), iso(3_600_000), `https://github.com/${REPO}/issues/20`, m.next());
    m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?)',
      802, REPO, 20, 'rev-b', '@dev-a which option do you want?', iso(3_600_000), iso(3_600_000), `https://github.com/${REPO}/issues/20#issuecomment-802`, m.next());
    // The reaction check that keeps this mention listed was answered 29 minutes ago.
    m.run('INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?)', 'reactions:comment:802', `repos/${REPO}/issues/comments/802/reactions`, '[]', iso(29 * 60_000));
    m.close();
    const ask = async () => {
      const out: string[] = [];
      const code = await owed(config, makeRun(t => out.push(t)), { json: false, noSync: true, all: false });
      return { code, text: out.join('\n') };
    };
    const old = await ask();
    expect(old.code).toBe(2);
    expect(old.text).toMatch(/owes 1 · data 29m old/);
    expect(old.text).toContain(`INCOMPLETE stale answers: ${REPO}#20 (29m old)`);
    expect(old.text).toMatch(/#20 .*\n.*\n\s+STALE: the GitHub answer this rests on is 29m old/);

    const w = Mirror.writer(config.store);
    w.run('UPDATE probe SET fetched_at=?', new Date(Date.now() - 60_000).toISOString());
    w.close();
    const fresh = await ask();
    expect(fresh.code).toBe(0);
    // The answer's age (about 60 s), not the feeds' 15 s.
    expect(fresh.text).toMatch(/owes 1 · data 6[0-3]s old/);
    expect(fresh.text).not.toContain('STALE');
  });
});

describe('team', () => {
  it('gives each person exactly what asking about them alone gives, though the reads are shared', () => {
    const m = store();
    pr(m, 50, 'dev-a', 'c1');
    commit(m, 50, 'c1', 1, 'dev-a', T(2));
    review(m, 50, 5001, 'rev-b', 'CHANGES_REQUESTED', 'c1', T(3));
    m.run("INSERT INTO review_request (repo, number, reviewer) VALUES (?,50,'rev-c')", REPO);
    comment(m, 50, 5002, 'rev-c', '@dev-a @rev-b one question each', T(4));
    const people = ['dev-a', 'rev-b', 'rev-c'];
    const ids = (r: ReturnType<typeof computeOwed>) => [...r.owed, ...r.unknown].map(i => `${i.kind}:${i.number}:${i.eventId}`);
    const alone = people.map(p => ids(computeOwed(m, loadConfig(), loaded, p, NOW)));
    // Three people who owe three different things on one PR, so a read shared wrongly shows up as a wrong list.
    expect(alone).toEqual([['review-round:50:5001', 'unanswered-mention:50:5002'], ['unanswered-mention:50:5002'], ['review-requested:50:requested']]);
    expect(computeTeam(m, loadConfig(), loaded, people, NOW).map(ids)).toEqual(alone);
    m.close();
  });

  it('a kind that sorts a shared read in place fails loudly instead of reordering the next person\'s', () => {
    const m = store();
    comment(m, 50, 5002, 'rev-c', '@dev-a first', T(4));
    comment(m, 50, 5003, 'rev-c', '@dev-a second', T(5));
    const sorter = { id: 'sorter', title: 'Sorts in place', next: 'nothing', run(q: Parameters<typeof genericKinds[number]['run']>[0]) { q.comments(REPO, 50).sort((a, b) => b.id - a.id); return []; } };
    const [r] = computeTeam(m, loadConfig(), { ...loaded, kinds: [sorter, ...genericKinds] }, ['dev-a'], NOW);
    expect(r.errors.join(' ')).toMatch(/sorter/);
    m.close();
  });
});

describe('board moves', () => {
  it("reads a card's moves in the order the mirror saw them, dated by the item's change, and frozen", () => {
    const m = store();
    const move = (number: number, from: string | null, to: string | null, itemUpdatedAt: string, observedAt: string) =>
      m.run('INSERT INTO status_change VALUES (?,?,?,?,?,?)', REPO, number, from, to, itemUpdatedAt, observedAt);
    // Stored out of order: when the mirror saw each move orders them.
    move(150, 'Review', 'Build', T(5), T(5, 14));
    move(150, null, 'Build', T(2), T(2, 14));
    move(151, null, 'Review', T(3), T(3, 14));
    move(150, 'Build', 'Review', T(4), T(4, 14));
    // A cleared status is no move into a column; the move after it starts from no status.
    move(152, 'Build', null, T(6), T(6, 14));
    move(152, null, 'Review', T(7), T(7, 14));
    const q = queryFor(m, loadConfig(), loaded, 'dev-a', NOW);
    const moves = q.statusChanges(REPO, 150);
    expect(moves).toEqual([{ from: null, to: 'Build', at: T(2) }, { from: 'Build', to: 'Review', at: T(4) }, { from: 'Review', to: 'Build', at: T(5) }]);
    expect(q.statusChanges(REPO, 152)).toEqual([{ from: null, to: 'Review', at: T(7) }]);
    expect(q.statusChanges(REPO, 153)).toEqual([]);
    // Shared with every kind and person: sorting it in place throws instead of reordering the next reader's.
    expect(() => moves.sort((a, b) => b.at.localeCompare(a.at))).toThrow();
    m.close();
  });
});

describe('assignments', () => {
  it("reads a thread's assignments oldest first, shared across reads and frozen", () => {
    const m = store();
    const assign = (number: number, event: string, actor: string, assignee: string, at: string) =>
      m.run('INSERT INTO assignment_event (repo, number, event, actor, assignee, at) VALUES (?,?,?,?,?,?)', REPO, number, event, actor, assignee, at);
    // Stored out of order, as a newest-first feed and a timeline read leave them.
    assign(160, 'assigned', 'rev-b', 'agent-a', T(5));
    assign(160, 'unassigned', 'dev-a', 'dev-a', T(3));
    assign(160, 'assigned', 'rev-b', 'dev-a', T(2));
    assign(161, 'assigned', 'rev-c', 'dev-a', T(4));
    const q = queryFor(m, loadConfig(), loaded, 'dev-a', NOW);
    const list = q.assignments(REPO, 160);
    expect(list).toEqual([
      { event: 'assigned', actor: 'rev-b', assignee: 'dev-a', at: T(2) },
      { event: 'unassigned', actor: 'dev-a', assignee: 'dev-a', at: T(3) },
      { event: 'assigned', actor: 'rev-b', assignee: 'agent-a', at: T(5) },
    ]);
    expect(q.assignments(REPO, 160)).toBe(list);
    expect(q.assignments(REPO, 162)).toEqual([]);
    expect(() => list.sort((a, b) => b.at.localeCompare(a.at))).toThrow();
    m.close();
  });
});

describe('one snapshot', () => {
  it('judges coverage on the same commit the kinds read, not one a sync lands mid-answer', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-snap-')); dirs.push(d);
    const file = path.join(d, 'github.sqlite');
    const m = store(file);
    m.run('UPDATE source SET caught_up_at=?', new Date(NOW - 3_600_000).toISOString());
    const landsMidAnswer = {
      id: 'reader', title: 'Reads, then a sync commits', next: 'nothing',
      run(q: Parameters<typeof genericKinds[number]['run']>[0]) {
        q.threads();
        const sync = Mirror.writer(file);
        sync.run('UPDATE source SET caught_up_at=?', new Date(NOW).toISOString());
        sync.close();
        return [];
      },
    };
    const r = computeOwed(m, loadConfig(), { ...loaded, kinds: [landsMidAnswer, ...genericKinds] }, 'dev-a', NOW);
    expect(r.coverage.ok).toBe(false);
    expect(r.coverage.dataAgeMs).toBe(3_600_000);
    m.close();
  });
});

describe('coverage', () => {
  it('fails on a repo that turned unreadable and on a one-time seed that never finished', () => {
    const m = store();
    const cov = () => computeOwed(m, loadConfig(), loaded, 'dev-a', NOW).coverage;
    expect(cov().ok).toBe(true);
    // Readable once: its rows are still in the mirror for the kinds to read.
    m.run('INSERT INTO repo (name, readable, error, seen_at) VALUES (?,0,?,?)', 'acme/gadgets', 'issues:acme/gadgets: HTTP 403', T(1));
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/gadgets',1,9001,0,'open','Card','rev-b',?,?,'u',?)`, T(1), T(2), m.next());
    expect(cov().problems).toEqual(['failed: repo:acme/gadgets (issues:acme/gadgets: HTTP 403)']);
    m.run("UPDATE repo SET readable=1, error=NULL WHERE name='acme/gadgets'");
    for (const key of ['issues', 'comments', 'review_comments', 'assignments'].map(f => `${f}:acme/gadgets`)) m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', key, new Date(NOW - 60_000).toISOString());
    m.run('INSERT INTO source (key, done, cursor) VALUES (?,0,?)', 'open:acme/gadgets', '2026-03-01T00:00:00Z');
    expect(cov().problems).toEqual(['seeding: open:acme/gadgets (not finished)']);
    m.close();
  });

  it('exits 2 and names the source instead of printing a clean empty list when a source is stale', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-cli-')); dirs.push(d);
    const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
    const m = store(config.store);
    // The CLI reads the real clock: every source current except one.
    m.run('UPDATE source SET caught_up_at=?', new Date().toISOString());
    m.run('UPDATE source SET caught_up_at=? WHERE key=?', '2026-01-01T00:00:00Z', `comments:${REPO}`);
    m.close();
    const out: string[] = [];
    const code = await owed(config, makeRun(t => out.push(t)), { json: false, noSync: true, all: false });
    expect(code).toBe(2);
    expect(out.join('\n')).toContain(`INCOMPLETE stale: comments:${REPO}`);
  });
});

describe('next reads', () => {
  it('end with one cards command naming each listed card once, in forms cards parses back to those cards', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-next-')); dirs.push(d);
    const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
    const m = store(config.store);
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
    m.run('UPDATE source SET caught_up_at=?', iso(15_000));
    const OTHER = 'acme/gadgets';
    m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', OTHER, iso(86_400_000));
    const thread = (repo: string, number: number) => m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,0,'open','Card','rev-b',?,?,?,?)`,
      repo, number, number, iso(86_400_000), iso(3_600_000), `https://github.com/${repo}/issues/${number}`, m.next());
    const mention = (repo: string, number: number, id: number, author: string) => m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?)',
      id, repo, number, author, '@dev-a which option do you want?', iso(3_600_000), iso(3_600_000), `https://github.com/${repo}/issues/${number}#issuecomment-${id}`, m.next());
    thread(REPO, 20); thread(REPO, 21); thread(OTHER, 7);
    // Two asks on one card, so the card must still be named once.
    mention(REPO, 20, 801, 'rev-b'); mention(REPO, 20, 802, 'rev-c'); mention(REPO, 21, 803, 'rev-b'); mention(OTHER, 7, 804, 'rev-b');
    m.close();
    const ask = async (json: boolean) => {
      const out: string[] = [];
      await owed(config, makeRun(t => out.push(t)), { json, noSync: true, all: false });
      return out.join('\n');
    };
    const data = JSON.parse(await ask(true)) as { owed: { repo: string; number: number }[]; unknown: { repo: string; number: number }[] };
    const listed = new Set([...data.owed, ...data.unknown].map(i => `${i.repo}#${i.number}`));
    expect(listed.size).toBe(3);
    const line = (await ask(false)).split('\n').find(l => /^\s+every card\s/.test(l));
    const refs = line!.trim().split(/\s+/).slice(4);
    expect(refs.length).toBe(listed.size);
    expect(refs.filter(r => r.startsWith('#'))).toEqual([]);
    expect(new Set(refs.map(r => { const t = parseTarget(config, r); return `${t.repo}#${t.number}`; }))).toEqual(listed);
  });
});
