import { NOTIFICATION_EMAIL_SUBJECT } from '@flux/contracts';

// The server's emails, in English, the source (docs/development/i18n.md). Keys are `email.<message>.<part>`; a value is an ICU message.
// A text that changes with a fact is one message with `select` or `plural`, never two texts joined in code.
export const email = {
  /** The one subject of every notification email: it never names a space, a person or a message. */
  'email.notification.subject': NOTIFICATION_EMAIL_SUBJECT,
  'email.notification.intro': '{company, select, none {There is something new for you in Flux.} other {There is something new for you in Flux at {company}.}}',
  'email.notification.open': 'Open it in Flux (you may be asked to sign in):',
  'email.notification.privacy': 'Flux never puts messages or space details in email. Choose what reaches you by email:',
  'email.notification.stop': 'Stop notification email to this address:',
} as const;
