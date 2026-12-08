# bb-plugin-pr-reviews

A bb plugin that starts a review thread for each pull request that requests
your review, then lets you approve, edit or remove each proposed comment beside
the PR's diff and post the review. See `PLUGIN_OVERVIEW.md` for the user-facing
description and `skills/pr-reviews/SKILL.md` for the CLI.

## Layout

- `server.ts`: the poller (a 10-minute `bb.background.schedule`), the
  `pr-review-worktree` environment provider that builds and removes each
  review's worktree, the `pr_review_*` agent tools, RPC for the app, and the
  `bb pr-reviews` CLI.
- `host.ts` / `host-contract.ts`: runs `gh`, `git` and the worktree script on
  the machine that holds the checkouts.
- `rpc-contract.ts`: the app ↔ server contract. Reads declare tags, and the
  server invalidates them where data changes, so open pages refresh by
  themselves.
- `shared.ts`: config and draft schemas plus the pure logic (quiet hours, how
  an agent's change merges into the user's decisions, the GitHub payload,
  anchor checks). Tested in `shared.test.ts`.
- `server.test.ts`: runs `server.ts` in the SDK's fake plugin host.
  `test/resolve-ts.mjs` lets node load the sources' `.js` imports as `.ts`.
  The tests run on Node 26, which strips the types itself.
- `app.tsx` and `ui/`: the PR Reviews page and its sidebar, the diff tab, the
  thread side-panel tabs, and the settings form.

## Develop

```
npm install                # package.json's allowScripts lets better-sqlite3 fetch its native build
npm run typecheck
npm test                   # after switching Node versions, run `npm rebuild better-sqlite3` first
bb plugin build
bb plugin install .        # once; then `bb plugin dev` rebuilds and reloads on save
```

## Behavior

- No scheduled check searches for review requests during quiet hours or on
  quiet days; Check now (or `bb pr-reviews poll`) is the one exception, and it
  lists what it finds under Pending instead of starting it.
- With `autoStart` on, each check starts a review thread for every new request.
  With it off, each check lists new requests under Pending, and the page's
  Start button (or `bb pr-reviews start`) starts one the same way. A request
  leaves Pending when its review starts, when it no longer requests review, or
  when a check runs with `autoStart` on. A request whose automatic start fails
  waits under Pending until a check retries it an hour later.
- The search covers every repository. A request outside the Authors or
  Repositories filter is listed under **Outside filters** instead (`bb
  pr-reviews pending --outside`). No check or setting ever starts it; its Start
  button (or `bb pr-reviews start`) does, the same way as for a pending one,
  and its Dismiss button hides it the same way too. It doesn't count toward
  the nav badge.
- The Repositories filter is the `repos` entries with `inFilter` on; with none
  on, every repository passes it. An entry with `inFilter` off only carries
  overrides (bb project, worktree script, prompt, model and effort), which
  apply whenever one of its requests starts, including by hand from Outside
  filters. Entries saved before `inFilter` existed are in the filter, and the
  settings form adds new ones with it on.
- Every request without a review thread is stored whatever the filters, and
  each read sorts it into Pending, Dismissed or Outside filters by the filters
  as they stand. Saving settings therefore moves requests between the lists at
  once, without a check. With `autoStart` on outside quiet hours, saving also
  starts every listed request the filters now take in (not dismissed ones), as
  the next check would. A dismissed request stays dismissed whatever the
  filters. A request that already has a review thread is a review, not a
  request, so a filter change leaves it alone.
- Dismissing a request under Pending or Outside filters (the page's Dismiss
  button, or `bb pr-reviews dismiss`) keeps it off both lists and out of
  automatic starts until it no longer requests review. Undo, or the sidebar's
  "Show dismissed" list and the request's "Move back to Pending" or "Move back
  to Outside filters" button (or `bb pr-reviews restore`), lists it again
  wherever the filters put it. The first check after its PR is
  merged or closed or stops requesting review forgets it; a request that comes
  back after that is listed again.
- A PR is skipped while it has an unarchived review thread. Archiving the
  thread (the review page's Archive button, or bb's thread menu) retires its
  environment: bb calls the provider's `remove` after a five-minute grace,
  which force-removes the worktree (through the worktree script when one was
  used, falling back to `git worktree remove --force` if the script fails). A
  PR still requesting review gets a new thread, or goes back to Pending, on the
  next check.
- Each check archives the idle review threads whose PR was merged or closed,
  in quiet hours too; a thread mid-turn waits for a later check.
- Deleting a review permanently deletes its thread, which removes the worktree
  at once instead of after the grace. Only an archived review can be deleted,
  and a thread with child threads is refused rather than taking them with it.
  A review whose thread bb already deleted is just forgotten.
- An agent change to an item resets it to "proposed" only when the agent's
  text or anchor changed; resending the same text keeps the user's approval or
  edit.
- Posting sends only approved items, anchored to the commit the review ran at,
  and prepends the configured comment prefix to any body that lacks it.
