---
name: pr-reviews
description: Check the PR Reviews watcher, run a check for review requests now, list, start, dismiss or restore pending review requests, list, start or dismiss the requests outside its filters, list or delete review threads, or read and change its configuration with `bb pr-reviews`. In a PR review thread, record the proposed review with the pr_review_* tools.
---

# PR Reviews

The PR Reviews plugin checks GitHub every 10 minutes for open pull requests that request the user's review. For each one without a live review thread, it creates a worktree at the PR's head and starts a review thread in it, filed under the "PR Reviews" section, when `autoStart` is on; when it is off, the request waits under Pending on the PR Reviews page until the user starts it there or with `bb pr-reviews start`. The user reads the proposed review on the PR Reviews page or in the thread's "PR review" side-panel tab, approves, edits or removes each part, and posts it from there.

## Commands

- `bb pr-reviews status [--json]`: whether reviews start automatically, whether quiet hours apply now, and the last check.
- `bb pr-reviews poll [--dry-run] [--json]`: check now, like the page's Check now button: it searches in quiet hours too, listing what it finds as pending rather than starting it. `--dry-run` prints what would start or be listed as pending and changes nothing; in quiet hours it searches nothing.
- `bb pr-reviews pending [--dismissed | --outside] [--json]`: the review requests waiting to be started, or with `--dismissed` the dismissed ones, or with `--outside` the ones outside the `authors` or `repos` filter.
- `bb pr-reviews start <owner/name#number> [--json]`: start the review thread of a pending request, or of one outside the filters, as an automatic start would. Ask the user before starting one.
- `bb pr-reviews dismiss <owner/name#number>`: take a request off Pending or Outside filters. Checks skip it, automatic starts included, until it no longer requests review, whatever the filters. Ask the user before dismissing one.
- `bb pr-reviews restore <owner/name#number>`: list a dismissed request again, under Pending or Outside filters as the filters say.
- `bb pr-reviews list [--json]`: review threads, their state, and how much of each draft is approved.
- `bb pr-reviews delete <threadId> [--json]` / `bb pr-reviews delete --archived [--json]`: permanently delete one archived review, or every archived one, with its thread; the conversation can't be recovered. A review that isn't archived is refused. Ask the user before deleting.
- `bb pr-reviews config show`: the configuration as JSON.
- `bb pr-reviews config set --value '<json>'`: merge top-level keys into the configuration, e.g. `--value '{"autoStart":true}'`. With `autoStart` on outside quiet hours, saving starts at once every listed request the filters now take in. Ask the user before turning automatic starts on or changing who or what it reviews.

Configuration keys: `autoStart` (start a review thread for each new request; when false, requests wait as pending), `authors` (GitHub logins; empty means anyone), `repos` (entries of `{repo, inFilter, projectId, worktreeScript, prompt, execution}`, overrides null to inherit; the filter is the entries with `inFilter` true, and with none it lets any repository through; an entry with `inFilter` false only carries overrides, and an entry without `inFilter` is in the filter), `includeTeamRequests`, `quietHours` (`{enabled, start, end}` as HH:MM, an end before the start spans midnight), `quietDays` (0 = Sunday), `worktreeScript` ("" for a plain `git worktree`), `prompt` (with `{number}`, `{repo}`, `{url}`), `execution` (`{providerId, model, reasoningLevel}`), `permissionMode`, `commentPrefix`.

## Behavior worth knowing

- A PR is skipped while it has an unarchived review thread. Archiving the thread (the Archive button on its review, or bb's thread menu) removes its worktree about five minutes later, and a PR that still requests review then gets a new thread, or goes back to Pending, on the next check.
- During quiet hours and quiet days, scheduled checks don't search for review requests at all, whatever `autoStart` says; only Check now (or `bb pr-reviews poll`) does, and it lists new requests as pending instead of starting them. A pending request can be started at any time.
- A request leaves Pending when its review starts, when it is dismissed, when it no longer requests review, or when a check runs with `autoStart` on, which starts it. One whose automatic start fails stays under Pending until a check retries it an hour later.
- A request outside the `authors` or `repos` filter is listed under Outside filters. Nothing starts it but `bb pr-reviews start` or its Start button; it can be dismissed like a pending request. The lists follow the filters as soon as the configuration is saved: a pending request the new filters leave out moves to Outside filters, and one they take in moves to Pending, or starts when `autoStart` is on outside quiet hours. A dismissed request stays dismissed, and a review thread that already started stays put.
- A dismissed request is forgotten, not just hidden, at the first search after its PR is merged or closed or stops requesting review; in quiet hours that is the first check after they end.
- Each check, including quiet hours, archives the idle review threads whose PR was merged or closed. A thread mid-turn waits for a later check.
- A repository's overrides apply whenever one of its requests starts, whether or not its entry is in the filter, so a repository outside the filter can still have its own project, worktree script, prompt and model for requests started from Outside filters.
- Each repository needs a bb project for its checkout, matched by the project's git remote unless the repository's entry names one.
- A worktree script is called as `<script> new review-<n> --detach <ref>` from the checkout, must create `<checkout>-review-<n>` beside it, and is called as `<script> remove <path> --force` on cleanup.
- With `autoStart` on, a PR whose start failed is retried an hour later.

## In a review thread

Review threads get three tools: `pr_review_save_draft` (the whole review), `pr_review_update_draft` (part of it) and `pr_review_get_draft` (what the user sees, with their approvals, edits and removals). Never post a review or comment to GitHub yourself; the user posts from the panel.
