import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { DOC_COMMENT_LIMITS, type DocComment, type DocCommentMessage } from '@flux/contracts';
import { Avatar, Button, Icon, MEDIA, PanelActions, PanelGlyph, PanelMeta, sendsOnEnter, useMediaQuery } from '../ui';
import { focusOnOpen } from '../ui/focusField';
import { ApiError } from '../api/client';
import { useT, type T } from '../i18n';
import { OwnedPanelContent, useOwnedPanel } from '../app/ownedPanel';
import { ComposerMenu, composerOptions, composerTrigger, type ComposerOption } from '../app/ComposerMenu';
import { MessageText } from '../app/MessageText';
import { ViaTag, clock, day, when } from '../app/messageParts';
import { isToday } from '../app/timeFormat';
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
const stamp = (iso: string) => isToday(iso) ? clock(iso) : `${day(iso)} ${clock(iso)}`;

export function CommentPanel({ docId, pageTitle, meId, view, threads, placed, onOpen, onList, onClose, onQuote, onStart, onReply, onResolve }: Props) {
  const t = useT('comments');
  const key = !view ? null : view.kind === 'list' ? `comments:${docId}` : view.kind === 'draft' ? `comment:new:${docId}` : `comment:${view.thread.id}`;
  const back = view?.kind === 'thread' && view.fromList ? { label: t('comments.panel.list'), run: onList } : undefined;
  const slot = useOwnedPanel(key ? { key, chip: view?.kind === 'list' ? t('comments.panel.list') : t('comments.panel.one'), label: view?.kind === 'list' ? t('comments.panel.list') : t('comments.panel.one'),
    closeLabel: view?.kind === 'list' ? t('comments.panel.closeList') : t('comments.panel.closeOne'), ...(back ? { back } : {}), onClose } : null);
  if (!view || !slot) return null;
  return (
    <OwnedPanelContent slot={slot} className="cthread" id="comment-panel">
      <PanelGlyph><Icon name="comment" size={14} /></PanelGlyph>
      <PanelMeta><span className="cthread__on">{t('comments.panel.on', { title: pageTitle || t('comments.panel.untitled') })}</span></PanelMeta>
      {view.kind === 'list' ? <CommentList threads={threads} placed={placed} onOpen={(id) => onOpen(id, true)} />
        : view.kind === 'draft' ? <Draft quote={view.quote} onStart={onStart} />
          : <Thread key={view.thread.id} thread={view.thread} removed={view.removed} meId={meId} onQuote={() => onQuote(view.thread.id)}
            onReply={(body) => onReply(view.thread.id, body)} onResolve={(resolved) => onResolve(view.thread.id, resolved)} />}
    </OwnedPanelContent>
  );
}

function Quote({ quote, removed, onClick }: { quote: string; removed: boolean; onClick?: () => void }) {
  const t = useT('comments');
  const words = `“${quote.length > 400 ? `${quote.slice(0, 399)}…` : quote}”`;
  return (
    <div className={`cthread__quote${removed ? ' is-removed' : ''}`}>
      {removed ? <p className="cthread__removed">{t('comments.quote.removed')}</p> : null}
      {onClick && !removed ? <button type="button" className="cthread__quote-t" onClick={onClick} data-tip={t('comments.quote.show')}>{words}</button> : <p className="cthread__quote-t">{words}</p>}
    </div>
  );
}

