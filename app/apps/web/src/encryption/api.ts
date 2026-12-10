import {
  ENCRYPTED_SPACES_AVAILABILITY_PATH, ENCRYPTED_WORKSPACES_PATH, WORKSPACE_ENCRYPTION_EVENTS, companyEncryptedSpacesPath, encryptedSpacePath, WORKSPACE_LOCKED, workspaceLockPath, workspaceRecoveryCodePath, workspaceUnlockGrantsPath, workspaceUnlockPasswordPath, workspaceUnlockPath,
  type CreateEncryptedWorkspaceCommand, type CreateEncryptedWorkspaceResult, type EncryptedSpaceRef, type EncryptedSpacesAvailability, type EncryptionStateResult, type GrantUnlockPasswordCommand, type GrantUnlockPasswordResult,
  type LockedWorkspaceRef, type NewRecoveryCodeCommand, type NewRecoveryCodeResult, type SetUnlockPasswordCommand, type UnlockWorkspaceCommand, type Workspace,
  type WorkspaceEncryption,
} from '@flux/contracts';
import { ApiError, NetworkError, request } from '../api/client';
import { t } from '../i18n';
import { clock } from './when';

// F-030 encrypted workspaces (#655), slice S3: the interface of an encrypted workspace. The wire types, paths, codes and events are
// `@flux/contracts` `encryption.ts` (S1); every call the interface makes to the routes is in this one module. None of these routes uses
// the Idempotency-Key store (the contract forbids it: a stored request hash would be a fast hash of a password), so none sends the header.
// Nothing here keeps a password or a recovery code: each call takes it and forgets it.

export type { WorkspaceEncryption } from '@flux/contracts';
export { WORKSPACE_LOCKED };

/** A workspace with its encryption state; `encryption` is null for a plain workspace. */
export type EncryptedWorkspace = Workspace;

/** A key rotation as the server reports it (S2c): progress, `stalled`, who the new key opens for and why. */
export type KeyRotation = NonNullable<WorkspaceEncryption['rotation']>;
export type { LockedWorkspaceRef };

const ENCRYPTION_EVENTS: ReadonlySet<string> = new Set(WORKSPACE_ENCRYPTION_EVENTS);
/** Every event that changes what the interface shows of an encrypted workspace: the lock, the passwords and the key. */
export const isEncryptionEvent = (kind: string) => ENCRYPTION_EVENTS.has(kind);

/** The DOM event `request()` raises on `423 WORKSPACE_LOCKED`; the shell answers it by reading the workspaces again. */
export const WORKSPACE_LOCKED_DOM_EVENT = 'flux:workspace-locked';

/** True for the server's refusal of content in a locked encrypted workspace. */
export const isWorkspaceLocked = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 423 && error.code === WORKSPACE_LOCKED;

/** The workspace a `423 WORKSPACE_LOCKED` names, when the body says (`details.workspaceId`). */
export function lockedWorkspaceId(error: unknown): string | null {
  if (!isWorkspaceLocked(error)) return null;
  const details = (error.body as { details?: { workspaceId?: unknown } } | null)?.details;
  return typeof details?.workspaceId === 'string' ? details.workspaceId : null;
}

/**
 * A cross-workspace read names the encrypted workspaces it left out because they are locked here (`lockedWorkspaces`). One the shell
 * still shows as open locked since it was read: the same signal as a `423` tells the shell to read the workspaces again, so its
 * "Waiting to be unlocked" row appears in the sidebar and on Home (#1419). The shell ignores ids it already shows as locked.
 */
export function noteLockedWorkspaces<T>(answer: T): T {
  const locked = (answer as { lockedWorkspaces?: LockedWorkspaceRef[] } | null)?.lockedWorkspaces;
  if (Array.isArray(locked) && typeof window !== 'undefined') {
    for (const space of locked) {
      if (typeof space?.id === 'string') window.dispatchEvent(new CustomEvent(WORKSPACE_LOCKED_DOM_EVENT, { detail: { workspaceId: space.id } }));
    }
  }
  return answer;
}

/** A read of one workspace's content that answers `423` because it locked meanwhile: nothing to list there until it is unlocked. */
export async function unlessLocked<T>(read: Promise<T>, fallback: T): Promise<T> { // i18n-skip: a generic signature, not text
  try { return await read; } catch (error) {
    if (isWorkspaceLocked(error)) return fallback;
    throw error;
  }
}

/**
 * `409 ENCRYPTION_CHANGED`: the keys changed while the command ran (a key change starting in the worker a few seconds after
 * an owner or admin was removed, which is when People offers a new recovery code). The command changed nothing, so it is
 * sent again, up to three times a second apart, before the person is told.
 */
async function whileKeysSettle<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await send(); } catch (error) {
      if (attempt >= 4 || !(error instanceof ApiError) || error.code !== 'ENCRYPTION_CHANGED') throw error;
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
    }
  }
}

/**
 * `POST /encrypted-workspaces`: an encrypted space of the company (F-037, C-24). One `creationId` per form, so a retry after a lost
 * answer returns the space without a second one. The recovery code is the one the browser made and the person downloaded, so the answer
 * never has to carry it.
 */
export const createEncryptedSpace = (command: CreateEncryptedWorkspaceCommand) =>
  request<CreateEncryptedWorkspaceResult>(ENCRYPTED_WORKSPACES_PATH, { method: 'POST', body: command });

/** Whether this server can make an encrypted space now (its key service answers). */
export const getEncryptionAvailability = (signal?: AbortSignal) => request<EncryptedSpacesAvailability>(ENCRYPTED_SPACES_AVAILABILITY_PATH, { signal });

