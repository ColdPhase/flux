import type { VersionPrecondition } from './access.js';
import type { FileDetail, MessageFile } from './files.js';
import type { NamedPrincipal, ObjectLink } from './work.js';

/**
 * Project docs and wiki (issue #112, foundation 8.7). A doc is a #36 project material of kind
 * `doc`: its versions are the same immutable material snapshots, so a message citing
 * `{ materialId: docId, version }` keeps citing exactly that text. Each version records its
 * author, time and the reason for the change, which the server writes (a person never types it). The text is a small
 * Markdown subset that the server renders and sanitizes; `flux:<type>/<id>` links refer to
 * objects of the same project and become typed `mentions` links with visible backlinks.
 * Everything is visible exactly to the people and agents with current project access.
 */
export const projectDocsPath = (projectId: string) => `/api/v1/projects/${projectId}/docs`;
export const projectDocPreviewPath = (projectId: string) => `/api/v1/projects/${projectId}/docs/preview`;
export const docPath = (docId: string) => `/api/v1/docs/${docId}`;
export const docVersionsPath = (docId: string) => `${docPath(docId)}/versions`;
export const docVersionPath = (docId: string, version: number) => `${docVersionsPath(docId)}/${version}`;
/** Adds or updates the section for a decision ("Add to docs"). */
export const docSectionsPath = (docId: string) => `${docPath(docId)}/sections`;
/** Puts a page under another page, beside one, or at the top level (C-83, #1649). */
export const docMovePath = (docId: string) => `${docPath(docId)}/move`;

export const DOC_LIMITS = { title: 200, body: 100_000, reason: 500, mentions: 200, fileName: 200 } as const;

/**
 * A page's pictures and files (C-85, #1711). `POST docFilesPath(docId)?uploadId=<uuid>&name=<display name>` with the raw bytes as
 * `application/octet-stream` stores a file that belongs to the page (anyone who can edit the page; the limits and checks of a space's file),
 * published at once: it is never staged and never expires while the page exists. `GET docFilesPath(docId)?ids=<id>,<id>` says which of
 * these references are files of the page's space now, for anyone who can read the page. The bytes are read from `filePath(id)` as every file's.
 */
export const docFilesPath = (docId: string) => `${docPath(docId)}/files`;
/** At most this many ids in one `GET docFilesPath` (a page refers to at most `DOC_LIMITS.mentions` objects). */
export const DOC_FILES_PER_READ = 100;

/** The reference a page's text holds for one of its files (C-85): `flux:file/<id>`, as `flux:doc/…` and `flux:work/…`. */
export const docFileRef = (fileId: string) => `flux:file/${fileId}`;
const FILE_REF = /\]\(\s*flux:file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)/gi;
/** The ids of the files a page's Markdown refers to, in order, each once (lowercase). */
export function docFileIds(markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(FILE_REF)) found.add(match[1]!.toLowerCase());
  return [...found];
}
/** A file a page shows as a picture by its name (the kinds a browser draws, as a message's photos): the rest are file cards. */
export const looksLikePicture = (name: string) => /\.(?:jpe?g|png|gif|webp)$/i.test(name.trim());
/** A label or caption written into a reference: `[`, `]` and `\\` escaped, one line. */
export const referenceLabel = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/([[\]\\])/g, '\\$1');
/**
 * The Markdown of a file in a page (C-85): a picture `![caption](flux:file/<id>)` (an empty caption is `![](flux:file/<id>)`), any other file
 * `[name](flux:file/<id>)`, which on a line of its own is drawn as the file card.
 */
export const docFileMarkdown = (file: { id: string; name: string }, picture: boolean, caption = '') =>
  picture ? `![${referenceLabel(caption)}](${docFileRef(file.id)})` : `[${referenceLabel(file.name)}](${docFileRef(file.id)})`;

/** A file stored with a page (C-85), as its upload answers. */
export interface PageFile extends FileDetail {
  id: string;
  docId: string;
  projectId: string;
  /** The client's upload UUID; the same upload again returns this file. */
  uploadId: string;
  name: string;
  size: number;
  /** Lowercase hex SHA-256 of the stored bytes. */
  sha256: string;
}

/** Which references of a page are files of its space now (C-85): the rest are drawn as “Not available”. */
export interface DocFiles { items: MessageFile[] }

