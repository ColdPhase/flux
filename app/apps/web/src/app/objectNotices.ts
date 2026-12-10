import type { ObjectNotice } from '@flux/contracts';
import type { T, Values } from '../i18n';
import { noticeSource, whoseMessage } from './conversationEvents';

// What the conversation says about a decision (#694, F-026 P5). Pure functions: the stream and the
// open thread render the same lines, and the thread picks out the ones that came from it.

const FROM_MESSAGE = { yours: 'stream.object.fromYours', theirs: 'stream.object.fromTheirs', author: 'stream.object.fromAuthor' } as const;

/** The card's line after the name ("proposed a decision from <Jonas’s message>"): a whole message of the `stream` catalogue, whose `<0>` is the part that links, and where the link goes. */
export function objectPhrase(notice: ObjectNotice, authorOf: (messageId: string) => string | null, inThread: boolean, actor?: { name: string; mine: boolean }): { key: string; values: Values; linkTo?: 'message' | 'thread' } {
  const source = noticeSource(notice, authorOf);
  if (source.kind === 'message') {
    // In its own thread the line does not say where: it is already there.
    if (inThread) return { key: 'stream.object.proposed', values: {} };
    if (source.author) {
      const whose = whoseMessage(source.author, actor);
      return { key: FROM_MESSAGE[whose.which], values: { first: whose.first }, linkTo: 'message' };
    }
    return notice.conversationId ? { key: 'stream.object.inThread', values: {}, linkTo: 'thread' } : { key: 'stream.object.fromMessage', values: {} };
  }
  if (source.kind === 'thought') return { key: 'stream.object.fromThought', values: {} };
  if (source.kind === 'material') return { key: 'stream.object.fromSource', values: {} };
  return { key: 'stream.object.proposed', values: {} };
}

/** The card's state word: where the decision stands now. */
export function objectState(t: T, notice: ObjectNotice): { word: string; state: string } {
  if (notice.status === 'accepted') return { word: t('stream.object.accepted'), state: 'accepted' };
  if (notice.status === 'superseded') return { word: t('stream.object.replaced'), state: 'superseded' };
  return { word: t('stream.object.proposedState'), state: 'proposed' };
}

/** The object a line opens in Details. */
export function objectTarget(notice: ObjectNotice): { kind: 'decision'; id: string } {
  return { kind: 'decision', id: notice.decisionId };
}

/**
 * What came of one thread, oldest first: the decisions made from it (by the conversation of their first
 * source, or by any source among the messages the thread holds). A task made from a message already shows as a chip under
 * that message and as an announcement in the stream; a decision had neither.
 */
export function threadObjects(conversationId: string, messageIds: ReadonlySet<string>, objects: readonly ObjectNotice[]): ObjectNotice[] {
  return objects.filter((notice) => notice.conversationId === conversationId || notice.sources.some((source) => source.type === 'message' && messageIds.has(source.id)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
