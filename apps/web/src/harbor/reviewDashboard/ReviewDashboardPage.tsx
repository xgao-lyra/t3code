import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  ExternalLinkIcon,
  MailIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquareWarningIcon,
  PlayIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldCheckIcon,
  SquareIcon,
  StarIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

import {
  approvePrOnGithub,
  cancelPrReview,
  closePrOnGithub,
  continuePrReviewSession,
  executePrThreadAction,
  fetchReviewDashboard,
  fetchReviewActivity,
  markPrRead,
  mergePrOnGithub,
  postPrDraftComments,
  resolvePrViewerThread,
  setPrSkipAutoReview,
  syncReviewDashboard,
  triggerPrReview,
  updateReviewSettings,
  type CheckRunSummary,
  type PrReviewRecord,
  type ReviewDashboardSnapshot,
  type ReviewActivityEntry,
} from "./api";

type DashboardFilter = "review" | "waiting" | "approved" | "mine";

function ReviewButton({
  tooltip,
  ...props
}: React.ComponentProps<typeof Button> & { readonly tooltip: React.ReactNode }) {
  const button = <Button {...props} />;
  return (
    <Tooltip>
      <TooltipTrigger
        render={props.disabled ? <span className="inline-flex">{button}</span> : button}
      />
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function RenderedMarkdown({
  text,
  className,
}: {
  readonly text: string;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "min-w-0 text-sm [&_ol]:my-1 [&_p]:my-0 [&_p+p]:mt-1.5 [&_pre]:my-1.5 [&_ul]:my-1",
        className,
      )}
    >
      <ChatMarkdown text={text} cwd={undefined} />
    </div>
  );
}

