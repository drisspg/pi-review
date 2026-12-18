import { BellSlashIcon, CheckIcon, EyeClosedIcon, GearIcon, LinkExternalIcon, SyncIcon, XIcon } from "@primer/octicons-react";
import { Textarea, TextInput } from "@primer/react";
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";

import { api, errorMessage, logUsage } from "../api";
import { useCollapsedSection } from "../lib/collapse";
import { relativeTime } from "../lib/pr";
import type { InboxItem, PytorchPrStatus, PytorchQueueIssue, PytorchQueuePr, PytorchQueuesResponse, PytorchStageInfo, StoredPullRequest } from "../types";
import { Button } from "./Button";
import { ModalShell } from "./Modal";

/**
 * PyTorch's label-driven PR/issue workflow (maintainer guide): the viewer's review queue, the
 * per-module issue triage queues, and one-click triage actions.
 * All GitHub writes go through /api/pytorch/*, which validates them against the workflow.
 */

type QueueTab = "review" | "issues";
type TriageLabel = "needs reproduction" | "needs research" | "needs design" | "actionable" | "won't fix";

/** Queue searches are cached server-side for 5 min; polling also picks up live issue notifications. */
const POLL_IDLE_MS = 60 * 1000;
const POLL_REFRESHING_MS = 3000;
const TRIAGE_ACTIONS: Array<{ label: TriageLabel; short: string; hint: string }> = [
  { label: "needs reproduction", short: "Repro", hint: "Not reproduced yet; anyone can reproduce, a maintainer validates." },
  { label: "needs research", short: "Research", hint: "Undecided whether the bug is real or the feature is wanted." },
  { label: "needs design", short: "Design", hint: "Worth doing, but the approach is not settled." },
  { label: "actionable", short: "Actionable", hint: "Enough detail for anyone to send a good PR, and you will review it." },
];

function stageTone(stage: PytorchStageInfo, viewerActs: boolean): string {
  if (stage.stage === "merged" || stage.stage === "closed") return "done";
  if (stage.stage === "changes-requested") return "attention";
  if (stage.actor === "reviewers") return viewerActs ? "accent" : "muted";
  if (stage.stage === "missing-issue") return "danger";
  if (stage.stage === "accepted") return "success";
  return "muted";
}

function plainOpen(event: MouseEvent, action: () => void): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  action();
}

function prSize(pr: PytorchQueuePr): string {
  return `+${pr.additions}/−${pr.deletions} in ${pr.changedFiles} file${pr.changedFiles === 1 ? "" : "s"}`;
}

/** Reason composer: the guide asks maintainers to explain every won't fix. */
function ReasonDialog({ open, title, submitLabel, onCancel, onSubmit }: { open: boolean; title: string; submitLabel: string; onCancel: () => void; onSubmit: (reason: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setText("");
    setError(null);
  }, [open]);
  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return <ModalShell open={open} onOpenChange={(next) => { if (!next) onCancel(); }} label={title} className="pt-reason-modal">
    <div className="pi-modal-head"><h2>{title}</h2></div>
    <div className="pi-modal-body pt-reason-body">
      <Textarea block rows={5} value={text} aria-label="Reason" onChange={(event) => setText(event.target.value)} placeholder="Explain the reason to the author (posted as a comment)" />
      {error != null && <p className="inbox-error" role="alert">{error}</p>}
    </div>
    <div className="pi-modal-foot">
      <Button variant="muted" onClick={onCancel}>Cancel</Button>
      <Button className="pi-primary" disabled={busy || text.trim().length === 0} onClick={() => void submit()}>{busy ? "Posting…" : submitLabel}</Button>
    </div>
  </ModalShell>;
}

