import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type RefObject } from 'react';
import { Outlet, redirect, useLoaderData, useNavigate, useParams, type LoaderFunctionArgs, type ShouldRevalidateFunctionArgs } from 'react-router';
import { DOC_LIMITS, type DocSummary, type Project } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useIntentKeys } from '../api/intent-keys';
import { useStreamEvents } from '../api/stream';
import { useShellData } from '../app/data';
import { useShellActions } from '../app/shellContext';
import { formatNumber, useT, type T } from '../i18n';
import { MEDIA, useMediaQuery, useToast } from '../ui';
import { isTyping } from '../ui/keys';
import { getProject } from '../project/api';
import { createDoc, docUrl, listProjectDocs, moveDoc } from './api';
import { readMarkdownFile, type ImportProblem } from './markdown-file';
import { WikiContext, type WikiState, type WikiTreeMode } from './wiki-context';
import { ancestorsOf, moved, placeOf, readFolded, readOpen, sameplace, writeFolded, writeOpen, type Place } from './wiki-tree';
import { MovePageDialog, PagesSheet, TreeColumn } from './WikiTree';
import './docs.css';

// A space's Wiki as drawn (#869, C-83 #1649): the sidebar, the space's page tree and the page. The tree is the one way to switch
// pages; the page is edited where it is read.

/** The tree's column, its hairline included, and its rail. */
const TREE_W = 240;
const RAIL_W = 48;
/** The page's column at its narrowest: 420 px of text and its two 40 px sides (C-83: the text never goes below 420 px). */
const PAGE_MIN = 500;

/**
 * What folds first (C-83, design guide "Wiki"): the tree folds to its rail when the page would have less than PAGE_MIN beside it, then the
 * sidebar folds to its rail; at 1000 px and under the tree is always the rail, and on the phone it is the "Pages" sheet. The panel never folds.
 * The room is measured as the sidebar, the tree and the page share it (the Wiki's width plus the sidebar's), so a fold the rules make does not
 * change the next answer; a fold the person chose is theirs and is counted as it is.
 */
