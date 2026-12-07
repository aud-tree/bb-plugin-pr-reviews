// PR Reviews frontend: the PR Reviews page (review list, watcher status and
// settings), a diff tab beside it, and the same review and diff as side-panel
// tabs inside each review thread.
import { useEffect, useMemo } from "react";
import {
  definePluginApp,
  experimental_useAppPanel as useAppPanel,
  experimental_useFixedTabTarget as useFixedTabTarget,
  useBbNavigate,
  type JsonValue,
  type PluginEnvironmentProviderInputsProps,
} from "@get-bb/plugin-sdk/app";
import { DiffPanel, PendingDiffPanel } from "./ui/diff-panel.js";
import {
  firstListedSubPath,
  PANEL_ID,
  PANEL_PATH,
  pendingKeyFromSubPath,
  reviewPhase,
  SETTINGS_SUBPATH,
  threadIdFromSubPath,
  usePending,
  useReviews,
} from "./ui/data.js";
import { OverviewPage, ReviewsSidebar } from "./ui/pages.js";
import { PendingView } from "./ui/pending-view.js";
import { ReviewView } from "./ui/review-view.js";
import { SettingsForm } from "./ui/settings-form.js";

interface FileTarget {
  path: string;
  [key: string]: JsonValue;
}

const fileTarget = {
  validate: (value: JsonValue): value is FileTarget =>
    typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.path === "string",
};

const PAGE_DIFF_TAB = {
  id: "diff",
  context: { kind: "nav-panel" as const, panelId: PANEL_ID },
  availability: "fixed" as const,
  experimental_target: fileTarget,
};

const THREAD_DIFF_TAB = {
  id: "pr-diff",
  context: { kind: "thread" as const },
  availability: "fixed" as const,
  experimental_target: fileTarget,
};

const THREAD_REVIEW_TAB = {
  id: "pr-review",
  context: { kind: "thread" as const },
  availability: "fixed" as const,
};

/** A new object per open request, so the diff scrolls again even to the same file. */
function useFileTarget(tab: typeof PAGE_DIFF_TAB | typeof THREAD_DIFF_TAB): { path: string } | null {
  const state = useFixedTabTarget<FileTarget>(tab);
  const sequence = state?.sequence ?? null;
  const path = state?.target.path ?? null;
  return useMemo(() => (path === null ? null : { path }), [sequence, path]);
}

let diffOpenedThisSession = false;

/** Opens the page's diff tab the first time a review or pending request is opened in this session. */
function useDiffOpenedOnce(): ReturnType<typeof useAppPanel> {
  const panel = useAppPanel();
  useEffect(() => {
    if (diffOpenedThisSession) return;
    diffOpenedThisSession = true;
    panel.openTab({ tab: PAGE_DIFF_TAB });
  }, [panel]);
  return panel;
}

function PendingPage({ prKey }: { prKey: string }) {
  useDiffOpenedOnce();
  return <PendingView key={prKey} prKey={prKey} />;
}

function ReviewPage({ threadId }: { threadId: string }) {
  const panel = useDiffOpenedOnce();
  return (
    <ReviewView
      key={threadId}
      threadId={threadId}
      variant="page"
      onOpenFile={(path) => panel.openTab({ tab: PAGE_DIFF_TAB, target: { path } })}
    />
  );
}

/** The bare page, where the nav lands: the first listed item, or the settings when there is none. */
function LandingPage() {
  const reviews = useReviews();
  const pending = usePending();
  const navigate = useBbNavigate();
  const first =
    reviews.data === undefined || pending.data === undefined
      ? undefined
      : firstListedSubPath(reviews.data.reviews, pending.data.requests);
  useEffect(() => {
    if (first) navigate.toPluginPanel(PANEL_PATH, { subPath: first, replace: true });
  }, [first, navigate]);
  if (first === undefined && reviews.error === null && pending.error === null) {
    return <p className="p-4 text-sm text-muted-foreground">Loading reviews…</p>;
  }
  return first ? null : <OverviewPage />;
}

