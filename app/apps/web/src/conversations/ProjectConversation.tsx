import type { Conversation, ConversationMessage } from '@flux/contracts';
import { useMemo } from 'react';
import { useT } from '../i18n';
import { useLoaderData, useRouteLoaderData } from 'react-router';
import { outboxView } from '../composer/draft';
import { useFileDrop } from '../composer/Files';
import { Button, MEDIA, useMediaQuery } from '../ui';
import { useShellData } from '../app/data';
import { useShellActions } from '../app/shellContext';
import { OneConversation, type PaneProps } from '../app/OneConversation';
import { threadObjects } from '../app/objectNotices';
import { useSpaceAi } from '../ai/spaceAi';
import { useProjectQuestions } from '../agents/questions';
import { useAgentOwners } from '../agents/owners';
import { useConversationAssistant } from '../assistant/useConversationAssistant';
import { PrivateAiLines, hasPrivateAiLines } from '../assistant/PrivateAiLines';
import { useFollowEnd } from '../assistant/useFollowEnd';
import { useAssistantChanges } from '../assistant/WaitingChanges';
import { agentAuthorLabel, personName } from '../docs/format';
import { useTyping } from '../typing/useTyping';
import { useCreateWorkFromMessage } from '../work/inline';
import { MessageWorkPages } from '../work/MessageWorkPages';
import '../app/project-conversation.css';
import { feedEntries } from './feed';
import { PROJECT_THREAD_ROUTE, type ProjectViewData } from './loader';
import { PaneComposer } from './PaneComposer';
import { usePaneAccess, usePaneCore } from './paneCore';
import { ThreadFeed } from './ThreadFeed';
import { useAskBar } from './useAskBar';
import { useAssistantAsk } from './useAssistantAsk';
import { useComposerDrafts } from './useComposerDrafts';
import { useComposerMenu } from './useComposerMenu';
import { useComposerSend } from './useComposerSend';
import { useThreadPlace } from './useThreadPlace';
import { useThreadReading } from './useThreadReading';
import { useThreadReplies } from './useThreadReplies';

export function ProjectConversation() {
  // The stream's reads and the open thread's come from two routes, so opening or closing a thread never reads the stream again (#1689).
  const view = useLoaderData() as ProjectViewData;
  const thread = useRouteLoaderData(PROJECT_THREAD_ROUTE) as Conversation | undefined;
  const data = useMemo(() => ({ ...view, conversation: thread ?? null }), [view, thread]);
  const { me } = useShellData();
  // Agents' questions with ready answers (S14): one read of the project's questions for every card below.
  const aiOn = !useSpaceAi(data.project.id).blocked;
  useProjectQuestions(data.project.id, me.user.id, aiOn);
  return <div className="project-page">
    <OneConversation key={`${me.user.id}:${data.project.id}`} data={data} Pane={ProjectConversationContent} />
  </div>;
}

/**
 * One conversation's pane: in the stream it is the composer that starts a root (UI116-1); in the thread
 * beside it, the replies with their own composer and assistant. The parts live in this folder:
 * the replies (`useThreadReplies`), how they are read (`useThreadReading`, `useThreadPlace`), the composer
 * (`useComposerDrafts`, `useComposerMenu`, `useComposerSend`), the assistant (`useAssistantAsk`, `useAskBar`)
 * and the views (`ThreadFeed`, `PaneComposer`).
 */
