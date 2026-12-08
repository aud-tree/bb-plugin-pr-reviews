Review the pull requests that ask for your review without leaving bb.

## What you get

- Every 10 minutes outside your quiet hours and quiet days, a check for open
  pull requests that request your review, from the authors and repositories
  you pick. Check now looks at any hour.
- For each new request, a worktree at the PR's head (from a plain
  `git worktree`, or your own worktree script) and a review thread in it,
  filed under a **PR Reviews** thread section. Turn off **Start reviews
  automatically** and new requests wait under **Pending** instead, each with
  its PR's diff and buttons to start the review or dismiss the request.
  Prompt, model and effort are set globally or per repository, including
  for repositories outside your filter.
- Requests from other authors or repositories listed under **Outside
  filters**, so you know about them. They never start on their own, and they
  add nothing to the nav badge, but each has the same Start and Dismiss
  buttons. Change the
  filters and the lists re-sort as soon as you save; with automatic starts on,
  a request the new filters take in starts right away.
- A **PR Reviews** page listing each review's proposed body and inline
  comments, with Approve, Edit and Remove on every part, a choice of Comment,
  Approve or Request changes, and a button that posts what you approved.
- The PR's diff in a panel beside the review, with each file's proposed
  comments listed above it.
- The same review in a side-panel tab inside the review thread, so when you
  talk a comment through with the agent, its changes show up as you go.

## How it works

The review thread records its draft through three agent tools instead of
posting anything itself; only the Post button posts. Archive a review from
its page when you're done, with Undo for a few seconds after; once a PR is
merged or closed, the next check archives its review for you. Either way,
the worktree is removed about five minutes later. Delete an archived review,
or all of them from the sidebar, to remove it and its thread for good.

It needs `gh` signed in to GitHub and a bb project for each repository's
checkout.