function ModuleEditor({ modules, onSaved, onCancel }: { modules: string[]; onSaved: (modules: string[]) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(modules);
  const [input, setInput] = useState("");
  const [labels, setLabels] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api<{ labels: string[] }>("/api/pytorch/module-labels").then((response) => setLabels(response.labels)).catch((err: unknown) => setError(`Could not load module labels: ${errorMessage(err)}`));
  }, []);
  function add(value: string): void {
    const label = value.trim();
    if (label.length === 0 || draft.includes(label)) return;
    setDraft([...draft, label]);
    setInput("");
  }
  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const response = await api<{ modules: string[] }>("/api/pytorch/modules", { method: "POST", body: JSON.stringify({ modules: draft }) });
      logUsage("pytorch:modules", { count: response.modules.length });
      onSaved(response.modules);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }
  return <div className="pt-module-editor">
    <p className="muted">Modules you own. Each gets a triage queue: issues labeled <code>triaged</code> + the module, without a full-triage label yet.</p>
    <div className="pt-module-chips">
      {draft.length === 0 && <span className="muted">No modules yet.</span>}
      {draft.map((module) => <span key={module} className="pt-module-chip">{module}<button type="button" aria-label={`Remove ${module}`} onClick={() => setDraft(draft.filter((item) => item !== module))}><XIcon size={12} /></button></span>)}
    </div>
    <form className="pt-module-add" onSubmit={(event) => { event.preventDefault(); add(input); }}>
      <TextInput list="pt-module-labels" value={input} onChange={(event) => setInput(event.target.value)} placeholder="module: autograd" aria-label="Add module label" />
      <datalist id="pt-module-labels">{labels.filter((label) => !draft.includes(label)).map((label) => <option key={label} value={label} />)}</datalist>
      <Button variant="muted" type="submit" disabled={input.trim().length === 0}>Add</Button>
      <span className="pt-module-actions">
        <Button variant="muted" onClick={onCancel}>Cancel</Button>
        <Button className="pi-primary" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : "Save modules"}</Button>
      </span>
    </form>
    {error != null && <p className="inbox-error" role="alert">{error}</p>}
  </div>;
}

