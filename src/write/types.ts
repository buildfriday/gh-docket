/**
 * The contract between a write and its gates (docs/writes.md). A gate is a command: it gets one GateInput as JSON on
 * stdin, and exits 0 to allow, 2 to refuse. Nothing here names a gate, so a tool elsewhere can implement the contract
 * without either side naming the other.
 */

/** What is being written: a new comment (post, reply) or a reaction (ack). */
export type GateKind = 'comment-new' | 'reaction';

export interface GateInput {
  phase: 'before' | 'after';
  /** The program running the gate, so a gate that is also a writer can tell its own writes from ours. */
  tool: 'gh-docket';
  kind: GateKind;
  repo: string;
  number: number;
  /** The comment a reaction goes on; null for a new comment, or a reaction on the issue itself. */
  commentId: number | null;
  /** The login the write goes out as. */
  actor: string;
  /** The text before the write: null for anything new. */
  before: string | null;
  /** The text the write sends: a comment's whole body (a reply's header included), or a reaction's name. */
  after: string;
  title: string | null;
  dryRun: boolean;
  /** For a reply: the comment or review it answers. */
  replyTo?: { id: number; author: string | null; url: string };
  /** Only for phase "after". */
  result?: { status: string; id: number | null; url: string | null };
}

/** One gate's run. `input` is kept for a failed "after" gate, so it can be run again by hand. */
export interface GateRun {
  gate: string[]; phase: 'before' | 'after'; ok: boolean; code: number | null; stderr: string; error: string | null; input?: GateInput;
}

export type WriteStatus = 'verified' | 'already' | 'uncertain' | 'refused' | 'dry-run' | 'error';

/** The one JSON object a write prints. */
export interface WriteResult {
  status: WriteStatus;
  verb: 'ack' | 'reply' | 'post';
  actor: string | null;
  repo: string | null;
  number: number | null;
  /** The comment, review or card the verb acted on, when it isn't the thread itself. */
  target?: { type: string; id: number | string } | null;
  /** The comment or reaction written (or found, for "already"). */
  id: number | null;
  url: string | null;
  /** The mirror after the write: stored from a reader read, waiting for the next sync, or not stored (the reader can't see it). */
  mirror: 'updated' | 'pending' | 'skipped' | null;
  gates: GateRun[];
  message?: string;
  /** For an uncertain comment: the SHA-256 of the body sent, to match against the thread before any retry. */
  bodySha256?: string;
}
