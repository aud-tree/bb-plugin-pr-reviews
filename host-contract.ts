// The server ↔ host RPC contract. The host entry runs gh, git and the worktree
// script on the machine that holds the checkouts.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { prFileSchema, prSchema, REVIEW_EVENTS } from "./shared.js";

const repo = z.string().min(1);
const number = z.number().int().positive();

export const hostContract = defineRpcContract({
  /** Every open request in any repository; the server sorts out the ones outside the Repositories filter. */
  searchRequestedPrs: {
    input: z.object({ includeTeamRequests: z.boolean() }).strict(),
    output: z.object({ prs: z.array(prSchema) }),
    experimental_retryable: true,
  },
  createWorktree: {
    input: z
      .object({
        checkout: z.string().min(1),
        number,
        /** The path an earlier attempt for the same environment created, reused when it is still there. */
        previousPath: z.string().nullable(),
        worktreeScript: z.string().nullable(),
      })
      .strict(),
    output: z.object({ path: z.string(), headSha: z.string(), log: z.string() }),
  },
  removeWorktree: {
    input: z
      .object({
        checkout: z.string().min(1),
        path: z.string().min(1),
        worktreeScript: z.string().nullable(),
      })
      .strict(),
    output: z.object({ removed: z.boolean(), log: z.string() }),
  },
  pullRequestStates: {
    input: z.object({ prs: z.array(z.object({ repo, number }).strict()).max(200) }).strict(),
    output: z.object({
      states: z.array(
        z.object({
          repo: z.string(),
          number: z.number(),
          state: z.enum(["open", "closed", "merged"]).nullable(),
          error: z.string().nullable(),
        }),
      ),
    }),
    experimental_retryable: true,
  },
  pullRequestFiles: {
    input: z.object({ repo, number }).strict(),
    output: z.object({ headSha: z.string(), files: z.array(prFileSchema) }),
    experimental_retryable: true,
  },
  postReview: {
    input: z
      .object({
        repo,
        number,
        payload: z.object({
          commit_id: z.string().optional(),
          event: z.enum(REVIEW_EVENTS),
          body: z.string(),
          comments: z.array(
            z.object({
              path: z.string(),
              line: number,
              side: z.enum(["LEFT", "RIGHT"]),
              start_line: number.optional(),
              start_side: z.enum(["LEFT", "RIGHT"]).optional(),
              body: z.string(),
            }),
          ),
        }),
      })
      .strict(),
    output: z.object({ url: z.string() }),
  },
});
