import { describe, expect, it } from "vite-plus/test";

import { formatExistingFeedback, isDuplicateFeedback } from "./ReviewDashboardFeedback.ts";
import { deriveViewerReviewStatus, type GithubPrSnapshot } from "./ReviewDashboardGithub.ts";
import {
  extractClaudeText,
  parseFollowUpOutput,
  parseInitialReviewOutput,
} from "./ReviewDashboardRunner.ts";
import { pacificSyncSlot, reviewRefreshPlan, reviewSignature } from "./ReviewDashboardSchedule.ts";

describe("ReviewDashboardRunner parsing", () => {
  it("extracts report markdown, keeps critical/medium and confident nits, and enforces approval guardrails", () => {
    const raw = [
      "## Why",
      "Fixes payout leak.",
      "",
      "```harbor-review-json",
      JSON.stringify({
        whySummary: "Fixes payout leak.",
        howSummary: "Removes bank fields from serializer.",
        scopeSummary: "Matches ticket.",
        skillStatus: "4/4 ran",
        triageRoute: "ai_sufficient",
        triageReason: "Small serializer fix with full test coverage.",
        statusNote: "Looks clean so far, waiting on CI.",
        draftComments: [
          {
            path: "app/views.py",
            line: 42,
            severity: "critical",
            confidence: "CONFIDENT",
            introducedByPr: true,
            summary: "Second route still returns payout fields",
            body: "`ProviderList.get` still returns payout fields.",
            source: "code-review",
          },
          {
            path: "app/views.py",
            line: 10,
            severity: "nit",
            confidence: "CONFIDENT",
            introducedByPr: true,
            summary: "Rename variable",
            body: "rename `x`.",
            source: "code-review",
          },
          {
            path: "app/views.py",
            line: 15,
            severity: "nit",
            confidence: "UNCERTAIN",
            introducedByPr: true,
            summary: "Speculative nit",
            body: "maybe tweak style.",
            source: "code-review",
          },
        ],
        draftApproval: {
          eligible: true,
          reason: "Looks good",
          summaryComment: "Safe change.",
          ciVerified: true,
          ciNotes: "All checks passed.",
        },
      }),
      "```",
    ].join("\n");

    const parsed = parseInitialReviewOutput(raw);
    expect(parsed.reportMarkdown).toBe("## Why\nFixes payout leak.");
    expect(parsed.triageRoute).toBe("ai_sufficient");
    expect(parsed.statusNote).toBe("Looks clean so far, waiting on CI.");
    expect(parsed.draftComments).toHaveLength(2);
    expect(parsed.draftComments[0]?.severity).toBe("critical");
    expect(parsed.draftComments[1]?.severity).toBe("nit");
    expect(parsed.draftComments[1]?.body).toBe("Nit: rename `x`.");
    // Approval must never be eligible while critical/medium findings exist.
    expect(parsed.draftApproval?.eligible).toBe(false);
  });

  it("defaults safely to human_review when structured JSON is missing", () => {
    const parsed = parseInitialReviewOutput("Plain report with no JSON fence.");
    expect(parsed.triageRoute).toBe("human_review");
    expect(parsed.draftComments).toEqual([]);
    expect(parsed.draftApproval).toBeNull();
  });

  it("requires a reason and verified CI before accepting an AI approval", () => {
    const output = (triageReason: string, ciVerified: boolean) =>
      [
        "```harbor-review-json",
        JSON.stringify({
          triageRoute: "ai_sufficient",
          triageReason,
          draftApproval: { eligible: true, ciVerified },
        }),
        "```",
      ].join("\n");
    const evidence =
      "Only empty payment destinations change. Tests reject blank keys and preserve valid routing.";
    expect(parseInitialReviewOutput(output(" ", true)).triageRoute).toBe("human_review");
    expect(parseInitialReviewOutput(output(evidence, false)).draftApproval?.eligible).toBe(false);
    expect(parseInitialReviewOutput(output(evidence, true)).draftApproval?.eligible).toBe(true);
    expect(
      parseFollowUpOutput(output(evidence, true), "ai_sufficient").draftApproval?.eligible,
    ).toBe(true);
    for (const previous of ["human_review", "pending"] as const) {
      expect(parseFollowUpOutput(output(evidence, true), previous)).toMatchObject({
        triageRoute: previous,
        triageReason: null,
        draftApproval: { eligible: false },
      });
    }
    expect(parseFollowUpOutput("Incomplete analysis", "ai_sufficient")).toMatchObject({
      triageRoute: "human_review",
      triageReason: null,
      activityNote: expect.stringContaining("classification"),
      draftApproval: null,
    });
  });

  it("escalates a previously AI-sufficient PR when a push adds a migration", () => {
    const output = [
      "```harbor-review-json",
      JSON.stringify({
        triageRoute: "human_review",
        triageReason: "New index on the payments table.",
        draftApproval: { eligible: true, ciVerified: true },
      }),
      "```",
    ].join("\n");
    expect(parseFollowUpOutput(output, "ai_sufficient")).toMatchObject({
      triageRoute: "human_review",
      draftApproval: { eligible: false },
    });
    const missingReason = output.replace("New index on the payments table.", "");
    expect(parseFollowUpOutput(missingReason, "human_review").triageReason).toBeNull();
    const withoutDraft = [
      "```harbor-review-json",
      JSON.stringify({
        triageRoute: "human_review",
        triageReason: "New index on the payments table.",
      }),
      "```",
    ].join("\n");
    expect(parseFollowUpOutput(withoutDraft, "ai_sufficient")).toMatchObject({
      triageRoute: "human_review",
      triageReason: "New index on the payments table.",
      draftApproval: null,
    });
  });

  it("extracts result text from Claude JSON envelope and parses follow-up actions", () => {
    const text = extractClaudeText(JSON.stringify({ result: "hello" }));
    expect(text).toBe("hello");

    const followUp = parseFollowUpOutput(
      [
        "```harbor-review-json",
        JSON.stringify({
          activityNote: "Author pushed fix for payout leak.",
          triageRoute: "human_review",
          triageReason: "Sensitive payout data.",
          draftThreadActions: [
            {
              threadId: "PRRT_123",
              path: "app/views.py",
              line: 42,
              authorLogin: "yvan33",
              authorReplyPreview: "Fixed in latest commit.",
              proposedAction: "resolve",
              reason: "Verified fields removed in latest head.",
            },
          ],
          draftApproval: {
            eligible: true,
            reason: "All blockers resolved and CI passed.",
            summaryComment: "Verified fix on latest head.",
            ciVerified: true,
            ciNotes: "All required checks passed.",
          },
        }),
        "```",
      ].join("\n"),
      "human_review",
    );

    expect(followUp.draftThreadActions).toHaveLength(1);
    expect(followUp.draftThreadActions[0]?.proposedAction).toBe("resolve");
    // Human review PRs must never become AI-auto-approval eligible.
    expect(followUp.draftApproval?.eligible).toBe(false);
    expect(followUp.draftApproval?.ciVerified).toBe(true);
    expect(followUp.triageReason).toBe("Sensitive payout data.");
  });
});

