/** Every command, every flag, its exit codes and one example, for `gh-docket CMD --help`. */
export interface CommandHelp { name: string; usage: string; about: string; flags: Array<[string, string]>; exit: string; example: string }

export const COMMANDS: CommandHelp[] = [
  {
    name: 'owed', usage: 'gh-docket owed [TARGET...] [--full] [--who LOGIN] [--team] [--json] [--all] [--no-sync]',
    about: 'What people are waiting on us for, grouped by next action, with a coverage line. '
      + 'An item resting on a GitHub answer older than freshnessMs (five minutes) is marked STALE under it. '
      + 'With TARGET (the forms card takes), only what is owed on those cards, in full.',
    flags: [
      ['--full', 'under each item: the whole message it waits on, with a review\'s open comments on the code, the last two things said since, and each PR\'s '
        + 'decision, head, open threads, reviews and who is asked. The text keeps to 28,000 characters, longest messages clipped first, each naming the read that prints it whole'],
      ['--who LOGIN', 'the person to ask about (default owed.who in config); an agent\'s login means its person'],
      ['--team', 'one line per person on the pack\'s roster, longest wait first: count, oldest age, counts by next action'],
      ['--json', 'items with stable ids, coverage, the evidence ages, the sync report and the local join\'s facts'],
      ['--all', 'the whole backlog, not the newest 8'],
      ['--no-sync', 'answer from the mirror as it is, however old'],
    ],
    exit: '0 complete and current, whether or not a TARGET is on the list (the output says which aren\'t)'
      + ' · 2 a source, or a probe answer the list rests on, is stale or failed, or a kind or pack errored (the output names it)'
      + ' · 1 no person given and no owed.who, --team with no roster or with a card, or a TARGET that can\'t be parsed',
    example: 'gh-docket owed --full',
  },
  {
    name: 'card', usage: 'gh-docket card TARGET [--full] [--refresh] [--json] [--since TOKEN] [--no-sync]',
    about: 'One card or PR and the threads linked to it as one read: body, comments, PR reviews, open threads, commits, '
      + 'board status and the column moves the mirror has seen, milestone and issue type. '
      + 'TARGET is N or #N (defaultRepo), REPO#N (a repo in the configured org), OWNER/REPO#N, '
      + 'or a GitHub issue or pull request URL. The text form keeps to 28,000 characters: the last 12 comments or fewer, long bodies clipped; a clip names the '
      + 'read that prints that body whole, and the last line is the read that shows only what changes after this one.',
    flags: [
      ['--full', 'every comment, review and review-thread body, unclipped (--json always carries them all)'],
      ['--refresh', 'read the card\'s thread and comments completely from GitHub first, as issue --refresh does'],
      ['--json', 'the same as one JSON document'],
      ['--since TOKEN', 'only what changed since the read that printed TOKEN (every read prints one)'],
      ['--no-sync', 'don\'t sync first'],
    ],
    exit: '0 current · 2 the mirror is stale, the board, PR scan or detail isn\'t current, the milestone seed hasn\'t finished '
      + '(milestone unknown), or the refresh failed (each named under INCOMPLETE)'
      + ' · 1 the target can\'t be parsed, a bare N without defaultRepo, the card isn\'t in the mirror, or a bad token',
    example: 'gh-docket card widgets#42 --since <token>',
  },
  {
    name: 'cards', usage: 'gh-docket cards TARGET... | - [--since TOKEN [--wait SEC]] [--json] [--no-sync]',
    about: 'Many cards as one read, one line each: state, board column, assignees, milestone, issue type and labels, '
      + 'then a line per linked PR (for a PR, itself): state, review decision, head, unresolved threads, and for an open one '
      + 'whether its checks pass and what it conflicts with. Those two are as old as the data: before merging, ask gh pr checks. '
      + 'TARGET takes the forms card does; - reads them from stdin, separated by spaces, commas or lines. '
      + 'The last line is the read that shows only what changes after this one.',
    flags: [
      ['--since TOKEN', 'only the cards where something moved since the read that printed TOKEN: the thread, a comment, '
        + 'a review, a review thread or comment, a PR\'s detail, its checks finishing, or the board, on the card or a thread '
        + 'linked to it. A conflict coming or going isn\'t a move. '
        + 'A token from another list of cards is refused'],
      ['--wait SEC', 'with --since, read the store again every 2 s until a card moves or SEC pass, then print the delta '
        + '(empty when nothing moved) and a new token. Makes no GitHub request: run the scheduled sync'],
      ['--json', 'the same as one JSON document'],
      ['--no-sync', 'don\'t sync first (--wait never does)'],
    ],
    exit: '0 current · 2 a card isn\'t in the mirror (named, the rest answered), the mirror is stale, or a part shown isn\'t '
      + 'current, as for card · 1 a target can\'t be parsed, a bad token, or --wait without --since',
    example: 'gh-docket cards 41 42 widgets#7 --since <token> --wait 600',
  },
  {
    name: 'comment', usage: 'gh-docket comment ID|URL [--refresh] [--repo R] [--json]',
    about: 'One comment from the mirror, its body exactly as GitHub gave it (never cleaned or clipped), with its author, '
      + 'thread, and created and edited times. A bare ID is looked up among conversation comments, then review comments. '
      + 'A URL ending in #issuecomment-ID, #discussion_rID or #rID names one; #pullrequestreview-ID prints a stored review. '
      + 'Never syncs; it says how old its feed is.',
    flags: [
      ['--refresh', 'read the comment from GitHub first and store it: one GET after the reader check '
        + '(two for a bare ID the mirror lacks, trying each kind). Not for a review'],
      ['--repo R', 'the repo for refreshing a bare ID the mirror lacks, REPO or OWNER/REPO'],
      ['--json', 'the same as JSON'],
    ],
    exit: '0 current · 2 its feed is stale or failed, or the refresh failed and the stored copy is shown (named under INCOMPLETE)'
      + ' · 1 not in the mirror (--refresh reads it), a bare ID to refresh with no URL or --repo, or the input isn\'t an ID or comment URL',
    example: 'gh-docket comment https://github.com/acme/widgets/pull/7#discussion_r1234 --refresh',
  },
  {
    name: 'issue', usage: 'gh-docket issue TARGET [--comments] [--since TOKEN] [--refresh [--force]]',
    about: 'One issue or PR from the mirror as JSON: the thread, its comments with --comments, how fresh they are, '
      + 'and a reader token for --since. TARGET takes the forms card does. Always JSON.',
    flags: [
      ['--comments', 'include comments; exit 2 unless the mirror holds all of them'],
      ['--since TOKEN', 'only comments changed since the read that returned TOKEN ("last" is refused)'],
      ['--refresh', 'read this thread completely from GitHub first when the mirror can\'t vouch for it; '
        + 'with card --refresh, the only read that marks comments deleted'],
      ['--force', 'with --refresh, read from GitHub even when the mirror is current'],
    ],
    exit: '0 current · 2 stale, comments incomplete, or the refresh failed · 1 a bad target, a bad token, or --force without --refresh',
    example: 'gh-docket issue acme/widgets#42 --comments',
  },
  {
    name: 'status', usage: 'gh-docket status [--json]',
    about: 'Coverage per repo and feed: cursor age, last error, the board\'s last full pull, probes, quota and the last pass.',
    flags: [['--json', 'the same as JSON']],
    exit: '0 no source has an error · 2 one does (listed under errors) · 1 the mirror can\'t be opened',
    example: 'gh-docket status',
  },
  {
    name: 'sync', usage: 'gh-docket sync [--budget SEC] [--repo NAMES] [--backfill] [--json]',
    about: 'One sync pass: head feeds, the board, the open-PR scan and detail, then probes, '
      + 'rechecking every answer owed.who\'s list rests on. Waits up to 30 s for the writer lock. '
      + 'Runs on a schedule so reads stay under five minutes old; a read runs one itself when the mirror is older.',
    flags: [
      ['--budget SEC', 'stop after this many seconds (default 120)'],
      ['--repo NAMES', 'only these repos, comma-separated, REPO or OWNER/REPO'],
      ['--backfill', 'also walk older history once the head work is done'],
      ['--json', 'the pass report as JSON'],
    ],
    exit: '0 the pass finished'
      + ' · 2 it stopped on its deadline, the lock, the quota floor or a GitHub back-off (run it again later) · 1 an error',
    example: 'gh-docket sync --budget 30',
  },
  {
    name: 'backfill', usage: 'gh-docket backfill [--loop] [--budget SEC]',
    about: 'History older than the head window, then detail for closed PRs, in short passes so reads can sync between them. '
      + 'A pass stops backfillReserve above the quota floor, leaving quota for reads.',
    flags: [
      ['--loop', 'keep passing until done, sleeping through quota resets and back-offs'],
      ['--budget SEC', 'each pass\'s length (default 4)'],
    ],
    exit: '0 the backfill is complete'
      + ' · 2 without --loop, the pass left work or stopped early (its report says why)'
      + ' · 1 with --loop, more than 20 errors in a row',
    example: 'gh-docket backfill --loop',
  },
  {
    name: 'list', usage: 'gh-docket list [--status TEXT] [--assignee LOGIN|none] [--milestone M|none] [--label L] '
      + '[--state open|closed|all] [--repo R] [--prs|--issues] [--json] [--no-sync]',
    about: 'The cards matching every filter given, one line each as cards prints them, in repo and number order. '
      + 'Open cards in every mirrored repo by default.',
    flags: [
      ['--status TEXT', 'on the board in a column whose name contains TEXT, any case ("in review" matches "🔍 In Review")'],
      ['--assignee LOGIN|none', 'assigned to LOGIN, or to nobody'],
      ['--milestone M|none', 'in the milestone titled M (any case) or numbered M, or in none'],
      ['--label L', 'carrying the label L (any case)'],
      ['--state S', 'open (the default), closed or all'],
      ['--repo R', 'only this repo, REPO or OWNER/REPO'],
      ['--prs', 'only pull requests'],
      ['--issues', 'only issues'],
      ['--json', 'the cards as cards --json gives them, with the columns --status matched'],
      ['--no-sync', 'don\'t sync first'],
    ],
    exit: '0 the list is whole and current'
      + ' · 2 a source it rests on isn\'t, named under INCOMPLETE: the issues feed, the open seed for open cards, the issues '
      + 'backfill for closed ones, the milestone seed for --milestone (until it finishes for the repo), the board for --status, '
      + 'or a card in a matching column that isn\'t in the mirror'
      + ' · 1 a bad --state, --prs with --issues, or --status with no project in config',
    example: 'gh-docket list --status "in review" --assignee none',
  },
  {
    name: 'ack', usage: 'gh-docket ack TARGET [--as LOGIN] [--dry-run] [--repo R] [--who LOGIN]',
    about: 'Settle an ask with a +1 reaction, as the writer (opt-in: the write block in config, docs/writes.md). TARGET is an owed item id '
      + '(owed --json), a comment id, or a conversation or review comment URL; an owed item about a card handed to you reacts on the card. '
      + 'The reaction is read back, and the answer owed reads is stored, so the item leaves owed with no sync. Prints one JSON object.',
    flags: [
      ['--as LOGIN', 'write as this configured writer instead of write.as'],
      ['--dry-run', 'run every check and gate, send nothing (exit 2)'],
      ['--repo R', 'the repo of a comment id the mirror lacks, REPO or OWNER/REPO'],
      ['--who LOGIN', 'whose owed list an item id comes from (default owed.who)'],
    ],
    exit: '0 verified, or already there · 1 an error, GitHub refused, or the target can\'t be found'
      + ' · 2 refused before anything was sent: writes not configured, the token isn\'t the writer\'s, a gate, --dry-run, or a target ack can\'t settle (a review: reply)'
      + ' · 4 sent but not verified: look before running it again (running it again sends nothing if the reaction is there)',
    example: 'gh-docket ack https://github.com/acme/widgets/issues/7#issuecomment-1234',
  },
  {
    name: 'reply', usage: 'gh-docket reply TARGET --body FILE|- [--as LOGIN] [--dry-run] [--repo R] [--who LOGIN]',
    about: 'Answer a comment or a review where it was made, as the writer (opt-in). TARGET is an owed item id, a comment id, or a comment or '
      + 'review URL. In a conversation the reply opens with a quoted link to its source; on a review '
      + 'comment it is a reply in that review thread. A repeat of our latest text returns already, or exits 2 if someone has since replied there. Prints one JSON object.',
    flags: [
      ['--body FILE|-', 'the text, from a file or stdin (-); never an argument'],
      ['--as LOGIN', 'write as this configured writer instead of write.as'],
      ['--dry-run', 'run every check and gate, send nothing (exit 2)'],
      ['--repo R', 'the repo of a comment id the mirror lacks, REPO or OWNER/REPO'],
      ['--who LOGIN', 'whose owed list an item id comes from (default owed.who)'],
    ],
    exit: '0 verified, or already there · 1 an error, GitHub refused, or the target can\'t be found'
      + ' · 2 refused before anything was sent: writes not configured, the token isn\'t the writer\'s, a gate, --dry-run, or a card (use post)'
      + ' · 4 sent but not verified: look before running it again (the output names the comment or the body\'s hash)',
    example: 'gh-docket reply 1234 --body answer.md',
  },
  {
    name: 'post', usage: 'gh-docket post TARGET --body FILE|- [--as LOGIN] [--dry-run]',
    about: 'A new comment on a card or PR, as the writer (opt-in). TARGET is a card as card takes it. The comment is read back and stored '
      + 'from the reader\'s read, so card shows it at once. A repeat of our latest text returns already, or exits 2 if someone has since replied. '
      + 'Prints one JSON object.',
    flags: [
      ['--body FILE|-', 'the text, from a file or stdin (-); never an argument'],
      ['--as LOGIN', 'write as this configured writer instead of write.as'],
      ['--dry-run', 'run every check and gate, send nothing (exit 2)'],
    ],
    exit: '0 verified, or already there · 1 an error, or GitHub refused'
      + ' · 2 refused before anything was sent: writes not configured, the token isn\'t the writer\'s, a gate, or --dry-run'
      + ' · 4 sent but not verified: look before running it again (the output names the comment or the body\'s hash)',
    example: 'gh-docket post widgets#42 --body note.md',
  },
  {
    name: 'search', usage: 'gh-docket search TEXT [--repo R] [--limit N] [--json]',
    about: 'Full-text search over titles, bodies, comments, review comments and reviews, best match first. '
      + '"Quoted phrases", AND/OR/NOT, parentheses and a trailing * keep their FTS5 meaning; other punctuation is text. '
      + 'Never syncs.',
    flags: [
      ['--repo R', 'only this repo, REPO or OWNER/REPO'],
      ['--limit N', 'at most N hits (default 20)'],
      ['--json', 'hits as JSON'],
    ],
    exit: '0 searched, matches or not · 1 no text, or search syntax the index rejects',
    example: 'gh-docket search "security deposit" --repo widgets',
  },
  {
    name: 'stats', usage: 'gh-docket stats [--days N] [--json]',
    about: 'The usage log by command: runs, p50 and p95 time, output size, median data age, API calls, then runs that were '
      + 'stale (answered from old or incomplete data), refused (no answer, sent to gh) or failed, and the commonest reasons for the first two.',
    flags: [
      ['--days N', 'only the last N days'],
      ['--json', 'the same as JSON'],
    ],
    exit: '0 · 1 no usageLog in config',
    example: 'gh-docket stats --days 7',
  },
  {
    name: 'sql', usage: 'gh-docket sql QUERY',
    about: 'Read-only SQL over the mirror, one JSON row per line. The connection is opened read-only, so a write fails.',
    flags: [],
    exit: '0 · 1 no query, a SQL error, or a write',
    example: 'gh-docket sql "SELECT repo, count(*) n FROM thread GROUP BY repo"',
  },
];

