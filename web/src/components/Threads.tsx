import { createContext, useContext, useEffect, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, HubotIcon, LinkExternalIcon } from "@primer/octicons-react";
import { Flash, TextInput } from "@primer/react";

import { api, errorMessage } from "../api";
import { Button } from "./Button";
import { relativeTime } from "../lib/pr";
import { commentLocationLabel, commentTarget, commentThreadDomId, foldTimeline, groupReviewComments, type CommentEdit } from "../lib/comments";
import type { PullIssueComment, PullRequestReviewSummary, PullReviewComment } from "../types";
import { MarkdownText } from "./Markdown";
import { MarkdownEditor } from "./MarkdownEditor";
import { useCommentSubmission, useUnfinishedComment } from "./UnfinishedComments";

function commenterColor(login: string): string {
  let hash = 0;
  for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} ${(hash % 17) + 58}% ${(hash % 11) + 58}%)`;
}

function commentCountLabel(count: number): string {
  return `${count} ${count === 1 ? "comment" : "comments"}`;
}

function resolvedLabel(comments: PullReviewComment[]): string | null {
  const resolved = comments.find((comment) => comment.thread_resolved != null)?.thread_resolved;
  return resolved == null ? null : resolved ? "Resolved" : "Unresolved";
}

const KNOWN_BOTS = new Set(["pytorchmergebot", "pytorch-bot", "facebook-github-bot", "github-actions", "dependabot", "codecov", "meta-codesync", "pytorchbot"]);

function isBotLogin(login: string): boolean {
  return login.endsWith("[bot]") || KNOWN_BOTS.has(login.toLowerCase());
}

/** One-line teaser for a folded bot comment: first meaningful text line, markup stripped. */
function commentPreview(body: string): string {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/:[a-z0-9_+-]+:/g, " ")
    .replace(/[#*_`>|]/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
  const preview = text.slice(0, 2).join(" · ");
  return preview.length > 140 ? `${preview.slice(0, 137)}…` : preview;
}

function reviewEventLabel(review: PullRequestReviewSummary): { verb: string; status: string | null } {
  switch (review.state) {
    case "APPROVED":
      return { verb: "approved these changes", status: "Approved" };
    case "CHANGES_REQUESTED":
      return { verb: "requested changes", status: "Changes requested" };
    case "DISMISSED":
      return { verb: "left a review that was dismissed", status: "Dismissed" };
    default:
      return { verb: "reviewed", status: null };
  }
}

function reviewerHandle(input: string): string {
  return input.trim().replace(/^@+/, "").toLowerCase();
}

type GitHubComment = PullReviewComment | PullIssueComment | PullRequestReviewSummary;
type CommentKind = CommentEdit["kind"];

/**
 * Records an edit GitHub accepted in the PR review data every view of the comment renders from.
 * Comment views must not keep their own copy of a posted body: the inline and Comments-panel cards would drift.
 */
export const CommentEditContext = createContext<((edit: CommentEdit) => void) | null>(null);

function useRecordCommentEdit(): (edit: CommentEdit) => void {
  const recordEdit = useContext(CommentEditContext);
  if (recordEdit == null) throw new Error("Missing comment edit provider");
  return recordEdit;
}

function commentIncludesReviewer(comment: GitHubComment, reviewer: string): boolean {
  if (reviewer.length === 0) return true;
  const login = comment.user?.login?.toLowerCase();
  return login === reviewer || new RegExp(`(^|\\W)@${reviewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\W|$)`, "i").test(comment.body);
}

function threadIncludesReviewer(comments: GitHubComment[], reviewer: string): boolean {
  return comments.some((comment) => commentIncludesReviewer(comment, reviewer));
}

function reviewerOptions(comments: GitHubComment[]): string[] {
  const reviewers = new Set<string>();
  for (const comment of comments) {
    if (comment.user?.login != null) reviewers.add(comment.user.login);
    for (const match of comment.body.matchAll(/@([A-Za-z0-9-]+)/g)) reviewers.add(match[1]);
  }
  return [...reviewers].sort((a, b) => a.localeCompare(b));
}

