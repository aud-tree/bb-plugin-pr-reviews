import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";
import type { PullRequest } from "./shared.ts";

type Thread = { archived: boolean } | "deleted";

describe("pending review requests", () => {
  let fake: FakePluginHost;
  let threads: Map<string, Thread>;
  let requested: PullRequest[];
  let failSpawn: boolean;

  const pr = (number: number): PullRequest => ({
    repo: "intellum/exceed",
    number,
    author: "someone",
    title: `PR ${number}`,
    url: `https://github.com/intellum/exceed/pull/${number}`,
    isDraft: false,
  });

  beforeEach(async () => {
    threads = new Map();
    requested = [];
    failSpawn = false;
    fake = createFakePluginHost({
      pluginId: "pr-reviews",
      sdk: {
        system: { config: () => ({ primaryHostId: "host_1" }) },
        projects: {
          list: () => [
            {
              id: "proj_1",
              name: "exceed",
              gitRemoteUrl: "git@github.com:intellum/exceed.git",
              sources: [{ hostId: "host_1", path: "/code/exceed", isDefault: true }],
            },
          ],
        },
        threadSections: {
          list: () => [],
          create: () => ({ id: "sec_1" }),
        },
        threads: {
          spawn: () => {
            if (failSpawn) throw new Error("bb could not spawn the thread");
            const id = `thr_${threads.size + 1}`;
            threads.set(id, { archived: false });
            return { id };
          },
          get: ({ threadId }) => {
            const thread = threads.get(threadId);
            if (thread === undefined || thread === "deleted") throw new Error(`thread ${threadId} not found`);
            return { deletedAt: null, archivedAt: thread.archived ? 1 : null, runtime: { displayStatus: "idle" } };
          },
        },
      },
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "searchRequestedPrs") return { prs: requested };
        if (method === "pullRequestFiles") {
          return {
            headSha: "head123",
            files: [{ path: "a.rb", previousPath: null, status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@" }],
          };
        }
        if (method === "pullRequestStates") {
          const { prs } = input as { prs: { repo: string; number: number }[] };
          return { states: prs.map((entry) => ({ ...entry, state: "open", error: null })) };
        }
        throw new Error(`unexpected host call ${method}`);
      },
    });
    await plugin(fake.bb);
  });

  afterEach(() => fake.harness.dispose());

  const setConfig = (config: Record<string, unknown>) => fake.bb.storage.kv.set("config", config);
  const check = () => fake.harness.callRpc("poll_run", { dryRun: false }) as Promise<{ outcome: string; lines: string[] }>;
  const pendingKeys = async () => {
    const { requests } = (await fake.harness.callRpc("pending_list", null)) as { requests: { prKey: string }[] };
    return requests.map((request) => request.prKey).sort();
  };
  const dismissedKeys = async () => {
    const { dismissed } = (await fake.harness.callRpc("pending_list", null)) as { dismissed: { prKey: string }[] };
    return dismissed.map((request) => request.prKey).sort();
  };
  const reviewIds = async () => {
    const { reviews } = (await fake.harness.callRpc("reviews_list", null)) as { reviews: { threadId: string }[] };
    return reviews.map((review) => review.threadId).sort();
  };
  const spawnCalls = () => fake.harness.sdk.callsTo("threads.spawn").map(([args]) => args);

  it("lists new requests as pending without starting them, and drops ones no longer requested", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1), pr(2)];

    const first = await check();

    assert.equal(first.outcome, "ok");
    assert.deepEqual(first.lines, [
      "Listed intellum/exceed#1 as pending (someone: PR 1).",
      "Listed intellum/exceed#2 as pending (someone: PR 2).",
    ]);
    assert.deepEqual(spawnCalls(), []);
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#1", "intellum/exceed#2"]);

    requested = [pr(2)];
    const second = await check();

    assert.deepEqual(second.lines, ["Checked 1 review request(s); nothing new to list."]);
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#2"]);
  });

  describe("in quiet hours", () => {
    const everyDay = [0, 1, 2, 3, 4, 5, 6];
    const searches = () =>
      fake.harness.experimental_hostRpcCalls.filter((call) => call.method === "searchRequestedPrs").length;

    it("searches in neither a scheduled check nor a dry run, whether or not reviews start automatically", async () => {
      requested = [pr(1)];
      for (const autoStart of [false, true]) {
        await setConfig({ autoStart, quietDays: everyDay });

        await fake.harness.runSchedule("poll");
        const dryRun = (await fake.harness.callRpc("poll_run", { dryRun: true })) as { outcome: string; lines: string[] };

        assert.equal(dryRun.outcome, "quiet");
        assert.match(dryRun.lines.at(-1) ?? "", /^No search for review requests now: \w+day is a quiet day\.$/u);
      }
      assert.equal(searches(), 0);
      assert.deepEqual(await pendingKeys(), []);
      assert.deepEqual(spawnCalls(), []);
    });

    it("searches on Check now, listing requests as pending even when reviews start automatically", async () => {
      await setConfig({ autoStart: true, quietDays: everyDay });
      requested = [pr(1)];

      const report = await check();

      assert.equal(report.outcome, "ok");
      assert.equal(searches(), 1);
      assert.match(report.lines[0], /^New requests wait under Pending instead of starting: /u);
      assert.deepEqual(await pendingKeys(), ["intellum/exceed#1"]);
      assert.deepEqual(spawnCalls(), []);
    });
  });

  it("starts a pending request's review thread and takes it off Pending", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    assert.deepEqual(await fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }), { threadId: "thr_1" });

    const [spawned] = spawnCalls() as Record<string, unknown>[];
    assert.equal(spawned.projectId, "proj_1");
    assert.equal(spawned.sectionId, "sec_1");
    assert.equal(spawned.prompt, "/code-review xhigh 1");
    assert.deepEqual(spawned.environment, {
      type: "provider",
      environmentProviderId: "pr-review-worktree",
      inputs: { repo: "intellum/exceed", number: 1, worktreeScript: null },
      machine: { type: "existing", hostId: "host_1" },
    });
    assert.deepEqual(await pendingKeys(), []);
    assert.deepEqual(await reviewIds(), ["thr_1"]);

    // The live review keeps the next check from listing the request again.
    await check();
    assert.deepEqual(await pendingKeys(), []);
    await assert.rejects(
      fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }),
      /no longer pending/u,
    );
    assert.equal(spawnCalls().length, 1);
  });

  it("starts the pending requests and empties Pending once reviews start automatically", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    await setConfig({ autoStart: true });
    const report = await check();

    assert.deepEqual(report.lines, ["Started a review of intellum/exceed#1 in thread thr_1."]);
    assert.deepEqual(await pendingKeys(), []);
    assert.deepEqual(await reviewIds(), ["thr_1"]);
  });

  it("reads a config saved with the setting's earlier name, enabled", async () => {
    await setConfig({ enabled: true });

    const config = (await fake.harness.callRpc("config_get", null)) as Record<string, unknown>;

    assert.equal(config.autoStart, true);
    assert.equal("enabled" in config, false);
  });

  it("keeps a dismissed request off Pending and unstarted until it no longer requests review", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    assert.deepEqual(await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#1" }), { ok: true });
    assert.deepEqual(await pendingKeys(), []);
    assert.deepEqual(await dismissedKeys(), ["intellum/exceed#1"]);

    assert.deepEqual((await check()).lines, ["Checked 1 review request(s); nothing new to list."]);
    const dryRun = (await fake.harness.callRpc("poll_run", { dryRun: true })) as { lines: string[] };
    assert.deepEqual(dryRun.lines, ["intellum/exceed#1 was dismissed."]);
    await assert.rejects(fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }), /is dismissed/u);

    await setConfig({ autoStart: true });
    await check();
    assert.deepEqual(spawnCalls(), []);
    assert.deepEqual(await pendingKeys(), []);

    // A merged or closed PR, or one that stops requesting review, drops out of the search: the dismissed request is
    // forgotten, so a later request is listed again.
    await setConfig({ autoStart: false });
    requested = [];
    await check();
    assert.deepEqual(await dismissedKeys(), []);
    requested = [pr(1)];
    assert.deepEqual((await check()).lines, ["Listed intellum/exceed#1 as pending (someone: PR 1)."]);
  });

  it("restores a dismissed request, but not one that stopped requesting review", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#1" });
    assert.deepEqual(await fake.harness.callRpc("pending_restore", { prKey: "intellum/exceed#1" }), { ok: true });
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#1"]);

    await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#1" });
    requested = [];
    await check();
    await assert.rejects(
      fake.harness.callRpc("pending_restore", { prKey: "intellum/exceed#1" }),
      /no longer requests your review/u,
    );
  });

  it("loads a pending or dismissed request's diff, with no reviewed commit", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();
    await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#1" });

    const result = (await fake.harness.callRpc("pending_files", { prKey: "intellum/exceed#1" })) as Record<string, unknown>;

    assert.equal(result.headSha, "head123");
    assert.equal(result.reviewedSha, null);
    assert.deepEqual(
      (result.files as { path: string }[]).map((file) => file.path),
      ["a.rb"],
    );
    await assert.rejects(fake.harness.callRpc("pending_files", { prKey: "intellum/exceed#2" }), /no longer listed/u);
  });

  it("starts a pending request from the CLI", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    assert.deepEqual(await fake.harness.runCli(["pending"]), {
      exitCode: 0,
      stdout: "intellum/exceed#1  someone  PR 1\n",
      stderr: "",
    });
    assert.deepEqual(await fake.harness.runCli(["start", "intellum/exceed#1"]), {
      exitCode: 0,
      stdout: "Started a review of intellum/exceed#1 in thread thr_1.\n",
      stderr: "",
    });
    const again = await fake.harness.runCli(["start", "intellum/exceed#1"]);
    assert.equal(again.exitCode, 1);
    assert.match(again.stderr, /no longer pending/u);
  });

  it("keeps a request whose automatic start failed under Pending, where it can be started", async () => {
    await setConfig({ autoStart: true });
    requested = [pr(1)];
    failSpawn = true;

    const report = await check();

    assert.equal(report.outcome, "error");
    assert.deepEqual(report.lines, ["Could not start a review of intellum/exceed#1: bb could not spawn the thread"]);
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#1"]);

    // The next check waits out the retry interval and leaves it listed.
    failSpawn = false;
    await check();
    assert.equal(spawnCalls().length, 1);
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#1"]);

    assert.deepEqual(await fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }), { threadId: "thr_1" });
    assert.deepEqual(await pendingKeys(), []);
  });

  it("dismisses and restores a pending request from the CLI", async () => {
    await setConfig({ autoStart: false });
    requested = [pr(1)];
    await check();

    assert.deepEqual(await fake.harness.runCli(["dismiss", "intellum/exceed#1"]), {
      exitCode: 0,
      stdout: "Dismissed the review request of intellum/exceed#1.\n",
      stderr: "",
    });
    assert.deepEqual(await pendingKeys(), []);
    assert.equal((await fake.harness.runCli(["pending", "--dismissed"])).stdout, "intellum/exceed#1  someone  PR 1\n");

    assert.deepEqual(await fake.harness.runCli(["restore", "intellum/exceed#1"]), {
      exitCode: 0,
      stdout: "Put the review request of intellum/exceed#1 back under Pending.\n",
      stderr: "",
    });
    assert.deepEqual(await pendingKeys(), ["intellum/exceed#1"]);
    assert.deepEqual(await dismissedKeys(), []);
  });

  describe("requests outside the filters", () => {
    const everyDay = [0, 1, 2, 3, 4, 5, 6];
    const exceed = { repo: "intellum/exceed", projectId: null, worktreeScript: null, prompt: null, execution: null };
    const uikit = { ...exceed, repo: "intellum/uikit" };
    const request = (number: number, author: string, repo = "intellum/exceed"): PullRequest => ({
      ...pr(number),
      author,
      repo,
      url: `https://github.com/${repo}/pull/${number}`,
    });
    const searchInputs = () =>
      fake.harness.experimental_hostRpcCalls.filter((call) => call.method === "searchRequestedPrs").map((call) => call.input);
    /** Pending and dismissed keys, and each outside request's key with the filters it falls outside of. */
    const lists = async () => {
      type Listed = { prKey: string; filters?: string[] };
      const { requests, dismissed, outside } = (await fake.harness.callRpc("pending_list", null)) as Record<
        "requests" | "dismissed" | "outside",
        Listed[]
      >;
      const keys = (listed: Listed[]) => listed.map((entry) => entry.prKey).sort();
      return {
        pending: keys(requests),
        dismissed: keys(dismissed),
        outside: Object.fromEntries(outside.map((entry) => [entry.prKey, entry.filters])),
      };
    };
    /** Saves settings the way the settings form does. */
    const saveConfig = async (change: Record<string, unknown>) => {
      const config = (await fake.harness.callRpc("config_get", null)) as Record<string, unknown>;
      return fake.harness.callRpc("config_save", { ...config, ...change });
    };

    it("lists them on their own and never starts them, even when reviews start automatically", async () => {
      await setConfig({ autoStart: true, authors: ["someone"], repos: [exceed] });
      requested = [
        request(1, "someone"),
        request(2, "stranger"),
        request(3, "someone", "intellum/uikit"),
        request(4, "stranger", "intellum/uikit"),
      ];

      const report = await check();

      assert.deepEqual(report.lines, [
        "Started a review of intellum/exceed#1 in thread thr_1.",
        "Listed intellum/exceed#2 under Outside filters (stranger: PR 2): stranger is not in Authors.",
        "Listed intellum/uikit#3 under Outside filters (someone: PR 3): intellum/uikit is not in the Repositories filter.",
        "Listed intellum/uikit#4 under Outside filters (stranger: PR 4): stranger is not in Authors and intellum/uikit is not in the Repositories filter.",
      ]);
      // The search leaves out Repositories, so requests in other repositories turn up.
      assert.deepEqual(searchInputs(), [{ includeTeamRequests: false }]);
      assert.deepEqual(await lists(), {
        pending: [],
        dismissed: [],
        outside: { "intellum/exceed#2": ["authors"], "intellum/uikit#3": ["repos"], "intellum/uikit#4": ["authors", "repos"] },
      });

      assert.deepEqual((await check()).lines, ["Checked 4 review request(s); nothing new to start."]);
      assert.equal(spawnCalls().length, 1);

      // One that no longer requests review is forgotten.
      requested = [request(1, "someone"), request(2, "stranger")];
      await check();
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: { "intellum/exceed#2": ["authors"] } });
    });

    it("applies the overrides of a repository that isn't in the filter, which doesn't narrow the filter either", async () => {
      const execution = { providerId: "codex", model: "gpt-5", reasoningLevel: "high" };
      const overridesOnly = { ...exceed, inFilter: false, prompt: "/review {repo}#{number}", execution };
      await setConfig({ autoStart: true, repos: [uikit, overridesOnly] });
      requested = [request(1, "someone"), request(2, "someone")];

      assert.deepEqual((await check()).lines, [
        "Listed intellum/exceed#1 under Outside filters (someone: PR 1): intellum/exceed is not in the Repositories filter.",
        "Listed intellum/exceed#2 under Outside filters (someone: PR 2): intellum/exceed is not in the Repositories filter.",
      ]);
      assert.deepEqual(spawnCalls(), []);

      // Started by hand from Outside filters, it gets its repository's overrides.
      await fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" });
      // With uikit gone, no entry is in the filter, so it lets every repository through and the other request starts.
      await saveConfig({ repos: [overridesOnly] });
      const spawned = spawnCalls().map((call) => {
        const { prompt, providerId, model, reasoningLevel } = call as Record<string, unknown>;
        return { prompt, providerId, model, reasoningLevel };
      });
      assert.deepEqual(spawned, [
        { prompt: "/review intellum/exceed#1", ...execution },
        { prompt: "/review intellum/exceed#2", ...execution },
      ]);
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: {} });
    });

    it("starts one on request from the page or the CLI", async () => {
      await setConfig({ autoStart: false, authors: ["someone"] });
      requested = [request(1, "stranger"), request(2, "stranger")];
      await check();

      assert.deepEqual(await fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }), { threadId: "thr_1" });
      const [spawned] = spawnCalls() as Record<string, unknown>[];
      assert.equal(spawned.prompt, "/code-review xhigh 1");
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: { "intellum/exceed#2": ["authors"] } });

      const files = (await fake.harness.callRpc("pending_files", { prKey: "intellum/exceed#2" })) as { headSha: string };
      assert.equal(files.headSha, "head123");

      assert.deepEqual(await fake.harness.runCli(["pending", "--outside"]), {
        exitCode: 0,
        stdout: "intellum/exceed#2  stranger  PR 2  (stranger is not in Authors)\n",
        stderr: "",
      });
      assert.equal(
        (await fake.harness.runCli(["start", "intellum/exceed#2"])).stdout,
        "Started a review of intellum/exceed#2 in thread thr_2.\n",
      );

      // Their live reviews keep the next check from listing them again.
      await check();
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: {} });
    });

    it("dismisses one until it no longer requests review, and moves it back to Outside filters", async () => {
      await setConfig({ autoStart: false, authors: ["someone"] });
      requested = [request(1, "stranger")];
      await check();

      assert.deepEqual(await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#1" }), { ok: true });
      const { dismissed } = (await fake.harness.callRpc("pending_list", null)) as { dismissed: { filters: string[] }[] };
      assert.deepEqual(dismissed.map((entry) => entry.filters), [["authors"]]);
      assert.deepEqual(await lists(), { pending: [], dismissed: ["intellum/exceed#1"], outside: {} });
      await assert.rejects(fake.harness.callRpc("pending_start", { prKey: "intellum/exceed#1" }), /is dismissed/u);
      assert.equal(
        (await fake.harness.runCli(["pending", "--dismissed"])).stdout,
        "intellum/exceed#1  stranger  PR 1  (stranger is not in Authors)\n",
      );

      // Checks keep it dismissed.
      const dryRun = (await fake.harness.callRpc("poll_run", { dryRun: true })) as { lines: string[] };
      assert.deepEqual(dryRun.lines, ["intellum/exceed#1 was dismissed."]);
      assert.deepEqual((await check()).lines, ["Checked 1 review request(s); nothing new to list."]);
      assert.deepEqual(await lists(), { pending: [], dismissed: ["intellum/exceed#1"], outside: {} });

      assert.deepEqual(await fake.harness.runCli(["restore", "intellum/exceed#1"]), {
        exitCode: 0,
        stdout: "Put the review request of intellum/exceed#1 back under Outside filters.\n",
        stderr: "",
      });
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: { "intellum/exceed#1": ["authors"] } });
      assert.deepEqual(await fake.harness.runCli(["dismiss", "intellum/exceed#1"]), {
        exitCode: 0,
        stdout: "Dismissed the review request of intellum/exceed#1.\n",
        stderr: "",
      });

      // Forgotten once it no longer requests review, so a later request is listed again.
      requested = [];
      await check();
      requested = [request(1, "stranger")];
      await check();
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: { "intellum/exceed#1": ["authors"] } });
    });

    it("moves requests between Pending and Outside filters as soon as the filters change, keeping a dismissal", async () => {
      await setConfig({ autoStart: false, authors: ["someone"] });
      requested = [request(1, "someone"), request(2, "stranger")];
      await check();
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#1"], dismissed: [], outside: { "intellum/exceed#2": ["authors"] } });

      await saveConfig({ authors: ["Stranger"] });
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#2"], dismissed: [], outside: { "intellum/exceed#1": ["authors"] } });

      // A dismissed request stays dismissed whichever list the filters would put it in.
      await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#2" });
      await saveConfig({ repos: [uikit] });
      assert.deepEqual(await lists(), {
        pending: [],
        dismissed: ["intellum/exceed#2"],
        outside: { "intellum/exceed#1": ["authors", "repos"] },
      });
      await saveConfig({ authors: [], repos: [] });
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#1"], dismissed: ["intellum/exceed#2"], outside: {} });

      assert.equal(searchInputs().length, 1);
      assert.deepEqual(spawnCalls(), []);
      // The next check agrees.
      assert.deepEqual((await check()).lines, ["Checked 2 review request(s); nothing new to list."]);
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#1"], dismissed: ["intellum/exceed#2"], outside: {} });
    });

    it("starts a request the new filters take in at once while reviews start automatically", async () => {
      await setConfig({ autoStart: true, authors: ["someone"] });
      requested = [request(1, "stranger"), request(2, "other")];
      await check();
      assert.deepEqual(spawnCalls(), []);

      await saveConfig({ authors: ["someone", "stranger"] });

      assert.equal(spawnCalls().length, 1);
      assert.deepEqual(await reviewIds(), ["thr_1"]);
      assert.deepEqual(await lists(), { pending: [], dismissed: [], outside: { "intellum/exceed#2": ["authors"] } });
      assert.equal(searchInputs().length, 1);

      // One whose start fails waits under Pending.
      failSpawn = true;
      await saveConfig({ authors: [] });
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#2"], dismissed: [], outside: {} });
    });

    it("lists a request the new filters take in under Pending in quiet hours, and starts no dismissed one", async () => {
      await setConfig({ autoStart: true, authors: ["someone"], quietDays: everyDay });
      requested = [request(1, "stranger"), request(2, "someone")];
      await check();
      await fake.harness.callRpc("pending_dismiss", { prKey: "intellum/exceed#2" });

      await saveConfig({ authors: [] });
      assert.deepEqual(spawnCalls(), []);
      assert.deepEqual(await lists(), { pending: ["intellum/exceed#1"], dismissed: ["intellum/exceed#2"], outside: {} });

      // Once quiet hours end, saving settings starts what the next check would.
      await saveConfig({ quietDays: [] });
      assert.equal(spawnCalls().length, 1);
      assert.deepEqual(await lists(), { pending: [], dismissed: ["intellum/exceed#2"], outside: {} });
    });
  });
});