function ProjectConversationContent({ data, variant, feed, rootHeader, rootMessageId = null, objects = [], onPosted, onSending, newestRootAt, onThreadSize, onOpenDiscussion }: PaneProps) {
  const t = useT('conversations');
  // Touch devices add a line with Enter and send with the button (#189).
  const touch = useMediaQuery(MEDIA.touch);
  const core = usePaneCore(data, variant);
  const { me, project, conversation, writable, aiOff, composerId } = core;
  const { openDetails } = useShellActions();
  const { accessLost, hideIfDenied } = usePaneAccess(core);
  const drafts = useComposerDrafts(core);
  const { asking, publicComposer } = drafts;
  // Whether a reply is written: only then do the lines about linked work say it is kept (round 15 confirm S4).
  const typed = !!publicComposer.draft.body.trim() || publicComposer.draft.files.length > 0;
  const thread = useThreadReplies(core, { sent: publicComposer.sent, hideIfDenied, onThreadSize });
  const { messages } = thread;
  // The signed-in person's own assistant (#68, #842): ask mode, their working line and their private answers, here or in the space's main conversation.
  const assistant = useConversationAssistant({ meId: me.user.id, place: core.place, enabled: !aiOff,
    onShown: () => { if (conversation) void thread.refresh(); else onSending?.(); } });
  // The person's own agent at work, and what it answered, are at the end of the stream or thread: a new one comes into view (#842).
  const privateItems = [...assistant.privateAnswers.map((item) => item.id), assistant.run?.id ?? ''].join(',');
  useFollowEnd(() => document.querySelector<HTMLElement>(conversation ? '.thread__feed' : '.project-convo__feed.is-stream'), privateItems.replaceAll(',', '') ? privateItems : '', assistant.run?.id ?? null);
  const outbox = outboxView(messages, conversation ? publicComposer.pending : [], publicComposer.sent, me.user.id);
  const reading = useThreadReading(core, { messages, rootMessageId, accessLost, hideIfDenied });
  // Typing (#155) is the thread's: an ephemeral signal to the people who can read this conversation. The
  // stream's composer has no conversation yet, so it has no typing scope.
  const typing = useTyping(me.user.id, conversation && !accessLost ? { kind: 'conversation', id: conversation.id } : null, writable && !asking && !drafts.busy);
  const ask = useAssistantAsk(core, { drafts, assistant, scrollRef: reading.scrollRef, scrollToEnd: reading.scrollToEnd });
  const askBar = useAskBar(core, assistant, ask);
  const menu = useComposerMenu(core, { drafts, assistant, ask, typing });
  const actions = useComposerSend(core, { drafts, menu, ask, thread, typing, touch, rootMessageId, newestRootAt, scrollToEnd: reading.scrollToEnd, hideIfDenied, onPosted, onSending });
  const { arrived, seen, unreadFrom, newBelow } = useThreadPlace(core, { thread, reading, outbox, rootMessageId, hideIfDenied });
  // Files dropped anywhere on the conversation join its draft (#348).
  const drop = useFileDrop(publicComposer, writable && !asking);
  const makeWork = useCreateWorkFromMessage(project);
  // A person who left the company or was removed is "Stefan Kowal (removed)", by the name the server gives their messages (#1424, 2026-11-17).
  const removedNames = new Map(messages.flatMap((item) => (item.authorId !== null && item.removedAuthorName ? [[item.authorId, item.removedAuthorName] as const] : [])));
  const author = (id: string) => personName(id, { id: me.user.id, name: me.user.name }, data.members, core.people, removedNames.get(id));
  const messageAuthor = (item: ConversationMessage) => item.authorId !== null ? author(item.authorId) : agentAuthorLabel(item.author);
  const owners = useAgentOwners(project);
  // The owner's waiting changes (F-027 A3): refreshed when their run moves.
  const changes = useAssistantChanges(conversation?.id ?? null, `${assistant.run?.id ?? ''}:${assistant.run?.status ?? ''}:${assistant.tick}`, !aiOff);

  if (accessLost) return <div className="pane-scroll"><div className="pane-in project-setup" role="alert"><h2>{t('conversations.access.title')}</h2><p>{t('conversations.access.body')}</p></div></div>;
  // The root sits at the thread's top (and in the stream); the list holds its replies.
  // What came of this thread (#694): the decisions made from it stand among its replies, in time order.
  const made = conversation ? threadObjects(conversation.id, new Set(messages.map((message) => message.id)), objects) : [];
  // A decision's discussion has no root message (#1424): its head is the decision, and its first message is a reply like the others.
  const entries = feedEntries(messages.filter((message) => message.sequence > 1 || !!conversation?.decision), !!thread.olderCursor, made);
  const { messageWork, referenceWork } = reading;
  const others = (core.people ?? []).filter((person) => person.kind === 'human' && person.id !== me.user.id).map((person) => person.name.trim().split(/\s+/)[0] || person.name);
  const privateAi = { assistant, changes, others, lookups: { projectId: project.id, messages, work: referenceWork.rows, author, people: core.people } };
  return <div className={`${conversation ? 'thread__pane' : 'project-convo'}${drop.dropping ? ' is-dropping' : ''}`} {...drop.handlers} data-project-id={conversation ? undefined : project.id}
    data-associations-observed-at={conversation ? messageWork.page?.observedAt : undefined} data-associations-phase={conversation ? messageWork.state.phase : undefined}
    data-references-observed-at={conversation ? referenceWork.observation?.observedAt : undefined} data-references-phase={conversation ? referenceWork.state.phase : undefined}>
    {/* The stream is given its end only when there is one: an empty conversation's "Where do we start?" stands only while nothing is in it (founder check 2026-11-17). */}
    {!conversation ? feed?.(hasPrivateAiLines(assistant) ? <PrivateAiLines assistant={assistant} meId={me.user.id} meName={me.user.name} others={others} composerId={composerId} lookups={privateAi.lookups} own /> : null) : <ThreadFeed core={core} thread={thread} reading={reading} entries={entries} outbox={outbox} publicComposer={publicComposer} privateAi={privateAi} owners={owners}
      people={core.people} makeWork={makeWork} arrived={arrived} seen={seen} messageAuthor={messageAuthor} openDetails={openDetails} hideIfDenied={hideIfDenied}
      waitingHere={ask.waitingHere} rootHeader={rootHeader} rootMessageId={rootMessageId} unreadFrom={unreadFrom} newBelow={newBelow} onOpenDiscussion={onOpenDiscussion} />}
    {conversation ? <MessageWorkPages read={messageWork} typed={typed} /> : null}
    {conversation && referenceWork.state.phase === 'unavailable' ? <div className="ws-message-pages" role="alert">{t('conversations.project.referencesUnavailable', { typed: typed ? 'yes' : 'no' })} <Button variant="link" size="sm" onClick={referenceWork.refresh}>{t('conversations.project.refreshReferences')}</Button></div> : null}
    <PaneComposer core={core} drafts={drafts} menu={menu} actions={actions} ask={ask} askBar={askBar} assistant={assistant} typing={typing}
      readFailure={thread.readFailure} />
  </div>;
}
