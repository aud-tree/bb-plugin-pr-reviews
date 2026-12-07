// PR Reviews backend: polls GitHub for review requests, starts a review thread
// in a worktree at each PR's head, keeps each thread's proposed review, and
// posts the parts the user approves.
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
  type ReadonlyJsonValue,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract } from "./host-contract.js";
import {
  rpcContract,
  TAGS,
  type DismissedRequest,
  type OutsideRequest,
  type PendingRequest,
  type PollReport,
  type Review,
  type ThreadState,
} from "./rpc-contract.js";
import {
  anchorProblem,
  applyAgentDraft,
  buildReviewPayload,
  COMMENT_ID_PATTERN,
  configSchema,
  DEFAULT_CONFIG,
  outsideFilters,
  outsideReason,
  postBlocker,
  prKey,
  quietReason,
  renderPrompt,
  REVIEW_EVENT_LABELS,
  REVIEW_EVENTS,
  type Config,
  type Draft,
  type PrFile,
  type PullRequest,
  type RequestFilter,
  type ReviewEvent,
} from "./shared.js";

export { rpcContract };

const MINUTE = 60_000;
const ENV_PROVIDER_ID = "pr-review-worktree";
const SECTION_NAME = "PR Reviews";
/** A PR whose start failed waits this long before the next attempt; a worktree takes minutes to build. */
const RETRY_INTERVAL = 60 * MINUTE;
const FILES_TTL = 2 * MINUTE;
const TOOL_NAMES = ["pr_review_save_draft", "pr_review_update_draft", "pr_review_get_draft"];
const SKILL_NAME = "pr-reviews";

interface StoredReview {
  threadId: string;
  prKey: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  projectId: string;
  hostId: string;
  headSha: string | null;
  createdAt: number;
  updatedAt: number;
  draft: Draft | null;
  event: ReviewEvent;
  posts: Review["posts"];
  archived: boolean;
}

/**
 * A review request a check found, whatever the filters; reads sort it into Pending, Dismissed or Outside filters by the
 * filters as they stand then. A dismissed one stays out of Pending and Outside filters until it no longer requests
 * review.
 */
interface StoredRequest extends PendingRequest {
  dismissedAt: number | null;
}

interface RequestLists {
  requests: PendingRequest[];
  dismissed: DismissedRequest[];
  outside: OutsideRequest[];
}

type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>[number];

interface EnvironmentResource {
  checkout: string;
  path: string;
  worktreeScript: string | null;
}

const environmentInputsSchema = z.object({
  repo: z.string().min(1),
  number: z.number().int().positive(),
  worktreeScript: z.string().nullable(),
});

const commentInputSchema = z.object({
  id: z
    .string()
    .regex(COMMENT_ID_PATTERN)
    .optional()
    .describe("Stable id such as c1; reuse an id to update that comment, omit it for a new one"),
  path: z.string().min(1).describe("File path from the repository root"),
  line: z
    .number()
    .int()
    .positive()
    .describe(
      "The file line the comment anchors to, inside one of the PR's diff hunks: the line number in the PR's version for side RIGHT, in the base version for LEFT",
    ),
  start_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("First line of a multi-line comment, in the same hunk as line"),
  side: z
    .enum(["RIGHT", "LEFT"])
    .optional()
    .describe("RIGHT (the default) for added or unchanged lines, LEFT for deleted lines"),
  body: z.string().min(1).describe("The comment, in Markdown"),
});
const suggestedEventSchema = z
  .enum(REVIEW_EVENTS)
  .optional()
  .describe("The review event you recommend; the user picks the one that is posted");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeRemote(url: string | null): string | null {
  if (url === null) return null;
  const match = /github\.com[:/](.+?)(?:\.git)?\/?$/u.exec(url.trim());
  return match ? match[1].toLowerCase() : null;
}

