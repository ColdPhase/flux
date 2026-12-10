import {
  companyHandwritingPath,
  companyLanguagesPath,
  type CompanyHandwriting,
  type CompanyLanguages,
  INVITE_ACCEPT_PATH,
  INVITE_PREVIEW_PATH,
  personResetLinkPath,
  type ResetLink,
  workspaceInvitePath,
  workspaceInvitesPath,
  type AcceptInviteResult,
  type InviteExpiryDays,
  type InvitePreview,
  type InviteRole,
  type WorkspaceInvite,
  projectGrantPath,
  projectGrantsPath,
  workspaceMemberPath,
  workspaceMembersPath,
  workspaceRemovedPeoplePath,
  workspaceRestorePath,
  workspacePath,
  type ProjectGrant,
  type ProjectGrantRole,
  type RemovedPerson,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
} from '@flux/contracts';
import { youLabel } from '../docs/youLabel';
import { ApiError, NetworkError, request } from '../api/client';
import { currentLanguage, formatList, loadArea, t } from '../i18n';

// `personLabel` and `problemText` below speak with the global `t` for code in other areas (a New window's list of people): the people messages are asked for as this module loads.
void loadArea(currentLanguage(), 'people');

// People in the company and its spaces (#188, F-037). Only the existing access routes (#29): add, change and
// remove members, and set or revoke project grants. Every POST/PATCH carries an Idempotency-Key, so
// a retry after a lost answer never applies twice; DELETE routes take none.

const key = (idempotencyKey: string) => ({ 'idempotency-key': idempotencyKey });

export const getWorkspace = (workspaceId: string, signal?: AbortSignal) => request<Workspace>(workspacePath(workspaceId), { signal });
/** An owner or admin renames the company (Settings › Company, F-037). */
export const renameCompany = (workspaceId: string, name: string, idempotencyKey: string) =>
  request<Workspace>(workspacePath(workspaceId), { method: 'PATCH', body: { name }, headers: key(idempotencyKey) });
export const listMembers = (workspaceId: string, signal?: AbortSignal) => request<WorkspaceMember[]>(workspaceMembersPath(workspaceId), { signal });
export const addMember = (workspaceId: string, email: string, role: WorkspaceRole, idempotencyKey: string) =>
  request<WorkspaceMember>(workspaceMembersPath(workspaceId), { method: 'POST', body: { email, role }, headers: key(idempotencyKey) });
export const changeRole = (workspaceId: string, userId: string, role: WorkspaceRole, idempotencyKey: string) =>
  request<WorkspaceMember>(workspaceMemberPath(workspaceId, userId), { method: 'PATCH', body: { role }, headers: key(idempotencyKey) });
/** Who left the company or was removed, and bringing them back (Settings › Company). */
export const listRemovedPeople = (workspaceId: string, signal?: AbortSignal) => request<RemovedPerson[]>(workspaceRemovedPeoplePath(workspaceId), { signal });
export const restorePerson = (workspaceId: string, userId: string) => request<WorkspaceMember>(workspaceRestorePath(workspaceId, userId), { method: 'POST' });
/** Removes someone, or leaves when `userId` is the caller. */
export const removeMember = (workspaceId: string, userId: string) => request<null>(workspaceMemberPath(workspaceId, userId), { method: 'DELETE' });

/** The company's languages (C-84): anyone in the company but a guest reads them; the owner sets the whole list, in order. */
export const getCompanyLanguages = (workspaceId: string, signal?: AbortSignal) => request<CompanyLanguages>(companyLanguagesPath(workspaceId), { signal });
export const setCompanyLanguages = (workspaceId: string, languages: string[]) =>
  request<CompanyLanguages>(companyLanguagesPath(workspaceId), { method: 'PUT', body: { languages } });

/** Handwriting in search (C-91): anyone in the company but a guest reads which key reads the pictures OCR could not; the owner picks one of their own keys, or none. */
export const getCompanyHandwriting = (workspaceId: string, signal?: AbortSignal) => request<CompanyHandwriting>(companyHandwritingPath(workspaceId), { signal });
export const setCompanyHandwriting = (workspaceId: string, connectionId: string | null) =>
  request<CompanyHandwriting>(companyHandwritingPath(workspaceId), { method: 'PUT', body: { connectionId } });

/** Invite links (F-035): owners and admins create, list and revoke them; whoever has one previews and accepts it. */
export const listInvites = (workspaceId: string, signal?: AbortSignal) => request<WorkspaceInvite[]>(workspaceInvitesPath(workspaceId), { signal });
export const createInvite = (workspaceId: string, body: { role: InviteRole; email: string | null; expiresInDays: InviteExpiryDays; spaceId?: string | null }, idempotencyKey: string) =>
  request<WorkspaceInvite>(workspaceInvitesPath(workspaceId), { method: 'POST', body, headers: key(idempotencyKey) });
