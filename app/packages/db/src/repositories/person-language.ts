import { eq, sql } from 'drizzle-orm';
import { DEFAULT_INTERFACE_LANGUAGE, isInterfaceLanguage, type InterfaceLanguage } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';

/**
 * A person's own interface language (#1586, C-95): the language Flux speaks to them in the app, in their emails and in their push
 * notifications. `auto` while it follows their browser (the web app then saves the browser's language when it differs).
 * A stored code Flux no longer ships reads as English.
 */
const u = schema.authUsers;

export function personLanguages(db: DbExecutor) {
  return {
    async get(userId: string): Promise<{ language: InterfaceLanguage; auto: boolean }> {
      const [row] = await db.select({ language: u.interfaceLanguage, auto: u.interfaceLanguageAuto }).from(u).where(eq(u.id, userId));
      return { language: isInterfaceLanguage(row?.language) ? row.language : DEFAULT_INTERFACE_LANGUAGE, auto: row?.auto ?? true };
    },
    /** The language in use, for the server's own texts to the person. */
    async of(userId: string): Promise<InterfaceLanguage> {
      return (await this.get(userId)).language;
    },
    /** Writes only a change: a browser that says the same thing again changes no row. */
    async set(userId: string, language: InterfaceLanguage, auto: boolean): Promise<void> {
      await db.update(u).set({ interfaceLanguage: language, interfaceLanguageAuto: auto })
        .where(sql`${u.id} = ${userId} and (${u.interfaceLanguage} <> ${language} or ${u.interfaceLanguageAuto} <> ${auto})`);
    },
  };
}