/** `askPi` renders an inline Pi terminal for the thread; the card owns opening and closing it. */
export function ExistingReviewThread({ comments, prUrl, refreshGithubActivity, collapseSignal, collapseComments, askPi }: { comments: PullReviewComment[]; prUrl: string; refreshGithubActivity: () => Promise<void>; collapseSignal: number; collapseComments: boolean; askPi?: (comments: PullReviewComment[], close: () => void) => React.ReactNode }) {
  const root = comments[0];
  const status = resolvedLabel(comments);
  return <GitHubThreadCard id={commentThreadDomId(root.in_reply_to_id ?? root.id)} className="inline-thread existing" title="GitHub thread" subtitle={`${commentLocationLabel(root)} · ${commentCountLabel(comments.length)}`} status={status} href={comments[0].html_url} comments={comments} commentKind="review" prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} collapseSignal={collapseSignal} collapseComments={collapseComments} reply={<ThreadReplyBox prUrl={prUrl} kind="review" commentId={comments[0].id} refreshGithubActivity={refreshGithubActivity} />} askPi={askPi == null ? undefined : (close) => askPi(comments, close)} />;
}


function ReviewCommentTimeline({ comments, commentKind, prUrl, refreshGithubActivity }: { comments: GitHubComment[]; commentKind: CommentKind; prUrl: string; refreshGithubActivity: () => Promise<void> }) {
  // A review summary's card head already names the reviewer and verdict; a second header inside would repeat it.
  const headless = commentKind === "review-summary";
  const [expanded, setExpanded] = useState(false);
  const { head, hidden, tail } = foldTimeline(comments, expanded);
  const view = (comment: GitHubComment) => <GitHubCommentView key={comment.id} comment={comment} commentKind={commentKind} prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} headless={headless} />;
  return <div className={`github-comment-timeline${headless ? " headless" : ""}`}>
    {head.map(view)}
    {hidden > 0 && <Button variant="muted" className="small-muted-button github-comment-timeline-more" onClick={() => setExpanded(true)}>Show {hidden} earlier comments</Button>}
    {tail.map(view)}
  </div>;
}

function CommentEditor({ body, submitting, error, onChange, onCancel, onSave }: { body: string; submitting: boolean; error: string | null; onChange: (body: string) => void; onCancel: () => void; onSave: () => void }) {
  return <div className="github-comment-edit"><MarkdownEditor value={body} onChange={onChange} ariaLabel="Edit comment" autoFocus readOnly={submitting} />{error != null && <Flash variant="danger" className="operation-error" role="alert">Edit failed: {error}</Flash>}<div className="github-comment-edit-actions"><Button variant="muted" onClick={onCancel} disabled={submitting}>Cancel</Button><Button className="composer-submit" onClick={onSave} disabled={submitting || body.trim().length === 0}>{submitting ? "Saving…" : error == null ? "Save" : "Retry"}</Button></div></div>;
}

function GitHubCommentView({ comment, commentKind, prUrl, refreshGithubActivity, headless = false }: { comment: GitHubComment; commentKind: CommentKind; prUrl: string; refreshGithubActivity: () => Promise<void>; headless?: boolean }) {
  const login = comment.user?.login ?? "github";
  const bot = isBotLogin(login);
  const timestamp = ("submitted_at" in comment ? comment.submitted_at : null) ?? comment.updated_at ?? null;
  const editKey = `edit:${commentKind}:${comment.id}`;
  const [unfinished, setUnfinished] = useUnfinishedComment(editKey);
  const { submitting, error, submit, clearError } = useCommentSubmission(editKey);
  const recordEdit = useRecordCommentEdit();
  const [editing, setEditing] = useState(unfinished != null);
  const body = editing ? unfinished ?? comment.body : comment.body;
  // Bot output (CI summaries, merge logs) is reference material: fold it to one line until asked for.
  const [folded, setFolded] = useState(bot);
  // A save finished by another (or an unmounted) view of this comment ends this view's edit too.
  useEffect(() => { if (!submitting && unfinished == null) setEditing(false); }, [submitting]);
  async function saveEdit() {
    if (body.trim().length === 0) return;
    await submit(async () => {
      await api("/api/comment/edit", { method: "POST", body: JSON.stringify({ prUrl, kind: commentKind, commentId: comment.id, body }) });
      // Record the posted body before the submission unlocks any view's editor.
      recordEdit({ kind: commentKind, id: comment.id, body });
      setUnfinished(undefined);
      setEditing(false);
      void refreshGithubActivity();
    });
  }
  function startEditing() {
    clearError();
    setEditing(true);
    setFolded(false);
  }
  function cancelEditing() {
    setUnfinished(undefined);
    clearError();
    setEditing(false);
  }
  const content = editing ? <CommentEditor body={body} submitting={submitting} error={error} onChange={(value) => setUnfinished(value === comment.body ? undefined : value)} onCancel={cancelEditing} onSave={() => void saveEdit()} /> : <MarkdownText text={body} />;
  if (headless) return <div className="github-comment headless"><div className="github-comment-body">{!editing && <Button variant="muted" className="small-muted-button github-comment-edit-button" onClick={startEditing}>Edit</Button>}{content}</div></div>;
  return <div className={`github-comment${bot ? " bot" : ""}${folded ? " folded" : ""}`} style={{ "--commenter": commenterColor(login) } as React.CSSProperties}>
    <div className="avatar" aria-hidden="true">{bot ? <HubotIcon size={16} /> : login.slice(0, 1).toUpperCase()}</div>
    <div className="github-comment-body">
      <div className="github-comment-header">
        <span className="github-comment-meta">
          <strong>{login}</strong>
          {timestamp != null && <span className="comment-time" title={new Date(timestamp).toLocaleString()}>commented {relativeTime(timestamp)}</span>}
          {folded && <span className="github-comment-preview">{commentPreview(body)}</span>}
        </span>
        <span className="github-comment-actions">
          {bot && <Button variant="muted" className="small-muted-button" aria-expanded={!folded} onClick={() => setFolded((current) => !current)}>{folded ? "Show" : "Hide"}</Button>}
          {!editing && !folded && <Button variant="muted" className="small-muted-button" onClick={startEditing}>Edit</Button>}
        </span>
      </div>
      {!folded && content}
    </div>
  </div>;
}

