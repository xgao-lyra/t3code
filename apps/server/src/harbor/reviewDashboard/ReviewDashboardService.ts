import * as NodeOS from "node:os";

import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../../orchestration-v2/importedHistory.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import {
  addActivity,
  githubActivity,
  manualAction,
  withHistory,
} from "./ReviewDashboardActivity.ts";
import { isDuplicateFeedback } from "./ReviewDashboardFeedback.ts";
import {
  approveGithubPr,
  closeGithubPr,
  deriveViewerReviewStatus,
  executeGithubThreadAction,
  fetchDirectReviewQueue,
  fetchPrSnapshot,
  mergeGithubPr,
  postPrInlineReview,
  readGithubViewerLogin,
  type GithubPrSnapshot,
} from "./ReviewDashboardGithub.ts";
import {
  CLAUDE_REVIEW_EFFORT,
  CLAUDE_REVIEW_MODEL,
  runFollowUpVerification,
  runInitialCodeReview,
} from "./ReviewDashboardRunner.ts";
import {
  checkSignature,
  pacificSyncSlot,
  reviewRefreshPlan,
  reviewSignature,
} from "./ReviewDashboardSchedule.ts";
import {
  prReviewKey,
  ReviewDashboardError,
  ReviewDashboardPersistedState,
  type AutoActionLogEntry,
  type CheckRunSummary,
  type DraftInlineComment,
  type DraftThreadAction,
  type PrReviewRecord,
  type ReviewDashboardSnapshot,
  type ReviewActivityEntry,
} from "./ReviewDashboardTypes.ts";

const DEFAULT_MAX_CONCURRENCY = 2;
const SCHEDULED_SYNC_TICK_INTERVAL = Duration.minutes(1);
const MERGED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STORAGE_FILE_NAME = "harbor-review-dashboard.json";
const REVIEW_IMPORT_PREFIX = "harbor-review-import:v1";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ReviewDashboardPersistedState),
);
const encodePersistedState = Schema.encodeEffect(
  Schema.fromJsonString(ReviewDashboardPersistedState),
);

interface RuntimeState {
  readonly autoRunEnabled: boolean;
  readonly autoActEnabled: boolean;
  readonly maxConcurrency: number;
  readonly starredAuthors: ReadonlyArray<string>;
  readonly lastSyncedAt: string | null;
  readonly lastScheduledSyncSlot: string | null;
  readonly syncing: boolean;
  readonly syncError: string | null;
  readonly activeRunKeys: ReadonlyArray<string>;
  readonly queuedRunKeys: ReadonlyArray<string>;
  readonly items: ReadonlyArray<PrReviewRecord>;
}

const initialRuntimeState: RuntimeState = {
  autoRunEnabled: false,
  autoActEnabled: false,
  maxConcurrency: DEFAULT_MAX_CONCURRENCY,
  starredAuthors: [],
  lastSyncedAt: null,
  lastScheduledSyncSlot: null,
  syncing: false,
  syncError: null,
  activeRunKeys: [],
  queuedRunKeys: [],
  items: [],
};

function checksAreCleanForAutoApproval(checks: ReadonlyArray<CheckRunSummary>): boolean {
  const settledNames = new Set(
    checks
      .filter((c) => {
        const conclusion = (c.conclusion ?? "").toUpperCase();
        return conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED";
      })
      .map((c) => c.name),
  );
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const check of checks) {
    const conclusion = (check.conclusion ?? "").toUpperCase();
    const status = check.status.toUpperCase();
    if (conclusion === "CANCELLED" && settledNames.has(check.name)) {
      continue;
    }
    if (status !== "COMPLETED" && conclusion === "") {
      pending += 1;
    } else if (conclusion === "SUCCESS") {
      passed += 1;
    } else if (conclusion !== "NEUTRAL" && conclusion !== "SKIPPED") {
      failed += 1;
    }
  }
  if (failed > 0 || pending > 0) return false;
  return passed > 0;
}

function selectAutoPostComments(
  draftComments: ReadonlyArray<DraftInlineComment>,
  snap: GithubPrSnapshot,
) {
  const blocking: Array<DraftInlineComment> = [];
  const nits: Array<DraftInlineComment> = [];
  for (const c of draftComments) {
    if (c.postedAt || c.body.trim().length === 0) continue;
    if (isDuplicateFeedback(c, snap)) continue;
    if (c.severity === "critical" || c.severity === "medium") {
      blocking.push(c);
    } else if (c.severity === "nit" && c.confidence === "CONFIDENT" && nits.length < 3) {
      nits.push(c);
    }
  }
  return { blocking, nits };
}

function buildFallbackStatusNote(
  triageRoute: PrReviewRecord["triageRoute"],
  checks: ReadonlyArray<CheckRunSummary>,
): string {
  let pending = 0;
  let failed = 0;
  for (const check of checks) {
    const conclusion = (check.conclusion ?? "").toUpperCase();
    const status = check.status.toUpperCase();
    if (status !== "COMPLETED" && conclusion === "") pending += 1;
    else if (conclusion !== "SUCCESS" && conclusion !== "NEUTRAL" && conclusion !== "SKIPPED") {
      failed += 1;
    }
  }
  if (triageRoute === "human_review") {
    return pending > 0
      ? "Looks clean so far, taking a closer human pass before approving while CI finishes."
      : "Looks clean so far, taking a closer human pass before approving.";
  }
  if (failed > 0) {
    return "Code looks clean, holding approval until the failing CI checks on this commit are green.";
  }
  return "Code looks clean so far, waiting on CI checks to finish before approving.";
}

function normalizeStarredAuthors(authors: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of authors) {
    const trimmed = raw.trim().replace(/^@/, "");
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized.toSorted((a, b) => a.localeCompare(b));
}

function enrichThreadActionsFromSnapshot(
  actions: ReadonlyArray<DraftThreadAction>,
  snap: GithubPrSnapshot,
  viewer?: string,
): Array<DraftThreadAction> {
  const lowerViewer = viewer?.toLowerCase() ?? "";
  const threadById = new Map(snap.reviewThreads.map((t) => [t.id, t]));
  return actions.map((action) => {
    const thread = threadById.get(action.threadId);
    if (!thread) return action;
    const myComment = lowerViewer
      ? (thread.comments.find((c) => c.author.toLowerCase() === lowerViewer) ?? thread.comments[0])
      : thread.comments[0];
    const latestOtherReply = lowerViewer
      ? [...thread.comments].toReversed().find((c) => c.author.toLowerCase() !== lowerViewer)
      : thread.comments.at(-1);
    return {
      ...action,
      ...(myComment?.body ? { myCommentBody: myComment.body } : {}),
      threadUrl: myComment?.url ?? action.threadUrl ?? null,
      isResolved: thread.isResolved,
      authorReplyPreview:
        action.authorReplyPreview || latestOtherReply?.body || action.authorReplyPreview,
    };
  });
}

function pendingAssessment(checks: ReadonlyArray<CheckRunSummary>) {
  const pending = checks.filter((c) => c.status !== "COMPLETED" && !c.conclusion).length;
  return {
    eligible: false,
    ciVerified: false,
    summaryComment: "",
    reason: "Waiting for an updated assessment of this commit.",
    ciNotes:
      checks.length === 0
        ? "No checks reported."
        : pending
          ? `${pending} of ${checks.length} checks pending.`
          : `All ${checks.length} checks finished. Results need verification.`,
  };
}

function viewerStatusFor(snap: GithubPrSnapshot, viewer: string, existing?: PrReviewRecord) {
  const statusNotes = (existing?.autoActions ?? []).flatMap((a) => {
    if (a.headSha !== snap.headSha || !a.detail) return [];
    if (a.kind === "status_note") return [a.detail.trim()];
    // Inline review logs include the status note followed by a list of posted comments.
    if (a.kind === "post_comments") return [a.detail.split("\n- `")[0]?.trim() ?? ""];
    return [];
  });
  return deriveViewerReviewStatus(snap, viewer, statusNotes);
}

function discussionChanged(before: GithubPrSnapshot, after: GithubPrSnapshot) {
  return (
    after.issueComments?.at(-1)?.id !== before.issueComments?.at(-1)?.id ||
    after.reviews.at(-1)?.id !== before.reviews.at(-1)?.id
  );
}

