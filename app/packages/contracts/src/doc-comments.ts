// Comments on a passage of a Wiki page (C-85, #1648; founder direction, Hubert, 2026-12-08). A thread is stored apart from the page's
// Markdown and anchored to its shared text (Yjs) by two relative positions, so it moves with everyone's edits and never changes the text or
// makes a version. Everyone who may read the page starts and answers threads; the thread's author and anyone who may edit the page resolve and
// reopen them. Events carry ids only; the open page reads the threads again on them.
export const DOC_COMMENT_LIMITS = {
  /** The passage's words as they were when the thread started (the quote shown at the top of the thread). */
  quote: 1000,
  /** One message of a thread. */
  body: 10_000,
  /** One encoded Yjs relative position (base64). */
  anchor: 256,
  /** A page lists at most this many threads, newest first (open and resolved together). */
  threads: 500,
} as const;

/** `GET` the page's threads; `POST` { anchor, quote, body } starts one with its first message. */
export const docCommentsPath = (docId: string) => `/api/v1/docs/${docId}/comments`;
export const docCommentPath = (commentId: string) => `/api/v1/doc-comments/${commentId}`;
/** `POST` { body } answers in the thread. */
export const docCommentMessagesPath = (commentId: string) => `${docCommentPath(commentId)}/messages`;
/** `PUT` { resolved } resolves or reopens the thread. */
export const docCommentResolvedPath = (commentId: string) => `${docCommentPath(commentId)}/resolved`;

/**
 * Where a thread's passage is: the start and the end as Yjs relative positions (`Y.encodeRelativePosition`, base64) in the page's shared
 * text of one generation. The start is bound to the passage's first character and the end to its last (`assoc` -1), so typing at its edges
 * stays outside it. A native write starts a new generation; the server carries the passage into it.
 */
export interface DocCommentAnchor { generation: string; start: string; end: string }

/**
 * Who wrote in a thread: a person, as everyone reads their name ("Stefan Kowal (removed)", "Former member" once deleted). A local client's
 * message is its owner's, marked with the client (`via`, LC-2), as a message of a conversation is.
 */
export interface DocCommentAuthor { id: string | null; name: string; via?: string }

export interface DocCommentMessage { id: string; author: DocCommentAuthor; body: string; createdAt: string }

export interface DocComment {
  id: string;
  docId: string;
  projectId: string;
  /** The passage's words when the thread started. */
  quote: string;
  /**
   * The passage in the current generation of the shared text; null when it has no place any more (on removed text), or none yet (the page's
   * shared text of a new generation has not opened). A passage whose words were all deleted also reads as removed: its two positions meet.
   */
  anchor: DocCommentAnchor | null;
  /** The server found no place for the passage when a native write replaced the page's text (C-85 (18)): on removed text for good. */
  removed: boolean;
  /** The page's version when the thread started. */
  startedOnVersion: number;
  createdAt: string;
  author: DocCommentAuthor;
  resolved: { by: { id: string; name: string } | null; at: string } | null;
  messages: DocCommentMessage[];
  /** Whether the reader may resolve or reopen it: its author, or someone who may edit the page. */
  canResolve: boolean;
}

export interface DocComments { comments: DocComment[] }

export interface StartDocComment { anchor: DocCommentAnchor; quote: string; body: string }
export interface ReplyDocComment { body: string }
export interface ResolveDocComment { resolved: boolean }

/**
 * The space's events of a thread, object the space, data `{ docId, commentId }` (and `messageId` for a message): the open page reads its
 * threads again, and a posted message is what notifications are made from.
 */
export const DOC_COMMENT_EVENTS = { posted: 'project.doc_comment_posted.v1', resolved: 'project.doc_comment_resolved.v1' } as const;

/** Where a thread opens: its page, with the thread open in the panel. */
export const docCommentAppPath = (projectId: string, docId: string, commentId: string) => `/projects/${projectId}/docs/${docId}?comment=${commentId}`;

/** One change that turns a range of the old text into new text. Changes are in order and do not overlap. */
export interface TextChange { from: number; to: number; insert: string }

const LINE_DIFF_LIMIT = 2000;

/**
 * The changes that turn `before` into `after`, line by line (Myers' diff over lines, then the common start and end of each changed run), so
 * a passage on lines that both texts share keeps its place. Past a bound of changed lines the whole differing middle is one change.
 */
