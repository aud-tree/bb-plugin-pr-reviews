import { useState } from "react";
import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { PendingRequest, PollReport, Review } from "../rpc-contract.js";
import {
  errorText,
  firstListedReview,
  groupReviews,
  PANEL_PATH,
  PENDING_GROUP_INDEX,
  relativeTime,
  reviewPhase,
  SETTINGS_SUBPATH,
  threadIdFromSubPath,
  useMutation,
  usePending,
  useReviews,
  useStatus,
} from "./data.js";
import { StatusPill } from "./review-view.js";
import { SettingsForm } from "./settings-form.js";

/** Starts a pending request's review thread and opens the review. */
function StartButton({ request }: { request: PendingRequest }) {
  const start = useMutation("pending_start");
  const navigate = useBbNavigate();
  const label = `${request.repo}#${request.number}`;
  const startReview = async () => {
    let threadId: string;
    try {
      ({ threadId } = await start.mutate({ prKey: request.prKey }));
    } catch (cause) {
      toast.error(`Could not start the review of ${label}: ${errorText(cause)}`);
      return;
    }
    toast.success(`Started a review of ${label}`);
    navigate.toPluginPanel(PANEL_PATH, { subPath: threadId });
  };
  return (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0"
      disabled={start.isPending}
      aria-label={`Start a review of ${label}`}
      onClick={() => void startReview()}
    >
      <Icon name={start.isPending ? "Loader" : "Play"} className={cn("size-3.5", start.isPending && "animate-spin")} />
      {start.isPending ? "Starting…" : "Start"}
    </Button>
  );
}

function SidebarPendingGroup({ requests }: { requests: readonly PendingRequest[] }) {
  if (requests.length === 0) return null;
  return (
    <div className="mt-3">
      <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">Pending</div>
      {requests.map((request) => (
        <div key={request.prKey} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-state-hover">
          <UrlLink href={request.url} title="Open on GitHub" className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate">{request.title}</span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="truncate font-mono">
                {request.repo.split("/")[1]}#{request.number}
              </span>
              <span>·</span>
              <span className="truncate">{request.author}</span>
            </span>
          </UrlLink>
          <StartButton request={request} />
        </div>
      ))}
    </div>
  );
}

