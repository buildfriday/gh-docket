/**
 * An example owed pack: your approved pull requests that haven't merged.
 *
 * Copy it, change it, and list its path in `owed.packs`. A pack imports nothing from gh-docket. It gets a
 * read-only Query (src/owed/types.ts) and returns plain objects; docs/packs.md is the contract.
 *
 * Its two kinds share one family per PR, so a PR is listed once, under the step that comes first:
 *   - behind-base, "update the branch": approved, but the base branch has moved on. It rests on a compare
 *     that gh-docket fetches during sync (a probe), so run() itself never touches the network.
 *   - approved-unmerged, "merge": approved, not behind as far as the compare knows, and not merged.
 *
 * Setting (in `owed.settings`): `mergeAfterHours`, how long after the approval a PR is listed (default 24).
 */

const HOUR = 3_600_000;

/**
 * The approval a PR rests on: the latest one, when every reviewer's latest verdict approves. reviewDecision
 * is null on a repo without required reviews, so the reviews themselves decide; a dismissed review counts for
 * neither side. Reads from the Query are shared and frozen, so this reduces instead of sorting in place.
 */
function approval(q, pr, pull) {
  if (pull.reviewDecision && pull.reviewDecision !== 'APPROVED') return null;
  const latest = new Map();
  for (const r of q.reviews(pr.repo, pr.number)) {
    if ((r.state !== 'APPROVED' && r.state !== 'CHANGES_REQUESTED') || !r.submittedAt) continue;
    const prior = latest.get(r.author);
    if (!prior || r.submittedAt > prior.submittedAt) latest.set(r.author, r);
  }
  const verdicts = [...latest.values()];
  if (!verdicts.length || verdicts.some(r => r.state === 'CHANGES_REQUESTED')) return null;
  return verdicts.reduce((a, b) => (b.submittedAt > a.submittedAt ? b : a));
}

/** Your open, non-draft PRs approved longer ago than the setting allows. */
function approvedPrs(q) {
  const wait = Number(q.settings.mergeAfterHours ?? 24) * HOUR;
  const out = [];
  for (const pr of q.threads({ state: 'open', isPr: true })) {
    if (!q.isUs(pr.author)) continue;
    const pull = q.pull(pr.repo, pr.number);
    if (!pull || pull.draft) continue;
    const approved = approval(q, pr, pull);
    if (approved && q.now - Date.parse(approved.submittedAt) >= wait) out.push({ pr, pull, approved });
  }
  return out;
}

// The head is part of the key, so after a push the old head's answer is never read for the new one.
const compareKey = (pr, pull) => `merge-ready:compare:${pr.repo}#${pr.number}@${pull.headSha}`;
const ref = branch => encodeURIComponent(branch).replace(/%2F/g, '/');

const item = (q, { pr, approved }, why) => ({
  repo: pr.repo, number: pr.number, eventId: approved.id, title: pr.title, url: pr.url,
  openedBy: approved.author, openedAt: approved.submittedAt, related: q.cardsFor(pr.repo, pr.number),
  family: `merge-ready:${pr.repo}#${pr.number}`, why,
});

export default {
  name: 'merge-ready',
  kinds: [
    {
      id: 'behind-base', title: 'Approved, but behind its base', next: 'update the branch',
      needs: ['issues', 'detail', 'probes'], priority: 20,
      probes(q) {
        return approvedPrs(q).filter(a => a.pull.headSha && a.pull.baseRef).map(({ pr, pull }) => ({
          key: compareKey(pr, pull),
          // base...head: behind_by counts the base's commits the branch doesn't have.
          path: `repos/${pr.repo}/compare/${ref(pull.baseRef)}...${pull.headSha}?per_page=1`,
          // A compare carries every changed file's patch. Keep only what run() reads.
          fields: ['status', 'behind_by'],
        }));
      },
      run(q) {
        const items = [];
        for (const a of approvedPrs(q)) {
          if (!a.pull.headSha || !a.pull.baseRef) continue;
          const key = compareKey(a.pr, a.pull);
          // An answer that never came lists nothing here. owed reports the gap itself, because every probe a kind
          // reads is evidence, whether it lists an item or keeps one off the list.
          const behind = q.probe(key)?.data?.behind_by ?? 0;
          if (behind <= 0) continue;
          const why = `approved by ${a.approved.author}; ${a.pull.baseRef} is ${behind} commit${behind > 1 ? 's' : ''} ahead`;
          items.push({ ...item(q, a, why), probes: [key] });
        }
        return items;
      },
    },
    {
      id: 'approved-unmerged', title: 'Approved, not merged', next: 'merge',
      needs: ['issues', 'detail'], priority: 10,
      run(q) {
        return approvedPrs(q).map(a => item(q, a, `approved by ${a.approved.author}, not merged`));
      },
    },
  ],
};
