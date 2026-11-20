import { useEffect, useState, type ReactNode } from "react";
import { Markdown, UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { Review, rpcContract } from "../rpc-contract.js";
import {
  postBlocker,
  REVIEW_EVENT_LABELS,
  REVIEW_EVENTS,
  type DraftComment,
  type DraftSummary,
  type ItemStatus,
  type ReviewEvent,
} from "../shared.js";
import {
  errorText,
  firstListedSubPath,
  PANEL_PATH,
  PHASE_LABELS,
  phaseTone,
  relativeTime,
  reviewPhase,
  SETTINGS_SUBPATH,
  useMutation,
  usePending,
  useReview,
  useReviews,
} from "./data.js";

export function StatusPill({ review, className }: { review: Review; className?: string }) {
  const phase = reviewPhase(review);
  return <Pill tone={phaseTone(phase)} label={PHASE_LABELS[phase]} className={className} />;
}

export function Pill({
  tone,
  label,
  className,
}: {
  tone: ReturnType<typeof phaseTone>;
  label: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs",
        tone === "attention" && "border-primary/40 text-foreground",
        tone === "active" && "border-border text-foreground",
        tone === "muted" && "border-border text-muted-foreground",
        tone === "danger" && "border-destructive/50 text-destructive",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          tone === "attention" && "bg-primary",
          tone === "active" && "animate-pulse bg-foreground",
          tone === "muted" && "bg-muted-foreground",
          tone === "danger" && "bg-destructive",
        )}
      />
      {label}
    </span>
  );
}

const STATUS_TEXT: Record<ItemStatus, string> = {
  proposed: "Proposed",
  approved: "Approved",
  removed: "Removed",
  posted: "Posted",
};

function ItemCard({
  label,
  status,
  body,
  edited,
  pending,
  onStatus,
  onSaveBody,
}: {
  label: ReactNode;
  status: ItemStatus;
  body: string;
  edited: boolean;
  pending: boolean;
  onStatus: (status: ItemStatus) => void;
  onSaveBody: (body: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(body);
  // The agent can rewrite an item while it is open; start a new edit from the latest text.
  useEffect(() => {
    if (!editing) setText(body);
  }, [body, editing]);

  if (status === "removed" && !editing) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">
          {label} <span className="ml-1">· removed</span>
        </span>
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => onStatus("proposed")}>
          <Icon name="RotateCcw" className="size-3.5" />
          Restore
        </Button>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border bg-card",
        status === "approved" ? "border-primary/50" : "border-border",
        status === "posted" && "opacity-70",
      )}
    >
      <div className="space-y-1 border-b border-border px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate font-medium">{label}</div>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1",
              status === "approved" ? "text-primary" : "text-muted-foreground",
            )}
          >
            {status === "approved" || status === "posted" ? (
              <Icon name={status === "posted" ? "Send" : "Check"} className="size-3.5" />
            ) : null}
            {STATUS_TEXT[status]}
            {edited ? " · edited" : ""}
          </span>
        </div>
        {status === "posted" || editing ? null : (
          <div className="-ml-2 flex flex-wrap items-center gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={status === "approved"}
              disabled={pending}
              onClick={() => onStatus(status === "approved" ? "proposed" : "approved")}
              aria-label={status === "approved" ? "Undo approval" : "Approve for posting"}
            >
              <Icon name="Check" className="size-3.5" />
              {status === "approved" ? "Approved" : "Approve"}
            </Button>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => setEditing(true)}>
              <Icon name="Pencil" className="size-3.5" />
              Edit
            </Button>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => onStatus("removed")}>
              <Icon name="Trash2" className="size-3.5" />
              Remove
            </Button>
          </div>
        )}
      </div>
      {editing ? (
        <div className="space-y-2 p-3">
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={Math.min(16, Math.max(4, text.split("\n").length + 1))}
            className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label="Comment text"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing(false);
                setText(body);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={pending || text.trim() === ""}
              onClick={() => {
                onSaveBody(text);
                setEditing(false);
              }}
            >
              Save and approve
            </Button>
          </div>
        </div>
      ) : (
        <div className="px-3 py-2 text-sm">
          <Markdown content={body} />
        </div>
      )}
    </div>
  );
}