function GitHubThreadCard({ id, className = "comment", title, subtitle, status, href, comments, commentKind, prUrl, refreshGithubActivity, reply, collapseSignal, collapseComments, onJump, askPi }: { id?: string; className?: string; title: string; subtitle: string; status?: string | null; href: string; comments: GitHubComment[]; commentKind: CommentKind; prUrl: string; refreshGithubActivity: () => Promise<void>; reply?: React.ReactNode; collapseSignal: number; collapseComments: boolean; onJump?: () => void; askPi?: (close: () => void) => React.ReactNode }) {
  const [asking, setAsking] = useState(false);
  // Resolved threads start compact: they are settled context, not active conversation.
  const threadId = commentKind === "review" ? (comments as PullReviewComment[]).find((comment) => comment.thread_id)?.thread_id : undefined;
  const [resolvedOverride, setResolvedOverride] = useState<boolean | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  useEffect(() => { setResolvedOverride(null); setResolveError(null); }, [threadId, status]);
  const resolved = resolvedOverride ?? status === "Resolved";
  const displayStatus = threadId == null ? status : resolved ? "Resolved" : "Unresolved";
  const [collapsed, setCollapsed] = useState(resolved);

  /** Update only after GitHub confirms; a failed refresh must not undo a successful mutation. */
  async function changeResolution() {
    if (threadId == null || resolving) return;
    setResolving(true);
    setResolveError(null);
    try {
      const { result } = await api<{ result: { id: string; isResolved: boolean } }>("/api/comment/resolve", { method: "POST", body: JSON.stringify({ prUrl, threadId, resolved: !resolved }) });
      setResolvedOverride(result.isResolved);
      setCollapsed(result.isResolved);
      try { await refreshGithubActivity(); } catch (error) { setResolveError(`Thread updated, but refresh failed: ${errorMessage(error)}`); }
    } catch (error) {
      setCollapsed(false);
      setResolveError(`Could not update thread: ${errorMessage(error)}`);
    } finally {
      setResolving(false);
    }
  }
  useEffect(() => {
    if (resolved) setCollapsed(true);
  }, [resolved]);
  useEffect(() => {
    if (collapseSignal > 0) setCollapsed(collapseComments);
  }, [collapseSignal, collapseComments]);
  const body = <><ReviewCommentTimeline comments={comments} commentKind={commentKind} prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} />{reply}</>;
  const titleAction = collapsed ? () => setCollapsed(false) : onJump;
  const titleActionProps = titleAction == null ? {} : { onClick: titleAction, role: "button", tabIndex: 0, onKeyDown: (event: React.KeyboardEvent) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); titleAction(); } } };
  return <div id={id} className={`${className} github-thread ${collapsed ? "minimized" : ""}`}>
    <div className={`thread-head${titleAction != null ? " jumpable" : ""}`}>
      <div className="thread-title">
        <Button variant="icon" aria-label={collapsed ? "Expand thread" : "Collapse thread"} aria-expanded={!collapsed} title={collapsed ? "Expand GitHub thread" : "Collapse GitHub thread"} onClick={(event) => { event.stopPropagation(); setCollapsed(!collapsed); }}>{collapsed ? <ChevronRightIcon size={16} /> : <ChevronDownIcon size={16} />}</Button>
        <div className={titleAction != null ? "thread-title-link" : undefined} {...titleActionProps}><strong>{title}</strong><span>{subtitle}</span>{displayStatus != null && <span className={`thread-status ${displayStatus.toLowerCase().replace(/\s+/g, "-")}`}>{displayStatus}</span>}</div>
      </div>
      <div className="actions">
        {askPi != null && <Button variant="muted" className="small-muted-button thread-ask-pi" aria-expanded={asking} aria-label={asking ? "Hide Pi terminal" : "Ask Pi about this thread"} title="Open a Pi terminal that has read this thread" onClick={(event) => { event.stopPropagation(); setAsking(!asking); if (!asking) setCollapsed(false); }}>{asking ? "Hide Pi" : "Ask Pi"}</Button>}
        {threadId != null && <Button variant="muted" className="small-muted-button" disabled={resolving} title={resolved ? "Reopen this thread on GitHub" : "Resolve this thread on GitHub"} onClick={() => void changeResolution()}>{resolving ? "Saving…" : resolved ? "Reopen" : "Resolve"}</Button>}
        <a href={href} target="_blank" rel="noreferrer" className="thread-github-link" aria-label="Open thread on GitHub" title="Open thread on GitHub" onClick={(event) => event.stopPropagation()}><LinkExternalIcon size={14} /></a>
      </div>
    </div>
    {resolveError != null && <Flash variant="danger" role="alert">{resolveError}</Flash>}
    {!collapsed && body}
    {asking && !collapsed && askPi?.(() => setAsking(false))}
  </div>;
}

