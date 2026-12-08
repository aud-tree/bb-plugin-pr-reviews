// Schemas and pure logic shared by the server, the host entry and the app.
import { z } from "zod";

export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const repoSchema = z
  .string()
  .trim()
  .regex(REPO_PATTERN, 'Repositories look like "owner/name"');
const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/u, "Times look like 17:30");

export const PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
export const REVIEW_EVENTS = ["COMMENT", "APPROVE", "REQUEST_CHANGES"] as const;
export type ReviewEvent = (typeof REVIEW_EVENTS)[number];
export const REVIEW_EVENT_LABELS: Record<ReviewEvent, string> = {
  COMMENT: "Comment",
  APPROVE: "Approve",
  REQUEST_CHANGES: "Request changes",
};

export const executionSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().min(1),
});
export type Execution = z.infer<typeof executionSchema>;

/** A repository's settings. Each override is null to inherit the global value. */
export const repoEntrySchema = z.object({
  repo: repoSchema,
  /**
   * Whether the repository is in the Repositories filter. False keeps only its overrides, which still apply when one
   * of its requests starts by hand from Outside filters. Entries saved before this setting existed are in the filter.
   */
  inFilter: z.boolean().default(true),
  /** The bb project whose checkout the worktrees come from; null matches a project by its git remote. */
  projectId: z.string().nullable(),
  /** "" means a plain `git worktree`. */
  worktreeScript: z.string().nullable(),
  prompt: z.string().nullable(),
  execution: executionSchema.nullable(),
});
export type RepoEntry = z.infer<typeof repoEntrySchema>;

export const configSchema = z.object({
  /** Starts a review thread for each new request; otherwise each request waits as pending until the user starts it. */
  autoStart: z.boolean(),
  /** GitHub logins, lowercase; empty means any author. */
  authors: z.array(z.string().trim().min(1)),
  /** Per-repository settings. With no entry in the filter, any repository's requests pass it. */
  repos: z.array(repoEntrySchema),
  includeTeamRequests: z.boolean(),
  quietHours: z
    .object({ enabled: z.boolean(), start: timeSchema, end: timeSchema })
    .refine(
      (value) => !value.enabled || value.start !== value.end,
      "Quiet hours need different start and end times",
    ),
  /** Days with no reviews at all, 0 = Sunday. */
  quietDays: z.array(z.number().int().min(0).max(6)),
  /** "" means a plain `git worktree`. */
  worktreeScript: z.string(),
  prompt: z.string().trim().min(1),
  execution: executionSchema,
  permissionMode: z.enum(PERMISSION_MODES),
  /** Prepended as its own paragraph to the posted body and every comment that does not already start with it. */
  commentPrefix: z.string(),
});
export type Config = z.infer<typeof configSchema>;

export const DEFAULT_CONFIG: Config = {
  autoStart: false,
  authors: [],
  repos: [],
  includeTeamRequests: false,
  quietHours: { enabled: false, start: "17:30", end: "09:00" },
  quietDays: [],
  worktreeScript: "",
  prompt: "/code-review xhigh {number}",
  execution: {
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "xhigh",
  },
  permissionMode: "auto",
  commentPrefix: "",
};

export const PROMPT_PLACEHOLDERS = ["number", "repo", "url"] as const;

/** Fills `{number}`, `{repo}` and `{url}`; `{{` and `}}` are literal braces. Throws on any other placeholder. */
export function renderPrompt(
  template: string,
  pr: { number: number; repo: string; url: string },
): string {
  return template.replace(/\{\{|\}\}|\{([^{}]*)\}/gu, (match, name) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    if (name === "number") return String(pr.number);
    if (name === "repo") return pr.repo;
    if (name === "url") return pr.url;
    throw new Error(
      `Unknown placeholder {${name}}; use {number}, {repo} or {url}, and double a literal brace`,
    );
  });
}

// ---------------------------------------------------------------------------
// Quiet hours

function minutes(time: string): number {
  const [hours, mins] = time.split(":").map(Number);
  return hours * 60 + mins;
}

/** Why `now` is in quiet hours or on a quiet day, or null when it isn't. */
export function quietReason(
  config: Pick<Config, "quietHours" | "quietDays">,
  now: Date,
): string | null {
  const day = now.getDay();
  if (config.quietDays.includes(day)) {
    return `${DAY_NAMES[day]} is a quiet day`;
  }
  const { enabled, start, end } = config.quietHours;
  if (!enabled) return null;
  const current = now.getHours() * 60 + now.getMinutes();
  const from = minutes(start);
  const to = minutes(end);
  // A start later than the end spans midnight.
  const quiet = from < to ? current >= from && current < to : current >= from || current < to;
  return quiet ? `quiet hours (${start}–${end})` : null;
}

export const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

// ---------------------------------------------------------------------------
// Pull requests