function shortRepo(repo: string): string {
  return repo.split("/")[1] ?? repo;
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS reviews (
      thread_id TEXT PRIMARY KEY,
      pr_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS reviews_pr_key ON reviews (pr_key)`,
    `CREATE TABLE IF NOT EXISTS pending (
      pr_key TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL,
      data TEXT NOT NULL
    )`,
  ]);
  const selectReview = db.prepare("SELECT data FROM reviews WHERE thread_id = ?");
  const selectReviews = db.prepare("SELECT data FROM reviews ORDER BY created_at DESC");
  const selectReviewsForPr = db.prepare("SELECT data FROM reviews WHERE pr_key = ?");
  const upsertReview = db.prepare(
    `INSERT INTO reviews (thread_id, pr_key, created_at, data) VALUES (@threadId, @prKey, @createdAt, @data)
     ON CONFLICT (thread_id) DO UPDATE SET data = excluded.data`,
  );
  const deleteReviewRow = db.prepare("DELETE FROM reviews WHERE thread_id = ?");
  const selectPending = db.prepare("SELECT data FROM pending WHERE pr_key = ?");
  const selectAllPending = db.prepare("SELECT data FROM pending ORDER BY seen_at DESC");
  const upsertPending = db.prepare(
    `INSERT INTO pending (pr_key, seen_at, data) VALUES (@prKey, @seenAt, @data)
     ON CONFLICT (pr_key) DO UPDATE SET data = excluded.data`,
  );
  const deletePendingRow = db.prepare("DELETE FROM pending WHERE pr_key = ?");

  const host = bb.hosts.experimental_client({ contract: hostContract });

  // -------------------------------------------------------------------------
  // Storage

  function parseRow(row: unknown): StoredReview | null {
    if (row === undefined || row === null) return null;
    return JSON.parse((row as { data: string }).data) as StoredReview;
  }
  function getReview(threadId: string): StoredReview | null {
    return parseRow(selectReview.get(threadId));
  }
  function putReview(review: StoredReview): void {
    upsertReview.run({
      threadId: review.threadId,
      prKey: review.prKey,
      createdAt: review.createdAt,
      data: JSON.stringify(review),
    });
  }
  function allReviews(): StoredReview[] {
    return selectReviews.all().map((row) => parseRow(row) as StoredReview);
  }
  function reviewsForPr(key: string): StoredReview[] {
    return selectReviewsForPr.all(key).map((row) => parseRow(row) as StoredReview);
  }
  function parseRequest(row: unknown): StoredRequest | null {
    if (row === undefined || row === null) return null;
    const request = JSON.parse((row as { data: string }).data) as StoredRequest;
    return { ...request, dismissedAt: request.dismissedAt ?? null };
  }
  function getRequest(key: string): StoredRequest | null {
    return parseRequest(selectPending.get(key));
  }
  function allRequests(): StoredRequest[] {
    return selectAllPending.all().map((row) => parseRequest(row) as StoredRequest);
  }
  function toPending({ dismissedAt: _dismissedAt, ...request }: StoredRequest): PendingRequest {
    return request;
  }
  function putRequest(request: StoredRequest): void {
    upsertPending.run({ prKey: request.prKey, seenAt: request.seenAt, data: JSON.stringify(request) });
  }
  /** Read-modify-write with no await in between, so agent and UI writes never interleave. */
  function mutateReview(
    threadId: string,
    change: (review: StoredReview) => void,
  ): StoredReview | null {
    const review = getReview(threadId);
    if (review === null) return null;
    change(review);
    review.updatedAt = Date.now();
    putReview(review);
    bb.rpc.experimental_invalidate([TAGS.reviews, TAGS.review(threadId)]);
    return review;
  }

  async function loadConfig(): Promise<Config> {
    const { enabled, ...stored } = (await bb.storage.kv.get<Record<string, unknown>>("config")) ?? {};
    // `enabled` is autoStart's earlier name, still in configs saved before the rename.
    const legacy = typeof enabled === "boolean" ? { autoStart: enabled } : {};
    const parsed = configSchema.safeParse({ ...DEFAULT_CONFIG, ...legacy, ...stored });
    return parsed.success ? parsed.data : DEFAULT_CONFIG;
  }

  function validatePrompts(config: Config): void {
    const sample = { number: 1, repo: "owner/name", url: "https://github.com/owner/name/pull/1" };
    const templates: [string, string | null][] = [
      ["Prompt", config.prompt],
      ...config.repos.map((entry): [string, string | null] => [`${entry.repo} prompt`, entry.prompt]),
    ];
    for (const [label, template] of templates) {
      if (template === null) continue;
      try {
        renderPrompt(template, sample);
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `${label}: ${errorMessage(error)}`,
        });
      }
    }
  }

  async function saveConfig(next: Config): Promise<Config> {
    validatePrompts(next);
    const normalized: Config = {
      ...next,
      authors: [...new Set(next.authors.map((login) => login.replace(/^@/u, "").toLowerCase()))],
      quietDays: [...new Set(next.quietDays)].sort(),
    };
    await bb.storage.kv.set("config", normalized);
    // Reads sort the stored requests by the filters, so Pending and Outside filters follow the new ones at once.
    bb.rpc.experimental_invalidate([TAGS.config, TAGS.status, TAGS.pending]);
    try {
      await startMatchingRequests(normalized);
    } catch (error) {
      bb.log.error(`Could not start the requests the new settings hand to automatic starts: ${errorMessage(error)}`);
    }
    return normalized;
  }

  async function primaryHostId(): Promise<string> {
    const { primaryHostId: hostId } = await bb.sdk.system.config();
    if (hostId === null) throw new Error("bb has no primary machine to run gh on");
    return hostId;
  }

  // -------------------------------------------------------------------------
  // Threads

  async function threadState(threadId: string): Promise<ThreadState> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.deletedAt !== null) return "deleted";
      if (thread.archivedAt !== null) return "archived";
      switch (thread.runtime.displayStatus) {
        case "active":
        case "stopping":
          return "working";
        case "idle":
          return "idle";
        case "error":
          return "error";
        default:
          return "preparing";
      }
    } catch {
      return "deleted";
    }
  }

  async function toReview(stored: StoredReview): Promise<Review> {
    const { hostId: _hostId, archived: _archived, ...rest } = stored;
    return { ...rest, threadState: await threadState(stored.threadId) };
  }

  async function ensureSection(): Promise<string> {
    const sections = await bb.sdk.threadSections.list();
    const saved = await bb.storage.kv.get<string>("sectionId");
    const existing =
      sections.find((section) => section.id === saved) ??
      sections.find((section) => section.name === SECTION_NAME);
    if (existing !== undefined) {
      if (existing.id !== saved) await bb.storage.kv.set("sectionId", existing.id);
      return existing.id;
    }
    const created = await bb.sdk.threadSections.create({ name: SECTION_NAME });
    await bb.storage.kv.set("sectionId", created.id);
    return created.id;
  }

  // -------------------------------------------------------------------------
  // Polling

  interface Target {
    projectId: string;
    hostId: string;
    checkout: string;
  }

  async function resolveTarget(repo: string, config: Config): Promise<Target | string> {
    return targetIn(await bb.sdk.projects.list(), repo, config);
  }

  /** Where a review of the repository would run, or why it can't. */
  function targetIn(projects: readonly Project[], repo: string, config: Config): Target | string {
    const entry = config.repos.find((candidate) => candidate.repo.toLowerCase() === repo.toLowerCase());
    const project =
      entry?.projectId != null
        ? projects.find((candidate) => candidate.id === entry.projectId)
        : projects.find((candidate) => normalizeRemote(candidate.gitRemoteUrl) === repo.toLowerCase());
    if (project === undefined) {
      return entry?.projectId != null
        ? `its bb project ${entry.projectId} no longer exists`
        : `no bb project has ${repo} as its git remote; add the checkout as a project or pick one under Repositories`;
    }
    const sources = "sources" in project ? project.sources : [];
    const source = sources.find((candidate) => candidate.isDefault) ?? sources[0];
    if (source === undefined) return `bb project ${project.name} has no checkout`;
    return { projectId: project.id, hostId: source.hostId, checkout: source.path };
  }

  async function liveReview(key: string): Promise<StoredReview | null> {
    for (const review of reviewsForPr(key)) {
      if (review.archived) continue;
      const state = await threadState(review.threadId);
      if (state === "deleted") {
        deleteReviewRow.run(review.threadId);
        continue;
      }
      if (state === "archived") {
        mutateReview(review.threadId, (stored) => {
          stored.archived = true;
        });
        continue;
      }
      return review;
    }
    return null;
  }

  /** Archives the thread, which retires its worktree after bb's grace period, and releases its agent. */
  async function archiveReviewThread(threadId: string): Promise<void> {
    await bb.sdk.threads.archive({ threadId });
    await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
    mutateReview(threadId, (review) => {
      review.archived = true;
    });
  }

  function isRetired(state: ThreadState): boolean {
    return state === "archived" || state === "deleted";
  }

  /**
   * Permanently deletes a retired review's thread and forgets the review. Deleting
   * the thread removes its worktree at once instead of after the grace period.
   * Children are not confirmed, so a thread with children is refused rather than
   * taking threads the user didn't pick with it.
   */
  async function deleteRetiredReview(threadId: string, state: ThreadState): Promise<void> {
    if (state === "archived") await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: false });
    deleteReviewRow.run(threadId);
    await bb.storage.kv.delete(`head:${threadId}`);
    bb.rpc.experimental_invalidate([TAGS.reviews, TAGS.review(threadId)]);
  }

  /** Deletes the review if it is archived, so a live review never loses its thread; returns why not otherwise. */
  async function deleteReview(threadId: string): Promise<string | null> {
    const state = await threadState(threadId);
    if (!isRetired(state)) return "Only an archived review can be deleted; archive it first.";
    await deleteRetiredReview(threadId, state);
    return null;
  }

  async function deleteArchivedReviews(): Promise<{ deleted: StoredReview[]; errors: string[] }> {
    const deleted: StoredReview[] = [];
    const errors: string[] = [];
    for (const review of allReviews()) {
      const state = await threadState(review.threadId);
      if (!isRetired(state)) continue;
      try {
        await deleteRetiredReview(review.threadId, state);
        deleted.push(review);
      } catch (error) {
        errors.push(`Could not delete the review of ${review.repo}#${review.number}: ${errorMessage(error)}`);
      }
    }
    return { deleted, errors };
  }

  /** Archives the idle review threads whose pull request was merged or closed. */
  async function sweepClosedPrs(hostId: string, dryRun: boolean, lines: string[]): Promise<void> {
    const open = allReviews().filter((review) => !review.archived);
    if (open.length === 0) return;
    const prs = [...new Map(open.map((review) => [review.prKey, { repo: review.repo, number: review.number }])).values()];
    const { states } = await host.call("pullRequestStates", { prs }, { hostId, timeoutMs: 3 * MINUTE });
    const byKey = new Map(states.map((state) => [prKey(state), state]));
    for (const review of open) {
      const label = `${review.repo}#${review.number}`;
      const pr = byKey.get(review.prKey);
      if (pr === undefined || pr.state === "open") continue;
      if (pr.state === null) {
        lines.push(`Could not tell whether ${label} is still open: ${pr.error ?? "unknown error"}`);
        continue;
      }
      const state = await threadState(review.threadId);
      if (state === "deleted") {
        deleteReviewRow.run(review.threadId);
        continue;
      }
      if (state === "archived") {
        mutateReview(review.threadId, (stored) => {
          stored.archived = true;
        });
        continue;
      }
      // Archiving stops the agent, so a thread mid-turn waits for a later check.
      if (state === "working" || state === "preparing") {
        if (dryRun) lines.push(`${label} was ${pr.state}; its review thread is archived once it is idle.`);
        continue;
      }
      if (dryRun) {
        lines.push(`Would archive the review of ${label}: the PR was ${pr.state}.`);
        continue;
      }
      try {
        await archiveReviewThread(review.threadId);
        lines.push(`Archived the review of ${label}: the PR was ${pr.state}.`);
      } catch (error) {
        lines.push(`Could not archive the review of ${label}: ${errorMessage(error)}`);
      }
    }
  }

  /** PRs whose thread is being spawned and has no review row yet, so a check and a manual start can't both start one. */
  const starting = new Set<string>();

  /**
   * Whether the PR has a review starting or recorded as unarchived. It doesn't await, so a caller that finds none can
   * call startReview, which claims the PR before its first await, with no other start slipping in between.
   */
  function hasReview(key: string): boolean {
    return starting.has(key) || reviewsForPr(key).some((review) => !review.archived);
  }

  /**
   * Stores a request a check found, keeping when it was first listed and any dismissal. False, writing nothing, when
   * its review started while the check awaited.
   */
  function recordRequest(pr: PullRequest, at: number): boolean {
    const key = prKey(pr);
    if (hasReview(key)) return false;
    const current = getRequest(key);
    putRequest({ ...pr, prKey: key, seenAt: current?.seenAt ?? at, dismissedAt: current?.dismissedAt ?? null });
    return true;
  }

  /**
   * The stored requests, sorted by the filters as they stand now, so a settings change moves a request between Pending
   * and Outside filters without waiting for a check.
   */
  async function listRequests(): Promise<RequestLists> {
    const stored = allRequests();
    const lists: RequestLists = { requests: [], dismissed: [], outside: [] };
    if (stored.length === 0) return lists;
    const config = await loadConfig();
    const projects = await bb.sdk.projects.list();
    for (const request of stored) {
      const filters = outsideFilters(request, config);
      if (request.dismissedAt !== null) {
        lists.dismissed.push({ ...toPending(request), dismissedAt: request.dismissedAt, filters });
      } else if (filters.length > 0) {
        lists.outside.push({ ...toPending(request), filters });
      } else if (typeof targetIn(projects, request.repo, config) !== "string") {
        // One with nowhere to start isn't listed: a check skips it and says why.
        lists.requests.push(toPending(request));
      }
    }
    return lists;
  }

  async function startReview(pr: PullRequest, config: Config, target: Target): Promise<string> {
    const entry = config.repos.find((candidate) => candidate.repo.toLowerCase() === pr.repo.toLowerCase());
    const execution = entry?.execution ?? config.execution;
    const script = (entry?.worktreeScript ?? config.worktreeScript).trim();
    const key = prKey(pr);
    starting.add(key);
    let threadId: string;
    try {
      const thread = await bb.sdk.threads.spawn({
        projectId: target.projectId,
        prompt: renderPrompt(entry?.prompt ?? config.prompt, pr),
        title: `Review ${shortRepo(pr.repo)}#${pr.number}: ${pr.title}`,
        sectionId: await ensureSection(),
        providerId: execution.providerId,
        model: execution.model,
        reasoningLevel: execution.reasoningLevel,
        permissionMode: config.permissionMode,
        environment: {
          type: "provider",
          environmentProviderId: ENV_PROVIDER_ID,
          inputs: { repo: pr.repo, number: pr.number, worktreeScript: script === "" ? null : script },
          machine: { type: "existing", hostId: target.hostId },
        },
        pluginMetadata: { kind: "pr-review", prKey: key, repo: pr.repo, number: pr.number, url: pr.url },
      });
      threadId = thread.id;
      const now = Date.now();
      putReview({
        threadId,
        prKey: key,
        repo: pr.repo,
        number: pr.number,
        title: pr.title,
        author: pr.author,
        url: pr.url,
        projectId: target.projectId,
        hostId: target.hostId,
        // The environment may have recorded it already if it was quicker than this insert.
        headSha: (await bb.storage.kv.get<string>(`head:${threadId}`)) ?? null,
        createdAt: now,
        updatedAt: now,
        draft: null,
        event: "COMMENT",
        posts: [],
        archived: false,
      });
    } finally {
      starting.delete(key);
    }
    deletePendingRow.run(key);
    bb.rpc.experimental_invalidate([TAGS.reviews, TAGS.pending]);
    return threadId;
  }

  /**
   * Starts the review thread of a request listed under Pending or Outside filters, as an automatic start would. This
   * is the only way a request outside the filters starts.
   */
  async function startListedRequest(key: string): Promise<string> {
    const config = await loadConfig();
    const request = getRequest(key);
    if (request === null) {
      throw new experimental_PluginRpcRefusal({ code: "not_found", message: "This review request is no longer pending" });
    }
    const label = `${request.repo}#${request.number}`;
    if (request.dismissedAt !== null) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `${label} is dismissed; move it back before starting its review`,
      });
    }
    if (starting.has(key)) {
      throw new experimental_PluginRpcRefusal({ code: "conflict", message: `A review of ${label} is already starting` });
    }
    if ((await liveReview(key)) !== null) {
      deletePendingRow.run(key);
      bb.rpc.experimental_invalidate([TAGS.pending]);
      throw new experimental_PluginRpcRefusal({ code: "conflict", message: `${label} already has a review thread` });
    }
    const target = await resolveTarget(request.repo, config);
    if (typeof target === "string") {
      throw new experimental_PluginRpcRefusal({ code: "invalid", message: `Can't start a review of ${label}: ${target}` });
    }
    if (hasReview(key)) {
      throw new experimental_PluginRpcRefusal({ code: "conflict", message: `A review of ${label} is already starting` });
    }
    const threadId = await startReview(request, config, target);
    bb.log.info(`Started a review of ${label} in thread ${threadId}.`);
    return threadId;
  }

  /**
   * Starts every stored request inside the filters, as the next check would, so saving settings that bring a listed
   * request inside them starts it at once while automatic starts are on. It searches GitHub for nothing; a request
   * whose start fails waits under Pending until a check retries it.
   */
  async function startMatchingRequests(config: Config): Promise<void> {
    const now = Date.now();
    if (!config.autoStart || quietReason(config, new Date(now)) !== null) return;
    const candidates = allRequests().filter(
      (request) => request.dismissedAt === null && outsideFilters(request, config).length === 0,
    );
    if (candidates.length === 0) return;
    const failedStarts = (await bb.storage.kv.get<Record<string, number>>("failedStarts")) ?? {};
    for (const request of candidates) {
      const key = request.prKey;
      const label = `${request.repo}#${request.number}`;
      const failedAt = failedStarts[key];
      if (failedAt !== undefined && now - failedAt < RETRY_INTERVAL) continue;
      if ((await liveReview(key)) !== null) continue;
      const target = await resolveTarget(request.repo, config);
      if (typeof target === "string") continue;
      // A check or the user may have started or dropped it meanwhile.
      if (hasReview(key) || getRequest(key) === null) continue;
      try {
        const threadId = await startReview(request, config, target);
        delete failedStarts[key];
        bb.log.info(`Started a review of ${label} in thread ${threadId}: the saved settings hand it to automatic starts.`);
      } catch (error) {
        failedStarts[key] = now;
        bb.log.error(`Could not start a review of ${label}: ${errorMessage(error)}`);
      }
    }
    await bb.storage.kv.set("failedStarts", failedStarts);
  }

  /**
   * Takes the request off Pending or Outside filters, whichever lists it; checks skip it, automatic starts included,
   * until it no longer requests review, and a settings change leaves it dismissed.
   */
  function dismissRequest(key: string): StoredRequest {
    const request = getRequest(key);
    if (request === null || request.dismissedAt !== null) {
      throw new experimental_PluginRpcRefusal({ code: "not_found", message: "This review request is no longer listed" });
    }
    putRequest({ ...request, dismissedAt: Date.now() });
    bb.rpc.experimental_invalidate([TAGS.pending]);
    bb.log.info(`Dismissed the review request of ${request.repo}#${request.number}.`);
    return request;
  }

  /** Lists a dismissed request again, under Pending or Outside filters as the filters say; returns which. */
  async function restoreDismissedRequest(key: string): Promise<"Pending" | "Outside filters"> {
    const config = await loadConfig();
    const request = getRequest(key);
    if (request === null) {
      throw new experimental_PluginRpcRefusal({ code: "not_found", message: "This review request no longer requests your review" });
    }
    putRequest({ ...request, dismissedAt: null });
    bb.rpc.experimental_invalidate([TAGS.pending]);
    return outsideFilters(request, config).length > 0 ? "Outside filters" : "Pending";
  }

  let polling = false;

  /** Only "now", the user's Check now, searches during quiet hours. */
  type CheckKind = "scheduled" | "now" | "dry-run";

  async function poll(kind: CheckKind): Promise<PollReport> {
    const dryRun = kind === "dry-run";
    const at = Date.now();
    const lines: string[] = [];
    const started: string[] = [];
    const finish = async (outcome: PollReport["outcome"]): Promise<PollReport> => {
      const report: PollReport = { at, dryRun, outcome, lines, started };
      if (!dryRun) await bb.storage.kv.set("lastPoll", report);
      for (const line of lines) bb.log.info(`${dryRun ? "[dry run] " : ""}${line}`);
      return report;
    };
    if (polling) {
      lines.push("A check is already running.");
      return { at, dryRun, outcome: "ok", lines, started };
    }
    polling = true;
    bb.rpc.experimental_invalidate([TAGS.status]);
    try {
      const config = await loadConfig();
      const hostId = await primaryHostId();
      // Archiving starts nothing, so the sweep runs in quiet hours too.
      try {
        await sweepClosedPrs(hostId, dryRun, lines);
      } catch (error) {
        lines.push(`Could not check for merged or closed pull requests: ${errorMessage(error)}`);
      }
      const quiet = quietReason(config, new Date(at));
      if (quiet !== null && kind !== "now") {
        lines.push(`No search for review requests now: ${quiet}.`);
        return await finish("quiet");
      }
      const startNow = config.autoStart && quiet === null;
      if (config.autoStart && !startNow) lines.push(`New requests wait under Pending instead of starting: ${quiet}.`);
      const linesBeforeStarts = lines.length;
      const { prs } = await host.call(
        "searchRequestedPrs",
        { includeTeamRequests: config.includeTeamRequests },
        { hostId, timeoutMs: 3 * MINUTE },
      );
      const failedStarts = (await bb.storage.kv.get<Record<string, number>>("failedStarts")) ?? {};
      const skipped = new Set((await bb.storage.kv.get<string[]>("skipped")) ?? []);
      const stillSkipped = new Set<string>();
      const requestsBefore = new Map(allRequests().map((request) => [request.prKey, request]));
      // Every request without a review is kept, whatever the filters, so a settings change can re-sort it at once.
      const keptRequests = new Set<string>();
      const keep = (pr: PullRequest): boolean => {
        keptRequests.add(prKey(pr));
        return !dryRun && recordRequest(pr, at);
      };
      let failures = 0;
      for (const pr of prs) {
        const key = prKey(pr);
        const label = `${pr.repo}#${pr.number}`;
        if (starting.has(key) || (await liveReview(key)) !== null) {
          if (dryRun) lines.push(`${label} already has a review thread.`);
          continue;
        }
        const previous = requestsBefore.get(key);
        if (previous !== undefined && previous.dismissedAt !== null) {
          keep(pr);
          if (dryRun) lines.push(`${label} was dismissed.`);
          continue;
        }
        const filters = outsideFilters(pr, config);
        if (filters.length > 0) {
          // Listed for the user to start by hand; no check starts it.
          const reason = outsideReason(pr, filters);
          if (dryRun) {
            lines.push(
              previous === undefined
                ? `Would list ${label} under Outside filters: ${reason}.`
                : `${label} is under Outside filters: ${reason}.`,
            );
          }
          if (keep(pr) && previous === undefined) {
            lines.push(`Listed ${label} under Outside filters (${pr.author}: ${pr.title}): ${reason}.`);
          }
          continue;
        }
        const failedAt = failedStarts[key];
        if (startNow && failedAt !== undefined && at - failedAt < RETRY_INTERVAL) {
          // It waits under Pending, where the user can start it, until the retry.
          keep(pr);
          if (dryRun) lines.push(`${label} failed to start recently; it is retried an hour after the failure.`);
          continue;
        }
        const target = await resolveTarget(pr.repo, config);
        if (typeof target === "string") {
          // Kept but not listed under Pending, so settings that put it outside the filters list it there.
          keep(pr);
          stillSkipped.add(key);
          if (dryRun || !skipped.has(key)) lines.push(`Skipped ${label}: ${target}.`);
          continue;
        }
        if (!startNow) {
          if (dryRun) {
            lines.push(
              previous === undefined
                ? `Would list ${label} as pending (${pr.author}: ${pr.title}).`
                : `${label} is pending; start it from the PR Reviews page.`,
            );
          }
          if (keep(pr) && previous === undefined) lines.push(`Listed ${label} as pending (${pr.author}: ${pr.title}).`);
          continue;
        }
        if (dryRun) {
          lines.push(`Would start a review of ${label} (${pr.author}: ${pr.title}).`);
          continue;
        }
        // Started by the user or a settings change while this check awaited.
        if (hasReview(key)) continue;
        try {
          const threadId = await startReview(pr, config, target);
          delete failedStarts[key];
          started.push(threadId);
          lines.push(`Started a review of ${label} in thread ${threadId}.`);
        } catch (error) {
          failures += 1;
          failedStarts[key] = at;
          // It waits under Pending, where the user can start it, until a check retries it.
          keep(pr);
          lines.push(`Could not start a review of ${label}: ${errorMessage(error)}`);
        }
      }
      if (!dryRun) {
        await bb.storage.kv.set("failedStarts", failedStarts);
        await bb.storage.kv.set("skipped", [...stillSkipped]);
        // A request is forgotten once it no longer requests review or its review starts. A dismissal lasts until then.
        for (const key of requestsBefore.keys()) {
          if (!keptRequests.has(key)) deletePendingRow.run(key);
        }
        bb.rpc.experimental_invalidate([TAGS.pending]);
      }
      if (prs.length === 0) lines.push("No open pull request requests your review.");
      else if (lines.length === linesBeforeStarts) {
        lines.push(`Checked ${prs.length} review request(s); nothing new to ${startNow ? "start" : "list"}.`);
      }
      return await finish(failures > 0 ? "error" : "ok");
    } catch (error) {
      lines.push(`The check failed: ${errorMessage(error)}`);
      bb.log.error(`poll failed: ${errorMessage(error)}`);
      return await finish("error");
    } finally {
      polling = false;
      bb.rpc.experimental_invalidate([TAGS.status, TAGS.reviews]);
    }
  }

  // The next time the every-10-minutes schedule fires, in server-local time like the cron itself.
  function nextScheduledPoll(now: Date): number {
    const next = new Date(now);
    next.setSeconds(0, 0);
    next.setMinutes(Math.floor(now.getMinutes() / 10) * 10 + 10);
    return next.getTime();
  }

  async function watcherStatus() {
    const config = await loadConfig();
    const now = new Date();
    return {
      autoStart: config.autoStart,
      quietReason: quietReason(config, now),
      nextPollAt: nextScheduledPoll(now),
      lastPoll: (await bb.storage.kv.get<PollReport>("lastPoll")) ?? null,
      polling,
    };
  }

  bb.background.schedule("poll", "*/10 * * * *", async () => {
    const report = await poll("scheduled");
    if (report.outcome === "error") throw new Error(report.lines.join(" "));
  });

  // -------------------------------------------------------------------------
  // The worktree each review runs in

  async function createEnvironment(context: {
    host: { id: string };
    projectCheckout: { path: string };
    inputs: z.infer<typeof environmentInputsSchema>;
    thread: { id: string };
    pathKey: string;
    report: { step(text: string): void; log(text: string): void };
    signal: AbortSignal;
  }) {
    const { host: machine, projectCheckout, inputs, thread, pathKey, report, signal } = context;
    const previous = await bb.storage.kv.get<EnvironmentResource>(`env:${pathKey}`);
    report.step(
      inputs.worktreeScript
        ? `Creating a worktree for ${inputs.repo}#${inputs.number} with ${inputs.worktreeScript}`
        : `Creating a worktree for ${inputs.repo}#${inputs.number}`,
    );
    try {
      const result = await host.call(
        "createWorktree",
        {
          checkout: projectCheckout.path,
          number: inputs.number,
          previousPath: previous?.path ?? null,
          worktreeScript: inputs.worktreeScript,
        },
        { hostId: machine.id, signal, timeoutMs: 25 * MINUTE },
      );
      if (result.log) report.log(result.log);
      const resource: EnvironmentResource = {
        checkout: projectCheckout.path,
        path: result.path,
        worktreeScript: inputs.worktreeScript,
      };
      await bb.storage.kv.set(`env:${pathKey}`, resource);
      await bb.storage.kv.set(`head:${thread.id}`, result.headSha);
      mutateReview(thread.id, (review) => {
        review.headSha = result.headSha;
      });
      return {
        status: "created" as const,
        path: result.path,
        ownsPath: true,
        resource: { ...resource },
      };
    } catch (error) {
      return { status: "failed" as const, message: errorMessage(error) };
    }
  }

  bb.experimental_environments.register({
    id: ENV_PROVIDER_ID,
    displayName: "PR review worktree",
    description: "A worktree at a pull request's head. The PR Reviews plugin creates these for its review threads.",
    icon: "GitPullRequest",
    requires: { gitCheckout: true },
    inputs: environmentInputsSchema,
    create: (context) => createEnvironment(context),
    restore: (context) => createEnvironment(context),
    async remove({ resource, hostId, pathKey, report, signal }) {
      const saved =
        (resource as EnvironmentResource | null) ??
        (await bb.storage.kv.get<EnvironmentResource>(`env:${pathKey}`));
      if (saved === null || saved === undefined || hostId === null) return { status: "removed" };
      report.step(`Removing ${saved.path}`);
      try {
        const result = await host.call(
          "removeWorktree",
          { checkout: saved.checkout, path: saved.path, worktreeScript: saved.worktreeScript },
          { hostId, signal, timeoutMs: 10 * MINUTE },
        );
        if (result.log) report.log(result.log);
        if (!result.removed) return { status: "failed", message: `${saved.path} is still there` };
        await bb.storage.kv.delete(`env:${pathKey}`);
        return { status: "removed" };
      } catch (error) {
        return { status: "failed", message: errorMessage(error) };
      }
    },
  });

  // -------------------------------------------------------------------------
  // PR files, for the diff panel and anchor checks

  const filesCache = new Map<string, { at: number; headSha: string; files: PrFile[] }>();

  async function prFiles(pr: { prKey: string; repo: string; number: number }, fresh = false) {
    const cached = filesCache.get(pr.prKey);
    if (!fresh && cached !== undefined && Date.now() - cached.at < FILES_TTL) return cached;
    const result = await host.call(
      "pullRequestFiles",
      { repo: pr.repo, number: pr.number },
      { hostId: await primaryHostId(), timeoutMs: 4 * MINUTE },
    );
    const entry = { at: Date.now(), ...result };
    filesCache.set(pr.prKey, entry);
    return entry;
  }

  // -------------------------------------------------------------------------
  // Agent tools

  function describeDraft(review: StoredReview, warnings: readonly string[] = []): string {
    const draft = review.draft;
    const lines = [`Proposed review of ${review.repo}#${review.number}`];
    if (draft === null) {
      lines.push("No draft recorded yet.");
    } else {
      lines.push(
        `Revision ${draft.revision}. Statuses: proposed = awaiting the user; approved = will be posted; removed = the user dropped it; posted = already on GitHub.`,
      );
      if (draft.suggestedEvent) lines.push(`Your suggested event: ${REVIEW_EVENT_LABELS[draft.suggestedEvent]}.`);
      lines.push(`The user's selected event: ${REVIEW_EVENT_LABELS[review.event]}.`);
      if (draft.summary) {
        lines.push(
          "",
          `Review body [${draft.summary.status}${draft.summary.editedByUser ? ", edited by the user" : ""}]:`,
          draft.summary.body,
        );
      } else {
        lines.push("", "Review body: none");
      }
      lines.push("", `Inline comments (${draft.comments.length}):`);
      for (const comment of draft.comments) {
        const range = comment.startLine === null ? `${comment.line}` : `${comment.startLine}-${comment.line}`;
        lines.push(
          `- ${comment.id} [${comment.status}${comment.editedByUser ? ", edited by the user" : ""}] ${comment.path}:${range} (${comment.side})`,
          ...comment.body.split("\n").map((line) => `    ${line}`),
        );
      }
    }
    if (warnings.length > 0) {
      lines.push("", "Fix these anchors, or GitHub will refuse the review:", ...warnings.map((warning) => `- ${warning}`));
    }
    return lines.join("\n");
  }

  async function anchorWarnings(review: StoredReview): Promise<string[]> {
    if (review.draft === null) return [];
    let files: PrFile[];
    try {
      files = (await prFiles(review)).files;
    } catch {
      return [];
    }
    return review.draft.comments
      .filter((comment) => comment.status !== "removed" && comment.status !== "posted")
      .flatMap((comment) => {
        const problem = anchorProblem(comment, files);
        return problem === null ? [] : [`${comment.id}: ${problem}`];
      });
  }

  function reviewForTool(threadId: string): StoredReview {
    const review = getReview(threadId);
    if (review === null) {
      throw new Error("This thread is not one of the PR Reviews plugin's review threads.");
    }
    return review;
  }

  const toolInstructions = [
    "PR review tools: the PR Reviews panel shows your proposed review beside the PR's diff, where the user approves, edits or removes each part and posts it.",
    "- When the review is ready, record it with pr_review_save_draft: the review body plus one inline comment per finding, anchored to a path and line inside the diff. This takes the place of asking for sign-off in chat or offering a command to post it.",
    "- Never post to GitHub yourself: no `gh pr review`, no `gh pr comment`, no `gh api` call that creates a review or comment. The user posts from the panel.",
    "- While the user talks the review through, apply each change they agree to with pr_review_update_draft so the panel matches the conversation. Call pr_review_get_draft first to see what they approved, edited or removed, and don't resend text they edited unless they asked for a change.",
  ].join("\n");

  bb.agents.registerTool({
    name: "pr_review_save_draft",
    description:
      "Record your proposed review of this thread's pull request, replacing any earlier draft. Send the whole review: the body and every inline comment. A comment you resend unchanged keeps the user's decision on it; a changed one goes back to them for approval.",
    instructions: toolInstructions,
    presentation: { label: { pending: "Recording the proposed review", completed: "Recorded the proposed review" } },
    parameters: z.object({
      summary: z.string().describe("The review body, in Markdown"),
      comments: z.array(commentInputSchema).describe("Inline comments, one per finding"),
      suggested_event: suggestedEventSchema,
    }),
    async execute({ summary, comments, suggested_event }, { threadId }) {
      reviewForTool(threadId);
      const review = mutateReview(threadId, (stored) => {
        stored.draft = applyAgentDraft(
          stored.draft,
          { replace: true, summary, upsert: comments, suggestedEvent: suggested_event ?? null },
          Date.now(),
        );
      }) as StoredReview;
      return describeDraft(review, await anchorWarnings(review));
    },
  });

  bb.agents.registerTool({
    name: "pr_review_update_draft",
    description:
      "Change part of the proposed review: replace the body, add or update comments by id, or remove comments by id. Everything you leave out stays as it is.",
    presentation: { label: { pending: "Updating the proposed review", completed: "Updated the proposed review" } },
    parameters: z.object({
      summary: z.string().optional().describe("A new review body, in Markdown; an empty string removes it"),
      upsert: z.array(commentInputSchema).optional().describe("Comments to add, or to update by id"),
      remove: z.array(z.string()).optional().describe("Ids of comments to drop from the draft"),
      suggested_event: suggestedEventSchema,
    }),
    async execute({ summary, upsert, remove, suggested_event }, { threadId }) {
      reviewForTool(threadId);
      const review = mutateReview(threadId, (stored) => {
        stored.draft = applyAgentDraft(
          stored.draft,
          { replace: false, summary, upsert, remove, suggestedEvent: suggested_event },
          Date.now(),
        );
      }) as StoredReview;
      return describeDraft(review, await anchorWarnings(review));
    },
  });

  bb.agents.registerTool({
    name: "pr_review_get_draft",
    description:
      "Read the proposed review as the user sees it now, with what they approved, edited, removed or already posted.",
    presentation: {
      label: { pending: "Reading the proposed review", completed: "Read the proposed review" },
      suppress: true,
    },
    parameters: z.object({}),
    async execute(_params, { threadId }) {
      const review = reviewForTool(threadId);
      return describeDraft(review, await anchorWarnings(review));
    },
  });

  function readString(value: ReadonlyJsonValue | undefined): string | null {
    return typeof value === "string" ? value : null;
  }

  bb.agents.configure((context) => {
    const meta = context.pluginMetadata;
    const repo = readString(meta.repo);
    const number = typeof meta.number === "number" ? meta.number : null;
    const url = readString(meta.url);
    if (meta.kind !== "pr-review" || repo === null || number === null) {
      return { tools: [], skills: [SKILL_NAME] };
    }
    return {
      tools: TOOL_NAMES,
      skills: [SKILL_NAME],
      instructions: `This thread reviews the pull request ${JSON.stringify(`${repo}#${number}`)}${url ? ` (${JSON.stringify(url)})` : ""} for the PR Reviews plugin. Record the review with pr_review_save_draft, never by posting it.`,
    };
  });

  // -------------------------------------------------------------------------
  // Thread lifecycle

  function onThreadChange(thread: { id: string; originPluginId: string | null }, archived?: boolean) {
    if (thread.originPluginId !== bb.pluginId) return;
    if (getReview(thread.id) === null) return;
    if (archived === undefined) {
      bb.rpc.experimental_invalidate([TAGS.reviews, TAGS.review(thread.id)]);
      return;
    }
    mutateReview(thread.id, (review) => {
      review.archived = archived;
    });
  }
  bb.events.on("thread.active", ({ thread }) => onThreadChange(thread));
  bb.events.on("thread.idle", ({ thread }) => onThreadChange(thread));
  bb.events.on("thread.failed", ({ thread }) => onThreadChange(thread));
  bb.events.on("thread.archived", ({ thread }) => onThreadChange(thread, true));
  bb.events.on("thread.unarchived", ({ thread }) => onThreadChange(thread, false));
  bb.events.on("thread.deleted", ({ thread }) => {
    if (getReview(thread.id) === null) return;
    deleteReviewRow.run(thread.id);
    bb.rpc.experimental_invalidate([TAGS.reviews, TAGS.review(thread.id)]);
  });

  // -------------------------------------------------------------------------
  // RPC

  function requireReview(threadId: string): StoredReview {
    const review = getReview(threadId);
    if (review === null) {
      throw new experimental_PluginRpcRefusal({ code: "not_found", message: "No review for this thread" });
    }
    return review;
  }

  async function postReview(threadId: string): Promise<string> {
    const review = requireReview(threadId);
    const blocker = postBlocker(review.draft, review.event);
    if (blocker !== null || review.draft === null) {
      throw new experimental_PluginRpcRefusal({ code: "invalid", message: blocker ?? "No draft" });
    }
    const config = await loadConfig();
    const { payload, summaryIncluded, commentIds } = buildReviewPayload(review.draft, {
      event: review.event,
      headSha: review.headSha,
      prefix: config.commentPrefix,
    });
    const { url } = await host.call(
      "postReview",
      { repo: review.repo, number: review.number, payload },
      { hostId: await primaryHostId(), timeoutMs: 2 * MINUTE },
    );
    const posted = new Set(commentIds);
    mutateReview(threadId, (stored) => {
      if (stored.draft === null) return;
      if (summaryIncluded && stored.draft.summary) stored.draft.summary.status = "posted";
      for (const comment of stored.draft.comments) {
        if (posted.has(comment.id)) comment.status = "posted";
      }
      stored.posts.push({
        at: Date.now(),
        url,
        event: review.event,
        commentCount: commentIds.length,
        summaryIncluded,
      });
    });
    bb.log.info(`posted a ${review.event} review on ${review.repo}#${review.number}: ${url}`);
    return url;
  }

  bb.rpc.register(rpcContract, {
    config_get: () => loadConfig(),
    config_save: (config) => saveConfig(config),
    status_get: () => watcherStatus(),
    poll_run: ({ dryRun }) => poll(dryRun ? "dry-run" : "now"),
    reviews_list: async () => ({
      reviews: await Promise.all(allReviews().map((review) => toReview(review))),
    }),
    pending_list: () => listRequests(),
    pending_start: async ({ prKey: key }) => ({ threadId: await startListedRequest(key) }),
    pending_dismiss: ({ prKey: key }) => {
      dismissRequest(key);
      return { ok: true as const };
    },
    pending_restore: async ({ prKey: key }) => {
      await restoreDismissedRequest(key);
      return { ok: true as const };
    },
    pending_files: async ({ prKey: key }) => {
      const request = getRequest(key);
      if (request === null) {
        throw new experimental_PluginRpcRefusal({ code: "not_found", message: "This review request is no longer listed" });
      }
      const { headSha, files } = await prFiles(request, true);
      return { headSha, reviewedSha: null, files };
    },
    review_get: async ({ threadId }) => {
      const review = getReview(threadId);
      return { review: review === null ? null : await toReview(review) };
    },
    review_update_item: ({ threadId, itemId, status, body }) => {
      requireReview(threadId);
      let found = false;
      mutateReview(threadId, (review) => {
        const draft = review.draft;
        if (draft === null) return;
        const item =
          itemId === "summary" ? draft.summary : draft.comments.find((comment) => comment.id === itemId);
        if (item === null || item === undefined) return;
        found = true;
        if (body !== undefined && body !== item.body) {
          item.body = body;
          item.editedByUser = true;
        }
        if (status !== undefined) item.status = status;
      });
      if (!found) {
        throw new experimental_PluginRpcRefusal({ code: "not_found", message: `No draft item ${itemId}` });
      }
      return { ok: true as const };
    },
    review_set_event: ({ threadId, event }) => {
      requireReview(threadId);
      mutateReview(threadId, (review) => {
        review.event = event;
      });
      return { ok: true as const };
    },
    review_post: async ({ threadId }) => ({ url: await postReview(threadId) }),
    review_request_draft: async ({ threadId }) => {
      requireReview(threadId);
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [
          {
            type: "text",
            text: "Record your review with pr_review_save_draft so it shows in the PR Reviews panel.",
            mentions: [],
          },
        ],
      });
      return { ok: true as const };
    },
    review_archive: async ({ threadId }) => {
      requireReview(threadId);
      await archiveReviewThread(threadId);
      return { ok: true as const };
    },
    review_unarchive: async ({ threadId }) => {
      requireReview(threadId);
      await bb.sdk.threads.unarchive({ threadId });
      mutateReview(threadId, (review) => {
        review.archived = false;
      });
      return { ok: true as const };
    },
    review_delete: async ({ threadId }) => {
      requireReview(threadId);
      const refusal = await deleteReview(threadId);
      if (refusal !== null) throw new experimental_PluginRpcRefusal({ code: "conflict", message: refusal });
      return { ok: true as const };
    },
    reviews_delete_archived: async () => {
      const { deleted, errors } = await deleteArchivedReviews();
      return { deleted: deleted.length, errors };
    },
    review_files: async ({ threadId }) => {
      const review = requireReview(threadId);
      const { headSha, files } = await prFiles(review, true);
      return { headSha, reviewedSha: review.headSha, files };
    },
  });

  // -------------------------------------------------------------------------
  // CLI

  function formatReport(report: PollReport): string {
    return [
      `${new Date(report.at).toLocaleString()} (${report.outcome})`,
      ...report.lines.map((line) => `  ${line}`),
    ].join("\n");
  }

  function parsePrArgument(value: string): { key: string; label: string } {
    const match = /^([^#\s]+)#(\d+)$/u.exec(value.trim());
    if (match === null) {
      throw new PluginCliError("Name the pull request as owner/name#number", { code: "invalid_arguments" });
    }
    return { key: prKey({ repo: match[1], number: Number(match[2]) }), label: `${match[1]}#${match[2]}` };
  }

  async function asCliError<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof experimental_PluginRpcRefusal) throw new PluginCliError(error.message, { code: error.code });
      throw error;
    }
  }

  bb.cli.register(
    defineCli({
      name: "pr-reviews",
      summary: "Inspect the PR Reviews watcher and run a check now",
      commands: {
        status: cliCommand({
          summary: "Show whether reviews start automatically, quiet hours, and the last check",
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run({ options }) {
            const status = await watcherStatus();
            if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(status, null, 2)}\n` };
            const lines = [
              `Automatic starts: ${status.autoStart ? "on" : "off; new requests wait as pending until you start them"}`,
              `Now: ${status.quietReason === null ? "checks search for review requests" : `${status.quietReason}; only a check you run searches`}`,
              `Next check: ${new Date(status.nextPollAt).toLocaleTimeString()}`,
              `Last check: ${status.lastPoll ? formatReport(status.lastPoll) : "never"}`,
            ];
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        poll: cliCommand({
          summary: "Check GitHub for review requests now, in quiet hours too (--dry-run changes nothing and respects quiet hours)",
          options: {
            "dry-run": { type: "boolean", description: "Print what would start or be listed without doing it" },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run({ options }) {
            const report = await poll(options["dry-run"] === true ? "dry-run" : "now");
            const stdout = options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`;
            return { exitCode: report.outcome === "error" ? 1 : 0, stdout };
          },
        }),
        list: cliCommand({
          summary: "List review threads and the state of their drafts",
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run({ options }) {
            const reviews = await Promise.all(allReviews().map((review) => toReview(review)));
            if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(reviews, null, 2)}\n` };
            if (reviews.length === 0) return { exitCode: 0, stdout: "No review threads.\n" };
            const lines = reviews.map((review) => {
              const draft = review.draft;
              const counts = draft
                ? `${draft.comments.length} comment(s), ${draft.comments.filter((comment) => comment.status === "approved").length} approved`
                : "no draft";
              return `${review.repo}#${review.number}  ${review.threadState}  ${counts}  ${review.threadId}  ${review.title}`;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        pending: cliCommand({
          summary:
            "List the review requests waiting to be started (--dismissed: the dismissed ones; --outside: the ones outside the Authors or Repositories filter)",
          options: {
            dismissed: { type: "boolean", description: "List the dismissed requests instead" },
            outside: {
              type: "boolean",
              description: "List the requests outside the Authors or Repositories filter instead; no check starts these",
            },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run({ options }) {
            if (options.dismissed && options.outside) {
              throw new PluginCliError("Pass --dismissed or --outside, not both", { code: "invalid_arguments" });
            }
            const lists = await listRequests();
            const requests: (PendingRequest & { filters?: RequestFilter[] })[] = options.dismissed
              ? lists.dismissed
              : options.outside
                ? lists.outside
                : lists.requests;
            if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(requests, null, 2)}\n` };
            if (requests.length === 0) {
              const none = options.dismissed
                ? "No dismissed review requests"
                : options.outside
                  ? "No review requests outside your filters"
                  : "No pending review requests";
              return { exitCode: 0, stdout: `${none}.\n` };
            }
            const lines = requests.map((request) => {
              const line = `${request.repo}#${request.number}  ${request.author}  ${request.title}`;
              return request.filters?.length ? `${line}  (${outsideReason(request, request.filters)})` : line;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        start: cliCommand({
          summary: "Start the review thread of a pending request, or of one outside the filters",
          positionals: [
            {
              name: "pr",
              required: true,
              description: "The pull request as owner/name#number, from `bb pr-reviews pending` or `bb pr-reviews pending --outside`",
            },
          ],
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run({ positionals, options }) {
            const { key, label } = parsePrArgument(positionals.pr);
            const threadId = await asCliError(() => startListedRequest(key));
            if (options.json) return { exitCode: 0, stdout: `${JSON.stringify({ threadId }, null, 2)}\n` };
            return { exitCode: 0, stdout: `Started a review of ${label} in thread ${threadId}.\n` };
          },
        }),
        dismiss: cliCommand({
          summary:
            "Take a pending request, or one outside the filters, off its list until it no longer requests your review",
          positionals: [
            {
              name: "pr",
              required: true,
              description: "The pull request as owner/name#number, from `bb pr-reviews pending` or `bb pr-reviews pending --outside`",
            },
          ],
          async run({ positionals }) {
            const { key, label } = parsePrArgument(positionals.pr);
            await asCliError(() => dismissRequest(key));
            return { exitCode: 0, stdout: `Dismissed the review request of ${label}.\n` };
          },
        }),
        restore: cliCommand({
          summary: "Put a dismissed request back under Pending, or under Outside filters if it is outside them",
          positionals: [
            {
              name: "pr",
              required: true,
              description: "The pull request as owner/name#number, from `bb pr-reviews pending --dismissed`",
            },
          ],
          async run({ positionals }) {
            const { key, label } = parsePrArgument(positionals.pr);
            const list = await asCliError(() => restoreDismissedRequest(key));
            return { exitCode: 0, stdout: `Put the review request of ${label} back under ${list}.\n` };
          },
        }),
        delete: cliCommand({
          summary: "Permanently delete an archived review and its thread (--archived: every archived review)",
          positionals: [{ name: "threadId", description: "The review's thread id, from `bb pr-reviews list`" }],
          options: {
            archived: { type: "boolean", description: "Delete every archived review" },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run({ positionals, options }) {
            const { threadId } = positionals;
            if ((threadId === undefined) === (options.archived !== true)) {
              throw new PluginCliError("Pass either a review's thread id or --archived", { code: "invalid_arguments" });
            }
            if (threadId !== undefined) {
              const review = getReview(threadId);
              if (review === null) throw new PluginCliError(`No review for thread ${threadId}`, { code: "not_found" });
              const refusal = await deleteReview(threadId);
              if (refusal !== null) throw new PluginCliError(refusal, { code: "not_archived" });
              const deleted = [{ threadId, repo: review.repo, number: review.number }];
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify({ deleted, errors: [] }, null, 2)}\n` };
              return { exitCode: 0, stdout: `Deleted the review of ${review.repo}#${review.number} (${threadId}).\n` };
            }
            const result = await deleteArchivedReviews();
            const exitCode = result.errors.length > 0 ? 1 : 0;
            const deleted = result.deleted.map((review) => ({
              threadId: review.threadId,
              repo: review.repo,
              number: review.number,
            }));
            if (options.json) {
              return { exitCode, stdout: `${JSON.stringify({ deleted, errors: result.errors }, null, 2)}\n` };
            }
            const lines = [
              ...deleted.map((review) => `Deleted the review of ${review.repo}#${review.number} (${review.threadId}).`),
              ...result.errors,
            ];
            return { exitCode, stdout: `${lines.length === 0 ? "No archived reviews." : lines.join("\n")}\n` };
          },
        }),
        "config show": cliCommand({
          summary: "Print the watcher's configuration as JSON",
          async run() {
            return { exitCode: 0, stdout: `${JSON.stringify(await loadConfig(), null, 2)}\n` };
          },
        }),
        "config set": cliCommand({
          summary: "Merge top-level keys from a JSON object into the configuration",
          options: {
            value: {
              type: "string",
              required: true,
              description: "A JSON object of top-level config keys, e.g. '{\"autoStart\":true}'",
            },
          },
          async run({ options }) {
            let patch: unknown;
            try {
              patch = JSON.parse(options.value);
            } catch (error) {
              throw new PluginCliError(`--value is not JSON: ${errorMessage(error)}`, { code: "invalid_json" });
            }
            if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
              throw new PluginCliError("--value must be a JSON object", { code: "invalid_value" });
            }
            const parsed = configSchema.safeParse({ ...(await loadConfig()), ...patch });
            if (!parsed.success) {
              throw new PluginCliError(
                parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
                { code: "invalid_config" },
              );
            }
            const saved = await saveConfig(parsed.data);
            return { exitCode: 0, stdout: `${JSON.stringify(saved, null, 2)}\n` };
          },
        }),
      },
    }),
  );

  bb.log.info("loaded");
}