function buildRecordFromSnapshot(
  snap: GithubPrSnapshot,
  existing: PrReviewRecord | undefined,
  nowIso: string,
  viewer?: string,
): PrReviewRecord {
  const key = prReviewKey(snap.repo, snap.number);
  const changes = githubActivity(snap, existing, nowIso, viewer);
  // Loading older discussions for the first time should not reset read markers.
  const newActivity =
    changes.length > 0 &&
    (existing?.activity?.some((event) => event.id === "github:opened") ||
      changes.some((event) => Date.parse(event.at) > Date.parse(existing?.lastCheckedAt ?? "")));
  const viewerStatus = viewer ? viewerStatusFor(snap, viewer, existing) : null;
  const viewerReviewState = viewerStatus?.state ?? existing?.viewerReviewState ?? "NONE";
  const viewerReviewedSha = viewerStatus?.reviewedSha ?? existing?.viewerReviewedSha ?? null;
  const viewerReviewedAt = viewerStatus?.reviewedAt ?? existing?.viewerReviewedAt ?? null;
  const viewerRequested = viewerStatus?.viewerRequested ?? existing?.viewerRequested ?? false;
  const authoredByViewer = viewerStatus?.authoredByViewer ?? existing?.authoredByViewer ?? false;
  const approvalsCount = viewerStatus?.approvalsCount ?? existing?.approvalsCount ?? 0;
  const changesRequestedCount =
    viewerStatus?.changesRequestedCount ?? existing?.changesRequestedCount ?? 0;
  const viewerUnresolvedThreads =
    viewerStatus !== null
      ? [...viewerStatus.unresolvedThreads]
      : [...(existing?.viewerUnresolvedThreads ?? [])];
  const viewerResolvedThreads =
    viewerStatus !== null
      ? [...viewerStatus.resolvedThreads]
      : [...(existing?.viewerResolvedThreads ?? [])];
  const viewerWaitingOnAuthor =
    viewerStatus?.waitingOnAuthor ?? existing?.viewerWaitingOnAuthor ?? false;
  const nextStatus =
    snap.state === "MERGED"
      ? "merged"
      : snap.state === "CLOSED"
        ? "closed"
        : existing?.status === "running"
          ? "running"
          : viewerReviewState === "APPROVED"
            ? "approved"
            : (existing?.status ?? "queued");
  const autoReviewSkipped = existing?.autoReviewSkipped ?? false;
  const watchEnabled =
    snap.state === "OPEN" &&
    !authoredByViewer &&
    viewerReviewState !== "APPROVED" &&
    !existing?.draftApproval?.approvedAt &&
    !autoReviewSkipped;

  return {
    key,
    repo: snap.repo,
    number: snap.number,
    url: snap.url,
    title: snap.title,
    author: snap.author,
    headSha: snap.headSha,
    headBranch: snap.headBranch ?? existing?.headBranch ?? null,
    baseBranch: snap.baseBranch,
    prState: snap.state,
    isDraft: snap.isDraft,
    authoredByViewer,
    approvalsCount,
    changesRequestedCount,
    createdAt: snap.createdAt,
    updatedAt: snap.updatedAt,
    additions: snap.additions,
    deletions: snap.deletions,
    changedFiles: snap.changedFiles,
    status: nextStatus,
    triageRoute: existing?.triageRoute ?? "pending",
    triageReason: existing?.triageReason ?? "",
    whySummary: existing?.whySummary ?? "",
    howSummary: existing?.howSummary ?? "",
    scopeSummary: existing?.scopeSummary ?? "",
    skillStatus: existing?.skillStatus ?? "",
    reportMarkdown: existing?.reportMarkdown ?? "",
    draftComments: existing?.draftComments ?? [],
    draftThreadActions: enrichThreadActionsFromSnapshot(
      existing?.draftThreadActions ?? [],
      snap,
      viewer,
    ),
    draftApproval:
      watchEnabled &&
      existing?.draftApproval &&
      reviewRefreshPlan(existing, snap, viewer ?? "").ciChanged
        ? pendingAssessment(snap.checks)
        : (existing?.draftApproval ?? null),
    checks: snap.checks,
    viewerReviewState,
    viewerReviewedSha,
    viewerReviewedAt,
    viewerRequested,
    viewerWaitingOnAuthor,
    viewerUnresolvedThreads,
    viewerResolvedThreads,
    watchEnabled,
    autoReviewSkipped: existing?.autoReviewSkipped ?? false,
    claudeSessionId: existing?.claudeSessionId ?? null,
    claudeModel: existing?.claudeModel ?? null,
    reviewCwd: existing?.reviewCwd ?? null,
    matchedProjectId: existing?.matchedProjectId ?? null,
    harborThreadId: existing?.harborThreadId ?? null,
    lastReviewedSha: existing?.lastReviewedSha ?? null,
    lastReviewedAt: existing?.lastReviewedAt ?? null,
    lastCheckedAt: nowIso,
    lastFollowUpSignature: existing?.lastFollowUpSignature ?? null,
    lastReadSignature: newActivity ? null : (existing?.lastReadSignature ?? null),
    lastActivityNote: existing?.lastActivityNote ?? null,
    activity: addActivity(existing, ...changes),
    autoActions: existing?.autoActions ? [...existing.autoActions] : [],
    error: existing?.error ?? null,
  };
}