/** `keepalive`: the page is being left, and the link is turned off anyway. */
export const revokeInvite = (workspaceId: string, inviteId: string, keepalive = false) => request<null>(workspaceInvitePath(workspaceId, inviteId), { method: 'DELETE', keepalive });
export const previewInvite = (token: string, signal?: AbortSignal) => request<InvitePreview>(INVITE_PREVIEW_PATH, { method: 'POST', body: { token }, signal });
export const acceptInvite = (token: string) => request<AcceptInviteResult>(INVITE_ACCEPT_PATH, { method: 'POST', body: { token } });
/** A one-time password reset link for another person of the company (#1471), shown only in this answer. */
export const makeResetLink = (userId: string) => request<ResetLink>(personResetLinkPath(userId), { method: 'POST' });

export const listGrants = (projectId: string, signal?: AbortSignal) => request<ProjectGrant[]>(projectGrantsPath(projectId), { signal });
/** Creates or replaces the one grant of this person on the project. */
export const grantPerson = (projectId: string, userId: string, role: ProjectGrantRole, idempotencyKey: string) =>
  request<ProjectGrant>(projectGrantsPath(projectId), { method: 'POST', body: { principal: { kind: 'human', id: userId }, role }, headers: key(idempotencyKey) });
export const revokeGrant = (projectId: string, grantId: string) => request<null>(projectGrantPath(projectId, grantId), { method: 'DELETE' });

/**
 * One Idempotency-Key per attempt: a retry of the same change after a lost answer reuses it, a
 * different change gets a new one.
 */
export function attemptKeys() {
  let current: { signature: string; key: string } | null = null;
  return {
    for(signature: string) {
      if (current?.signature !== signature) current = { signature, key: crypto.randomUUID() };
      return current.key;
    },
    done() { current = null; },
  };
}

/** The message keys of a role's word and of what it may do; read with `t(ROLE_LABEL_KEY[role])`. */
export const ROLE_LABEL_KEY: Record<WorkspaceRole, string> = { owner: 'people.api.role.owner', admin: 'people.api.role.admin', member: 'people.api.role.member', guest: 'people.api.role.guest' };
export const ROLE_HINT_KEY: Record<WorkspaceRole, string> = {
  owner: 'people.api.roleHint.owner',
  admin: 'people.api.roleHint.admin',
  member: 'people.api.roleHint.member',
  guest: 'people.api.roleHint.guest',
};
const ROLE_ORDER: WorkspaceRole[] = ['owner', 'admin', 'member', 'guest'];
/** The words a list is ranked by: never shown, so the same in every language. */
const RANK_WORDS = ['Owner', 'Admin', 'Member', 'Guest']; // i18n-skip: sort ranks, never shown
export const rankWord = (role: WorkspaceRole) => RANK_WORDS[ROLE_ORDER.indexOf(role)]!;
/**
 * The one order of a list of people (audit 3274a05: Company and Space settings listed them differently): you first, then by the rank word the
 * list gives each person (`rankWord`'s: Owner, Admin, Member, Guest), then by name.
 */
