import { GENERIC_PUSH_TITLE } from '@flux/contracts';

// The server's push texts, in English, the source (docs/development/i18n.md). Keys are `push.<message>.<part>`.
export const push = {
  /** Shown on a device when the sender cannot prove the recipient may read the source: it says nothing but that something happened. */
  'push.generic.title': GENERIC_PUSH_TITLE,
} as const;
