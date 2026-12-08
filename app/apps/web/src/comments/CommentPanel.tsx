import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { DOC_COMMENT_LIMITS, type DocComment, type DocCommentMessage } from '@flux/contracts';
import { Avatar, Button, Icon, MEDIA, PanelActions, PanelGlyph, PanelMeta, sendsOnEnter, useMediaQuery } from '../ui';
import { focusOnOpen } from '../ui/focusField';
import { ApiError } from '../api/client';
import { OwnedPanelContent, useOwnedPanel } from '../app/ownedPanel';
import { ComposerMenu, composerOptions, composerTrigger, type ComposerOption } from '../app/ComposerMenu';
import { MessageText } from '../app/MessageText';
import { ViaTag, clock, day, when } from '../app/messageParts';
import { ComposerBox } from '../composer/ComposerBox';
import { useProjectShell } from '../project/data';
import './comments.css';

// The thread of a comment on a Wiki page, in the one detail panel (the phone's sheet): chip "Comment", "on <page>", Resolve and ×; the
// quoted passage, the messages and "Write a reply…" (C-85, #1648, board 4). The same panel lists the page's threads (⋯ › Comments) and holds
// the first message of a new one, with its passage quoted (Comment in the format bar).

export type CommentView =
  | { kind: 'list' }
  | { kind: 'thread'; thread: DocComment; removed: boolean; fromList: boolean }
  | { kind: 'draft'; quote: string };

interface Props {
  docId: string; pageTitle: string; meId: string;
  view: CommentView | null;
  threads: readonly DocComment[] | null;
  /** The threads whose passage is in the page now: the others are on removed text. */
  placed: ReadonlySet<string>;
  onOpen(commentId: string, fromList: boolean): void;
  onList(): void;
  onClose(): void;
  /** Scrolls the page to the thread's passage. */
  onQuote(commentId: string): void;
  onStart(body: string): Promise<void>;
  onReply(commentId: string, body: string): Promise<void>;
  onResolve(commentId: string, resolved: boolean): Promise<void>;
}

const author = (message: Pick<DocCommentMessage, 'author'>) => message.author.name;
const stamp = (iso: string) => { const shown = day(iso); return shown === 'Today' ? clock(iso) : `${shown} ${clock(iso)}`; };

export function CommentPanel({ docId, pageTitle, meId, view, threads, placed, onOpen, onList, onClose, onQuote, onStart, onReply, onResolve }: Props) {
  const key = !view ? null : view.kind === 'list' ? `comments:${docId}` : view.kind === 'draft' ? `comment:new:${docId}` : `comment:${view.thread.id}`;
  const back = view?.kind === 'thread' && view.fromList ? { label: 'Comments', run: onList } : undefined;
  const slot = useOwnedPanel(key ? { key, chip: view?.kind === 'list' ? 'Comments' : 'Comment', label: view?.kind === 'list' ? 'Comments' : 'Comment',
    closeLabel: view?.kind === 'list' ? 'Close comments' : 'Close comment', ...(back ? { back } : {}), onClose } : null);
  if (!view || !slot) return null;
  return (
    <OwnedPanelContent slot={slot} className="cthread" id="comment-panel">
      <PanelGlyph><Icon name="comment" size={14} /></PanelGlyph>
      <PanelMeta><span className="cthread__on">on {pageTitle || 'Untitled'}</span></PanelMeta>
      {view.kind === 'list' ? <CommentList threads={threads} placed={placed} onOpen={(id) => onOpen(id, true)} />
        : view.kind === 'draft' ? <Draft quote={view.quote} onStart={onStart} />
          : <Thread key={view.thread.id} thread={view.thread} removed={view.removed} meId={meId} onQuote={() => onQuote(view.thread.id)}
            onReply={(body) => onReply(view.thread.id, body)} onResolve={(resolved) => onResolve(view.thread.id, resolved)} />}
    </OwnedPanelContent>
  );
}

