import { type SearchFilterType, type SearchKind, type SearchPlace, type SearchTarget } from '@flux/contracts';
import type { SearchAudienceType, SearchRow } from './ports.js';

/**
 * The search source registry (issue #114). One entry per kind of result: which filter it belongs
 * to, which audience carries its permission, and how a row is told in human language and opened.
 * A new source (docs, for example) adds one entry here, one audience in the `@flux/db` search rows
 * and the server's policy adapter (unless it reuses one), and the trigger that indexes it.
 */
export interface SearchSource {
  filter: SearchFilterType;
  audience: SearchAudienceType;
  /** Messages show their matching text as the main line. */
  textIsTitle: boolean;
  label(row: SearchRow): string;
  target(row: SearchRow): SearchTarget;
}

// One state has one word, the word every other place uses (final design L1061; the task glyph's words To do, Doing, Blocked, Done; a
// decision is Proposed, Accepted or Replaced): Search never says "in progress" or "accepted" in lower case (release audit ffcb07c).
const WORK_STATUS: Record<string, string> = {
  open: 'Task', in_progress: 'Task · Doing', blocked: 'Task · Blocked', done: 'Task · Done',
};
const DECISION_STATUS: Record<string, string> = { accepted: 'Decision · Accepted', proposed: 'Decision · Proposed', superseded: 'Decision · Replaced' };

// A Wiki page, every former saved source included (#1419 item 20, #1508): "Wiki page", or which version of how many matched.
function docLabel(row: SearchRow) {
  const version = row.version ?? 1;
  const current = row.currentVersion ?? version;
  return version >= current ? 'Wiki page' : `Wiki page · version ${version} of ${current}`;
}


function inProject(row: SearchRow) {
  return row.projectId ?? '';
}

export const SEARCH_SOURCES: Record<SearchKind, SearchSource> = {
  // A space is found by its name (#465) and opens its home; the policy's project audience gates it.
  project: {
    filter: 'project', audience: 'project', textIsTitle: false,
    label: () => 'Space',
    target: (row) => ({ type: 'project', projectId: row.objectId }),
  },
  message: {
    filter: 'message', audience: 'project', textIsTitle: true, label: () => 'Message',
    target: (row) => ({ type: 'message', projectId: inProject(row), conversationId: row.parentId ?? '', messageId: row.objectId }),
  },
  dm_message: {
    filter: 'message', audience: 'dm', textIsTitle: true, label: () => 'Direct message',
    target: (row) => ({ type: 'dm_message', dmId: row.parentId ?? '', messageId: row.objectId }),
  },
  doc: {
    filter: 'doc', audience: 'project', textIsTitle: false, label: docLabel,
    target: (row) => ({ type: 'doc', projectId: inProject(row), docId: row.objectId, version: row.version ?? 1,
      ...((row.version ?? 1) >= (row.currentVersion ?? row.version ?? 1) ? { current: true as const } : {}) }),
  },
  // C-85: a message of a comment thread on a page; it opens the page with its thread (the thread is the object, the page its parent).
  comment: {
    filter: 'doc', audience: 'project', textIsTitle: true, label: () => 'Comment on a Wiki page',
    target: (row) => ({ type: 'doc_comment', projectId: inProject(row), docId: row.parentId ?? '', commentId: row.objectId }),
  },
  // A file someone sent (C-63): its name is the title, the matching part of its text the snippet; it opens its message with its preview open.
  // One sent in a direct message (C-64 (3), #1590) has no space: its rows carry the conversation's audience (`dm:<id>`, the parent) and open it.
  // A Wiki page's picture or file (C-85) has its page as its place, and opens the page with its preview.
  file: {
    filter: 'file', audience: 'project', textIsTitle: false,
    label: (row) => `File${row.page ? ` · page ${row.page}` : ''}${row.status === 'transcribed' ? ' · read by AI' : ''}`,
    target: (row) => (row.projectId === null
      ? { type: 'dm_file', dmId: row.parentId ?? '', messageId: row.messageId ?? '', fileId: row.objectId, ...(row.page ? { page: row.page } : {}) }
      : row.docId ? { type: 'page_file', projectId: inProject(row), docId: row.docId, fileId: row.objectId, ...(row.page ? { page: row.page } : {}) }
      : { type: 'file', projectId: inProject(row), conversationId: row.parentId ?? '', messageId: row.messageId ?? '', fileId: row.objectId,
        ...(row.page ? { page: row.page } : {}) }),
  },
  work: {
    filter: 'work', audience: 'project', textIsTitle: false, label: (row) => WORK_STATUS[row.status ?? ''] ?? 'Task',
    target: (row) => ({ type: 'work', projectId: inProject(row), id: row.objectId }),
  },
  decision: {
    filter: 'decision', audience: 'project', textIsTitle: false, label: (row) => DECISION_STATUS[row.status ?? ''] ?? 'Decision',
    target: (row) => ({ type: 'decision', projectId: inProject(row), id: row.objectId }),
  },
  person: {
    filter: 'person', audience: 'members', textIsTitle: false,
    label: (row) => (row.status === 'guest' ? 'Person · Guest' : 'Person'),
    target: (row) => ({ type: 'person', userId: row.objectId, workspaceId: row.workspaceId }),
  },
};

/** The kinds a filter value covers. */
export function searchKindsOf(filter: SearchFilterType): SearchKind[] {
  return (Object.keys(SEARCH_SOURCES) as SearchKind[]).filter((kind) => SEARCH_SOURCES[kind].filter === filter);
}

/** Where a row lives, told only from what the reader may see. */
export function searchPlaceOf(row: SearchRow): SearchPlace {
  // A project's place is its workspace: its name is the result itself, not a place it lives in.
  if (row.kind === 'project') return { type: 'workspace', id: row.workspaceId, name: row.workspaceName ?? '' };
  if ((row.kind === 'dm_message' || (row.kind === 'file' && row.projectId === null)) && row.parentId) return { type: 'dm', id: row.parentId, name: row.dmName ?? 'Direct message' };
  if (row.kind === 'person') return { type: 'workspace', id: row.workspaceId, name: row.workspaceName ?? '' };
  // The project is named only when it is itself visible to the reader (the rows check it).
  if (row.projectId && row.projectName !== null) return { type: 'project', id: row.projectId, name: row.projectName };
  return { type: 'workspace', id: row.workspaceId, name: row.workspaceName ?? '' };
}
