import { useMemo } from 'react';
import { useMatches, useRouteLoaderData } from 'react-router';
import { plainMessageText, type Conversation, type ConversationRootWindow } from '@flux/contracts';
import { Icon } from '../ui';
import { useShellData } from '../app/data';
import { PROJECT_THREAD_ROUTE, type ProjectViewData } from '../conversations/loader';
import { useT } from '../i18n';
import { audienceLine, useProjectShell } from './data';

/**
 * The Conversation tab's reads: the open thread, if any (its own route, #1689), and the stream's newest roots (UI116-1). Null outside the
 * conversation.
 */
export function useOpenConversation(): { conversation: Conversation | null; roots?: ConversationRootWindow } | null {
  const thread = useRouteLoaderData(PROJECT_THREAD_ROUTE) as Conversation | undefined;
  const stream = useMatches().find((entry) => entry.loaderData && typeof entry.loaderData === 'object' && 'roots' in entry.loaderData)?.loaderData as ProjectViewData | undefined;
  return useMemo(() => (stream ? { conversation: thread ?? null, roots: stream.roots } : null), [thread, stream]);
}

/**
 * The owning context stays visible when a phone reader scrolls down to sources, in a message's linked objects (#117): the space, the
 * thread when one is open, and who can read them.
 */
export function OverviewContext() {
  const t = useT('projects');
  const shell = useProjectShell();
  const open = useOpenConversation();
  const { me } = useShellData();
  if (!shell) return null;
  const title = open?.conversation && plainMessageText(open.conversation.firstMessageBody).split('\n')[0];
  return <div className="ov-panel-context" aria-label={t('projects.overview.context')}>
    <strong>{shell.project.name}</strong>
    {title ? <span title={title}>{title}</span> : null}
    <small><Icon name={shell.project.visibility === 'workspace' ? 'people' : 'lock'} size={11} />{audienceLine(shell.people, me.user.id)}</small>
  </div>;
}
