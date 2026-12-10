import { readFileSync } from 'node:fs';
import { setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';

// Words kept as a key and arguments (`apps/web/src/i18n/say.ts`) are said where they are drawn, in the language in use. A node test has no Vite
// and no app, so it says them in the English catalogue of the key's area (`live.note.x` is in `locales/en/live.json`): what the browser shows in English.
const i18n = setupI18n({ locale: 'en', messages: { en: {} } });
const loaded = new Set<string>();

export const inEnglish = (what: { key: string; values?: Record<string, string | number> }): string => {
  const area = what.key.split('.')[0]!;
  if (!loaded.has(area)) {
    const file = JSON.parse(readFileSync(new URL(`../../../apps/web/src/locales/en/${area}.json`, import.meta.url), 'utf8')) as Record<string, string>;
    i18n.load('en', Object.fromEntries(Object.entries(file).map(([key, text]) => [key, compileMessage(text)])) as never);
    loaded.add(area);
  }
  return i18n._(what.key, what.values);
};
