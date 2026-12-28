import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ReviewDashboardError,
  type CheckRunSummary,
  type DraftInlineComment,
  type DraftThreadActionKind,
  type ViewerReviewState,
  type ViewerUnresolvedThread,
} from "./ReviewDashboardTypes.ts";

const GH_TIMEOUT = Duration.seconds(45);
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownEffect(UnknownJson);
const encodeUnknownJson = Schema.encodeEffect(UnknownJson);

export interface GithubReviewThreadComment {
  readonly id: string;
  readonly reviewId?: string | null;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string | null;
}

export interface GithubReviewEntry {
  readonly id?: string;
  readonly body?: string;
  readonly author: string;
  readonly state: string;
  readonly submittedAt: string | null;
  readonly commitOid: string | null;
}

export interface GithubReviewThread {
  readonly id: string;
  readonly path: string;
  readonly line: number | null;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly comments: ReadonlyArray<GithubReviewThreadComment>;
}

export interface GithubIssueComment {
  readonly id: string;
  readonly author: string;
  readonly isBot: boolean;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string | null;
}

export interface GithubPrSnapshot {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly author: string;
  readonly isDraft: boolean;
  readonly state: "OPEN" | "MERGED" | "CLOSED";
  readonly headSha: string;
  readonly headCommittedAt?: string | null;
  readonly headBranch?: string | null;
  readonly baseBranch: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly individualRequestedReviewers: ReadonlyArray<string>;
  readonly checks: ReadonlyArray<CheckRunSummary & { readonly runId?: string | undefined }>;
  readonly reviews: ReadonlyArray<GithubReviewEntry>;
  readonly reviewThreads: ReadonlyArray<GithubReviewThread>;
  readonly issueComments?: ReadonlyArray<GithubIssueComment>;
}

const readTextStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

export const runCommandCapture = Effect.fn("ReviewDashboard.runCommandCapture")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly operation: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.stdin !== undefined
            ? { stdin: { stream: Stream.encodeText(Stream.make(input.stdin)) } }
            : {}),
          extendEnv: true,
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [readTextStream(handle.stdout), readTextStream(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  ).pipe(
    Effect.timeoutOption(input.timeout ?? GH_TIMEOUT),
    Effect.mapError(
      (cause) =>
        new ReviewDashboardError({
          operation: input.operation,
          status: 500,
          detail: `Failed to execute ${input.command}.`,
          cause,
        }),
    ),
  );
  if (result._tag === "None") {
    return yield* new ReviewDashboardError({
      operation: input.operation,
      status: 504,
      detail: `${input.command} timed out.`,
    });
  }
  if (result.value.exitCode !== 0) {
    const trimmedErr = result.value.stderr.trim().slice(0, 400);
    return yield* new ReviewDashboardError({
      operation: input.operation,
      status: 502,
      detail: trimmedErr || `${input.command} exited with code ${result.value.exitCode}.`,
    });
  }
  return result.value.stdout;
});

function parseJsonObject(raw: string, operation: string) {
  return decodeUnknownJson(raw).pipe(
    Effect.mapError(
      (cause) =>
        new ReviewDashboardError({
          operation,
          status: 502,
          detail: "Failed to parse GitHub CLI JSON output.",
          cause,
        }),
    ),
  );
}

function encodeJsonObject(value: unknown, operation: string) {
  return encodeUnknownJson(value).pipe(
    Effect.mapError(
      (cause) =>
        new ReviewDashboardError({
          operation,
          status: 500,
          detail: "Failed to serialize GitHub API request payload.",
          cause,
        }),
    ),
  );
}

export const readGithubViewerLogin = Effect.fn("ReviewDashboardGithub.readViewerLogin")(
  function* () {
    const out = yield* runCommandCapture({
      command: "gh",
      args: ["api", "user", "--jq", ".login"],
      operation: "github.viewer",
    });
    const login = out.trim();
    if (!login) {
      return yield* new ReviewDashboardError({
        operation: "github.viewer",
        status: 502,
        detail: "GitHub CLI returned an empty viewer login.",
      });
    }
    return login;
  },
);