function Thread({ thread, removed, meId, onQuote, onReply, onResolve }: {
  thread: DocComment; removed: boolean; meId: string; onQuote(): void; onReply(body: string): Promise<void>; onResolve(resolved: boolean): Promise<void>;
}) {
  const t = useT('comments');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const people = useProjectShell()?.people ?? null;
  const resolve = async () => {
    setBusy(true); setProblem('');
    try { await onResolve(!thread.resolved); } catch (cause) { setProblem(failure(t, cause, t('comments.error.change'))); } finally { setBusy(false); }
  };
  return (
    <>
      {thread.canResolve ? (
        <PanelActions>
          <Button size="sm" variant="secondary" icon={thread.resolved ? 'undo' : 'resolve'} busy={busy} onClick={() => void resolve()}>
            {thread.resolved ? t('comments.thread.reopen') : t('comments.thread.resolve')}
          </Button>
        </PanelActions>
      ) : null}
      <div className="cthread__body">
        <Quote quote={thread.quote} removed={removed} onClick={onQuote} />
        {thread.resolved ? <p className="cthread__state"><Icon name="resolve" size={13} />{t('comments.thread.resolved', { by: !thread.resolved.by ? 'none' : thread.resolved.by.id === meId ? 'you' : 'name', name: thread.resolved.by?.name ?? '' })} · <time dateTime={thread.resolved.at} title={when(thread.resolved.at)}>{stamp(thread.resolved.at)}</time></p> : null}
        <ol className="cthread__msgs" aria-label={t('comments.thread.messages')}>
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
      <CommentComposer id="comment-composer" label={t('comments.reply.label')} placeholder={[t('comments.reply.placeholder'), t('comments.reply.short')]} meId={meId} onSend={onReply} />
    </>
  );
}

function Draft({ quote, onStart }: { quote: string; onStart(body: string): Promise<void> }) {
  const t = useT('comments');
  return (
    <>
      <div className="cthread__body"><Quote quote={quote} removed={false} /></div>
      <CommentComposer id="comment-composer" label={t('comments.draft.label')} placeholder={[t('comments.draft.placeholder'), t('comments.draft.short')]} meId={null} onSend={onStart} focus />
    </>
  );
}

function CommentList({ threads, placed, onOpen }: { threads: readonly DocComment[] | null; placed: ReadonlySet<string>; onOpen(id: string): void }) {
  const t = useT('comments');
  if (!threads) return <div className="cthread__body"><p className="cthread__empty" aria-busy="true">{t('comments.list.loading')}</p></div>;
  if (!threads.length) return <div className="cthread__body"><p className="cthread__empty">{t('comments.list.empty')}</p></div>;
  // Open threads first, then resolved ones; newest first within each.
  const ordered = [...threads.filter((thread) => !thread.resolved), ...threads.filter((thread) => thread.resolved)];
  return (
    <div className="cthread__body">
      <ul className="ccomments" aria-label={t('comments.list.label')}>
        {ordered.map((thread) => {
          const last = thread.messages.at(-1);
          return (
            <li key={thread.id}>
              <button type="button" className={`ccomments__row${thread.resolved ? ' is-resolved' : ''}`} onClick={() => onOpen(thread.id)}>
                <span className="ccomments__quote">{placed.has(thread.id) || thread.resolved ? null : <span className="ccomments__tag">{t('comments.list.removed')}</span>}“{thread.quote}”</span>
                {last ? <span className="ccomments__last"><b>{author(last)}</b> {last.body}</span> : null}
                <span className="ccomments__meta">{t('comments.list.count', { count: thread.messages.length, resolved: thread.resolved ? 'yes' : 'no' })}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function failure(t: T, cause: unknown, otherwise: string) {
  if (cause instanceof ApiError && cause.code === 'DOC_LIVE_GENERATION_CHANGED') return t('comments.error.replaced');
  if (cause instanceof ApiError && cause.code === 'COMMENT_RESOLVE_FORBIDDEN') return t('comments.error.forbidden');
  if (cause instanceof ApiError && (cause.status === 404 || cause.status === 403)) return t('comments.error.gone');
  return otherwise;
}

/** "Write a reply…": the one composer, with `@` naming the space's people as in a message (their names notify them). */
function CommentComposer({ id, label, placeholder, meId, onSend, focus = false }: {
  id: string; label: string; placeholder: readonly string[]; meId: string | null; onSend(body: string): Promise<void>; focus?: boolean;
}) {
  const t = useT('comments');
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
    catch (cause) { setProblem(failure(t, cause, t('comments.error.send'))); }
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
        sendLabel={t('comments.send')} sendDisabled={!value.trim() || sending} onSend={() => void send()}
        menu={<ComposerMenu open={open} id={menuId} options={options} active={shown} trigger="@" onPick={pick} onHover={setActive} />} />
    </form>
  );
}