export const prSchema = z.object({
  repo: z.string(),
  number: z.number().int().positive(),
  author: z.string(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
});
export type PullRequest = z.infer<typeof prSchema>;

export function prKey(pr: { repo: string; number: number }): string {
  return `${pr.repo.toLowerCase()}#${pr.number}`;
}

/** The config filters a review request can fall outside of. */
export const REQUEST_FILTERS = ["authors", "repos"] as const;
export type RequestFilter = (typeof REQUEST_FILTERS)[number];

/** The filters the pull request falls outside of; empty when it matches them, so the watcher lists or starts it. */
export function outsideFilters(
  pr: Pick<PullRequest, "repo" | "author">,
  config: Pick<Config, "authors" | "repos">,
): RequestFilter[] {
  const author = pr.author.toLowerCase();
  const repo = pr.repo.toLowerCase();
  const filters: RequestFilter[] = [];
  if (config.authors.length > 0 && !config.authors.some((login) => login.toLowerCase() === author)) {
    filters.push("authors");
  }
  // An entry outside the filter only carries overrides, so it neither narrows the filter nor lets a request through.
  const filtered = config.repos.filter((entry) => entry.inFilter);
  if (filtered.length > 0 && !filtered.some((entry) => entry.repo.toLowerCase() === repo)) {
    filters.push("repos");
  }
  return filters;
}

/** Why the pull request is outside the filters, e.g. "octocat is not in Authors". */
export function outsideReason(pr: Pick<PullRequest, "repo" | "author">, filters: readonly RequestFilter[]): string {
  return filters
    .map((filter) =>
      filter === "authors" ? `${pr.author} is not in Authors` : `${pr.repo} is not in the Repositories filter`,
    )
    .join(" and ");
}

export const prFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  /** GitHub omits the patch for binary and very large files. */
  patch: z.string().nullable(),
});
export type PrFile = z.infer<typeof prFileSchema>;

// ---------------------------------------------------------------------------
// Draft reviews

export const ITEM_STATUSES = ["proposed", "approved", "removed", "posted"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const draftCommentSchema = z.object({
  id: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
  startLine: z.number().int().positive().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  body: z.string(),
  /** The agent's latest text, so resending it unchanged keeps the user's edit. */
  agentBody: z.string(),
  status: z.enum(ITEM_STATUSES),
  editedByUser: z.boolean(),
});
export type DraftComment = z.infer<typeof draftCommentSchema>;

export const draftSummarySchema = z.object({
  body: z.string(),
  agentBody: z.string(),
  status: z.enum(ITEM_STATUSES),
  editedByUser: z.boolean(),
});
export type DraftSummary = z.infer<typeof draftSummarySchema>;

export const draftSchema = z.object({
  summary: draftSummarySchema.nullable(),
  comments: z.array(draftCommentSchema),
  suggestedEvent: z.enum(REVIEW_EVENTS).nullable(),
  revision: z.number().int(),
  updatedAt: z.number(),
});
export type Draft = z.infer<typeof draftSchema>;

export const COMMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/u;

/** A comment as an agent proposes it. */
export interface CommentInput {
  id?: string;
  path: string;
  line: number;
  start_line?: number | null;
  side?: "LEFT" | "RIGHT";
  body: string;
}

function nextCommentId(taken: ReadonlySet<string>): string {
  for (let n = 1; ; n += 1) {
    const id = `c${n}`;
    if (!taken.has(id)) return id;
  }
}

function sameProposal(
  a: DraftComment,
  b: Pick<DraftComment, "path" | "line" | "startLine" | "side" | "body">,
): boolean {
  return (
    a.path === b.path &&
    a.line === b.line &&
    a.startLine === b.startLine &&
    a.side === b.side &&
    a.agentBody === b.body
  );
}

/**
 * Applies an agent's change to the draft. An item whose text or anchor the agent
 * changes goes back to "proposed", since the user approved the old version; an
 * item it resends unchanged keeps the user's decision.
 */
export function applyAgentDraft(
  current: Draft | null,
  change: {
    replace: boolean;
    summary?: string | null;
    upsert?: readonly CommentInput[];
    remove?: readonly string[];
    suggestedEvent?: ReviewEvent | null;
  },
  now: number,
): Draft {
  const base: Draft = current ?? {
    summary: null,
    comments: [],
    suggestedEvent: null,
    revision: 0,
    updatedAt: now,
  };
  const existing = new Map(base.comments.map((comment) => [comment.id, comment]));

  let summary = base.summary;
  if (change.summary !== undefined) {
    if (change.summary === null || change.summary.trim() === "") {
      summary = null;
    } else if (summary === null || summary.agentBody !== change.summary) {
      summary = {
        body: change.summary,
        agentBody: change.summary,
        status: "proposed",
        editedByUser: false,
      };
    }
  } else if (change.replace) {
    summary = null;
  }

  const removed = new Set(change.remove ?? []);
  const kept: DraftComment[] = change.replace
    ? []
    : base.comments.filter((comment) => !removed.has(comment.id));
  const keptIds = new Set(kept.map((comment) => comment.id));
  const taken = new Set([...existing.keys(), ...keptIds]);

  for (const input of change.upsert ?? []) {
    const id = input.id && COMMENT_ID_PATTERN.test(input.id) ? input.id : nextCommentId(taken);
    taken.add(id);
    const proposal = {
      id,
      path: input.path.replace(/^\/+/u, ""),
      line: input.line,
      startLine:
        input.start_line != null && input.start_line < input.line ? input.start_line : null,
      side: input.side ?? "RIGHT",
      body: input.body,
    };
    const previous = existing.get(id);
    const next: DraftComment =
      previous !== undefined && sameProposal(previous, proposal)
        ? previous
        : { ...proposal, agentBody: proposal.body, status: "proposed", editedByUser: false };
    const index = kept.findIndex((comment) => comment.id === id);
    if (index === -1) kept.push(next);
    else kept[index] = next;
  }

  return {
    summary,
    comments: kept,
    suggestedEvent:
      change.suggestedEvent !== undefined ? change.suggestedEvent : base.suggestedEvent,
    revision: base.revision + 1,
    updatedAt: now,
  };
}

/** The old-side and new-side line ranges of each hunk in a one-file patch. */
export function hunkRanges(patch: string): { left: [number, number][]; right: [number, number][] } {
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)) {
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (oldCount > 0) left.push([oldStart, oldStart + oldCount - 1]);
    if (newCount > 0) right.push([newStart, newStart + newCount - 1]);
  }
  return { left, right };
}

