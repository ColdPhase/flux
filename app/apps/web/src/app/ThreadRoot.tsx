import type { ConversationMessage } from '@flux/contracts';
import { MessageObjects, MessageTaskCards } from '../work/inline';
import { useT } from '../i18n';
import type { MessageWorkPreview } from '../work/message-associations';
import { AgentAuthor, AuthorFace, DeletedSourceCitation, ShownAnswerName, SourceCitation, MessageTime, ViaTag, messageHue, shownAnswer, shownLabel } from './messageParts';
import { MessageContent, type PhotoActions } from '../composer/Files';
import { LinkPreviews, MessageText } from './MessageText';
import { useProjectShell } from '../project/data';
import { QuestionCard, WhenNoQuestion } from '../agents/QuestionCard';
import { PinnedLine } from '../pins/PinnedLine';

/** The message the thread answers, at its top: who said it, when, and what, with its cited source. */
export function ThreadRoot({ message, projectId, body, author, agentOwner = null, meId, writable, replies, firstDay = null, preview = null, onDenied, photo }: {
  message: ConversationMessage | null; projectId: string; body: string; author: string | null; agentOwner?: string | null; meId: string; writable: boolean; replies: number;
  /** The day of the first reply below: "3 replies · Today" is the one line between the root and its replies (#763 A5). */
  firstDay?: string | null;
  /** What was made from the root, from the thread's bounded association read (#155): the root is shown whole here. */
  preview?: MessageWorkPreview | null; onDenied: (cause: unknown) => void;
  /** Reply and Create task in the photo viewer, as this reader may use them (#348). */
  photo?: PhotoActions & { place?: string };
}) {
  const t = useT('stream');
  // An agent's answer its asker posted reads as that agent's message, for the asker too (#1232).
  const shown = message ? shownAnswer(message) : null;
  const mine = !!message && message.authorId === meId && !shown;
  const people = useProjectShell()?.people ?? null;
  return (
    <>
      <article className={`thread__root${mine ? ' is-mine' : ''}`} id={message ? `thread-root-${message.id}` : undefined} data-message-id={message?.id} {...(shown ? { 'data-shown-answer': '' } : {})} aria-label={shown && author ? shownLabel(shown, author).spoken : author ? (mine ? t('stream.thread.messageFromYou') : t('stream.thread.messageFrom', { name: author })) : t('stream.thread.opening')}>
        {message && author && !mine ? (
          <div className="thread__root-meta">
            <AuthorFace kind={message.authorId === null || shown ? 'agent' : 'human'} id={message.authorId} name={author} mine={mine} hue={messageHue(message)} />
            {shown ? <ShownAnswerName shown={shown} asker={author} /> : <>
              <strong>{message.authorId === null ? <AgentAuthor message={message} owner={agentOwner} /> : author}</strong>
              <ViaTag via={message.via} />
            </>}
          </div>
        ) : mine && message?.via ? <div className="thread__root-meta"><ViaTag via={message.via} /></div> : null}
        {message ? <PinnedLine messageId={message.id} /> : null}
        <MessageContent body={message?.body || !message ? <WhenNoQuestion projectId={projectId} messageId={message?.id ?? null}><div className={`message-body${message?.removedAt ? ' message-body--removed' : ''}`}><MessageText body={body} people={people} /></div></WhenNoQuestion> : null} files={message?.files} references={message?.references} context={message ? { author: author ?? undefined, at: message.createdAt, caption: message.body, ...photo } : undefined}>
          <LinkPreviews body={body} projectId={projectId} messageId={message?.id ?? null} />
          {message ? <MessageObjects message={message} projectId={projectId} preview={preview} /> : null}
          {message?.source ? <SourceCitation materialId={message.source.materialId} version={message.source.version} onDenied={onDenied} /> : message?.sourceDeleted ? <DeletedSourceCitation /> : null}
        </MessageContent>
        {message ? <MessageTime at={message.createdAt} /> : null}
        <MessageTaskCards preview={preview} />
        {message ? <QuestionCard projectId={projectId} messageId={message.id} meId={meId} writable={writable} /> : null}
      </article>
      {/* A thread nobody answered yet says nothing more: its head already says "0 replies" and the reply field waits under it (release audit
          ffcb07c: "Reply to this message. No new topic needed." was jargon the design does not draw). */}
      {replies ? <p className="thread__hint">{t('stream.replies.line', { count: replies, hasDay: firstDay ? 'yes' : 'no', day: firstDay ?? '' })}</p> : null}
    </>
  );
}
