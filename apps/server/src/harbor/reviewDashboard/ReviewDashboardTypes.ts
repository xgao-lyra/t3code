import * as Schema from "effect/Schema";

export const ReviewTriageRoute = Schema.Literals(["pending", "human_review", "ai_sufficient"]);
export type ReviewTriageRoute = typeof ReviewTriageRoute.Type;

export const ReviewStatus = Schema.Literals([
  "queued",
  "running",
  "reviewed",
  "watching",
  "approved",
  "merged",
  "closed",
  "error",
]);
export type ReviewStatus = typeof ReviewStatus.Type;

export const DraftCommentSeverity = Schema.Literals(["critical", "medium", "nit"]);
export type DraftCommentSeverity = typeof DraftCommentSeverity.Type;

export const DraftCommentConfidence = Schema.Literals(["CONFIDENT", "UNCERTAIN"]);
export type DraftCommentConfidence = typeof DraftCommentConfidence.Type;

export const DraftInlineComment = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  line: Schema.Number,
  severity: DraftCommentSeverity,
  confidence: DraftCommentConfidence,
  introducedByPr: Schema.Boolean,
  summary: Schema.String,
  body: Schema.String,
  source: Schema.String,
  postedCommentId: Schema.optional(Schema.String),
  postedAt: Schema.optional(Schema.String),
});
export type DraftInlineComment = typeof DraftInlineComment.Type;

export const DraftThreadActionKind = Schema.Literals(["resolve", "unresolve", "reply"]);
export type DraftThreadActionKind = typeof DraftThreadActionKind.Type;

export const DraftThreadAction = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  authorLogin: Schema.String,
  authorReplyPreview: Schema.String,
  myCommentBody: Schema.optional(Schema.String),
  threadUrl: Schema.optional(Schema.NullOr(Schema.String)),
  isResolved: Schema.optional(Schema.Boolean),
  proposedAction: DraftThreadActionKind,
  reason: Schema.String,
  draftReply: Schema.optional(Schema.String),
  executedAt: Schema.optional(Schema.String),
});
export type DraftThreadAction = typeof DraftThreadAction.Type;

export const DraftApproval = Schema.Struct({
  eligible: Schema.Boolean,
  reason: Schema.String,
  summaryComment: Schema.String,
  ciVerified: Schema.Boolean,
  ciNotes: Schema.String,
  approvedAt: Schema.optional(Schema.String),
});
export type DraftApproval = typeof DraftApproval.Type;

export const CheckRunSummary = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  detailsUrl: Schema.NullOr(Schema.String),
});
export type CheckRunSummary = typeof CheckRunSummary.Type;

export const ViewerReviewState = Schema.Literals([
  "NONE",
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
]);
export type ViewerReviewState = typeof ViewerReviewState.Type;

export const ViewerUnresolvedThread = Schema.Struct({
  threadId: Schema.String,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  isOutdated: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
  commentAuthor: Schema.optional(Schema.String),
  myCommentBody: Schema.String,
  myCommentAt: Schema.String,
  latestReplyAuthor: Schema.NullOr(Schema.String),
  latestReplyBody: Schema.NullOr(Schema.String),
  latestReplyAt: Schema.NullOr(Schema.String),
  replyCount: Schema.Number,
});
export type ViewerUnresolvedThread = typeof ViewerUnresolvedThread.Type;

export const AutoActionLogKind = Schema.Literals([
  "post_comments",
  "status_note",
  "resolve",
  "unresolve",
  "reply",
  "approve",
]);
export type AutoActionLogKind = typeof AutoActionLogKind.Type;

export const AutoActionLogEntry = Schema.Struct({
  id: Schema.String,
  kind: AutoActionLogKind,
  at: Schema.String,
  headSha: Schema.String,
  summary: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type AutoActionLogEntry = typeof AutoActionLogEntry.Type;

export const ReviewActivityEntry = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["review", "follow_up", "manual", "github", "error"]),
  at: Schema.String,
  headSha: Schema.String,
  summary: Schema.String,
  detail: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});
export type ReviewActivityEntry = typeof ReviewActivityEntry.Type;