function sortRecords(
  items: ReadonlyArray<PrReviewRecord>,
  starredAuthors: ReadonlyArray<string> = [],
): ReadonlyArray<PrReviewRecord> {
  const starredSet = new Set(starredAuthors.map((a) => a.toLowerCase()));
  const rank = (item: PrReviewRecord): number => {
    if (item.prState !== "OPEN") return 70;
    const approvedByMe =
      item.viewerReviewState === "APPROVED" || Boolean(item.draftApproval?.approvedAt);
    const waitingOnAuthor = item.viewerWaitingOnAuthor === true;
    const hasMyUnresolved = (item.viewerUnresolvedThreads?.length ?? 0) > 0;
    if (!approvedByMe && !waitingOnAuthor && item.triageRoute === "human_review") return 10;
    if (!approvedByMe && !waitingOnAuthor && hasMyUnresolved) return 15;
    if (item.status === "running") return 20;
    if (
      !approvedByMe &&
      !waitingOnAuthor &&
      (item.draftComments.some((c) => !c.postedAt) ||
        item.draftThreadActions.some((a) => !a.executedAt))
    ) {
      return 25;
    }
    if (!approvedByMe && !waitingOnAuthor && item.draftApproval?.eligible) return 30;
    if (!approvedByMe && !waitingOnAuthor && item.triageRoute === "ai_sufficient") return 40;
    if (waitingOnAuthor) return 52;
    if (approvedByMe) return 55;
    return 50;
  };
  return [...items].toSorted((a, b) => {
    const aStar = starredSet.has(a.author.toLowerCase()) ? 0 : 1;
    const bStar = starredSet.has(b.author.toLowerCase()) ? 0 : 1;
    if (aStar !== bStar && a.prState === "OPEN" && b.prState === "OPEN") {
      const aActive =
        a.viewerReviewState !== "APPROVED" &&
        !a.draftApproval?.approvedAt &&
        a.viewerWaitingOnAuthor !== true;
      const bActive =
        b.viewerReviewState !== "APPROVED" &&
        !b.draftApproval?.approvedAt &&
        b.viewerWaitingOnAuthor !== true;
      if (aActive === bActive) return aStar - bStar;
    }
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}

function idleStatusFor(item: PrReviewRecord): PrReviewRecord["status"] {
  if (item.prState === "MERGED") return "merged";
  if (item.prState === "CLOSED") return "closed";
  if (item.viewerReviewState === "APPROVED" || item.draftApproval?.approvedAt) return "approved";
  return item.lastReviewedSha ? "watching" : "queued";
}

export class ReviewDashboardService extends Context.Service<
  ReviewDashboardService,
  {
    readonly getSnapshot: () => Effect.Effect<ReviewDashboardSnapshot>;
    readonly getActivity: (key: string) => Effect.Effect<ReadonlyArray<ReviewActivityEntry>>;
    readonly syncQueue: () => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly updateSettings: (input: {
      readonly autoRunEnabled?: boolean | undefined;
      readonly autoActEnabled?: boolean | undefined;
      readonly maxConcurrency?: number | undefined;
      readonly starredAuthors?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot>;
    readonly triggerReview: (input: {
      readonly key: string;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly cancelReview: (input?: {
      readonly key?: string | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot>;
    readonly setSkipAutoReview: (input: {
      readonly key: string;
      readonly skipped: boolean;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly toggleWatch: (input: {
      readonly key: string;
      readonly enabled: boolean;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly checkWatchedNow: (input?: {
      readonly key?: string | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly postDraftComments: (input: {
      readonly key: string;
      readonly commentIds: ReadonlyArray<string>;
      readonly summaryBody?: string | undefined;
      readonly editedBodies?: Readonly<Record<string, string>> | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly approvePr: (input: {
      readonly key: string;
      readonly body?: string | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly mergePr: (input: {
      readonly key: string;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly closePr: (input: {
      readonly key: string;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly markRead: (input: {
      readonly key: string;
      readonly signature: string | null;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly executeThreadAction: (input: {
      readonly key: string;
      readonly actionId: string;
      readonly replyBody?: string | undefined;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly resolveViewerThread: (input: {
      readonly key: string;
      readonly threadId: string;
    }) => Effect.Effect<ReviewDashboardSnapshot, ReviewDashboardError>;
    readonly continueReviewSession: (input: { readonly key: string }) => Effect.Effect<
      {
        readonly threadId: string;
        readonly projectId: string;
        readonly snapshot: ReviewDashboardSnapshot;
      },
      ReviewDashboardError
    >;
  }
>()("t3/harbor/reviewDashboard/ReviewDashboardService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const projectService = yield* ProjectService.ProjectService;
  const orchestrator = yield* OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const storagePath = path.join(config.stateDir, STORAGE_FILE_NAME);

  const currentIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const provideRuntime = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>,
  ): Effect.Effect<A, E, never> =>
    effect.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
    );

  const loaded = yield* fs.readFileString(storagePath).pipe(
    Effect.flatMap((raw) => decodePersistedState(raw)),
    Effect.option,
  );

  const stateRef = yield* Ref.make<RuntimeState>(
    loaded._tag === "Some"
      ? {
          autoRunEnabled: loaded.value.autoRunEnabled,
          autoActEnabled: loaded.value.autoActEnabled ?? false,
          maxConcurrency: Math.max(1, Math.min(4, Math.round(loaded.value.maxConcurrency))),
          starredAuthors: normalizeStarredAuthors(loaded.value.starredAuthors ?? []),
          lastSyncedAt: loaded.value.lastSyncedAt,
          lastScheduledSyncSlot: loaded.value.lastScheduledSyncSlot ?? null,
          syncing: false,
          syncError: null,
          activeRunKeys: [],
          queuedRunKeys: [],
          // Any interrupted "running" status from before restart becomes idle again.
          items: sortRecords(
            loaded.value.items.map((item) =>
              withHistory(
                item.status === "running" ? { ...item, status: idleStatusFor(item) } : item,
              ),
            ),
            loaded.value.starredAuthors ?? [],
          ),
        }
      : initialRuntimeState,
  );

  const reviewSemaphore = Semaphore.makeUnsafe(DEFAULT_MAX_CONCURRENCY);
  const persistSemaphore = Semaphore.makeUnsafe(1);
  const runFibers = new Map<string, Fiber.Fiber<void, never>>();

  const persistState = Effect.fn("ReviewDashboardService.persistState")(function* () {
    yield* persistSemaphore.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        const payload = yield* encodePersistedState({
          version: 1,
          autoRunEnabled: current.autoRunEnabled,
          autoActEnabled: current.autoActEnabled,
          maxConcurrency: current.maxConcurrency,
          starredAuthors: [...current.starredAuthors],
          lastSyncedAt: current.lastSyncedAt,
          lastScheduledSyncSlot: current.lastScheduledSyncSlot,
          items: [...current.items],
        }).pipe(Effect.option);
        if (payload._tag === "None") return;
        yield* fs.writeFileString(storagePath, payload.value).pipe(Effect.ignore);
      }),
    );
  });

  const toSnapshot = (s: RuntimeState): ReviewDashboardSnapshot => ({
    autoRunEnabled: s.autoRunEnabled,
    autoActEnabled: s.autoActEnabled,
    maxConcurrency: s.maxConcurrency,
    starredAuthors: [...s.starredAuthors],
    lastSyncedAt: s.lastSyncedAt,
    syncing: s.syncing,
    syncError: s.syncError,
    activeRunKeys: [...s.activeRunKeys],
    queuedRunKeys: [...s.queuedRunKeys],
    // The dashboard polls every five seconds. Fetch older activity only on expansion.
    items: s.items.map((item) =>
      item.activity && item.activity.length > 4
        ? { ...item, activity: item.activity.slice(0, 4), activityCount: item.activity.length }
        : item,
    ),
  });

  const getSnapshot = Effect.fn("ReviewDashboardService.getSnapshot")(function* () {
    return toSnapshot(yield* Ref.get(stateRef));
  });

  const getActivity = Effect.fn("ReviewDashboardService.getActivity")(function* (key: string) {
    return (yield* Ref.get(stateRef)).items.find((item) => item.key === key)?.activity ?? [];
  });

  const updateRecord = (key: string, fn: (rec: PrReviewRecord) => PrReviewRecord) =>
    Ref.update(stateRef, (s) => ({
      ...s,
      items: sortRecords(
        s.items.map((item) => (item.key === key ? fn(item) : item)),
        s.starredAuthors,
      ),
    })).pipe(Effect.andThen(persistState()));

  const resolveRepoProject = Effect.fn("ReviewDashboardService.resolveRepoProject")(function* (
    repo: string,
  ) {
    const listed = yield* projectService
      .listPage({ cursor: 0, limit: 100 })
      .pipe(Effect.orElseSucceed(() => ({ projects: [] })));
    const lowerRepo = repo.toLowerCase();
    for (const proj of listed.projects) {
      const display = proj.repositoryIdentity?.displayName?.toLowerCase();
      const originDisplay = proj.repositoryIdentity?.origin?.displayName?.toLowerCase();
      if (display === lowerRepo || originDisplay === lowerRepo) {
        const exists = yield* fs.exists(proj.workspaceRoot).pipe(Effect.orElseSucceed(() => false));
        if (exists) {
          return { projectId: proj.id, cwd: proj.workspaceRoot };
        }
      }
    }
    return { projectId: null as ProjectId | null, cwd: NodeOS.homedir() || config.stateDir };
  });

  const resolveRepoCwd = (repo: string) =>
    resolveRepoProject(repo).pipe(Effect.map((match) => match.cwd));

  const settleReviewThreadIfNeeded = Effect.fn("ReviewDashboardService.settleReviewThreadIfNeeded")(
    function* (record: PrReviewRecord) {
      const candidateId =
        record.harborThreadId ??
        (record.claudeSessionId && CLAUDE_SESSION_ID_PATTERN.test(record.claudeSessionId)
          ? `import:claudeAgent:${record.claudeSessionId}`
          : null);
      if (!candidateId) return;
      const threadId = ThreadId.make(candidateId);
      const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
      if (Option.isNone(existing)) return;
      const { thread } = existing.value;
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.settledOverride !== null
      ) {
        return;
      }
      yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`harbor-review-settle:${record.key}:${threadId}`),
          threadId,
        })
        .pipe(Effect.ignore);
    },
  );

  const executeReviewNow = Effect.fn("ReviewDashboardService.executeReviewNow")(function* (
    key: string,
  ) {
    yield* reviewSemaphore
      .withPermit(
        Effect.gen(function* () {
          yield* Ref.update(stateRef, (s) => ({
            ...s,
            queuedRunKeys: s.queuedRunKeys.filter((k) => k !== key),
            activeRunKeys: s.activeRunKeys.includes(key)
              ? s.activeRunKeys
              : [...s.activeRunKeys, key],
            items: sortRecords(
              s.items.map((i) => (i.key === key ? { ...i, status: "running", error: null } : i)),
              s.starredAuthors,
            ),
          }));
          yield* persistState();

          const current = yield* Ref.get(stateRef);
          const record = current.items.find((i) => i.key === key);
          if (!record || record.prState !== "OPEN") return;

          const initial = yield* fetchPrSnapshot(record.repo, record.number);
          const viewer = yield* readGithubViewerLogin().pipe(Effect.orElseSucceed(() => ""));
          const repoProject = yield* resolveRepoProject(record.repo);
          const effectiveCwd =
            record.claudeSessionId && record.reviewCwd ? record.reviewCwd : repoProject.cwd;
          const parsed = yield* runInitialCodeReview({
            pr: initial,
            cwd: effectiveCwd,
            resumeSessionId: record.claudeSessionId,
          });
          const nowIso = yield* currentIso;
          // A full review can take minutes. Check for intervening comments and pushes before posting.
          const snap = yield* fetchPrSnapshot(record.repo, record.number);
          if (snap.headSha !== initial.headSha) {
            return yield* new ReviewDashboardError({
              operation: "review.run",
              status: 409,
              detail:
                "The pull request changed during review. Run Code Review again on the latest commit.",
            });
          }
          const newFeedback =
            discussionChanged(initial, snap) ||
            snap.reviewThreads.some(
              (t) =>
                !initial.reviewThreads.some(
                  (old) => t.id === old.id && t.comments.at(-1)?.id === old.comments.at(-1)?.id,
                ),
            );
          const sig = newFeedback ? null : reviewSignature(initial);
          const ciChanged = checkSignature(initial) !== checkSignature(snap);
          const viewerStatus = viewer ? viewerStatusFor(snap, viewer, record) : null;
          const latestState = yield* Ref.get(stateRef);
          const canAutoAct =
            latestState.autoActEnabled &&
            snap.state === "OPEN" &&
            viewerStatus !== null &&
            viewerStatus.state !== "APPROVED" &&
            !record.authoredByViewer &&
            !record.autoReviewSkipped;

          let nextDraftComments = parsed.draftComments.filter((c) => !isDuplicateFeedback(c, snap));
          let nextDraftApproval =
            ciChanged || newFeedback ? pendingAssessment(snap.checks) : parsed.draftApproval;
          let autoApproved = false;
          let activityNote = `Reviewed head ${snap.headSha.slice(0, 8)} with /code-review-xu.`;
          const newAutoActions: Array<AutoActionLogEntry> = [];

          if (canAutoAct) {
            const { blocking, nits } = selectAutoPostComments(nextDraftComments, snap);
            const alreadyCommentedOnHead =
              viewerStatus?.reviewedSha === snap.headSha ||
              (record.autoActions ?? []).some(
                (a) =>
                  a.headSha === snap.headSha &&
                  (a.kind === "post_comments" || a.kind === "status_note" || a.kind === "approve"),
              );
            const statusNote = newFeedback
              ? "I’ll take another look at the latest feedback on this commit."
              : ciChanged
                ? "I’ll take another look at the updated checks on this commit."
                : parsed.statusNote || buildFallbackStatusNote(parsed.triageRoute, snap.checks);
            const hasAnyBlockingDraft = parsed.draftComments.some(
              (c) => !c.postedAt && (c.severity === "critical" || c.severity === "medium"),
            );
            const approvalSummary = (nextDraftApproval?.summaryComment ?? "").trim();
            const eligibleToApprove =
              parsed.triageRoute === "ai_sufficient" &&
              blocking.length === 0 &&
              !hasAnyBlockingDraft &&
              viewerStatus.state !== "CHANGES_REQUESTED" &&
              !viewerStatus.waitingOnAuthor &&
              viewerStatus.blockingThreadIds.length === 0 &&
              nextDraftApproval?.eligible === true &&
              nextDraftApproval.ciVerified === true &&
              checksAreCleanForAutoApproval(snap.checks) &&
              approvalSummary.length > 0;

            if (eligibleToApprove && nextDraftApproval) {
              const approved = yield* approveGithubPr({
                repo: snap.repo,
                number: snap.number,
                headSha: snap.headSha,
                body: approvalSummary,
                comments: nits,
              }).pipe(Effect.option);
              if (approved._tag === "Some") {
                autoApproved = true;
                if (nits.length > 0) {
                  const nitIds = new Set(nits.map((c) => c.id));
                  nextDraftComments = nextDraftComments.map((c) =>
                    nitIds.has(c.id) ? { ...c, postedCommentId: "approved", postedAt: nowIso } : c,
                  );
                }
                nextDraftApproval = {
                  ...nextDraftApproval,
                  approvedAt: nowIso,
                };
                activityNote =
                  nits.length > 0
                    ? `Auto-approved AI-sufficient PR with ${nits.length} non-blocking nit${nits.length === 1 ? "" : "s"} at ${snap.headSha.slice(0, 8)}.`
                    : `Auto-approved AI-sufficient PR at ${snap.headSha.slice(0, 8)}.`;
                newAutoActions.push({
                  id: `auto:approve:${snap.headSha.slice(0, 8)}:${nowIso}`,
                  kind: "approve",
                  at: yield* currentIso,
                  headSha: snap.headSha,
                  summary:
                    nits.length > 0
                      ? `Auto-approved PR (+ ${nits.length} nit${nits.length === 1 ? "" : "s"})`
                      : "Auto-approved PR",
                  detail: approvalSummary,
                });
              }
            } else if (blocking.length > 0 || nits.length > 0) {
              const toPost = [...blocking, ...nits];
              const summaryBody = !hasAnyBlockingDraft && !alreadyCommentedOnHead ? statusNote : "";
              const postedId = yield* postPrInlineReview({
                repo: snap.repo,
                number: snap.number,
                headSha: snap.headSha,
                summaryBody,
                comments: toPost,
              }).pipe(Effect.option);
              if (postedId._tag === "Some") {
                const postedIds = new Set(toPost.map((c) => c.id));
                nextDraftComments = nextDraftComments.map((c) =>
                  postedIds.has(c.id)
                    ? { ...c, postedCommentId: postedId.value, postedAt: nowIso }
                    : c,
                );
                const summary = `Auto-posted ${toPost.length} inline comment${toPost.length === 1 ? "" : "s"}`;
                activityNote = `${summary} on ${snap.headSha.slice(0, 8)}.`;
                newAutoActions.push({
                  id: `auto:post:${snap.headSha.slice(0, 8)}:${nowIso}`,
                  kind: "post_comments",
                  at: yield* currentIso,
                  headSha: snap.headSha,
                  summary,
                  detail: [
                    ...(summaryBody ? [summaryBody] : []),
                    ...toPost.map((c) => `- \`${c.path}:${c.line}\`: ${c.body}`),
                  ].join("\n"),
                });
              }
            } else if (
              !alreadyCommentedOnHead &&
              !hasAnyBlockingDraft &&
              !snap.reviews.some(
                (r) =>
                  r.author.toLowerCase() === viewer.toLowerCase() &&
                  r.body?.trim() === statusNote.trim(),
              )
            ) {
              const postedId = yield* postPrInlineReview({
                repo: snap.repo,
                number: snap.number,
                headSha: snap.headSha,
                summaryBody: statusNote,
                comments: [],
              }).pipe(Effect.option);
              if (postedId._tag === "Some") {
                activityNote = `Auto-posted status note on ${snap.headSha.slice(0, 8)}.`;
                newAutoActions.push({
                  id: `auto:note:${snap.headSha.slice(0, 8)}:${nowIso}`,
                  kind: "status_note",
                  at: yield* currentIso,
                  headSha: snap.headSha,
                  summary: "Auto-posted review status note",
                  detail: statusNote,
                });
              }
            }
          }

          yield* updateRecord(key, (prev) => {
            const mergedAutoActions = [...(prev.autoActions ?? []), ...newAutoActions];
            const base = buildRecordFromSnapshot(
              snap,
              { ...prev, autoActions: mergedAutoActions },
              nowIso,
              viewer || undefined,
            );
            const isApprovedNow = autoApproved || base.viewerReviewState === "APPROVED";
            return {
              ...base,
              status: isApprovedNow ? "approved" : "watching",
              viewerReviewState: autoApproved ? "APPROVED" : base.viewerReviewState,
              viewerReviewedSha: autoApproved ? snap.headSha : base.viewerReviewedSha,
              viewerReviewedAt: autoApproved ? nowIso : base.viewerReviewedAt,
              triageRoute: parsed.triageRoute,
              triageReason: parsed.triageReason,
              whySummary: parsed.whySummary,
              howSummary: parsed.howSummary,
              scopeSummary: parsed.scopeSummary,
              skillStatus: parsed.skillStatus,
              reportMarkdown: parsed.reportMarkdown,
              draftComments: nextDraftComments,
              draftApproval: nextDraftApproval,
              watchEnabled:
                snap.state === "OPEN" &&
                !prev.authoredByViewer &&
                !isApprovedNow &&
                !prev.autoReviewSkipped,
              claudeSessionId: parsed.claudeSessionId ?? prev.claudeSessionId ?? null,
              claudeModel: parsed.claudeModel ?? prev.claudeModel ?? null,
              reviewCwd: effectiveCwd,
              matchedProjectId: repoProject.projectId ?? prev.matchedProjectId ?? null,
              lastReviewedSha: snap.headSha,
              lastReviewedAt: nowIso,
              activity: addActivity(base, {
                id: `review:${nowIso}`,
                kind: "review",
                at: nowIso,
                headSha: snap.headSha,
                summary: `${prev.lastReviewedSha ? "Re-review" : "Code review"} completed · ${parsed.triageRoute === "ai_sufficient" ? "AI sufficient" : "Human review needed"}`,
                detail: parsed.howSummary || parsed.whySummary || parsed.triageReason,
              }),
              lastCheckedAt: nowIso,
              lastFollowUpSignature: sig,
              lastActivityNote: activityNote,
              autoActions: mergedAutoActions,
              error: null,
            };
          });
        }),
      )
      .pipe(
        Effect.catch((error) =>
          currentIso.pipe(
            Effect.flatMap((at) => {
              const message = error instanceof Error ? error.message : String(error);
              return updateRecord(key, (prev) => ({
                ...prev,
                status: "error",
                error: message,
                lastReadSignature: null,
                activity: addActivity(prev, {
                  id: `error:${at}`,
                  kind: "error",
                  at,
                  headSha: prev.headSha,
                  summary: prev.lastReviewedSha ? "Re-review failed" : "Code review failed",
                  detail: message,
                }),
              }));
            }),
          ),
        ),
        Effect.onInterrupt(() =>
          updateRecord(key, (prev) => ({
            ...prev,
            status: idleStatusFor(prev),
          })),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            runFibers.delete(key);
            yield* Ref.update(stateRef, (s) => ({
              ...s,
              activeRunKeys: s.activeRunKeys.filter((k) => k !== key),
              queuedRunKeys: s.queuedRunKeys.filter((k) => k !== key),
            }));
          }),
        ),
      );
  });

  const enqueueReviewFiber = Effect.fn("ReviewDashboardService.enqueueReviewFiber")(function* (
    key: string,
  ) {
    const enqueued = yield* Ref.modify(stateRef, (s) => {
      if (s.activeRunKeys.includes(key) || s.queuedRunKeys.includes(key) || runFibers.has(key)) {
        return [false, s] as const;
      }
      const target = s.items.find((i) => i.key === key);
      if (!target || target.prState !== "OPEN") return [false, s] as const;
      return [
        true,
        {
          ...s,
          queuedRunKeys: [...s.queuedRunKeys, key],
        },
      ] as const;
    });
    if (!enqueued) return;
    const fiber = yield* Effect.forkDetach(provideRuntime(executeReviewNow(key)));
    runFibers.set(key, fiber);
  });

  const executeFollowUpNow = Effect.fn("ReviewDashboardService.executeFollowUpNow")(function* (
    key: string,
    viewer: string,
    snapshot: GithubPrSnapshot,
    plan: ReturnType<typeof reviewRefreshPlan>,
  ) {
    yield* reviewSemaphore
      .withPermit(
        Effect.gen(function* () {
          yield* Ref.update(stateRef, (s) => ({
            ...s,
            queuedRunKeys: s.queuedRunKeys.filter((k) => k !== key),
            activeRunKeys: s.activeRunKeys.includes(key)
              ? s.activeRunKeys
              : [...s.activeRunKeys, key],
          }));

          const current = yield* Ref.get(stateRef);
          const record = current.items.find((i) => i.key === key);
          if (
            !record ||
            record.prState !== "OPEN" ||
            record.authoredByViewer === true ||
            record.autoReviewSkipped === true ||
            record.viewerReviewState === "APPROVED" ||
            Boolean(record.draftApproval?.approvedAt)
          ) {
            return;
          }

          const reviewerThreads = snapshot.reviewThreads.filter((t) =>
            t.comments.some((c) => c.author.toLowerCase() === viewer.toLowerCase()),
          );
          const cwd = record.reviewCwd ?? (yield* resolveRepoCwd(record.repo));
          const followUp = yield* runFollowUpVerification({
            pr: snapshot,
            viewer,
            triageRoute: record.triageRoute,
            previousSha: record.lastReviewedSha,
            ciOnly: plan.ciOnly,
            triageReason: record.triageReason,
            cwd,
            resumeSessionId: record.claudeSessionId,
          }).pipe(Effect.option);

          const nowIso = yield* currentIso;
          const refreshed =
            followUp._tag === "Some"
              ? yield* fetchPrSnapshot(record.repo, record.number).pipe(Effect.option)
              : Option.none();
          if (followUp._tag === "None" || refreshed._tag === "None") {
            yield* updateRecord(key, (prev) => ({
              ...prev,
              lastCheckedAt: nowIso,
              lastReadSignature: null,
              activity: addActivity(prev, {
                id: `follow-up-error:${nowIso}`,
                kind: "error",
                at: nowIso,
                headSha: snapshot.headSha,
                summary:
                  followUp._tag === "None"
                    ? "Follow-up review failed"
                    : "Could not verify the PR on GitHub after follow-up",
              }),
            }));
            return;
          }

          const live = refreshed.value;
          const viewerStatus = viewerStatusFor(live, viewer, record);
          if (
            live.state !== "OPEN" ||
            viewerStatus.state === "APPROVED" ||
            reviewSignature(live) !== plan.signature ||
            discussionChanged(snapshot, live)
          ) {
            yield* updateRecord(key, (prev) => {
              const base = buildRecordFromSnapshot(live, prev, nowIso, viewer);
              return {
                ...base,
                activity: addActivity(base, {
                  id: `follow-up:${nowIso}`,
                  kind: "follow_up",
                  at: nowIso,
                  headSha: snapshot.headSha,
                  summary: "Skipped follow-up actions because the PR changed during review",
                }),
              };
            });
            return;
          }
          const latestState = yield* Ref.get(stateRef);
          const canAutoAct =
            latestState.autoActEnabled &&
            latestState.items.some((item) => item.key === key && item.watchEnabled);

          let nextThreadActions = enrichThreadActionsFromSnapshot(
            plan.ciOnly
              ? record.draftThreadActions
              : followUp.value.draftThreadActions.filter((action) =>
                  reviewerThreads.some((t) => t.id === action.threadId),
                ),
            live,
            viewer,
          );
          let nextDraftApproval = followUp.value.draftApproval;
          let autoApproved = false;
          let activityNote = followUp.value.activityNote;
          const newAutoActions: Array<AutoActionLogEntry> = [];
          const resolvedThreadIds = new Set<string>();
          const unresolvedThreadIds = new Set<string>();

          if (canAutoAct) {
            let blockingActionTaken = false;
            const updatedActions: Array<DraftThreadAction> = [];
            for (const action of plan.ciOnly ? [] : nextThreadActions) {
              const reply = action.draftReply?.trim() ?? "";
              const thread = live.reviewThreads.find((t) => t.id === action.threadId);
              const replyText =
                reply &&
                thread &&
                isDuplicateFeedback({ path: thread.path, line: thread.line, body: reply }, live)
                  ? ""
                  : reply;
              const skipAlreadyResolved =
                action.proposedAction === "resolve" && action.isResolved === true;
              const skipAlreadyUnresolved =
                action.proposedAction === "unresolve" &&
                action.isResolved === false &&
                replyText.length === 0;
              const skipEmptyReply = action.proposedAction === "reply" && replyText.length === 0;
              if (skipAlreadyResolved || skipAlreadyUnresolved || skipEmptyReply) {
                updatedActions.push(action);
                continue;
              }
              const executed = yield* executeGithubThreadAction({
                threadId: action.threadId,
                action: action.proposedAction,
                replyBody: replyText || undefined,
              }).pipe(Effect.option);
              if (executed._tag === "Some") {
                if (action.proposedAction === "resolve") {
                  resolvedThreadIds.add(action.threadId);
                } else {
                  blockingActionTaken = true;
                  if (action.proposedAction === "unresolve") {
                    unresolvedThreadIds.add(action.threadId);
                  }
                }
                const loc = `${action.path || "thread"}${action.line !== null ? `:${action.line}` : ""}`;
                const verb =
                  action.proposedAction === "resolve"
                    ? "Auto-resolved"
                    : action.proposedAction === "unresolve"
                      ? "Auto-unresolved"
                      : "Auto-replied on";
                newAutoActions.push({
                  id: `auto:${action.proposedAction}:${action.threadId}:${nowIso}`,
                  kind: action.proposedAction,
                  at: yield* currentIso,
                  headSha: live.headSha,
                  summary: `${verb} ${loc}`,
                  detail: replyText || action.reason,
                });
                updatedActions.push({
                  ...action,
                  executedAt: nowIso,
                  ...(action.proposedAction === "resolve"
                    ? { isResolved: true }
                    : action.proposedAction === "unresolve"
                      ? { isResolved: false }
                      : {}),
                });
              } else {
                updatedActions.push(action);
              }
            }
            if (!plan.ciOnly) nextThreadActions = updatedActions;

            const remainingUnresolved = new Set(viewerStatus.blockingThreadIds);
            for (const tid of resolvedThreadIds) remainingUnresolved.delete(tid);
            for (const tid of unresolvedThreadIds) remainingUnresolved.add(tid);

            const approvalSummary = (nextDraftApproval?.summaryComment ?? "").trim();
            const eligibleToApprove =
              followUp.value.triageRoute === "ai_sufficient" &&
              !blockingActionTaken &&
              remainingUnresolved.size === 0 &&
              (!viewerStatus.waitingOnAuthor || resolvedThreadIds.size > 0) &&
              viewerStatus.state !== "CHANGES_REQUESTED" &&
              !record.draftComments.some((c) => !c.postedAt && c.severity !== "nit") &&
              nextDraftApproval?.eligible === true &&
              nextDraftApproval.ciVerified === true &&
              checksAreCleanForAutoApproval(live.checks) &&
              approvalSummary.length > 0;
            if (eligibleToApprove && nextDraftApproval) {
              const { nits } = selectAutoPostComments(record.draftComments, live);
              const approved = yield* approveGithubPr({
                repo: live.repo,
                number: live.number,
                headSha: live.headSha,
                body: approvalSummary,
                comments: nits,
              }).pipe(Effect.option);
              if (approved._tag === "Some") {
                autoApproved = true;
                nextDraftApproval = {
                  ...nextDraftApproval,
                  approvedAt: nowIso,
                };
                activityNote = `Auto-approved AI-sufficient PR after follow-up at ${live.headSha.slice(0, 8)}.`;
                newAutoActions.push({
                  id: `auto:approve:${live.headSha.slice(0, 8)}:${nowIso}`,
                  kind: "approve",
                  at: yield* currentIso,
                  headSha: live.headSha,
                  summary: "Auto-approved PR",
                  detail: approvalSummary,
                });
              }
            }
          }

          yield* updateRecord(key, (prev) => {
            const base = buildRecordFromSnapshot(live, prev, nowIso, viewer);
            const isApprovedNow = autoApproved || base.viewerReviewState === "APPROVED";
            // Save a stricter route even when CI assessment is incomplete. Retry CI on the next sync.
            const retryCi = plan.ciOnly && !nextDraftApproval;
            return {
              ...base,
              status: isApprovedNow ? "approved" : base.status,
              viewerReviewState: autoApproved ? "APPROVED" : base.viewerReviewState,
              viewerReviewedSha: autoApproved ? live.headSha : base.viewerReviewedSha,
              viewerReviewedAt: autoApproved ? nowIso : base.viewerReviewedAt,
              watchEnabled: isApprovedNow ? false : base.watchEnabled,
              viewerUnresolvedThreads: (base.viewerUnresolvedThreads ?? []).filter(
                (t) => !resolvedThreadIds.has(t.threadId),
              ),
              claudeSessionId: followUp.value.claudeSessionId ?? prev.claudeSessionId ?? null,
              claudeModel: followUp.value.claudeModel ?? prev.claudeModel ?? null,
              reviewCwd: prev.reviewCwd ?? cwd,
              draftThreadActions: nextThreadActions,
              triageRoute: followUp.value.triageRoute,
              triageReason: followUp.value.triageReason ?? base.triageReason,
              draftApproval: retryCi ? pendingAssessment(live.checks) : nextDraftApproval,
              lastCheckedAt: nowIso,
              lastFollowUpSignature: retryCi ? prev.lastFollowUpSignature : plan.signature,
              lastReadSignature: null,
              activity: addActivity(base, {
                id: `follow-up:${nowIso}`,
                kind: "follow_up",
                at: nowIso,
                headSha: live.headSha,
                summary: plan.ciOnly ? "Rechecked CI results" : "Follow-up review completed",
                detail: followUp.value.activityNote,
              }),
              lastActivityNote: activityNote,
              autoActions: [...(prev.autoActions ?? []), ...newAutoActions],
            };
          });
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            runFibers.delete(key);
            yield* Ref.update(stateRef, (s) => ({
              ...s,
              activeRunKeys: s.activeRunKeys.filter((k) => k !== key),
              queuedRunKeys: s.queuedRunKeys.filter((k) => k !== key),
            }));
          }),
        ),
      );
  });

  const enqueueFollowUpFiber = Effect.fn("ReviewDashboardService.enqueueFollowUpFiber")(function* (
    key: string,
    viewer: string,
    live: GithubPrSnapshot,
    plan: ReturnType<typeof reviewRefreshPlan>,
  ) {
    const enqueued = yield* Ref.modify(stateRef, (s) => {
      if (s.activeRunKeys.includes(key) || s.queuedRunKeys.includes(key) || runFibers.has(key)) {
        return [false, s] as const;
      }
      const target = s.items.find((i) => i.key === key);
      if (
        !target ||
        target.prState !== "OPEN" ||
        target.authoredByViewer === true ||
        target.autoReviewSkipped === true ||
        target.viewerReviewState === "APPROVED" ||
        Boolean(target.draftApproval?.approvedAt)
      ) {
        return [false, s] as const;
      }
      return [
        true,
        {
          ...s,
          queuedRunKeys: [...s.queuedRunKeys, key],
        },
      ] as const;
    });
    if (!enqueued) return;
    const fiber = yield* Effect.forkDetach(
      provideRuntime(executeFollowUpNow(key, viewer, live, plan)),
    );
    runFibers.set(key, fiber);
  });

  const checkSingleWatchedPr = Effect.fn("ReviewDashboardService.checkSingleWatchedPr")(function* (
    key: string,
    viewer: string,
    prefetchedLive?: GithubPrSnapshot,
  ) {
    const current = yield* Ref.get(stateRef);
    const record = current.items.find((i) => i.key === key);
    if (
      !record ||
      record.prState !== "OPEN" ||
      record.authoredByViewer === true ||
      record.autoReviewSkipped === true ||
      record.viewerReviewState === "APPROVED" ||
      Boolean(record.draftApproval?.approvedAt) ||
      current.activeRunKeys.includes(key) ||
      current.queuedRunKeys.includes(key)
    ) {
      return;
    }

    let live = prefetchedLive;
    if (!live) {
      const snap = yield* fetchPrSnapshot(record.repo, record.number).pipe(Effect.option);
      if (snap._tag === "None") return;
      live = snap.value;
    }
    const nowIso = yield* currentIso;

    if (live.state !== "OPEN") {
      yield* updateRecord(key, (prev) => ({
        ...buildRecordFromSnapshot(live, prev, nowIso, viewer),
        watchEnabled: false,
        lastCheckedAt: nowIso,
        lastActivityNote: live.state === "MERGED" ? "PR merged." : "PR closed.",
      }));
      if (live.state === "MERGED") {
        yield* settleReviewThreadIfNeeded(record);
      }
      return;
    }

    const plan = reviewRefreshPlan(record, live, viewer);
    const nextSig = plan.signature;
    const liveViewerStatus = viewerStatusFor(live, viewer, record);
    if (liveViewerStatus.state === "APPROVED") {
      yield* updateRecord(key, (prev) => buildRecordFromSnapshot(live, prev, nowIso, viewer));
      return;
    }
    const hasUnpostedBlocking = record.draftComments.some(
      (c) => !c.postedAt && (c.severity === "critical" || c.severity === "medium"),
    );
    const readyForImmediateAutoApprove =
      current.autoActEnabled &&
      record.triageRoute === "ai_sufficient" &&
      record.lastReviewedSha === live.headSha &&
      !hasUnpostedBlocking &&
      liveViewerStatus.state !== "CHANGES_REQUESTED" &&
      !liveViewerStatus.waitingOnAuthor &&
      liveViewerStatus.blockingThreadIds.length === 0 &&
      !plan.ciChanged &&
      !plan.shouldVerify &&
      record.draftApproval?.eligible === true &&
      record.draftApproval.ciVerified === true &&
      !record.draftApproval.approvedAt &&
      (record.draftApproval.summaryComment ?? "").trim().length > 0 &&
      checksAreCleanForAutoApproval(live.checks);

    if (readyForImmediateAutoApprove && record.draftApproval) {
      const approvalSummary = record.draftApproval.summaryComment.trim();
      const { nits } = selectAutoPostComments(record.draftComments, live);
      const approved = yield* approveGithubPr({
        repo: live.repo,
        number: live.number,
        headSha: live.headSha,
        body: approvalSummary,
        comments: nits,
      }).pipe(Effect.option);
      if (approved._tag === "Some") {
        const nitIds = new Set(nits.map((c) => c.id));
        const newAction: AutoActionLogEntry = {
          id: `auto:approve:${live.headSha.slice(0, 8)}:${nowIso}`,
          kind: "approve",
          at: yield* currentIso,
          headSha: live.headSha,
          summary:
            nits.length > 0
              ? `Auto-approved PR (+ ${nits.length} nit${nits.length === 1 ? "" : "s"})`
              : "Auto-approved PR",
          detail: approvalSummary,
        };
        yield* updateRecord(key, (prev) => ({
          ...buildRecordFromSnapshot(live, prev, nowIso, viewer),
          status: "approved",
          viewerReviewState: "APPROVED",
          viewerReviewedSha: live.headSha,
          viewerReviewedAt: nowIso,
          watchEnabled: false,
          draftComments: prev.draftComments.map((c) =>
            nitIds.has(c.id) ? { ...c, postedCommentId: "approved", postedAt: nowIso } : c,
          ),
          draftApproval: prev.draftApproval ? { ...prev.draftApproval, approvedAt: nowIso } : null,
          lastCheckedAt: nowIso,
          lastFollowUpSignature: nextSig,
          lastActivityNote: `Auto-approved AI-sufficient PR at ${live.headSha.slice(0, 8)}.`,
          autoActions: [...(prev.autoActions ?? []), newAction],
        }));
        return;
      }
    }

    if (nextSig === record.lastFollowUpSignature) {
      if (!prefetchedLive) {
        yield* updateRecord(key, (prev) => ({
          ...buildRecordFromSnapshot(live, prev, nowIso, viewer),
          lastCheckedAt: nowIso,
        }));
      }
      return;
    }

    if (!plan.shouldVerify) {
      yield* updateRecord(key, (prev) => ({
        ...buildRecordFromSnapshot(live, prev, nowIso, viewer),
        lastCheckedAt: nowIso,
        lastFollowUpSignature: nextSig,
      }));
      return;
    }

    yield* enqueueFollowUpFiber(key, viewer, live, plan);
  });

  const scheduleWatchedWork = Effect.fn("ReviewDashboardService.scheduleWatchedWork")(function* (
    viewer?: string,
    prefetchedSnapshots?: ReadonlyMap<string, GithubPrSnapshot>,
  ) {
    const current = yield* Ref.get(stateRef);
    if (!current.autoRunEnabled) return;
    const starredSet = new Set(current.starredAuthors.map((a) => a.toLowerCase()));
    const byPriority = (a: PrReviewRecord, b: PrReviewRecord) => {
      const aStar = starredSet.has(a.author.toLowerCase()) ? 0 : 1;
      const bStar = starredSet.has(b.author.toLowerCase()) ? 0 : 1;
      if (aStar !== bStar) return aStar - bStar;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    };

    const eligible = current.items
      .filter(
        (item) =>
          item.prState === "OPEN" &&
          item.authoredByViewer !== true &&
          item.autoReviewSkipped !== true &&
          item.viewerReviewState !== "APPROVED" &&
          !item.draftApproval?.approvedAt &&
          !current.activeRunKeys.includes(item.key) &&
          !current.queuedRunKeys.includes(item.key),
      )
      .toSorted(byPriority);

    const unreviewed = eligible.filter(
      (item) => item.lastReviewedSha === null && item.status === "queued",
    );
    for (const item of unreviewed) {
      yield* enqueueReviewFiber(item.key);
    }

    const followUpCandidates = eligible.filter(
      (item) =>
        item.lastReviewedSha !== null ||
        item.viewerReviewState === "COMMENTED" ||
        item.viewerReviewState === "CHANGES_REQUESTED",
    );
    if (followUpCandidates.length === 0) return;

    const resolvedViewer =
      viewer ?? (yield* readGithubViewerLogin().pipe(Effect.orElseSucceed(() => "")));
    if (!resolvedViewer) return;

    for (const item of followUpCandidates) {
      yield* checkSingleWatchedPr(item.key, resolvedViewer, prefetchedSnapshots?.get(item.key));
    }
  });

  const cancelKeys = Effect.fn("ReviewDashboardService.cancelKeys")(function* (
    keys: ReadonlyArray<string>,
  ) {
    for (const key of keys) {
      const fiber = runFibers.get(key);
      runFibers.delete(key);
      if (fiber) {
        yield* Fiber.interrupt(fiber);
      }
    }
    const keySet = new Set(keys);
    yield* Ref.update(stateRef, (s) => ({
      ...s,
      activeRunKeys: s.activeRunKeys.filter((k) => !keySet.has(k)),
      queuedRunKeys: s.queuedRunKeys.filter((k) => !keySet.has(k)),
      items: sortRecords(
        s.items.map((item) =>
          keySet.has(item.key) && item.status === "running"
            ? { ...item, status: idleStatusFor(item) }
            : item,
        ),
        s.starredAuthors,
      ),
    }));
    yield* persistState();
  });

  const cancelReview = Effect.fn("ReviewDashboardService.cancelReview")(function* (input?: {
    readonly key?: string | undefined;
  }) {
    if (input?.key) {
      yield* cancelKeys([input.key]);
      // Stopping a specific PR also opts it out of future auto-runs so the 2h poll won't restart it.
      yield* updateRecord(input.key, (prev) => ({ ...prev, autoReviewSkipped: true }));
      return toSnapshot(yield* Ref.get(stateRef));
    }
    // Stop all: turn off auto-run too so nothing immediately re-queues.
    yield* Ref.update(stateRef, (s) => ({ ...s, autoRunEnabled: false }));
    const current = yield* Ref.get(stateRef);
    const allKeys = Array.from(
      new Set([...current.activeRunKeys, ...current.queuedRunKeys, ...runFibers.keys()]),
    );
    yield* cancelKeys(allKeys);
    return toSnapshot(yield* Ref.get(stateRef));
  });

  const setSkipAutoReview = Effect.fn("ReviewDashboardService.setSkipAutoReview")(
    function* (input: { readonly key: string; readonly skipped: boolean }) {
      const current = yield* Ref.get(stateRef);
      if (!current.items.some((i) => i.key === input.key)) {
        return yield* new ReviewDashboardError({
          operation: "review.skipAutoReview",
          status: 404,
          detail: `Pull request '${input.key}' not found.`,
        });
      }
      if (input.skipped) {
        yield* cancelKeys([input.key]);
      }
      yield* updateRecord(input.key, (prev) => ({
        ...prev,
        autoReviewSkipped: input.skipped,
        watchEnabled:
          !input.skipped &&
          prev.prState === "OPEN" &&
          prev.authoredByViewer !== true &&
          prev.viewerReviewState !== "APPROVED" &&
          !prev.draftApproval?.approvedAt,
      }));
      if (!input.skipped) {
        yield* scheduleWatchedWork();
      }
      return toSnapshot(yield* Ref.get(stateRef));
    },
    provideRuntime,
  );

  const syncQueue = Effect.fn("ReviewDashboardService.syncQueue")(function* () {
    yield* Ref.update(stateRef, (s) => ({ ...s, syncing: true, syncError: null }));
    const fetched = yield* fetchDirectReviewQueue().pipe(
      Effect.tapError((error) =>
        Ref.update(stateRef, (s) => ({
          ...s,
          syncing: false,
          syncError: error.message,
        })),
      ),
    );

    const nowIso = yield* currentIso;
    const existingItems = (yield* Ref.get(stateRef)).items;
    const liveSnapshots = new Map(
      fetched.items.map((snap) => [prReviewKey(snap.repo, snap.number), snap]),
    );
    const retained = new Set<string>();

    const nowMs = Date.parse(nowIso);
    // Refresh previously open reviewed/threaded/auto-acted PRs that fell out of the open search query.
    for (const prev of existingItems) {
      if (liveSnapshots.has(prev.key)) continue;
      const keepableHistory =
        prev.lastReviewedSha !== null ||
        prev.harborThreadId !== null ||
        (prev.autoActions?.length ?? 0) > 0;
      if (prev.prState === "OPEN" && (keepableHistory || prev.watchEnabled)) {
        const refreshed = yield* fetchPrSnapshot(prev.repo, prev.number).pipe(Effect.option);
        if (refreshed._tag === "Some") {
          liveSnapshots.set(prev.key, refreshed.value);
        } else {
          retained.add(prev.key);
        }
      } else if (keepableHistory) {
        const updatedMs = Date.parse(prev.updatedAt);
        const withinRetention =
          !Number.isFinite(updatedMs) ||
          !Number.isFinite(nowMs) ||
          nowMs - updatedMs <= MERGED_RETENTION_MS;
        if (withinRetention) {
          retained.add(prev.key);
        }
      }
    }

    // A review can finish while GitHub fetches the rest of the queue. Apply the
    // snapshots to the latest records so a refresh never drops its report or activity.
    const newlyMergedRecords = yield* Ref.modify(stateRef, (s) => {
      const latest = new Map(s.items.map((item) => [item.key, item]));
      const nextItems = s.items.filter((item) => retained.has(item.key));
      const merged: PrReviewRecord[] = [];
      for (const [key, snap] of liveSnapshots) {
        const prev = latest.get(key);
        const next = buildRecordFromSnapshot(snap, prev, nowIso, fetched.viewer);
        if (prev && prev.prState !== "MERGED" && next.prState === "MERGED") merged.push(next);
        nextItems.push(next);
      }
      return [
        merged,
        {
          ...s,
          syncing: false,
          syncError: null,
          lastSyncedAt: nowIso,
          items: sortRecords(nextItems, s.starredAuthors),
        },
      ] as const;
    });
    yield* persistState();
    for (const mergedRecord of newlyMergedRecords) {
      yield* settleReviewThreadIfNeeded(mergedRecord);
    }
    yield* scheduleWatchedWork(fetched.viewer, liveSnapshots);
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const checkWatchedNow = Effect.fn("ReviewDashboardService.checkWatchedNow")(function* (input?: {
    readonly key?: string | undefined;
  }) {
    const viewer = yield* readGithubViewerLogin();
    const current = yield* Ref.get(stateRef);
    const targets = input?.key
      ? current.items.filter((i) => i.key === input.key)
      : current.items.filter(
          (i) =>
            i.prState === "OPEN" &&
            i.authoredByViewer !== true &&
            i.autoReviewSkipped !== true &&
            i.viewerReviewState !== "APPROVED" &&
            !i.draftApproval?.approvedAt,
        );
    for (const target of targets) {
      yield* checkSingleWatchedPr(target.key, viewer);
    }
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const maybeRunScheduledSync = Effect.fn("ReviewDashboardService.maybeRunScheduledSync")(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const slot = pacificSyncSlot(nowMs);
      if (slot === null) return;
      const current = yield* Ref.get(stateRef);
      if (current.syncing || current.lastScheduledSyncSlot === slot) return;
      yield* Ref.update(stateRef, (s) => ({ ...s, lastScheduledSyncSlot: slot }));
      yield* persistState();
      yield* syncQueue().pipe(Effect.ignore);
    },
  );

  // Automatic queue & watch refresh (15m weekdays, 2h weekends, 5am-10pm PT).
  yield* Effect.forkScoped(
    maybeRunScheduledSync().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced(SCHEDULED_SYNC_TICK_INTERVAL)),
      Effect.delay(Duration.seconds(15)),
    ),
  );

  // Settle any review threads whose PR was already merged before restart.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const current = yield* Ref.get(stateRef);
      for (const item of current.items) {
        if (item.prState === "MERGED") {
          yield* settleReviewThreadIfNeeded(item);
        }
      }
    }).pipe(Effect.ignore, Effect.delay(Duration.seconds(5))),
  );

  const updateSettings = Effect.fn("ReviewDashboardService.updateSettings")(function* (input: {
    readonly autoRunEnabled?: boolean | undefined;
    readonly autoActEnabled?: boolean | undefined;
    readonly maxConcurrency?: number | undefined;
    readonly starredAuthors?: ReadonlyArray<string> | undefined;
  }) {
    yield* Ref.update(stateRef, (s) => {
      const nextStarred =
        input.starredAuthors !== undefined
          ? normalizeStarredAuthors(input.starredAuthors)
          : s.starredAuthors;
      return {
        ...s,
        autoRunEnabled: input.autoRunEnabled ?? s.autoRunEnabled,
        autoActEnabled: input.autoActEnabled ?? s.autoActEnabled,
        maxConcurrency:
          input.maxConcurrency !== undefined
            ? Math.max(1, Math.min(4, Math.round(input.maxConcurrency)))
            : s.maxConcurrency,
        starredAuthors: nextStarred,
        items: input.starredAuthors !== undefined ? sortRecords(s.items, nextStarred) : s.items,
      };
    });
    yield* persistState();
    if (input.autoRunEnabled === true) {
      yield* scheduleWatchedWork();
    } else if (input.autoRunEnabled === false) {
      // Stop queued runs waiting for a semaphore slot so turning Auto-run off takes effect immediately.
      const queued = (yield* Ref.get(stateRef)).queuedRunKeys;
      if (queued.length > 0) {
        yield* cancelKeys(queued);
      }
    }
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const triggerReview = Effect.fn("ReviewDashboardService.triggerReview")(function* (input: {
    readonly key: string;
  }) {
    const current = yield* Ref.get(stateRef);
    const exists = current.items.some((i) => i.key === input.key);
    if (!exists) {
      return yield* new ReviewDashboardError({
        operation: "review.trigger",
        status: 404,
        detail: `Pull request '${input.key}' is not in the dashboard queue.`,
      });
    }
    yield* enqueueReviewFiber(input.key);
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const toggleWatch = Effect.fn("ReviewDashboardService.toggleWatch")(function* (input: {
    readonly key: string;
    readonly enabled: boolean;
  }) {
    return yield* setSkipAutoReview({ key: input.key, skipped: !input.enabled });
  });

  const postDraftComments = Effect.fn("ReviewDashboardService.postDraftComments")(
    function* (input: {
      readonly key: string;
      readonly commentIds: ReadonlyArray<string>;
      readonly summaryBody?: string | undefined;
      readonly editedBodies?: Readonly<Record<string, string>> | undefined;
    }) {
      const current = yield* Ref.get(stateRef);
      const record = current.items.find((i) => i.key === input.key);
      if (!record) {
        return yield* new ReviewDashboardError({
          operation: "review.postComments",
          status: 404,
          detail: `Pull request '${input.key}' not found.`,
        });
      }
      const idSet = new Set(input.commentIds);
      const selected = record.draftComments
        .filter((c) => idSet.has(c.id) && !c.postedAt)
        .map((c) => ({
          ...c,
          body: input.editedBodies?.[c.id]?.trim() || c.body,
        }));
      if (selected.length === 0) {
        return yield* new ReviewDashboardError({
          operation: "review.postComments",
          status: 400,
          detail: "No unposted comments selected.",
        });
      }

      const live = yield* fetchPrSnapshot(record.repo, record.number);
      if (
        live.headSha !== (record.lastReviewedSha ?? record.headSha) ||
        selected.some((c) => isDuplicateFeedback(c, live))
      ) {
        return yield* new ReviewDashboardError({
          operation: "review.postComments",
          status: 409,
          detail:
            "The commit changed or the selected feedback is already on GitHub. Refresh and check the selected comments before posting.",
        });
      }
      const reviewId = yield* postPrInlineReview({
        repo: record.repo,
        number: record.number,
        headSha: record.headSha,
        summaryBody: input.summaryBody?.trim() ?? "",
        comments: selected,
      });
      const nowIso = yield* currentIso;
      yield* updateRecord(input.key, (prev) => ({
        ...prev,
        watchEnabled: !prev.autoReviewSkipped && prev.prState === "OPEN",
        ...manualAction(
          prev,
          nowIso,
          "post_comments",
          `Posted ${selected.length} inline comment${selected.length === 1 ? "" : "s"} to GitHub.`,
          selected.map((c) => `- \`${c.path}:${c.line}\`: ${c.body}`).join("\n"),
        ),
        draftComments: prev.draftComments.map((c) =>
          idSet.has(c.id)
            ? {
                ...c,
                body: input.editedBodies?.[c.id]?.trim() || c.body,
                postedCommentId: reviewId,
                postedAt: nowIso,
              }
            : c,
        ),
      }));
      return toSnapshot(yield* Ref.get(stateRef));
    },
    provideRuntime,
  );

  const approvePr = Effect.fn("ReviewDashboardService.approvePr")(function* (input: {
    readonly key: string;
    readonly body?: string | undefined;
  }) {
    const current = yield* Ref.get(stateRef);
    const record = current.items.find((i) => i.key === input.key);
    if (!record) {
      return yield* new ReviewDashboardError({
        operation: "review.approve",
        status: 404,
        detail: `Pull request '${input.key}' not found.`,
      });
    }
    const body = (input.body ?? "").trim();
    yield* approveGithubPr({
      repo: record.repo,
      number: record.number,
      headSha: record.headSha,
      body,
    });
    const nowIso = yield* currentIso;
    yield* updateRecord(input.key, (prev) => ({
      ...prev,
      status: "approved",
      watchEnabled: false,
      viewerReviewState: "APPROVED",
      viewerReviewedSha: prev.headSha,
      viewerReviewedAt: nowIso,
      ...manualAction(prev, nowIso, "approve", "Approved PR on GitHub.", body),
      draftApproval: {
        eligible: true,
        reason: prev.draftApproval?.reason ?? "Approved by user.",
        summaryComment: body,
        ciVerified: prev.draftApproval?.ciVerified ?? true,
        ciNotes: prev.draftApproval?.ciNotes ?? "",
        approvedAt: nowIso,
      },
    }));
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const mergePr = Effect.fn("ReviewDashboardService.mergePr")(function* (input: {
    readonly key: string;
  }) {
    const current = yield* Ref.get(stateRef);
    const record = current.items.find((i) => i.key === input.key);
    if (!record) {
      return yield* new ReviewDashboardError({
        operation: "review.merge",
        status: 404,
        detail: `Pull request '${input.key}' not found.`,
      });
    }
    if (record.authoredByViewer !== true) {
      return yield* new ReviewDashboardError({
        operation: "review.merge",
        status: 403,
        detail: "Only pull requests authored by you can be merged from this dashboard.",
      });
    }
    if (record.prState !== "OPEN" || record.isDraft === true) {
      return yield* new ReviewDashboardError({
        operation: "review.merge",
        status: 409,
        detail: "Pull request must be open and non-draft to merge.",
      });
    }
    yield* mergeGithubPr({
      repo: record.repo,
      number: record.number,
      headSha: record.headSha,
    });
    const nowIso = yield* currentIso;
    yield* updateRecord(input.key, (prev) => ({
      ...prev,
      prState: "MERGED",
      status: "merged",
      watchEnabled: false,
      lastCheckedAt: nowIso,
      ...manualAction(prev, nowIso, "merge", "Merged PR on GitHub."),
    }));
    yield* settleReviewThreadIfNeeded(record);
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const closePr = Effect.fn("ReviewDashboardService.closePr")(function* (input: {
    readonly key: string;
  }) {
    const current = yield* Ref.get(stateRef);
    const record = current.items.find((i) => i.key === input.key);
    if (!record) {
      return yield* new ReviewDashboardError({
        operation: "review.close",
        status: 404,
        detail: `Pull request '${input.key}' not found.`,
      });
    }
    if (record.authoredByViewer !== true) {
      return yield* new ReviewDashboardError({
        operation: "review.close",
        status: 403,
        detail: "Only pull requests authored by you can be closed from this dashboard.",
      });
    }
    if (record.prState !== "OPEN") {
      return yield* new ReviewDashboardError({
        operation: "review.close",
        status: 409,
        detail: "Pull request must be open to close.",
      });
    }
    yield* closeGithubPr({
      repo: record.repo,
      number: record.number,
    });
    const nowIso = yield* currentIso;
    yield* updateRecord(input.key, (prev) => ({
      ...prev,
      prState: "CLOSED",
      status: "closed",
      watchEnabled: false,
      lastCheckedAt: nowIso,
      ...manualAction(prev, nowIso, "close", "Closed PR on GitHub."),
    }));
    return toSnapshot(yield* Ref.get(stateRef));
  }, provideRuntime);

  const markRead = Effect.fn("ReviewDashboardService.markRead")(function* (input: {
    readonly key: string;
    readonly signature: string | null;
  }) {
    const current = yield* Ref.get(stateRef);
    if (!current.items.some((i) => i.key === input.key)) {
      return yield* new ReviewDashboardError({
        operation: "review.markRead",
        status: 404,
        detail: `Pull request '${input.key}' not found.`,
      });
    }
    yield* updateRecord(input.key, (prev) => ({
      ...prev,
      lastReadSignature: input.signature,
    }));
    return toSnapshot(yield* Ref.get(stateRef));
  });

  const executeThreadAction = Effect.fn("ReviewDashboardService.executeThreadAction")(
    function* (input: {
      readonly key: string;
      readonly actionId: string;
      readonly replyBody?: string | undefined;
    }) {
      const current = yield* Ref.get(stateRef);
      const record = current.items.find((i) => i.key === input.key);
      const action = record?.draftThreadActions.find((a) => a.id === input.actionId);
      if (!record || !action) {
        return yield* new ReviewDashboardError({
          operation: "review.threadAction",
          status: 404,
          detail: "Review thread action not found.",
        });
      }
      yield* executeGithubThreadAction({
        threadId: action.threadId,
        action: action.proposedAction,
        replyBody: input.replyBody ?? action.draftReply,
      });
      const nowIso = yield* currentIso;
      yield* updateRecord(input.key, (prev) => ({
        ...prev,
        ...manualAction(
          prev,
          nowIso,
          action.proposedAction,
          `${action.proposedAction === "resolve" ? "Resolved" : action.proposedAction === "unresolve" ? "Reopened" : "Replied to"} the discussion on ${action.path || "GitHub"}.`,
          input.replyBody ?? action.draftReply,
        ),
        draftThreadActions: prev.draftThreadActions.map((a) =>
          a.id === input.actionId
            ? {
                ...a,
                executedAt: nowIso,
                ...(action.proposedAction === "resolve"
                  ? { isResolved: true }
                  : action.proposedAction === "unresolve"
                    ? { isResolved: false }
                    : {}),
              }
            : a,
        ),
      }));
      return toSnapshot(yield* Ref.get(stateRef));
    },
    provideRuntime,
  );

  const resolveViewerThread = Effect.fn("ReviewDashboardService.resolveViewerThread")(
    function* (input: { readonly key: string; readonly threadId: string }) {
      const current = yield* Ref.get(stateRef);
      const record = current.items.find((i) => i.key === input.key);
      if (!record) {
        return yield* new ReviewDashboardError({
          operation: "review.resolveThread",
          status: 404,
          detail: `Pull request '${input.key}' not found.`,
        });
      }
      yield* executeGithubThreadAction({
        threadId: input.threadId,
        action: "resolve",
      });
      const nowIso = yield* currentIso;
      yield* updateRecord(input.key, (prev) => ({
        ...prev,
        lastCheckedAt: nowIso,
        ...manualAction(prev, nowIso, "resolve", "Resolved your review thread on GitHub."),
        viewerUnresolvedThreads: (prev.viewerUnresolvedThreads ?? []).filter(
          (t) => t.threadId !== input.threadId,
        ),
      }));
      return toSnapshot(yield* Ref.get(stateRef));
    },
    provideRuntime,
  );

  const continueReviewSession = Effect.fn("ReviewDashboardService.continueReviewSession")(
    function* (input: { readonly key: string }) {
      const current = yield* Ref.get(stateRef);
      const record = current.items.find((i) => i.key === input.key);
      if (!record) {
        return yield* new ReviewDashboardError({
          operation: "review.continueSession",
          status: 404,
          detail: `Pull request '${input.key}' not found.`,
        });
      }

      if (record.harborThreadId) {
        const existingId = ThreadId.make(record.harborThreadId);
        const existing = yield* Effect.option(orchestrator.getThreadRecords(existingId, []));
        if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
          return {
            threadId: existingId,
            projectId: existing.value.thread.projectId,
            snapshot: toSnapshot(yield* Ref.get(stateRef)),
          };
        }
      }

      const sessionId = record.claudeSessionId ?? null;
      if (!sessionId || !CLAUDE_SESSION_ID_PATTERN.test(sessionId)) {
        return yield* new ReviewDashboardError({
          operation: "review.continueSession",
          status: 409,
          detail: "No resumable Claude review session is saved for this pull request.",
        });
      }

      const listed = yield* projectService
        .listPage({ cursor: 0, limit: 100 })
        .pipe(Effect.orElseSucceed(() => ({ projects: [] })));
      const lowerRepo = record.repo.toLowerCase();
      const targetProject =
        listed.projects.find((p) => p.id === record.matchedProjectId) ??
        listed.projects.find(
          (p) =>
            p.repositoryIdentity?.displayName?.toLowerCase() === lowerRepo ||
            p.repositoryIdentity?.origin?.displayName?.toLowerCase() === lowerRepo,
        ) ??
        listed.projects.find((p) => p.workspaceRoot === record.reviewCwd) ??
        listed.projects[0] ??
        null;

      if (!targetProject) {
        return yield* new ReviewDashboardError({
          operation: "review.continueSession",
          status: 409,
          detail: "Add a project in Harbor Code first so the review session has a workspace.",
        });
      }

      const driver = ProviderDriverKind.make("claudeAgent");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const threadId = ThreadId.make(`import:${providerInstanceId}:${sessionId}`);

      const existingBySession = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
      if (Option.isSome(existingBySession) && existingBySession.value.thread.deletedAt === null) {
        yield* updateRecord(input.key, (prev) => ({
          ...prev,
          harborThreadId: threadId,
          matchedProjectId: existingBySession.value.thread.projectId,
        }));
        return {
          threadId,
          projectId: existingBySession.value.thread.projectId,
          snapshot: toSnapshot(yield* Ref.get(stateRef)),
        };
      }

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const createdAt = record.lastReviewedAt ? DateTime.makeUnsafe(record.lastReviewedAt) : now;
      const createdAtIso = DateTime.formatIso(createdAt);
      const savedModel =
        record.claudeModel && !/haiku|fable/i.test(record.claudeModel) ? record.claudeModel : null;
      const model =
        savedModel || CLAUDE_REVIEW_MODEL || DEFAULT_MODEL_BY_PROVIDER[driver] || DEFAULT_MODEL;
      const providerThreadId = idAllocator.derive.providerThread({
        driver,
        providerInstanceId,
        nativeThreadId: sessionId,
      });
      const shortRepo = record.repo.split("/")[1] ?? record.repo;
      const title = `Review ${shortRepo}#${record.number}: ${record.title}`.slice(0, 120);

      const appThread: OrchestrationV2AppThread = {
        createdBy: "system",
        creationSource: "server",
        id: threadId,
        projectId: targetProject.id,
        title,
        providerInstanceId,
        modelSelection: {
          instanceId: providerInstanceId,
          model,
          options: [{ id: "effort", value: CLAUDE_REVIEW_EFFORT }],
        },
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        linkedPullRequest: null,
        branchPullRequest: null,
        activeProviderThreadId: providerThreadId,
        historyOrigin: "v1_import",
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        lastVisitedAt: null,
        deletedAt: null,
      };

      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: sessionId,
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt,
        updatedAt: now,
      };

      const historyMessages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage> = [
        {
          role: "user",
          text: `/code-review-xu ${record.url}`,
          createdAt: createdAtIso,
        },
        ...(record.reportMarkdown.trim().length > 0
          ? [
              {
                role: "assistant" as const,
                text: record.reportMarkdown,
                createdAt: nowIso,
              },
            ]
          : []),
      ];

      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`${REVIEW_IMPORT_PREFIX}:thread:${threadId}:created`),
          type: "thread.created",
          threadId,
          providerInstanceId,
          occurredAt: createdAt,
          payload: appThread,
        },
        ...historyMessages.flatMap((message, index) =>
          ImportedHistory.importedMessageEvents({
            prefix: REVIEW_IMPORT_PREFIX,
            threadId,
            index,
            message,
          }),
        ),
        {
          id: EventId.make(`${REVIEW_IMPORT_PREFIX}:provider-thread:${providerThreadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: providerThread,
        },
      ];

      yield* eventSink.write({ unlessNativeThreadOwned: providerThread, events }).pipe(
        Effect.mapError(
          (cause) =>
            new ReviewDashboardError({
              operation: "review.continueSession",
              status: 500,
              detail: "Could not create Harbor thread for this review session.",
              cause,
            }),
        ),
      );

      yield* runtimes
        .upsert({
          threadId,
          providerName: driver,
          providerInstanceId,
          adapterKey: driver,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          status: "stopped",
          lastSeenAt: nowIso,
          resumeCursor: { threadId, resume: sessionId },
          runtimePayload: { cwd: record.reviewCwd ?? targetProject.workspaceRoot },
        })
        .pipe(Effect.ignore);

      yield* updateRecord(input.key, (prev) => ({
        ...prev,
        harborThreadId: threadId,
        matchedProjectId: targetProject.id,
      }));

      return {
        threadId,
        projectId: targetProject.id,
        snapshot: toSnapshot(yield* Ref.get(stateRef)),
      };
    },
    provideRuntime,
  );

  return ReviewDashboardService.of({
    getSnapshot,
    getActivity,
    syncQueue,
    updateSettings,
    triggerReview,
    cancelReview,
    setSkipAutoReview,
    toggleWatch,
    checkWatchedNow,
    postDraftComments,
    approvePr,
    mergePr,
    closePr,
    markRead,
    executeThreadAction,
    resolveViewerThread,
    continueReviewSession,
  });
});

export const layer = Layer.effect(ReviewDashboardService, make);
