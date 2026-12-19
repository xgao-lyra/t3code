import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

import {
  addActivity,
  githubActivity,
  manualAction,
  withHistory,
} from "./ReviewDashboardActivity.ts";
import type { GithubPrSnapshot } from "./ReviewDashboardGithub.ts";
import { PrReviewRecord } from "./ReviewDashboardTypes.ts";

const createdAt = "2026-12-16T11:00:00Z";
const at = "2026-12-16T11:01:00Z";
const now = "2026-12-16T11:04:00Z";
const pr: GithubPrSnapshot = {
  repo: "org/repo",
  number: 1,
  title: "Use a default value",
  url: "https://github.com/org/repo/pull/1",
  author: "author",
  state: "OPEN",
  isDraft: false,
  createdAt,
  updatedAt: at,
  headSha: "abc",
  baseBranch: "main",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  individualRequestedReviewers: [],
  reviews: [],
  reviewThreads: [],
  checks: [],
};
const previous: PrReviewRecord = {
  ...pr,
  key: "org/repo#1",
  prState: "OPEN",
  status: "watching",
  triageRoute: "pending",
  triageReason: "",
  whySummary: "",
  howSummary: "",
  scopeSummary: "",
  skillStatus: "",
  reportMarkdown: "",
  draftComments: [],
  draftThreadActions: [],
  draftApproval: null,
  watchEnabled: true,
  lastReviewedSha: null,
  lastReviewedAt: null,
  lastCheckedAt: at,
  lastFollowUpSignature: null,
  lastActivityNote: null,
  error: null,
  activity: githubActivity(pr, undefined, at),
};
const comment = {
  id: "c1",
  author: "me",
  body: "Check this",
  createdAt: at,
  url: pr.url + "#discussion_r1",
};
const thread = {
  id: "t1",
  path: "file.ts",
  line: 12,
  isResolved: false,
  isOutdated: false,
  comments: [comment],
};
const review = { id: "r1", author: "me", state: "APPROVED", submittedAt: at, commitOid: "abc" };

