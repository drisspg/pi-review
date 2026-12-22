import { Button } from "./Button";
import { ActionMenu, ActionMenuItem } from "./ActionMenu";
import { unfinishedComments, useUnfinishedComment } from "./UnfinishedComments";
import { commentedLines } from "../lib/comments";
import { writeClipboard } from "../lib/dom";

export type UnsentComment = { key: string; label: string; reveal: () => void };

const UNPLACED_ID = "unplaced-comments";
export const unplacedComments = (): HTMLElement | null => document.getElementById(UNPLACED_ID);

/** Its own component so that opening the menu reads the texts as they are then. */
function UnsentCommentsList({ prKey, comments }: { prKey: string; comments: UnsentComment[] }) {
  const store = unfinishedComments(prKey);
  return <>
    {comments.map(({ key, label, reveal }) => <ActionMenuItem key={key} onSelect={reveal}><span className="unsent-comment-label">{label}</span><span className="unsent-comment-preview">{store.get(key)}</span></ActionMenuItem>)}
    {!store.isPersistent() && <p className="unsent-comments-warning" role="alert">The browser could not store the last change. Do not reload before you add or copy it.</p>}
  </>;
}

/** Always in the review bar while the PR has unsent text, since its box may be folded, off screen or in a closed file. */
export function UnsentCommentsMenu({ prKey, comments }: { prKey: string; comments: UnsentComment[] }) {
  if (comments.length === 0) return null;
  return <ActionMenu trigger={<Button variant="muted" className="small-muted-button unsent-comments-button" title="Comments you started and have not added, posted or discarded">Unsent {comments.length}</Button>}>
    <UnsentCommentsList prKey={prKey} comments={comments} />
  </ActionMenu>;
}

function UnplacedComment({ comment: { key, label } }: { comment: UnsentComment }) {
  const [body, setBody] = useUnfinishedComment(key);
  const code = commentedLines(key)?.code?.[2]?.trim();
  return <div className="inline-thread review-thread unplaced-comment">
    <div className="thread-head">
      <div className="thread-title"><strong>Unsent comment</strong><span>{label}</span></div>
      <div className="actions"><Button variant="muted" className="small-muted-button" onClick={() => void writeClipboard(body ?? "")}>Copy</Button><Button variant="muted" className="small-muted-button" onClick={() => setBody(undefined)}>Discard</Button></div>
    </div>
    {code && <code className="unplaced-comment-code">{code}</code>}
    <p>{body}</p>
  </div>;
}

export function UnplacedComments({ comments }: { comments: UnsentComment[] }) {
  if (comments.length === 0) return null;
  return <section id={UNPLACED_ID} aria-label="Unsent comments without a line">
    <div className="fold neighbor">The place of these unsent comments is gone from this diff, or no longer certain. Copy a text to where it belongs now, or discard it.</div>
    {comments.map((comment) => <UnplacedComment key={comment.key} comment={comment} />)}
  </section>;
}
