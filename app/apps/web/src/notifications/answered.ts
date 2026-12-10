import { useEffect } from 'react';
import { useToast } from '../ui';
import { useT } from '../i18n';
import { INBOX_ANSWERED, announceInboxChange } from './api';
import { leaveQueues, restoreNeedsYou } from './needsYou';

/**
 * A reply answers what its author was asked or mentioned in that conversation (#1170): the server takes those items out of their
 * Inbox as Done does, and the shell says so once, wherever the reply was written, with Undo (`Z`) bringing them back.
 */
export function useAnsweredInbox(userId: string) {
  const t = useT('notifications');
  const toast = useToast();
  useEffect(() => {
    const answered = (event: Event) => {
      const keys = (event as CustomEvent<readonly string[]>).detail;
      if (!keys?.length) return;
      leaveQueues(userId, keys);
      toast({ message: t('notifications.answered.replied'), action: { label: t('notifications.answered.undo'), key: 'Z', onClick: () => {
        Promise.all(keys.map((key) => restoreNeedsYou(key))).then(announceInboxChange, () => {
          announceInboxChange();
          toast({ message: t('notifications.answered.undoFailed'), tone: 'danger' });
        });
      } } });
    };
    window.addEventListener(INBOX_ANSWERED, answered);
    return () => window.removeEventListener(INBOX_ANSWERED, answered);
  }, [userId, toast, t]);
}