function EditableMarkdownDraft({
  label,
  value,
  placeholder,
  rows = 3,
  onChange,
}: {
  readonly label?: React.ReactNode;
  readonly value: string;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly onChange: (next: string) => void;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        {label ? (
          <span className="text-xs font-medium text-muted-foreground">{label}</span>
        ) : (
          <span />
        )}
        <ReviewButton
          tooltip={
            editing
              ? gt`Preview your edits without posting them.`
              : gt`Edit the draft before posting it to GitHub.`
          }
          size="xs"
          variant="ghost"
          onClick={() => setEditing((prev) => !prev)}
        >
          {editing ? <T>Done</T> : <T>Edit</T>}
        </ReviewButton>
      </div>
      {editing ? (
        <Textarea
          rows={rows}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : value.trim().length > 0 ? (
        <div className="rounded-md border border-border/70 bg-background px-3 py-2">
          <RenderedMarkdown text={value} className="text-foreground/95" />
        </div>
      ) : placeholder ? (
        <p className="text-xs text-muted-foreground">{placeholder}</p>
      ) : null}
    </div>
  );
}

function formatRelativeAge(iso: string | null): string {
  if (!iso) return "";
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return "<1m";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function unpostedCommentCount(item: PrReviewRecord): number {
  return item.draftComments.filter((c) => !c.postedAt).length;
}

function pendingActionCount(item: PrReviewRecord): number {
  return item.draftThreadActions.filter((a) => !a.executedAt).length;
}

function isApprovedByViewer(item: PrReviewRecord): boolean {
  return item.viewerReviewState === "APPROVED" || Boolean(item.draftApproval?.approvedAt);
}

function isWaitingOnAuthor(item: PrReviewRecord): boolean {
  if (isApprovedByViewer(item)) return false;
  if (typeof item.viewerWaitingOnAuthor === "boolean") return item.viewerWaitingOnAuthor;
  if (item.viewerRequested) return false;
  const commentedOrRequested =
    item.viewerReviewState === "COMMENTED" || item.viewerReviewState === "CHANGES_REQUESTED";
  if (!commentedOrRequested) return false;
  if (!item.viewerReviewedSha || item.viewerReviewedSha !== item.headSha) return false;
  const hasAnyReply = (item.viewerUnresolvedThreads ?? []).some((t) => t.replyCount > 0);
  return !hasAnyReply;
}

function viewerUnresolvedCount(item: PrReviewRecord): number {
  return item.viewerUnresolvedThreads?.length ?? 0;
}

function computeReadSignature(item: PrReviewRecord): string {
  const unresolvedSig = (item.viewerUnresolvedThreads ?? [])
    .map((t) => `${t.threadId}:${t.replyCount}:${t.latestReplyAt ?? ""}`)
    .toSorted()
    .join(",");
  const draftsSig = item.draftComments.map((c) => `${c.id}:${c.postedAt ? 1 : 0}`).join(",");
  const actionsSig = item.draftThreadActions
    .map((a) => `${a.id}:${a.executedAt ? 1 : 0}`)
    .join(",");
  return [
    item.headSha,
    item.lastReviewedSha ?? "",
    item.lastReviewedAt ?? "",
    item.viewerReviewState ?? "",
    item.viewerWaitingOnAuthor ? "1" : "0",
    unresolvedSig,
    String(item.viewerResolvedThreads?.length ?? 0),
    draftsSig,
    actionsSig,
    item.draftApproval?.eligible ? "1" : "0",
    item.draftApproval?.ciVerified ? "1" : "0",
    item.draftApproval?.approvedAt ?? "",
    String(item.autoActions?.length ?? 0),
    item.lastActivityNote ?? "",
  ].join("|");
}

function isPrUnread(item: PrReviewRecord): boolean {
  return item.lastReadSignature !== computeReadSignature(item);
}

function ViewerStateBadge({ item }: { readonly item: PrReviewRecord }) {
  if (isApprovedByViewer(item)) {
    const onOlderCommit =
      Boolean(item.viewerReviewedSha) && item.viewerReviewedSha !== item.headSha;
    return (
      <Badge size="sm" variant="success">
        <CheckCircle2Icon />
        {onOlderCommit ? <T>Approved by you (older commit)</T> : <T>Approved by you</T>}
      </Badge>
    );
  }
  if (item.viewerReviewState === "CHANGES_REQUESTED") {
    return (
      <Badge size="sm" variant="warning">
        <T>Changes requested by you</T>
      </Badge>
    );
  }
  if (item.viewerReviewState === "COMMENTED") {
    return (
      <Badge size="sm" variant="outline">
        <T>Commented by you</T>
      </Badge>
    );
  }
  return null;
}

function summarizeChecks(checks: ReadonlyArray<CheckRunSummary>) {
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
  let skipped = 0;
  for (const check of checks) {
    const conclusion = (check.conclusion ?? "").toUpperCase();
    const status = check.status.toUpperCase();
    if (conclusion === "CANCELLED" && settledNames.has(check.name)) {
      continue;
    }
    if (status !== "COMPLETED" && conclusion === "") {
      pending += 1;
    } else if (conclusion === "SUCCESS" || conclusion === "NEUTRAL") {
      passed += 1;
    } else if (conclusion === "SKIPPED") {
      skipped += 1;
    } else {
      failed += 1;
    }
  }
  return { passed, failed, pending, skipped, total: passed + failed + pending + skipped };
}

function mergeReadinessFor(item: PrReviewRecord) {
  const checks = summarizeChecks(item.checks);
  const unresolvedCount = viewerUnresolvedCount(item);
  const approvalsCount = item.approvalsCount ?? 0;
  const changesRequestedCount = item.changesRequestedCount ?? 0;
  const ciPassing = checks.failed === 0 && checks.pending === 0 && checks.passed > 0;
  const ready =
    !item.isDraft &&
    ciPassing &&
    unresolvedCount === 0 &&
    approvalsCount > 0 &&
    changesRequestedCount === 0;
  return {
    ready,
    isDraft: Boolean(item.isDraft),
    ciFailed: checks.failed > 0,
    ciPending: checks.failed === 0 && checks.pending > 0,
    unresolvedCount,
    approvalsCount,
    changesRequested: changesRequestedCount > 0,
    needsApproval: approvalsCount === 0 && changesRequestedCount === 0,
  };
}

function normalizePrUrl(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

const DEFAULT_BRANCH_NAMES = new Set(["main", "master", "staging", "develop", "dev"]);

function findOriginThreadForPr(
  item: PrReviewRecord,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  projects: ReadonlyArray<EnvironmentProject>,
): EnvironmentThreadShell | null {
  const targetUrl = normalizePrUrl(item.url);
  const targetBranch = (item.headBranch ?? "").trim();
  const lowerRepo = item.repo.toLowerCase();
  const matchingProjectIds = new Set(
    projects
      .filter(
        (p) =>
          p.id === item.matchedProjectId ||
          p.repositoryIdentity?.displayName?.toLowerCase() === lowerRepo ||
          p.repositoryIdentity?.origin?.displayName?.toLowerCase() === lowerRepo,
      )
      .map((p) => p.id),
  );

  let best: { readonly thread: EnvironmentThreadShell; readonly score: number } | null = null;
  for (const thread of threads) {
    if (thread.deletedAt !== null) continue;
    const linkedUrl = normalizePrUrl(thread.linkedPullRequest?.url);
    const branchPrUrl = normalizePrUrl(thread.branchPullRequest?.url);
    const urlMatch = targetUrl.length > 0 && (linkedUrl === targetUrl || branchPrUrl === targetUrl);
    const branchMatch =
      targetBranch.length > 0 &&
      !DEFAULT_BRANCH_NAMES.has(targetBranch.toLowerCase()) &&
      thread.branch === targetBranch;
    if (!urlMatch && !branchMatch) continue;
    const projectMatch = matchingProjectIds.has(thread.projectId);
    let score = urlMatch ? 100 : 50;
    if (projectMatch) score += 20;
    if (thread.archivedAt === null) score += 10;
    if (
      best === null ||
      score > best.score ||
      (score === best.score && Date.parse(thread.updatedAt) > Date.parse(best.thread.updatedAt))
    ) {
      best = { thread, score };
    }
  }
  return best?.thread ?? null;
}

function MyPrStatusBadges({ item }: { readonly item: PrReviewRecord }) {
  const readiness = mergeReadinessFor(item);
  if (readiness.ready) {
    return (
      <Badge size="sm" variant="success">
        <CheckCircle2Icon />
        <T>Ready to merge</T>
      </Badge>
    );
  }
  return (
    <>
      {readiness.isDraft ? (
        <Badge size="sm" variant="secondary">
          <T>Draft</T>
        </Badge>
      ) : null}
      {readiness.ciFailed ? (
        <Badge size="sm" variant="error">
          <T>CI failing</T>
        </Badge>
      ) : readiness.ciPending ? (
        <Badge size="sm" variant="info">
          <T>CI running</T>
        </Badge>
      ) : null}
      {readiness.changesRequested ? (
        <Badge size="sm" variant="warning">
          <AlertTriangleIcon />
          <T>Changes requested</T>
        </Badge>
      ) : readiness.needsApproval && !readiness.isDraft ? (
        <Badge size="sm" variant="outline">
          <T>Needs approval</T>
        </Badge>
      ) : readiness.approvalsCount > 0 ? (
        <Badge size="sm" variant="success">
          <CheckCircle2Icon />
          <T>
            <Var>{readiness.approvalsCount}</Var> approved
          </T>
        </Badge>
      ) : null}
      {readiness.unresolvedCount > 0 ? (
        <Badge size="sm" variant="warning">
          <MessageSquareWarningIcon />
          <T>
            <Var>{readiness.unresolvedCount}</Var> unresolved
          </T>
        </Badge>
      ) : null}
    </>
  );
}

function TriageBadge({
  item,
  isQueued,
}: {
  readonly item: PrReviewRecord;
  readonly isQueued?: boolean;
}) {
  if (item.status === "running") {
    return (
      <Badge size="sm" variant="info">
        <Spinner />
        <T>Reviewing</T>
      </Badge>
    );
  }
  if (isQueued) {
    return (
      <Badge size="sm" variant="secondary">
        <T>Waiting in queue</T>
      </Badge>
    );
  }
  if (item.status === "approved") {
    return (
      <Badge size="sm" variant="success">
        <CheckCircle2Icon />
        <T>Approved</T>
      </Badge>
    );
  }
  if (item.triageRoute === "human_review") {
    return (
      <Badge size="sm" variant="warning">
        <AlertTriangleIcon />
        <T>Needs your review</T>
      </Badge>
    );
  }
  if (item.triageRoute === "ai_sufficient") {
    return (
      <Badge size="sm" variant="success">
        <BotIcon />
        <T>AI-sufficient</T>
      </Badge>
    );
  }
  if (item.status === "error") {
    return (
      <Badge size="sm" variant="error">
        <T>Error</T>
      </Badge>
    );
  }
  if (item.autoReviewSkipped) {
    return (
      <Badge size="sm" variant="outline">
        <EyeOffIcon />
        <T>Unwatched</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="secondary">
      <T>Not reviewed</T>
    </Badge>
  );
}

function PrQueueRow({
  item,
  isQueued,
  isStarredAuthor,
  showUnread,
  selected,
  onSelect,
}: {
  readonly item: PrReviewRecord;
  readonly isQueued: boolean;
  readonly isStarredAuthor: boolean;
  readonly showUnread: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const unposted = unpostedCommentCount(item);
  const pendingActions = pendingActionCount(item);
  const unresolvedMine = viewerUnresolvedCount(item);
  const unread = showUnread && isPrUnread(item);
  const autoActions = item.autoActions ?? [];
  const wasAutoApproved = autoActions.some((a) => a.kind === "approve");
  const approvalReady =
    item.prState === "OPEN" &&
    !isApprovedByViewer(item) &&
    Boolean(item.draftApproval?.eligible && !item.draftApproval.approvedAt);

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors",
        selected
          ? "border-primary/40 bg-accent/60"
          : "border-transparent hover:border-border/60 hover:bg-accent/30",
        item.triageRoute === "human_review" &&
          !isApprovedByViewer(item) &&
          !isWaitingOnAuthor(item) &&
          !selected &&
          "border-warning/30 bg-warning/5",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-muted-foreground">
          {unread ? (
            <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />
          ) : null}
          <span className="truncate">
            {item.repo} <span className="text-foreground/70">#{item.number}</span>
          </span>
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground">
          {formatRelativeAge(item.createdAt)}
        </span>
      </div>
      <div
        className={cn(
          "line-clamp-2 text-sm leading-snug",
          showUnread && !unread
            ? "font-medium text-foreground/75"
            : "font-semibold text-foreground",
        )}
      >
        {item.title}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {item.authoredByViewer ? (
          <MyPrStatusBadges item={item} />
        ) : (
          <>
            {item.prState === "MERGED" ? (
              <Badge size="sm" variant="secondary">
                <PullRequestGlyph.merged />
                <T>Merged</T>
              </Badge>
            ) : null}
            <ViewerStateBadge item={item} />
            {wasAutoApproved ? (
              <Badge size="sm" variant="info">
                <BotIcon />
                <T>Auto-approved</T>
              </Badge>
            ) : autoActions.length > 0 ? (
              <Badge size="sm" variant="info">
                <BotIcon />
                <T>
                  AI acted (<Var>{autoActions.length}</Var>)
                </T>
              </Badge>
            ) : null}
            {unresolvedMine > 0 ? (
              <Badge size="sm" variant="warning">
                <MessageSquareWarningIcon />
                <T>
                  <Var>{unresolvedMine}</Var> unresolved from you
                </T>
              </Badge>
            ) : null}
            {!isApprovedByViewer(item) ? <TriageBadge item={item} isQueued={isQueued} /> : null}
            {!isApprovedByViewer(item) &&
            item.autoReviewSkipped &&
            item.lastReviewedSha !== null ? (
              <Badge size="sm" variant="outline">
                <EyeOffIcon />
                <T>Unwatched</T>
              </Badge>
            ) : null}
            {unposted > 0 ? (
              <Badge size="sm" variant="error">
                <T>
                  <Var>{unposted}</Var> draft
                </T>
              </Badge>
            ) : null}
            {pendingActions > 0 ? (
              <Badge size="sm" variant="info">
                <T>
                  <Var>{pendingActions}</Var> follow-up
                </T>
              </Badge>
            ) : null}
            {approvalReady ? (
              <Badge size="sm" variant="success">
                <T>Ready to approve</T>
              </Badge>
            ) : null}
          </>
        )}
      </div>
      <div className="flex items-center justify-between text-2xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1 truncate">
          {isStarredAuthor ? (
            <StarIcon className="size-3 shrink-0 fill-warning text-warning" />
          ) : null}
          <span className="truncate">@{item.author}</span>
        </span>
        <span className="shrink-0 font-mono">
          <span className="text-success">+{item.additions}</span>{" "}
          <span className="text-destructive">-{item.deletions}</span>
        </span>
      </div>
    </button>
  );
}

function ReviewActivity({ item }: { readonly item: PrReviewRecord }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState<ReadonlyArray<ReviewActivityEntry>>([]);
  const count = item.activityCount ?? item.activity?.length ?? 0;
  const needsHistory = expanded && count > (item.activity?.length ?? 0) && history.length < count;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the full history only while expanded and when a refresh adds events
  useEffect(() => {
    if (!needsHistory) return;
    let active = true;
    void fetchReviewActivity(item.key).then((result) => {
      if (!active) return;
      if (result.ok) setHistory(result.data);
      else {
        setExpanded(false);
        toastManager.add({ type: "error", title: result.error });
      }
    });
    return () => {
      active = false;
    };
  }, [item.key, needsHistory]);

  const recent = item.activity ?? [];
  const events = [
    ...(item.autoActions ?? []).toReversed(),
    ...(expanded && history.length >= count ? history : recent),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!events.length) return null;
  const total = count + (item.autoActions?.length ?? 0);
  return (
    <section className="rounded-lg border border-border bg-card px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <HistoryIcon className="size-4 text-muted-foreground" />
          {gt`Activity`}
          <span className="text-xs font-normal text-muted-foreground">{total}</span>
        </h3>
        {total > 4 ? (
          <ReviewButton
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            tooltip={
              expanded
                ? gt`Show only the latest four events.`
                : gt`Show all recorded activity for this PR.`
            }
            onClick={() => setExpanded(!expanded)}
          >
            {needsHistory ? <Spinner /> : null}
            {expanded ? gt`Show less` : gt`Show all`}
          </ReviewButton>
        ) : null}
      </div>
      <ol className="mt-1 divide-y divide-border/70">
        {(expanded ? events : events.slice(0, 4)).map((entry) => {
          const url = "url" in entry ? entry.url : undefined;
          const time = new Date(entry.at);
          return (
            <li key={entry.id} className="flex flex-col gap-1.5 py-2 last:pb-0.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Badge
                  size="sm"
                  variant={
                    entry.kind === "error"
                      ? "error"
                      : entry.kind === "approve" || entry.kind === "resolve"
                        ? "success"
                        : entry.kind === "github" || entry.kind === "manual"
                          ? "outline"
                          : "info"
                  }
                >
                  {entry.kind === "github" ? (
                    "GitHub"
                  ) : entry.kind === "manual" ? (
                    gt`You`
                  ) : entry.kind === "review" ? (
                    gt`Review`
                  ) : entry.kind === "follow_up" ? (
                    gt`Follow-up`
                  ) : entry.kind === "error" ? (
                    <T>Error</T>
                  ) : (
                    <T>Auto-act</T>
                  )}
                </Badge>
                <span className="min-w-0 flex-1 basis-36 text-xs font-medium wrap-anywhere">
                  {entry.summary}
                </span>
                <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                  {entry.headSha ? <code>{entry.headSha.slice(0, 8)}</code> : null}
                  <Tooltip>
                    <TooltipTrigger render={<time dateTime={entry.at} />}>
                      {formatRelativeAge(entry.at)}
                    </TooltipTrigger>
                    <TooltipPopup>{time.toLocaleString()}</TooltipPopup>
                  </Tooltip>
                  {url && url.startsWith("https://github.com/") ? (
                    <ReviewButton
                      tooltip={gt`Open this update on GitHub.`}
                      aria-label={gt`Open this update on GitHub.`}
                      size="icon-micro"
                      variant="ghost"
                      render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                    >
                      <ExternalLinkIcon />
                    </ReviewButton>
                  ) : null}
                </span>
              </div>
              {entry.detail ? (
                entry.kind === "github" || entry.kind === "error" ? (
                  <p className="text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                    {entry.detail}
                  </p>
                ) : (
                  <RenderedMarkdown
                    text={entry.detail}
                    className="text-xs wrap-anywhere text-foreground/85"
                  />
                )
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function PrDetailPane({
  item,
  autoActEnabled,
  isRunning,
  isQueued,
  isStarredAuthor,
  showUnreadControl,
  originThread,
  busyAction,
  onBackMobile,
  onToggleStarAuthor,
  onToggleRead,
  onOpenChat,
  onRunReview,
  onCancelReview,
  onToggleWatch,
  onPostComments,
  onApprove,
  onMerge,
  onClose,
  onExecuteThreadAction,
  onResolveViewerThread,
}: {
  readonly item: PrReviewRecord;
  readonly autoActEnabled: boolean;
  readonly isRunning: boolean;
  readonly isQueued: boolean;
  readonly isStarredAuthor: boolean;
  readonly showUnreadControl: boolean;
  readonly originThread: EnvironmentThreadShell | null;
  readonly busyAction: string | null;
  readonly onBackMobile: () => void;
  readonly onToggleStarAuthor: () => void;
  readonly onToggleRead: () => void;
  readonly onOpenChat: () => void;
  readonly onRunReview: () => void;
  readonly onCancelReview: () => void;
  readonly onToggleWatch: () => void;
  readonly onPostComments: (
    commentIds: ReadonlyArray<string>,
    editedBodies: Readonly<Record<string, string>>,
  ) => void;
  readonly onApprove: (body: string) => void;
  readonly onMerge: () => void;
  readonly onClose: () => void;
  readonly onExecuteThreadAction: (actionId: string, replyBody?: string) => void;
  readonly onResolveViewerThread: (threadId: string) => void;
}) {
  const gt = useGT();
  const [deselectedIds, setDeselectedIds] = useState<ReadonlyArray<string>>(() =>
    item.draftComments.filter((c) => c.severity === "nit").map((c) => c.id),
  );
  const [editedComments, setEditedComments] = useState<Readonly<Record<string, string>>>({});
  const [approvalDraftOverride, setApprovalDraftOverride] = useState<string | null>(null);
  const [replyOverrides, setReplyOverrides] = useState<Readonly<Record<string, string>>>({});
  const [showStaleDrafts, setShowStaleDrafts] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);

  const handleCloseClick = () => {
    if (!confirmingClose) {
      setConfirmingClose(true);
      window.setTimeout(() => setConfirmingClose(false), 4000);
      return;
    }
    setConfirmingClose(false);
    onClose();
  };

  const handleCopyPrLink = () => {
    void navigator.clipboard.writeText(item.url).then(
      () => {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1500);
      },
      () => {
        toastManager.add({ type: "error", title: gt`Could not copy PR link.` });
      },
    );
  };

  const reviewEffect = isApprovedByViewer(item)
    ? gt`You already approved this PR. Harbor won’t post feedback or approve it again.`
    : item.authoredByViewer
      ? gt`This review won’t post anything to GitHub.`
      : item.autoReviewSkipped
        ? gt`This PR is unwatched. Review results stay in Harbor.`
        : autoActEnabled
          ? gt`Auto-act may post feedback or approve an eligible PR on your behalf.`
          : gt`Auto-act is off. Review results stay in Harbor.`;

  const unpostedComments = item.draftComments.filter((c) => !c.postedAt);
  const selectedCommentIds = unpostedComments
    .map((c) => c.id)
    .filter((id) => !deselectedIds.includes(id));

  const fallbackApproval = gt`Reviewed ${{ repo: item.repo }}#${{ number: item.number }} at ${{ sha: item.headSha.slice(0, 8) }}. Change looks safe and scoped.`;
  const approvalBody =
    approvalDraftOverride ?? item.draftApproval?.summaryComment ?? fallbackApproval;

  const checksSummary = summarizeChecks(item.checks);
  const myMergeReadiness = item.authoredByViewer ? mergeReadinessFor(item) : null;
  const hasNewCommitsSinceViewer =
    !item.authoredByViewer &&
    Boolean(item.viewerReviewedSha) &&
    item.viewerReviewedSha !== item.headSha;
  const hasNewCommitsSinceReview =
    Boolean(item.lastReviewedSha) && item.lastReviewedSha !== item.headSha;
  const allKnownViewerThreads = [
    ...(item.viewerUnresolvedThreads ?? []),
    ...(item.viewerResolvedThreads ?? []),
  ];
  const viewerThreadById = new Map(allKnownViewerThreads.map((t) => [t.threadId, t]));
  const actionThreadIds = new Set(item.draftThreadActions.map((a) => a.threadId));
  const resolvedThreadsNotInActions = (item.viewerResolvedThreads ?? []).filter(
    (t) => !actionThreadIds.has(t.threadId) && (t.replyCount > 0 || hasNewCommitsSinceViewer),
  );
  const unresolvedThreadsNotInActions = (item.viewerUnresolvedThreads ?? []).filter(
    (t) => item.authoredByViewer || !actionThreadIds.has(t.threadId),
  );
  const showSinceLastReview =
    !item.authoredByViewer &&
    (item.draftThreadActions.length > 0 ||
      resolvedThreadsNotInActions.length > 0 ||
      hasNewCommitsSinceViewer ||
      Boolean(
        !item.activity?.length &&
        item.lastActivityNote &&
        !item.lastActivityNote.startsWith("Reviewed head ") &&
        !item.lastActivityNote.startsWith("Approved PR") &&
        !item.lastActivityNote.startsWith("Auto-posted ") &&
        !item.lastActivityNote.startsWith("Auto-approved "),
      ));

  const toggleCommentSelection = (id: string, checked: boolean) => {
    setDeselectedIds((prev) =>
      checked ? prev.filter((entry) => entry !== id) : prev.includes(id) ? prev : [...prev, id],
    );
  };

  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto [@media(max-height:42rem)]:block">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-[1_1_28rem]">
          <div className="mb-1 flex items-center gap-2">
            <div className="@3xl/reviews:hidden">
              <ReviewButton
                tooltip={gt`Return to the list of PRs.`}
                size="xs"
                variant="ghost"
                onClick={onBackMobile}
              >
                <ArrowLeftIcon />
                <T>Queue</T>
              </ReviewButton>
            </div>
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-medium text-muted-foreground">
              <span className="truncate">
                {item.repo} #{item.number}
              </span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={handleCopyPrLink}
                      aria-label={gt`Copy PR link`}
                      className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
                    />
                  }
                >
                  {copiedUrl ? (
                    <CheckIcon className="size-3.5 text-success" />
                  ) : (
                    <CopyIcon className="size-3.5" />
                  )}
                </TooltipTrigger>
                <TooltipPopup>{copiedUrl ? <T>Copied!</T> : <T>Copy PR link</T>}</TooltipPopup>
              </Tooltip>
              <span className="truncate">· @{item.author}</span>
              {!item.authoredByViewer ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={onToggleStarAuthor}
                        aria-label={
                          isStarredAuthor
                            ? gt`Unstar @${{ author: item.author }}`
                            : gt`Star @${{ author: item.author }}`
                        }
                        className="inline-flex shrink-0 items-center rounded p-0.5 transition-colors hover:bg-accent disabled:opacity-50"
                      />
                    }
                  >
                    <StarIcon
                      className={cn(
                        "size-3.5",
                        isStarredAuthor
                          ? "fill-warning text-warning"
                          : "text-muted-foreground/70 hover:text-foreground",
                      )}
                    />
                  </TooltipTrigger>
                  <TooltipPopup>
                    {isStarredAuthor ? (
                      <T>
                        Unstar @<Var>{item.author}</Var>
                      </T>
                    ) : (
                      <T>
                        Star @<Var>{item.author}</Var> to prioritize their PRs
                      </T>
                    )}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              <span className="shrink-0">· {item.headSha.slice(0, 8)}</span>
            </span>
          </div>
          <h2 className="text-base font-semibold leading-snug wrap-anywhere text-foreground">
            {item.title}
          </h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {item.authoredByViewer ? (
              <MyPrStatusBadges item={item} />
            ) : (
              <>
                {item.prState === "MERGED" ? (
                  <Badge size="sm" variant="secondary">
                    <PullRequestGlyph.merged />
                    <T>Merged</T>
                  </Badge>
                ) : null}
                <ViewerStateBadge item={item} />
                {(item.autoActions ?? []).some((a) => a.kind === "approve") ? (
                  <Badge size="sm" variant="info">
                    <BotIcon />
                    <T>Auto-approved</T>
                  </Badge>
                ) : null}
                {item.prState === "OPEN" ? <TriageBadge item={item} isQueued={isQueued} /> : null}
              </>
            )}
            <Badge size="sm" variant="outline">
              <T>
                +<Var>{item.additions}</Var> / -<Var>{item.deletions}</Var> (
                <Var>{item.changedFiles}</Var> files)
              </T>
            </Badge>
            {checksSummary.total > 0 ? (
              <Badge
                size="sm"
                variant={
                  checksSummary.failed > 0
                    ? "error"
                    : checksSummary.pending > 0
                      ? "info"
                      : "success"
                }
              >
                <T>
                  CI: <Var>{checksSummary.passed}</Var> pass, <Var>{checksSummary.failed}</Var>{" "}
                  fail, <Var>{checksSummary.pending}</Var> pending,{" "}
                  <Var>{checksSummary.skipped}</Var> skipped
                </T>
              </Badge>
            ) : null}
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {showUnreadControl ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busyAction !== null}
                    onClick={onToggleRead}
                    aria-label={isPrUnread(item) ? gt`Mark as read` : gt`Mark as unread`}
                  />
                }
              >
                {isPrUnread(item) ? <MailOpenIcon /> : <MailIcon />}
              </TooltipTrigger>
              <TooltipPopup>
                {isPrUnread(item) ? <T>Mark as read</T> : <T>Mark as unread</T>}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {originThread ? (
            <ReviewButton
              tooltip={
                <>
                  {gt`Open the Harbor chat linked to this PR.`}
                  <p>{originThread.title}</p>
                </>
              }
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              onClick={onOpenChat}
            >
              <MessageSquareIcon />
              <T>Open PR thread</T>
            </ReviewButton>
          ) : (
            <ReviewButton
              tooltip={
                item.harborThreadId || item.claudeSessionId
                  ? gt`Open the existing review chat without running another review.`
                  : gt`Start a new chat with the PR link.`
              }
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              onClick={onOpenChat}
            >
              <MessageSquareIcon />
              {item.harborThreadId || item.claudeSessionId ? (
                <T>Continue review</T>
              ) : (
                <T>New chat</T>
              )}
            </ReviewButton>
          )}
          <ReviewButton
            tooltip={gt`Open this PR on GitHub in a new tab.`}
            size="xs"
            variant="outline"
            render={<a href={item.url} target="_blank" rel="noreferrer noopener" />}
          >
            <ExternalLinkIcon />
            <T>GitHub</T>
          </ReviewButton>
          {item.authoredByViewer && item.prState === "OPEN" ? (
            <>
              <ReviewButton
                tooltip={gt`Merge this PR on GitHub using the repository’s merge settings.`}
                size="xs"
                variant={myMergeReadiness?.ready ? "default" : "outline"}
                disabled={busyAction !== null || item.isDraft === true}
                onClick={onMerge}
              >
                <PullRequestGlyph.merged />
                <T>Merge</T>
              </ReviewButton>
              <ReviewButton
                tooltip={
                  confirmingClose
                    ? gt`Close this PR on GitHub without merging.`
                    : gt`Ask for confirmation before closing this PR without merging.`
                }
                size="xs"
                variant={confirmingClose ? "destructive" : "outline"}
                disabled={busyAction !== null}
                onClick={handleCloseClick}
              >
                <PullRequestGlyph.closed />
                {confirmingClose ? <T>Confirm close</T> : <T>Close</T>}
              </ReviewButton>
            </>
          ) : null}
          {!item.authoredByViewer && !isApprovedByViewer(item) && item.prState === "OPEN" ? (
            <ReviewButton
              tooltip={gt`Approve this PR on GitHub now. This does not post draft comments.`}
              size="xs"
              variant={item.draftApproval?.eligible ? "default" : "outline"}
              disabled={busyAction !== null}
              onClick={() =>
                onApprove(approvalDraftOverride ?? item.draftApproval?.summaryComment ?? "")
              }
            >
              <CheckCircle2Icon />
              <T>Approve</T>
            </ReviewButton>
          ) : null}
          {!item.authoredByViewer && !isApprovedByViewer(item) && item.prState === "OPEN" ? (
            <ReviewButton
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              onClick={onToggleWatch}
              tooltip={
                item.autoReviewSkipped
                  ? gt`Include this PR in automatic reviews and follow-ups when Watch is on.`
                  : gt`Stop automatic reviews and follow-ups for this PR. Cancel any review in progress.`
              }
            >
              {item.autoReviewSkipped ? <EyeOffIcon /> : <EyeIcon />}
              {item.autoReviewSkipped ? <T>Unwatched</T> : <T>Watching</T>}
            </ReviewButton>
          ) : null}
          {item.prState === "OPEN" ? (
            isRunning || isQueued ? (
              <ReviewButton
                tooltip={gt`Cancel this review and stop watching this PR.`}
                size="xs"
                variant="destructive"
                disabled={busyAction !== null}
                onClick={onCancelReview}
              >
                <SquareIcon />
                <T>Stop review</T>
              </ReviewButton>
            ) : (
              <ReviewButton
                tooltip={
                  <>
                    <p>
                      {item.lastReviewedSha
                        ? gt`Review the entire PR again, resuming the previous chat when possible. Replace the report, draft comments and classification.`
                        : gt`Review the entire PR, check existing comments and CI, and decide whether it needs your review.`}
                    </p>
                    <p className="mt-1 font-medium">{reviewEffect}</p>
                  </>
                }
                size="xs"
                variant="default"
                disabled={busyAction !== null}
                onClick={onRunReview}
              >
                <PlayIcon />
                {item.lastReviewedSha ? <T>Re-run review</T> : <T>Code Review</T>}
              </ReviewButton>
            )
          ) : null}
        </div>
      </div>

      <ScrollArea className="h-auto min-h-0 flex-1">
        <div className="mx-auto flex max-w-4xl flex-col gap-4 p-4">
          {item.triageRoute !== "pending" ? (
            <div
              className={cn(
                "rounded-lg border p-3.5",
                item.triageRoute === "human_review"
                  ? "border-warning/40 bg-warning/8"
                  : "border-success/40 bg-success/8",
              )}
            >
              <div className="mb-1 flex flex-wrap items-center gap-2 text-sm font-semibold">
                {item.triageRoute === "human_review" ? (
                  <>
                    <AlertTriangleIcon className="size-4 text-warning-foreground" />
                    <span>
                      <T>Needs your human review</T>
                    </span>
                  </>
                ) : (
                  <>
                    <ShieldCheckIcon className="size-4 text-success-foreground" />
                    <span>
                      <T>AI review sufficient</T>
                    </span>
                  </>
                )}
                {hasNewCommitsSinceReview && item.lastReviewedSha ? (
                  <Badge size="sm" variant="secondary">
                    <T>
                      From commit <Var>{item.lastReviewedSha.slice(0, 8)}</Var>
                    </T>
                  </Badge>
                ) : null}
              </div>
              <div className="mt-1.5 text-xs font-medium text-muted-foreground">{gt`Why this classification?`}</div>
              {item.triageReason.trim() ? (
                <RenderedMarkdown text={item.triageReason} className="text-foreground/90" />
              ) : (
                <p className="text-sm">{gt`No reason was saved for this classification.`}</p>
              )}
            </div>
          ) : null}

          <ReviewActivity item={item} />

          {showSinceLastReview ? (
            <section className="flex flex-col gap-3 rounded-lg border border-primary/35 bg-card p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    <T>Since your last review</T>
                  </h3>
                  {hasNewCommitsSinceViewer && item.viewerReviewedSha ? (
                    <Badge size="sm" variant="info">
                      {item.viewerReviewedSha.slice(0, 8)} → {item.headSha.slice(0, 8)}
                    </Badge>
                  ) : null}
                </div>
                {item.lastCheckedAt ? (
                  <span className="text-xs text-muted-foreground">
                    <T>
                      Checked <Var>{formatRelativeAge(item.lastCheckedAt)}</Var> ago
                    </T>
                  </span>
                ) : null}
              </div>

              {!item.activity?.length && item.lastActivityNote ? (
                <RenderedMarkdown text={item.lastActivityNote} className="text-foreground" />
              ) : hasNewCommitsSinceViewer ? (
                <p className="text-sm text-muted-foreground">
                  <T>
                    New commits were pushed since your last review. Click Refresh to verify how your
                    comments were addressed.
                  </T>
                </p>
              ) : null}

              {item.draftThreadActions.length > 0 ? (
                <div className="flex flex-col gap-2.5">
                  {item.draftThreadActions.map((action) => {
                    const executed = Boolean(action.executedAt);
                    const replyText = replyOverrides[action.id] ?? action.draftReply ?? "";
                    const matchedThread = viewerThreadById.get(action.threadId);
                    const originalComment =
                      action.myCommentBody ?? matchedThread?.myCommentBody ?? null;
                    const threadUrl = action.threadUrl ?? matchedThread?.url ?? null;
                    const isResolvedOnGithub =
                      action.isResolved ??
                      item.viewerResolvedThreads?.some((t) => t.threadId === action.threadId) ??
                      false;
                    return (
                      <div
                        key={action.id}
                        className="flex flex-col gap-2 rounded-md border border-border/80 bg-background/70 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <code className="text-xs text-muted-foreground">
                              {action.path}
                              {action.line !== null ? `:${action.line}` : ""}
                            </code>
                            {isResolvedOnGithub ? (
                              <Badge size="sm" variant="secondary">
                                <T>Resolved on GitHub</T>
                              </Badge>
                            ) : (
                              <Badge size="sm" variant="warning">
                                <T>Unresolved</T>
                              </Badge>
                            )}
                            <Badge
                              size="sm"
                              variant={
                                action.proposedAction === "resolve"
                                  ? "success"
                                  : action.proposedAction === "unresolve"
                                    ? "error"
                                    : "info"
                              }
                            >
                              <T>
                                Suggested: <Var>{action.proposedAction}</Var>
                              </T>
                            </Badge>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {threadUrl ? (
                              <ReviewButton
                                tooltip={gt`Open this discussion on GitHub in a new tab.`}
                                size="xs"
                                variant="outline"
                                render={
                                  <a href={threadUrl} target="_blank" rel="noreferrer noopener" />
                                }
                              >
                                <ExternalLinkIcon />
                                <T>Open</T>
                              </ReviewButton>
                            ) : null}
                            {executed ? (
                              <Badge size="sm" variant="success">
                                <T>Applied</T>
                              </Badge>
                            ) : (
                              <ReviewButton
                                tooltip={
                                  <>
                                    {action.proposedAction === "reply" || replyText.trim() ? (
                                      <p>{gt`Post your reply to this discussion on GitHub.`}</p>
                                    ) : null}
                                    {action.proposedAction === "resolve"
                                      ? gt`Mark this discussion as resolved on GitHub.`
                                      : action.proposedAction === "unresolve"
                                        ? gt`Reopen this discussion on GitHub.`
                                        : null}
                                  </>
                                }
                                size="xs"
                                variant="default"
                                disabled={busyAction !== null}
                                onClick={() => onExecuteThreadAction(action.id, replyText)}
                              >
                                <T>
                                  Apply <Var>{action.proposedAction}</Var>
                                </T>
                              </ReviewButton>
                            )}
                          </div>
                        </div>

                        {originalComment ? (
                          <div className="flex flex-col gap-1 rounded border-l-2 border-muted-foreground/40 bg-muted/35 px-2.5 py-1.5 text-xs text-muted-foreground">
                            <span className="font-semibold text-foreground">
                              <T>Your comment</T>
                            </span>
                            <RenderedMarkdown
                              text={originalComment}
                              className="line-clamp-4 text-xs text-muted-foreground"
                            />
                          </div>
                        ) : null}

                        {action.authorReplyPreview ? (
                          <div className="flex flex-col gap-1 rounded border-l-2 border-primary/50 bg-accent/40 px-2.5 py-1.5 text-xs text-foreground">
                            <span className="font-semibold">
                              <T>
                                @<Var>{action.authorLogin}</Var> replied
                              </T>
                            </span>
                            <RenderedMarkdown
                              text={action.authorReplyPreview}
                              className="text-xs text-foreground"
                            />
                          </div>
                        ) : null}

                        <div className="flex flex-col gap-1">
                          <span className="text-xs font-semibold text-foreground">
                            <T>AI check</T>
                          </span>
                          <RenderedMarkdown text={action.reason} className="text-foreground/90" />
                        </div>

                        {!executed && (action.draftReply || action.proposedAction !== "resolve") ? (
                          <EditableMarkdownDraft
                            label={<T>Draft reply (sent on Apply)</T>}
                            rows={3}
                            placeholder={gt`Optional follow-up reply`}
                            value={replyText}
                            onChange={(next) =>
                              setReplyOverrides((prev) => ({
                                ...prev,
                                [action.id]: next,
                              }))
                            }
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {resolvedThreadsNotInActions.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {resolvedThreadsNotInActions.map((thread) => (
                    <div
                      key={thread.threadId}
                      className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/60 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="text-xs text-muted-foreground">
                            {thread.path}
                            {thread.line !== null ? `:${thread.line}` : ""}
                          </code>
                          <Badge size="sm" variant="success">
                            <CheckCircle2Icon />
                            <T>Resolved</T>
                          </Badge>
                        </div>
                        {thread.url ? (
                          <ReviewButton
                            tooltip={gt`Open this discussion on GitHub in a new tab.`}
                            size="xs"
                            variant="outline"
                            render={
                              <a href={thread.url} target="_blank" rel="noreferrer noopener" />
                            }
                          >
                            <ExternalLinkIcon />
                            <T>Open</T>
                          </ReviewButton>
                        ) : null}
                      </div>
                      <div className="flex flex-col gap-1 rounded border-l-2 border-muted-foreground/40 bg-muted/35 px-2.5 py-1.5 text-xs text-muted-foreground">
                        <span className="font-semibold text-foreground">
                          <T>Your comment</T>
                        </span>
                        <RenderedMarkdown
                          text={thread.myCommentBody}
                          className="line-clamp-4 text-xs text-muted-foreground"
                        />
                      </div>
                      {thread.latestReplyBody ? (
                        <div className="flex flex-col gap-1 rounded border-l-2 border-primary/50 bg-accent/40 px-2.5 py-1.5 text-xs text-foreground">
                          <span className="font-semibold">
                            <T>
                              @<Var>{thread.latestReplyAuthor ?? item.author}</Var> replied
                            </T>
                          </span>
                          <RenderedMarkdown
                            text={thread.latestReplyBody}
                            className="text-xs text-foreground"
                          />
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          {unresolvedThreadsNotInActions.length > 0 ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-warning/40 bg-card p-3.5">
              <div>
                <h3 className="text-sm font-semibold">
                  {item.authoredByViewer ? (
                    <T>
                      Unresolved review comments (<Var>{unresolvedThreadsNotInActions.length}</Var>)
                    </T>
                  ) : (
                    <T>
                      Your unresolved comments (<Var>{unresolvedThreadsNotInActions.length}</Var>)
                    </T>
                  )}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {item.authoredByViewer ? (
                    <T>Open review threads on your pull request.</T>
                  ) : (
                    <T>Live from GitHub, including reviews you started outside Harbor Code.</T>
                  )}
                </p>
              </div>
              <div className="flex flex-col gap-2.5">
                {unresolvedThreadsNotInActions.map((thread) => (
                  <div
                    key={thread.threadId}
                    className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/60 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="text-xs text-muted-foreground">
                          {thread.path}
                          {thread.line !== null ? `:${thread.line}` : ""}
                        </code>
                        {thread.isOutdated ? (
                          <Badge size="sm" variant="secondary">
                            <T>Outdated</T>
                          </Badge>
                        ) : null}
                        {thread.replyCount > 0 ? (
                          <Badge size="sm" variant="info">
                            {thread.replyCount === 1 ? (
                              <T>1 reply</T>
                            ) : (
                              <T>
                                <Var>{thread.replyCount}</Var> replies
                              </T>
                            )}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {thread.url ? (
                          <ReviewButton
                            tooltip={gt`Open this discussion on GitHub in a new tab.`}
                            size="xs"
                            variant="outline"
                            render={
                              <a href={thread.url} target="_blank" rel="noreferrer noopener" />
                            }
                          >
                            <ExternalLinkIcon />
                            <T>Open</T>
                          </ReviewButton>
                        ) : null}
                        <ReviewButton
                          tooltip={gt`Mark this discussion as resolved on GitHub.`}
                          size="xs"
                          variant="default"
                          disabled={busyAction !== null}
                          onClick={() => onResolveViewerThread(thread.threadId)}
                        >
                          <CheckCircle2Icon />
                          <T>Resolve</T>
                        </ReviewButton>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1">
                      {item.authoredByViewer && thread.commentAuthor ? (
                        <span className="text-xs font-semibold text-foreground">
                          @{thread.commentAuthor}
                        </span>
                      ) : null}
                      <RenderedMarkdown text={thread.myCommentBody} className="text-foreground" />
                    </div>
                    {thread.latestReplyBody ? (
                      <div className="flex flex-col gap-1 rounded border-l-2 border-primary/50 bg-accent/40 px-2.5 py-1.5 text-xs text-foreground">
                        <span className="font-semibold">@{thread.latestReplyAuthor}</span>
                        <RenderedMarkdown
                          text={thread.latestReplyBody}
                          className="text-xs text-foreground"
                        />
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {item.error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm wrap-anywhere text-destructive-foreground">
              <strong>
                <T>Last run error:</T>
              </strong>{" "}
              {item.error}
            </div>
          ) : null}

          {item.draftComments.length > 0 ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">
                      <T>Draft comments</T>
                    </h3>
                    {hasNewCommitsSinceReview && item.lastReviewedSha ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          From older commit <Var>{item.lastReviewedSha.slice(0, 8)}</Var>
                        </T>
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {hasNewCommitsSinceReview ? (
                    <ReviewButton
                      tooltip={
                        showStaleDrafts
                          ? gt`Hide draft comments from an older commit.`
                          : gt`Show draft comments from an older commit.`
                      }
                      size="xs"
                      variant="outline"
                      onClick={() => setShowStaleDrafts((prev) => !prev)}
                    >
                      {showStaleDrafts ? (
                        <T>Hide drafts</T>
                      ) : (
                        <T>
                          Show <Var>{item.draftComments.length}</Var> drafts
                        </T>
                      )}
                    </ReviewButton>
                  ) : null}
                  {unpostedComments.length > 0 && (!hasNewCommitsSinceReview || showStaleDrafts) ? (
                    <ReviewButton
                      tooltip={gt`Post the selected inline comments to GitHub without approving the PR.`}
                      size="xs"
                      variant="default"
                      disabled={busyAction !== null || selectedCommentIds.length === 0}
                      onClick={() => onPostComments(selectedCommentIds, editedComments)}
                    >
                      <SendIcon />
                      <T>
                        Post <Var>{selectedCommentIds.length}</Var> to GitHub
                      </T>
                    </ReviewButton>
                  ) : null}
                </div>
              </div>

              {!hasNewCommitsSinceReview || showStaleDrafts ? (
                <div className="flex flex-col gap-2.5">
                  {item.draftComments.map((comment) => {
                    const isPosted = Boolean(comment.postedAt);
                    const isChecked = !deselectedIds.includes(comment.id);
                    const value = editedComments[comment.id] ?? comment.body;
                    return (
                      <div
                        key={comment.id}
                        className="flex flex-col gap-2 rounded-md border border-border/70 bg-background/60 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {!isPosted ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Checkbox
                                      aria-label={gt`Include this comment when posting to GitHub.`}
                                      checked={isChecked}
                                      onCheckedChange={(checked) =>
                                        toggleCommentSelection(comment.id, Boolean(checked))
                                      }
                                    />
                                  }
                                />
                                <TooltipPopup>{gt`Include this comment when posting to GitHub.`}</TooltipPopup>
                              </Tooltip>
                            ) : null}
                            <Badge
                              size="sm"
                              variant={
                                comment.severity === "critical"
                                  ? "error"
                                  : comment.severity === "medium"
                                    ? "warning"
                                    : "secondary"
                              }
                            >
                              {comment.severity}
                            </Badge>
                            <Badge size="sm" variant="outline">
                              {comment.confidence}
                            </Badge>
                            <code className="text-xs text-muted-foreground">
                              {comment.path}:{comment.line}
                            </code>
                          </div>
                          {isPosted ? (
                            <Badge size="sm" variant="success">
                              <T>Posted</T>
                            </Badge>
                          ) : null}
                        </div>
                        {isPosted ? (
                          <RenderedMarkdown text={comment.body} className="text-foreground/90" />
                        ) : (
                          <EditableMarkdownDraft
                            rows={3}
                            value={value}
                            onChange={(next) =>
                              setEditedComments((prev) => ({
                                ...prev,
                                [comment.id]: next,
                              }))
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}

          {item.draftApproval ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold">
                    <T>Draft approval</T>
                  </h3>
                  <Badge size="sm" variant={item.draftApproval.eligible ? "success" : "secondary"}>
                    {item.draftApproval.approvedAt ? (
                      <T>Approved</T>
                    ) : item.draftApproval.eligible ? (
                      <T>Ready to approve</T>
                    ) : (
                      <T>Waiting</T>
                    )}
                  </Badge>
                </div>
                {!item.draftApproval.approvedAt ? (
                  <ReviewButton
                    tooltip={gt`Approve this PR on GitHub now. This does not post draft comments.`}
                    size="xs"
                    variant={item.draftApproval.eligible ? "default" : "outline"}
                    disabled={busyAction !== null || approvalBody.trim().length === 0}
                    onClick={() => onApprove(approvalBody)}
                  >
                    <CheckCircle2Icon />
                    <T>Approve on GitHub</T>
                  </ReviewButton>
                ) : null}
              </div>
              <RenderedMarkdown
                text={item.draftApproval.reason}
                className="text-xs text-muted-foreground"
              />
              {item.draftApproval.ciNotes ? (
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-muted-foreground">
                    <T>CI check</T>
                  </span>
                  <RenderedMarkdown
                    text={item.draftApproval.ciNotes}
                    className="text-xs text-muted-foreground"
                  />
                </div>
              ) : null}
              {!item.draftApproval.approvedAt ? (
                <EditableMarkdownDraft
                  label={<T>Approval comment</T>}
                  rows={3}
                  value={approvalBody}
                  onChange={setApprovalDraftOverride}
                />
              ) : null}
            </section>
          ) : null}

          <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold">
                  <T>Review summary</T>
                </h3>
                {item.lastReviewedSha ? (
                  <Badge size="sm" variant="outline">
                    {item.lastReviewedSha.slice(0, 8)}
                  </Badge>
                ) : null}
                {item.lastReviewedSha && item.lastReviewedSha !== item.headSha ? (
                  <Badge size="sm" variant="warning">
                    <T>New commits</T>
                  </Badge>
                ) : null}
              </div>
              {item.lastReviewedAt ? (
                <span className="text-xs text-muted-foreground">
                  <T>
                    <Var>{formatRelativeAge(item.lastReviewedAt)}</Var> ago
                  </T>
                </span>
              ) : null}
            </div>
            {item.reportMarkdown ? (
              <div className="text-sm">
                <ChatMarkdown text={item.reportMarkdown} cwd={undefined} />
              </div>
            ) : item.whySummary || item.howSummary || item.scopeSummary ? (
              <div className="grid gap-2 text-xs">
                {item.whySummary ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="font-semibold text-foreground">
                      <T>Why</T>
                    </span>
                    <RenderedMarkdown
                      text={item.whySummary}
                      className="text-xs text-foreground/90"
                    />
                  </div>
                ) : null}
                {item.howSummary ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="font-semibold text-foreground">
                      <T>How</T>
                    </span>
                    <RenderedMarkdown
                      text={item.howSummary}
                      className="text-xs text-foreground/90"
                    />
                  </div>
                ) : null}
                {item.scopeSummary ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="font-semibold text-foreground">
                      <T>Scope</T>
                    </span>
                    <RenderedMarkdown
                      text={item.scopeSummary}
                      className="text-xs text-foreground/90"
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {item.status === "running" ? (
                  <T>Running /code-review-xu...</T>
                ) : (
                  <T>Not reviewed yet.</T>
                )}
              </p>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}

function HarborCalmIllustration() {
  return (
    <svg viewBox="0 0 240 132" fill="none" aria-hidden="true" className="h-32 w-60 select-none">
      <circle
        cx="176"
        cy="34"
        r="18"
        className="fill-warning/15 stroke-warning/50"
        strokeWidth="1.5"
      />
      <path
        d="M54 34c3-4 8-4 11 0 3-4 8-4 11 0"
        className="stroke-muted-foreground/40"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M196 54c2.5-3 6.5-3 9 0 2.5-3 6.5-3 9 0"
        className="stroke-muted-foreground/30"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M96 86V36l36 42H96Z"
        className="fill-primary/15 stroke-primary"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M92 86V47L66 80h26Z"
        className="fill-primary/8 stroke-primary/65"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M96 36l12-4-12-4"
        className="fill-success/30 stroke-success"
        strokeWidth="1.4"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <path
        d="M56 88h92l-10 14H66l-10-14Z"
        className="fill-card stroke-foreground/75"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M22 104c14 0 14-6 28-6s14 6 28 6 14-6 28-6 14 6 28 6 14-6 28-6 14 6 28 6 14-6 28-6"
        className="stroke-primary/45"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d="M42 116c12 0 12-4 24-4s12 4 24 4 12-4 24-4 12 4 24 4 12-4 24-4 12 4 24 4"
        className="stroke-muted-foreground/25"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function EmptyReviewCanvas({
  filter,
  authorFilter,
  totalDashboardItems,
  waitingCount,
  approvedCount,
  autoApprovedCount,
  myCount,
  myReadyCount,
  watchEnabled,
  autoActEnabled,
  syncing,
  onSelectFilter,
  onClearAuthor,
  onRefresh,
}: {
  readonly filter: DashboardFilter;
  readonly authorFilter: string;
  readonly totalDashboardItems: number;
  readonly waitingCount: number;
  readonly approvedCount: number;
  readonly autoApprovedCount: number;
  readonly myCount: number;
  readonly myReadyCount: number;
  readonly watchEnabled: boolean;
  readonly autoActEnabled: boolean;
  readonly syncing: boolean;
  readonly onSelectFilter: (next: DashboardFilter) => void;
  readonly onClearAuthor: () => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const isInitialEmpty = totalDashboardItems === 0;
  const isFilteredByAuthor = authorFilter !== "all" && filter !== "mine";

  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div className="flex max-w-md flex-col items-center text-center">
        <HarborCalmIllustration />
        <h2 className="mt-3 text-base font-semibold tracking-tight text-foreground">
          {isInitialEmpty ? (
            <T>Harbor is quiet</T>
          ) : isFilteredByAuthor ? (
            <T>
              All caught up with @<Var>{authorFilter}</Var>
            </T>
          ) : filter === "review" ? (
            <T>Calm seas, inbox zero</T>
          ) : filter === "waiting" ? (
            <T>Nobody owes you a reply</T>
          ) : filter === "approved" ? (
            <T>No approved PRs yet</T>
          ) : (
            <T>All clear on your side</T>
          )}
        </h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {isInitialEmpty ? (
            <T>Refresh to pull open PRs requesting your review and your own PRs.</T>
          ) : isFilteredByAuthor ? (
            <T>
              No PRs in this tab for @<Var>{authorFilter}</Var>.
            </T>
          ) : filter === "review" ? (
            <T>Every review is handled. Go ship something fun, or grab a coffee.</T>
          ) : filter === "waiting" ? (
            <T>All of your comment threads have either been answered or resolved.</T>
          ) : filter === "approved" ? (
            <T>PRs you or Auto-act approve will stay here for 30 days so you can audit them.</T>
          ) : (
            <T>You have no open pull requests right now.</T>
          )}
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {isInitialEmpty ? (
            <ReviewButton
              tooltip={gt`Sync PRs, comments, approvals and checks from GitHub. With Watch on, this can start reviews and follow-ups.`}
              size="sm"
              variant="default"
              disabled={syncing}
              onClick={onRefresh}
            >
              {syncing ? <Spinner /> : <RefreshCwIcon />}
              <T>Refresh from GitHub</T>
            </ReviewButton>
          ) : null}
          {isFilteredByAuthor ? (
            <ReviewButton
              tooltip={gt`Clear the author filter.`}
              size="xs"
              variant="outline"
              onClick={onClearAuthor}
            >
              <T>Show all authors</T>
            </ReviewButton>
          ) : null}
          {filter !== "mine" && myReadyCount > 0 ? (
            <ReviewButton
              tooltip={gt`Show your open PRs and their merge status.`}
              size="xs"
              variant="default"
              onClick={() => onSelectFilter("mine")}
            >
              <PullRequestGlyph.merged />
              <T>
                <Var>{myReadyCount}</Var> of your PRs ready to merge
              </T>
            </ReviewButton>
          ) : null}
          {filter !== "waiting" && waitingCount > 0 ? (
            <ReviewButton
              tooltip={gt`Show PRs waiting for the author to reply or make changes.`}
              size="xs"
              variant="outline"
              onClick={() => onSelectFilter("waiting")}
            >
              <T>
                <Var>{waitingCount}</Var> waiting on author
              </T>
            </ReviewButton>
          ) : null}
          {filter !== "approved" && approvedCount > 0 ? (
            <ReviewButton
              tooltip={gt`Show PRs approved by you or by Harbor on your behalf.`}
              size="xs"
              variant="outline"
              onClick={() => onSelectFilter("approved")}
            >
              <CheckCircle2Icon />
              {autoApprovedCount > 0 ? (
                <T>
                  <Var>{approvedCount}</Var> approved (<Var>{autoApprovedCount}</Var> auto)
                </T>
              ) : (
                <T>
                  <Var>{approvedCount}</Var> approved
                </T>
              )}
            </ReviewButton>
          ) : null}
          {filter !== "mine" && myReadyCount === 0 && myCount > 0 ? (
            <ReviewButton
              tooltip={gt`Show your open PRs and their merge status.`}
              size="xs"
              variant="outline"
              onClick={() => onSelectFilter("mine")}
            >
              <T>
                <Var>{myCount}</Var> my PRs
              </T>
            </ReviewButton>
          ) : null}
        </div>

        {!isInitialEmpty && watchEnabled ? (
          <p className="mt-5 text-xs text-muted-foreground/80">
            {autoActEnabled ? (
              <T>Watch &amp; Auto-act are on. Harbor is keeping an eye on your queue.</T>
            ) : (
              <T>Watch is on. Harbor will review new PRs as they arrive.</T>
            )}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function ReviewDashboardPage() {
  const gt = useGT();
  const router = useRouter();
  const newThread = useNewThreadHandler();
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [snapshot, setSnapshot] = useState<ReviewDashboardSnapshot | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [filter, setFilter] = useState<DashboardFilter>("review");
  const [authorFilter, setAuthorFilter] = useState<string>("all");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server review dashboard while mounted and refreshes stale GitHub data on tab open
  useEffect(() => {
    let active = true;
    const poll = async (allowAutoRefresh: boolean) => {
      const res = await fetchReviewDashboard();
      if (!active || !res.ok) return;
      setSnapshot(res.data);
      if (allowAutoRefresh && !res.data.syncing) {
        const ageMs = res.data.lastSyncedAt
          ? Date.now() - Date.parse(res.data.lastSyncedAt)
          : Number.POSITIVE_INFINITY;
        if (!Number.isFinite(ageMs) || ageMs > 2 * 60_000) {
          const refreshed = await syncReviewDashboard();
          if (active && refreshed.ok) {
            setSnapshot(refreshed.data);
          }
        }
      }
    };
    void poll(true);
    const timer = window.setInterval(() => {
      void poll(false);
    }, 5_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const items = snapshot?.items ?? [];
  const starredAuthors = snapshot?.starredAuthors ?? [];
  const starredAuthorSet = new Set(starredAuthors.map((a) => a.toLowerCase()));
  const isAuthorStarred = (author: string) => starredAuthorSet.has(author.toLowerCase());
  const allOpenItems = items.filter((i) => i.prState === "OPEN");
  const myOpenItems = allOpenItems
    .filter((i) => i.authoredByViewer === true)
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const reviewQueueOpenItems = allOpenItems.filter((i) => i.authoredByViewer !== true);
  const reviewAuditApprovedItems = items.filter(
    (i) =>
      i.authoredByViewer !== true &&
      isApprovedByViewer(i) &&
      (i.prState === "OPEN" || i.prState === "MERGED"),
  );
  const reviewVisibleItems = [
    ...reviewQueueOpenItems,
    ...reviewAuditApprovedItems.filter((i) => i.prState === "MERGED"),
  ];
  const authorCounts = new Map<string, number>();
  for (const item of reviewVisibleItems) {
    authorCounts.set(item.author, (authorCounts.get(item.author) ?? 0) + 1);
  }
  const availableAuthors = Array.from(authorCounts.entries()).toSorted(([a], [b]) => {
    const aStar = isAuthorStarred(a) ? 0 : 1;
    const bStar = isAuthorStarred(b) ? 0 : 1;
    if (aStar !== bStar) return aStar - bStar;
    return a.localeCompare(b);
  });
  const effectiveAuthorFilter =
    authorFilter !== "all" && authorCounts.has(authorFilter) ? authorFilter : "all";
  const openItems =
    effectiveAuthorFilter === "all"
      ? reviewQueueOpenItems
      : reviewQueueOpenItems.filter((i) => i.author === effectiveAuthorFilter);
  const approvedScopeItems =
    effectiveAuthorFilter === "all"
      ? reviewAuditApprovedItems
      : reviewAuditApprovedItems.filter((i) => i.author === effectiveAuthorFilter);
  const reviewPriority = (item: PrReviewRecord) => {
    if (item.triageRoute === "human_review") return 0;
    if (viewerUnresolvedCount(item) > 0) return 1;
    if (item.triageRoute === "ai_sufficient") return 2;
    return 3;
  };
  const byStarredThenNewestCreated = (a: PrReviewRecord, b: PrReviewRecord) => {
    const aStar = isAuthorStarred(a.author) ? 0 : 1;
    const bStar = isAuthorStarred(b.author) ? 0 : 1;
    if (aStar !== bStar) return aStar - bStar;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  };
  const actionableOpenItems = openItems
    .filter((i) => !isApprovedByViewer(i) && !isWaitingOnAuthor(i))
    .toSorted((a, b) => {
      const aStar = isAuthorStarred(a.author) ? 0 : 1;
      const bStar = isAuthorStarred(b.author) ? 0 : 1;
      if (aStar !== bStar) return aStar - bStar;
      const priorityDiff = reviewPriority(a) - reviewPriority(b);
      if (priorityDiff !== 0) return priorityDiff;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
  const waitingOpenItems = openItems.filter(isWaitingOnAuthor).toSorted(byStarredThenNewestCreated);
  const approvedItems = approvedScopeItems.toSorted(byStarredThenNewestCreated);
  const waitingCount = waitingOpenItems.length;
  const approvedCount = approvedItems.length;
  const autoApprovedCount = approvedItems.filter((i) =>
    (i.autoActions ?? []).some((a) => a.kind === "approve"),
  ).length;
  const myCount = myOpenItems.length;
  const myReadyCount = myOpenItems.filter((i) => mergeReadinessFor(i).ready).length;

  const filteredItems =
    filter === "mine"
      ? myOpenItems
      : filter === "approved"
        ? approvedItems
        : filter === "waiting"
          ? waitingOpenItems
          : actionableOpenItems;

  const showUnreadState = filter === "review" || filter === "waiting";

  const setItemReadState = (item: PrReviewRecord, read: boolean) => {
    const nextSignature = read ? computeReadSignature(item) : null;
    if ((item.lastReadSignature ?? null) === nextSignature) return;
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((entry) =>
              entry.key === item.key ? { ...entry, lastReadSignature: nextSignature } : entry,
            ),
          }
        : prev,
    );
    void markPrRead(item.key, nextSignature).then((res) => {
      if (res.ok) setSnapshot(res.data);
    });
  };

  const activeItem = filteredItems.find((i) => i.key === selectedKey) ?? filteredItems[0] ?? null;

  const runAction = async (
    label: string,
    action: () => Promise<Awaited<ReturnType<typeof fetchReviewDashboard>>>,
    successToast?: string,
  ) => {
    setBusyAction(label);
    const res = await action();
    setBusyAction(null);
    if (!res.ok) {
      toastManager.add({ type: "error", title: res.error });
      return;
    }
    setSnapshot(res.data);
    if (successToast) {
      toastManager.add({ type: "success", title: successToast });
    }
  };

  const activeOriginThread = activeItem
    ? findOriginThreadForPr(activeItem, threadShells, projects)
    : null;

  const handleOpenChat = async (
    item: PrReviewRecord,
    originThread: EnvironmentThreadShell | null,
  ) => {
    if (originThread) {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(originThread.environmentId, originThread.id)),
      });
      return;
    }

    const lowerRepo = item.repo.toLowerCase();
    const shortRepo = (item.repo.split("/")[1] ?? item.repo).toLowerCase();
    const primaryProjects = primaryEnvironmentId
      ? projects.filter((p) => p.environmentId === primaryEnvironmentId)
      : projects;
    const candidateProjects = primaryProjects.length > 0 ? primaryProjects : projects;
    const matchedProject =
      candidateProjects.find((p) => p.id === item.matchedProjectId) ??
      candidateProjects.find(
        (p) =>
          p.repositoryIdentity?.displayName?.toLowerCase() === lowerRepo ||
          p.repositoryIdentity?.origin?.displayName?.toLowerCase() === lowerRepo,
      ) ??
      candidateProjects.find((p) => p.title.toLowerCase() === shortRepo) ??
      candidateProjects[0] ??
      null;

    if (item.harborThreadId || item.claudeSessionId) {
      setBusyAction("continue-chat");
      const res = await continuePrReviewSession(item.key);
      setBusyAction(null);
      if (!res.ok) {
        toastManager.add({ type: "error", title: res.error });
        return;
      }
      setSnapshot(res.data.snapshot);
      const envId =
        primaryEnvironmentId ??
        projects.find((p) => p.id === res.data.projectId)?.environmentId ??
        matchedProject?.environmentId ??
        null;
      if (!envId) {
        toastManager.add({ type: "error", title: gt`No active Harbor environment found.` });
        return;
      }
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(envId, ThreadId.make(res.data.threadId))),
      });
      return;
    }

    if (!matchedProject) {
      toastManager.add({
        type: "error",
        title: gt`Add a project in Harbor Code first to start a chat.`,
      });
      return;
    }
    void newThread(scopeProjectRef(matchedProject.environmentId, matchedProject.id), {
      prompt: `${item.url}\n`,
    });
  };

  const activeCount = snapshot?.activeRunKeys.length ?? 0;
  const queuedCount = snapshot?.queuedRunKeys.length ?? 0;
  const totalInFlight = activeCount + queuedCount;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <header className="flex flex-wrap items-center justify-between gap-y-2 border-b border-border py-2.5 pr-4">
        <div
          className={cn(
            "flex flex-wrap items-center gap-2 pl-4",
            COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          )}
        >
          <h1 className="text-sm font-semibold text-foreground">
            <T>Code review</T>
          </h1>
          {activeCount > 0 ? (
            <Badge size="sm" variant="info">
              <Spinner />
              <T>
                <Var>{activeCount}</Var> running
              </T>
            </Badge>
          ) : null}
          {queuedCount > 0 ? (
            <Badge size="sm" variant="outline">
              <T>
                <Var>{queuedCount}</Var> queued
              </T>
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pl-4">
          {totalInFlight > 0 ? (
            <ReviewButton
              tooltip={gt`Stop all active and queued reviews and turn off Watch.`}
              size="xs"
              variant="destructive"
              disabled={busyAction !== null}
              onClick={() => {
                void runAction(
                  "cancel-all",
                  () => cancelPrReview(),
                  gt`Stopped all running and queued reviews.`,
                );
              }}
            >
              <SquareIcon />
              <T>Stop all</T>
            </ReviewButton>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Switch
                    checked={snapshot?.autoRunEnabled ?? false}
                    disabled={busyAction !== null}
                    onCheckedChange={(checked) => {
                      void runAction("settings", () =>
                        updateReviewSettings({ autoRunEnabled: Boolean(checked) }),
                      );
                    }}
                  />
                  <T>Watch</T>
                </label>
              }
            />
            <TooltipPopup>{gt`Automatically review new PRs and check for new commits, replies and CI results. Turning Watch off cancels queued reviews but lets active reviews finish.`}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Switch
                    checked={snapshot?.autoActEnabled ?? false}
                    disabled={busyAction !== null}
                    onCheckedChange={(checked) => {
                      void runAction("settings-auto-act", () =>
                        updateReviewSettings({ autoActEnabled: Boolean(checked) }),
                      );
                    }}
                  />
                  <T>Auto-act</T>
                </label>
              }
            />
            <TooltipPopup>{gt`Let Harbor post comments and status updates, reply to threads, and resolve or reopen them. Only AI-sufficient PRs with passing checks and no blockers can be approved automatically.`}</TooltipPopup>
          </Tooltip>
          <ReviewButton
            tooltip={gt`Sync PRs, comments, approvals and checks from GitHub. With Watch on, this can start reviews and follow-ups.`}
            size="xs"
            variant="default"
            disabled={busyAction !== null || snapshot?.syncing === true}
            onClick={() => {
              void runAction("sync", () => syncReviewDashboard(), gt`Refreshed PRs from GitHub.`);
            }}
          >
            {snapshot?.syncing || busyAction === "sync" ? <Spinner /> : <RefreshCwIcon />}
            <T>Refresh</T>
          </ReviewButton>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ReviewButton
            tooltip={gt`Show PRs that need your attention.`}
            size="xs"
            variant={filter === "review" ? "default" : "ghost"}
            onClick={() => setFilter("review")}
          >
            <T>
              To review (<Var>{actionableOpenItems.length}</Var>)
            </T>
          </ReviewButton>
          <ReviewButton
            tooltip={gt`Show PRs waiting for the author to reply or make changes.`}
            size="xs"
            variant={filter === "waiting" ? "default" : "ghost"}
            onClick={() => setFilter("waiting")}
          >
            <T>
              Waiting (<Var>{waitingCount}</Var>)
            </T>
          </ReviewButton>
          <ReviewButton
            tooltip={gt`Show PRs approved by you or by Harbor on your behalf.`}
            size="xs"
            variant={filter === "approved" ? "default" : "ghost"}
            onClick={() => setFilter("approved")}
          >
            <T>
              Approved (<Var>{approvedCount}</Var>)
            </T>
          </ReviewButton>
          <ReviewButton
            tooltip={gt`Show your open PRs and their merge status.`}
            size="xs"
            variant={filter === "mine" ? "default" : "ghost"}
            onClick={() => setFilter("mine")}
          >
            <T>
              My PRs (<Var>{myCount}</Var>)
            </T>
          </ReviewButton>
          {filter !== "mine" && availableAuthors.length > 1 ? (
            <div className="w-40">
              <Select
                value={effectiveAuthorFilter}
                onValueChange={(value) => setAuthorFilter(value ?? "all")}
              >
                <Tooltip>
                  <TooltipTrigger render={<SelectTrigger size="xs" />}>
                    <SelectValue>
                      {effectiveAuthorFilter === "all" ? (
                        <T>All authors</T>
                      ) : (
                        `@${effectiveAuthorFilter}`
                      )}
                    </SelectValue>
                  </TooltipTrigger>
                  <TooltipPopup>{gt`Show only PRs from the selected author.`}</TooltipPopup>
                </Tooltip>
                <SelectPopup>
                  <SelectItem value="all">
                    <T>All authors</T>
                  </SelectItem>
                  {availableAuthors.map(([author, count]) => (
                    <SelectItem key={author} value={author}>
                      {isAuthorStarred(author)
                        ? `★ @${author} (${count})`
                        : `@${author} (${count})`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="cursor-default text-xs text-muted-foreground">
                {snapshot?.lastSyncedAt ? (
                  <T>
                    Refreshed <Var>{formatRelativeAge(snapshot.lastSyncedAt)}</Var> ago
                  </T>
                ) : (
                  <T>Not refreshed yet</T>
                )}
              </span>
            }
          />
          <TooltipPopup>
            <T>Auto-refresh: 15m wkdays, 2h wkends (5am-10pm PT)</T>
          </TooltipPopup>
        </Tooltip>
      </div>

      {snapshot?.syncError ? (
        <div className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive-foreground">
          <T>
            Sync error: <Var>{snapshot.syncError}</Var>
          </T>
        </div>
      ) : null}

      {snapshot === null ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner />
          <T>Loading queue...</T>
        </div>
      ) : filteredItems.length === 0 ? (
        <EmptyReviewCanvas
          filter={filter}
          authorFilter={effectiveAuthorFilter}
          totalDashboardItems={allOpenItems.length + approvedItems.length}
          waitingCount={waitingCount}
          approvedCount={approvedCount}
          autoApprovedCount={autoApprovedCount}
          myCount={myCount}
          myReadyCount={myReadyCount}
          watchEnabled={snapshot.autoRunEnabled}
          autoActEnabled={snapshot.autoActEnabled}
          syncing={snapshot.syncing || busyAction === "sync"}
          onSelectFilter={setFilter}
          onClearAuthor={() => setAuthorFilter("all")}
          onRefresh={() => {
            void runAction("sync", () => syncReviewDashboard(), gt`Refreshed PRs from GitHub.`);
          }}
        />
      ) : (
        <div className="@container/reviews flex min-h-0 flex-1 overflow-hidden">
          <aside
            className={cn(
              "flex w-full shrink-0 flex-col border-r border-border @3xl/reviews:w-88",
              mobileDetailOpen && activeItem ? "hidden @3xl/reviews:flex" : "flex",
            )}
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-1.5 p-2.5">
                {filteredItems.map((item) => (
                  <PrQueueRow
                    key={item.key}
                    item={item}
                    isQueued={snapshot?.queuedRunKeys.includes(item.key) ?? false}
                    isStarredAuthor={isAuthorStarred(item.author)}
                    showUnread={showUnreadState}
                    selected={activeItem?.key === item.key}
                    onSelect={() => {
                      setSelectedKey(item.key);
                      setMobileDetailOpen(true);
                      if (showUnreadState) {
                        setItemReadState(item, true);
                      }
                    }}
                  />
                ))}
              </div>
            </ScrollArea>
          </aside>

          <main
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col",
              mobileDetailOpen && activeItem ? "flex" : "hidden @3xl/reviews:flex",
            )}
          >
            {activeItem ? (
              <PrDetailPane
                key={activeItem.key}
                item={activeItem}
                autoActEnabled={snapshot?.autoActEnabled ?? false}
                isRunning={
                  activeItem.status === "running" ||
                  (snapshot?.activeRunKeys.includes(activeItem.key) ?? false)
                }
                isQueued={snapshot?.queuedRunKeys.includes(activeItem.key) ?? false}
                isStarredAuthor={isAuthorStarred(activeItem.author)}
                showUnreadControl={showUnreadState}
                originThread={activeOriginThread}
                busyAction={busyAction}
                onBackMobile={() => setMobileDetailOpen(false)}
                onToggleRead={() => {
                  setItemReadState(activeItem, isPrUnread(activeItem));
                }}
                onToggleStarAuthor={() => {
                  const author = activeItem.author;
                  const currentlyStarred = isAuthorStarred(author);
                  const nextStarred = currentlyStarred
                    ? starredAuthors.filter((a) => a.toLowerCase() !== author.toLowerCase())
                    : [...starredAuthors, author];
                  void runAction(
                    "star-author",
                    () => updateReviewSettings({ starredAuthors: nextStarred }),
                    currentlyStarred
                      ? gt`Unstarred @${{ author }}.`
                      : gt`Starred @${{ author }}. Their PRs are now prioritized.`,
                  );
                }}
                onOpenChat={() => {
                  void handleOpenChat(activeItem, activeOriginThread);
                }}
                onRunReview={() => {
                  void runAction(
                    "run",
                    () => triggerPrReview(activeItem.key),
                    gt`Started Code Review on #${{ number: activeItem.number }}.`,
                  );
                }}
                onCancelReview={() => {
                  void runAction(
                    "cancel-one",
                    () => cancelPrReview(activeItem.key),
                    gt`Stopped review and unwatched #${{ number: activeItem.number }}.`,
                  );
                }}
                onToggleWatch={() => {
                  const nextUnwatched = activeItem.autoReviewSkipped !== true;
                  void runAction(
                    "watch",
                    () => setPrSkipAutoReview(activeItem.key, nextUnwatched),
                    nextUnwatched
                      ? gt`Unwatched #${{ number: activeItem.number }}.`
                      : gt`Watching #${{ number: activeItem.number }}.`,
                  );
                }}
                onPostComments={(commentIds, editedBodies) => {
                  void runAction(
                    "post-comments",
                    () =>
                      postPrDraftComments({
                        key: activeItem.key,
                        commentIds,
                        editedBodies,
                      }),
                    gt`Posted ${{ count: commentIds.length }} inline comments to GitHub.`,
                  );
                }}
                onApprove={(body) => {
                  void runAction(
                    "approve",
                    () => approvePrOnGithub({ key: activeItem.key, body }),
                    gt`Approved #${{ number: activeItem.number }} on GitHub.`,
                  );
                }}
                onMerge={() => {
                  void runAction(
                    "merge",
                    () => mergePrOnGithub(activeItem.key),
                    gt`Merged #${{ number: activeItem.number }} on GitHub.`,
                  );
                }}
                onClose={() => {
                  void runAction(
                    "close",
                    () => closePrOnGithub(activeItem.key),
                    gt`Closed #${{ number: activeItem.number }} on GitHub.`,
                  );
                }}
                onExecuteThreadAction={(actionId, replyBody) => {
                  void runAction(
                    "thread-action",
                    () =>
                      executePrThreadAction({
                        key: activeItem.key,
                        actionId,
                        replyBody,
                      }),
                    gt`Applied review thread action on GitHub.`,
                  );
                }}
                onResolveViewerThread={(threadId) => {
                  void runAction(
                    "resolve-viewer-thread",
                    () =>
                      resolvePrViewerThread({
                        key: activeItem.key,
                        threadId,
                      }),
                    gt`Resolved your comment thread on GitHub.`,
                  );
                }}
              />
            ) : null}
          </main>
        </div>
      )}
    </div>
  );
}