function commentLabel(comment: DraftComment, onOpenFile?: (path: string) => void): ReactNode {
  const lines = comment.startLine === null ? `L${comment.line}` : `L${comment.startLine}–${comment.line}`;
  const text = (
    <>
      <span className="font-mono">{comment.path}</span>
      <span className="ml-1.5 text-muted-foreground">
        {lines}
        {comment.side === "LEFT" ? " (deleted side)" : ""}
      </span>
    </>
  );
  if (onOpenFile === undefined) return text;
  return (
    <button
      type="button"
      className="max-w-full truncate text-left hover:underline"
      onClick={() => onOpenFile(comment.path)}
      title="Show this file in the diff"
    >
      {text}
    </button>
  );
}

function PostBar({ review, compact }: { review: Review; compact: boolean }) {
  const setEvent = useMutation("review_set_event");
  const post = useMutation("review_post");
  const navigate = useBbNavigate();
  const [confirming, setConfirming] = useState(false);
  const draft = review.draft;
  if (draft === null) return null;
  const blocker = postBlocker(draft, review.event);
  const approvedComments = draft.comments.filter((comment) => comment.status === "approved").length;
  const undecided =
    draft.comments.filter((comment) => comment.status === "proposed").length +
    (draft.summary?.status === "proposed" ? 1 : 0);
  const summaryApproved = draft.summary?.status === "approved";
  const what = [
    summaryApproved ? "the review body" : null,
    approvedComments > 0 ? `${approvedComments} comment${approvedComments === 1 ? "" : "s"}` : null,
  ]
    .filter(Boolean)
    .join(" and ");

  const submit = async () => {
    setConfirming(false);
    try {
      const { url } = await post.mutate({ threadId: review.threadId });
      toast.success("Review posted", { action: { label: "Open", onClick: () => navigate.openUrl(url) } });
    } catch (error) {
      toast.error(`Could not post the review: ${errorText(error)}`);
    }
  };

  return (
    <div className="shrink-0 border-t border-border bg-background">
      <div className={cn("mx-auto flex w-full flex-wrap items-center gap-2 px-4 py-2.5", !compact && "max-w-3xl md:px-5")}>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Post as
          <select
            value={review.event}
            disabled={setEvent.isPending || post.isPending}
            onChange={(event) =>
              void setEvent
                .mutate({ threadId: review.threadId, event: event.target.value as ReviewEvent })
                .catch((error: unknown) => toast.error(errorText(error)))
            }
            className="h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {REVIEW_EVENTS.map((event) => (
              <option key={event} value={event}>
                {REVIEW_EVENT_LABELS[event]}
              </option>
            ))}
          </select>
        </label>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {blocker ?? `Posts ${what || "no comments"}${undecided > 0 ? `; ${undecided} undecided item${undecided === 1 ? "" : "s"} stay${undecided === 1 ? "s" : ""} behind` : ""}`}
        </span>
        {confirming ? (
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void submit()}>
              <Icon name="Send" className="size-3.5" />
              Post to GitHub
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            disabled={blocker !== null || post.isPending}
            onClick={() => setConfirming(true)}
          >
            <Icon name={post.isPending ? "Loader" : "Send"} className={cn("size-3.5", post.isPending && "animate-spin")} />
            {post.isPending ? "Posting…" : "Post review"}
          </Button>
        )}
      </div>
    </div>
  );
}

export function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

