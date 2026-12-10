/**
 * The languages Flux's interface is translated into (#1586 part 2, C-95). English is the source: every text is written in it first and
 * a language is shipped only when all of its catalogue is. Adding one is a pull request that adds its code here, its catalogues and its
 * name as its own speakers write it (`docs/development/i18n.md`). It is the person's own choice, independent of the company's languages
 * (C-84: what content is written in).
 */
export const INTERFACE_LANGUAGES = ['en', 'pl'] as const;
export type InterfaceLanguage = (typeof INTERFACE_LANGUAGES)[number];
export const DEFAULT_INTERFACE_LANGUAGE: InterfaceLanguage = 'en';

/** Each language by its own name, as its speakers write it (the picker never translates them). */
export const INTERFACE_LANGUAGE_NAMES: Record<InterfaceLanguage, string> = { en: 'English', pl: 'Polski' };

export const isInterfaceLanguage = (value: unknown): value is InterfaceLanguage =>
  typeof value === 'string' && (INTERFACE_LANGUAGES as readonly string[]).includes(value);

/** The first of the browser's languages (`navigator.languages`, best first) that Flux ships, by its primary subtag ("pl-PL" is "pl"), else English. */
export function pickInterfaceLanguage(requested: readonly string[]): InterfaceLanguage {
  for (const tag of requested) {
    const primary = tag.toLowerCase().split(/[-_]/)[0];
    if (isInterfaceLanguage(primary)) return primary;
  }
  return DEFAULT_INTERFACE_LANGUAGE;
}

/**
 * PUT `SetLanguage`, 204 (#1586, C-95): Settings › Account › Language, and the browser saving its own language while the person follows it.
 * `language` is a shipped code, or 'auto' to follow the browser; `browser` is the language of the browser sending it (`pickInterfaceLanguage`),
 * which is the one in use when `language` is 'auto'. `MeResponse.user.language` and `languageAuto` hold the result.
 */
export const ME_LANGUAGE_PATH = '/api/v1/me/language';
export interface SetLanguage {
  language: InterfaceLanguage | 'auto';
  browser: InterfaceLanguage;
}