export function peopleOrder<T extends { userId: string; name: string }>(meId: string, word: (person: T) => string) {
  const words = RANK_WORDS;
  const rank = (person: T) => { const at = words.indexOf(word(person)); return at < 0 ? 4 : at; };
  return (a: T, b: T) => (a.userId === meId ? -1 : b.userId === meId ? 1 : rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/**
 * `sorted` with each person already drawn in the place they had (`drawn`, their ids in order): a role changed on the page moves no row under the
 * pointer (personas-33). Someone new to the list (restored, joined, added) takes their sorted place among them, after the person sorted just
 * before them (round 15: a restored Tomek went to the end of People). The next visit sorts by role again.
 */
export function keepPlaces<T extends { userId: string }>(drawn: readonly string[], sorted: T[]): T[] {
  const at = new Map(drawn.map((id, index) => [id, index]));
  const out = sorted.filter((person) => at.has(person.userId)).sort((a, b) => at.get(a.userId)! - at.get(b.userId)!);
  sorted.forEach((person, index) => {
    if (at.has(person.userId)) return;
    const before = sorted.slice(0, index).reverse().find((other) => out.includes(other));
    out.splice(before ? out.indexOf(before) + 1 : 0, 0, person);
  });
  return out;
}

export const isManagerRole = (role: WorkspaceRole | null | undefined) => role === 'owner' || role === 'admin';

/** A guest does not start spaces (AG-2, #555): nothing offers them New space, and no empty state points to it (#1424). */
export const startsSpaces = (workspace: { role?: WorkspaceRole | null } | null | undefined) => workspace?.role !== 'guest';
/**
 * A guest does not start conversations (F-037 policy `dm.create`): they reply in the ones they are added to. The same rule as New space (#1424):
 * nothing offers them New message, and a person's name does not lead to a conversation they could not start.
 */
export const startsConversations = startsSpaces;

/**
 * A person in a list to choose from (an owner, someone to wait for): the name, "(you)" for the reader (the one way a list marks you, #1424),
 * and "· Guest" for a guest of the company, as every list of people says.
 */
export const personLabel = (person: { userId: string; name: string; guest?: boolean }, meId: string) =>
  person.userId === meId ? youLabel(person.name, true) : person.guest ? t('people.api.guestName', { name: person.name }) : person.name;

export function firstName(name: string) {
  return name.trim().split(/\s+/)[0] || name;
}

/** Names joined as the language joins them ("Ada and Bo"). */
export function joinNames(names: string[]) {
  return formatList(names);
}

/**
 * A calm, specific sentence for a failed people or access change; never a raw server message. `who` names the person it is about, `self` says
 * it is about the reader ("You"); with neither it is about people not named ("They").
 */
export function problemText(error: unknown, context: { workspace: string; email?: string; who?: string; self?: boolean }): string {
  if (error instanceof NetworkError) return t('people.api.problem.network');
  if (!(error instanceof ApiError)) return t('people.api.problem.failed');
  const about = { kind: context.self ? 'you' : context.who ? 'name' : 'they', name: context.who ?? '', workspace: context.workspace };
  switch (error.code) {
    case 'ACCOUNT_NOT_FOUND':
      return t('people.api.problem.noAccount', { has: context.email !== undefined ? 'yes' : 'no', email: context.email ?? '' });
    case 'INVITE_LIMIT':
      return t('people.api.problem.inviteLimit', { workspace: context.workspace });
    case 'INVITE_NOT_FOUND':
      return t('people.api.problem.inviteGone');
    case 'ALREADY_MEMBER': {
      const named = context.who ?? context.email;
      return t('people.api.problem.alreadyMember', { kind: named ? 'name' : 'other', name: named ?? '', workspace: context.workspace });
    }
    case 'LAST_OWNER':
      return t('people.api.problem.lastOwner', { workspace: context.workspace });
    case 'LAST_UNLOCK_PASSWORD':
      return t('people.api.problem.lastUnlock', { workspace: context.workspace });
    case 'ENCRYPTED_SPACE_LAST_KEYHOLDER': {
      // The company's change was refused whole: they are the only owner (or the only unlock password) of encrypted spaces (C-24).
      const spaces = (error.body as { spaces?: unknown } | null)?.spaces;
      const names = Array.isArray(spaces) ? spaces.filter((name): name is string => typeof name === 'string') : [];
      return t('people.api.problem.lastKeyholder', { ...about, has: names.length ? 'yes' : 'no', count: Math.max(1, names.length), list: names.map((name) => `“${name}”`).join(', ') });
    }
    case 'ENCRYPTED_SPACE_NO_GUESTS':
      return t('people.api.problem.noGuests');
    case 'OWNER_REQUIRED':
      return t('people.api.problem.ownerRequired');
    case 'NO_PASSWORD':
      return t('people.api.problem.noPassword', about);
    case 'PERSON_NOT_FOUND':
    case 'MEMBER_NOT_FOUND':
      return t('people.api.problem.gone', about);
    case 'NOT_A_MEMBER':
    case 'GRANTEE_REMOVED':
      return t('people.api.problem.notMember', about);
    case 'GRANT_NOT_FOUND':
      return t('people.api.problem.grantGone');
    case 'GRANT_CONFLICT':
      return t('people.api.problem.grantConflict');
    case 'INVALID_INPUT':
      return context.email !== undefined ? t('people.api.problem.enterEmail') : t('people.api.problem.impossible');
    case 'WORKSPACE_NOT_FOUND':
    case 'PROJECT_NOT_FOUND':
      return t('people.api.problem.noAccess');
    default:
      if (error.status === 403) return t('people.api.problem.managersOnly', { workspace: context.workspace });
      if (error.status === 429) return t('people.api.problem.tooMany');
      return t('people.api.problem.failed');
  }
}
