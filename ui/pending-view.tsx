import { UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { PendingRequest, rpcContract } from "../rpc-contract.js";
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

/** Takes a pending request off Pending, with Undo for a few seconds. */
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

/** A pending request's page: what the review would cover, with Start and Dismiss. */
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
        {request === null ? (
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
            {review === null ? "This review request is no longer pending." : "This request's review has started."}
          </Notice>
        ) : (
          <>
            <header className="space-y-1.5">
              <div className="flex items-start gap-2">
                <h2 className="min-w-0 flex-1 text-base font-semibold leading-snug">{request.title}</h2>
                <Pill tone="attention" label="Pending" />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <UrlLink href={request.url} className="font-mono hover:text-foreground hover:underline">
                  {prLabel(request)}
                </UrlLink>
                <span>by {request.author}</span>
                <span>listed {relativeTime(request.seenAt)}</span>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <DismissButton request={request} onDismissed={leave} />
                <StartButton request={request} replace />
              </div>
            </header>
            <Notice>
              No review has started for this request. Start builds a worktree at the PR's head and starts its review thread;
              Dismiss takes it off Pending until it no longer requests your review.
            </Notice>
          </>
        )}
      </div>
    </div>
  );
}