const PR_SNAPSHOT_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      title
      isDraft
      state
      createdAt
      updatedAt
      baseRefName
      headRefName
      headRefOid
      additions
      deletions
      changedFiles
      author { login }
      reviewRequests(first: 30) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            committedDate
            pushedDate
            statusCheckRollup {
              contexts(last: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    id
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    id
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
      reviews(last: 50) {
        nodes {
          id
          body
          state
          submittedAt
          author { login }
          commit { oid }
        }
      }
      reviewThreads(first: 50) {
        nodes {
          id
          path
          line
          originalLine
          isResolved
          isOutdated
          comments(first: 20) {
            nodes {
              id
              pullRequestReview { id }
              url
              body
              createdAt
              author { login }
            }
          }
        }
      }
      comments(last: 30) {
        nodes {
          id
          url
          body
          createdAt
          author {
            __typename
            login
          }
        }
      }
    }
  }
}
`;

interface GraphqlPrResponse {
  readonly data?: {
    readonly repository?: {
      readonly pullRequest?: {
        readonly number: number;
        readonly url: string;
        readonly title: string;
        readonly isDraft: boolean;
        readonly state: "OPEN" | "MERGED" | "CLOSED";
        readonly createdAt: string;
        readonly updatedAt: string;
        readonly baseRefName: string;
        readonly headRefName?: string | null;
        readonly headRefOid: string;
        readonly additions: number;
        readonly deletions: number;
        readonly changedFiles: number;
        readonly author?: { readonly login?: string } | null;
        readonly reviewRequests?: {
          readonly nodes?: ReadonlyArray<{
            readonly requestedReviewer?: {
              readonly __typename?: string;
              readonly login?: string;
            } | null;
          }>;
        };
        readonly commits?: {
          readonly nodes?: ReadonlyArray<{
            readonly commit?: {
              readonly committedDate?: string | null;
              readonly pushedDate?: string | null;
              readonly statusCheckRollup?: {
                readonly contexts?: {
                  readonly nodes?: ReadonlyArray<{
                    readonly __typename?: string;
                    readonly id?: string;
                    readonly name?: string;
                    readonly status?: string;
                    readonly conclusion?: string | null;
                    readonly detailsUrl?: string | null;
                    readonly context?: string;
                    readonly state?: string;
                    readonly targetUrl?: string | null;
                  }>;
                };
              } | null;
            };
          }>;
        };
        readonly reviews?: {
          readonly nodes?: ReadonlyArray<{
            readonly id?: string;
            readonly body?: string;
            readonly state?: string;
            readonly submittedAt?: string | null;
            readonly author?: { readonly login?: string } | null;
            readonly commit?: { readonly oid?: string } | null;
          }>;
        };
        readonly reviewThreads?: {
          readonly nodes?: ReadonlyArray<{
            readonly id: string;
            readonly path: string;
            readonly line: number | null;
            readonly originalLine: number | null;
            readonly isResolved: boolean;
            readonly isOutdated: boolean;
            readonly comments?: {
              readonly nodes?: ReadonlyArray<{
                readonly id: string;
                readonly pullRequestReview?: { readonly id: string } | null;
                readonly url?: string | null;
                readonly body: string;
                readonly createdAt: string;
                readonly author?: { readonly login?: string } | null;
              }>;
            };
          }>;
        };
        readonly comments?: {
          readonly nodes?: ReadonlyArray<{
            readonly id: string;
            readonly url?: string | null;
            readonly body: string;
            readonly createdAt: string;
            readonly author?: {
              readonly __typename?: string;
              readonly login?: string;
            } | null;
          }>;
        };
      } | null;
    } | null;
  };
}

export const fetchPrSnapshot = Effect.fn("ReviewDashboardGithub.fetchPrSnapshot")(function* (
  repo: string,
  number: number,
) {
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    return yield* new ReviewDashboardError({
      operation: "github.prSnapshot",
      status: 400,
      detail: `Invalid repository name '${repo}'.`,
    });
  }
  const raw = yield* runCommandCapture({
    command: "gh",
    args: [
      "api",
      "graphql",
      "-f",
      `query=${PR_SNAPSHOT_QUERY}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ],
    operation: "github.prSnapshot",
  });
  const parsed = (yield* parseJsonObject(raw, "github.prSnapshot")) as GraphqlPrResponse;
  const pr = parsed.data?.repository?.pullRequest;
  if (!pr) {
    return yield* new ReviewDashboardError({
      operation: "github.prSnapshot",
      status: 404,
      detail: `Pull request ${repo}#${number} not found.`,
    });
  }

  const individualRequestedReviewers = (pr.reviewRequests?.nodes ?? [])
    .map((node) => node.requestedReviewer)
    .filter(
      (reviewer): reviewer is { readonly __typename: "User"; readonly login: string } =>
        reviewer?.__typename === "User" && typeof reviewer.login === "string",
    )
    .map((reviewer) => reviewer.login);

  const rawContexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const allChecks = rawContexts.map((ctx) =>
    ctx.__typename === "CheckRun"
      ? {
          name: ctx.name ?? "check",
          runId: ctx.id,
          status: ctx.status ?? "UNKNOWN",
          conclusion: ctx.conclusion ?? null,
          detailsUrl: ctx.detailsUrl ?? null,
        }
      : {
          name: ctx.context ?? "status",
          runId: ctx.id,
          status: ctx.state === "PENDING" || ctx.state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED",
          conclusion:
            ctx.state === "PENDING" || ctx.state === "EXPECTED" ? null : (ctx.state ?? null),
          detailsUrl: ctx.targetUrl ?? null,
        },
  );
  // Drop CANCELLED runs that were superseded by a passing/neutral/skipped rerun of the same check.
  const settledCheckNames = new Set(
    allChecks
      .filter((c) => {
        const conclusion = (c.conclusion ?? "").toUpperCase();
        return conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED";
      })
      .map((c) => c.name),
  );
  const checks = allChecks.filter((c) => {
    const conclusion = (c.conclusion ?? "").toUpperCase();
    return !(conclusion === "CANCELLED" && settledCheckNames.has(c.name));
  });

  const reviews: Array<GithubReviewEntry> = (pr.reviews?.nodes ?? []).map((r) => ({
    ...(r.id ? { id: r.id } : {}),
    ...(r.body ? { body: r.body } : {}),
    author: r.author?.login ?? "unknown",
    state: r.state ?? "COMMENTED",
    submittedAt: r.submittedAt ?? null,
    commitOid: r.commit?.oid ?? null,
  }));

  const reviewThreads: Array<GithubReviewThread> = (pr.reviewThreads?.nodes ?? []).map((t) => ({
    id: t.id,
    path: t.path,
    line: t.line ?? t.originalLine ?? null,
    isResolved: t.isResolved,
    isOutdated: t.isOutdated,
    comments: (t.comments?.nodes ?? []).map((c) => ({
      id: c.id,
      reviewId: c.pullRequestReview?.id ?? null,
      author: c.author?.login ?? "unknown",
      body: c.body,
      createdAt: c.createdAt,
      url: c.url ?? null,
    })),
  }));

  const headCommit = pr.commits?.nodes?.[0]?.commit;
  const headCommittedAt = headCommit?.pushedDate ?? headCommit?.committedDate ?? null;

  const issueComments: Array<GithubIssueComment> = (pr.comments?.nodes ?? []).map((c) => {
    const login = c.author?.login ?? "unknown";
    const lower = login.toLowerCase();
    const isBot =
      c.author?.__typename === "Bot" ||
      lower.endsWith("[bot]") ||
      lower === "github-actions" ||
      lower === "lyrareadonly" ||
      lower === "dependabot";
    return {
      id: c.id,
      author: login,
      isBot,
      body: c.body,
      createdAt: c.createdAt,
      url: c.url ?? null,
    };
  });

  return {
    repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    author: pr.author?.login ?? "unknown",
    isDraft: pr.isDraft,
    state: pr.state,
    headSha: pr.headRefOid,
    headCommittedAt,
    headBranch: pr.headRefName ?? null,
    baseBranch: pr.baseRefName,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    individualRequestedReviewers,
    checks,
    reviews,
    reviewThreads,
    issueComments,
  } satisfies GithubPrSnapshot;
});

