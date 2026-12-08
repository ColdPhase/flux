import { createHash } from 'node:crypto';
import { FILE_LIMITS, type ConversationRootQuery, type ConversationWindowQuery, type EditMessageCommand, type MaterialSource, type SendMessageCommand } from '@flux/contracts';
import { InvalidInputError } from '../access/errors.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requiredText(value: unknown, label: string, maximum: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > maximum) throw new InvalidInputError(`${label} must be 1–${maximum} characters`);
  return trimmed;
}

export function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new InvalidInputError(`${label} must be a UUID`);
  return value;
}

export function positiveVersion(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new InvalidInputError(`${label} must be a positive integer`);
  return value;
}

export function normalizeConversationWindow(query: ConversationWindowQuery = {}) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new InvalidInputError('limit must be 1–100');
  const beforeSequence = query.beforeSequence === undefined ? null : Number(query.beforeSequence);
  if (beforeSequence !== null && (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1))
    throw new InvalidInputError('beforeSequence must be a positive integer');
  return { limit, beforeSequence };
}

/** The project stream's root window (UI116-1): `before` is a conversation id cursor. */
export function normalizeRootWindow(query: ConversationRootQuery = {}) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new InvalidInputError('limit must be 1–100');
  const before = query.before === undefined ? null : uuid(query.before, 'before').toLowerCase();
  return { limit, before };
}

/** The files a message carries (#154): at most 10 distinct staged file ids, in the order given. */
export function normalizeAttachmentIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FILE_LIMITS.messageFiles)
    throw new InvalidInputError(`attachmentIds must list at most ${FILE_LIMITS.messageFiles} files`);
  const ids = value.map((item, index) => uuid(item, `attachmentIds[${index}]`).toLowerCase());
  if (new Set(ids).size !== ids.length) throw new InvalidInputError('attachmentIds must be distinct');
  return ids;
}

/**
 * A message's text, source and attachments. The text may be empty only when files are attached (#154).
 * Without attachments the fingerprint holds the text and source alone.
 */
export function normalizeMessage(command: SendMessageCommand) {
  if (!command || typeof command !== 'object') throw new InvalidInputError('Message is required');
  const attachmentIds = normalizeAttachmentIds(command.attachmentIds);
  let body: string;
  if (attachmentIds.length) {
    if (typeof command.body !== 'string' || command.body.trim().length > 100_000) throw new InvalidInputError('Message must be at most 100000 characters');
    body = command.body.trim();
  } else body = requiredText(command.body, 'Message', 100_000);
  const clientMessageId = uuid(command.clientMessageId, 'clientMessageId');
  let source: MaterialSource | null = null;
  if (command.source !== undefined) {
    if (!command.source || typeof command.source !== 'object') throw new InvalidInputError('source must identify a material version');
    source = { materialId: uuid(command.source.materialId, 'source.materialId'), version: positiveVersion(command.source.version, 'source.version') };
  }
  return { body, clientMessageId, source, attachmentIds,
    fingerprint: fingerprint({ body, source, ...(attachmentIds.length ? { attachmentIds } : {}) }) };
}

/**
 * The new words of an edit (#1006), trimmed as a send's are. Empty is allowed here and refused where the message is known to have no files:
 * a message with files may have no words, any other needs 1–100000 characters.
 */
export function normalizeMessageEdit(command: EditMessageCommand) {
  if (!command || typeof command !== 'object' || typeof command.body !== 'string' || command.body.trim().length > 100_000)
    throw new InvalidInputError('Message must be 1–100000 characters');
  return { body: command.body.trim() };
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