function ArchivedNotice({ review, onDeleted }: { review: Review; onDeleted: () => void }) {
  const unarchive = useMutation("review_unarchive");
  const remove = useMutation("review_delete");
  const [confirming, setConfirming] = useState(false);
  const threadDeleted = review.threadState === "deleted";
  const threadId = review.threadId;

  const deleteReview = async () => {
    try {
      await remove.mutate({ threadId });
    } catch (cause) {
      setConfirming(false);
      toast.error(`Could not delete the review: ${errorText(cause)}`);
      return;
    }
    toast.success("Review deleted");
    onDeleted();
  };

  if (confirming) {
    return (
      <Notice
        action={
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" disabled={remove.isPending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" disabled={remove.isPending} onClick={() => void deleteReview()}>
              <Icon name="Trash2" className="size-3.5" />
              Delete permanently
            </Button>
          </div>
        }
      >
        {threadDeleted
          ? "Remove this review from PR Reviews?"
          : "Delete this review and its thread? The conversation can't be recovered."}
      </Notice>
    );
  }

  return (
    <Notice
      action={
        <div className="flex gap-2">
          {threadDeleted ? null : (
            <Button
              variant="outline"
              size="sm"
              disabled={unarchive.isPending}
              onClick={() =>
                void unarchive.mutate({ threadId }).catch((cause: unknown) => toast.error(errorText(cause)))
              }
            >
              Unarchive
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={unarchive.isPending} onClick={() => setConfirming(true)}>
            <Icon name="Trash2" className="size-3.5" />
            Delete
          </Button>
        </div>
      }
    >
      {threadDeleted ? "This review's thread was deleted." : "This review's thread is archived."}
    </Notice>
  );
}

/**
 * One review's proposed body and comments. `variant` "page" is the PR Reviews
 * page; "panel" is the side panel beside the review thread itself.
 */
export function ReviewView({
  threadId,
  variant,
  onOpenFile,
}: {
  threadId: string;
  variant: "page" | "panel";
  onOpenFile?: (path: string) => void;
}) {
  const { data, error, isLoading } = useReview(threadId);
  const update = useMutation("review_update_item");
  const requestDraft = useMutation("review_request_draft");
  const archive = useMutation("review_archive");
  const rpc = useRpc<typeof rpcContract>();
  const reviews = useReviews();
  const pending = usePending();
  const navigate = useBbNavigate();
  const compact = variant === "panel";

  /** On the page, moves on to the next listed item once this review leaves the list. */
  const leaveReview = () => {
    if (compact) return;
    // From the list as it was, without this review: the refreshed list may not have arrived yet.
    const others = (reviews.data?.reviews ?? []).filter((candidate) => candidate.threadId !== threadId);
    const next = firstListedSubPath(others, pending.data?.requests ?? []);
    navigate.toPluginPanel(PANEL_PATH, { subPath: next ?? SETTINGS_SUBPATH, replace: true });
  };

  const archiveReview = async () => {
    try {
      await archive.mutate({ threadId });
    } catch (cause) {
      toast.error(`Could not archive the review: ${errorText(cause)}`);
      return;
    }
    toast.success("Review archived. Its worktree is removed in about five minutes.", {
      duration: 10_000,
      action: {
        label: "Undo",
        // A plain call, since the page has usually moved on to the next review by now.
        onClick: () => void rpc.call("review_unarchive", { threadId }).catch((cause: unknown) => toast.error(errorText(cause))),
      },
    });
    leaveReview();
  };

  const archiveButton = (
    <Button variant="outline" size="sm" disabled={archive.isPending} onClick={() => void archiveReview()}>
      <Icon name="Archive" className="size-3.5" />
      Archive
    </Button>
  );

  if (isLoading) return <div className="p-4 text-sm text-muted-foreground">Loading the review…</div>;
  if (error !== null && data === undefined) {
    return <div className="p-4 text-sm text-destructive">Could not load the review: {error.message}</div>;
  }
  const review = data?.review ?? null;
  if (review === null) {
    return <div className="p-4 text-sm text-muted-foreground">This thread is not a PR review.</div>;
  }
  const draft = review.draft;
  const phase = reviewPhase(review);

  const setItem = (itemId: string, change: { status?: ItemStatus; body?: string }) => {
    update.mutate({ threadId, itemId, ...change }).catch((cause: unknown) => toast.error(errorText(cause)));
  };

  const summary: DraftSummary | null = draft?.summary ?? null;
  const visible = draft?.comments ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("mx-auto w-full space-y-3", compact ? "p-3" : "max-w-3xl px-4 py-4 md:px-5")}>
          <header className="space-y-1.5">
            <div className="flex items-start gap-2">
              <h2 className={cn("min-w-0 flex-1 font-semibold leading-snug", compact ? "text-sm" : "text-base")}>
                {review.title}
              </h2>
              <StatusPill review={review} />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <UrlLink href={review.url} className="font-mono hover:text-foreground hover:underline">
                {review.repo}#{review.number}
              </UrlLink>
              <span>by {review.author}</span>
              <span>started {relativeTime(review.createdAt)}</span>
              {review.headSha ? <span className="font-mono">at {review.headSha.slice(0, 8)}</span> : null}
              <span className="flex-1" />
              {compact ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: threadId })}
                >
                  <Icon name="GitPullRequest" className="size-3.5" />
                  Open in PR Reviews
                </button>
              ) : null}
            </div>
            {/* After a post, Archive moves to the latest post's bar. */}
            {phase !== "archived" && (review.posts.length === 0 || !compact) ? (
              <div className="flex flex-wrap justify-end gap-2">
                {review.posts.length === 0 ? archiveButton : null}
                {compact ? null : (
                  <Button variant="outline" size="sm" onClick={() => navigate.toThread(threadId)}>
                    <Icon name="MessageSquare" className="size-3.5" />
                    Talk it through
                  </Button>
                )}
              </div>
            ) : null}
          </header>

          {phase === "archived" ? <ArchivedNotice review={review} onDeleted={leaveReview} /> : null}

          {review.posts.map((posted, index) => (
            <div
              key={posted.at}
              className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
            >
              <Icon name="Send" className="size-3.5 text-primary" />
              <span className="min-w-0 flex-1">
                Posted as {REVIEW_EVENT_LABELS[posted.event]}
                {posted.summaryIncluded ? " with the body" : ""}
                {posted.commentCount > 0 ? ` and ${posted.commentCount} comment${posted.commentCount === 1 ? "" : "s"}` : ""}{" "}
                {relativeTime(posted.at)}
              </span>
              <UrlLink href={posted.url} className="hover:underline">
                View on GitHub
              </UrlLink>
              {index === review.posts.length - 1 && phase !== "archived" ? archiveButton : null}
            </div>
          ))}

          {draft === null ? (
            phase === "failed" ? (
              <Notice
                action={
                  compact ? null : (
                    <Button variant="outline" size="sm" onClick={() => navigate.toThread(threadId)}>
                      Open thread
                    </Button>
                  )
                }
              >
                {review.headSha === null
                  ? "Setting up the worktree failed; the thread shows why. Archive the thread and the next check starts a fresh review."
                  : "The review thread stopped with an error; the thread shows why."}
              </Notice>
            ) : phase === "no-draft" ? (
              <Notice
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={requestDraft.isPending}
                    onClick={() =>
                      void requestDraft
                        .mutate({ threadId })
                        .then(() => toast.success("Asked the thread to record its draft"))
                        .catch((cause: unknown) => toast.error(errorText(cause)))
                    }
                  >
                    Ask for the draft
                  </Button>
                }
              >
                The review finished without recording a draft here. Open the thread to read it, or ask it to record one.
              </Notice>
            ) : phase === "archived" ? null : (
              <Notice>
                {phase === "preparing"
                  ? "Building the worktree at the PR's head. The review starts once it is ready."
                  : "The review is running. Its proposed body and comments appear here when it records them."}
              </Notice>
            )
          ) : (
            <>
              {draft.suggestedEvent ? (
                <p className="text-xs text-muted-foreground">
                  The reviewer suggests posting as <strong>{REVIEW_EVENT_LABELS[draft.suggestedEvent]}</strong>.
                </p>
              ) : null}
              {summary === null ? (
                <Notice>No review body was proposed.</Notice>
              ) : (
                <ItemCard
                  label="Review body"
                  status={summary.status}
                  body={summary.body}
                  edited={summary.editedByUser}
                  pending={update.isPending}
                  onStatus={(status) => setItem("summary", { status })}
                  onSaveBody={(body) => setItem("summary", { body, status: "approved" })}
                />
              )}
              <div className="flex items-center justify-between pt-2 text-xs font-medium text-muted-foreground">
                <span>
                  {visible.length} inline comment{visible.length === 1 ? "" : "s"}
                </span>
                {visible.some((comment) => comment.status === "proposed") ? (
                  <button
                    type="button"
                    className="hover:text-foreground"
                    disabled={update.isPending}
                    onClick={() => {
                      for (const comment of visible) {
                        if (comment.status === "proposed") setItem(comment.id, { status: "approved" });
                      }
                    }}
                  >
                    Approve all proposed
                  </button>
                ) : null}
              </div>
              {visible.map((comment) => (
                <ItemCard
                  key={comment.id}
                  label={commentLabel(comment, onOpenFile)}
                  status={comment.status}
                  body={comment.body}
                  edited={comment.editedByUser}
                  pending={update.isPending}
                  onStatus={(status) => setItem(comment.id, { status })}
                  onSaveBody={(body) => setItem(comment.id, { body, status: "approved" })}
                />
              ))}
            </>
          )}
        </div>
      </div>
      {draft !== null && phase !== "archived" ? <PostBar review={review} compact={compact} /> : null}
    </div>
  );
}