const wrap = (text: string, indent: string, width = 100): string => {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && indent.length + line.length + 1 + word.length > width) {
      lines.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines.join('\n');
};

/**
 * The name this run was invoked as. Every alias runs the same bundle, so the entry points install.mjs writes pass their
 * own name in GH_DOCKET_NAME; anything else is gh-docket.
 */
export function invokedName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.GH_DOCKET_NAME?.trim() ?? '';
  return /^[\w.-]{1,40}$/.test(name) ? name : 'gh-docket';
}

/** Help written for gh-docket, under another name: the command, not the config folder or the variable. */
const renamed = (text: string, name: string) => text.replace(/\bgh-docket(?= )/g, name);

export function helpFor(c: CommandHelp, name = 'gh-docket'): string {
  const flagWidth = Math.max(0, ...c.flags.map(([f]) => f.length));
  return renamed([
    c.usage,
    wrap(c.about, '    '),
    ...c.flags.map(([f, text]) => wrap(text, ' '.repeat(4 + flagWidth + 2), 100).replace(/^ +/, `    ${f.padEnd(flagWidth)}  `)),
    wrap(`exit: ${c.exit}`, '    '),
    `    e.g. ${c.example}`,
  ].join('\n'), name);
}

/** The root help: what you want, and the command for it. Every command dispatch runs has a row. */
const TASKS: Array<[want: string, command: string]> = [
  ['Whose move it is: what waits on me', 'owed [N...] [--full] [--who LOGIN] [--team]'],
  ['One card: PRs, reviews, comments', 'card N [--full]'],
  ['Many cards: state, column, assignees', 'cards N N...'],
  ['Wait until one of those cards changes', 'cards N N... --since TOKEN --wait SEC'],
  ['Cards by column, assignee, milestone', 'list --status TEXT --assignee LOGIN --milestone M'],
  ['A comment\'s text, exactly as written', 'comment ID|URL'],
  ['Threads matching some words', 'search TEXT'],
  ['One thread as JSON, for scripts', 'issue N [--comments] [--since TOKEN]'],
  ['Settle an ask with a +1 reaction', 'ack ITEM|COMMENT'],
  ['Answer a comment where it was made', 'reply ITEM|COMMENT --body FILE'],
  ['A new comment on a card or PR', 'post N --body FILE'],
  ['How current the mirror is', 'status'],
  ['Bring the mirror up to date', 'sync'],
  ['Read history before the first sync', 'backfill'],
  ['Anything else, as one SQL SELECT', 'sql "SELECT ..."'],
  ['How it has been used, and how fast', 'stats'],
];

