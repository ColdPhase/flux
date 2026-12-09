import type { CompanyLanguage, CompanyLanguages, LanguageOption, SetCompanyLanguagesCommand } from '@flux/contracts';
import { InvalidInputError } from '../access/errors.js';
import { enforce, evaluateWorkspace } from '../access/policy.js';
import type { AccessReader } from '../access/ports.js';
import type { Database, Executor, Principal } from '../types.js';
import { COMPANY_LANGUAGES_MAX, LANGUAGES, catalogueLanguage, packUrl, type LanguageEntry } from './catalogue.js';

/** A downloaded pack's state, as the worker last wrote it (C-84 (3)). */
export interface OcrPackRecord { state: 'downloading' | 'ready' | 'failed'; done: number; error: string | null }

export interface CompanyLanguagesRecord {
  languages: string[];
  /** The worker reads scans and photos (its FLUX_FILE_OCR), as it said when it started. */
  ocrOn: boolean;
  packs: ReadonlyMap<string, OcrPackRecord>;
  search: CompanyLanguages['search'];
  rereading: number;
}

export interface CompanyLanguagesStore {
  read(): Promise<CompanyLanguagesRecord>;
  /** Replaces the list and wakes the worker, which rebuilds search and fetches packs. */
  write(languages: readonly string[], by: string): Promise<void>;
}

export interface CompanyLanguagesPorts {
  access(db: Executor): AccessReader;
  languages(db: Executor): CompanyLanguagesStore;
}

const option = (language: LanguageEntry): LanguageOption => ({
  code: language.code, name: language.name, native: language.native, wordForms: language.stemmer !== null,
  packBytes: language.pack.bytes, packShipped: language.pack.shipped,
});

/** What text in scans is for one chosen language: shipped packs are ready at once; another follows the worker's download. */
function chosen(language: LanguageEntry, record: CompanyLanguagesRecord): CompanyLanguage {
  const pack = record.packs.get(language.pack.name);
  const scans = !record.ocrOn ? 'off' : language.pack.shipped ? 'ready' : !pack ? 'waiting' : pack.state;
  return {
    ...option(language), scans, pack: language.pack.name,
    downloadedBytes: scans === 'downloading' ? pack?.done ?? 0 : null,
    error: scans === 'failed' ? pack?.error ?? null : null,
    packUrl: scans === 'failed' ? packUrl(language.pack.name) : null,
  };
}

function present(record: CompanyLanguagesRecord, canChange: boolean): CompanyLanguages {
  const languages = record.languages.map(catalogueLanguage).filter((language): language is LanguageEntry => language !== null);
  const taken = new Set(languages.map((language) => language.code));
  return {
    languages: languages.map((language) => chosen(language, record)),
    options: LANGUAGES.filter((language) => !taken.has(language.code)).map(option).sort((a, b) => a.name.localeCompare(b.name, 'en')),
    max: COMPANY_LANGUAGES_MAX, canChange, scansOn: record.ocrOn, search: record.search, rereading: record.ocrOn ? record.rereading : 0,
  };
}

/** The list as given: one to six known languages, each once, in the order given (the first is the default). */
export function companyLanguageList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new InvalidInputError('Choose at least one language', 'LANGUAGES_EMPTY');
  if (value.length > COMPANY_LANGUAGES_MAX) throw new InvalidInputError(`Choose at most ${COMPANY_LANGUAGES_MAX} languages`, 'LANGUAGES_TOO_MANY');
  const codes = value.map((code) => typeof code === 'string' && catalogueLanguage(code) ? code : null);
  if (codes.some((code) => code === null)) throw new InvalidInputError('Flux does not know that language', 'LANGUAGE_UNKNOWN');
  if (new Set(codes).size !== codes.length) throw new InvalidInputError('A language is listed twice', 'LANGUAGES_REPEATED');
  return codes as string[];
}

/** Settings › Company › Languages: everyone in the company but a guest reads it; the owner may change it. */
export async function readCompanyLanguages(principal: Principal, workspaceId: string, db: Database, ports: CompanyLanguagesPorts): Promise<CompanyLanguages> {
  enforce(await evaluateWorkspace(principal, 'workspace.read_members', workspaceId, ports.access(db)), 'workspace');
  const canChange = (await evaluateWorkspace(principal, 'workspace.manage_languages', workspaceId, ports.access(db))).allowed;
  return present(await ports.languages(db).read(), canChange);
}

/** The owner sets the list (C-84 (1)); the worker rebuilds search in the background and fetches the packs the list needs. */
export async function setCompanyLanguages(principal: Principal, workspaceId: string, command: SetCompanyLanguagesCommand, db: Database,
  ports: CompanyLanguagesPorts): Promise<CompanyLanguages> {
  const languages = companyLanguageList(command?.languages);
  await db.transaction(async (tx) => {
    enforce(await evaluateWorkspace(principal, 'workspace.manage_languages', workspaceId, ports.access(tx), { lock: true }), 'workspace');
    await ports.languages(tx).write(languages, principal.id);
  });
  return present(await ports.languages(db).read(), true);
}