describe("pacificSyncSlot", () => {
  it("uses 15-minute slots on weekdays from 5am to 10pm PT and null outside", () => {
    expect(pacificSyncSlot(Date.parse("2026-12-17T12:59:00Z"))).toBeNull();
    expect(pacificSyncSlot(Date.parse("2026-12-17T13:00:00Z"))).toBe("2026-12-17T05:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-17T13:14:00Z"))).toBe("2026-12-17T05:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-17T13:15:00Z"))).toBe("2026-12-17T05:15-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-17T17:38:00Z"))).toBe("2026-12-17T09:30-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-18T06:00:00Z"))).toBe("2026-12-17T22:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-18T06:15:00Z"))).toBeNull();
    expect(pacificSyncSlot(Date.parse("2026-12-18T11:00:00Z"))).toBeNull();
  });

  it("uses 2-hour slots on weekends from 5am to 10pm PT and handles PDT", () => {
    expect(pacificSyncSlot(Date.parse("2026-12-19T13:00:00Z"))).toBe("2026-12-19T05:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-19T14:45:00Z"))).toBe("2026-12-19T05:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-12-19T15:00:00Z"))).toBe("2026-12-19T07:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-07-12T11:59:00Z"))).toBeNull();
    expect(pacificSyncSlot(Date.parse("2026-07-12T12:00:00Z"))).toBe("2026-07-12T05:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-07-13T05:00:00Z"))).toBe("2026-07-12T21:00-PT");
    expect(pacificSyncSlot(Date.parse("2026-07-13T05:15:00Z"))).toBeNull();
  });
});

