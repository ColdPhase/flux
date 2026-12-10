import { assistantModelName } from '@flux/contracts';
import { cleanPicture, FILE_TEXT_LIMITS, HANDWRITING_LIMITS, splitIntoParts, transcribeWithKey, type PersonalCompute, type PersonalConnection, type PersonalConnectionLookup,
  type TextSegment } from '@flux/core';
import { fileTextRows, handwritingMeter, handwritingRows, type Database, type HandwritingCandidate } from '@flux/db';
import { cleanText } from './clean.js';
import type { ReadStoredFile } from './objects.js';

// Handwriting (C-91, #1580): a picture that OCR (C-70) read and found nothing in is sent to the key the company's owner chose, and what its model writes down
// is the file's text, stored as OCR's is (the same search rows, the audience of the file's space). It runs in the file reader (index.ts) only when its queue
// is empty, so a file people send is never held back by a model's answer, and one picture at a time. It sends nothing unless every one of these holds, and
// asks again just before it sends and when it stores (`handwritingRows.store` holds the space's AI switch at the epoch it took the picture at):
//   - the operator reads scans (FLUX_FILE_OCR) and runs AI on keys, the owner chose a key that is still theirs, and its model sees pictures and has a price;
//   - the file is in a plain space whose AI is on, never a direct message's or an agent chat's, never an encrypted company's;
//   - OCR read it and kept nothing, it was not read by a model before, and it is a picture within the bounds a provider accepts (or a scan's first pages).

type Log = (message: string, details?: Record<string, unknown>) => void;

export interface HandwritingOptions {
  db: Database;
  compute: PersonalCompute;
  connections: PersonalConnectionLookup;
  read: ReadStoredFile;
  log: Log;
}

/** The model's name as Settings says it ("Claude Sonnet 5.5"): the provider's own, else Flux's short one. */
const modelNameOf = (connection: PersonalConnection) => connection.models?.listed?.find((listed) => listed.id === connection.model)?.name ?? assistantModelName(connection.model);

export function createHandwriting({ db, compute, connections, read, log }: HandwritingOptions) {
  const rows = handwritingRows(db);
  const files = fileTextRows(db);
  const meter = handwritingMeter(db);
  /** After a failure nothing is sent until this time (the next request waits `retryMs`, whatever the picture) or until the owner chooses a key again (`blockedFor` names the choice). */
  let blockedUntil = 0;
  let blockedFor = '';

  const block = (choice: string) => { blockedUntil = Date.now() + HANDWRITING_LIMITS.retryMs; blockedFor = choice; };

  /** The pictures of a candidate to send: a picture's own bytes (as C-59 keeps it), or the pictures of a scan's first pages. Empty: nothing to send. */
  async function picturesOf(candidate: HandwritingCandidate): Promise<{ page: number | null; mimeType: string; bytes: Uint8Array }[]> {
    if (candidate.kind === 'pdf') {
      const { pictures } = await files.pictures(candidate.fileId, 0, HANDWRITING_LIMITS.pdfPages);
      return pictures.map((picture) => ({ page: picture.page, mimeType: 'image/png', bytes: picture.png }));
    }
    if (candidate.size > FILE_TEXT_LIMITS.fileBytes) return [];
    const bytes = await read(candidate.fileId);
    if (!bytes || bytes.length !== candidate.size) throw new Error('The stored file is missing or is not the size it was stored with');
    const picture = cleanPicture(bytes);
    // A picture a provider would refuse (over its byte bound) is not sent; OCR's own bound on pixels does not apply: a model downscales what it is given.
    return picture.ok && picture.bytes.byteLength <= HANDWRITING_LIMITS.pictureBytes ? [{ page: null, mimeType: picture.type, bytes: picture.bytes }] : [];
  }

  return {
    /**
     * Reads the next picture that waits, if the key may read now: true when a picture was read or marked (look again), false when nothing waits, the key
     * cannot read now, or a request failed (`retryIn` says when to look again).
     */
    async readNext(): Promise<boolean> {
      const reader = await rows.reader();
      if (!reader) return false;
      if ('ownerGone' in reader) { await rows.setProblem('owner_gone'); return false; }
      const choice = `${reader.connectionId}@${reader.chosenAt}`;
      if (Date.now() < blockedUntil && blockedFor === choice) return false;
      const connection = await connections.resolve(reader.ownerUserId, reader.connectionId);
      if (!connection) return false;
      const candidate = await rows.next(HANDWRITING_LIMITS.retryMs);
      if (!candidate) return false;
      const started = Date.now();
      let pictures: Awaited<ReturnType<typeof picturesOf>>;
      try { pictures = await picturesOf(candidate); } catch (error) {
        // The file's own bytes are missing or unreadable: one try of three, and the next picture goes on after the wait.
        await rows.failed(candidate.fileId);
        block(choice);
        log('A picture could not be read from the files volume for the owner\'s key', { file: candidate.fileId, error: (error as Error).message });
        return false;
      }
      const segments: TextSegment[] = [];
      let stopped: Awaited<ReturnType<typeof transcribeWithKey>> | null = null;
      let charged = 0;
      let interrupted = false;
      for (const [index, picture] of pictures.entries()) {
        // A scan's later pages go out only while the owner's choice still stands: turned off, another key chosen, or its owner no longer one, nothing more is sent.
        if (index > 0) {
          const now = await rows.reader();
          if (!now || 'ownerGone' in now || now.connectionId !== reader.connectionId) { interrupted = true; break; }
        }
        const outcome = await transcribeWithKey(compute, meter, connection, picture);
        if (!outcome.ok) { stopped = outcome; break; }
        charged += outcome.chargedMicros;
        const text = outcome.text ? cleanText(outcome.text).slice(0, FILE_TEXT_LIMITS.chars) : '';
        if (text) segments.push({ text, ...(picture.page !== null ? { page: picture.page } : {}) });
      }
      // A request that failed before anything was read says why and waits; with something read, what was read is kept and the file is done.
      if (stopped && !stopped.ok && !segments.length) {
        if (stopped.reason === 'refused') await rows.failed(candidate.fileId);
        else await rows.setProblem(stopped.reason);
        block(choice);
        log('A picture could not be read by the owner\'s key', { file: candidate.fileId, reason: stopped.reason });
        return false;
      }
      // Stopped by the owner's choice with nothing read yet: the file is not marked, and waits for the next choice.
      if (interrupted && !segments.length) return false;
      const split = segments.length ? splitIntoParts(segments, { partChars: FILE_TEXT_LIMITS.partChars, maxChars: FILE_TEXT_LIMITS.chars }) : null;
      const stored = await rows.store(candidate, split?.parts.length ? { text: split.parts, model: modelNameOf(connection) } : null);
      if (stored) await rows.setProblem(null);
      console.log(JSON.stringify({ job: 'file.handwriting', file: candidate.fileId, ms: Date.now() - started, pictures: pictures.length, parts: split?.parts.length ?? 0, chars: split?.chars ?? 0,
        chargedMicros: charged, ...(stored ? {} : { outcome: 'not stored: its space turned AI off or the file is gone' }) }));
      return true;
    },

    /** Milliseconds until a request may be sent again after a failure, or null when none waits. */
    retryIn(): number | null {
      const left = blockedUntil - Date.now();
      return left > 0 ? left : null;
    },
  };
}

export type Handwriting = ReturnType<typeof createHandwriting>;
