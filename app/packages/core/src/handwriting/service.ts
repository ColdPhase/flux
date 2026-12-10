import { AI_PROVIDERS, aiModelSeesPictures, assistantModelName, type CompanyHandwriting, type HandwritingOption, type HandwritingProblem, type HandwritingReader,
  type SetCompanyHandwritingCommand } from '@flux/contracts';
import { ConflictError, InvalidInputError, NotFoundError } from '../access/errors.js';
import { enforce, evaluateWorkspace } from '../access/policy.js';
import type { AccessReader } from '../access/ports.js';
import type { PersonalConnection, PersonalConnectionLookup } from '../personal-runs/ports.js';
import type { Database, Executor, Principal } from '../types.js';
import { handwritingHoldMicros } from './limits.js';

/** The row behind Settings › Company › Handwriting, as the store reads it. */
export interface CompanyHandwritingRecord {
  /** The key that reads (its row is not revoked) and whose key it is; null while off. */
  connection: { id: string; ownerUserId: string } | null;
  ocrOn: boolean;
  aiOn: boolean;
  problem: HandwritingProblem | null;
  /** Pictures and scans OCR found nothing in, in spaces with AI on, that no model has read yet. */
  waiting: number;
}

export interface CompanyHandwritingStore {
  read(): Promise<CompanyHandwritingRecord>;
  /** Sets the key (or off), in the workspace whose owner chose it, clears the last problem, lets the files that failed be tried again and wakes the worker. */
  write(connectionId: string | null, workspaceId: string, by: string): Promise<void>;
  /** Whether the workspace is an encrypted one (F-030): AI never is on there, so nothing about it is offered. */
  sealed(workspaceId: string): Promise<boolean>;
}

export interface CompanyHandwritingPorts {
  access(db: Executor): AccessReader;
  handwriting(db: Executor): CompanyHandwritingStore;
  connections(db: Executor): PersonalConnectionLookup;
}

/** The model's name as Connect AI says it: the provider's own, else Flux's short one. */
const modelNameOf = (connection: PersonalConnection) => connection.models?.listed?.find((listed) => listed.id === connection.model)?.name ?? assistantModelName(connection.model);

const readerOf = (connection: PersonalConnection): HandwritingReader => ({
  provider: connection.provider, providerName: AI_PROVIDERS[connection.provider].label, model: connection.model, modelName: modelNameOf(connection),
  maxPictureMicros: connection.price ? handwritingHoldMicros(connection.price) : null,
});

/** Why a key cannot read pictures (C-91 (1)), in the words Settings shows; null when it can. */
function unusable(connection: PersonalConnection): string | null {
  if (!aiModelSeesPictures(connection.provider, connection.model)) return 'This key’s model can’t see pictures.';
  if (!connection.price) return 'Flux doesn’t know this model’s price yet.';
  return null;
}

/** Settings › Company › Handwriting: everyone in the company but a guest reads it (which provider receives the pictures); the owner also sees their keys. */
export async function readCompanyHandwriting(principal: Principal, workspaceId: string, db: Database, ports: CompanyHandwritingPorts): Promise<CompanyHandwriting> {
  enforce(await evaluateWorkspace(principal, 'workspace.read_members', workspaceId, ports.access(db)), 'workspace');
  if (await ports.handwriting(db).sealed(workspaceId)) throw new ConflictError('AI is always off in an encrypted workspace', 'WORKSPACE_ENCRYPTED_AI_OFF');
  const canChange = (await evaluateWorkspace(principal, 'workspace.manage_handwriting', workspaceId, ports.access(db))).allowed;
  const record = await ports.handwriting(db).read();
  const connections = ports.connections(db);
  const key = record.connection ? await connections.resolve(record.connection.ownerUserId, record.connection.id) : null;
  const options: HandwritingOption[] = canChange
    ? (await connections.list(principal.id)).map((connection) => ({ ...readerOf(connection), connectionId: connection.id, name: connection.name, unusable: unusable(connection) }))
      .sort((a, b) => Number(a.unusable !== null) - Number(b.unusable !== null))
    : [];
  return { canChange, reader: key ? readerOf(key) : null, options, scansOn: record.ocrOn, aiOn: record.aiOn, waiting: record.waiting, problem: key ? record.problem : null };
}

/**
 * The owner picks the key that reads (C-91 (1)), or turns it off. It must be one of their own API keys whose model sees pictures and has a price,
 * on a server that reads scans (`FLUX_FILE_OCR`) and runs AI on keys: a hard requirement, said plainly, never a half-working switch. Choosing the key
 * again lets the pictures that failed be tried again.
 */
export async function setCompanyHandwriting(principal: Principal, workspaceId: string, command: SetCompanyHandwritingCommand, db: Database,
  ports: CompanyHandwritingPorts): Promise<CompanyHandwriting> {
  const wanted = command?.connectionId ?? null;
  if (wanted !== null && typeof wanted !== 'string') throw new InvalidInputError('Choose one of your keys, or none', 'HANDWRITING_KEY_INVALID');
  await db.transaction(async (tx) => {
    enforce(await evaluateWorkspace(principal, 'workspace.manage_handwriting', workspaceId, ports.access(tx), { lock: true }), 'workspace');
    if (await ports.handwriting(tx).sealed(workspaceId)) throw new ConflictError('AI is always off in an encrypted workspace', 'WORKSPACE_ENCRYPTED_AI_OFF');
    if (wanted !== null) {
      const record = await ports.handwriting(tx).read();
      if (!record.ocrOn) throw new ConflictError('This server doesn’t read text in scans and pictures, and pictures are sent to a model only when it has read them and found nothing.', 'HANDWRITING_NEEDS_OCR');
      if (!record.aiOn) throw new ConflictError('This server doesn’t run AI on API keys.', 'HANDWRITING_NEEDS_AI');
      // Only the owner's own key: the lookup answers for exactly that owner and key, and a revoked one is not there.
      const key = await ports.connections(tx).resolve(principal.id, wanted);
      if (!key || key.ownerUserId !== principal.id) throw new NotFoundError('Key', 'HANDWRITING_KEY_NOT_FOUND');
      const why = unusable(key);
      if (why) throw new ConflictError(why, 'HANDWRITING_KEY_UNUSABLE');
    }
    await ports.handwriting(tx).write(wanted, workspaceId, principal.id);
  });
  return readCompanyHandwriting(principal, workspaceId, db, ports);
}