function ThreadReplyBox({ prUrl, kind, commentId, refreshGithubActivity }: { prUrl: string; kind: "issue" | "review"; commentId?: number; refreshGithubActivity: () => Promise<void> }) {
  const replyKey = `reply:${kind}:${commentId ?? "conversation"}`;
  const [unfinished, setUnfinished] = useUnfinishedComment(replyKey);
  const { submitting, error, submit, clearError } = useCommentSubmission(replyKey);
  const body = unfinished ?? "";
  // Only text is unfinished: an emptied composer leaves nothing to reopen.
  const setBody = (value: string) => setUnfinished(value.length > 0 ? value : undefined);
  const [composing, setComposing] = useState(unfinished != null);
  // A reply posted by another (or an unmounted) view of this thread closes this composer too.
  useEffect(() => { if (!submitting && unfinished == null) setComposing(false); }, [submitting]);
  async function submitReply() {
    if (body.trim().length === 0) return;
    await submit(async () => {
      await api("/api/comment/reply", { method: "POST", body: JSON.stringify({ prUrl, kind, commentId, body }) });
      setUnfinished(undefined);
      setComposing(false);
      await refreshGithubActivity();
    });
  }
  // Collapsed by default: a full editor under every thread makes the panel read like forms, not conversation.
  if (!composing) return <div className="thread-reply thread-reply-collapsed"><button type="button" className="thread-reply-trigger" onClick={() => setComposing(true)}>{body.trim().length > 0 ? "Continue reply…" : "Reply…"}</button></div>;
  return <div className="thread-reply thread-reply-box">
    {/* Read-only while posting: the posted text is cleared on success, so nothing typed meanwhile may be lost. */}
    <MarkdownEditor autoFocus readOnly={submitting} value={body} onChange={setBody} placeholder="Reply…" ariaLabel="Reply to thread" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setComposing(false); } }} />
    {error != null && <Flash variant="danger" className="operation-error" role="alert">Reply failed: {error}</Flash>}
    <div className="thread-reply-actions">
      <Button variant="muted" disabled={submitting} onClick={() => { setUnfinished(undefined); clearError(); setComposing(false); }}>Cancel</Button>
      <Button className="composer-submit" onClick={() => void submitReply()} disabled={submitting || body.trim().length === 0}>{submitting ? "Replying…" : error == null ? "Reply" : "Retry"}</Button>
    </div>
  </div>;
}

