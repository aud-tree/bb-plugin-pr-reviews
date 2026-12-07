// The app ↔ server RPC contract. Reads declare tags; the server invalidates
// them wherever the data changes, so open pages refresh on their own.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  configSchema,
  draftSchema,
  ITEM_STATUSES,
  prFileSchema,
  prSchema,
  REQUEST_FILTERS,
  REVIEW_EVENTS,
} from "./shared.js";

export const TAGS = {
  config: "config",
  status: "status",
  reviews: "reviews",
  pending: "pending",
  review: (threadId: string) => `review:${threadId}`,
  files: (threadId: string) => `files:${threadId}`,
  pendingFiles: (prKey: string) => `pending-files:${prKey}`,
} as const;

export const reviewPostSchema = z.object({
  at: z.number(),
  url: z.string(),
  event: z.enum(REVIEW_EVENTS),
  commentCount: z.number(),
  summaryIncluded: z.boolean(),
});

/** Where the review's thread stands, from bb's thread record. */
export const THREAD_STATES = [
  "preparing",
  "working",
  "idle",
  "error",
  "archived",
  "deleted",
] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export const reviewSchema = z.object({
  threadId: z.string(),
  prKey: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  author: z.string(),
  url: z.string(),
  projectId: z.string(),
  headSha: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  draft: draftSchema.nullable(),
  event: z.enum(REVIEW_EVENTS),
  posts: z.array(reviewPostSchema),
  threadState: z.enum(THREAD_STATES),
});
export type Review = z.infer<typeof reviewSchema>;

/** A review request with no review thread, waiting for the user to start one while automatic starts are off. */
export const pendingRequestSchema = prSchema.extend({
  prKey: z.string(),
  /** When a check first listed it. */
  seenAt: z.number(),
});
export type PendingRequest = z.infer<typeof pendingRequestSchema>;

/** A request the user took off Pending or Outside filters; it is forgotten once it no longer requests review. */
export const dismissedRequestSchema = pendingRequestSchema.extend({
  dismissedAt: z.number(),
  /** The filters it falls outside of, so where restoring it lists it: Outside filters, or Pending when empty. */
  filters: z.array(z.enum(REQUEST_FILTERS)),
});
export type DismissedRequest = z.infer<typeof dismissedRequestSchema>;

/**
 * A request outside the Authors or Repositories filter. It is listed so the user can start or dismiss it by hand; no
 * check starts it, and it counts toward no badge.
 */
export const outsideRequestSchema = pendingRequestSchema.extend({
  filters: z.array(z.enum(REQUEST_FILTERS)).min(1),
});
export type OutsideRequest = z.infer<typeof outsideRequestSchema>;

export const pollReportSchema = z.object({
  at: z.number(),
  dryRun: z.boolean(),
  outcome: z.enum(["ok", "error", "quiet"]),
  lines: z.array(z.string()),
  started: z.array(z.string()),
});
export type PollReport = z.infer<typeof pollReportSchema>;

export const statusSchema = z.object({
  autoStart: z.boolean(),
  /** Why scheduled checks don't search for review requests right now; null outside quiet hours and quiet days. */
  quietReason: z.string().nullable(),
  nextPollAt: z.number(),
  lastPoll: pollReportSchema.nullable(),
  polling: z.boolean(),
});
export type WatcherStatus = z.infer<typeof statusSchema>;

const threadIdInput = z.object({ threadId: z.string().min(1) }).strict();
const prKeyInput = z.object({ prKey: z.string().min(1) }).strict();
const filesOutput = z.object({
  headSha: z.string(),
  /** The commit the review ran at; null before a review has run. */
  reviewedSha: z.string().nullable(),
  files: z.array(prFileSchema),
});
const ok = z.object({ ok: z.literal(true) });

export const rpcContract = defineRpcContract({
  config_get: {
    input: z.null(),
    output: configSchema,
    tags: () => [TAGS.config],
  },
  config_save: {
    input: configSchema,
    output: configSchema,
  },
  status_get: {
    input: z.null(),
    output: statusSchema,
    tags: () => [TAGS.status],
  },
  poll_run: {
    input: z.object({ dryRun: z.boolean() }).strict(),
    output: pollReportSchema,
  },
  reviews_list: {
    input: z.null(),
    output: z.object({ reviews: z.array(reviewSchema) }),
    tags: () => [TAGS.reviews],
  },
  /** The stored requests, sorted by the current Authors and Repositories filters. */
  pending_list: {
    input: z.null(),
    output: z.object({
      requests: z.array(pendingRequestSchema),
      dismissed: z.array(dismissedRequestSchema),
      outside: z.array(outsideRequestSchema),
    }),
    tags: () => [TAGS.pending],
  },
  /** Starts the review thread of a pending request, or of one outside the filters, as an automatic start would. */
  pending_start: {
    input: prKeyInput,
    output: z.object({ threadId: z.string() }),
  },
  /** Takes the request off Pending or Outside filters until it no longer requests review; nothing starts it meanwhile. */
  pending_dismiss: {
    input: prKeyInput,
    output: ok,
  },
  /** Lists a dismissed request again, under Pending or Outside filters as the filters say. */
  pending_restore: {
    input: prKeyInput,
    output: ok,
  },
  pending_files: {
    input: prKeyInput,
    output: filesOutput,
    tags: (input) => [TAGS.pendingFiles(input.prKey)],
  },
  review_get: {
    input: threadIdInput,
    output: z.object({ review: reviewSchema.nullable() }),
    tags: (input) => [TAGS.reviews, TAGS.review(input.threadId)],
  },
  review_update_item: {
    input: z
      .object({
        threadId: z.string().min(1),
        /** "summary" or a comment id. */
        itemId: z.string().min(1),
        status: z.enum(ITEM_STATUSES).optional(),
        body: z.string().optional(),
      })
      .strict(),
    output: ok,
  },
  review_set_event: {
    input: z.object({ threadId: z.string().min(1), event: z.enum(REVIEW_EVENTS) }).strict(),
    output: ok,
  },
  review_post: {
    input: threadIdInput,
    output: z.object({ url: z.string() }),
  },
  review_request_draft: {
    input: threadIdInput,
    output: ok,
  },
  /** Archives the review's thread; bb removes its worktree after a grace period of about five minutes. */
  review_archive: {
    input: threadIdInput,
    output: ok,
  },
  review_unarchive: {
    input: threadIdInput,
    output: ok,
  },
  /** Permanently deletes an archived review's thread, or forgets a review whose thread is already gone. */
  review_delete: {
    input: threadIdInput,
    output: ok,
  },
  reviews_delete_archived: {
    input: z.null(),
    output: z.object({ deleted: z.number(), errors: z.array(z.string()) }),
  },
  review_files: {
    input: threadIdInput,
    output: filesOutput,
    tags: (input) => [TAGS.files(input.threadId)],
  },
});
