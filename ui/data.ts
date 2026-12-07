import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { rpcContract, type PendingRequest, type Review } from "../rpc-contract.js";

export const PANEL_ID = "reviews";
export const PANEL_PATH = "reviews";
/** The page's sub-path for the watcher status and settings; the bare page opens the first listed item. */
export const SETTINGS_SUBPATH = "settings";
const PENDING_SUBPATH = "pending";

/** The review a page sub-path names, or null for the bare page, the settings and a pending request. */
export function threadIdFromSubPath(subPath: string): string | null {
  const first = subPath.split("/")[0];
  if (!first || first === SETTINGS_SUBPATH || first === PENDING_SUBPATH) return null;
  return decodeURIComponent(first);
}

/** A pending request's page, as plain path segments so the PR key's `/` and `#` need no encoding. */
export function pendingSubPath(request: Pick<PendingRequest, "repo" | "number">): string {
  return `${PENDING_SUBPATH}/${request.repo}/${request.number}`;
}

/** The PR key of the pending request a page sub-path names, or null for any other page. */
export function pendingKeyFromSubPath(subPath: string): string | null {
  const [first, owner, name, number] = subPath.split("/");
  if (first !== PENDING_SUBPATH || !owner || !name || !/^\d+$/u.test(number ?? "")) return null;
  return `${owner}/${name}#${number}`.toLowerCase();
}

export function useReviews() {
  return useRpcQuery({ contract: rpcContract, method: "reviews_list", input: null });
}

export function usePending() {
  return useRpcQuery({ contract: rpcContract, method: "pending_list", input: null });
}

export function useReview(threadId: string) {
  return useRpcQuery({ contract: rpcContract, method: "review_get", input: { threadId } });
}

export function useStatus() {
  return useRpcQuery({ contract: rpcContract, method: "status_get", input: null });
}

export function useConfig() {
  return useRpcQuery({ contract: rpcContract, method: "config_get", input: null });
}

export function useFiles(threadId: string) {
  return useRpcQuery({ contract: rpcContract, method: "review_files", input: { threadId } });
}

export function usePendingFiles(prKey: string) {
  return useRpcQuery({ contract: rpcContract, method: "pending_files", input: { prKey } });
}

export function useMutation<Method extends keyof typeof rpcContract & string>(method: Method) {
  return useRpcMutation({ contract: rpcContract, method });
}

export type Phase =
  | "preparing"
  | "reviewing"
  | "updating"
  | "ready"
  | "no-draft"
  | "posted"
  | "done"
  | "failed"
  | "archived";

export const PHASE_LABELS: Record<Phase, string> = {
  preparing: "Preparing worktree",
  reviewing: "Reviewing",
  updating: "Updating draft",
  ready: "Ready to post",
  "no-draft": "No draft recorded",
  posted: "Posted",
  done: "Nothing left to post",
  failed: "Thread failed",
  archived: "Archived",
};

/** Whether any part of the draft still waits for the user or for posting. */
export function hasPending(review: Review): boolean {
  const draft = review.draft;
  if (draft === null) return false;
  const open = (status: string) => status === "proposed" || status === "approved";
  return (draft.summary !== null && open(draft.summary.status)) || draft.comments.some((comment) => open(comment.status));
}

export function reviewPhase(review: Review): Phase {
  switch (review.threadState) {
    case "archived":
    case "deleted":
      return "archived";
    case "preparing":
      return "preparing";
    case "working":
      return review.draft === null ? "reviewing" : "updating";
    case "error":
      return hasPending(review) ? "ready" : "failed";
    default:
      if (hasPending(review)) return "ready";
      if (review.posts.length > 0) return "posted";
      return review.draft === null ? "no-draft" : "done";
  }
}

const GROUPS: { title: string; phases: Phase[] }[] = [
  { title: "Ready to post", phases: ["ready", "no-draft"] },
  { title: "In progress", phases: ["preparing", "reviewing", "updating"] },
  { title: "Done", phases: ["posted", "done", "failed"] },
  { title: "Archived", phases: ["archived"] },
];

/** The sidebar lists pending requests after the reviews ready to post. */
export const PENDING_GROUP_INDEX = 1;
/** It lists the requests outside the filters after the done reviews and before the archived ones. */
export const OUTSIDE_GROUP_INDEX = 3;

/** The sidebar's review groups, in its order, leaving out empty ones. */
export function groupReviews(reviews: readonly Review[], includeArchived: boolean) {
  return GROUPS.filter((group) => includeArchived || !group.phases.includes("archived"))
    .map((group, index) => ({
      title: group.title,
      index,
      reviews: reviews.filter((review) => group.phases.includes(reviewPhase(review))),
    }))
    .filter((group) => group.reviews.length > 0);
}

/**
 * The page of the item the sidebar lists first, leaving out archived reviews and the requests outside the filters,
 * which are there for awareness only; null when that leaves nothing.
 */
export function firstListedSubPath(reviews: readonly Review[], requests: readonly PendingRequest[]): string | null {
  const groups = groupReviews(reviews, false);
  const before = groups.find((group) => group.index < PENDING_GROUP_INDEX);
  if (before !== undefined) return before.reviews[0].threadId;
  if (requests.length > 0) return pendingSubPath(requests[0]);
  return groups[0]?.reviews[0]?.threadId ?? null;
}

export function phaseTone(phase: Phase): "active" | "attention" | "muted" | "danger" {
  switch (phase) {
    case "ready":
    case "no-draft":
      return "attention";
    case "preparing":
    case "reviewing":
    case "updating":
      return "active";
    case "failed":
      return "danger";
    default:
      return "muted";
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function relativeTime(at: number, now = Date.now()): string {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}
