import { readFileSync } from 'node:fs';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import type { Plugin } from 'vite';

/** `src/locales/<language>/<area>.json`: the interface's message files (C-95, docs/development/i18n.md). */
const CATALOGUE = /\/src\/locales\/[^/]+\/[^/]+\.json$/;

/**
 * Compiles each message file's ICU messages when the app is built, so the browser carries Lingui's small runtime and never the ICU parser
 * (the parser alone is about 7 KB of the 250 KB first-screen budget). A file is a flat object of `key: ICU message`; the module it becomes
 * is the same keys with the compiled messages. It runs after Vite's own JSON handling and replaces its output.
 */
export function fluxCatalogues(): Plugin {
  return {
    name: 'flux-catalogues',
    enforce: 'post',
    transform(_code, id) {
      const file = id.split('?')[0]!.replaceAll('\\', '/');
      if (!CATALOGUE.test(file)) return null;
      const messages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
      const compiled: Record<string, unknown> = {};
      for (const [key, text] of Object.entries(messages)) compiled[key] = compileMessage(text);
      return { code: `export default ${JSON.stringify(compiled)};`, map: null };
    },
  };
}