describe("deriveViewerReviewStatus", () => {
  it("tracks viewer approval state and unresolved threads started by viewer", () => {
    const snap: GithubPrSnapshot = {
      repo: "LyraHealth/ProviderPortalAPI",
      number: 6753,
      url: "https://github.com/LyraHealth/ProviderPortalAPI/pull/6753",
      title: "Restrict payout fields",
      author: "jchen-lyra",
      isDraft: false,
      state: "OPEN",
      headSha: "newhead123",
      baseBranch: "main",
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-17T00:00:00Z",
      additions: 10,
      deletions: 2,
      changedFiles: 1,
      individualRequestedReviewers: [],
      checks: [],
      reviews: [
        {
          author: "xgao-lyra",
          state: "APPROVED",
          submittedAt: "2026-12-16T10:00:00Z",
          commitOid: "oldhead999",
        },
        {
          author: "xgao-lyra",
          state: "COMMENTED",
          submittedAt: "2026-12-16T11:00:00Z",
          commitOid: "oldhead999",
        },
      ],
      reviewThreads: [
        {
          id: "PRRT_unresolved",
          path: "app/views.py",
          line: 50,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "c1",
              author: "xgao-lyra",
              body: "ProviderList still exposes payout fields.",
              createdAt: "2026-12-16T11:00:00Z",
              url: "https://github.com/LyraHealth/ProviderPortalAPI/pull/6753#discussion_r1",
            },
            {
              id: "c2",
              author: "jchen-lyra",
              body: "Fixed in latest commit!",
              createdAt: "2026-12-16T12:00:00Z",
              url: "https://github.com/LyraHealth/ProviderPortalAPI/pull/6753#discussion_r2",
            },
          ],
        },
        {
          id: "PRRT_resolved",
          path: "app/views.py",
          line: 10,
          isResolved: true,
          isOutdated: false,
          comments: [
            {
              id: "c3",
              author: "xgao-lyra",
              body: "Resolved comment.",
              createdAt: "2026-12-16T09:00:00Z",
              url: null,
            },
          ],
        },
      ],
    };

    const status = deriveViewerReviewStatus(snap, "xgao-lyra");
    expect(status.state).toBe("APPROVED");
    expect(status.reviewedSha).toBe("oldhead999");
    expect(status.unresolvedThreads).toHaveLength(1);
    expect(status.unresolvedThreads[0]?.threadId).toBe("PRRT_unresolved");
    expect(status.unresolvedThreads[0]?.replyCount).toBe(1);
    expect(status.unresolvedThreads[0]?.latestReplyAuthor).toBe("jchen-lyra");
    expect(status.waitingOnAuthor).toBe(false);
  });

  it("marks PR as waitingOnAuthor when viewer commented on head with no reply or re-request", () => {
    const baseSnap: GithubPrSnapshot = {
      repo: "LyraHealth/ui-monorepo",
      number: 21718,
      url: "https://github.com/LyraHealth/ui-monorepo/pull/21718",
      title: "Disallow all web crawlers",
      author: "isaiah-lyra",
      isDraft: false,
      state: "OPEN",
      headSha: "47cb0d52",
      baseBranch: "staging",
      createdAt: "2026-10-27T00:00:00Z",
      updatedAt: "2026-11-03T19:53:56Z",
      additions: 20,
      deletions: 0,
      changedFiles: 5,
      individualRequestedReviewers: [],
      checks: [],
      reviews: [
        {
          author: "xgao-lyra",
          state: "COMMENTED",
          submittedAt: "2026-11-03T19:53:56Z",
          commitOid: "47cb0d52",
        },
      ],
      reviewThreads: [
        {
          id: "PRRT_1",
          path: "apps/lyra-connect/public/robots.txt",
          line: 3,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "c1",
              author: "xgao-lyra",
              body: "Is this SEO tradeoff intentional?",
              createdAt: "2026-11-03T19:53:56Z",
              url: null,
            },
          ],
        },
      ],
    };

    expect(deriveViewerReviewStatus(baseSnap, "xgao-lyra").waitingOnAuthor).toBe(true);
    expect(
      deriveViewerReviewStatus({ ...baseSnap, headSha: "newcommit99" }, "xgao-lyra")
        .waitingOnAuthor,
    ).toBe(false);
    // Follow-up inline reply on current head after earlier CHANGES_REQUESTED keeps ball with author,
    // even if GitHub did not clear reviewRequests.
    expect(
      deriveViewerReviewStatus(
        {
          ...baseSnap,
          individualRequestedReviewers: ["xgao-lyra"],
          reviews: [
            {
              author: "xgao-lyra",
              state: "CHANGES_REQUESTED",
              submittedAt: "2026-11-01T00:00:00Z",
              commitOid: "oldsha00",
            },
            {
              author: "xgao-lyra",
              state: "COMMENTED",
              submittedAt: "2026-11-03T19:53:56Z",
              commitOid: "47cb0d52",
            },
          ],
          reviewThreads: [
            {
              ...baseSnap.reviewThreads[0]!,
              comments: [
                ...baseSnap.reviewThreads[0]!.comments,
                {
                  id: "c2",
                  author: "isaiah-lyra",
                  body: "Updated!",
                  createdAt: "2026-11-02T00:00:00Z",
                  url: null,
                },
                {
                  id: "c3",
                  author: "xgao-lyra",
                  body: "One follow-up question?",
                  createdAt: "2026-11-03T19:53:56Z",
                  url: null,
                },
              ],
            },
          ],
        },
        "xgao-lyra",
      ).waitingOnAuthor,
    ).toBe(true);
    expect(
      deriveViewerReviewStatus(
        {
          ...baseSnap,
          reviewThreads: [
            {
              ...baseSnap.reviewThreads[0]!,
              comments: [
                ...baseSnap.reviewThreads[0]!.comments,
                {
                  id: "c2",
                  author: "isaiah-lyra",
                  body: "Yes, intentional!",
                  createdAt: "2026-11-04T00:00:00Z",
                  url: null,
                },
              ],
            },
          ],
        },
        "xgao-lyra",
      ).waitingOnAuthor,
    ).toBe(false);
  });

  it("treats a top-level PR conversation comment on current head as Commented + waitingOnAuthor until a human replies", () => {
    const base: GithubPrSnapshot = {
      repo: "LyraHealth/LyraWebAPI",
      number: 12910,
      url: "https://github.com/LyraHealth/LyraWebAPI/pull/12910",
      title: "Check CSM selected account",
      author: "isaiah-lyra",
      isDraft: false,
      state: "OPEN",
      headSha: "0bfe8e13",
      headCommittedAt: "2026-12-18T14:00:00Z",
      baseBranch: "staging",
      createdAt: "2026-12-18T14:00:00Z",
      updatedAt: "2026-12-18T15:52:43Z",
      additions: 34,
      deletions: 15,
      changedFiles: 2,
      individualRequestedReviewers: ["xgao-lyra", "myao-lyra"],
      checks: [],
      reviews: [],
      reviewThreads: [],
      issueComments: [
        {
          id: "c-bot",
          author: "lyrareadonly",
          isBot: true,
          body: "Code coverage: 89.29%",
          createdAt: "2026-12-18T14:37:15Z",
          url: null,
        },
        {
          id: "c-viewer",
          author: "xgao-lyra",
          isBot: false,
          body: "LGTM, @myao-lyra please review.",
          createdAt: "2026-12-18T15:52:43Z",
          url: null,
        },
        {
          id: "c-bot-after",
          author: "github-actions",
          isBot: true,
          body: "Bot note after viewer",
          createdAt: "2026-12-18T15:55:00Z",
          url: null,
        },
      ],
    };

    const status = deriveViewerReviewStatus(base, "xgao-lyra");
    expect(status.state).toBe("COMMENTED");
    expect(status.waitingOnAuthor).toBe(true);

    const afterHumanReply = deriveViewerReviewStatus(
      {
        ...base,
        issueComments: [
          ...(base.issueComments ?? []),
          {
            id: "c-human",
            author: "myao-lyra",
            isBot: false,
            body: "Checking now, one question...",
            createdAt: "2026-12-18T16:10:00Z",
            url: null,
          },
        ],
      },
      "xgao-lyra",
    );
    expect(afterHumanReply.waitingOnAuthor).toBe(false);

    const afterNewCommit = deriveViewerReviewStatus(
      {
        ...base,
        headSha: "newcommit99",
        headCommittedAt: "2026-12-18T16:20:00Z",
      },
      "xgao-lyra",
    );
    expect(afterNewCommit.waitingOnAuthor).toBe(false);
  });

  it("keeps nit-only reviews actionable without hiding other feedback on the same commit", () => {
    const author = "reviewer";
    const createdAt = "2026-12-18T14:00:00Z";
    const review = {
      id: "review-1",
      author,
      state: "COMMENTED",
      submittedAt: createdAt,
      commitOid: "head",
      body: "Waiting for the build to finish before approving.",
    };
    const nit = {
      id: "nit",
      reviewId: review.id,
      author,
      body: "Nit: use a clearer name.",
      createdAt,
      url: null,
    };
    const thread = {
      id: "thread-1",
      path: "file.py",
      line: 5,
      isResolved: false,
      isOutdated: false,
      comments: [nit],
    };
    const snap: GithubPrSnapshot = {
      repo: "acme/app",
      number: 1,
      url: "https://github.com/acme/app/pull/1",
      title: "Update a helper",
      author: "contributor",
      isDraft: false,
      state: "OPEN",
      headSha: review.commitOid,
      baseBranch: "main",
      createdAt,
      updatedAt: createdAt,
      additions: 2,
      deletions: 1,
      changedFiles: 1,
      individualRequestedReviewers: [],
      checks: [],
      reviews: [review],
      reviewThreads: [thread],
    };
    const status = (changes: Partial<GithubPrSnapshot>) =>
      deriveViewerReviewStatus({ ...snap, ...changes }, author, [review.body]);

    expect(status({})).toMatchObject({
      state: "COMMENTED",
      waitingOnAuthor: false,
      blockingThreadIds: [],
      unresolvedThreads: [{ threadId: thread.id }],
    });
    expect(status({ reviews: [{ ...review, body: "" }] }).waitingOnAuthor).toBe(false);
    const blocker = { ...nit, id: "blocker", body: "Please handle the error." };
    expect(status({ reviews: [{ ...review, body: blocker.body }] }).waitingOnAuthor).toBe(true);
    expect(
      status({
        reviewThreads: [thread, { ...thread, id: "thread-2", comments: [blocker] }],
      }),
    ).toMatchObject({ waitingOnAuthor: true, blockingThreadIds: ["thread-2"] });
    expect(status({ reviewThreads: [{ ...thread, comments: [nit, blocker] }] })).toMatchObject({
      waitingOnAuthor: true,
      blockingThreadIds: [thread.id],
    });
    expect(status({ reviews: [{ ...review, state: "CHANGES_REQUESTED" }] }).waitingOnAuthor).toBe(
      true,
    );
    expect(status({ issueComments: [{ ...blocker, isBot: false }] }).waitingOnAuthor).toBe(true);
    expect(
      status({ reviews: [review, { ...review, id: "other", body: blocker.body }] }).waitingOnAuthor,
    ).toBe(true);
  });
});