export const PrReviewRecord = Schema.Struct({
  key: Schema.String,
  repo: Schema.String,
  number: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  author: Schema.String,
  headSha: Schema.String,
  headBranch: Schema.optional(Schema.NullOr(Schema.String)),
  baseBranch: Schema.String,
  prState: Schema.Literals(["OPEN", "MERGED", "CLOSED"]),
  isDraft: Schema.optional(Schema.Boolean),
  authoredByViewer: Schema.optional(Schema.Boolean),
  approvalsCount: Schema.optional(Schema.Number),
  changesRequestedCount: Schema.optional(Schema.Number),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFiles: Schema.Number,
  status: ReviewStatus,
  triageRoute: ReviewTriageRoute,
  triageReason: Schema.String,
  whySummary: Schema.String,
  howSummary: Schema.String,
  scopeSummary: Schema.String,
  skillStatus: Schema.String,
  reportMarkdown: Schema.String,
  draftComments: Schema.Array(DraftInlineComment),
  draftThreadActions: Schema.Array(DraftThreadAction),
  draftApproval: Schema.NullOr(DraftApproval),
  checks: Schema.Array(CheckRunSummary),
  viewerReviewState: Schema.optional(ViewerReviewState),
  viewerReviewedSha: Schema.optional(Schema.NullOr(Schema.String)),
  viewerReviewedAt: Schema.optional(Schema.NullOr(Schema.String)),
  viewerRequested: Schema.optional(Schema.Boolean),
  viewerWaitingOnAuthor: Schema.optional(Schema.Boolean),
  viewerUnresolvedThreads: Schema.optional(Schema.Array(ViewerUnresolvedThread)),
  viewerResolvedThreads: Schema.optional(Schema.Array(ViewerUnresolvedThread)),
  watchEnabled: Schema.Boolean,
  autoReviewSkipped: Schema.optional(Schema.Boolean),
  claudeSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  claudeModel: Schema.optional(Schema.NullOr(Schema.String)),
  reviewCwd: Schema.optional(Schema.NullOr(Schema.String)),
  matchedProjectId: Schema.optional(Schema.NullOr(Schema.String)),
  harborThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  lastReviewedSha: Schema.NullOr(Schema.String),
  lastReviewedAt: Schema.NullOr(Schema.String),
  lastCheckedAt: Schema.NullOr(Schema.String),
  lastFollowUpSignature: Schema.NullOr(Schema.String),
  lastReadSignature: Schema.optional(Schema.NullOr(Schema.String)),
  lastActivityNote: Schema.NullOr(Schema.String),
  activity: Schema.optional(Schema.Array(ReviewActivityEntry)),
  autoActions: Schema.optional(Schema.Array(AutoActionLogEntry)),
  error: Schema.NullOr(Schema.String),
});
export type PrReviewRecord = typeof PrReviewRecord.Type;

export const ReviewDashboardPersistedState = Schema.Struct({
  version: Schema.Literal(1),
  autoRunEnabled: Schema.Boolean,
  autoActEnabled: Schema.optional(Schema.Boolean),
  maxConcurrency: Schema.Number,
  starredAuthors: Schema.optional(Schema.Array(Schema.String)),
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastScheduledSyncSlot: Schema.optional(Schema.NullOr(Schema.String)),
  items: Schema.Array(PrReviewRecord),
});
export type ReviewDashboardPersistedState = typeof ReviewDashboardPersistedState.Type;

export const ReviewDashboardSnapshot = Schema.Struct({
  autoRunEnabled: Schema.Boolean,
  autoActEnabled: Schema.Boolean,
  maxConcurrency: Schema.Number,
  starredAuthors: Schema.Array(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  syncing: Schema.Boolean,
  syncError: Schema.NullOr(Schema.String),
  activeRunKeys: Schema.Array(Schema.String),
  queuedRunKeys: Schema.Array(Schema.String),
  items: Schema.Array(
    Schema.Struct({
      ...PrReviewRecord.fields,
      activityCount: Schema.optional(Schema.Number),
    }),
  ),
});
export type ReviewDashboardSnapshot = typeof ReviewDashboardSnapshot.Type;

export class ReviewDashboardError extends Schema.TaggedError<ReviewDashboardError>()(
  "ReviewDashboardError",
  {
    operation: Schema.String,
    status: Schema.Number,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.operation}: ${this.detail}`;
  }
}

export const isReviewDashboardError = Schema.is(ReviewDashboardError);

export function prReviewKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}
