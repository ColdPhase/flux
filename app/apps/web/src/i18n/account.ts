import { ME_LANGUAGE_PATH, type InterfaceLanguage, type MeResponse, type SetLanguage } from '@flux/contracts';
import { request } from '../api/client';
import { browserLanguage, setLanguage } from './locale';

// The person's interface language (#1586, C-95). It is kept on the account, so their emails and push notifications use it too. "Same as this
// browser" (the default) follows `navigator.languages`: the browser's language is saved on the account when it differs, as the time zone is.

let saving: string | null = null;

/**
 * The language the account asks for, applied: the person's choice, or this browser's while they follow it, and saved when the account holds
 * another. It resolves once the language is in use (the shell's loader waits for it, so a new device whose account says Polish does not paint
 * English first); a message file that cannot be fetched leaves the language as it was.
 */
export function keepLanguage(me: MeResponse): Promise<void> {
  const browser = browserLanguage();
  const wanted = me.user.languageAuto ? browser : me.user.language;
  const applied = setLanguage(wanted).catch(() => undefined);
  const key = `${me.user.id} ${me.user.languageAuto} ${browser}`;
  if ((!me.user.languageAuto || me.user.language === browser) || saving === key) return applied;
  saving = key;
  // Saving it changes nothing another read shows: kept reads stay.
  void request<null>(ME_LANGUAGE_PATH, { method: 'PUT', body: { language: 'auto', browser } satisfies SetLanguage, leavesReads: true })
    .catch(() => { if (saving === key) saving = null; });
  return applied;
}

/** Settings › Account › Language: a shipped language, or 'auto' for this browser's. Switches the interface at once and saves it on the account. */
export async function chooseLanguage(choice: InterfaceLanguage | 'auto'): Promise<void> {
  const browser = browserLanguage();
  await request<null>(ME_LANGUAGE_PATH, { method: 'PUT', body: { language: choice, browser } satisfies SetLanguage });
  await setLanguage(choice === 'auto' ? browser : choice);
}