/** Replaces the thread list while the PR Reviews page is open. */
export function ReviewsSidebar({ subPath }: { subPath: string }) {
  const { data, error } = useReviews();
  const pending = usePending();
  const navigate = useBbNavigate();
  const [showArchived, setShowArchived] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteArchived = useMutation("reviews_delete_archived");
  const selected = threadIdFromSubPath(subPath);
  const reviews = data?.reviews ?? [];
  const requests = pending.data?.requests ?? [];
  const archivedCount = reviews.filter((review) => reviewPhase(review) === "archived").length;
  const groups = groupReviews(reviews, showArchived);

  const renderGroup = (group: { title: string; reviews: Review[] }) => (
    <div key={group.title} className="mt-3">
      <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">{group.title}</div>
      {group.reviews.map((review) => (
        <button
          key={review.threadId}
          type="button"
          onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: review.threadId })}
          className={cn(
            "flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-state-hover",
            selected === review.threadId && "bg-state-active",
          )}
        >
          <span className="truncate">{review.title}</span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate font-mono">
              {review.repo.split("/")[1]}#{review.number}
            </span>
            <span>·</span>
            <span className="truncate">{review.author}</span>
          </span>
        </button>
      ))}
    </div>
  );

  const deleteAllArchived = async () => {
    // From the list as it was: once the deletion lands, the selected review may no longer be in it.
    const selectedWasArchived = reviews.some(
      (review) => review.threadId === selected && reviewPhase(review) === "archived",
    );
    let result: { deleted: number; errors: string[] };
    try {
      result = await deleteArchived.mutate(null);
    } catch (cause) {
      toast.error(`Could not delete the archived reviews: ${errorText(cause)}`);
      return;
    } finally {
      setConfirmingDelete(false);
    }
    if (result.deleted > 0) toast.success(`Deleted ${result.deleted} archived review${result.deleted === 1 ? "" : "s"}`);
    if (result.errors.length > 0) toast.error(result.errors.join("\n"));
    if (selectedWasArchived) {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: firstListedReview(reviews)?.threadId ?? SETTINGS_SUBPATH,
        replace: true,
      });
    }
  };

  return (
    <nav className="flex h-full min-h-0 flex-col text-sm" aria-label="PR reviews">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <button
          type="button"
          onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: SETTINGS_SUBPATH })}
          className={cn(
            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-state-hover",
            selected === null && "bg-state-active",
          )}
        >
          <Icon name="Settings2" className="size-4 text-muted-foreground" />
          Settings
        </button>
        {error !== null && data === undefined ? (
          <p className="px-2 py-2 text-xs text-destructive">{error.message}</p>
        ) : null}
        {groups.filter((group) => group.index < PENDING_GROUP_INDEX).map(renderGroup)}
        <SidebarPendingGroup requests={requests} />
        {groups.filter((group) => group.index >= PENDING_GROUP_INDEX).map(renderGroup)}
        {reviews.length === 0 && requests.length === 0 && data !== undefined ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">No reviews yet.</p>
        ) : null}
      </div>
      {archivedCount > 0 ? (
        <div className="shrink-0 border-t border-border px-2 py-1.5">
          {confirmingDelete ? (
            <div className="flex items-center gap-2 px-2 py-1 text-xs">
              <span className="min-w-0 flex-1 text-muted-foreground">
                Permanently delete {archivedCount} archived review{archivedCount === 1 ? "" : "s"} and their threads?
              </span>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                disabled={deleteArchived.isPending}
                onClick={() => setConfirmingDelete(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="font-medium text-destructive hover:underline"
                disabled={deleteArchived.isPending}
                onClick={() => void deleteAllArchived()}
              >
                {deleteArchived.isPending ? "Deleting…" : "Delete"}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="min-w-0 flex-1 px-2 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setShowArchived(!showArchived)}
              >
                {showArchived ? "Hide" : "Show"} {archivedCount} archived
              </button>
              {/* Offered only while the archived reviews are listed, so the user sees what goes. */}
              {showArchived ? (
                <button
                  type="button"
                  className="px-2 py-1 text-xs text-muted-foreground hover:text-destructive"
                  onClick={() => setConfirmingDelete(true)}
                >
                  Delete all
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </nav>
  );
}

function ReportLines({ report }: { report: PollReport }) {
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">
        {report.dryRun ? "Dry run" : "Checked"} {relativeTime(report.at)} · {report.outcome}
      </div>
      <ul className="space-y-0.5 text-xs">
        {report.lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

function WatcherStatus() {
  const { data } = useStatus();
  const run = useMutation("poll_run");
  const [dryRun, setDryRun] = useState<PollReport | null>(null);
  const check = async (dry: boolean) => {
    try {
      const report = await run.mutate({ dryRun: dry });
      if (dry) setDryRun(report);
      else if (report.started.length > 0) toast.success(`Started ${report.started.length} review(s)`);
    } catch (error) {
      toast.error(errorText(error));
    }
  };
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 text-sm font-semibold">Watcher</h3>
        <Button variant="outline" size="sm" disabled={run.isPending || data?.polling} onClick={() => void check(true)}>
          Dry run
        </Button>
        <Button size="sm" disabled={run.isPending || data?.polling} onClick={() => void check(false)}>
          <Icon name="RefreshCw" className={cn("size-3.5", (run.isPending || data?.polling) && "animate-spin")} />
          Check now
        </Button>
      </div>
      {data === undefined ? null : (
        <p className="text-xs text-muted-foreground">
          Next check at {new Date(data.nextPollAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
          {data.autoStart
            ? data.quietReason
              ? ` No review starts now: ${data.quietReason}.`
              : ""
            : " Reviews don't start automatically; new requests wait under Pending until you start them."}
        </p>
      )}
      {data?.lastPoll ? <ReportLines report={data.lastPoll} /> : <p className="text-xs text-muted-foreground">No check has run yet.</p>}
      {dryRun ? (
        <div className="rounded-md border border-dashed border-border p-3">
          <ReportLines report={dryRun} />
        </div>
      ) : null}
    </section>
  );
}

function PendingList() {
  const { data } = usePending();
  const requests = data?.requests ?? [];
  if (requests.length === 0) return null;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <h3 className="border-b border-border px-4 py-2 text-sm font-semibold">Pending</h3>
      <ul className="divide-y divide-border">
        {requests.map((request) => (
          <li key={request.prKey} className="flex items-center gap-3 px-4 py-2.5 text-sm">
            <span className="min-w-0 flex-1">
              <UrlLink href={request.url} title="Open on GitHub" className="block truncate hover:underline">
                {request.title}
              </UrlLink>
              <span className="block truncate text-xs text-muted-foreground">
                <span className="font-mono">
                  {request.repo}#{request.number}
                </span>{" "}
                · {request.author} · listed {relativeTime(request.seenAt)}
              </span>
            </span>
            <StartButton request={request} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReviewList() {
  const { data } = useReviews();
  const navigate = useBbNavigate();
  const reviews = (data?.reviews ?? []).filter((review) => reviewPhase(review) !== "archived");
  if (reviews.length === 0) return null;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <ul className="divide-y divide-border">
        {reviews.map((review) => (
          <li key={review.threadId}>
            <button
              type="button"
              onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: review.threadId })}
              className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-state-hover"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{review.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  <span className="font-mono">
                    {review.repo}#{review.number}
                  </span>{" "}
                  · {review.author} · {relativeTime(review.createdAt)}
                </span>
              </span>
              <StatusPill review={review} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function OverviewPage() {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl space-y-4 px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <WatcherStatus />
        <PendingList />
        <ReviewList />
        <SettingsForm />
      </div>
    </div>
  );
}
