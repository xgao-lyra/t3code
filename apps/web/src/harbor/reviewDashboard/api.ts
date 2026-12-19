import { getMessages, msg } from "gt-react";

export type ReviewTriageRoute = "pending" | "human_review" | "ai_sufficient";

export type ReviewStatus =
  | "queued"
  | "running"
  | "reviewed"
  | "watching"
  | "approved"
  | "merged"
  | "closed"
  | "error";

export interface DraftInlineComment {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly severity: "critical" | "medium" | "nit";
  readonly confidence: "CONFIDENT" | "UNCERTAIN";
  readonly introducedByPr: boolean;
  readonly summary: string;
  readonly body: string;
  readonly source: string;
  readonly postedCommentId?: string;
  readonly postedAt?: string;
}

export interface DraftThreadAction {
  readonly id: string;
  readonly threadId: string;
  readonly path: string;
  readonly line: number | null;
  readonly authorLogin: string;
  readonly authorReplyPreview: string;
  readonly myCommentBody?: string;
  readonly threadUrl?: string | null;
  readonly isResolved?: boolean;
  readonly proposedAction: "resolve" | "unresolve" | "reply";
  readonly reason: string;
  readonly draftReply?: string;
  readonly executedAt?: string;
}

export interface DraftApproval {
  readonly eligible: boolean;
  readonly reason: string;
  readonly summaryComment: string;
  readonly ciVerified: boolean;
  readonly ciNotes: string;
  readonly approvedAt?: string;
}

export interface CheckRunSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl: string | null;
}

export type ViewerReviewState = "NONE" | "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";

export interface ViewerUnresolvedThread {
  readonly threadId: string;
  readonly path: string;
  readonly line: number | null;
  readonly isOutdated: boolean;
  readonly url: string | null;
  readonly commentAuthor?: string;
  readonly myCommentBody: string;
  readonly myCommentAt: string;
  readonly latestReplyAuthor: string | null;
  readonly latestReplyBody: string | null;
  readonly latestReplyAt: string | null;
  readonly replyCount: number;
}

export type AutoActionLogKind =
  | "post_comments"
  | "status_note"
  | "resolve"
  | "unresolve"
  | "reply"
  | "approve";

export interface AutoActionLogEntry {
  readonly id: string;
  readonly kind: AutoActionLogKind;
  readonly at: string;
  readonly headSha: string;
  readonly summary: string;
  readonly detail?: string;
}

export interface ReviewActivityEntry {
  readonly id: string;
  readonly kind: "review" | "follow_up" | "manual" | "github" | "error";
  readonly at: string;
  readonly headSha: string;
  readonly summary: string;
  readonly detail?: string;
  readonly url?: string;
}

export interface PrReviewRecord {
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly author: string;
  readonly headSha: string;
  readonly headBranch?: string | null;
  readonly baseBranch: string;
  readonly prState: "OPEN" | "MERGED" | "CLOSED";
  readonly isDraft?: boolean;
  readonly authoredByViewer?: boolean;
  readonly approvalsCount?: number;
  readonly changesRequestedCount?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly status: ReviewStatus;
  readonly triageRoute: ReviewTriageRoute;
  readonly triageReason: string;
  readonly whySummary: string;
  readonly howSummary: string;
  readonly scopeSummary: string;
  readonly skillStatus: string;
  readonly reportMarkdown: string;
  readonly draftComments: ReadonlyArray<DraftInlineComment>;
  readonly draftThreadActions: ReadonlyArray<DraftThreadAction>;
  readonly draftApproval: DraftApproval | null;
  readonly checks: ReadonlyArray<CheckRunSummary>;
  readonly viewerReviewState?: ViewerReviewState;
  readonly viewerReviewedSha?: string | null;
  readonly viewerReviewedAt?: string | null;
  readonly viewerRequested?: boolean;
  readonly viewerWaitingOnAuthor?: boolean;
  readonly viewerUnresolvedThreads?: ReadonlyArray<ViewerUnresolvedThread>;
  readonly viewerResolvedThreads?: ReadonlyArray<ViewerUnresolvedThread>;
  readonly watchEnabled: boolean;
  readonly autoReviewSkipped?: boolean;
  readonly claudeSessionId?: string | null;
  readonly claudeModel?: string | null;
  readonly reviewCwd?: string | null;
  readonly matchedProjectId?: string | null;
  readonly harborThreadId?: string | null;
  readonly lastReviewedSha: string | null;
  readonly lastReviewedAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastFollowUpSignature: string | null;
  readonly lastReadSignature?: string | null;
  readonly lastActivityNote: string | null;
  readonly activity?: ReadonlyArray<ReviewActivityEntry>;
  readonly activityCount?: number;
  readonly autoActions?: ReadonlyArray<AutoActionLogEntry>;
  readonly error: string | null;
}

