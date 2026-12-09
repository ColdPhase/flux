import {
  DOC_FILES_PER_READ, docFilesPath, docMovePath, docPath, docSectionsPath, projectExportPath, docVersionPath, docVersionsPath, projectDocPreviewPath, projectDocsPath,
  type CreateDocCommand, type Doc, type DocPreview, type DocSectionSource, type DocSummary, type DocVersion, type DocVersionSummary,
  type DocFiles, type DocPlace, type MessageFile, type MoveDocCommand, type Page, type UpdateDocCommand,
} from '@flux/contracts';
import { KEEP_MS, request, responseError, send } from '../api/client.js';
import { liveDocPath, liveDocEnrollPath, liveDocSavePath, type LiveDocBootstrap, type EnrollLiveDoc, type EnrolledLiveDoc, type SaveSharedDoc, type LiveReceipt } from '@flux/contracts';

export const getLiveDoc = (id: string, signal?: AbortSignal) => request<LiveDocBootstrap>(liveDocPath(id), { signal });
/** Joining a page's live editing changes no kept read (#862: the space, its people, its pages stay as they were read). */
export const enrollLiveDoc = (id: string, command: EnrollLiveDoc, signal?: AbortSignal) => request<EnrolledLiveDoc>(liveDocEnrollPath(id), { method: 'POST', body: command, signal, leavesReads: true });
/** `keepalive`: the page is being left, and the version is saved anyway. */
export const saveLiveDoc = (id: string, command: SaveSharedDoc, keepalive = false) => request<LiveReceipt>(liveDocSavePath(id), { method: 'POST', body: command, keepalive, headers: { 'idempotency-key': command.clientCommandId, 'if-match': `"${command.expectedVersion}"` } });

// Project docs (#112). Create and change commands carry an Idempotency-Key that a retry of the
// same submission reuses; changes send If-Match with the version the person started from.

const LIMIT = 100;

async function everything<T>(path: string, signal?: AbortSignal, share = false): Promise<T[]> {
  const items: T[] = [];
  for (let offset = 0; offset <= 10_000; offset += LIMIT) {
    const page = await request<Page<T>>(`${path}?limit=${LIMIT}&offset=${offset}`, { signal, share, ...(share ? { keep: KEEP_MS } : {}) });
    items.push(...page.items);
    if (!page.items.length || offset + page.items.length >= page.total) break;
  }
  return items;
}

const key = (idempotencyKey: string) => ({ 'idempotency-key': idempotencyKey });
const ifMatch = (version: number) => ({ 'if-match': `"${version}"` });

export const listProjectDocs = (projectId: string, signal?: AbortSignal) => everything<DocSummary>(projectDocsPath(projectId), signal, true);
export const getDoc = (id: string, signal?: AbortSignal) => request<Doc>(docPath(id), { signal });
export const listVersions = (id: string, signal?: AbortSignal) => everything<DocVersionSummary>(docVersionsPath(id), signal);
/** The newest versions of a page, newest first, at most `count` (#982). */
export const newestVersions = (id: string, count: number, signal?: AbortSignal) =>
  request<Page<DocVersionSummary>>(`${docVersionsPath(id)}?limit=${count}&offset=0`, { signal }).then((page) => page.items);
export const getVersion = (id: string, version: number, signal?: AbortSignal) => request<DocVersion>(docVersionPath(id, version), { signal });
export const previewDoc = (projectId: string, body: string, signal?: AbortSignal) =>
  request<DocPreview>(projectDocPreviewPath(projectId), { method: 'POST', body: { body }, signal });
/** Deletes the page for everyone (#941); `version` is the one the person saw. A page that is already gone is a 404. */
export const deleteDoc = (id: string, version: number, idempotencyKey: string) =>
  request<null>(docPath(id), { method: 'DELETE', headers: { ...key(idempotencyKey), ...ifMatch(version) } });
export const createDoc = (projectId: string, command: CreateDocCommand, idempotencyKey: string) =>
  request<Doc>(projectDocsPath(projectId), { method: 'POST', body: command, headers: key(idempotencyKey) });
/** `keepalive`: the page is being left, and the version is saved anyway. */
export const updateDoc = (id: string, version: number, command: UpdateDocCommand, idempotencyKey: string, keepalive = false) =>
  request<Doc>(docPath(id), { method: 'PATCH', body: command, keepalive, headers: { ...ifMatch(version), ...key(idempotencyKey) } });
/** Moves a page in its space's tree (C-83): no text and no version change, so no If-Match. */
export const moveDoc = (id: string, command: MoveDocCommand, idempotencyKey: string) =>
  request<DocPlace>(docMovePath(id), { method: 'POST', body: command, headers: key(idempotencyKey) });
export const addDocSection = (id: string, version: number, from: DocSectionSource, idempotencyKey: string, under?: string) =>
  request<Doc>(docSectionsPath(id), { method: 'POST', body: { from, ...(under ? { under } : {}) }, headers: { ...ifMatch(version), ...key(idempotencyKey) } });

export const docUrl = (projectId: string, docId: string) => `/projects/${projectId}/docs/${docId}`;

/** Which of these references of a page are files of its space now (C-85); the rest show “Not available”. */
export async function readPageFiles(docId: string, ids: readonly string[], signal?: AbortSignal): Promise<MessageFile[]> {
  const found: MessageFile[] = [];
  for (let start = 0; start < ids.length; start += DOC_FILES_PER_READ) {
    const part = ids.slice(start, start + DOC_FILES_PER_READ);
    found.push(...(await request<DocFiles>(`${docFilesPath(docId)}?ids=${part.join(',')}`, { signal })).items);
  }
  return found;
}

/**
 * The project export bundle (#123): `GET …/export?format=bundle` needs `project.manage`, which the
 * server decides; the web only offers it to managers. Answers the file and the name the server gave it.
 */
export async function fetchProjectExport(projectId: string): Promise<{ blob: Blob; fileName: string }> {
  const response = await send(`${projectExportPath(projectId)}?format=bundle`, { accept: 'application/gzip' });
  if (!response.ok) throw responseError(response, await response.json().catch(() => null));
  const named = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1];
  return { blob: await response.blob(), fileName: named ?? `flux-project-${projectId.slice(0, 8)}.tar.gz` };
}
