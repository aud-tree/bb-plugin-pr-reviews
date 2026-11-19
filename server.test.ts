import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";

type Thread = { archived: boolean } | "deleted";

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