describe("review refresh decisions", () => {
  const completed = {
    name: "tests",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: null,
    runId: "first",
  };
  const live = { headSha: "abc", reviewThreads: [], checks: [completed] };
  const record = {
    lastReviewedSha: "abc",
    viewerReviewedSha: null,
    lastFollowUpSignature: "v2::abc::::tests:COMPLETED:SUCCESS",
    draftApproval: {
      eligible: false,
      ciVerified: false,
      ciNotes: "Pending",
      summaryComment: "",
      reason: "Human review",
    },
  };

  it("repairs a stale assessment once even when the saved checks are already green", () => {
    const plan = reviewRefreshPlan(record, live, "me");
    expect(plan).toMatchObject({ ciOnly: true, shouldVerify: true });
    expect(
      reviewRefreshPlan({ ...record, lastFollowUpSignature: plan.signature }, live, "me")
        .shouldVerify,
    ).toBe(false);
    expect(
      reviewRefreshPlan(
        { ...record, draftApproval: { ...record.draftApproval, ciVerified: true } },
        live,
        "me",
      ).shouldVerify,
    ).toBe(false);
  });

  it("clears a previous pass on rerun and rechecks settled failures and new runs on the same commit", () => {
    const verified = {
      ...record,
      lastFollowUpSignature: reviewSignature(live),
      draftApproval: { ...record.draftApproval, ciVerified: true, eligible: true },
    };
    const running = reviewRefreshPlan(
      verified,
      { ...live, checks: [{ ...completed, status: "IN_PROGRESS", conclusion: null }] },
      "me",
    );
    expect(running).toMatchObject({ ciChanged: true, shouldVerify: false });
    expect(
      reviewRefreshPlan({ ...verified, lastFollowUpSignature: running.signature }, live, "me"),
    ).toMatchObject({ ciOnly: true, shouldVerify: true });
    for (const check of [
      { ...completed, conclusion: "FAILURE" },
      { ...completed, runId: "second" },
    ]) {
      expect(reviewRefreshPlan(verified, { ...live, checks: [check] }, "me")).toMatchObject({
        ciOnly: true,
        shouldVerify: true,
      });
    }
    const next = { ...live, headSha: "new" };
    const pushed = reviewRefreshPlan(verified, next, "me");
    expect(pushed).toMatchObject({ ciOnly: false, shouldVerify: true });
    expect(
      reviewRefreshPlan(
        { ...verified, lastFollowUpSignature: pushed.signature },
        { ...next, checks: [{ ...completed, runId: "second" }] },
        "me",
      ),
    ).toMatchObject({ ciOnly: true, shouldVerify: true });
  });
});

