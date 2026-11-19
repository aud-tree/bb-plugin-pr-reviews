import { useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { PollReport } from "../rpc-contract.js";
import {
  errorText,
  groupReviews,
  PANEL_PATH,
  relativeTime,
  reviewPhase,
  SETTINGS_SUBPATH,
  threadIdFromSubPath,
  useMutation,
  useReviews,
  useStatus,
} from "./data.js";
import { StatusPill } from "./review-view.js";
import { SettingsForm } from "./settings-form.js";

/** Replaces the thread list while the PR Reviews page is open. */
export function ReviewsSidebar({ subPath }: { subPath: string }) {
  const { data, error } = useReviews();
  const navigate = useBbNavigate();
  const [showArchived, setShowArchived] = useState(false);
  const selected = threadIdFromSubPath(subPath);
  const reviews = data?.reviews ?? [];
  const archivedCount = reviews.filter((review) => reviewPhase(review) === "archived").length;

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
          Watcher and settings
        </button>
        {error !== null && data === undefined ? (
          <p className="px-2 py-2 text-xs text-destructive">{error.message}</p>
        ) : null}
        {groupReviews(reviews, showArchived).map((group) => (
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
        ))}
        {reviews.length === 0 && data !== undefined ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">No reviews yet.</p>
        ) : null}
      </div>
      {archivedCount > 0 ? (
        <div className="shrink-0 border-t border-border px-2 py-1.5">
          <button
            type="button"
            className="w-full px-2 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowArchived(!showArchived)}
          >
            {showArchived ? "Hide" : "Show"} {archivedCount} archived
          </button>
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
        <h3 className="flex-1 text-sm font-semibold">
          Watcher {data === undefined ? "" : data.enabled ? "on" : "off"}
        </h3>
        <Button variant="outline" size="sm" disabled={run.isPending || data?.polling} onClick={() => void check(true)}>
          Dry run
        </Button>
        <Button size="sm" disabled={run.isPending || data?.polling || data?.enabled === false} onClick={() => void check(false)}>
          <Icon name="RefreshCw" className={cn("size-3.5", (run.isPending || data?.polling) && "animate-spin")} />
          Check now
        </Button>
      </div>
      {data === undefined ? null : (
        <p className="text-xs text-muted-foreground">
          {data.nextPollAt === null
            ? "No checks run while the watcher is off; turn it on under Watcher below."
            : `Next check at ${new Date(data.nextPollAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`}
          {data.quietReason ? ` No review starts now: ${data.quietReason}.` : ""}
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
        <ReviewList />
        <SettingsForm />
      </div>
    </div>
  );
}
