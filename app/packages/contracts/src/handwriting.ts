import type { AiProviderKind } from './ai-providers.js';
import { workspacePath } from './access.js';

// Handwriting in search (C-91, #1580): Settings › Company › Handwriting. The company's owner picks one of their own API keys whose model sees
// pictures; a picture that OCR could not read (a whiteboard, a note, a form filled in by hand) is then sent to that key's provider, and what the
// model writes down is the file's text, found like OCR text. Off until the owner picks a key, and only the owner changes it.

/** GET: the setting and what it would do (anyone in the company but a guest); PUT: the owner picks the key, or `null` for off. */
export const companyHandwritingPath = (workspaceId: string) => `${workspacePath(workspaceId)}/handwriting`;

/**
 * What stopped the reading, as the worker last found it: `key_refused` (the provider refused the key), `budget` (the key's daily budget has no
 * room for a picture; it goes on at the day's reset), `rate_limited` and `unavailable` (the provider did not answer; tried again later),
 * `price_unknown` (the key's model has no price, so no request can be held against the budget) and `owner_gone` (the key's owner is no
 * longer an owner of the company).
 */
export type HandwritingProblem = 'key_refused' | 'budget' | 'rate_limited' | 'unavailable' | 'price_unknown' | 'owner_gone';

/** The key that reads, as everyone in the company sees it: the provider that receives the pictures, named. Never the key or its owner's label. */
export interface HandwritingReader {
  provider: AiProviderKind;
  providerName: string;
  model: string;
  modelName: string;
  /** The most one picture can cost on this key (micro-dollars): its hold, which the key's daily budget counts. Null while the model has no price. */
  maxPictureMicros: number | null;
}

/** One of the owner's own keys, offered when they choose (only to the owner). */
export interface HandwritingOption extends HandwritingReader {
  connectionId: string;
  /** The owner's label for the key. */
  name: string;
  /** Why this key cannot read pictures, in words; null when it can. */
  unusable: string | null;
}

export interface CompanyHandwriting {
  /** Only the owner changes it. */
  canChange: boolean;
  /** The key that reads now; null while it is off. */
  reader: HandwritingReader | null;
  /** The owner's keys (the owner only): the ones that can read first. */
  options: HandwritingOption[];
  /** The operator's `FLUX_FILE_OCR`, as the worker said it: pictures are sent only when OCR has read them and found nothing, so without it none is. */
  scansOn: boolean;
  /** Whether this server runs AI on API keys (the operator's `FLUX_PERSONAL_RUNS` and the instance key), as the worker said it. */
  aiOn: boolean;
  /** Pictures and scans OCR read and found nothing in, in spaces with AI on, that no model has read yet. */
  waiting: number;
  problem: HandwritingProblem | null;
}

/** PUT: the key that reads, or `null` to turn it off. */
export interface SetCompanyHandwritingCommand {
  connectionId: string | null;
}