interface SearchCandidate {
  readonly number: number;
  readonly repository: { readonly nameWithOwner: string };
  readonly author?: { readonly login?: string } | null;
  readonly isDraft?: boolean;
}

const isNit = (body: string) => /^\s*nit:/iu.test(body);

export function deriveViewerReviewStatus(
  snap: GithubPrSnapshot,
  viewer: string,
  statusNotes: ReadonlyArray<string> = [],
): {
  readonly state: ViewerReviewState;
  readonly reviewedSha: string | null;
  readonly reviewedAt: string | null;
  readonly viewerRequested: boolean;
  readonly waitingOnAuthor: boolean;
  readonly authoredByViewer: boolean;
  readonly approvalsCount: number;
  readonly changesRequestedCount: number;
  readonly unresolvedThreads: ReadonlyArray<ViewerUnresolvedThread>;
  readonly blockingThreadIds: ReadonlyArray<string>;
  readonly resolvedThreads: ReadonlyArray<ViewerUnresolvedThread>;
} {
  const lowerViewer = viewer.toLowerCase();
  const authoredByViewer = snap.author.toLowerCase() === lowerViewer;

  const latestDecisionByReviewer = new Map<string, string>();
  for (const r of snap.reviews) {
    const reviewer = r.author.toLowerCase();
    if (reviewer === snap.author.toLowerCase()) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") {
      latestDecisionByReviewer.set(reviewer, r.state);
    } else if (r.state === "DISMISSED") {
      latestDecisionByReviewer.delete(reviewer);
    }
  }
  let approvalsCount = 0;
  let changesRequestedCount = 0;
  for (const decision of latestDecisionByReviewer.values()) {
    if (decision === "APPROVED") approvalsCount += 1;
    else if (decision === "CHANGES_REQUESTED") changesRequestedCount += 1;
  }

  const viewerReviews = snap.reviews.filter(
    (r) =>
      r.author.toLowerCase() === lowerViewer &&
      (r.state === "APPROVED" ||
        r.state === "CHANGES_REQUESTED" ||
        r.state === "COMMENTED" ||
        r.state === "DISMISSED"),
  );

  // Latest decisive review (APPROVED or CHANGES_REQUESTED) takes precedence over later plain comments,
  // unless a DISMISSED review followed it.
  let state: ViewerReviewState = "NONE";
  let reviewedSha: string | null = null;
  let reviewedAt: string | null = null;
  let latestTouchSha: string | null = null;
  for (const r of viewerReviews) {
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") {
      state = r.state;
      reviewedSha = r.commitOid;
      reviewedAt = r.submittedAt;
      latestTouchSha = r.commitOid;
    } else if (r.state === "DISMISSED") {
      state = "NONE";
      reviewedSha = null;
      reviewedAt = null;
      latestTouchSha = null;
    } else if (r.state === "COMMENTED") {
      if (state === "NONE" || state === "COMMENTED") {
        state = "COMMENTED";
        reviewedSha = r.commitOid;
        reviewedAt = r.submittedAt;
      } else if (state === "CHANGES_REQUESTED" && r.commitOid) {
        reviewedSha = r.commitOid;
        reviewedAt = r.submittedAt;
      }
      if (r.commitOid) {
        latestTouchSha = r.commitOid;
      }
    }
  }

  const unresolvedThreads: Array<ViewerUnresolvedThread> = [];
  const blockingThreadIds: Array<string> = [];
  const nitReviewIds = new Set<string>();
  const resolvedThreads: Array<ViewerUnresolvedThread> = [];
  for (const thread of snap.reviewThreads) {
    if (thread.comments.length === 0) continue;
    const mine = thread.comments.filter((c) => c.author.toLowerCase() === lowerViewer);
    const anchor = authoredByViewer ? thread.comments[0] : mine[0];
    if (!anchor) continue;
    const nitOnly = !authoredByViewer && mine.every((c) => isNit(c.body));
    if (nitOnly) {
      for (const c of mine) nitReviewIds.add(c.reviewId ?? c.createdAt);
    }
    const repliesAfter = thread.comments.slice(thread.comments.indexOf(anchor) + 1);
    const latestReply = repliesAfter.at(-1) ?? null;
    const entry: ViewerUnresolvedThread = {
      threadId: thread.id,
      path: thread.path,
      line: thread.line,
      isOutdated: thread.isOutdated,
      url: anchor.url,
      commentAuthor: anchor.author,
      myCommentBody: anchor.body,
      myCommentAt: anchor.createdAt,
      latestReplyAuthor: latestReply?.author ?? null,
      latestReplyBody: latestReply?.body ?? null,
      latestReplyAt: latestReply?.createdAt ?? null,
      replyCount: repliesAfter.length,
    };
    if (thread.isResolved) {
      if (!authoredByViewer) {
        resolvedThreads.push(entry);
      }
    } else {
      unresolvedThreads.push(entry);
      if (!nitOnly) blockingThreadIds.push(thread.id);
    }
  }

  const headCommitTime = snap.headCommittedAt ? Date.parse(snap.headCommittedAt) : Number.NaN;
  const issueComments = snap.issueComments ?? [];
  const viewerCommentsOnHead = issueComments.filter(
    (c) =>
      c.author.toLowerCase() === lowerViewer &&
      (!Number.isFinite(headCommitTime) || Date.parse(c.createdAt) >= headCommitTime),
  );
  const latestViewerIssueComment = viewerCommentsOnHead.at(-1);
  const viewerIssueCommentTime = latestViewerIssueComment
    ? Date.parse(latestViewerIssueComment.createdAt)
    : Number.NaN;
  if (latestViewerIssueComment) {
    if (state === "NONE") {
      state = "COMMENTED";
      reviewedSha = snap.headSha;
      reviewedAt = latestViewerIssueComment.createdAt;
    } else if (
      !reviewedAt ||
      (Number.isFinite(viewerIssueCommentTime) && viewerIssueCommentTime > Date.parse(reviewedAt))
    ) {
      reviewedAt = latestViewerIssueComment.createdAt;
    }
    latestTouchSha = snap.headSha;
  }

  const latestViewerTouchTime = Math.max(
    reviewedAt ? Date.parse(reviewedAt) : Number.NEGATIVE_INFINITY,
    Number.isFinite(viewerIssueCommentTime) ? viewerIssueCommentTime : Number.NEGATIVE_INFINITY,
  );
  const hasConversationReplyFromOthers =
    Number.isFinite(latestViewerTouchTime) &&
    issueComments.some(
      (c) =>
        !c.isBot &&
        c.author.toLowerCase() !== lowerViewer &&
        Date.parse(c.createdAt) > latestViewerTouchTime,
    );

  const viewerRequested = snap.individualRequestedReviewers.some(
    (login) => login.toLowerCase() === lowerViewer,
  );
  const hasReplyFromOthers =
    hasConversationReplyFromOthers ||
    unresolvedThreads.some(
      (t) => t.latestReplyAuthor !== null && t.latestReplyAuthor.toLowerCase() !== lowerViewer,
    );
  // GitHub records a COMMENTED review for inline nits, even when Harbor adds a CI status note.
  const hasBlockingFeedback =
    state === "CHANGES_REQUESTED" ||
    blockingThreadIds.length > 0 ||
    viewerCommentsOnHead.some((c) => !isNit(c.body)) ||
    viewerReviews.some(
      (r) =>
        r.state === "COMMENTED" &&
        r.commitOid === snap.headSha &&
        !(r.body?.trim()
          ? statusNotes.includes(r.body.trim())
          : nitReviewIds.has(r.id ?? r.submittedAt ?? "")) &&
        !isNit(r.body ?? ""),
    );
  const waitingOnAuthor =
    !authoredByViewer &&
    (state === "COMMENTED" || state === "CHANGES_REQUESTED") &&
    hasBlockingFeedback &&
    latestTouchSha === snap.headSha &&
    !hasReplyFromOthers;

  return {
    state,
    reviewedSha,
    reviewedAt,
    viewerRequested,
    waitingOnAuthor,
    authoredByViewer,
    approvalsCount,
    changesRequestedCount,
    unresolvedThreads,
    blockingThreadIds,
    resolvedThreads,
  };
}