describe("deleting reviews", () => {
  let fake: FakePluginHost;
  let threads: Map<string, Thread>;
  let failDelete: Set<string>;

  beforeEach(async () => {
    threads = new Map();
    failDelete = new Set();
    fake = createFakePluginHost({
      pluginId: "pr-reviews",
      sdk: {
        threads: {
          get: ({ threadId }) => {
            const thread = threads.get(threadId);
            if (thread === undefined || thread === "deleted") throw new Error(`thread ${threadId} not found`);
            return {
              deletedAt: null,
              archivedAt: thread.archived ? 1 : null,
              runtime: { displayStatus: "idle" },
            };
          },
          delete: ({ threadId }) => {
            if (failDelete.has(threadId)) throw new Error("the thread has child threads");
            threads.set(threadId, "deleted");
            return { ok: true };
          },
        },
      },
    });
    await plugin(fake.bb);
  });

  afterEach(() => fake.harness.dispose());

  async function seed(threadId: string, number: number, thread: Thread) {
    threads.set(threadId, thread);
    const now = Date.now();
    const review = {
      threadId,
      prKey: `intellum/exceed#${number}`,
      repo: "intellum/exceed",
      number,
      title: `PR ${number}`,
      author: "someone",
      url: `https://github.com/intellum/exceed/pull/${number}`,
      projectId: "proj_1",
      hostId: "host_1",
      headSha: "abc123",
      createdAt: now,
      updatedAt: now,
      draft: null,
      event: "COMMENT",
      posts: [],
      archived: thread !== "deleted" && thread.archived,
    };
    fake.bb.storage
      .database()
      .prepare("INSERT INTO reviews (thread_id, pr_key, created_at, data) VALUES (?, ?, ?, ?)")
      .run(threadId, review.prKey, now, JSON.stringify(review));
    await fake.bb.storage.kv.set(`head:${threadId}`, "abc123");
  }

  async function listedIds(): Promise<string[]> {
    const { reviews } = (await fake.harness.callRpc("reviews_list", null)) as { reviews: { threadId: string }[] };
    return reviews.map((review) => review.threadId).sort();
  }

  const deleteCalls = () => fake.harness.sdk.callsTo("threads.delete").map(([args]) => args);

  it("deletes an archived review's thread without confirming child threads, and forgets the review", async () => {
    await seed("thr_archived", 1, { archived: true });

    assert.deepEqual(await fake.harness.callRpc("review_delete", { threadId: "thr_archived" }), { ok: true });

    assert.deepEqual(deleteCalls(), [{ threadId: "thr_archived", childThreadsConfirmed: false }]);
    assert.deepEqual(await listedIds(), []);
    assert.equal((await fake.bb.storage.kv.get("head:thr_archived")) ?? null, null);
  });

  it("refuses to delete a review whose thread is not archived", async () => {
    await seed("thr_live", 2, { archived: false });

    await assert.rejects(fake.harness.callRpc("review_delete", { threadId: "thr_live" }), /archive it first/u);

    assert.deepEqual(deleteCalls(), []);
    assert.deepEqual(await listedIds(), ["thr_live"]);
  });

  it("forgets a review whose thread is already gone without deleting anything in bb", async () => {
    await seed("thr_gone", 3, "deleted");

    await fake.harness.callRpc("review_delete", { threadId: "thr_gone" });

    assert.deepEqual(deleteCalls(), []);
    assert.deepEqual(await listedIds(), []);
  });

  it("deletes every archived review, keeps live ones, and reports a delete bb refuses", async () => {
    await seed("thr_archived", 1, { archived: true });
    await seed("thr_live", 2, { archived: false });
    await seed("thr_gone", 3, "deleted");
    await seed("thr_parent", 4, { archived: true });
    failDelete.add("thr_parent");

    const result = await fake.harness.callRpc("reviews_delete_archived", null);

    assert.deepEqual(result, {
      deleted: 2,
      errors: ["Could not delete the review of intellum/exceed#4: the thread has child threads"],
    });
    assert.deepEqual(await listedIds(), ["thr_live", "thr_parent"]);
  });

  it("deletes from the CLI by thread id or with --archived, and refuses a live review", async () => {
    await seed("thr_archived", 1, { archived: true });
    await seed("thr_live", 2, { archived: false });
    await seed("thr_other", 3, { archived: true });

    assert.deepEqual(await fake.harness.runCli(["delete", "thr_archived"]), {
      exitCode: 0,
      stdout: "Deleted the review of intellum/exceed#1 (thr_archived).\n",
      stderr: "",
    });

    const refused = await fake.harness.runCli(["delete", "thr_live"]);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /archive it first/u);

    const both = await fake.harness.runCli(["delete", "thr_other", "--archived"]);
    assert.equal(both.exitCode, 1);
    assert.match(both.stderr, /either a review's thread id or --archived/u);

    assert.deepEqual(await fake.harness.runCli(["delete", "--archived"]), {
      exitCode: 0,
      stdout: "Deleted the review of intellum/exceed#3 (thr_other).\n",
      stderr: "",
    });
    assert.deepEqual(await listedIds(), ["thr_live"]);
  });
});