/** The most headings of a page that a section citation can name (C-62): a mark carries at most three digits. */
export const DOC_SECTIONS_MAX = 999;
/** A heading is shown to an agent in at most this many characters. */
const SECTION_WORDS = 80;

/** The line under a table's header row (`| --- | :-: |`, `--- | ---`). */
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/;

/** A heading's words as the page shows them: links as their text, without the marks `* _ ~`, backticks and escapes, cut at `SECTION_WORDS`. */
function headingWords(raw: string): string {
  const words = raw.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~\\]/g, '').replace(/\s+/g, ' ').trim();
  return words.length > SECTION_WORDS ? `${words.slice(0, SECTION_WORDS - 1)}…` : words;
}

/**
 * The headings of levels 1 to 3 of a page's Markdown, in order, as the page's Contents numbers them (`section-1`, `section-2`, …; F-026 Wiki,
 * from the rendered page's `h1`–`h3`) and as an agent cites them (`[doc:ID#2]`, C-62): ATX headings (`## Install`), also inside a quote (`> ## …`)
 * or a list item (`- ## …`), and a paragraph underlined with `===` (level 1) or `---` (level 2), never inside fenced or indented code. Their
 * words without the closing hashes and the marks `* _ ~` and backticks. A heading with no words is not numbered, as in the page. Each line is
 * looked at once and cut at 400 characters first, so a page of 100,000 characters costs no more than its length.
 */
export function docHeadings(markdown: string): string[] {
  const found: string[] = [];
  let fence: string | null = null;
  /** The lines of the paragraph above, which an underline makes a heading. */
  let paragraph: string[] = [];
  /** Inside a quote, a list item or a table until a blank line: a line there continues it, and an underline under it is a rule, not a heading. */
  let inBlock = false;
  const add = (raw: string) => { const words = headingWords(raw); if (words) found.push(words); };
  for (const whole of markdown.split('\n')) {
    const line = whole.slice(0, 400);
    const edge = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (edge && edge[1]![0] === fence[0] && edge[1]!.length >= fence.length && !line.slice(edge[0].length).trim()) fence = null;
      continue;
    }
    if (edge) { fence = edge[1]!; paragraph = []; continue; }
    if (!line.trim()) { paragraph = []; inBlock = false; continue; }
    // An underline: the paragraph above is a heading (a `---` under no paragraph is a rule).
    const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (under && paragraph.length) {
      add(paragraph.join(' '));
      paragraph = [];
    } else if (/^ {4}|^\t/.test(line) && !paragraph.length) {
      // Indented code, unless it continues a paragraph.
      continue;
    } else {
      // A quote's or a list item's marks before the line's own start.
      const inner = line.replace(/^(?: {0,3}>[ \t]?)+/, '').replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/, '');
      const head = /^ {0,3}(#{1,3})(?:[ \t]+|$)/.exec(inner);
      if (head) {
        let words = inner.slice(head[0].length).trimEnd();
        let end = words.length;
        while (end > 0 && words[end - 1] === '#') end--;
        if (end < words.length && (end === 0 || words[end - 1] === ' ' || words[end - 1] === '\t')) words = words.slice(0, end).trimEnd();
        add(words);
        paragraph = [];
      } else if (/^ {0,3}(?:#{4,6}(?:[ \t]|$)|[-*_](?:[ \t]*[-*_]){2,}[ \t]*$)/.test(line)) {
        // A deeper heading or a rule (`- - -` too) ends the paragraph above.
        paragraph = [];
      } else if (inner !== line || TABLE_RULE.test(line)) {
        // A quote, a list item or a table: what follows until a blank line belongs to it.
        paragraph = [];
        inBlock = true;
      } else if (!inBlock) paragraph.push(line.trim());
    }
    if (found.length >= DOC_SECTIONS_MAX) return found.slice(0, DOC_SECTIONS_MAX);
  }
  return found;
}