function useTreeFolding(layout: RefObject<HTMLDivElement | null>) {
  const phone = useMediaQuery(MEDIA.phone);
  const narrow = useMediaQuery(MEDIA.panelOverlay);
  const { crowdSidebar, sidebarRailed } = useShellActions();
  const [folded, setFoldedNow] = useState(readFolded);
  const [fits, setFits] = useState(true);
  const [floating, setFloating] = useState(false);
  // The column and its rail are two elements: a fold made from the keyboard, with the focus in the tree, hands the focus to the new button.
  const keepFocus = useRef(false);
  const setFolded = useCallback((next: boolean) => {
    keepFocus.current = !!document.activeElement?.closest('nav.wiki-tree');
    writeFolded(next);
    setFoldedNow(next);
  }, []);
  useLayoutEffect(() => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    document.querySelector<HTMLElement>('nav.wiki-tree .wiki-tree__btn')?.focus();
  }, [folded]);
  useLayoutEffect(() => {
    const host = layout.current;
    if (!host || phone || narrow) { crowdSidebar(false); return undefined; }
    const measure = () => {
      const root = getComputedStyle(document.documentElement);
      const sidebar = parseFloat(root.getPropertyValue(sidebarRailed ? '--rail-w' : '--side-w')) || (sidebarRailed ? 64 : 248);
      const room = host.getBoundingClientRect().width + (document.querySelector('.app__side')?.getBoundingClientRect().width ?? 0);
      setFits(room - sidebar - TREE_W >= PAGE_MIN);
      crowdSidebar(!sidebarRailed && room - sidebar - RAIL_W < PAGE_MIN);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [layout, phone, narrow, sidebarRailed, crowdSidebar]);
  useEffect(() => () => crowdSidebar(false), [crowdSidebar]);
  const mode: WikiTreeMode = phone ? 'sheet' : folded || !fits || narrow ? 'rail' : 'column';
  const ruled = mode === 'rail' && (narrow || !fits);
  if (floating && mode !== 'rail') setFloating(false);
  return { mode, ruled, floating, setFloating, setFolded };
}

interface WikiData { project: Project; docs: DocSummary[] }

const pageKey = (projectId: string) => `flux.project-wiki.${projectId}`;

function readKey(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function writeKey(key: string, value: string) {
  try { sessionStorage.setItem(key, value); } catch { /* private mode */ }
}

export async function wikiLoader({ params, request }: LoaderFunctionArgs): Promise<WikiData> {
  const [project, docs] = await Promise.all([getProject(params.projectId!, request.signal), listProjectDocs(params.projectId!, request.signal)]);
  // The Wiki tab opens a page: the one last open here in this tab, else the latest change.
  if (docs.length && new URL(request.url).pathname.replace(/\/+$/, '') === `/projects/${params.projectId}/docs`) {
    const remembered = readKey(pageKey(project.id));
    throw redirect(docUrl(project.id, (docs.find((doc) => doc.id === remembered) ?? docs[0]!).id));
  }
  return { project, docs };
}

/** The list follows a move to another page (a new or imported one), not a comparison change in History. */
export function wikiShouldRevalidate({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  if (currentUrl.pathname !== nextUrl.pathname) return true;
  if (currentUrl.search !== nextUrl.search) return false;
  return defaultShouldRevalidate;
}

const SIZE_ONE_DECIMAL = { minimumFractionDigits: 1, maximumFractionDigits: 1 } as const;
const SIZE_WHOLE = { useGrouping: false } as const;
/** "1.5 MB" or "12 KB": the size a refused file is told in. */
const sizeLabel = (t: T, bytes: number) => (bytes >= 1_000_000
  ? t('docs.import.megabytes', { size: formatNumber(bytes / 1_000_000, SIZE_ONE_DECIMAL) }) : t('docs.import.kilobytes', { size: formatNumber(Math.ceil(bytes / 1000), SIZE_WHOLE) }));

/** Why a chosen file cannot become a page, in words. */
function importProblem(t: T, problem: ImportProblem): string {
  const name = problem.name || t('docs.import.theFile');
  switch (problem.code) {
    case 'notMarkdown': return t('docs.import.notMarkdown', { name });
    case 'empty': return t('docs.import.empty', { name });
    case 'notText': return t('docs.import.notText', { name });
    case 'tooLarge': return t('docs.import.tooLarge', { name, size: sizeLabel(t, problem.bytes), limit: DOC_LIMITS.body });
    case 'tooLong': return t('docs.import.tooLong', { name, characters: problem.characters, limit: DOC_LIMITS.body });
  }
}

export function WikiLayout() {
  const t = useT('docs');
  const { project, docs: loaded } = useLoaderData() as WikiData;
  const { docId } = useParams();
  const userId = useShellData().me.user.id;
  // The list as read with the route, then as the space changes: a page added, renamed, moved or deleted by anyone (C-83 live).
  const [docs, setDocs] = useState(loaded);
  const [seen, setSeen] = useState(loaded);
  if (seen !== loaded) { setSeen(loaded); setDocs(loaded); }
  const docsNow = useRef(docs);
  useLayoutEffect(() => { docsNow.current = docs; });
  const reading = useRef<AbortController | null>(null);
  // While this tab's own move is on its way, no list is read: one read before it lands would put the page back for a moment. The move reads
  // the list again when it ends, so what others changed meanwhile still comes.
  const movesNow = useRef(0);
  const refresh = useCallback(() => {
    reading.current?.abort();
    if (movesNow.current) return;
    const controller = new AbortController();
    reading.current = controller;
    listProjectDocs(project.id, controller.signal).then((items) => { if (!controller.signal.aborted) setDocs(items); }, () => undefined);
  }, [project.id]);
  useEffect(() => () => reading.current?.abort(), []);
  const soon = useRef(0);
  const refreshSoon = useCallback(() => { window.clearTimeout(soon.current); soon.current = window.setTimeout(refresh, 250); }, [refresh]);
  useEffect(() => () => window.clearTimeout(soon.current), []);
  // The event names the space only (ids, never titles): the list is read again, after the client has let its kept copy go.
  useStreamEvents(userId, (event) => { if (event.objectId === project.id && /^project\.doc_/.test(event.kind)) refreshSoon(); }, refreshSoon);

  // The branches unfolded on this device, per space.
  const [open, setOpenNow] = useState<ReadonlySet<string>>(() => readOpen(project.id));
  const [openFor, setOpenFor] = useState(project.id);
  if (openFor !== project.id) { setOpenFor(project.id); setOpenNow(readOpen(project.id)); }
  const setOpen = useCallback((update: (current: ReadonlySet<string>) => ReadonlySet<string>) => setOpenNow((current) => {
    const next = update(current);
    writeOpen(project.id, next);
    return next;
  }), [project.id]);

  const layout = useRef<HTMLDivElement>(null);
  const folding = useTreeFolding(layout);
  const [pagesOpen, setPagesOpen] = useState(false);
  if (pagesOpen && folding.mode !== 'sheet') setPagesOpen(false);
  const [moving, setMoving] = useState<{ id: string; title: string } | null>(null);
  const openPages = useCallback(() => setPagesOpen(true), []);
  // "]" folds and unfolds the tree, beside the sidebar's "[" (C-83); where the rules folded it, it opens the tree over the page.
  const { mode, ruled, setFloating, setFolded } = folding;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== ']' || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || isTyping(event.target)) return;
      if (document.getElementById('root')?.hasAttribute('data-modal') || document.querySelector('[role="menu"]:not([inert])')) return;
      if (!docsNow.current.length) return;
      event.preventDefault();
      if (mode === 'sheet') setPagesOpen((now) => !now);
      else if (mode === 'column') setFolded(true);
      else if (ruled) setFloating((now) => !now);
      else setFolded(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mode, ruled, setFloating, setFolded]);

  useEffect(() => { if (docId) writeKey(pageKey(project.id), docId); }, [project.id, docId]);
  const navigate = useNavigate();
  const toast = useToast();
  const intents = useIntentKeys();

  /**
   * A move shows at once and is then made on the server (no text, no version: C-83). The toast says where the page went and its Undo puts it
   * back where it was; a refused move puts the tree back as the server has it.
   */
  const move = useCallback(async function place(id: string, to: Place, undoing = false): Promise<void> {
    const before = docsNow.current;
    const page = before.find((doc) => doc.id === id);
    if (!page || sameplace(before, id, to)) return;
    const from = placeOf(before, id)!;
    const after = moved(before, id, to);
    docsNow.current = after;
    setDocs(after);
    // The page shows where it went: the pages above its new place unfold.
    if (to.parentId) {
      const above = [to.parentId, ...ancestorsOf(after, to.parentId)];
      setOpen((current) => (above.every((parent) => current.has(parent)) ? current : new Set([...current, ...above])));
    }
    movesNow.current += 1;
    reading.current?.abort();
    try {
      await moveDoc(id, { parentId: to.parentId, ...(to.after === undefined ? {} : { after: to.after }) }, crypto.randomUUID());
    } catch (cause) {
      movesNow.current -= 1;
      refresh();
      toast({ message: cause instanceof ApiError && cause.code === 'PAGE_UNDER_ITSELF' ? t('docs.moveError.itself')
        : cause instanceof ApiError && cause.status === 403 ? t('docs.moveError.readOnly')
          : cause instanceof ApiError && cause.status === 404 ? t('docs.moveError.gone')
            : t('docs.moveError.failed', { title: page.title }) });
      return;
    }
    movesNow.current -= 1;
    refreshSoon();
    if (undoing) return;
    const parent = to.parentId ? before.find((doc) => doc.id === to.parentId)?.title : null;
    const message = to.parentId === from.parentId ? t('docs.moved.here', { title: page.title }) : parent ? t('docs.moved.under', { title: page.title, parent }) : t('docs.moved.top', { title: page.title });
    toast({ message, tone: 'success', action: { label: t('docs.moved.undo'), onClick: () => void place(id, from, true) } });
  }, [refresh, refreshSoon, setOpen, toast, t]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  // A refused import is about that attempt: opening another page clears it.
  const [errorFor, setErrorFor] = useState(docId ?? null);
  if (errorFor !== (docId ?? null)) { setErrorFor(docId ?? null); if (importError) setImportError(''); }
  const fileRef = useRef<HTMLInputElement>(null);
  const importErrorId = useId();

  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || importing) return;
    setImportError('');
    setImporting(true);
    try {
      const read = await readMarkdownFile(file);
      if (!read.ok) { setImportError(importProblem(t, read.problem)); return; }
      // The same file chosen again after a lost answer reuses its key (#178): one page, never two.
      const intent = JSON.stringify(['import', project.id, file.name, read.title, read.body]);
      const doc = await createDoc(project.id, { title: read.title, body: read.body, cause: { kind: 'import', fileName: file.name.slice(0, DOC_LIMITS.fileName) } }, intents.keyFor(intent));
      intents.settle(intent);
      toast({ message: t('docs.import.done', { title: doc.title }), tone: 'success' });
      navigate(docUrl(project.id, doc.id));
    } catch (cause) {
      setImportError(cause instanceof ApiError && cause.status === 403 ? t('docs.page.addReadOnly')
        : cause instanceof ApiError ? t('docs.import.refused', { name: file.name, reason: cause.message.replace(/\.$/, '') }) // the server's own words
          : t('docs.import.failed', { name: file.name }));
    } finally { setImporting(false); }
  }
  const startImport = useCallback(() => { if (!importing) fileRef.current?.click(); }, [importing]);

  const value = useMemo<WikiState>(() => ({ project, docs, docId, open, setOpen, move, treeMode: mode, openPages, openMove: setMoving,
    importing, importError, importErrorId, startImport }),
  [project, docs, docId, open, setOpen, move, mode, openPages, importing, importError, importErrorId, startImport]);
  return (
    <WikiContext.Provider value={value}>
      <div className="wiki-layout" ref={layout}>
        {/* A space without pages has only its empty page, with New page and Import (the tree would be a second "New page"). */}
        {docs.length && mode !== 'sheet' ? <TreeColumn mode={mode} ruled={ruled} floating={folding.floating} setFloating={setFloating} setFolded={setFolded} /> : null}
        <div className="wiki-frame">
          <div className="wiki-main pane-scroll"><Outlet /></div>
          <input ref={fileRef} type="file" accept=".md,.markdown,text/markdown,text/x-markdown" hidden tabIndex={-1}
            onChange={(event) => void importFile(event)} />
        </div>
        {mode === 'sheet' ? <PagesSheet open={pagesOpen} onClose={() => setPagesOpen(false)} /> : null}
        <MovePageDialog page={moving} onClose={() => setMoving(null)} />
      </div>
    </WikiContext.Provider>
  );
}
