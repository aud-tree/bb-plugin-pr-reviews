import { useEffect, useState, type ReactNode } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  configSchema,
  DAY_NAMES,
  REPO_PATTERN,
  type Config,
  type Execution,
  type RepoEntry,
} from "../shared.js";
import { errorText, useConfig, useMutation } from "./data.js";

const textareaClass =
  "w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-4 accent-[var(--primary)]"
      />
      {label}
    </label>
  );
}

function ExecutionPicker({ value, onChange }: { value: Execution; onChange: (value: Execution) => void }) {
  return (
    <ProviderModelPicker
      value={value}
      onChange={(next) => {
        // The picker re-emits whenever its resolved service tier differs from the value, and the value never stores one.
        if (next.providerId === value.providerId && next.model === value.model && next.reasoningLevel === value.reasoningLevel) return;
        onChange({ providerId: next.providerId, model: next.model, reasoningLevel: next.reasoningLevel });
      }}
    />
  );
}

interface ProjectOption {
  id: string;
  name: string;
}

function RepoRow({
  entry,
  projects,
  globalExecution,
  onChange,
  onRemove,
}: {
  entry: RepoEntry;
  projects: ProjectOption[];
  globalExecution: Execution;
  onChange: (entry: RepoEntry) => void;
  onRemove: () => void;
}) {
  const overrides = [entry.projectId, entry.worktreeScript, entry.prompt, entry.execution].filter((value) => value !== null).length;
  const [open, setOpen] = useState(false);
  return (
    <li className="rounded-md border border-border">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0" />
          <span className="truncate font-mono">{entry.repo}</span>
          <span className="text-xs text-muted-foreground">
            {overrides === 0 ? "global settings" : `${overrides} override${overrides === 1 ? "" : "s"}`}
          </span>
        </button>
        <Toggle
          checked={entry.inFilter}
          onChange={(inFilter) => onChange({ ...entry, inFilter })}
          label={<span className="text-xs">In filter</span>}
        />
        <Button variant="ghost" size="icon" className="size-7" aria-label={`Remove ${entry.repo}`} onClick={onRemove}>
          <Icon name="X" className="size-3.5" />
        </Button>
      </div>
      {open ? (
        <div className="space-y-3 border-t border-border px-3 py-3">
          <Field label="bb project" hint="The project whose checkout the review worktrees branch from.">
            <select
              value={entry.projectId ?? ""}
              onChange={(event) => onChange({ ...entry, projectId: event.target.value || null })}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
            >
              <option value="">Match by git remote</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="space-y-1.5">
            <Toggle
              checked={entry.worktreeScript !== null}
              onChange={(checked) => onChange({ ...entry, worktreeScript: checked ? "" : null })}
              label="Override the worktree script"
            />
            {entry.worktreeScript !== null ? (
              <Input
                value={entry.worktreeScript}
                placeholder="Empty for a plain git worktree"
                onChange={(event) => onChange({ ...entry, worktreeScript: event.target.value })}
                className="h-8 font-mono text-xs"
              />
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Toggle
              checked={entry.prompt !== null}
              onChange={(checked) => onChange({ ...entry, prompt: checked ? "" : null })}
              label="Override the review prompt"
            />
            {entry.prompt !== null ? (
              <textarea
                value={entry.prompt}
                rows={2}
                onChange={(event) => onChange({ ...entry, prompt: event.target.value })}
                className={textareaClass}
              />
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Toggle
              checked={entry.execution !== null}
              onChange={(checked) => onChange({ ...entry, execution: checked ? globalExecution : null })}
              label="Override the model and effort"
            />
            {entry.execution !== null ? (
              <ExecutionPicker value={entry.execution} onChange={(execution) => onChange({ ...entry, execution })} />
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

function normalizeForSave(config: Config): Config {
  return {
    ...config,
    repos: config.repos.map((entry) => ({
      ...entry,
      prompt: entry.prompt !== null && entry.prompt.trim() === "" ? null : entry.prompt,
    })),
  };
}

export function SettingsForm() {
  const { data, error, isLoading } = useConfig();
  const save = useMutation("config_save");
  const sdk = useSdk();
  const [draft, setDraft] = useState<Config | null>(null);
  const [authorsText, setAuthorsText] = useState("");
  const [newRepo, setNewRepo] = useState("");
  const [projects, setProjects] = useState<ProjectOption[]>([]);

  useEffect(() => {
    let live = true;
    sdk.projects
      .list()
      .then((list) => {
        if (live) setProjects(list.map((project) => ({ id: project.id, name: project.name })));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [sdk]);

  useEffect(() => {
    if (data !== undefined && draft === null) {
      setDraft(data);
      setAuthorsText(data.authors.join(", "));
    }
  }, [data, draft]);

  if (isLoading || draft === null) {
    return error ? (
      <p className="text-sm text-destructive">Could not load the settings: {error.message}</p>
    ) : (
      <p className="text-sm text-muted-foreground">Loading settings…</p>
    );
  }

  const next: Config = { ...draft, authors: authorsText.split(/[\s,]+/u).filter(Boolean) };
  const dirty = data !== undefined && JSON.stringify(normalizeForSave(next)) !== JSON.stringify(data);
  const parsed = configSchema.safeParse(normalizeForSave(next));
  const invalid = parsed.success ? null : parsed.error.issues[0];
  const set = (change: Partial<Config>) => setDraft((current) => (current === null ? current : { ...current, ...change }));

  const addRepo = () => {
    const repo = newRepo.trim().replace(/^https:\/\/github\.com\//u, "").replace(/\/$/u, "");
    if (!REPO_PATTERN.test(repo) || draft.repos.some((entry) => entry.repo.toLowerCase() === repo.toLowerCase())) return;
    set({
      repos: [...draft.repos, { repo, inFilter: true, projectId: null, worktreeScript: null, prompt: null, execution: null }],
    });
    setNewRepo("");
  };

  const submit = async () => {
    if (!parsed.success) return;
    try {
      const saved = await save.mutate(parsed.data);
      setDraft(saved);
      setAuthorsText(saved.authors.join(", "));
      toast.success("PR Reviews settings saved");
    } catch (cause) {
      toast.error(`Could not save: ${errorText(cause)}`);
    }
  };

  return (
    <div className="space-y-4">
      <Section
        title="Watcher"
        description="Every 10 minutes, checks for open pull requests that request your review and have no review thread yet. Each one gets a review thread when reviews start automatically; otherwise it waits under Pending until you start it. Requests outside Authors or Repositories are listed under Outside filters, and only you can start them. Saving moves listed requests between the two at once."
      >
        <Toggle checked={draft.autoStart} onChange={(autoStart) => set({ autoStart })} label="Start reviews automatically" />
        <Field label="Authors" hint="GitHub logins, separated by commas. Leave empty to review pull requests from anyone.">
          <Input
            value={authorsText}
            onChange={(event) => setAuthorsText(event.target.value)}
            placeholder="octocat, hubot"
            className="h-8 text-sm"
          />
        </Field>
        <Toggle
          checked={draft.includeTeamRequests}
          onChange={(includeTeamRequests) => set({ includeTeamRequests })}
          label="Also review pull requests that request a team you belong to"
        />
      </Section>

      <Section
        title="Repositories"
        description="Only pull requests in the repositories marked In filter start or wait under Pending; the rest are listed under Outside filters. With none marked, any repository passes. Clear In filter to give a repository overrides without filtering by it; they apply when you start one of its requests from Outside filters. Each repository needs a bb project for its checkout, matched by git remote unless you pick one."
      >
        {draft.repos.length > 0 ? (
          <ul className="space-y-1.5">
            {draft.repos.map((entry, index) => (
              <RepoRow
                key={entry.repo}
                entry={entry}
                projects={projects}
                globalExecution={draft.execution}
                onChange={(changed) => set({ repos: draft.repos.map((candidate, i) => (i === index ? changed : candidate)) })}
                onRemove={() => set({ repos: draft.repos.filter((_, i) => i !== index) })}
              />
            ))}
          </ul>
        ) : null}
        {draft.repos.some((entry) => entry.inFilter) ? null : (
          <p className="text-xs text-muted-foreground">No repository is in the filter, so every repository passes it.</p>
        )}
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            addRepo();
          }}
        >
          <Input
            value={newRepo}
            onChange={(event) => setNewRepo(event.target.value)}
            placeholder="owner/name"
            className="h-8 font-mono text-xs"
            aria-label="Repository to add"
          />
          <Button type="submit" variant="outline" size="sm" disabled={!REPO_PATTERN.test(newRepo.trim().replace(/^https:\/\/github\.com\//u, "").replace(/\/$/u, ""))}>
            <Icon name="Plus" className="size-3.5" />
            Add
          </Button>
        </form>
      </Section>

      <Section
        title="Quiet hours"
        description="Checks don't search for review requests during quiet hours or on quiet days, so requests that arrive then are picked up at the first check afterwards. Check now still searches, and lists what it finds under Pending."
      >
        <Toggle
          checked={draft.quietHours.enabled}
          onChange={(enabled) => set({ quietHours: { ...draft.quietHours, enabled } })}
          label="Quiet hours every day"
        />
        <div className={cn("flex items-center gap-2 text-sm", !draft.quietHours.enabled && "opacity-50")}>
          from
          <Input
            type="time"
            value={draft.quietHours.start}
            disabled={!draft.quietHours.enabled}
            onChange={(event) => set({ quietHours: { ...draft.quietHours, start: event.target.value } })}
            className="h-8 w-28 text-sm"
            aria-label="Quiet hours start"
          />
          to
          <Input
            type="time"
            value={draft.quietHours.end}
            disabled={!draft.quietHours.enabled}
            onChange={(event) => set({ quietHours: { ...draft.quietHours, end: event.target.value } })}
            className="h-8 w-28 text-sm"
            aria-label="Quiet hours end"
          />
          <span className="text-xs text-muted-foreground">An end before the start spans midnight.</span>
        </div>
        <div className="space-y-1.5">
          <span className="text-xs font-medium">Quiet days</span>
          <div className="flex flex-wrap gap-1">
            {DAY_NAMES.map((name, day) => {
              const quiet = draft.quietDays.includes(day);
              return (
                <Button
                  key={name}
                  type="button"
                  variant={quiet ? "default" : "outline"}
                  size="sm"
                  aria-pressed={quiet}
                  onClick={() =>
                    set({ quietDays: quiet ? draft.quietDays.filter((value) => value !== day) : [...draft.quietDays, day] })
                  }
                >
                  {name.slice(0, 3)}
                </Button>
              );
            })}
          </div>
        </div>
      </Section>

      <Section title="Review threads" description="Defaults for every repository; a repository's overrides replace them.">
        <Field
          label="Prompt"
          hint={
            <>
              Sent to start each review. <code>{"{number}"}</code>, <code>{"{repo}"}</code> and <code>{"{url}"}</code> come from the pull
              request; write a literal brace as <code>{"{{"}</code> or <code>{"}}"}</code>.
            </>
          }
        >
          <textarea value={draft.prompt} rows={2} onChange={(event) => set({ prompt: event.target.value })} className={textareaClass} />
        </Field>
        <div className="space-y-1">
          <span className="text-xs font-medium">Model and effort</span>
          <ExecutionPicker value={draft.execution} onChange={(execution) => set({ execution })} />
        </div>
        <div className="space-y-1">
          <span className="text-xs font-medium">Permission mode</span>
          <PermissionModePicker
            providerId={draft.execution.providerId}
            value={draft.permissionMode}
            onChange={(permissionMode) => set({ permissionMode })}
            align="start"
          />
        </div>
        <Field
          label="Worktree script"
          hint={
            <>
              Called as <code>script new &lt;name&gt; --detach &lt;ref&gt;</code> to create <code>&lt;checkout&gt;-&lt;name&gt;</code> beside the
              checkout, and <code>script remove &lt;path&gt; --force</code> once the review thread is archived. Leave empty for a plain{" "}
              <code>git worktree</code>.
            </>
          }
        >
          <Input
            value={draft.worktreeScript}
            onChange={(event) => set({ worktreeScript: event.target.value })}
            placeholder="~/bin/make-worktree.sh"
            className="h-8 font-mono text-xs"
          />
        </Field>
        <Field
          label="Comment prefix"
          hint="Added as its own first paragraph to the posted review body and to every comment that doesn't already start with it."
        >
          <Input
            value={draft.commentPrefix}
            onChange={(event) => set({ commentPrefix: event.target.value })}
            placeholder="*Written by Claude*"
            className="h-8 font-mono text-xs"
          />
        </Field>
      </Section>

      <div className="sticky bottom-0 flex items-center gap-2 border-t border-border bg-background py-3">
        <span className="min-w-0 flex-1 truncate text-xs text-destructive">
          {invalid ? `${invalid.path.join(".")}: ${invalid.message}` : ""}
        </span>
        <Button
          variant="ghost"
          size="sm"
          disabled={!dirty || save.isPending}
          onClick={() => {
            if (data === undefined) return;
            setDraft(data);
            setAuthorsText(data.authors.join(", "));
          }}
        >
          Revert
        </Button>
        <Button size="sm" disabled={!dirty || invalid !== null || save.isPending} onClick={() => void submit()}>
          {save.isPending ? "Saving…" : "Save settings"}
        </Button>
      </div>
    </div>
  );
}