export function ExistingComments({ prUrl, comments, issueComments, reviewSummaries, refreshGithubActivity, collapseSignal, commentsCollapsed, toggleAllComments, onJumpToComment }: { prUrl: string; comments: PullReviewComment[]; issueComments: PullIssueComment[]; reviewSummaries: PullRequestReviewSummary[]; refreshGithubActivity: () => Promise<void>; collapseSignal: number; commentsCollapsed: boolean; toggleAllComments: () => void; onJumpToComment?: (target: ReturnType<typeof commentTarget>, rootId: number) => void }) {
  const [reviewerFilter, setReviewerFilter] = useState("");
  const reviewThreads = groupReviewComments(comments);
  const reviewer = reviewerHandle(reviewerFilter);
  const allComments = [...comments, ...issueComments, ...reviewSummaries];
  const reviewers = reviewerOptions(allComments);
  const filteredReviewSummaries = reviewSummaries.filter((review) => commentIncludesReviewer(review, reviewer));
  const filteredIssueComments = threadIncludesReviewer(issueComments, reviewer) ? issueComments : [];
  const filteredReviewThreads = reviewThreads.filter((thread) => threadIncludesReviewer(thread, reviewer));
  const visibleCount = filteredReviewThreads.reduce((count, thread) => count + thread.length, filteredIssueComments.length + filteredReviewSummaries.length);
  const totalCount = comments.length + issueComments.length + reviewSummaries.length;
  const toggleLabel = commentsCollapsed ? "Expand all" : "Collapse all";
  const inlineSummary = reviewThreads.length === 0 && totalCount > 0
    ? "No inline review threads. Conversation comments are shown here because GitHub does not attach them to file lines."
    : `${reviewThreads.length} inline review ${reviewThreads.length === 1 ? "thread" : "threads"} · ${issueComments.length} conversation ${issueComments.length === 1 ? "comment" : "comments"}`;
  return <section className="panel"><div className="section-head"><h2>Existing comments</h2>{totalCount > 0 && <Button variant="muted" className="small-muted-button" onClick={toggleAllComments}>{toggleLabel}</Button>}</div>{totalCount === 0 ? <p className="muted">No existing comments.</p> : <><p className="muted comment-placement-note">{inlineSummary}</p><div className="comment-filter"><label>Filter @<TextInput value={reviewerFilter} onChange={(event) => setReviewerFilter(event.target.value)} placeholder="reviewer" /></label>{reviewerFilter.trim().length > 0 && <Button variant="muted" className="small-muted-button" onClick={() => setReviewerFilter("")}>Clear</Button>}<span className="muted">{reviewer.length === 0 ? `${totalCount} shown` : `${visibleCount}/${totalCount} shown`}</span></div>{reviewers.length > 0 && <div className="reviewer-chips">{reviewers.map((login) => <button type="button" key={login} className={reviewer === login.toLowerCase() ? "active" : ""} onClick={() => setReviewerFilter(`@${login}`)}>@{login}</button>)}</div>}{visibleCount === 0 ? <p className="muted">No comments match @{reviewer}.</p> : <>{filteredReviewSummaries.map((review) => { const event = reviewEventLabel(review); return <GitHubThreadCard key={review.id} className={`comment review-event review-${review.state.toLowerCase()}`} title={`${review.user?.login ?? "Someone"} ${event.verb}`} subtitle={relativeTime(review.submitted_at ?? review.updated_at)} status={event.status} href={review.html_url} comments={[review]} commentKind="review-summary" prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} collapseSignal={collapseSignal} collapseComments={commentsCollapsed} />; })}{filteredIssueComments.length > 0 && <GitHubThreadCard title="Conversation" subtitle={commentCountLabel(filteredIssueComments.length)} href={filteredIssueComments[0].html_url} comments={filteredIssueComments} commentKind="issue" prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} collapseSignal={collapseSignal} collapseComments={commentsCollapsed} reply={<ThreadReplyBox prUrl={prUrl} kind="issue" refreshGithubActivity={refreshGithubActivity} />} />}{filteredReviewThreads.map((thread) => { const root = thread[0]; const rootId = root.in_reply_to_id ?? root.id; return <GitHubThreadCard key={rootId} title={commentLocationLabel(root)} subtitle={commentCountLabel(thread.length)} status={resolvedLabel(thread)} href={thread[0].html_url} comments={thread} commentKind="review" prUrl={prUrl} refreshGithubActivity={refreshGithubActivity} collapseSignal={collapseSignal} collapseComments={commentsCollapsed} reply={<ThreadReplyBox prUrl={prUrl} kind="review" commentId={thread[0].id} refreshGithubActivity={refreshGithubActivity} />} onJump={onJumpToComment != null ? () => onJumpToComment(commentTarget(root), rootId) : undefined} />; })}</>}</>}</section>;
}
