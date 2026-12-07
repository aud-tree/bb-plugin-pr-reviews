import { UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { DismissedRequest, PendingRequest, rpcContract } from "../rpc-contract.js";
import { outsideReason } from "../shared.js";
import {
  errorText,
  firstListedSubPath,
  PANEL_PATH,
  relativeTime,
  reviewPhase,
  SETTINGS_SUBPATH,
  useMutation,
  usePending,
  useReviews,
} from "./data.js";
import { Notice, Pill } from "./review-view.js";

function prLabel(request: PendingRequest): string {
  return `${request.repo}#${request.number}`;
}

/** Starts a pending request's review thread and opens the review. */
export function StartButton({ request, replace = false }: { request: PendingRequest; replace?: boolean }) {
  const start = useMutation("pending_start");
  const navigate = useBbNavigate();
  const startReview = async () => {
    let threadId: string;
    try {
      ({ threadId } = await start.mutate({ prKey: request.prKey }));
    } catch (cause) {
      toast.error(`Could not start the review of ${prLabel(request)}: ${errorText(cause)}`);
      return;
    }
    toast.success(`Started a review of ${prLabel(request)}`);
    navigate.toPluginPanel(PANEL_PATH, { subPath: threadId, replace });
  };
  return (
    <Button size="sm" className="shrink-0" disabled={start.isPending} onClick={() => void startReview()}>
      <Icon name={start.isPending ? "Loader" : "Play"} className={cn("size-3.5", start.isPending && "animate-spin")} />
      {start.isPending ? "Starting…" : "Start review"}
    </Button>
  );
}

/** Takes a request off Pending or Outside filters, with Undo for a few seconds. */
export function DismissButton({ request, onDismissed }: { request: PendingRequest; onDismissed?: () => void }) {
  const dismiss = useMutation("pending_dismiss");
  const rpc = useRpc<typeof rpcContract>();
  const dismissRequest = async () => {
    try {
      await dismiss.mutate({ prKey: request.prKey });
    } catch (cause) {
      toast.error(`Could not dismiss ${prLabel(request)}: ${errorText(cause)}`);
      return;
    }
    toast.success(`Dismissed ${prLabel(request)} until it no longer requests your review`, {
      duration: 10_000,
      action: {
        label: "Undo",
        // A plain call, since the page has usually moved on by now.
        onClick: () =>
          void rpc.call("pending_restore", { prKey: request.prKey }).catch((cause: unknown) => toast.error(errorText(cause))),
      },
    });
    onDismissed?.();
  };
  return (
    <Button variant="outline" size="sm" className="shrink-0" disabled={dismiss.isPending} onClick={() => void dismissRequest()}>
      <Icon name="X" className="size-3.5" />
      Dismiss
    </Button>
  );
}

/** Puts a dismissed request back under Pending, or under Outside filters when it is outside them. */
export function RestoreButton({ request }: { request: DismissedRequest }) {
  const restore = useMutation("pending_restore");
  const list = request.filters.length > 0 ? "Outside filters" : "Pending";
  const restoreRequest = async () => {
    try {
      await restore.mutate({ prKey: request.prKey });
    } catch (cause) {
      toast.error(`Could not move ${prLabel(request)} back to ${list}: ${errorText(cause)}`);
      return;
    }
    toast.success(`Moved ${prLabel(request)} back to ${list}`);
  };
  return (
    <Button size="sm" className="shrink-0" disabled={restore.isPending} onClick={() => void restoreRequest()}>
      <Icon name="RotateCcw" className="size-3.5" />
      Move back to {list}
    </Button>
  );
}

/** A pending, dismissed or outside-the-filters request's page: what the review would cover, with what can be done about it. */
export function PendingView({ prKey }: { prKey: string }) {
  const pending = usePending();
  const reviews = useReviews();
  const navigate = useBbNavigate();

  if (pending.data === undefined) {
    return pending.error ? (
      <div className="p-4 text-sm text-destructive">Could not load the review request: {pending.error.message}</div>
    ) : (
      <div className="p-4 text-sm text-muted-foreground">Loading the review request…</div>
    );
  }
  const requests = pending.data.requests;
  const request = requests.find((candidate) => candidate.prKey === prKey) ?? null;
  const dismissed = pending.data.dismissed.find((candidate) => candidate.prKey === prKey) ?? null;
  const outside = pending.data.outside.find((candidate) => candidate.prKey === prKey) ?? null;
  const shown = request ?? dismissed ?? outside;
  const review =
    reviews.data?.reviews.find((candidate) => candidate.prKey === prKey && reviewPhase(candidate) !== "archived") ?? null;

  /** Moves on to the next listed item once this request leaves Pending. */
  const leave = () => {
    // From the list as it was, without this request: the refreshed list may not have arrived yet.
    const others = requests.filter((candidate) => candidate.prKey !== prKey);
    const next = firstListedSubPath(reviews.data?.reviews ?? [], others);
    navigate.toPluginPanel(PANEL_PATH, { subPath: next ?? SETTINGS_SUBPATH, replace: true });
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl space-y-3 px-4 py-4 md:px-5">
        {shown === null ? (
          <Notice
            action={
              review === null ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: review.threadId, replace: true })}
                >
                  Open its review
                </Button>
              )
            }
          >
            {review === null ? "This review request is no longer listed." : "This request's review has started."}
          </Notice>
        ) : (
          <>
            <header className="space-y-1.5">
              <div className="flex items-start gap-2">
                <h2 className="min-w-0 flex-1 text-base font-semibold leading-snug">{shown.title}</h2>
                {request !== null ? (
                  <Pill tone="attention" label="Pending" />
                ) : dismissed !== null ? (
                  <Pill tone="muted" label="Dismissed" />
                ) : (
                  <Pill tone="muted" label="Outside filters" />
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <UrlLink href={shown.url} className="font-mono hover:text-foreground hover:underline">
                  {prLabel(shown)}
                </UrlLink>
                <span>by {shown.author}</span>
                {dismissed === null ? (
                  <span>listed {relativeTime(shown.seenAt)}</span>
                ) : (
                  <span>dismissed {relativeTime(dismissed.dismissedAt)}</span>
                )}
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                {request !== null ? (
                  <>
                    <DismissButton request={request} onDismissed={leave} />
                    <StartButton request={request} replace />
                  </>
                ) : dismissed !== null ? (
                  <RestoreButton request={dismissed} />
                ) : (
                  <>
                    <DismissButton request={shown} onDismissed={leave} />
                    <StartButton request={shown} replace />
                  </>
                )}
              </div>
            </header>
            <Notice>
              {request !== null
                ? "No review has started for this request. Start builds a worktree at the PR's head and starts its review thread; Dismiss takes it off Pending until it no longer requests your review."
                : dismissed !== null
                  ? "You dismissed this request, so checks don't list or start it. It is forgotten once the PR no longer requests your review."
                  : `This PR requests your review, but ${outside === null ? "it is outside your filters" : outsideReason(outside, outside.filters)}. Checks list it here and never start it, even when reviews start automatically. Start builds a worktree at the PR's head and starts its review thread; Dismiss takes it off this list until it no longer requests your review.`}
            </Notice>
          </>
        )}
      </div>
    </div>
  );
}