/** Why GitHub would reject this comment's anchor, or null when it lands inside the diff. */
export function anchorProblem(
  comment: Pick<DraftComment, "path" | "line" | "startLine" | "side">,
  files: readonly PrFile[],
): string | null {
  const file = files.find((candidate) => candidate.path === comment.path);
  if (file === undefined) return `${comment.path} is not one of the PR's changed files`;
  if (file.patch === null) return null;
  const ranges = hunkRanges(file.patch)[comment.side === "LEFT" ? "left" : "right"];
  const inside = (line: number) => ranges.some(([from, to]) => line >= from && line <= to);
  const first = comment.startLine ?? comment.line;
  const sameHunk = ranges.some(
    ([from, to]) => first >= from && first <= to && comment.line >= from && comment.line <= to,
  );
  if (!inside(comment.line) || !sameHunk) {
    const where = ranges.map(([from, to]) => `${from}-${to}`).join(", ");
    return `${comment.path}:${comment.line} (${comment.side}) is outside the diff; its hunks cover ${where || "no lines"} on that side`;
  }
  return null;
}

export function withPrefix(body: string, prefix: string): string {
  const mark = prefix.trim();
  if (mark === "" || body.trimStart().startsWith(mark)) return body;
  return `${mark}\n\n${body}`;
}

export interface ReviewPayload {
  commit_id?: string;
  event: ReviewEvent;
  body: string;
  comments: {
    path: string;
    line: number;
    side: "LEFT" | "RIGHT";
    start_line?: number;
    start_side?: "LEFT" | "RIGHT";
    body: string;
  }[];
}

/** The approved, not yet posted parts of a draft, as GitHub's create-review payload. */
export function buildReviewPayload(
  draft: Draft,
  options: { event: ReviewEvent; headSha: string | null; prefix: string },
): { payload: ReviewPayload; summaryIncluded: boolean; commentIds: string[] } {
  const summaryIncluded = draft.summary?.status === "approved";
  const comments = draft.comments.filter((comment) => comment.status === "approved");
  return {
    payload: {
      ...(options.headSha ? { commit_id: options.headSha } : {}),
      event: options.event,
      body: summaryIncluded && draft.summary ? withPrefix(draft.summary.body, options.prefix) : "",
      comments: comments.map((comment) => ({
        path: comment.path,
        line: comment.line,
        side: comment.side,
        ...(comment.startLine !== null
          ? { start_line: comment.startLine, start_side: comment.side }
          : {}),
        body: withPrefix(comment.body, options.prefix),
      })),
    },
    summaryIncluded,
    commentIds: comments.map((comment) => comment.id),
  };
}

/** Why the review cannot be posted as it stands, or null when it can. */
export function postBlocker(draft: Draft | null, event: ReviewEvent): string | null {
  if (draft === null) return "There is no draft review yet";
  const summaryApproved = draft.summary?.status === "approved";
  const approvedComments = draft.comments.filter((comment) => comment.status === "approved").length;
  if (event === "REQUEST_CHANGES" && !summaryApproved) {
    return "Requesting changes needs an approved review body";
  }
  if (event === "COMMENT" && !summaryApproved && approvedComments === 0) {
    return "Approve the review body or at least one comment";
  }
  return null;
}