/** Home-page panel: the three maintainer queues from the PyTorch maintainer guide. */
export function PytorchQueuesPanel({ openPr }: { openPr: (url: string) => Promise<boolean> }) {
  const [data, setData] = useState<PytorchQueuesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<QueueTab>("review");
  const [busy, setBusy] = useState<Set<number>>(() => new Set());
  const [collapsed, toggleCollapsed] = useCollapsedSection("pytorch-queues");
  const [editingModules, setEditingModules] = useState(false);
  const [wontFix, setWontFix] = useState<PytorchQueueIssue | null>(null);

  const load = useCallback(async (refresh: boolean) => {
    try {
      setData(await api<PytorchQueuesResponse>(`/api/pytorch/queues${refresh ? "?refresh=1" : ""}`));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  const refreshing = data?.refreshing ?? false;
  useEffect(() => {
    void load(false);
  }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(false);
    }, refreshing ? POLL_REFRESHING_MS : POLL_IDLE_MS);
    return () => window.clearInterval(timer);
  }, [load, refreshing]);

  async function act(number: number, work: () => Promise<void>): Promise<void> {
    setBusy((current) => new Set(current).add(number));
    setActionError(null);
    try {
      await work();
      await load(false);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(number);
        return next;
      });
    }
  }

  const hide = (pr: PytorchQueuePr) => act(pr.number, async () => {
    await api("/api/pytorch/queue/hide", { method: "POST", body: JSON.stringify({ number: pr.number }) });
    logUsage("pytorch:hide", { stage: pr.stage.stage });
  });
  async function notificationAction(ids: string[], action: "done" | "mute"): Promise<void> {
    setActionError(null);
    try {
      await api(`/api/inbox/${action}`, { method: "POST", body: JSON.stringify({ threadIds: ids }) });
      logUsage(`pytorch:issue-notification-${action}`, { count: ids.length });
      await load(false);
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }
  const triage = (issue: PytorchQueueIssue, label: TriageLabel, comment?: string) => act(issue.number, async () => {
    await api("/api/pytorch/issue/triage", { method: "POST", body: JSON.stringify({ number: issue.number, label, comment }) });
    logUsage("pytorch:triage", { label });
  });

  const triageItems = data?.triage.reduce((sum, entry) => sum + entry.total, 0) ?? 0;
  const activeNotifications = data?.issueNotifications.filter((item) => item.tier !== "resolved") ?? [];
  const resolvedNotificationIds = data?.issueNotifications.filter((item) => item.tier === "resolved").map((item) => item.id) ?? [];
  const overdue = useMemo(() => data?.triage.reduce((sum, entry) => sum + entry.items.filter((issue) => issue.overdue).length, 0) ?? 0, [data]);
  const tabs: Array<{ id: QueueTab; label: string; count: number; hint: string }> = [
    { id: "review", label: "Review", count: data?.review.total ?? 0, hint: "PRs labeled ready for review where you are a requested reviewer. Review as usual." },
    { id: "issues", label: "Issues", count: activeNotifications.length + triageItems, hint: "pytorch/pytorch issue notifications, then your modules' issues still needing a full-triage label (SLA: one week)." },
  ];
  const githubUrl = tab === "review" ? data?.review.githubUrl : undefined;
  const freshness = data?.fetchedAt == null ? "loading from GitHub…" : `updated ${relativeTime(data.fetchedAt)}${refreshing ? " · refreshing…" : ""}`;

  function prRow(pr: PytorchQueuePr) {
    const isBusy = busy.has(pr.number);
    return <li key={pr.number} className={`inbox-row pt-row${isBusy ? " busy" : ""}`}>
      <span className={`pt-stage-dot tone-${stageTone(pr.stage, true)}`} title={`${pr.stage.label}: ${pr.stage.next}`} />
      <div className="inbox-row-main">
        <div className="inbox-row-head">
          <a className="inbox-row-title" href={pr.url} onClick={(event) => plainOpen(event, () => { logUsage("pytorch:open", { queue: "review" }); void openPr(pr.url); })}>{pr.title}</a>
          <span className="inbox-row-flags">
            {pr.stage.highPriority && <span className="inbox-flag danger">high priority</span>}
            {(pr.checks === "FAILURE" || pr.checks === "ERROR") && <span className="inbox-flag danger">CI failing</span>}
            {pr.stage.stage === "changes-requested" && <span className="inbox-flag attention">changes requested</span>}
          </span>
        </div>
        <div className="inbox-row-meta">
          <span className="inbox-row-ref">#{pr.number}</span>
          {pr.author != null && <span>by {pr.author}</span>}
          <span title={`Opened ${new Date(pr.createdAt).toLocaleString()}`}>opened {relativeTime(pr.createdAt)}</span>
          <span>{prSize(pr)}</span>
          {pr.localPrKey != null && <span className="inbox-row-local">reviewed here</span>}
        </div>
      </div>
      <div className="pt-row-actions">
        <Button variant="icon" disabled={isBusy} title="Hide from this queue (local only; it comes back if the PR gets new activity)" aria-label={`Hide #${pr.number} from the queue`} onClick={() => void hide(pr)}><EyeClosedIcon size={16} /></Button>
        <Button variant="icon" title="Open on GitHub" aria-label={`Open #${pr.number} on GitHub`} onClick={() => window.open(pr.url, "_blank", "noopener")}><LinkExternalIcon size={16} /></Button>
      </div>
    </li>;
  }

  function issueRow(issue: PytorchQueueIssue) {
    const isBusy = busy.has(issue.number);
    const left = 7 - issue.ageDays;
    return <li key={issue.number} className={`inbox-row pt-row${isBusy ? " busy" : ""}`}>
      <span className={`pt-stage-dot tone-${issue.overdue ? "danger" : left <= 2 ? "attention" : "accent"}`} />
      <div className="inbox-row-main">
        <div className="inbox-row-head">
          <a className="inbox-row-title" href={issue.url} target="_blank" rel="noreferrer">{issue.title}</a>
          <span className="inbox-row-flags">
            {issue.highPriority && <span className="inbox-flag danger">high priority</span>}
            <span className={`inbox-flag${issue.overdue ? " danger" : left <= 2 ? " attention" : ""}`}>{issue.overdue ? `SLA overdue by ${issue.ageDays - 7}d` : `${left}d left to triage`}</span>
          </span>
        </div>
        <div className="inbox-row-meta">
          <span className="inbox-row-ref">#{issue.number}</span>
          {issue.author != null && <span>by {issue.author}</span>}
          <span>opened {relativeTime(issue.createdAt)}</span>
          <span>{issue.comments} comment{issue.comments === 1 ? "" : "s"}</span>
          {issue.assignees.length > 0 && <span>assigned {issue.assignees.join(", ")}</span>}
        </div>
      </div>
      <div className="pt-row-actions pt-triage-actions" role="group" aria-label={`Triage #${issue.number}`}>
        {TRIAGE_ACTIONS.map((action) => <Button key={action.label} variant="muted" disabled={isBusy} title={`Label "${action.label}": ${action.hint}`} onClick={() => void triage(issue, action.label)}>{action.short}</Button>)}
        <Button variant="muted" disabled={isBusy} title="Final state: valid but low ROI. Requires a comment explaining why." onClick={() => setWontFix(issue)}>Won’t fix…</Button>
        <Button variant="icon" title="Open on GitHub" aria-label={`Open issue #${issue.number} on GitHub`} onClick={() => window.open(issue.url, "_blank", "noopener")}><LinkExternalIcon size={16} /></Button>
      </div>
    </li>;
  }

  function notificationRow(item: InboxItem) {
    return <li key={item.id} className={`inbox-row pt-row tier-${item.tier}`}>
      <span className={`pt-stage-dot tone-${item.tier === "needs-you" ? "danger" : item.tier === "resolved" ? "done" : "muted"}`} />
      <div className="inbox-row-main">
        <div className="inbox-row-head">
          <a className="inbox-row-title" href={item.url} target="_blank" rel="noreferrer">{item.title}</a>
          {item.state === "CLOSED" && <span className="inbox-row-flags"><span className="inbox-flag danger">closed</span></span>}
        </div>
        <div className="inbox-row-meta">
          <span className="inbox-row-ref">#{item.number}</span>
          {item.author != null && <span>by {item.author}</span>}
          <span>{item.why.join(" · ")}</span>
          <span>{relativeTime(item.updatedAt)}</span>
        </div>
        {item.latest != null && item.latest.snippet.length > 0 && <div className={`inbox-row-latest${item.latest.bot ? " bot" : ""}`}><strong>@{item.latest.author ?? "unknown"}</strong> {item.latest.snippet}</div>}
      </div>
      <div className="pt-row-actions">
        <Button variant="icon" title="Done" aria-label={`Mark ${item.title} done`} onClick={() => void notificationAction([item.id], "done")}><CheckIcon size={16} /></Button>
        <Button variant="icon" title="Mute thread" aria-label={`Mute ${item.title}`} onClick={() => void notificationAction([item.id], "mute")}><BellSlashIcon size={16} /></Button>
        <Button variant="icon" title="Open on GitHub" aria-label={`Open ${item.title} on GitHub`} onClick={() => window.open(item.latest?.url ?? item.url, "_blank", "noopener")}><LinkExternalIcon size={16} /></Button>
      </div>
    </li>;
  }

  const loading = data == null || (data.fetchedAt == null && refreshing);
  return <section className={`inbox pt-queues${collapsed ? " collapsed" : ""}`} aria-label="PyTorch workflow queues">
    <header className="inbox-head">
      <h2><button type="button" className="section-toggle" aria-expanded={!collapsed} aria-label={collapsed ? "Expand PyTorch queues" : "Collapse PyTorch queues"} onClick={toggleCollapsed}><span className="disclosure-chevron" aria-hidden="true">›</span><span className="pt-logo" aria-hidden="true">🔥</span> PyTorch queues</button></h2>
      <span className="inbox-summary">{data == null ? "" : `${data.review.total} review · ${activeNotifications.length} issue notifications · ${triageItems} to triage${overdue > 0 ? ` (${overdue} past SLA)` : ""} · ${freshness}`}</span>
      <div className="inbox-head-actions">
        <Button variant="muted" onClick={() => setEditingModules(!editingModules)} aria-expanded={editingModules}><GearIcon size={14} /> Modules{data != null && data.modules.length > 0 ? ` (${data.modules.length})` : ""}</Button>
        <Button variant="muted" className={`inbox-refresh${refreshing ? " loading" : ""}`} onClick={() => void load(true)} disabled={refreshing} aria-label="Refresh PyTorch queues"><SyncIcon size={14} /> Refresh</Button>
      </div>
    </header>
    {!collapsed && <>
    {error != null && <p className="inbox-error" role="alert">Could not load PyTorch queues: {error}</p>}
    {actionError != null && <p className="inbox-error" role="alert">{actionError}</p>}
    {data?.warnings.map((warning) => <p key={warning} className="inbox-warning">{warning}</p>)}
    {editingModules && data != null && <ModuleEditor modules={data.modules} onCancel={() => setEditingModules(false)} onSaved={(modules) => { setEditingModules(false); setData({ ...data, modules, refreshing: true }); setTab("issues"); void load(false); }} />}
    <div className="inbox-list-panel">
      <nav className="inbox-tiers" aria-label="PyTorch queue">
        {tabs.map((item) => <button key={item.id} type="button" className={`inbox-tier${tab === item.id ? " active" : ""}`} title={item.hint} aria-pressed={tab === item.id} onClick={() => setTab(item.id)}>{item.label}<span className="inbox-tier-count">{item.count}</span></button>)}
        <span className="pt-tab-hint muted">{tabs.find((item) => item.id === tab)?.hint}</span>
      </nav>
      {loading ? <ul className="inbox-rows inbox-skeleton" aria-busy="true">{Array.from({ length: 3 }, (_, index) => <li key={index} className="inbox-row skeleton"><span className="inbox-skeleton-bar icon" /><span className="inbox-skeleton-lines"><span className="inbox-skeleton-bar" style={{ width: `${60 + index * 10}%` }} /><span className="inbox-skeleton-bar short" /></span></li>)}</ul>
        : tab === "review" ? (data.review.items.length === 0 ? <div className="inbox-empty"><CheckIcon size={24} /><p>No PRs ready for your review.</p></div> : <ul className="inbox-rows">{data.review.items.map(prRow)}</ul>)
            : <div className="inbox-rows pt-triage-groups">
              <section className="pt-triage-group">
                <h4 className="kicker pt-triage-head"><span>Notifications</span><span className="pt-triage-count">{activeNotifications.length}</span>{resolvedNotificationIds.length > 0 && <button type="button" className="pt-link-button" onClick={() => void notificationAction(resolvedNotificationIds, "done")}>Clear {resolvedNotificationIds.length} closed</button>}</h4>
                {activeNotifications.length === 0 ? <p className="pt-triage-empty muted">No pytorch/pytorch issue notifications.</p> : <ul className="pt-triage-list">{activeNotifications.map(notificationRow)}</ul>}
              </section>
              {data.modules.length === 0 && <section className="pt-triage-group"><h4 className="kicker pt-triage-head"><span>Module triage</span></h4><p className="pt-triage-empty muted">Pick the modules you maintain to get their triage queues. <button type="button" className="pt-link-button" onClick={() => setEditingModules(true)}>Choose modules</button></p></section>}
              {data.triage.map((entry) => <section key={entry.module} className="pt-triage-group">
                <h4 className="kicker pt-triage-head"><span>{entry.module}</span><span className="pt-triage-count">{entry.items.length < entry.total ? `${entry.items.length} of ${entry.total}` : entry.total}</span><a href={entry.githubUrl} target="_blank" rel="noreferrer">GitHub <LinkExternalIcon size={12} /></a></h4>
                {entry.items.length === 0 ? <p className="pt-triage-empty muted">Fully triaged.</p> : <ul className="pt-triage-list">{entry.items.map(issueRow)}</ul>}
              </section>)}</div>}
      <footer className="inbox-footer">
        <span>{tab === "review" ? "Approving lets the author merge. Needs a design discussion first? Move it back to draft or close it, with a reason." : "Only mark actionable if you will review the fix; won’t fix is final and needs a reason."}</span>
        {githubUrl != null && <a href={githubUrl} target="_blank" rel="noreferrer">Same search on GitHub <LinkExternalIcon size={12} /></a>}
      </footer>
    </div>
    </>}
    <ReasonDialog open={wontFix != null} title={wontFix == null ? "Won't fix" : `Won't fix #${wontFix.number}`} submitLabel="Label won’t fix & comment" onCancel={() => setWontFix(null)} onSubmit={async (reason) => {
      if (wontFix == null) return;
      const target = wontFix;
      await api("/api/pytorch/issue/triage", { method: "POST", body: JSON.stringify({ number: target.number, label: "won't fix", comment: reason }) });
      logUsage("pytorch:triage", { label: "won't fix" });
      setWontFix(null);
      await load(false);
    }} />
  </section>;
}

