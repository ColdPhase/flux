import { useCallback, useEffect, useRef, useState } from 'react';
import { PROJECT_NOTIFICATIONS_CHANGED_EVENT } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useStreamEvents } from '../api/stream';
import { useShellData } from '../app/data';
import { Button, PanelActions, useToast } from '../ui';
import { useT } from '../i18n';
import { getFollow, setFollow } from './api';

const PROJECT_MESSAGE_SENT_EVENT = 'project.message_sent.v1';

/**
 * Follow and Following in a thread's header (#1249): whether this thread's replies notify the person. They follow it without choosing
 * when they started it, wrote in it or were mentioned in it; Following stops its replies, and Follow brings them back. It reads and
 * writes the same preferences the Inbox, push and email use (`/notification-preferences/follows`), and another tab's change arrives
 * as a stream event of the space and is read again; nothing polls. Drawn in the panel's head, where its quiet actions sit.
 */
export function ThreadFollow({ conversationId, projectId }: { conversationId: string; projectId: string }) {
  const t = useT('notifications');
  const identity = useShellData().me.user.id;
  const toast = useToast();
  const [state, setState] = useState<{ id: string; following: boolean } | null>(null);
  // A newer read or choice is the truth: an older answer arriving late never undoes it.
  const version = useRef(0);
  const read = useCallback(() => {
    const mine = ++version.current;
    void getFollow(conversationId).then((answer) => {
      if (mine === version.current) setState({ id: conversationId, following: answer.following });
    }, () => undefined);
  }, [conversationId]);
  useEffect(read, [read]);
  const known = state?.id === conversationId ? state.following : null;
  useStreamEvents(identity, (event) => {
    if (event.kind === PROJECT_NOTIFICATIONS_CHANGED_EVENT && event.objectId === projectId) read();
    // Writing in a thread follows it, with no event of its own: while the head says Follow, a message of the space is the moment to ask again.
    else if (event.kind === PROJECT_MESSAGE_SENT_EVENT && event.objectId === projectId && known === false) read();
  }, read);
  if (known === null) return null;
  const choose = async () => {
    const mine = ++version.current;
    setState({ id: conversationId, following: !known });
    try {
      const answer = await setFollow({ conversationId, following: !known });
      if (mine === version.current) setState({ id: conversationId, following: answer.following });
    } catch (error) {
      if (mine === version.current) setState({ id: conversationId, following: known });
      toast({ message: error instanceof ApiError && error.status < 500 && error.status !== 404 ? error.message : known ? t('notifications.follow.unfollowFailed') : t('notifications.follow.failed'), tone: 'danger' });
    }
  };
  return (
    <PanelActions>
      <Button variant="quiet" size="sm" icon={known ? 'check' : 'plus'} className="thread-follow" data-following={known ? '' : undefined}
        title={known ? t('notifications.follow.followingHint') : t('notifications.follow.hint')} onClick={() => void choose()}>
        {known ? t('notifications.follow.following') : t('notifications.follow.follow')}
      </Button>
    </PanelActions>
  );
}