export const fetchDirectReviewQueue = Effect.fn("ReviewDashboardGithub.fetchDirectReviewQueue")(
  function* () {
    const viewer = yield* readGithubViewerLogin();
    const [requestedRaw, reviewedRaw, authoredRaw] = yield* Effect.all(
      [
        runCommandCapture({
          command: "gh",
          args: [
            "search",
            "prs",
            "--state=open",
            "--draft=false",
            `--review-requested=${viewer}`,
            "--limit=50",
            "--json",
            "number,repository,author,isDraft",
          ],
          operation: "github.searchQueue",
        }),
        runCommandCapture({
          command: "gh",
          args: [
            "search",
            "prs",
            "--state=open",
            "--draft=false",
            `--reviewed-by=${viewer}`,
            "--limit=50",
            "--json",
            "number,repository,author,isDraft",
          ],
          operation: "github.searchReviewed",
        }).pipe(Effect.orElseSucceed(() => "[]")),
        runCommandCapture({
          command: "gh",
          args: [
            "search",
            "prs",
            "--state=open",
            `--author=${viewer}`,
            "--limit=50",
            "--json",
            "number,repository,author,isDraft",
          ],
          operation: "github.searchAuthored",
        }).pipe(Effect.orElseSucceed(() => "[]")),
      ],
      { concurrency: 3 },
    );

    const requestedCandidates = (yield* parseJsonObject(
      requestedRaw,
      "github.searchQueue",
    )) as ReadonlyArray<SearchCandidate>;
    const reviewedCandidates = (yield* parseJsonObject(
      reviewedRaw,
      "github.searchReviewed",
    )) as ReadonlyArray<SearchCandidate>;
    const authoredCandidates = (yield* parseJsonObject(
      authoredRaw,
      "github.searchAuthored",
    )) as ReadonlyArray<SearchCandidate>;

    const candidateMap = new Map<
      string,
      { candidate: SearchCandidate; fromReviewed: boolean; fromAuthored: boolean }
    >();
    for (const c of requestedCandidates) {
      const repo = c.repository?.nameWithOwner ?? "";
      if (!repo) continue;
      candidateMap.set(`${repo}#${c.number}`, {
        candidate: c,
        fromReviewed: false,
        fromAuthored: false,
      });
    }
    for (const c of reviewedCandidates) {
      const repo = c.repository?.nameWithOwner ?? "";
      if (!repo) continue;
      const key = `${repo}#${c.number}`;
      if (!candidateMap.has(key)) {
        candidateMap.set(key, { candidate: c, fromReviewed: true, fromAuthored: false });
      }
    }
    for (const c of authoredCandidates) {
      const repo = c.repository?.nameWithOwner ?? "";
      if (!repo) continue;
      const key = `${repo}#${c.number}`;
      candidateMap.set(key, { candidate: c, fromReviewed: false, fromAuthored: true });
    }

    const filteredCandidates = [...candidateMap.values()].filter(({ candidate, fromAuthored }) => {
      const repo = candidate.repository?.nameWithOwner ?? "";
      const author = candidate.author?.login ?? "";
      if (!repo) return false;
      if (fromAuthored) return author.toLowerCase() === viewer.toLowerCase();
      if (candidate.isDraft) return false;
      if (author.toLowerCase() === viewer.toLowerCase()) return false;
      if (
        repo.toLowerCase() === "lyrahealth/engineering-kubernetes-configs" &&
        author.toLowerCase() === "lyra-engineering-bot[bot]"
      ) {
        return false;
      }
      return true;
    });

    const snapshots = yield* Effect.forEach(
      filteredCandidates,
      ({ candidate, fromReviewed, fromAuthored }) =>
        fetchPrSnapshot(candidate.repository.nameWithOwner, candidate.number).pipe(
          Effect.map((snap) => ({ snap, fromReviewed, fromAuthored })),
          Effect.option,
        ),
      { concurrency: 6 },
    );

    const matched: Array<GithubPrSnapshot> = [];
    for (const entry of snapshots) {
      if (entry._tag === "None") continue;
      const { snap, fromReviewed, fromAuthored } = entry.value;
      if (snap.state !== "OPEN") continue;
      if (fromAuthored && snap.author.toLowerCase() === viewer.toLowerCase()) {
        matched.push(snap);
        continue;
      }
      if (snap.isDraft) continue;
      const isDirect = snap.individualRequestedReviewers.some(
        (login) => login.toLowerCase() === viewer.toLowerCase(),
      );
      const viewerStatus = deriveViewerReviewStatus(snap, viewer);
      // Include if directly requested individually OR if viewer already started reviewing (outside Harbor too).
      if (
        isDirect ||
        (fromReviewed &&
          (viewerStatus.state !== "NONE" || viewerStatus.unresolvedThreads.length > 0))
      ) {
        matched.push(snap);
      }
    }
    return { viewer, items: matched };
  },
);

