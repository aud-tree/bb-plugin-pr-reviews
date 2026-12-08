import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anchorProblem,
  applyAgentDraft,
  buildReviewPayload,
  configSchema,
  DEFAULT_CONFIG,
  outsideFilters,
  outsideReason,
  postBlocker,
  quietReason,
  renderPrompt,
  type Draft,
  type PrFile,
} from "./shared.ts";

const at = (day: number, time: string) => {
  // 2026-11-15 is a Sunday.
  const [hours, minutes] = time.split(":").map(Number);
  return new Date(2026, 10, 15 + day, hours, minutes);
};

describe("renderPrompt", () => {
  const pr = { number: 42, repo: "intellum/exceed", url: "https://github.com/intellum/exceed/pull/42" };
  it("fills placeholders and keeps doubled braces literal", () => {
    assert.equal(renderPrompt("/audrey-code-review xhigh {number} {{x}} {repo} {url}", pr),
      "/audrey-code-review xhigh 42 {x} intellum/exceed https://github.com/intellum/exceed/pull/42");
  });
  it("rejects unknown placeholders", () => {
    assert.throws(() => renderPrompt("{title}", pr), /Unknown placeholder \{title\}/u);
  });
});

describe("quietReason", () => {
  const config = { quietHours: { enabled: true, start: "17:30", end: "09:00" }, quietDays: [0, 6] };
  it("is quiet across midnight", () => {
    assert.match(quietReason(config, at(1, "18:00")) ?? "", /quiet hours/u);
    assert.match(quietReason(config, at(2, "08:59")) ?? "", /quiet hours/u);
    assert.equal(quietReason(config, at(2, "09:00")), null);
    assert.equal(quietReason(config, at(2, "17:29")), null);
  });
  it("is quiet all day on quiet days", () => {
    assert.match(quietReason(config, at(6, "12:00")) ?? "", /Saturday is a quiet day/u);
    assert.match(quietReason(config, at(0, "12:00")) ?? "", /Sunday/u);
  });
  it("handles a window within one day", () => {
    const lunch = { quietHours: { enabled: true, start: "12:00", end: "13:00" }, quietDays: [] };
    assert.match(quietReason(lunch, at(1, "12:30")) ?? "", /quiet hours/u);
    assert.equal(quietReason(lunch, at(1, "13:00")), null);
  });
  it("ignores disabled quiet hours", () => {
    assert.equal(quietReason({ ...config, quietHours: { ...config.quietHours, enabled: false }, quietDays: [] }, at(1, "23:00")), null);
  });
});

describe("outsideFilters", () => {
  const entry = (repo: string, inFilter = true) => ({
    repo,
    inFilter,
    projectId: null,
    worktreeScript: null,
    prompt: null,
    execution: null,
  });
  const pr = { repo: "Intellum/Exceed", author: "Octocat" };
  it("treats an empty filter as matching anything", () => {
    assert.deepEqual(outsideFilters(pr, { authors: [], repos: [] }), []);
  });
  it("matches logins and repositories without regard to case", () => {
    assert.deepEqual(outsideFilters(pr, { authors: ["octocat"], repos: [entry("intellum/exceed")] }), []);
  });
  it("names each filter the request falls outside of, and why", () => {
    const filters = outsideFilters(pr, { authors: ["hubot"], repos: [entry("intellum/uikit")] });
    assert.deepEqual(filters, ["authors", "repos"]);
    assert.equal(
      outsideReason(pr, filters),
      "Octocat is not in Authors and Intellum/Exceed is not in the Repositories filter",
    );
    assert.equal(outsideReason(pr, ["repos"]), "Intellum/Exceed is not in the Repositories filter");
  });
  it("leaves entries outside the filter out of it, so they only carry overrides", () => {
    // Listed but not in the filter: it lets nothing through, and doesn't narrow an otherwise empty filter.
    assert.deepEqual(outsideFilters(pr, { authors: [], repos: [entry("intellum/exceed", false)] }), []);
    assert.deepEqual(outsideFilters(pr, { authors: [], repos: [entry("intellum/uikit", false)] }), []);
    assert.deepEqual(
      outsideFilters(pr, { authors: [], repos: [entry("intellum/uikit"), entry("intellum/exceed", false)] }),
      ["repos"],
    );
  });
});

describe("configSchema", () => {
  it("accepts the defaults and rejects equal quiet-hour times", () => {
    assert.ok(configSchema.safeParse(DEFAULT_CONFIG).success);
    const bad = { ...DEFAULT_CONFIG, quietHours: { enabled: true, start: "09:00", end: "09:00" } };
    assert.equal(configSchema.safeParse(bad).success, false);
  });
  it("puts a repository saved before In filter existed in the filter", () => {
    const saved = { repo: "intellum/exceed", projectId: null, worktreeScript: null, prompt: null, execution: null };
    const parsed = configSchema.parse({ ...DEFAULT_CONFIG, repos: [saved] });
    assert.equal(parsed.repos[0].inFilter, true);
  });
});