function Quote({ quote, removed, onClick }: { quote: string; removed: boolean; onClick?: () => void }) {
  const words = `“${quote.length > 400 ? `${quote.slice(0, 399)}…` : quote}”`;
  return (
    <div className={`cthread__quote${removed ? ' is-removed' : ''}`}>
      {removed ? <p className="cthread__removed">On removed text</p> : null}
      {onClick && !removed ? <button type="button" className="cthread__quote-t" onClick={onClick} data-tip="Show in the page">{words}</button> : <p className="cthread__quote-t">{words}</p>}
    </div>
  );
}

function Thread({ thread, removed, meId, onQuote, onReply, onResolve }: {
  thread: DocComment; removed: boolean; meId: string; onQuote(): void; onReply(body: string): Promise<void>; onResolve(resolved: boolean): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const people = useProjectShell()?.people ?? null;
  const resolve = async () => {
    setBusy(true); setProblem('');
    try { await onResolve(!thread.resolved); } catch (cause) { setProblem(failure(cause, 'This comment could not be changed. Try again.')); } finally { setBusy(false); }
  };
  return (
    <>
      {thread.canResolve ? (
        <PanelActions>
          <Button size="sm" variant="secondary" icon={thread.resolved ? 'undo' : 'resolve'} busy={busy} onClick={() => void resolve()}>
            {thread.resolved ? 'Reopen' : 'Resolve'}
          </Button>
        </PanelActions>
      ) : null}
      <div className="cthread__body">
        <Quote quote={thread.quote} removed={removed} onClick={onQuote} />
        {thread.resolved ? <p className="cthread__state"><Icon name="resolve" size={13} />Resolved{thread.resolved.by ? ` by ${thread.resolved.by.id === meId ? 'you' : thread.resolved.by.name}` : ''} · <time dateTime={thread.resolved.at} title={when(thread.resolved.at)}>{stamp(thread.resolved.at)}</time></p> : null}
        <ol className="cthread__msgs" aria-label="Messages">
          {thread.messages.map((message) => (
            <li key={message.id} className="cthread__msg">
              <p className="cthread__who">
                <Avatar name={author(message)} id={message.author.id} size="sm" tone={message.author.id === meId ? 'me' : 'neutral'} />
                <b>{author(message)}</b><ViaTag via={message.author.via} />
                <time dateTime={message.createdAt} title={when(message.createdAt)}>{stamp(message.createdAt)}</time>
              </p>
              <div className="cthread__bubble"><MessageText body={message.body} people={people} /></div>
            </li>
          ))}
        </ol>
        {problem ? <p className="cthread__problem" role="alert">{problem}</p> : null}
      </div>
      <CommentComposer id="comment-composer" label="Reply to this comment" placeholder={['Write a reply…', 'Reply']} meId={meId} onSend={onReply} />
    </>
  );
}

function Draft({ quote, onStart }: { quote: string; onStart(body: string): Promise<void> }) {
  return (
    <>
      <div className="cthread__body"><Quote quote={quote} removed={false} /></div>
      <CommentComposer id="comment-composer" label="Write a comment" placeholder={['Write a comment…', 'Comment']} meId={null} onSend={onStart} focus />
    </>
  );
}

function CommentList({ threads, placed, onOpen }: { threads: readonly DocComment[] | null; placed: ReadonlySet<string>; onOpen(id: string): void }) {
  if (!threads) return <div className="cthread__body"><p className="cthread__empty" aria-busy="true">Reading the comments…</p></div>;
  if (!threads.length) return <div className="cthread__body"><p className="cthread__empty">No comments yet. Select words in the page and press Comment.</p></div>;
  // Open threads first, then resolved ones; newest first within each.
  const ordered = [...threads.filter((thread) => !thread.resolved), ...threads.filter((thread) => thread.resolved)];
  return (
    <div className="cthread__body">
      <ul className="ccomments" aria-label="Comments on this page">
        {ordered.map((thread) => {
          const last = thread.messages.at(-1);
          return (
            <li key={thread.id}>
              <button type="button" className={`ccomments__row${thread.resolved ? ' is-resolved' : ''}`} onClick={() => onOpen(thread.id)}>
                <span className="ccomments__quote">{placed.has(thread.id) || thread.resolved ? null : <span className="ccomments__tag">On removed text · </span>}“{thread.quote}”</span>
                {last ? <span className="ccomments__last"><b>{author(last)}</b> {last.body}</span> : null}
                <span className="ccomments__meta">{thread.messages.length} {thread.messages.length === 1 ? 'message' : 'messages'}{thread.resolved ? ' · Resolved' : ''}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function failure(cause: unknown, otherwise: string) {
  if (cause instanceof ApiError && cause.code === 'DOC_LIVE_GENERATION_CHANGED') return 'The page’s text was replaced meanwhile. Select the words again and press Comment.';
  if (cause instanceof ApiError && cause.code === 'COMMENT_RESOLVE_FORBIDDEN') return 'Only who started this comment, or someone who can edit the page, can resolve it.';
  if (cause instanceof ApiError && (cause.status === 404 || cause.status === 403)) return 'This comment is not there any more.';
  return otherwise;
}

/** "Write a reply…": the one composer, with `@` naming the space's people as in a message (their names notify them). */
function CommentComposer({ id, label, placeholder, meId, onSend, focus = false }: {
  id: string; label: string; placeholder: readonly string[]; meId: string | null; onSend(body: string): Promise<void>; focus?: boolean;
}) {
  const touch = useMediaQuery(MEDIA.touch);
  const people = useProjectShell()?.people ?? null;
  const [value, setValue] = useState('');
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [menuOff, setMenuOff] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const menuId = `${useId()}-menu`;
  useEffect(() => { if (focus) focusOnOpen(field.current); }, [focus]);
  const trigger = menuOff ? null : composerTrigger(value, caret);
  const options: ComposerOption[] = trigger?.char === '@' ? composerOptions(trigger, { people, meId: meId ?? '' }) : [];
  const open = options.length > 0;
  const shown = Math.min(active, Math.max(0, options.length - 1));
  const pick = (option: ComposerOption) => {
    if (!trigger) return;
    const next = value.slice(0, trigger.start) + option.insert + value.slice(caret);
    const at = trigger.start + option.insert.length;
    setValue(next); setCaret(at); setActive(0);
    requestAnimationFrame(() => field.current?.setSelectionRange(at, at));
  };
  const send = async () => {
    const body = value.trim();
    if (!body || sending) return;
    setSending(true); setProblem('');
    try { await onSend(body); setValue(''); setCaret(0); }
    catch (cause) { setProblem(failure(cause, 'Your message was not sent. It is still here: try again.')); }
    finally { setSending(false); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setActive((shown + 1) % options.length); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActive((shown - 1 + options.length) % options.length); return; }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) { event.preventDefault(); pick(options[shown]!); return; }
      if (event.key === 'Escape') { event.preventDefault(); setMenuOff(true); return; }
    }
    if (sendsOnEnter(event, touch)) { event.preventDefault(); void send(); }
  };
  return (
    <form className="cthread__composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {problem ? <p className="cthread__problem" role="alert">{problem}</p> : null}
      <ComposerBox id={id} label={label} fieldRef={field} value={value} placeholder={placeholder} maxLength={DOC_COMMENT_LIMITS.body} disabled={sending}
        onChange={(next, position) => { setValue(next); setCaret(position); setMenuOff(false); setActive(0); setProblem(''); }} onSelect={setCaret} onKeyDown={onKeyDown}
        fieldProps={{ 'aria-controls': open ? menuId : undefined, 'aria-activedescendant': open ? `${menuId}-${options[shown]!.id}` : undefined }}
        sendLabel="Send" sendDisabled={!value.trim() || sending} onSend={() => void send()}
        menu={<ComposerMenu open={open} id={menuId} options={options} active={shown} trigger="@" onPick={pick} onHover={setActive} />} />
    </form>
  );
}