export const postPrInlineReview = Effect.fn("ReviewDashboardGithub.postPrInlineReview")(
  function* (input: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
    readonly summaryBody: string;
    readonly comments: ReadonlyArray<DraftInlineComment>;
  }) {
    const payload = {
      commit_id: input.headSha,
      event: "COMMENT",
      body: input.summaryBody,
      ...(input.comments.length > 0
        ? {
            comments: input.comments.map((c) => ({
              path: c.path,
              line: Math.max(1, Math.round(c.line)),
              side: "RIGHT",
              body: c.body,
            })),
          }
        : {}),
    };
    const stdin = yield* encodeJsonObject(payload, "github.postInlineReview");
    const out = yield* runCommandCapture({
      command: "gh",
      args: [
        "api",
        "--method",
        "POST",
        `repos/${input.repo}/pulls/${input.number}/reviews`,
        "--input",
        "-",
      ],
      stdin,
      operation: "github.postInlineReview",
    });
    const parsed = (yield* parseJsonObject(out, "github.postInlineReview")) as {
      readonly id?: number;
    };
    return String(parsed.id ?? "posted");
  },
);

export const approveGithubPr = Effect.fn("ReviewDashboardGithub.approvePr")(function* (input: {
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly body: string;
  readonly comments?: ReadonlyArray<DraftInlineComment> | undefined;
}) {
  const trimmedBody = input.body.trim();
  const inlineComments = input.comments ?? [];
  const postApproval = Effect.fn("ReviewDashboardGithub.postApproval")(function* (
    body: string,
    comments: ReadonlyArray<DraftInlineComment>,
  ) {
    const payload = {
      commit_id: input.headSha,
      event: "APPROVE",
      ...(body.length > 0 ? { body } : {}),
      ...(comments.length > 0
        ? {
            comments: comments.map((c) => ({
              path: c.path,
              line: Math.max(1, Math.round(c.line)),
              side: "RIGHT",
              body: c.body,
            })),
          }
        : {}),
    };
    const stdin = yield* encodeJsonObject(payload, "github.approvePr");
    yield* runCommandCapture({
      command: "gh",
      args: [
        "api",
        "--method",
        "POST",
        `repos/${input.repo}/pulls/${input.number}/reviews`,
        "--input",
        "-",
      ],
      stdin,
      operation: "github.approvePr",
    });
  });

  if (inlineComments.length === 0) {
    yield* postApproval(trimmedBody, []);
    return;
  }

  const withInline = yield* postApproval(trimmedBody, inlineComments).pipe(Effect.option);
  if (withInline._tag === "Some") return;

  // Fallback if an inline nit line is outside the PR diff hunk: include nits in the approval body.
  const nitSection = inlineComments.map((c) => `- \`${c.path}:${c.line}\`: ${c.body}`).join("\n");
  const fallbackBody = [trimmedBody, nitSection].filter((part) => part.length > 0).join("\n\n");
  yield* postApproval(fallbackBody, []);
});

