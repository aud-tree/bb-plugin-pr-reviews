// Host entry: runs on the machine that holds the checkouts, with the user's PATH.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  experimental_defineHostEntry,
  experimental_killProcessesWithCwdUnder,
} from "@get-bb/plugin-sdk/host";
import { hostContract } from "./host-contract.js";
import type { PrFile, PullRequest } from "./shared.js";

const MINUTE = 60_000;

interface RunOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  input?: string;
}

function clean(output: string): string {
  const text = output.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[A-Za-z]/gu, "");
  // Drop git's progress counters, which only bury the error.
  const lines = text
    .split(/[\r\n]+/u)
    .filter((line) => line.trim() !== "" && !/\d+% \(\d+\/\d+\)/u.test(line));
  return lines.slice(-20).join("\n");
}

function run(command: string, args: readonly string[], options: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, TERM: "dumb", GH_PROMPT_DISABLED: "1" },
      },
      (error, stdout, stderr) => {
        if (error) {
          const output = clean(`${stdout}\n${stderr}`);
          reject(
            new Error(
              `${[command, ...args].join(" ")} failed (${error.message.split("\n")[0]})${output ? `:\n${output}` : ""}`,
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

let hasDirenv: Promise<boolean> | null = null;
function direnvAvailable(): Promise<boolean> {
  hasDirenv ??= run("direnv", ["version"], { timeoutMs: 10_000 }).then(
    () => true,
    () => false,
  );
  return hasDirenv;
}

/**
 * Runs a command with the checkout's direnv environment, as a session in the
 * checkout would have it: git hooks that `worktree add` runs can need the
 * checkout's toolchain (exceed's Overcommit post-checkout needs its Ruby).
 */
async function runInCheckoutEnv(
  checkout: string,
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<string> {
  if (await direnvAvailable()) {
    return run("direnv", ["exec", checkout, command, ...args], { ...options, cwd: checkout });
  }
  return run(command, args, { ...options, cwd: checkout });
}

async function isWorktree(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  try {
    const inside = await run("git", ["-C", path, "rev-parse", "--is-inside-work-tree"], {
      timeoutMs: 30_000,
    });
    return inside.trim() === "true";
  } catch {
    return false;
  }
}

/** `review-<n>` beside the checkout, or `review-<n>-2` and up when that is taken. */
function freeWorktreeName(checkout: string, number: number): { name: string; path: string } {
  for (let attempt = 1; ; attempt += 1) {
    const name = attempt === 1 ? `review-${number}` : `review-${number}-${attempt}`;
    const path = join(dirname(checkout), `${basename(checkout)}-${name}`);
    if (!existsSync(path)) return { name, path };
  }
}

/**
 * Removes the worktree with the script when there is one, and with git when
 * the script fails: a script's own clean-up (dropping a test database through
 * the app) can need the very toolchain whose failure left the worktree broken.
 */
async function forceRemove(
  checkout: string,
  path: string,
  worktreeScript: string | null,
  signal: AbortSignal,
): Promise<string> {
  await experimental_killProcessesWithCwdUnder({ directories: [path] });
  let scriptFailure = "";
  if (worktreeScript) {
    try {
      return await runInCheckoutEnv(checkout, expandHome(worktreeScript), ["remove", path, "--force"], {
        timeoutMs: 5 * MINUTE,
        signal,
      });
    } catch (error) {
      if (!existsSync(path)) throw error;
      scriptFailure = `${error instanceof Error ? error.message : String(error)}\nRemoved it with git worktree instead; anything else the script sets up for a worktree may be left behind.\n`;
    }
  }
  const output = await run("git", ["-C", checkout, "worktree", "remove", "--force", path], {
    timeoutMs: 5 * MINUTE,
    signal,
  });
  return scriptFailure + output;
}

interface SearchResult {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  author: { login: string };
  repository: { nameWithOwner: string };
}

interface GithubFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async searchRequestedPrs({ includeTeamRequests, repos }, { signal }) {
      // `review-requested` also matches requests sent to your teams; `user-review-requested` only direct ones.
      const qualifier = includeTeamRequests ? "review-requested:@me" : "user-review-requested:@me";
      // gh's advanced search ANDs `repo:` qualifiers written in the query; `--repo` flags it ORs.
      const output = await run(
        "gh",
        [
          "search",
          "prs",
          qualifier,
          "archived:false",
          ...[...repos].sort().flatMap((repo) => ["--repo", repo]),
          "--state",
          "open",
          "--json",
          "number,repository,author,title,url,isDraft",
          "--limit",
          "200",
        ],
        { timeoutMs: 2 * MINUTE, signal },
      );
      const prs: PullRequest[] = (JSON.parse(output) as SearchResult[]).map((pr) => ({
        repo: pr.repository.nameWithOwner,
        number: pr.number,
        author: pr.author.login,
        title: pr.title,
        url: pr.url,
        isDraft: pr.isDraft,
      }));
      return { prs };
    },

    async createWorktree({ checkout, number, previousPath, worktreeScript }, { signal }) {
      if (previousPath !== null && (await isWorktree(previousPath))) {
        const headSha = await run("git", ["-C", previousPath, "rev-parse", "HEAD"], {
          timeoutMs: 30_000,
          signal,
        });
        return { path: previousPath, headSha: headSha.trim(), log: `Reused ${previousPath}` };
      }
      const ref = `refs/pr-review/${number}`;
      await run(
        "git",
        ["-C", checkout, "fetch", "--quiet", "origin", `+refs/pull/${number}/head:${ref}`],
        { timeoutMs: 5 * MINUTE, signal },
      );
      try {
        const headSha = (
          await run("git", ["-C", checkout, "rev-parse", ref], { timeoutMs: 30_000, signal })
        ).trim();
        const { name, path } = freeWorktreeName(checkout, number);
        let log: string;
        try {
          log = worktreeScript
            ? await runInCheckoutEnv(
                checkout,
                expandHome(worktreeScript),
                ["new", name, "--detach", ref],
                { timeoutMs: 20 * MINUTE, signal },
              )
            : await runInCheckoutEnv(
                checkout,
                "git",
                ["-C", checkout, "worktree", "add", "--detach", path, ref],
                { timeoutMs: 20 * MINUTE, signal },
              );
        } catch (error) {
          if (existsSync(path)) {
            try {
              await forceRemove(checkout, path, worktreeScript, AbortSignal.timeout(10 * MINUTE));
            } catch (cleanup) {
              const reason = cleanup instanceof Error ? cleanup.message : String(cleanup);
              throw new Error(
                `${error instanceof Error ? error.message : String(error)}\n\nThe half-built worktree at ${path} could not be removed: ${reason}`,
              );
            }
          }
          throw error;
        }
        if (!existsSync(path)) {
          throw new Error(
            worktreeScript
              ? `${worktreeScript} new ${name} did not create ${path}; the script must create <checkout>-<name> beside the checkout`
              : `git worktree add did not create ${path}`,
          );
        }
        return { path, headSha, log: clean(log) };
      } finally {
        // The worktree's detached HEAD keeps the commit; the ref only had to last until the worktree existed.
        await run("git", ["-C", checkout, "update-ref", "-d", ref], { timeoutMs: 30_000 }).catch(
          () => undefined,
        );
      }
    },

    async removeWorktree({ checkout, path, worktreeScript }, { signal }) {
      if (!existsSync(path)) {
        await run("git", ["-C", checkout, "worktree", "prune"], { timeoutMs: 60_000 }).catch(
          () => undefined,
        );
        return { removed: true, log: `${path} was already gone` };
      }
      const log = await forceRemove(checkout, path, worktreeScript, signal);
      return { removed: !existsSync(path), log: clean(log) };
    },

    async pullRequestStates({ prs }, { signal }) {
      const states: { repo: string; number: number; state: "open" | "closed" | "merged" | null; error: string | null }[] = [];
      // A few at a time, to stay well inside GitHub's secondary rate limits.
      for (let start = 0; start < prs.length; start += 6) {
        const batch = prs.slice(start, start + 6);
        states.push(
          ...(await Promise.all(
            batch.map(async ({ repo, number }) => {
              try {
                const output = await run(
                  "gh",
                  ["api", `repos/${repo}/pulls/${number}`, "--jq", "[.state, .merged] | @tsv"],
                  { timeoutMs: MINUTE, signal },
                );
                const [state, merged] = output.trim().split("\t");
                return {
                  repo,
                  number,
                  state: merged === "true" ? ("merged" as const) : state === "closed" ? ("closed" as const) : ("open" as const),
                  error: null,
                };
              } catch (error) {
                return { repo, number, state: null, error: error instanceof Error ? error.message : String(error) };
              }
            }),
          )),
        );
      }
      return { states };
    },

    async pullRequestFiles({ repo, number }, { signal }) {
      const [head, lines] = await Promise.all([
        run("gh", ["api", `repos/${repo}/pulls/${number}`, "--jq", ".head.sha"], {
          timeoutMs: MINUTE,
          signal,
        }),
        run("gh", ["api", "--paginate", `repos/${repo}/pulls/${number}/files`, "--jq", ".[]"], {
          timeoutMs: 3 * MINUTE,
          signal,
        }),
      ]);
      const files: PrFile[] = lines
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const file = JSON.parse(line) as GithubFile;
          return {
            path: file.filename,
            previousPath: file.previous_filename ?? null,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            patch: file.patch ?? null,
          };
        });
      return { headSha: head.trim(), files };
    },

    async postReview({ repo, number, payload }, { signal }) {
      const output = await run(
        "gh",
        ["api", `repos/${repo}/pulls/${number}/reviews`, "-X", "POST", "--input", "-"],
        { timeoutMs: 2 * MINUTE, signal, input: JSON.stringify(payload) },
      );
      const review = JSON.parse(output) as { html_url?: string };
      return { url: review.html_url ?? `https://github.com/${repo}/pull/${number}` };
    },
  },
});