export interface ReviewDashboardSnapshot {
  readonly autoRunEnabled: boolean;
  readonly autoActEnabled: boolean;
  readonly maxConcurrency: number;
  readonly starredAuthors?: ReadonlyArray<string>;
  readonly lastSyncedAt: string | null;
  readonly syncing: boolean;
  readonly syncError: string | null;
  readonly activeRunKeys: ReadonlyArray<string>;
  readonly queuedRunKeys: ReadonlyArray<string>;
  readonly items: ReadonlyArray<PrReviewRecord>;
}

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

async function requestJson<T>(
  path: string,
  options?: { readonly method?: "GET" | "POST"; readonly body?: unknown },
): Promise<ApiResult<T>> {
  const m = await getMessages();
  const init: RequestInit = {
    method: options?.method ?? "GET",
    credentials: "include",
    ...(options?.body !== undefined
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(options.body),
        }
      : {}),
  };
  const response = await fetch(path, init).catch(() => null);

  if (response === null) {
    return { ok: false, error: m(msg("Could not reach the Harbor Code server.")) };
  }
  const parsed = (await response.json().catch(() => null)) as
    | (T & { readonly error?: string })
    | null;
  if (!response.ok || parsed === null) {
    return {
      ok: false,
      error: parsed?.error ?? m(msg`Request failed with status ${{ status: response.status }}.`),
    };
  }
  return { ok: true, data: parsed };
}

export function fetchReviewDashboard(): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews");
}

export function fetchReviewActivity(key: string) {
  return requestJson<ReadonlyArray<ReviewActivityEntry>>("/api/harbor/reviews/activity", {
    method: "POST",
    body: { key },
  });
}

export function syncReviewDashboard(): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/sync", { method: "POST" });
}

export function updateReviewSettings(input: {
  readonly autoRunEnabled?: boolean;
  readonly autoActEnabled?: boolean;
  readonly maxConcurrency?: number;
  readonly starredAuthors?: ReadonlyArray<string>;
}): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/settings", {
    method: "POST",
    body: input,
  });
}

export function triggerPrReview(key: string): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/run", {
    method: "POST",
    body: { key },
  });
}

export function cancelPrReview(key?: string): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/cancel", {
    method: "POST",
    body: key !== undefined ? { key } : {},
  });
}

export function setPrSkipAutoReview(
  key: string,
  skipped: boolean,
): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/skip", {
    method: "POST",
    body: { key, skipped },
  });
}

export function togglePrWatch(
  key: string,
  enabled: boolean,
): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/watch", {
    method: "POST",
    body: { key, enabled },
  });
}

export function checkWatchedPrs(key?: string): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/check-watched", {
    method: "POST",
    body: key !== undefined ? { key } : {},
  });
}

export function postPrDraftComments(input: {
  readonly key: string;
  readonly commentIds: ReadonlyArray<string>;
  readonly summaryBody?: string;
  readonly editedBodies?: Readonly<Record<string, string>>;
}): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/post-comments", {
    method: "POST",
    body: input,
  });
}

export function approvePrOnGithub(input: {
  readonly key: string;
  readonly body?: string;
}): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/approve", {
    method: "POST",
    body: input,
  });
}

export function mergePrOnGithub(key: string): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/merge", {
    method: "POST",
    body: { key },
  });
}

export function closePrOnGithub(key: string): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/close", {
    method: "POST",
    body: { key },
  });
}

export function markPrRead(
  key: string,
  signature: string | null,
): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/read", {
    method: "POST",
    body: { key, signature },
  });
}

export function executePrThreadAction(input: {
  readonly key: string;
  readonly actionId: string;
  readonly replyBody?: string | undefined;
}): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/thread-action", {
    method: "POST",
    body: input,
  });
}

export function resolvePrViewerThread(input: {
  readonly key: string;
  readonly threadId: string;
}): Promise<ApiResult<ReviewDashboardSnapshot>> {
  return requestJson<ReviewDashboardSnapshot>("/api/harbor/reviews/resolve-thread", {
    method: "POST",
    body: input,
  });
}

export interface ContinueReviewSessionResponse {
  readonly threadId: string;
  readonly projectId: string;
  readonly snapshot: ReviewDashboardSnapshot;
}

export function continuePrReviewSession(
  key: string,
): Promise<ApiResult<ContinueReviewSessionResponse>> {
  return requestJson<ContinueReviewSessionResponse>("/api/harbor/reviews/continue", {
    method: "POST",
    body: { key },
  });
}