export const mergeGithubPr = Effect.fn("ReviewDashboardGithub.mergePr")(function* (input: {
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
}) {
  const repoInfoRaw = yield* runCommandCapture({
    command: "gh",
    args: ["api", `repos/${input.repo}`],
    operation: "github.repoMergeSettings",
  }).pipe(Effect.orElseSucceed(() => "{}"));
  const repoInfo = (yield* parseJsonObject(repoInfoRaw, "github.repoMergeSettings").pipe(
    Effect.orElseSucceed(() => ({})),
  )) as {
    readonly allow_squash_merge?: boolean;
    readonly allow_merge_commit?: boolean;
    readonly allow_rebase_merge?: boolean;
  };
  const methodFlag =
    repoInfo.allow_squash_merge !== false
      ? "--squash"
      : repoInfo.allow_merge_commit !== false
        ? "--merge"
        : repoInfo.allow_rebase_merge !== false
          ? "--rebase"
          : "--squash";

  yield* runCommandCapture({
    command: "gh",
    args: [
      "pr",
      "merge",
      String(input.number),
      "--repo",
      input.repo,
      methodFlag,
      "--match-head-commit",
      input.headSha,
    ],
    operation: "github.mergePr",
  });
});

export const closeGithubPr = Effect.fn("ReviewDashboardGithub.closePr")(function* (input: {
  readonly repo: string;
  readonly number: number;
}) {
  yield* runCommandCapture({
    command: "gh",
    args: ["pr", "close", String(input.number), "--repo", input.repo],
    operation: "github.closePr",
  });
});

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`;

const UNRESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`;

