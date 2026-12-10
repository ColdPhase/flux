import { NEEDS_YOU_REASONS, type NotificationLevel, type NotificationReason } from '@flux/contracts';

/**
 * Each reason a notification has, as the key of the words that name it in the line under a level (#1173; the words are the
 * `notifications.reason.*` messages, said by `levelWords.ts`). The line names exactly the reasons that reach the person by push and email
 * at that level (`channelsOf` in core), so it says what they will get; a reason without words does not build, and
 * `notification-level-words.test.ts` pins the lines against the reasons.
 */
export const REASON_KEY: Record<NotificationReason, string> = {
  question: 'notifications.reason.question', mention: 'notifications.reason.mention', dm: 'notifications.reason.dm', assigned: 'notifications.reason.assigned',
  review: 'notifications.reason.review', invitation: 'notifications.reason.invitation', approval: 'notifications.reason.approval',
  reply: 'notifications.reason.reply', call: 'notifications.reason.call', 'message': 'notifications.reason.message', reminder: 'notifications.reason.reminder',
};
/** The order a line names them in. */
const ORDER: readonly NotificationReason[] = ['question', 'mention', 'dm', 'assigned', 'review', 'invitation', 'approval', 'reminder', 'message', 'reply', 'call'];
const needsYou = new Set<NotificationReason>(NEEDS_YOU_REASONS);

/** What interrupts the person by push and email at each level. The Inbox keeps every reason at each, but a call started in a space, which waits nowhere (#1438 point 11), and a new message in a space (C-65). */
export const LEVEL_REASONS: Record<NotificationLevel, readonly NotificationReason[]> = {
  needsYou: ORDER.filter((reason) => needsYou.has(reason)),
  everything: ORDER,
  nothing: [],
};
