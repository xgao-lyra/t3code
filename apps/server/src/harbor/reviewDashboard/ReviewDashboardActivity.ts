import * as Hash from "effect/Hash";

import type { GithubPrSnapshot } from "./ReviewDashboardGithub.ts";
import type {
  AutoActionLogEntry,
  PrReviewRecord,
  ReviewActivityEntry,
} from "./ReviewDashboardTypes.ts";

export function withHistory(record: PrReviewRecord): PrReviewRecord {
  if (record.activity || !record.lastReviewedAt || !record.lastReviewedSha) return record;
  return {
    ...record,
    activity: [
      {
        id: `review:${record.lastReviewedAt}`,
        kind: "review",
        at: record.lastReviewedAt,
        headSha: record.lastReviewedSha,
        summary: "Code review completed",
        detail: record.howSummary || record.whySummary,
      },
    ],
  };
}

export function addActivity(record: PrReviewRecord | undefined, ...events: ReviewActivityEntry[]) {
  const history = record?.activity ?? [];
  if (!events.length) return history;
  return [...events, ...history].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function manualAction(
  record: PrReviewRecord,
  at: string,
  operation: AutoActionLogEntry["kind"] | "merge" | "close",
  summary: string,
  detail?: string,
) {
  return {
    lastActivityNote: summary,
    activity: addActivity(record, {
      id: `manual:${operation}:${at}`,
      kind: "manual",
      at,
      headSha: record.headSha,
      summary,
      ...(detail ? { detail } : {}),
    }),
  };
}

function checkResults(checks: GithubPrSnapshot["checks"]) {
  return checks
    .map((c) => `${c.name}: ${(c.conclusion ?? c.status).toLowerCase().replaceAll("_", " ")}`)
    .sort();
}

export function githubActivity(
  snap: GithubPrSnapshot,
  previous: PrReviewRecord | undefined,
  nowIso: string,
  viewer?: string,
): ReadonlyArray<ReviewActivityEntry> {
  const events: ReviewActivityEntry[] = [];
  const seen = new Set(previous?.activity?.map((event) => event.id));
  const add = (entry: Omit<ReviewActivityEntry, "kind">) => {
    const id = `github:${entry.id}`;
    if (seen.has(id)) return;
    seen.add(id);
    const detail = entry.detail?.trim() ?? "";
    events.push({
      kind: "github",
      ...entry,
      id,
      ...(entry.detail !== undefined
        ? { detail: detail.length > 400 ? detail.slice(0, 399) + "…" : detail }
        : {}),
    });
  };

  add({
    id: "opened",
    at: snap.createdAt,
    headSha: "",
    summary: `@${snap.author} opened this PR`,
    url: snap.url,
  });
  const current = { at: nowIso, headSha: snap.headSha, url: snap.url };
  const baseline = previous?.lastCheckedAt ?? nowIso;
  if (previous && previous.headSha !== snap.headSha) {
    add({
      ...current,
      id: `head:${snap.headSha}:${baseline}`,
      at: snap.headCommittedAt ?? nowIso,
      summary: "New commit",
      url: `${snap.url}/commits/${snap.headSha}`,
    });
  }
  if (previous && previous.prState !== snap.state) {
    const state = snap.state === "OPEN" ? "reopened" : snap.state.toLowerCase();
    add({ ...current, id: `state:${state}:${baseline}`, summary: `PR ${state}` });
  }
  if (previous) {
    const before = checkResults(previous.checks);
    const after = checkResults(snap.checks);
    if (before.join("\n") !== after.join("\n")) {
      const changed = after.filter((result) => !before.includes(result));
      add({
        ...current,
        id: `checks:${baseline}:${Hash.string(after.join("\n"))}`,
        summary: "CI checks updated",
        detail: (changed.length ? changed : after).join("\n") || "No checks reported.",
        url: `${snap.url}/checks`,
      });
    }
  }

  for (const comment of snap.issueComments ?? []) {
    add({
      id: `comment:${comment.id}`,
      at: comment.createdAt,
      headSha: "",
      summary: `@${comment.author} commented on the PR`,
      detail: comment.body,
      url: comment.url ?? snap.url,
    });
  }

  // GitHub's review mutations return REST IDs, while snapshots carry GraphQL IDs.
  // Match only the viewer's own submissions near the recorded posting time.
  const local = [
    ...(previous?.autoActions ?? []),
    ...(previous?.activity ?? [])
      .filter((event) => event.kind === "manual")
      .map((event) => ({
        ...event,
        kind: event.id.split(":")[1],
      })),
  ];
  const isMine = (author: string) => viewer?.toLowerCase() === author.toLowerCase();
  const near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) < 90_000;
  const reviews = new Map(snap.reviews.map((review) => [review.id, review]));
  const localReviews = new Set<string>();
  for (const review of snap.reviews) {
    if (review.state === "PENDING" || !review.submittedAt) continue;
    const at = review.submittedAt;
    const body = review.body?.trim() ?? "";
    if (review.state === "COMMENTED" && !body) continue;
    const headSha = review.commitOid ?? "";
    const approved = review.state === "APPROVED";
    const dismissed = review.state === "DISMISSED";
    if (
      isMine(review.author) &&
      local.some(
        (action) =>
          near(action.at, at) &&
          (!headSha || action.headSha === headSha) &&
          (approved
            ? action.kind === "approve" &&
              (body === (action.detail ?? "").trim() ||
                body.startsWith((action.detail ?? "").trim() + "\n\n- "))
            : review.state === "COMMENTED" &&
              (action.kind === "status_note" || action.kind === "post_comments") &&
              (action.detail === body || action.detail?.startsWith(body + "\n- "))),
      )
    ) {
      if (review.id) localReviews.add(review.id);
      continue;
    }
    const id = review.id ?? `${review.author}:${at}:${headSha}:${Hash.string(body)}`;
    const verb = approved
      ? "approved the PR"
      : review.state === "CHANGES_REQUESTED"
        ? "requested changes"
        : "submitted a review";
    add({
      id: `review:${id}:${review.state}`,
      at: dismissed ? nowIso : at,
      headSha,
      summary: dismissed ? `Review by @${review.author} dismissed` : `@${review.author} ${verb}`,
      ...(body ? { detail: body } : {}),
      url: snap.url,
    });
  }

  for (const thread of snap.reviewThreads) {
    const location = thread.line === null ? thread.path : `${thread.path}:${thread.line}`;
    for (const [index, comment] of thread.comments.entries()) {
      const review = comment.reviewId ? reviews.get(comment.reviewId) : undefined;
      if (review?.state === "PENDING" || (comment.reviewId && localReviews.has(comment.reviewId)))
        continue;
      const at = review?.submittedAt ?? comment.createdAt;
      if (
        isMine(comment.author) &&
        local.some(
          (action) =>
            near(action.at, at) &&
            (action.kind === "post_comments"
              ? action.detail
                  ?.split("\n- ")
                  .some(
                    (line) =>
                      line.replace(/^- /u, "") === `\`${location}\`: ${comment.body.trim()}`,
                  )
              : ["reply", "resolve", "unresolve"].includes(action.kind ?? "") &&
                action.detail?.trim() === comment.body.trim()),
        )
      )
        continue;
      add({
        id: `inline:${comment.id}`,
        at: comment.createdAt,
        headSha: review?.commitOid ?? "",
        summary: `@${comment.author} ${index ? "replied" : "commented"} on ${location}`,
        detail: comment.body,
        url: comment.url ?? snap.url,
      });
    }
    const opposite = thread.isResolved
      ? previous?.viewerUnresolvedThreads
      : previous?.viewerResolvedThreads;
    if (!opposite?.some((old) => old.threadId === thread.id)) continue;
    const action = thread.isResolved ? "resolve" : "unresolve";
    if (
      previous?.draftThreadActions.some(
        (a) =>
          a.threadId === thread.id &&
          a.proposedAction === action &&
          a.executedAt &&
          a.executedAt >= (previous.lastCheckedAt ?? ""),
      )
    )
      continue;
    add({
      ...current,
      id: `thread:${thread.id}:${action}:${baseline}`,
      summary: `Discussion ${thread.isResolved ? "resolved" : "reopened"} on ${location}`,
      url: thread.comments[0]?.url ?? snap.url,
    });
  }
  return events;
}