const REPLY_THREAD_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}
`;

export const executeGithubThreadAction = Effect.fn("ReviewDashboardGithub.executeThreadAction")(
  function* (input: {
    readonly threadId: string;
    readonly action: DraftThreadActionKind;
    readonly replyBody?: string | undefined;
  }) {
    if (input.replyBody && input.replyBody.trim().length > 0) {
      const stdin = yield* encodeJsonObject(
        {
          query: REPLY_THREAD_MUTATION,
          variables: {
            threadId: input.threadId,
            body: input.replyBody.trim(),
          },
        },
        "github.replyThread",
      );
      yield* runCommandCapture({
        command: "gh",
        args: ["api", "graphql", "--input", "-"],
        stdin,
        operation: "github.replyThread",
      });
    }
    if (input.action === "resolve") {
      const stdin = yield* encodeJsonObject(
        {
          query: RESOLVE_THREAD_MUTATION,
          variables: { threadId: input.threadId },
        },
        "github.resolveThread",
      );
      yield* runCommandCapture({
        command: "gh",
        args: ["api", "graphql", "--input", "-"],
        stdin,
        operation: "github.resolveThread",
      });
    } else if (input.action === "unresolve") {
      const stdin = yield* encodeJsonObject(
        {
          query: UNRESOLVE_THREAD_MUTATION,
          variables: { threadId: input.threadId },
        },
        "github.unresolveThread",
      );
      yield* runCommandCapture({
        command: "gh",
        args: ["api", "graphql", "--input", "-"],
        stdin,
        operation: "github.unresolveThread",
      });
    }
  },
);