it("checks bots and humans for duplicates without hiding distinct feedback on the same line", () => {
  const draft = {
    path: "app.py",
    line: 22,
    body: "Nit: `load_items` raises `AuthError` on 401, which results in a 500.",
  };
  const comment = {
    author: "checks[bot]",
    id: "c",
    url: null,
    createdAt: "2026-12-18T16:00:00Z",
    body: "[HIGH] Unhandled `AuthError` from `load_items()` turns a 401 into a 500.",
  };
  const thread = {
    path: draft.path,
    line: draft.line,
    id: "t",
    isResolved: false,
    isOutdated: false,
    comments: [comment],
  };
  const pr = { reviewThreads: [thread], reviews: [] };
  expect(formatExistingFeedback(pr)).toContain(comment.author);
  expect(isDuplicateFeedback(draft, pr)).toBe(true);
  expect(
    isDuplicateFeedback({ ...draft, body: "Nit: avoid calling `load_items` twice." }, pr),
  ).toBe(false);
  const human = { ...comment, author: "person", body: draft.body, isBot: false };
  expect(
    isDuplicateFeedback(draft, { reviews: [], reviewThreads: [], issueComments: [human] }),
  ).toBe(true);
  expect(
    isDuplicateFeedback(draft, {
      reviews: [{ ...human, submittedAt: comment.createdAt, commitOid: "abc", state: "COMMENTED" }],
      reviewThreads: [],
    }),
  ).toBe(true);
});
