import { compareWikiPages, wikiTreeOrder, type DocSummary } from '@flux/contracts';

// The Wiki's page tree (C-83, #1649), as the web reads it: the server's flat list in the tree's order, what is folded, what a filter shows,
// and where a page may go. The server keeps the same rules (`moveDoc`); these only draw them and say them before the request is made.

export interface TreeRow { page: DocSummary; depth: number; children: number }
/** Where a page goes: under `parentId` (null: the top level), right after `after` (null: first; undefined: last). */
export interface Place { parentId: string | null; after?: string | null }

/** Every page in the tree's order, with its depth and how many pages are right under it. */
export const treeRows = (docs: readonly DocSummary[]): TreeRow[] => wikiTreeOrder(docs);

/** The pages right under `parentId`, in their order. */
export const childrenOf = (docs: readonly DocSummary[], parentId: string | null) =>
  docs.filter((doc) => doc.parentId === parentId).sort(compareWikiPages);

/** The ids of the pages above `id`, the nearest first. */
export function ancestorsOf(docs: readonly DocSummary[], id: string): string[] {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const out: string[] = [];
  for (let at = byId.get(id)?.parentId ?? null; at && !out.includes(at); at = byId.get(at)?.parentId ?? null) out.push(at);
  return out;
}

/** `id` and every page under it, at any depth: the places it can never go (C-83: not under itself or its own pages). */
export function ownPages(docs: readonly DocSummary[], id: string): Set<string> {
  const own = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const doc of docs) if (doc.parentId && own.has(doc.parentId) && !own.has(doc.id)) { own.add(doc.id); grew = true; }
  }
  return own;
}

/** Where `id` is now, as a place: its parent, and the page right before it (null when it is first). */
export function placeOf(docs: readonly DocSummary[], id: string): Place | null {
  const page = docs.find((doc) => doc.id === id);
  if (!page) return null;
  const siblings = childrenOf(docs, page.parentId);
  const at = siblings.findIndex((doc) => doc.id === id);
  return { parentId: page.parentId, after: at > 0 ? siblings[at - 1]!.id : null };
}

/** The list as it is after the move, numbered as the server numbers it, so the tree shows the move at once. */
export function moved(docs: readonly DocSummary[], id: string, place: Place): DocSummary[] {
  const page = docs.find((doc) => doc.id === id);
  if (!page) return [...docs];
  const siblings = childrenOf(docs, place.parentId).filter((doc) => doc.id !== id);
  const at = place.after === null ? 0 : place.after === undefined ? siblings.length : siblings.findIndex((doc) => doc.id === place.after) + 1 || siblings.length;
  const ordered = [...siblings.slice(0, at), page, ...siblings.slice(at)];
  const position = new Map(ordered.map((doc, index) => [doc.id, index]));
  return docs.map((doc) => (position.has(doc.id) ? { ...doc, parentId: place.parentId, position: position.get(doc.id)! } : doc));
}

/** A move that leaves the page where it is. */
export function sameplace(docs: readonly DocSummary[], id: string, place: Place): boolean {
  const now = placeOf(docs, id);
  if (!now || now.parentId !== place.parentId) return false;
  if (place.after === undefined) return childrenOf(docs, place.parentId).at(-1)?.id === id;
  return place.after === now.after || place.after === id;
}

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();

/**
 * The rows "Find a page" shows: each page whose title has the words, with the pages above it so it reads in its place, everything unfolded.
 * `matches` are the pages found, in the tree's order (↑ ↓ and Enter go through them).
 */
export function filtered(rows: readonly TreeRow[], docs: readonly DocSummary[], query: string): { rows: TreeRow[]; matches: string[] } {
  const needle = fold(query.trim());
  const matches = rows.filter((row) => fold(row.page.title).includes(needle)).map((row) => row.page.id);
  const shown = new Set(matches);
  for (const id of matches) for (const above of ancestorsOf(docs, id)) shown.add(above);
  return { rows: rows.filter((row) => shown.has(row.page.id)), matches };
}

/** The rows the tree shows: a page's rows are hidden while a page above it is folded. */
export function visible(rows: readonly TreeRow[], open: ReadonlySet<string>): TreeRow[] {
  const out: TreeRow[] = [];
  let hiddenBelow = Infinity;
  for (const row of rows) {
    if (row.depth > hiddenBelow) continue;
    hiddenBelow = Infinity;
    out.push(row);
    if (row.children && !open.has(row.page.id)) hiddenBelow = row.depth;
  }
  return out;
}

// What this device remembers (C-83): whether the person folded the tree, and which branches they unfolded, per space.
const FOLDED_KEY = 'flux.wiki-tree.folded';
const openKey = (projectId: string) => `flux.wiki-tree.open.${projectId}`;

export function readFolded(): boolean {
  try { return localStorage.getItem(FOLDED_KEY) === '1'; } catch { return false; }
}
export function writeFolded(folded: boolean) {
  try { if (folded) localStorage.setItem(FOLDED_KEY, '1'); else localStorage.removeItem(FOLDED_KEY); } catch { /* this visit only */ }
}
export function readOpen(projectId: string): Set<string> {
  try {
    const kept = JSON.parse(localStorage.getItem(openKey(projectId)) ?? '[]') as unknown;
    return new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : []);
  } catch { return new Set(); }
}
export function writeOpen(projectId: string, open: ReadonlySet<string>) {
  try { localStorage.setItem(openKey(projectId), JSON.stringify([...open].slice(0, 500))); } catch { /* this visit only */ }
}