export function ghHelp(name: string): string {
  return [
    `${name} issue view N [-R OWNER/REPO] [--json FIELDS]`,
    `${name} pr view N [-R OWNER/REPO] [--json FIELDS]`,
    `${name} pr list [-s open|closed|merged|all] [-H HEAD] [-B BASE] [-d] [-a LOGIN] [-A LOGIN] [-l LABEL]`,
    'List filters: --state, --head, --base, --draft, --assignee, --author, --label. Scalar fields and milestone.',
    `${name} search issues WORDS [--state open|closed] [--json number,title,state,url,labels,createdAt,updatedAt,closedAt]`,
    'Search ranks titles and bodies locally across mirrored repos. List and search accept --repo (-R),',
    '--limit (-L, default 30), --json FIELDS and --jq EXPR.',
    `${name} api [-X GET] repos/OWNER/REPO/{issues|pulls}/N[/comments] [--paginate [--slurp]]`,
    'REST accepts --method GET only. Use page and per_page in the URL or --paginate for all pages.',
    '--slurp preserves page boundaries. --jq EXPR (-q) uses jq on PATH per page or on --json output.',
    'Use static field paths. Dynamic selectors and --slurp with --jq are refused.',
    'Use --repo (-R) or defaultRepo. Without --json, view prints the title, state, URL and body.',
    'Comma-separated fields include number,title,state,body,url,author,labels,assignees,comments,projectItems,',
    'updatedAt,closed,closedAt,milestone and issue createdAt,stateReason,issueType. PRs also have id,headRefName,',
    'headRefOid,baseRefName,isDraft,mergedAt,reviewDecision,reviews,reviewRequests,closingIssuesReferences.',
    'REST and nested objects include mirrored fields only. projectItems covers the configured board.',
    'What the mirror lacks or holds only in part, gh answers when liveReads is set in the config. Without it:',
    'exit 2, the reason and the gh command on stderr.',
  ].join('\n');
}

export function rootHelp(name = 'gh-docket'): string {
  const width = Math.max(...TASKS.map(([want]) => want.length)) + 2;
  return [
    `${name}: GitHub reads answered from a local mirror of one org, each saying how old it is`,
    '',
    `${'What you want'.padEnd(width)}Command`,
    ...TASKS.map(([want, command]) => `${want.padEnd(width)}${name} ${command}`),
    '',
    'N: a number, #N, REPO#N, OWNER/REPO#N or a URL. ITEM: an id from owed --json. COMMENT: id or URL.',
    `gh syntax: ${name} issue view N or ${name} pr view N --json FIELDS. See ${name} pr --help.`,
    `Not in the mirror: diffs, CI runs, which check failed, file contents. ${name} pr diff N, pr checks N and run view go to gh.`,
    `\`${name} CMD --help\` shows one command. Config: $GH_DOCKET_CONFIG; writes need its write block.`,
    'Exit codes: 0 current and complete · 2 answered, but stale or incomplete (it says what) · 1 error',
  ].join('\n');
}
