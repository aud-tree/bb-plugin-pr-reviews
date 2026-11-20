import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { DraftComment, PrFile } from "../shared.js";
import { useFiles, usePendingFiles, useReview } from "./data.js";

/** Expanded by default up to this many files; bigger PRs start collapsed. */
const EXPAND_LIMIT = 25;

function FileSection({
  file,
  comments,
  expanded,
  onToggle,
  view,
  highlighted,
}: {
  file: PrFile;
  comments: DraftComment[];
  expanded: boolean;
  onToggle: () => void;
  view: "unified" | "split";
  highlighted: boolean;
}) {
  const open = comments.filter((comment) => comment.status !== "removed");
  return (
    <section
      data-diff-path={file.path}
      className={cn("border-b border-border", highlighted && "bg-state-hover/40")}
    >
      <button
        type="button"
        onClick={onToggle}
        className="sticky top-0 z-10 flex w-full items-center gap-2 bg-background px-3 py-1.5 text-left text-xs hover:bg-state-hover"
        aria-expanded={expanded}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
          {file.previousPath ? `${file.previousPath} → ` : ""}
          {file.path}
        </span>
        {open.length > 0 ? (
          <span className="inline-flex items-center gap-1 text-primary" title="Proposed comments on this file">
            <Icon name="MessageSquare" className="size-3" />
            {open.length}
          </span>
        ) : null}
        {file.status !== "modified" ? <span className="text-muted-foreground">{file.status}</span> : null}
        <span className="font-mono text-muted-foreground">
          +{file.additions} −{file.deletions}
        </span>
      </button>
      {expanded ? (
        <div className="pb-2">
          {open.length > 0 ? (
            <ul className="mx-3 mb-2 space-y-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs">
              {open.map((comment) => (
                <li key={comment.id} className="flex gap-2">
                  <span className="shrink-0 font-mono text-muted-foreground">
                    {comment.startLine === null ? `L${comment.line}` : `L${comment.startLine}–${comment.line}`}
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={comment.body}>
                    {comment.body.replace(/\s+/gu, " ")}
                  </span>
                  <span className="shrink-0 text-muted-foreground">{comment.status}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {file.patch === null ? (
            <p className="px-3 text-xs text-muted-foreground">No text diff: the file is binary or too large for GitHub to show.</p>
          ) : (
            <Diff patch={file.patch} path={file.path} view={view} />
          )}
        </div>
      ) : null}
    </section>
  );
}

/** A file to scroll to; a new object for each request. */
type FileTarget = { path: string } | null;

const NO_COMMENTS: readonly DraftComment[] = [];

/** A review's PR diff from GitHub, with each file's proposed comments listed above it. */
export function DiffPanel({ threadId, target }: { threadId: string; target: FileTarget }) {
  const files = useFiles(threadId);
  const review = useReview(threadId);
  return <PrDiff files={files} comments={review.data?.review?.draft?.comments ?? NO_COMMENTS} target={target} />;
}

/** A pending request's PR diff from GitHub, before any review has run. */
export function PendingDiffPanel({ prKey, target }: { prKey: string; target: FileTarget }) {
  return <PrDiff files={usePendingFiles(prKey)} comments={NO_COMMENTS} target={target} />;
}

function PrDiff({
  files,
  comments,
  target,
}: {
  files: ReturnType<typeof useFiles> | ReturnType<typeof usePendingFiles>;
  comments: readonly DraftComment[];
  target: FileTarget;
}) {
  const [view, setView] = useState<"unified" | "split">("unified");
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const scroller = useRef<HTMLDivElement>(null);

  const list = files.data?.files ?? [];
  const byPath = useMemo(() => {
    const map = new Map<string, DraftComment[]>();
    for (const comment of comments) {
      map.set(comment.path, [...(map.get(comment.path) ?? []), comment]);
    }
    return map;
  }, [comments]);
  const expandedByDefault = list.length <= EXPAND_LIMIT;
  const isExpanded = (path: string) => overrides[path] ?? expandedByDefault;

  useEffect(() => {
    if (target === null || list.length === 0) return;
    setOverrides((current) => ({ ...current, [target.path]: true }));
    const scroll = () =>
      scroller.current
        ?.querySelector(`[data-diff-path="${CSS.escape(target.path)}"]`)
        ?.scrollIntoView({ block: "start" });
    // Diffs above the target finish highlighting after the first scroll and push it down.
    const timers = [0, 300, 900, 1800].map((delay) => window.setTimeout(scroll, delay));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [target, list.length]);

  if (files.isLoading) return <div className="p-4 text-sm text-muted-foreground">Loading the diff from GitHub…</div>;
  if (files.data === undefined) {
    return (
      <div className="space-y-2 p-4 text-sm">
        <p className="text-destructive">Could not load the diff: {files.error?.message ?? "unknown error"}</p>
        <Button variant="outline" size="sm" onClick={() => void files.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  const { headSha, reviewedSha } = files.data;
  const additions = list.reduce((sum, file) => sum + file.additions, 0);
  const deletions = list.reduce((sum, file) => sum + file.deletions, 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
        <span className="text-muted-foreground">
          {list.length} file{list.length === 1 ? "" : "s"} · <span className="font-mono">+{additions} −{deletions}</span>
        </span>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setOverrides(Object.fromEntries(list.map((file) => [file.path, !expandedByDefault])))}
        >
          {expandedByDefault ? "Collapse all" : "Expand all"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setView(view === "unified" ? "split" : "unified")}>
          <Icon name={view === "unified" ? "Columns2" : "Rows2"} className="size-3.5" />
          {view === "unified" ? "Split" : "Unified"}
        </Button>
        <Button variant="ghost" size="sm" disabled={files.isFetching} onClick={() => void files.refetch()} aria-label="Reload from GitHub">
          <Icon name="RefreshCw" className={cn("size-3.5", files.isFetching && "animate-spin")} />
        </Button>
      </div>
      {reviewedSha !== null && reviewedSha !== headSha ? (
        <p className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          The PR has moved on since the review ran at <span className="font-mono">{reviewedSha.slice(0, 8)}</span>; this is
          the latest head, <span className="font-mono">{headSha.slice(0, 8)}</span>.
        </p>
      ) : null}
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {list.map((file) => (
          <FileSection
            key={file.path}
            file={file}
            comments={byPath.get(file.path) ?? []}
            expanded={isExpanded(file.path)}
            onToggle={() => setOverrides((current) => ({ ...current, [file.path]: !isExpanded(file.path) }))}
            view={view}
            highlighted={target?.path === file.path}
          />
        ))}
      </div>
    </div>
  );
}