describe("Review activity", () => {
  it.effect(
    "keeps same-commit reviews, manual actions and late GitHub events in time order across restarts",
    () =>
      Effect.gen(function* () {
        const legacy = withHistory({
          ...previous,
          activity: undefined,
          lastReviewedAt: createdAt,
          lastReviewedSha: pr.headSha,
        });
        const posted = { ...legacy, ...manualAction(legacy, now, "reply", "Replied", "Thanks") };
        const activity = addActivity(
          posted,
          {
            id: "review:second",
            at,
            headSha: pr.headSha,
            kind: "review",
            summary: "Re-reviewed",
          },
          ...githubActivity(
            {
              ...pr,
              issueComments: [{ ...comment, isBot: false, createdAt: "2026-12-16T11:02:00Z" }],
            },
            posted,
            now,
          ),
        );
        const codec = Schema.fromJsonString(PrReviewRecord);
        const saved = yield* Schema.encodeEffect(codec)({ ...posted, activity });
        const restored = withHistory(yield* Schema.decodeEffect(codec)(saved));
        expect(restored.activity?.map((event) => event.kind)).toEqual([
          "manual",
          "github",
          "review",
          "github",
          "review",
        ]);
        expect(restored.activity?.[0]?.detail).toBe("Thanks");
      }),
  );

  it("keeps distinct events with the same timestamp across syncs and skips pending reviews and empty review wrappers", () => {
    const snap = {
      ...pr,
      reviews: [
        { ...review, state: "COMMENTED" },
        { ...review, id: "r2", state: "PENDING", body: "Draft" },
        { ...review, id: "r3", author: "other", commitOid: "old" },
      ],
      reviewThreads: [
        {
          ...thread,
          comments: [
            { ...comment, reviewId: "r1" },
            { ...comment, id: "c2", reviewId: "r2" },
          ],
        },
      ],
      issueComments: [{ ...comment, id: "i1", isBot: false, body: "a".repeat(600) }],
    };
    const first = githubActivity(snap, previous, now, "me");
    expect(first).toHaveLength(3);
    expect(first).toContainEqual(
      expect.objectContaining({ at, detail: comment.body, url: comment.url }),
    );
    expect(first).toContainEqual(
      expect.objectContaining({ at, headSha: "old", summary: expect.stringContaining("approved") }),
    );
    expect(first.find((e) => e.detail?.startsWith("a"))?.detail).toHaveLength(400);
    const refreshed = {
      ...previous,
      activity: [...(previous.activity ?? []), ...first],
      lastCheckedAt: now,
    };
    expect(githubActivity(snap, refreshed, now, "me")).toEqual([]);
    const withReply = {
      ...snap,
      reviewThreads: [
        {
          ...thread,
          comments: [comment, { ...comment, id: "c3", author: "author", body: "Done" }],
        },
      ],
    };
    expect(githubActivity(withReply, refreshed, now, "me")).toEqual([
      expect.objectContaining({ at, detail: "Done" }),
    ]);
  });

  it("keeps outside feedback while hiding GitHub copies of manual comments and automated approvals", () => {
    const action = { at, headSha: "abc", summary: "Posted" };
    const before: PrReviewRecord = {
      ...previous,
      activity: [
        ...(previous.activity ?? []),
        {
          ...action,
          kind: "manual",
          id: "manual:post_comments:" + at,
          detail: "- `file.ts:12`: Check this",
        },
      ],
      autoActions: [{ ...action, kind: "approve", id: "auto:approve:abc:" + at }],
    };
    const snap = {
      ...pr,
      reviews: [review, { ...review, id: "r2", author: "other" }],
      reviewThreads: [
        {
          ...thread,
          comments: [
            comment,
            { ...comment, id: "c2", body: "One more thing" },
            { ...comment, id: "c3", author: "author" },
          ],
        },
      ],
    };
    const events = githubActivity(snap, before, now, "ME");
    expect(events).toHaveLength(3);
    expect(events.map((event) => event.summary)).toEqual([
      expect.stringContaining("@other"),
      expect.stringContaining("@me replied"),
      expect.stringContaining("@author replied"),
    ]);
  });

  it("records actual commit times and observed CI, PR and thread transitions only once", () => {
    const build = { name: "Build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null };
    const tests = { ...build, name: "Tests" };
    const before: PrReviewRecord = {
      ...previous,
      checks: [build, tests],
      viewerUnresolvedThreads: [
        {
          threadId: thread.id,
          path: thread.path,
          line: thread.line,
          isOutdated: false,
          url: comment.url,
          myCommentBody: comment.body,
          myCommentAt: at,
          latestReplyAt: null,
          latestReplyAuthor: null,
          latestReplyBody: null,
          replyCount: 0,
        },
      ],
    };
    expect(
      githubActivity({ ...pr, checks: [{ ...tests, runId: "another" }, build] }, before, now),
    ).toEqual([]);
    const updated: GithubPrSnapshot = {
      ...pr,
      headSha: "def",
      headCommittedAt: at,
      state: "CLOSED",
      checks: [build, { ...tests, conclusion: "FAILURE" }],
      reviewThreads: [{ ...thread, isResolved: true }],
    };
    const events = githubActivity(updated, before, now);
    expect(events).toContainEqual(expect.objectContaining({ at, headSha: "def" }));
    expect(events).toContainEqual(expect.objectContaining({ at: now, detail: "Tests: failure" }));
    expect(events).toContainEqual(expect.objectContaining({ at: now, summary: "PR closed" }));
    expect(events).toContainEqual(
      expect.objectContaining({ at: now, summary: expect.stringContaining("resolved") }),
    );
    const after = {
      ...previous,
      headSha: updated.headSha,
      prState: updated.state,
      checks: updated.checks,
      activity: [...(previous.activity ?? []), ...events],
    };
    expect(githubActivity(updated, after, "2026-12-16T11:05:00Z")).toEqual([]);
  });
});