function ReviewsPage({ subPath }: { subPath: string }) {
  const threadId = threadIdFromSubPath(subPath);
  if (threadId !== null) return <ReviewPage threadId={threadId} />;
  const pendingKey = pendingKeyFromSubPath(subPath);
  if (pendingKey !== null) return <PendingPage prKey={pendingKey} />;
  return subPath.split("/")[0] === SETTINGS_SUBPATH ? <OverviewPage /> : <LandingPage />;
}

function PageDiffTab({ subPath }: { subPath: string }) {
  const target = useFileTarget(PAGE_DIFF_TAB);
  const threadId = threadIdFromSubPath(subPath);
  if (threadId !== null) return <DiffPanel key={threadId} threadId={threadId} target={target} />;
  const pendingKey = pendingKeyFromSubPath(subPath);
  if (pendingKey !== null) return <PendingDiffPanel key={pendingKey} prKey={pendingKey} target={target} />;
  return <p className="p-4 text-sm text-muted-foreground">Pick a review to see its pull request's diff.</p>;
}

function ThreadDiffTab({ threadId }: { threadId: string }) {
  const target = useFileTarget(THREAD_DIFF_TAB);
  return <DiffPanel threadId={threadId} target={target} />;
}

function ThreadReviewTab({ threadId }: { threadId: string }) {
  const panel = useAppPanel();
  return (
    <ReviewView
      threadId={threadId}
      variant="panel"
      onOpenFile={(path) => panel.openTab({ tab: THREAD_DIFF_TAB, target: { path } })}
    />
  );
}

function useIsReviewThread({ threadId }: { threadId: string }): boolean {
  const { data } = useReviews();
  return data?.reviews.some((review) => review.threadId === threadId) ?? false;
}

/** Counts reviews ready to post and pending requests; requests outside the filters are listed for awareness only. */
function useAttentionBadge() {
  const { data } = useReviews();
  const pending = usePending();
  const ready = (data?.reviews ?? []).filter((review) => reviewPhase(review) === "ready").length;
  const waiting = pending.data?.requests.length ?? 0;
  const parts = [
    ready > 0 ? `${ready} review${ready === 1 ? "" : "s"} ready to post` : null,
    waiting > 0 ? `${waiting} pending review request${waiting === 1 ? "" : "s"}` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : { count: ready + waiting, label: parts.join(", ") };
}

/** These worktrees only come from the watcher, so the New Thread picker can't submit one. */
function ManualWorktreeBlocked({ onChange }: PluginEnvironmentProviderInputsProps) {
  useEffect(() => {
    onChange({ status: "blocked", reason: "PR Reviews creates these worktrees for its own review threads" });
  }, [onChange]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "PR Reviews",
    icon: "GitPullRequest",
    path: PANEL_PATH,
    component: ReviewsPage,
    experimental_sidebar: ReviewsSidebar,
    experimental_useBadge: useAttentionBadge,
  });
  app.slots.experimental_tab({
    ...PAGE_DIFF_TAB,
    title: "Diff",
    icon: "FileDiff",
    layout: "flush",
    component: PageDiffTab,
    useVisible: ({ subPath }) => threadIdFromSubPath(subPath) !== null || pendingKeyFromSubPath(subPath) !== null,
  });
  app.slots.experimental_tab({
    ...THREAD_REVIEW_TAB,
    title: "PR review",
    icon: "GitPullRequest",
    layout: "flush",
    component: ThreadReviewTab,
    useVisible: useIsReviewThread,
  });
  app.slots.experimental_tab({
    ...THREAD_DIFF_TAB,
    title: "PR diff",
    icon: "FileDiff",
    layout: "flush",
    component: ThreadDiffTab,
    useVisible: useIsReviewThread,
  });
  app.slots.settingsSection({
    id: "settings",
    title: "Watcher",
    description: "The same settings as on the PR Reviews page.",
    component: SettingsForm,
  });
  app.slots.experimental_environmentProviderInputs({
    environmentProviderId: "pr-review-worktree",
    component: ManualWorktreeBlocked,
  });
});
