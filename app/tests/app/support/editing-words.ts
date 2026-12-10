import { readFileSync } from 'node:fs';
import { setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { readEditorWordsWith } from '../../../apps/web/src/editing/words.js';

// The editor reads its words through `editing/words.ts`, which the app points at its text function when `WikiEditor.tsx` loads. A node test
// has no Vite and no app, so importing this file points it at the English `editing` catalogue, the same messages the browser shows in English.
const english = JSON.parse(readFileSync(new URL('../../../apps/web/src/locales/en/editing.json', import.meta.url), 'utf8')) as Record<string, string>;
const i18n = setupI18n({ locale: 'en', messages: { en: Object.fromEntries(Object.entries(english).map(([key, text]) => [key, compileMessage(text)])) } });
readEditorWordsWith((key, values) => i18n._(key, values));
