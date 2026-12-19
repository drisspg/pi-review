import { useEffect, useState, type ReactNode } from "react";

import type { ReviewPassProgress, ReviewProgress } from "../../../src/analysis-types";
import type { PiTranscriptStep } from "../../../src/pi-session";
import { api, errorMessage } from "../api";
import { compactDuration } from "../lib/pr";
import { discoveryCounts, laterStageInSession, passModel, pipelineSummary, spanMs, STAGE_LABEL, stageState } from "../lib/review-pipeline";
import { ModalShell } from "./Modal";

const STATUS_MARK: Record<ReviewPassProgress["status"], string> = { running: "●", complete: "✓", failed: "✗", "timed out": "⧗" };

/** Re-render every second while something is running, so elapsed and remaining times move. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return live ? now : Date.now();
}

/** Renders a Pi terminal for a session name (the app's inline terminal); finished passes open in it. */
export type RenderPassTerminal = (session: string, title: string) => ReactNode;

/**
 * A paired review's pipeline: the stage stepper (discovery count and deadline), one chip per
 * discovery pass with its model, state, time and latest tool call, and each pass's conversation on
 * click. Live while running; afterwards a one-line summary that expands to the same view. `stop`,
 * while running, backs the emergency stop that cancels the review and aborts all of its agents.
 */
export function ReviewPipeline({ prKey, progress, running, stop, renderTerminal }: { prKey: string; progress: ReviewProgress; running: boolean; stop?: () => Promise<void>; renderTerminal?: RenderPassTerminal }) {
  const now = useNow(running);
  const [open, setOpen] = useState<ReviewPassProgress | null>(null);
  const counts = discoveryCounts(progress);
  // While the review runs, any pass's session may still be continued by a later stage, so chips show
  // live steps; once it is over, a finished pass with a recorded session (also in saved reviews) opens in Pi.
  const inPi = (pass: ReviewPassProgress) => !running && pass.terminal != null && renderTerminal != null;
  const canOpen = (pass: ReviewPassProgress) => pass.purpose != null || inPi(pass);
  const remaining = running && progress.deadlineAt && progress.passes.some(pass => pass.status === "running") ? Date.parse(progress.deadlineAt) - now : undefined;
  const sides = (["General", "Focus"] as const).map(side => ({ side, passes: progress.passes.filter(pass => pass.side === side) })).filter(row => row.passes.length > 0);
  const view = <div className="review-pipeline" aria-label="Review progress">
    <ol className="review-pipeline-stages">{progress.stages.map(entry => {
      const state = stageState(entry);
      const time = spanMs(entry.startedAt, entry.finishedAt, now);
      const detail = entry.stage === "discovery" && counts.total > 1 && state !== "pending" ? `${counts.finished}/${counts.total}` : undefined;
      return <li key={entry.stage} className={`review-pipeline-stage ${state}`} aria-current={state === "current" ? "step" : undefined}>
        <span className="review-pipeline-dot" aria-hidden="true" />
        <span>{STAGE_LABEL[entry.stage]}</span>
        {detail && <span className="review-pipeline-meta">{detail}</span>}
        {time != null && <span className="review-pipeline-meta">{compactDuration(time)}</span>}
        {entry.stage === "discovery" && remaining != null && <span className="review-pipeline-meta review-pipeline-deadline" title="Unfinished passes are aborted at the deadline">{remaining > 0 ? `${compactDuration(remaining)} left` : "deadline reached"}</span>}
      </li>;
    })}</ol>
    {running && stop && <EmergencyStop agents={progress.passes.filter(pass => pass.status === "running").length} stop={stop} />}
    {progress.passes.length > 0 && <div className="review-pipeline-sides">{sides.map(row => <div key={row.side} className="review-pipeline-side">
      <span className="kicker">{row.side}</span>
      <div className="review-pipeline-passes">{row.passes.map(pass => {
        const detail = pass.status === "running" ? pass.activity?.detail ?? pass.activity?.label : pass.status === "failed" ? pass.error : undefined;
        const label = `${row.side} pass ${pass.index}: ${passModel(pass)}, ${pass.status}`;
        return <button type="button" key={pass.index} className={`review-pipeline-pass ${pass.status.replace(" ", "-")}`} title={`${label}${detail ? `\n${detail}` : ""}${canOpen(pass) ? `\nClick to open ${inPi(pass) ? "its conversation in Pi" : "its latest steps"}` : ""}`} aria-label={label} disabled={!canOpen(pass)} onClick={() => setOpen(pass)}>
          <span className="review-pipeline-mark" aria-hidden="true">{STATUS_MARK[pass.status]}</span>
          <span className="review-pipeline-model">{passModel(pass)}</span>
          <span className="review-pipeline-meta">{compactDuration(spanMs(pass.startedAt, pass.finishedAt, now))}</span>
          {detail && <span className="review-pipeline-detail">{detail}</span>}
        </button>;
      })}</div>
    </div>)}</div>}
    {open != null && canOpen(open) && <PassTranscript prKey={prKey} pass={progress.passes.find(pass => pass.side === open.side && pass.index === open.index) ?? open} laterStage={open.purpose ? laterStageInSession(progress, open.purpose) : undefined} renderTerminal={running ? undefined : renderTerminal} close={() => setOpen(null)} />}
  </div>;
  if (running) return view;
  return <details className="review-pipeline-summary">
    <summary><span className="disclosure-chevron" aria-hidden="true">›</span><span className="kicker">How this review ran</span><span className="muted">{pipelineSummary(progress, compactDuration)}</span></summary>
    {view}
  </details>;
}