export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const a = before.split(/(?<=\n)/), b = after.split(/(?<=\n)/);
  const script = lineScript(a, b);
  const changes: TextChange[] = [];
  const offsetsA = starts(a), offsetsB = starts(b);
  if (!script) return [middle(before, after, 0)].filter((change): change is TextChange => change !== null);
  // Runs of deleted and inserted lines between equal lines: each is refined to the characters that differ.
  let i = 0, j = 0, runA = 0, runB = 0;
  const flush = () => {
    if (i === runA && j === runB) return;
    const change = middle(before.slice(offsetsA[runA], offsetsA[i]), after.slice(offsetsB[runB], offsetsB[j]), offsetsA[runA]!);
    if (change) changes.push(change);
  };
  for (const step of script) {
    if (step === '=') { flush(); i += 1; j += 1; runA = i; runB = j; }
    else if (step === '-') i += 1;
    else j += 1;
  }
  flush();
  return changes;
}

function starts(lines: string[]) {
  const result = [0];
  for (const line of lines) result.push(result[result.length - 1]! + line.length);
  return result;
}

/** The one change between two texts: what lies between their common start and end, at `offset` in the old text. */
function middle(x: string, y: string, offset: number): TextChange | null {
  if (x === y) return null;
  let from = 0;
  while (from < x.length && from < y.length && x.charCodeAt(from) === y.charCodeAt(from)) from += 1;
  let endX = x.length, endY = y.length;
  while (endX > from && endY > from && x.charCodeAt(endX - 1) === y.charCodeAt(endY - 1)) { endX -= 1; endY -= 1; }
  return { from: offset + from, to: offset + endX, insert: y.slice(from, endY) };
}

/** Myers' shortest edit script over lines ('=' keep, '-' delete, '+' insert), or null past the bound. */
function lineScript(a: string[], b: string[]): ('=' | '-' | '+')[] | null {
  const n = a.length, m = b.length, max = Math.min(n + m, LINE_DIFF_LIMIT);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        return backtrack(trace, a.length, b.length, offset);
      }
    }
    v = next;
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number, offset: number): ('=' | '-' | '+')[] {
  const script: ('=' | '-' | '+')[] = [];
  let x = n, y = m;
  for (let d = trace.length - 2; d >= 0; d -= 1) {
    const v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : v[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { script.push('='); x -= 1; y -= 1; }
    if (d > 0) { if (x === prevX) { script.push('+'); y -= 1; } else { script.push('-'); x -= 1; } }
  }
  while (x > 0 && y > 0) { script.push('='); x -= 1; y -= 1; }
  return script.reverse();
}

/**
 * Where an offset of the old text lands in the new one. `side` 1 is a passage's start, bound to the character after it: text inserted at it
 * goes before it, and inside a replaced range it lands after the replacement. `side` -1 is a passage's end, bound to the character before
 * it: text inserted at it goes after it, and inside a replaced range it lands at the replacement's start.
 */
export function mapOffset(changes: readonly TextChange[], offset: number, side: -1 | 1): number {
  let shift = 0;
  for (const change of changes) {
    if (change.from > offset || (change.from === offset && side < 0)) break;
    if (change.to <= offset) { shift += change.insert.length - (change.to - change.from); continue; }
    return change.from + shift + (side > 0 ? change.insert.length : 0);
  }
  return offset + shift;
}

/**
 * A passage `[from, to)` of `before` carried into `after` (C-85 (18)): through the changes between the two texts when its words are still
 * there; otherwise its words in `after` nearest to where it was; otherwise what is left of it, or null when nothing is (on removed text).
 */
export function carryPassage(before: string, after: string, changes: readonly TextChange[], from: number, to: number): { from: number; to: number } | null {
  if (from >= to) return null;
  const words = before.slice(from, to);
  const start = mapOffset(changes, from, 1), end = Math.max(start, mapOffset(changes, to, -1));
  if (after.slice(start, end) === words) return { from: start, to: end };
  if (words.trim()) {
    let best = -1;
    for (let at = after.indexOf(words); at >= 0; at = after.indexOf(words, at + 1)) {
      if (best < 0 || Math.abs(at - start) < Math.abs(best - start)) best = at;
    }
    if (best >= 0) return { from: best, to: best + words.length };
  }
  return end > start && after.slice(start, end).trim() ? { from: start, to: end } : null;
}
