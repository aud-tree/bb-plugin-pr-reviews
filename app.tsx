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
import { DiffPanel } from "./ui/diff-panel.js";
import {
  firstListedReview,
  PANEL_ID,
  PANEL_PATH,
  reviewPhase,
  SETTINGS_SUBPATH,
  threadIdFromSubPath,
  usePending,
  useReviews,
} from "./ui/data.js";
import { OverviewPage, ReviewsSidebar } from "./ui/pages.js";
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

function ReviewPage({ threadId }: { threadId: string }) {
  const panel = useAppPanel();
  useEffect(() => {
    if (diffOpenedThisSession) return;
    diffOpenedThisSession = true;
    panel.openTab({ tab: PAGE_DIFF_TAB });
  }, [panel]);
  return (
    <ReviewView
      key={threadId}
      threadId={threadId}
      variant="page"
      onOpenFile={(path) => panel.openTab({ tab: PAGE_DIFF_TAB, target: { path } })}
    />
  );
}

/** The bare page, where the nav lands: the first listed review, or the settings when there is none. */
function LandingPage() {
  const { data, error } = useReviews();
  const navigate = useBbNavigate();
  const firstId = data === undefined ? undefined : (firstListedReview(data.reviews)?.threadId ?? null);
  useEffect(() => {
    if (firstId) navigate.toPluginPanel(PANEL_PATH, { subPath: firstId, replace: true });
  }, [firstId, navigate]);
  if (firstId === undefined && error === null) {
    return <p className="p-4 text-sm text-muted-foreground">Loading reviews…</p>;
  }
  return firstId ? null : <OverviewPage />;
}

function ReviewsPage({ subPath }: { subPath: string }) {
  const threadId = threadIdFromSubPath(subPath);
  if (threadId !== null) return <ReviewPage threadId={threadId} />;
  return subPath.split("/")[0] === SETTINGS_SUBPATH ? <OverviewPage /> : <LandingPage />;
}

function PageDiffTab({ subPath }: { subPath: string }) {
  const target = useFileTarget(PAGE_DIFF_TAB);
  const threadId = threadIdFromSubPath(subPath);
  if (threadId === null) {
    return <p className="p-4 text-sm text-muted-foreground">Pick a review to see its pull request's diff.</p>;
  }
  return <DiffPanel key={threadId} threadId={threadId} target={target} />;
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
    useVisible: ({ subPath }) => threadIdFromSubPath(subPath) !== null,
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
