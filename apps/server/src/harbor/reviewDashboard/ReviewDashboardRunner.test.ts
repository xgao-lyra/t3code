import { describe, expect, it } from "vite-plus/test";

import { deriveViewerReviewStatus, type GithubPrSnapshot } from "./ReviewDashboardGithub.ts";
import {
  extractClaudeText,
  parseFollowUpOutput,
  parseInitialReviewOutput,
} from "./ReviewDashboardRunner.ts";
import { pacificSyncSlot } from "./ReviewDashboardSchedule.ts";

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

  it("extracts result text from Claude JSON envelope and parses follow-up actions", () => {
    const text = extractClaudeText(JSON.stringify({ result: "hello" }));
    expect(text).toBe("hello");

    const followUp = parseFollowUpOutput(
      [
        "```harbor-review-json",
        JSON.stringify({
          activityNote: "Author pushed fix for payout leak.",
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
});