describe("applyAgentDraft", () => {
  const first = applyAgentDraft(
    null,
    {
      replace: true,
      summary: "Looks good overall.",
      upsert: [
        { path: "app/a.rb", line: 10, body: "Nit" },
        { id: "custom", path: "/app/b.rb", line: 5, start_line: 3, body: "Bug" },
      ],
    },
    1,
  );

  it("assigns ids and strips leading slashes", () => {
    assert.deepEqual(first.comments.map((comment) => comment.id), ["c1", "custom"]);
    assert.equal(first.comments[1].path, "app/b.rb");
    assert.equal(first.comments[1].startLine, 3);
    assert.equal(first.summary?.status, "proposed");
  });

  it("keeps the user's decision and edit when the agent resends unchanged text", () => {
    const decided: Draft = structuredClone(first);
    decided.comments[0].status = "approved";
    decided.comments[0].body = "Nit (reworded by the user)";
    decided.comments[0].editedByUser = true;
    decided.summary!.status = "removed";
    const resent = applyAgentDraft(
      decided,
      {
        replace: true,
        summary: "Looks good overall.",
        upsert: [
          { id: "c1", path: "app/a.rb", line: 10, body: "Nit" },
          { id: "custom", path: "app/b.rb", line: 5, start_line: 3, body: "Bug, reworded" },
        ],
      },
      2,
    );
    assert.equal(resent.comments[0].status, "approved");
    assert.equal(resent.comments[0].body, "Nit (reworded by the user)");
    assert.equal(resent.summary?.status, "removed");
    assert.equal(resent.comments[1].status, "proposed");
    assert.equal(resent.comments[1].body, "Bug, reworded");
    assert.equal(resent.revision, 2);
  });

  it("resets an item whose anchor moves", () => {
    const decided: Draft = structuredClone(first);
    decided.comments[0].status = "approved";
    const moved = applyAgentDraft(decided, { replace: false, upsert: [{ id: "c1", path: "app/a.rb", line: 11, body: "Nit" }] }, 2);
    assert.equal(moved.comments[0].status, "proposed");
    assert.equal(moved.comments[0].line, 11);
  });

  it("updates, adds and removes without touching the rest", () => {
    const changed = applyAgentDraft(first, { replace: false, upsert: [{ path: "app/c.rb", line: 1, body: "New" }], remove: ["custom"] }, 3);
    assert.deepEqual(changed.comments.map((comment) => comment.id), ["c1", "c2"]);
    assert.equal(changed.summary?.body, "Looks good overall.");
  });

  it("drops comments a full save leaves out, and an empty summary removes the body", () => {
    const replaced = applyAgentDraft(first, { replace: true, summary: "", upsert: [] }, 4);
    assert.deepEqual(replaced.comments, []);
    assert.equal(replaced.summary, null);
  });
});

describe("buildReviewPayload and postBlocker", () => {
  const draft: Draft = structuredClone(
    applyAgentDraft(
      null,
      {
        replace: true,
        summary: "Body",
        upsert: [
          { path: "a.rb", line: 4, start_line: 2, body: "Multi" },
          { path: "b.rb", line: 9, side: "LEFT", body: "*Written by Claudrey*\n\nAlready signed" },
          { path: "c.rb", line: 1, body: "Undecided" },
        ],
      },
      1,
    ),
  );

  it("blocks posting until something is approved", () => {
    assert.match(postBlocker(draft, "COMMENT") ?? "", /Approve the review body/u);
    assert.match(postBlocker(draft, "REQUEST_CHANGES") ?? "", /approved review body/u);
    assert.equal(postBlocker(draft, "APPROVE"), null);
    assert.match(postBlocker(null, "APPROVE") ?? "", /no draft/u);
  });

  it("posts only approved items, with the prefix once", () => {
    draft.summary!.status = "approved";
    draft.comments[0].status = "approved";
    draft.comments[1].status = "approved";
    assert.equal(postBlocker(draft, "REQUEST_CHANGES"), null);
    const { payload, summaryIncluded, commentIds } = buildReviewPayload(draft, {
      event: "COMMENT",
      headSha: "abc123",
      prefix: "*Written by Claudrey*",
    });
    assert.equal(summaryIncluded, true);
    assert.deepEqual(commentIds, ["c1", "c2"]);
    assert.equal(payload.commit_id, "abc123");
    assert.equal(payload.body, "*Written by Claudrey*\n\nBody");
    assert.deepEqual(payload.comments[0], {
      path: "a.rb",
      line: 4,
      side: "RIGHT",
      start_line: 2,
      start_side: "RIGHT",
      body: "*Written by Claudrey*\n\nMulti",
    });
    assert.equal(payload.comments[1].body, "*Written by Claudrey*\n\nAlready signed");
    assert.equal(payload.comments[1].side, "LEFT");
  });
});

describe("anchorProblem", () => {
  const files: PrFile[] = [
    {
      path: "app/a.rb",
      previousPath: null,
      status: "modified",
      additions: 2,
      deletions: 1,
      patch: "@@ -10,4 +10,5 @@ class A\n ctx\n-old\n+new\n+new2\n ctx\n@@ -40 +41 @@\n-x\n+y",
    },
  ];
  const comment = { path: "app/a.rb", line: 12, startLine: null, side: "RIGHT" as const };
  it("accepts lines inside a hunk", () => {
    assert.equal(anchorProblem(comment, files), null);
    assert.equal(anchorProblem({ ...comment, line: 41 }, files), null);
    assert.equal(anchorProblem({ ...comment, line: 11, side: "LEFT" }, files), null);
  });
  it("flags lines outside the hunks, ranges across hunks, and unknown files", () => {
    assert.match(anchorProblem({ ...comment, line: 20 }, files) ?? "", /outside the diff; its hunks cover 10-14, 41-41/u);
    assert.match(anchorProblem({ ...comment, line: 41, startLine: 12 }, files) ?? "", /outside the diff/u);
    assert.match(anchorProblem({ ...comment, path: "app/z.rb" }, files) ?? "", /not one of the PR's changed files/u);
  });
});