/**
 * Why a person's save is the version it is, when the change itself does not say. The server checks the cause against the
 * page and writes the sentence History shows ("Restored version 3"); a person never writes a version's reason. Without a
 * cause the server describes the change ("Edited the text", "Renamed to “…”").
 * - `import`: a new page made from a file (create only): "Imported from notes.md" (the name as its last part, on one line, at most 60 characters).
 * - `restore`: version `version` put back as the next version: "Restored version 3", only when the saved title and text are that version's;
 *   otherwise the change is described.
 * - `keep_mine`: the saver kept their own text over a newer version: "In place of Ada’s version 4", naming the page's head that the save
 *   replaces and who wrote it, whichever `version` the request names; over their own version the change is described.
 * - `page_left`: the page was left with unsaved text, saved over the head: "Saved as the page was left, in place of version 4" (the head).
 * A `version` the page does not have is refused.
 */
export type DocChangeCause =
  | { kind: 'import'; fileName: string }
  | { kind: 'restore'; version: number }
  | { kind: 'keep_mine'; version: number }
  | { kind: 'page_left'; version: number };

/** Object types a doc text can refer to with `[label](flux:<type>/<id>)`. */
export const DOC_REF_TYPES = ['doc', 'work', 'decision', 'message', 'thought', 'sketch'] as const;
export type DocRefType = (typeof DOC_REF_TYPES)[number];
/** The link target a doc text uses for an object of its project. */
export const docRef = (type: DocRefType, id: string) => `flux:${type}/${id}`;

/** What a Markdown reference rendered to: the app path of the object, or missing. */
export interface DocMention {
  type: DocRefType;
  id: string;
  title: string;
  /** App path to open it; null when it does not exist in this project (shown as missing). */
  path: string | null;
}

export interface DocVersionSummary {
  docId: string;
  version: number;
  title: string;
  /** Why this version was made, in the server's words: "Edited the text", "Renamed to “…”", "Restored version 3". */
  reason: string;
  author: NamedPrincipal;
  /** Shared text contributors since the preceding saved binding; author is the deliberate saver. */
  contributors?: NamedPrincipal[];
  liveSnapshot?: { generation: string; fromSequence: number; toSequence: number };
  createdAt: string;
}

export interface DocVersion extends DocVersionSummary {
  projectId: string;
  /** The Markdown source of this version, never rewritten. */
  body: string;
  /** The link of a page that was a saved source (#1508, C-71), shown above its text and kept by every later version; null for any other page. */
  url: string | null;
  /** Server-rendered, sanitized HTML of `body`. */
  html: string;
  /** References in this version's text and where they lead now. */
  mentions: DocMention[];
  /** The `flux:file/<id>` references of this version's text that are files of the page's space now (C-85), whatever page they belong to. */
  files: MessageFile[];
}

export interface DocSummary {
  id: string;
  projectId: string;
  projectName: string;
  workspaceId: string;
  title: string;
  version: number;
  /** The last change: its author, time and reason. */
  updatedBy: NamedPrincipal;
  updatedAt: string;
  reason: string;
  /** The first words of the text, for the list. */
  excerpt: string;
  /** The page this one is under (C-83, #1649), null at the top level, and its place among its siblings ({@link compareWikiPages}). */
  parentId: string | null;
  position: number;
}

export interface Doc extends DocVersion {
  id: string;
  workspaceId: string;
  audience: { kind: 'project'; projectId: string };
  createdBy: NamedPrincipal;
  /** When the doc was started; `createdAt` is the current version's time. */
  startedAt: string;
  /**
   * Links from and to this doc, oldest first: `mentions` from its current text, `source` for
   * decisions added to it, and backlinks (other docs and work objects linking here).
   */
  links: ObjectLink[];
  /** The page this one is under (C-83), null at the top level, and its place among its siblings. */
  parentId: string | null;
  position: number;
}

/** A decision whose section "Add to docs" writes. */
export interface DocSectionSource {
  type: 'decision';
  id: string;
}

export interface CreateDocCommand {
  title: string;
  body?: string;
  /** Only `import`. */
  cause?: DocChangeCause;
  /** Starts the doc with the section for this decision and links it as the source. */
  from?: DocSectionSource;
  /** A page of the same space to put the new page under, after its last page (C-83). Absent: a top-level page. */
  parentId?: string;
}

/**
 * Moves a page in its space's tree (C-83, #1649): under `parentId` (null: the top level), right after its page `after`. `after: null` puts it
 * first; without `after`, or when `after` is no longer one of that parent's pages, it goes after the last one. A page never goes under itself
 * or under one of its own pages (`PAGE_UNDER_ITSELF`). A move changes no text and makes no version, so it needs no `If-Match`.
 */
