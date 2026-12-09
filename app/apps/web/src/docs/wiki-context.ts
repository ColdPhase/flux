import { createContext, useContext } from 'react';
import type { DocSummary, Project } from '@flux/contracts';
import type { Place } from './wiki-tree';

/** How the page tree is shown (C-83): the column, its 48 px rail, or the phone's "Pages" sheet. */
export type WikiTreeMode = 'column' | 'rail' | 'sheet';

/** What every view inside a space's Wiki shares (#136, #869, C-83): the space, its pages as a tree and the one Markdown import. */
export interface WikiState {
  project: Project;
  /** The space's pages, the most recently changed first (the server's order), each with its parent and place in the tree. */
  docs: DocSummary[];
  /** The page open now, if any. */
  docId: string | undefined;
  /** The branches unfolded on this device. */
  open: ReadonlySet<string>;
  setOpen(update: (current: ReadonlySet<string>) => ReadonlySet<string>): void;
  /** Moves a page in the tree at once, then on the server; the toast's Undo puts it back. */
  move(docId: string, place: Place): Promise<void>;
  treeMode: WikiTreeMode;
  /** The phone's "Pages" sheet. */
  openPages(): void;
  /** ⋯ › Move to…: the tree as a picker for this page. */
  openMove(page: { id: string; title: string }): void;
  /** Import a Markdown file: the one file chooser of the Wiki, under ⋯ (or on the empty Wiki). */
  importing: boolean;
  importError: string;
  /** The id of the refused import's message, for the controls it describes. */
  importErrorId: string;
  startImport(): void;
}

export const WikiContext = createContext<WikiState | null>(null);

export function useWiki(): WikiState {
  const wiki = useContext(WikiContext);
  if (!wiki) throw new Error('useWiki is used outside the project wiki');
  return wiki;
}