/** A big red button: one press cancels the review and aborts every agent it started; nothing is saved. */
function EmergencyStop({ agents, stop }: { agents: number; stop: () => Promise<void> }) {
  const [state, setState] = useState<{ stopping: boolean; error?: string }>({ stopping: false });
  const bees = agents > 0 ? `${agents} agent${agents === 1 ? "" : "s"}` : "the agent";
  const press = () => {
    setState({ stopping: true });
    stop().catch(err => setState({ stopping: false, error: errorMessage(err) }));
  };
  return <div className="review-pipeline-estop">
    <button type="button" className="estop-button" onClick={press} disabled={state.stopping} aria-label="Emergency stop: cancel this review and stop all of its agents" title={`Cancel this review and stop ${bees}. Nothing is saved.`}>
      <span className="estop-cap" aria-hidden="true">STOP</span>
    </button>
    {state.stopping ? <span role="status">Stopping the worker bees…</span> : state.error ? <span className="estop-error" role="alert">Stop failed: {state.error}</span> : <span>Emergency stop · {bees} 🐝</span>}
  </div>;
}

/**
 * A pass's conversation. A finished pass of a review that is over (`renderTerminal` is withheld while
 * it runs) opens as an ordinary Pi terminal on a fork of exactly that session: scroll it, or keep asking
 * the pass about its findings. Otherwise, and for failed or timed-out passes, its latest steps show.
 */
function PassTranscript({ prKey, pass, laterStage, renderTerminal, close }: { prKey: string; pass: ReviewPassProgress; laterStage: ReviewProgress["stages"][number] | undefined; renderTerminal?: RenderPassTerminal; close: () => void }) {
  const [steps, setSteps] = useState<PiTranscriptStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A session a later stage continued shows that stage's turn, which may still be running.
  const live = pass.status === "running" || (laterStage != null && !laterStage.finishedAt);
  const title = `${pass.side} pass ${pass.index} · ${passModel(pass)}`;
  const inPi = !live && renderTerminal != null && pass.terminal != null;
  useEffect(() => {
    if (inPi || pass.purpose == null) return;
    let cancelled = false;
    const load = () => api<{ transcript: { steps: PiTranscriptStep[] } }>("/api/pi/transcript", { method: "POST", body: JSON.stringify({ prKey, purpose: pass.purpose }) })
      .then(({ transcript }) => { if (!cancelled) { setSteps(transcript.steps); setError(null); } })
      .catch((err) => { if (!cancelled) setError(errorMessage(err)); });
    void load();
    const timer = live ? window.setInterval(load, 3000) : undefined;
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [prKey, pass.purpose, live, inPi]);
  const where = inPi ? `a copy of this pass's session${pass.index === 1 ? ", including the later review stages that continued it" : ""}; asking here never changes the review`
    : laterStage ? `latest turn in this session: ${STAGE_LABEL[laterStage.stage]}, which continued this pass` : "latest turn of this pass's session";
  return <ModalShell open onOpenChange={(next) => { if (!next) close(); }} label={title} className={`pi-modal review-pass-transcript${inPi ? " in-pi" : ""}`}>
    <header className="pi-modal-head"><div><h2>{title}</h2><p className="muted">{pass.status}{live ? " · updating" : ""}{!inPi && pass.terminal ? " · opens in Pi once the review is over" : ""} · {where}</p></div></header>
    <div className="pi-modal-body">
      {inPi ? renderTerminal(pass.terminal!, title)
        : error != null ? <p className="muted">Could not load the transcript: {error}</p>
        : steps == null ? <p className="muted">Loading…</p>
        : steps.length === 0 ? <p className="muted">Nothing recorded for this session yet.</p>
        : <ol className="review-pass-steps">{steps.map((step, index) => <li key={index} className={`review-pass-step ${step.kind}${step.kind === "result" && step.isError ? " error" : ""}`}>
          {step.kind === "text" ? <p>{step.text}</p> : step.kind === "tool" ? <code>› {step.detail}</code> : <pre>{step.text || `(${step.tool}: no output)`}</pre>}
        </li>)}</ol>}
    </div>
  </ModalShell>;
}
