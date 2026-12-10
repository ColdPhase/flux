import { useSyncExternalStore } from 'react';
import { setupI18n } from '@lingui/core';
import { DEFAULT_INTERFACE_LANGUAGE, isInterfaceLanguage, pickInterfaceLanguage, type InterfaceLanguage } from '@flux/contracts';

// The interface language in use and the message files loaded for it (#1586, C-95, docs/development/i18n.md). One Lingui runtime, one active
// language. A message file is `locales/<language>/<area>.json`, loaded the first time its area is used (the area's own code asks for it)
// and never before; English is loaded under another language, so a message that language has not got reads in English, never blank.

const KEY = 'flux.language';
const files = import.meta.glob<{ default: Record<string, unknown> }>('../locales/*/*.json');
// The shell is the first screen: its English messages are in the first download, not a request after it. So are the shared controls' (`ui`),
// which `ToastProvider` reads at the root of every page. Every other file waits for its use.
const inFirstScreen = import.meta.glob<{ default: Record<string, unknown> }>('../locales/en/{shell,ui}.json', { eager: true });

export const i18n = setupI18n({ locale: DEFAULT_INTERFACE_LANGUAGE, messages: { [DEFAULT_INTERFACE_LANGUAGE]: {} } });
const listeners = new Set<() => void>();
/** A promise React's `use` reads at once when it is settled (it looks at `status`), so a loaded area never suspends again. */
export type Ready = Promise<void> & { status?: 'pending' | 'fulfilled' | 'rejected'; reason?: unknown };
const ready = new Map<string, Ready>();
const read = new Map<string, Promise<Record<string, unknown>>>();
/** The areas asked for so far: switching language loads these for the new language before showing it. */
const asked = new Set<string>();
let current: InterfaceLanguage = DEFAULT_INTERFACE_LANGUAGE;

/** The browser's best language among those Flux ships. */
export const browserLanguage = (): InterfaceLanguage =>
  pickInterfaceLanguage(typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language]);

function stored(): InterfaceLanguage | null {
  try { const value = localStorage.getItem(KEY); return isInterfaceLanguage(value) ? value : null; } catch { return null; }
}

/** The language to start in: the one this browser last used for the person, else the browser's own. The account's choice replaces it once known. */
export const initialLanguage = (): InterfaceLanguage => stored() ?? browserLanguage();

function file(language: InterfaceLanguage, area: string): Promise<Record<string, unknown>> {
  const key = `${language}/${area}`;
  let found = read.get(key);
  if (!found) {
    const path = `../locales/${language}/${area}.json`;
    const load = files[path];
    found = inFirstScreen[path] ? Promise.resolve(inFirstScreen[path].default) : load ? load().then((module) => module.default) : Promise.resolve({});
    read.set(key, found);
    found.catch(() => read.delete(key));
  }
  return found;
}

/** Loads an area's messages for a language (English first, the language over it). The promise is the same one every time: pass it to `use`. */
export function loadArea(language: InterfaceLanguage, area: string): Ready {
  asked.add(area);
  const key = `${language}/${area}`;
  const known = ready.get(key);
  if (known) return known;
  const promise: Ready = (async () => {
    // Copies: the runtime keeps the object it is given as a language's first messages and merges the next file into it, which would
    // turn the cached English file into Polish and make a later switch back to English read Polish.
    const english = await file(DEFAULT_INTERFACE_LANGUAGE, area);
    i18n.load(DEFAULT_INTERFACE_LANGUAGE, { ...english } as never);
    if (language !== DEFAULT_INTERFACE_LANGUAGE) {
      i18n.load(language, { ...english } as never);
      i18n.load(language, { ...await file(language, area) } as never);
    }
  })();
  promise.status = 'pending';
  promise.then(() => { promise.status = 'fulfilled'; }, (reason: unknown) => { promise.status = 'rejected'; promise.reason = reason; ready.delete(key); });
  ready.set(key, promise);
  return promise;
}

export const currentLanguage = () => current;

/**
 * Makes `language` the one in use, once every area asked for so far is loaded for it so that nothing flashes in English as it switches.
 * `remember` keeps it for this browser's next start, before the account is known.
 */
export async function setLanguage(language: InterfaceLanguage, remember = true): Promise<void> {
  if (language !== current) {
    await Promise.all([...asked].map((area) => loadArea(language, area)));
    current = language;
    i18n.activate(language);
    if (typeof document !== 'undefined') document.documentElement.lang = language;
    for (const listener of listeners) listener();
  }
  if (remember) { try { localStorage.setItem(KEY, language); } catch { /* storage is off: the browser's language is used next time */ } }
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The language in use; a component that shows it re-renders when it changes. */
export const useCurrentLanguage = () => useSyncExternalStore(subscribe, currentLanguage, () => DEFAULT_INTERFACE_LANGUAGE);