export interface MoveDocCommand {
  parentId: string | null;
  after?: string | null;
}

/** Where a move put the page. */
export interface DocPlace {
  docId: string;
  projectId: string;
  parentId: string | null;
  position: number;
}

export interface UpdateDocCommand extends VersionPrecondition {
  title?: string;
  body?: string;
  /** `restore`, `keep_mine` or `page_left`. */
  cause?: DocChangeCause;
}

/** Needs `If-Match` with the version the caller saw, like any edit. */
export interface AddDocSectionCommand extends VersionPrecondition {
  from: DocSectionSource;
  /**
   * A decision only (CW-9): the heading line of the page (`## Pickup`) whose section the card closes. Absent, or a heading
   * the page no longer has: the end of the page.
   */
  under?: string;
}

export interface DocPreviewCommand {
  body: string;
}

export interface DocPreview {
  html: string;
  mentions: DocMention[];
  /** As a version's `files` (C-85). */
  files: MessageFile[];
}

/** Saves exactly an acknowledged shared head; body is read from that head by the server. */
export interface SaveLiveDocCommand {
  generation: string;
  headSequence: number;
  headHash: string;
  title?: string;
  /** `restore`, `keep_mine` or `page_left`. */
  cause?: DocChangeCause;
}

/** What the page tree needs of a page (C-83). */
export interface WikiTreePage { id: string; title: string; parentId: string | null; position: number }

/**
 * One order for a space's pages under one parent, on the server and in every client (C-83): by place, then by title in one fixed collation (so
 * pages that share a place, as every page from before the tree does, read by name the same everywhere), then by id.
 */
const pageNames = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
export function compareWikiPages(a: WikiTreePage, b: WikiTreePage): number {
  return a.position - b.position || pageNames.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A page in the tree's order, with its depth (0 at the top level). */
export interface WikiTreeRow<T extends WikiTreePage> { page: T; depth: number; children: number }

/**
 * The space's pages as the tree reads them, depth first, each parent before its pages. A page whose parent is not among `pages` (a parent
 * the reader was not sent) stands at the top level, so no page is ever lost from the tree.
 */
export function wikiTreeOrder<T extends WikiTreePage>(pages: readonly T[]): WikiTreeRow<T>[] {
  const ids = new Set(pages.map((page) => page.id));
  const under = new Map<string | null, T[]>();
  for (const page of pages) {
    const parent = page.parentId && ids.has(page.parentId) && page.parentId !== page.id ? page.parentId : null;
    const list = under.get(parent) ?? [];
    list.push(page);
    under.set(parent, list);
  }
  for (const list of under.values()) list.sort(compareWikiPages);
  const rows: WikiTreeRow<T>[] = [];
  const seen = new Set<string>();
  // Depth first on a stack of its own: the tree has no depth limit, and a chain of thousands of pages must not overflow the call stack.
  const walk = (parent: string | null, depth: number) => {
    const open: { list: readonly T[]; at: number; depth: number }[] = [{ list: under.get(parent) ?? [], at: 0, depth }];
    while (open.length) {
      const level = open[open.length - 1]!;
      const page = level.list[level.at++];
      if (!page) { open.pop(); continue; }
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      rows.push({ page, depth: level.depth, children: under.get(page.id)?.length ?? 0 });
      open.push({ list: under.get(page.id) ?? [], at: 0, depth: level.depth + 1 });
    }
  };
  walk(null, 0);
  // A loop the data should never hold still shows its pages, at the top level.
  for (const page of pages) if (!seen.has(page.id)) { seen.add(page.id); rows.push({ page, depth: 0, children: under.get(page.id)?.length ?? 0 }); walk(page.id, 1); }
  return rows;
}

/** The titles of the pages above a page, the top first ("Lending rules", "Deposits"); empty for a top-level page. */
export function wikiPagePath(pages: readonly WikiTreePage[], id: string): string[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const path: string[] = [];
  const seen = new Set<string>([id]);
  for (let at = byId.get(id)?.parentId ?? null; at && !seen.has(at); at = byId.get(at)?.parentId ?? null) {
    seen.add(at);
    const page = byId.get(at);
    if (!page) break;
    path.unshift(page.title);
  }
  return path;
}
