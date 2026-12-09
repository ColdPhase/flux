import { workspacePath } from './access.js';

// The company's languages (C-84, #1586): Settings › Company › Languages. One ordered list for the whole Flux; the first is the default
// language of agents where nothing they are given says which. It drives search's word forms and the languages OCR reads.

/** GET: the list and what each language gives (anyone in the company but a guest); PUT: the owner sets it. */
export const companyLanguagesPath = (workspaceId: string) => `${workspacePath(workspaceId)}/languages`;

/** A language one can choose. `wordForms`: search knows its word forms (a stemmer); else it searches the words as written. */
export interface LanguageOption {
  code: string;
  /** Its name in English, and its own. */
  name: string;
  native: string;
  wordForms: boolean;
  /** OCR's pack for it: its size, and whether it is in Flux already (no download). */
  packBytes: number;
  packShipped: boolean;
}

/**
 * Text in scans and photos for a chosen language: `ready`; `waiting` (its pack is downloaded next); `downloading`; `failed` (with why, and
 * the address the file comes from for a server without internet); `off` (OCR is off on this server, so nothing is read or downloaded).
 */
export type LanguageScans = 'ready' | 'waiting' | 'downloading' | 'failed' | 'off';

export interface CompanyLanguage extends LanguageOption {
  scans: LanguageScans;
  /** While `downloading`: the bytes so far. */
  downloadedBytes: number | null;
  /** While `failed`: why, and the one address the file comes from. */
  error: string | null;
  packUrl: string | null;
  /** The pack's name for `./flux ocr-language add`. */
  pack: string;
}

export interface CompanyLanguages {
  languages: CompanyLanguage[];
  /** Every language not chosen, by English name. */
  options: LanguageOption[];
  max: number;
  /** Only the owner changes the list. */
  canChange: boolean;
  /** Whether this server reads text in scans and photos (the operator's FLUX_FILE_OCR). */
  scansOn: boolean;
  /** The search index being rebuilt for the list (rows read of rows, when PostgreSQL says), or why the last rebuild failed. */
  search: { rebuilding: boolean; done: number | null; total: number | null; failed: string | null };
  /** Pictures and scans OCR has yet to read with the languages (read again after a language was added), while OCR is on. */
  rereading: number;
}

/** PUT: the whole list, in order, the first the default. */
export interface SetCompanyLanguagesCommand {
  languages: string[];
}
