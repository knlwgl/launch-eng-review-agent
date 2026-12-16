/** Domain types shared across the engine. Keep this file dependency-free. */

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export type Side = 'LEFT' | 'RIGHT';

export type Trigger = 'opened' | 'synchronize' | 'ready_for_review' | 'reopened' | 'comment' | 'manual' | 'poll' | 'retry';

export interface ReviewRequest {
  /** "owner/name" */
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  trigger: Trigger;
  requestedBy?: string | undefined;
  installationId?: number | undefined;
  receivedAt: string;
}

export interface PullMeta {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  authorType: 'User' | 'Bot' | string;
  draft: boolean;
  state: 'open' | 'closed';
  merged: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  /** The repository's default branch: the only source of policy and instruction files. */
  defaultBranch: string;
  headRef: string;
  changedFiles: number;
  additions: number;
  deletions: number;
  labels: string[];
  /** Logins with an open review request on the PR. Absent where the caller did not read them. */
  requestedReviewers?: string[];
  htmlUrl: string;
  cloneUrl: string;
}

export interface Finding {
  /** Stable id within the review, assigned by the host. */
  id: string;
  ruleId?: string | undefined;
  severity: Severity;
  blocking: boolean;
  path: string;
  line: number;
  side: Side;
  title: string;
  scenario: string;
  impact: string;
  evidence: string;
  fix: string;
  /** Host-computed; stable across heads when the same issue persists. */
  fingerprint: string;
  /**
   * Host-set. A P3 found after the first review, on a line that has not changed since the last reviewed commit. The
   * reviewer read that line before and passed it, so the finding is shown and does not hold the approval.
   */
  late?: boolean | undefined;
  /** Set by the verifier pass. */
  verified?: { real: boolean; confidence: number; reason: string } | undefined;
}

export interface ReviewOutput {
  summary: string;
  /**
   * high: no material question remains. medium: a question remains; the review still approves when nothing blocks or holds,
   * and a blocking finding becomes comment-only. low: set by the host, never the model, when the review is incomplete
   * (files not read, findings it could not verify); the verdict is then comment-only regardless of policy mode.
   */
  confidence: 'high' | 'medium' | 'low';
  findings: Finding[];
  reviewedFiles: string[];
  lenses: string[];
  /** Model-reported open questions that are not findings. */
  questions: string[];
  /** The ways the reviewer tried to break the change, and what it read to decide. */
  risks?: Array<{ risk: string; held: boolean; checked: string }>;
}

export type Verdict = 'approve' | 'request_changes' | 'comment';

export interface Usage {
  /** Uncached input tokens. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  toolCalls: number;
  modelCalls: number;
  wallMs: number;
  /** Null when the model has no price entry. */
  estimatedCostUsd: number | null;
}

export type JobStatus =
  | 'queued' | 'leased' | 'waiting_ci' | 'published' | 'skipped' | 'held' | 'cancelled' | 'failed';

export interface Job {
  id: string;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  status: JobStatus;
  priority: number;
  attempts: number;
  trigger: Trigger;
  requestedBy: string | null;
  installationId: number | null;
  leaseOwner: string | null;
  leaseUntil: number | null;
  readyAfter: number;
  createdAt: string;
  updatedAt: string;
  resultJson: string | null;
  error: string | null;
}

export type FeedbackSignal =
  | 'thumbs_up' | 'thumbs_down' | 'reply_agree' | 'reply_disagree' | 'reply_question'
  | 'resolved' | 'line_changed_next_push' | 'merged_unaddressed' | 'dismissed' | 'command_ignore' | 'command_wrong';

export interface FindingOutcome {
  findingId: string;
  signal: FeedbackSignal;
  actor: string;
  at: string;
  detail?: string | undefined;
}

export interface Lesson {
  id: string;
  repo: string;
  pathPrefix: string;
  text: string;
  sourceFindingId: string | null;
  confidence: number;
  uses: number;
  createdAt: string;
  lastUsedAt: string | null;
  retiredAt: string | null;
}

/** One tool call the reviewer made; the audit trail behind "why did it say that". */
export interface ReviewStep {
  seq: number;
  at: string;
  tool: string;
  /** Bounded, secret-free summary of the arguments. */
  input: string;
  durationMs: number;
  outcome: 'ok' | 'error' | 'budget';
}

/** A finished review waiting to be published; retried without another model run. */
export interface PendingPublication {
  headSha: string;
  /** The base the review read. Saved with the published review, so a retry after the base moved keeps it. Absent on reviews rendered before this field existed. */
  baseSha?: string;
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  body: string;
  comments: Array<{ path: string; line: number; side: Side; body: string; findingId: string }>;
  checkConclusion: 'success' | 'neutral' | 'action_required';
  blockingCount: number;
  /** A team member's approval lifted blocking findings. Absent on reviews rendered before this field existed. */
  overridden?: boolean;
  /** The check run's title for a comment-only review: why it is not an approval. Absent on older reviews and on other verdicts. */
  notApprovedTitle?: string;
  /** Team members to pick a reviewer from after the review posts. Set only when no author fix can get Falcon's approval, the pack turns rotation on, and the author is a member. Absent on older reviews. */
  reviewerPool?: string[];
  /** The pack's Chat IDs by login, kept with the pool so a replayed publication can mention the reviewer. */
  reviewerChatIds?: Record<string, unknown>;
  summary: string;
  /** The Chat reply under the headline. Absent on reviews rendered before this field existed; the summary stands in. */
  chat?: string;
  attempts: number;
  renderedAt: string;
}

export type ChatRequestStatus = 'pending' | 'queued' | 'refused' | 'delivered';

/** One human request from Chat: a PR link (or re-review command) in a thread we must answer in. */
export interface ChatRequest {
  id: string;
  messageName: string;
  space: string;
  thread: string;
  sender: string;
  senderEmail: string | null;
  repo: string;
  number: number;
  command: 'review' | 're-review';
  status: ChatRequestStatus;
  jobId: string | null;
  attempts: number;
  nextAttemptAt: number;
  createdAt: string;
  updatedAt: string;
  note: string | null;
}

/** What the gate saw of a PR at one moment: its head, its base branch and tip, and their merge base. */
export interface GateObservation { repo: string; number: number; atMs: number; headSha: string; baseRef: string; baseSha: string; mergeBase: string }
