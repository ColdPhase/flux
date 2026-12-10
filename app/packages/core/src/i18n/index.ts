import { setupI18n, type I18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { DEFAULT_INTERFACE_LANGUAGE, isInterfaceLanguage, type InterfaceLanguage } from '@flux/contracts';
import { email as enEmail } from './locales/en/email.js';
import { push as enPush } from './locales/en/push.js';
import { email as plEmail } from './locales/pl/email.js';
import { push as plPush } from './locales/pl/push.js';

// The server's own texts to a person (emails, push notifications), written in their interface language (#1586, C-95). The web app's
// texts are separate catalogues (apps/web/src/locales); both are ICU messages in Lingui's runtime, English is the source, and a message
// in another language is looked up by the same key. See docs/development/i18n.md.

const english = { ...enEmail, ...enPush };
export type ServerMessageKey = keyof typeof english;

const catalogues: Record<InterfaceLanguage, Record<string, string>> = {
  en: english,
  // A language missing a key reads the English one, so a text is never blank; the types make a missing key a build error.
  pl: { ...english, ...plEmail, ...plPush },
};

const translators = new Map<InterfaceLanguage, I18n>();
function instance(language: InterfaceLanguage): I18n {
  let i18n = translators.get(language);
  if (!i18n) {
    const messages = Object.fromEntries(Object.entries(catalogues[language]).map(([key, text]) => [key, compileMessage(text)]));
    i18n = setupI18n({ locale: language, messages: { [language]: messages } });
    translators.set(language, i18n);
  }
  return i18n;
}

export type ServerText = (key: ServerMessageKey, values?: Record<string, string | number | Date>) => string;

/** The text function of one language: `text('email.notification.intro', { company: 'none' })`. An unknown language is English. */
export function serverText(language: InterfaceLanguage | string | null | undefined): ServerText {
  const i18n = instance(isInterfaceLanguage(language) ? language : DEFAULT_INTERFACE_LANGUAGE);
  return (key, values) => i18n._(key, values);
}