/** The company's encrypted spaces, for its owners and admins: a name and a date, and Delete (they hold no key and are not in them). */
export const listCompanyEncryptedSpaces = (companyId: string, signal?: AbortSignal) => request<EncryptedSpaceRef[]>(companyEncryptedSpacesPath(companyId), { signal });

/** Erases an encrypted space and everything in it: its admins and the company's owners and admins may. */
export const deleteEncryptedSpace = (workspaceId: string) => request<null>(encryptedSpacePath(workspaceId), { method: 'DELETE' });

/** `POST …/unlock`: the person's unlock password, or the recovery code (exactly one). */
export const unlockWorkspace = (workspaceId: string, secret: { password: string } | { recoveryCode: string }) =>
  request<EncryptionStateResult>(workspaceUnlockPath(workspaceId), { method: 'POST', body: secret satisfies UnlockWorkspaceCommand });

/** `POST …/lock`: "Lock now". */
export const lockWorkspace = (workspaceId: string) => request<EncryptionStateResult>(workspaceLockPath(workspaceId), { method: 'POST' });

/** `POST …/unlock-password-grants`: a holder, with their own unlock password, lets another owner or admin set a first one (valid one hour). */
export const grantUnlockPassword = (workspaceId: string, userId: string, password: string) => whileKeysSettle(() =>
  request<GrantUnlockPasswordResult>(workspaceUnlockGrantsPath(workspaceId), { method: 'POST', body: { userId, password } satisfies GrantUnlockPasswordCommand }));

/** `PUT …/unlock-password`: changing needs `currentPassword` or `recoveryCode`; a first password needs a grant or `recoveryCode`. */
export const setUnlockPassword = (workspaceId: string, body: SetUnlockPasswordCommand) => whileKeysSettle(() =>
  request<unknown>(workspaceUnlockPasswordPath(workspaceId), { method: 'PUT', body }));

/** `POST …/recovery-code`: an owner, with their own unlock password, makes a new code; the old one stops working. */
export const newRecoveryCode = (workspaceId: string, password: string) => whileKeysSettle(() =>
  request<NewRecoveryCodeResult>(workspaceRecoveryCodePath(workspaceId), { method: 'POST', body: { password } satisfies NewRecoveryCodeCommand }));

/** "at 08:12" from the answer's `retryAfterSeconds` (UI audit LK-8); "in 15 minutes" when the answer does not say: the arguments of the message that says it. */
function tryAgainAt(error: ApiError): { when: 'in' | 'at'; time: string } {
  const seconds = Number((error.body as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return { when: 'in', time: '' };
  return { when: 'at', time: clock(new Date(Date.now() + Math.ceil(seconds / 60) * 60_000)) };
}

/** A calm sentence for a refused encryption call; never the server's own message, and never an echo of what was typed. */
export function encryptionProblem(error: unknown, context: { workspace: string; who?: string }): string {
  if (error instanceof NetworkError) return t('encryption.error.network');
  if (!(error instanceof ApiError)) return t('encryption.error.generic');
  const name = context.workspace;
  switch (error.code) {
    case 'UNLOCK_INCORRECT':
      return t('encryption.error.wrongPassword', { name });
    case 'UNLOCK_RATE_LIMITED':
      return t('encryption.error.rateLimited', tryAgainAt(error));
    case 'CREATION_RATE_LIMITED':
      return t('encryption.error.creationLimited', tryAgainAt(error));
    case 'PASSWORD_TOO_WEAK':
      return t('encryption.error.weak');
    case 'ENCRYPTION_TAMPERED':
      return t('encryption.error.tampered', { name });
    case 'NO_UNLOCK_PASSWORD':
      return t('encryption.error.noPassword', { name });
    case 'UNLOCK_PASSWORD_GRANT_REQUIRED':
      return t('encryption.error.grantRequired');
    case 'ALREADY_HAS_PASSWORD':
      return t('encryption.error.alreadyHas', { hasWho: context.who ? 'yes' : 'no', who: context.who ?? '' });
    case 'LAST_UNLOCK_PASSWORD':
      return t('encryption.error.lastPassword', { name });
    case 'UNLOCK_GRANT_FORBIDDEN':
      return t('encryption.error.grantForbidden');
    case 'CURRENT_PASSWORD_REQUIRED':
      return t('encryption.error.currentRequired');
    case 'ENCRYPTION_CHANGED':
      return t('encryption.error.keysChanged', { name });
    case 'OWNER_REQUIRED':
      return t('encryption.error.ownerRequired');
    case 'WORKSPACE_NOT_ENCRYPTED':
      return t('encryption.error.notEncrypted', { name });
    case 'WORKSPACE_ENCRYPTION_ADMIN_REQUIRED':
      return t('encryption.error.adminRequired', { name });
    case 'KEYRING_UNAVAILABLE':
      return t('encryption.error.keyring');
    case 'SWAP_UNSAFE':
      return t('encryption.error.swap');
    case 'UNLOCK_BUSY':
      return t('encryption.error.busy');
    case 'IDEMPOTENCY_CONFLICT':
      return t('encryption.error.formUsed');
    case WORKSPACE_LOCKED:
      return t('encryption.error.waiting', { name });
    default:
      if (error.status === 403) return t('encryption.error.adminRequired', { name });
      if (error.status === 429) return t('encryption.error.tooMany');
      if (error.status === 503) return t('encryption.error.unavailable');
      return t('encryption.error.generic');
  }
}

/** True when this holder's error means the typed password was refused (the field is cleared and focused again). */
export const isWrongPassword = (error: unknown) => error instanceof ApiError && error.code === 'UNLOCK_INCORRECT';