/** Review-page strip for pytorch/pytorch PRs: where the PR is in the workflow and who acts next. */
export function PytorchWorkflowStrip({ pr }: { pr: StoredPullRequest }) {
  const [status, setStatus] = useState<PytorchPrStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<PytorchPrStatus>("/api/pytorch/pr-status", { method: "POST", body: JSON.stringify({ prUrl: pr.url }) }).then((next) => {
      setStatus(next);
      setError(null);
    }).catch((err: unknown) => setError(errorMessage(err)));
  }, [pr.url, pr.headSha]);

  if (status == null) return error == null ? null : <div className="pt-strip"><span className="muted">PyTorch workflow status unavailable: {error}</span></div>;
  const stage = status.pr.stage;
  const viewerActs = stage.actor === "reviewers" ? status.viewerIsReviewer : stage.actor === "author" && status.viewerIsAuthor;
  return <div className="pt-strip" aria-label="PyTorch workflow">
    <span className={`pt-stage-pill tone-${stageTone(stage, viewerActs)}`} title="PyTorch PR workflow stage (CONTRIBUTING.md#pr-lifecycle)">{stage.label}</span>
    <span className="pt-strip-next">{viewerActs ? <strong>Your move: </strong> : <span className="muted">Next: </span>}{stage.next}</span>
    {stage.stale && <span className="inbox-flag attention">Stale</span>}
  </div>;
}
