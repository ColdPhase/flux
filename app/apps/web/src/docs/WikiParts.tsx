import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { TableControls } from '../editing/livePreview';
import { ApiError } from '../api/client';
import { useIntentKeys } from '../api/intent-keys';
import { currentLanguage, loadArea, t as say, useT, type T } from '../i18n';
import { Button, EmptyState, Icon, prefersReducedMotion, usePop, useToast, type IconName } from '../ui';
import { useShellActions } from '../app/shellContext';
import { createDoc, docUrl, fetchProjectExport } from './api';
import { DeletePageDialog, type DeletablePage } from './DeletePage';
import { saveBlob } from './markdown-file';
import { exportPage, hasPageFiles } from './pageExport';
import { UnshownFileLink } from './WikiFiles';
import { landOn } from './WikiRead';
import { holdTyping } from './typeAhead';
import { ClientChanges } from '../assistant/ClientChanges';
import { useWiki } from './wiki-context';
import { PagesIcon, pagesUnder } from './WikiTree';
import { useFitInWindow } from '../ui/pickerPlace';
import { writeNow } from '../ui/focusField';
import { useBackLayer } from '../ui/backLayer';


// The Wiki page as drawn (#869, design guide "Wiki"): the page beside the space's page tree (C-83, #1649). Above the title one
// quiet row: "Saved · just now · Jonas is here too", the faces of the people writing, Contents (≡) and ⋯; on the phone the tree
// button starts it. The title is only the title: a click edits it in place. The page's text is edited where it is read.

const isMac = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform);
const COPY_KEYS = isMac ? '⌘ C' : 'Ctrl C'; // i18n-skip: the keys' own names
// `hereToo` is read by the editor outside a component, so the area is fetched as soon as this file is loaded (see agent-runtime/copy.ts).
void loadArea(currentLanguage(), 'docs');

/** Closes a surface on a press outside it (and its button). */
function useAway(open: boolean, close: () => void, ...inside: React.RefObject<HTMLElement | null>[]) {
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!inside.some((ref) => ref.current?.contains(event.target as Node))) close(); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
    // The refs are stable; `close` is the caller's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

/** Opens a clicked reference in the app: tasks and decisions in the Details panel, the rest by route. */
export function useReferenceClicks() {
  const navigate = useNavigate();
  const { openDetails } = useShellActions();
  return (event: MouseEvent<HTMLElement>) => {
    const anchor = (event.target as HTMLElement).closest('a');
    if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const type = anchor.dataset.refType;
    const id = anchor.dataset.refId;
    if (id && (type === 'work' || type === 'decision')) {
      event.preventDefault();
      openDetails({ kind: type, id });
      return;
    }
    const href = anchor.getAttribute('href') ?? '';
    if (href.startsWith('/') && !href.startsWith('//')) {
      event.preventDefault();
      navigate(href);
    }
  };
}

/**
 * Scrolls the page so `top()` (the scroll position a heading needs) is reached, smoothly unless the person reduces
 * motion, and keeps it there while the page settles (`landOn`, which lands with `place()` when given). Returns how to
 * stop a landing still in progress.
 */
export function scrollPage(scroller: HTMLElement, top: () => number | null, place?: () => void): () => void {
  const target = top();
  if (target === null) return () => undefined;
  const landing = landOn(scroller, top, place);
  scroller.scrollTo({ top: Math.max(0, target), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  return landing;
}

export interface ContentsHeading { id: string; text: string; level: number }
/** `url`: the link of a page that was a saved source (#1508), under its text in every version. */
export interface ShownPage { title: string; body: () => string; version: number; current: boolean; url?: string | null }

export interface PageFrameProps {
  docId: string;
  title: string;
  /** "Saved · just now · Jonas is here too", or what an earlier version is. */
  meta: ReactNode;
  /** Attributes of the status line (the live editor names its state for tests and tools). */
  metaData?: Record<string, string | number | undefined>;
  faces?: ReactNode;
  headings: ContentsHeading[];
  onHeading(id: string): void;
  shown: ShownPage;
  /** Renames the page; absent on an earlier version. */
  rename?: (title: string) => Promise<void>;
  notices?: ReactNode;
  onBodyClick?: (event: MouseEvent<HTMLElement>) => void;
  /** ⋯ › Comments: the page's comment threads (C-85), where the page has them. */
  onComments?: () => void;
  children: ReactNode;
}

/** The page as drawn: the row above the title, the title, then the page itself. */
export function PageFrame({ docId, title, meta, metaData, faces, headings, onHeading, shown, rename, notices, onBodyClick, onComments, children }: PageFrameProps) {
  const t = useT('docs');
  const { project, docs, importError, importErrorId, treeMode, openPages, openMove } = useWiki();
  // Renaming, and what started it: a click on the title or ⋯ › Rename page.
  const [renaming, setRenaming] = useState<'title' | 'menu' | false>(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [deleting, setDeleting] = useState<DeletablePage | null>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const titleId = useId();
  const menuButton = useRef<HTMLButtonElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  // A rename ended with Enter or Esc gives the focus back to what started it (the title, or ⋯), once the title is drawn again.
  const focusBack = useRef<'title' | 'menu' | false>(false);
  useLayoutEffect(() => {
    if (renaming || !focusBack.current) return;
    (focusBack.current === 'title' ? titleButton : menuButton).current?.focus();
    focusBack.current = false;
  }, [renaming]);
  const base = docUrl(project.id, docId);
  const linkPath = shown.current ? base : `${base}/versions/${shown.version}`;
  return (
    <article className="wiki-page" aria-labelledby={titleId}>
      <div className="wiki-head">
        {/* The phone has no room for the tree's column: its button starts this row, in the same place on every page (C-83). */}
        {treeMode === 'sheet' ? (
          <button type="button" className="ui-icon-btn wiki-head__btn wiki-head__pages" aria-label={t('docs.tree.pages')} aria-haspopup="dialog" onClick={openPages}><PagesIcon /></button>
        ) : null}
        {/* Not a live region: "Saving…" and "Saved" are not announced at every pause (#950). The editor announces who joins. */}
        <p className="wiki-head__meta" {...metaData}>{meta}</p>
        {faces}
        <Contents headings={headings} onHeading={onHeading} />
        <PageMenu buttonRef={menuButton} docId={docId} historyTo={`${base}/history`} shown={shown} linkPath={linkPath} onComments={onComments}
          onRename={rename ? () => setRenaming('menu') : undefined} onMove={shown.current ? () => openMove({ id: docId, title }) : undefined}
          onDelete={rename ? () => setDeleting({ id: docId, title, version: shown.version, under: pagesUnder(docs, docId) }) : undefined}
          onCopyFailed={() => setCopyFailed(true)} />
      </div>
      <div className="wiki-title">
        {renaming && rename
          ? <div className="wiki-title__h"><RenameField title={title} rename={rename} done={(byKey) => { focusBack.current = byKey ? renaming : false; setRenaming(false); }} /></div>
          : (
            <>
              <h2 className="wiki-title__h" id={titleId}>
                {/* One way to switch pages is the tree (C-83): a click on the title edits it in place, as ⋯ › Rename page does. */}
                {rename ? <button ref={titleButton} type="button" className="wiki-title__edit" aria-describedby={`${titleId}-hint`} onClick={() => setRenaming('title')}>{title}</button> : title}
              </h2>
              {rename ? <span id={`${titleId}-hint`} className="ui-vh">{t('docs.page.rename')}</span> : null}
            </>
          )}
      </div>
      {/* What a local client changed on this page, with its change line and Undo (#868, LC-2). */}
      {shown.current ? <ClientChanges key={docId} projectId={project.id} kind="doc" id={docId} refreshKey={shown.version} /> : null}
      {copyFailed ? <CopyFallback path={linkPath} close={() => { setCopyFailed(false); menuButton.current?.focus(); }} /> : null}
      <DeletePageDialog page={deleting} onClose={() => setDeleting(null)}
        onDeleted={(gone) => { setDeleting(null); toast({ message: t('docs.page.deleted', { title: gone.title }), tone: 'success' }); navigate(`/projects/${project.id}/docs`); }} />
      {importError ? <p className="doc-notice" id={importErrorId} role="alert"><Icon name="alert" size={14} />{importError}</p> : null}
      {notices}
      {/* The cards and chips in the page are links: a click opens what they refer to. */}
      {/* A former saved source's link (#1508), under the title and above the text: a short text leaves the editor's room below it. */}
      {shown.url ? <p className="wiki-source"><a className="ui-link" href={shown.url} target="_blank" rel="noreferrer">{t('docs.page.source')}</a></p> : null}
      <div className="wiki-body" onClick={onBodyClick}>{children}</div>
      <UnshownFileLink docId={docId} body={shown.body()} />
    </article>
  );
}

/**
 * "New page": names the page in place, then opens it to write. The tree's "+ New page" at the bottom of its column or sheet; `primary` is the
 * empty Wiki's one primary Button (#1233, #1234). With `parentId` the page is made under that page (C-83), and `start` names it at once (the
 * tree's "+" on a row), where Esc lets it go (`onCancel`).
 */
export function NewPage({ done, primary, parentId, start = false, onCancel, label }: {
  done?: () => void; primary?: boolean; parentId?: string; start?: boolean; onCancel?: () => void; label?: string;
}) {
  const t = useT('docs');
  const { project } = useWiki();
  const [naming, setNaming] = useState(start);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const intents = useIntentKeys();
  const navigate = useNavigate();
  const fieldId = useId();
  async function create(event: FormEvent) {
    event.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    // What is typed from now on is the new page's first text, kept until its editor is there (#1171).
    const release = holdTyping();
    setBusy(true); setError('');
    const intent = JSON.stringify(['new-page', project.id, parentId ?? null, clean]);
    try {
      const doc = await createDoc(project.id, { title: clean, ...(parentId ? { parentId } : {}) }, intents.keyFor(intent));
      intents.settle(intent);
      if (!start) { setNaming(false); setTitle(''); }
      done?.();
      navigate(docUrl(project.id, doc.id), { state: { writeAt: 'start' } });
    } catch (cause) {
      release();
      setError(cause instanceof ApiError && cause.status === 403 ? t('docs.page.addReadOnly')
        : cause instanceof ApiError && cause.code === 'PARENT_NOT_FOUND' ? t('docs.newPage.parentGone')
          : t('docs.newPage.failed'));
    } finally { setBusy(false); }
  }
  const stop = () => { setNaming(false); onCancel?.(); };
  if (!naming) {
    if (primary) return <Button variant="primary" icon="plus" onClick={() => { setTitle(''); setNaming(true); }}>{t('docs.newPage.button')}</Button>;
    return (
      <Button variant="quiet" icon="plus" className="wiki-tree__new" onClick={() => { setTitle(''); setNaming(true); }}>{t('docs.newPage.button')}</Button>
    );
  }
  return (
    <form className={`wiki-newpage${primary ? '' : ' wiki-newpage--tree'}`} onSubmit={(event) => void create(event)}>
      <label className="ui-vh" htmlFor={fieldId}>{label ?? t('docs.newPage.name')}</label>
      <input id={fieldId} className="wiki-newpage__field" value={title} placeholder={t('docs.newPage.name')} maxLength={200} autoFocus={writeNow || start} autoComplete="off"
        onChange={(event) => setTitle(event.target.value)}
        onBlur={(event) => { if (start && !title.trim() && !event.currentTarget.form?.contains(event.relatedTarget as Node | null)) stop(); }}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stop(); } }} />
      <Button type="submit" variant={primary ? 'primary' : 'soft'} disabled={!title.trim()} busy={busy}>{t('docs.newPage.create')}</Button>
      {error ? <p className="wiki-menu__error" role="alert">{error}</p> : null}
    </form>
  );
}

/** The title as a field, in the title's place: Enter keeps the new name, Escape the old one. */
function RenameField({ title, rename, done }: { title: string; rename: (title: string) => Promise<void>; done: (byKey: boolean) => void }) {
  const t = useT('docs');
  const [value, setValue] = useState(title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  async function keep(byKey: boolean) {
    const clean = value.trim();
    if (busy) return;
    if (!clean || clean === title) { done(byKey); return; }
    setBusy(true); setError('');
    try { await rename(clean); done(byKey); }
    catch (cause) { setError(cause instanceof Error && cause.message ? t('docs.rename.refused', { reason: cause.message.replace(/\.$/, '') }) : t('docs.rename.failed')); } // the reason is the server's own words
    finally { setBusy(false); }
  }
  return (
    <span className="wiki-rename">
      <input ref={ref} className="wiki-rename__field" aria-label={t('docs.rename.label')} value={value} maxLength={200} disabled={busy}
        onChange={(event) => setValue(event.target.value)} onBlur={() => void keep(false)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); void keep(true); }
          else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); done(true); }
        }} />
      {error ? <span className="wiki-rename__error" role="alert">{error}</span> : null}
    </span>
  );
}

/** Contents (≡): the page's headings; choosing one scrolls to it. Always in the same place; "No headings yet" without any. */
function Contents({ headings, onHeading }: { headings: ContentsHeading[]; onHeading(id: string): void }) {
  const t = useT('docs');
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const pop = usePop(open);
  const id = useId();
  const close = useCallback((restore = true) => { setOpen(false); if (restore) button.current?.focus(); }, []);
  useBackLayer(open, () => close(false));
  useAway(open, () => close(false), surface, button);
  useFitInWindow(open, surface, button);
  useEffect(() => { if (open) (surface.current?.querySelector<HTMLElement>('[role="menuitem"]') ?? surface.current)?.focus(); }, [open]);
  const base = headings.length ? Math.min(...headings.map((heading) => heading.level)) : 1;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => menuKeys(event, surface.current, close);
  return (
    <span className="wiki-pop-anchor">
      <button ref={button} type="button" className="ui-icon-btn wiki-head__btn" aria-label={t('docs.contents.title')} data-tip={open ? undefined : t('docs.contents.title')}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => (open ? close() : setOpen(true))}>
        <ContentsIcon />
      </button>
      {pop.mounted ? (
        <div {...pop.props} ref={surface} id={id} className="wiki-menu wiki-menu--end wiki-contents" role="menu" aria-label={t('docs.contents.title')} tabIndex={-1} onKeyDown={onKeyDown}>
          {headings.length ? headings.map((heading) => (
            <button key={heading.id} type="button" role="menuitem" className="wiki-menu__row" data-level={heading.level - base}
              onClick={() => { close(); onHeading(heading.id); }}>
              <span className="wiki-menu__t">{heading.text}</span>
            </button>
          )) : <p className="wiki-menu__empty">{t('docs.contents.none')}</p>}
        </div>
      ) : null}
    </span>
  );
}

/**
 * A Wiki table's ⋯ (C-78, #1666): Add row and Add column at its end, and Edit as Markdown, which shows the table's text until the caret
 * leaves the table. It is the one control a table has; its cells are written where they are.
 */
export function TableMenu({ controls }: { controls: TableControls }) {
  const t = useT('docs');
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const pop = usePop(open);
  const id = useId();
  const close = useCallback((restore = true) => { setOpen(false); if (restore) button.current?.focus(); }, []);
  useBackLayer(open, () => close(false));
  useAway(open, () => close(false), surface, button);
  useFitInWindow(open, surface, button);
  useEffect(() => { if (open) surface.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, [open]);
  const run = (action: () => void) => () => { close(false); action(); };
  return (
    <span className="wiki-pop-anchor">
      <button ref={button} type="button" className="ui-icon-btn cm-md-table__more" aria-label={t('docs.table.actions')} data-tip={open ? undefined : t('docs.table.actions')}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => (open ? close() : setOpen(true))}>
        <Icon name="more" size={16} />
      </button>
      {pop.mounted ? (
        <div {...pop.props} ref={surface} id={id} className="wiki-menu wiki-menu--end" role="menu" aria-label={t('docs.table.actions')}
          onKeyDown={(event) => menuKeys(event, surface.current, close)}>
          <MenuRow icon="plus" label={t('docs.table.addRow')} run={run(controls.addRow)} />
          <MenuRow icon="plus" label={t('docs.table.addColumn')} run={run(controls.addColumn)} />
          <MenuRow icon="edit" label={t('docs.table.edit')} run={run(controls.writeAsMarkdown)} />
        </div>
      ) : null}
    </span>
  );
}

function ContentsIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false"><path d="M5 7h14M5 12h10M5 17h12" /></svg>;
}

/** Up and Down move through a menu's rows, Escape closes it and gives focus back. */
function menuKeys(event: KeyboardEvent<HTMLElement>, surface: HTMLElement | null, close: (restore?: boolean) => void) {
  const rows = [...(surface?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  else if (event.key === 'ArrowDown') { event.preventDefault(); rows[(at + 1) % rows.length]?.focus(); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); rows[(at - 1 + rows.length) % rows.length]?.focus(); }
  else if (event.key === 'Tab') close(false);
}

/** ⋯ Page actions: History, Comments, Copy link, Export, Import a Markdown file, and Rename page, Move to… and Delete page for the current page. */
function PageMenu({ buttonRef, docId, historyTo, shown, linkPath, onComments, onRename, onMove, onDelete, onCopyFailed }: {
  buttonRef: React.RefObject<HTMLButtonElement | null>; docId: string; historyTo: string; shown: ShownPage; linkPath: string; onComments?: () => void; onRename?: () => void; onMove?: () => void; onDelete?: () => void; onCopyFailed(): void;
}) {
  const t = useT('docs');
  const { project, importing, importErrorId, importError, startImport } = useWiki();
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const pop = usePop(open);
  const id = useId();
  const close = useCallback((restore = true) => { setOpen(false); setExporting(false); if (restore) buttonRef.current?.focus(); }, [buttonRef]);
  useBackLayer(open, () => close(false));
  useFitInWindow(open, surface, buttonRef);
  useAway(open, () => close(false), surface, buttonRef);
  useEffect(() => { if (open) surface.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, [open, exporting]);
  // A page with pictures or files goes as a .zip with them (C-85); any other page as its one .md.
  const withFiles = open && hasPageFiles(shown.body());
  const [saving, setSaving] = useState(false);
  const page = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const file = await exportPage(docId, { title: shown.title, body: shown.body(), url: shown.url ?? null, ...(shown.current ? {} : { version: shown.version }) });
      saveBlob(file.blob, file.fileName);
      close();
      toast({ message: t('docs.export.downloaded', { name: file.fileName }), tone: 'success' });
    } catch {
      close();
      toast({ message: t('docs.export.pageFailed') });
    } finally { setSaving(false); }
  };
  const pageLabel = shown.current ? (withFiles ? t('docs.export.pageZip') : t('docs.export.pageMd'))
    : (withFiles ? t('docs.export.versionZip', { version: shown.version }) : t('docs.export.versionMd', { version: shown.version }));
  async function wholeSpace() {
    if (busy) return;
    setBusy(true);
    try {
      const file = await fetchProjectExport(project.id);
      saveBlob(file.blob, file.fileName);
      close();
      toast({ message: t('docs.export.exported', { space: project.name, name: file.fileName }), tone: 'success' });
    } catch (cause) {
      close();
      toast({ message: cause instanceof ApiError && cause.status === 403 ? t('docs.export.managersOnly') : t('docs.export.spaceFailed') });
    } finally { setBusy(false); }
  }
  async function copy() {
    close();
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${linkPath}`);
      toast({ message: t('docs.menu.copied'), tone: 'success' });
    } catch { onCopyFailed(); }
  }
  return (
    <span className="wiki-pop-anchor">
      <button ref={buttonRef} type="button" className="ui-icon-btn wiki-head__btn" aria-label={t('docs.menu.actions')} data-tip={open ? undefined : t('docs.menu.actions')}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => (open ? close() : setOpen(true))}>
        <Icon name="more" size={16} />
      </button>
      {pop.mounted ? (
        <div {...pop.props} ref={surface} id={id} className="wiki-menu wiki-menu--end wiki-actions" role="menu" aria-label={t('docs.menu.actions')}
          onKeyDown={(event) => menuKeys(event, surface.current, close)}>
          {exporting ? <>
            <MenuRow label={saving ? t('docs.export.downloading') : pageLabel} run={() => void page()} busy={saving} />
            <MenuRow label={busy ? t('docs.export.exporting') : t('docs.export.space')} run={() => void wholeSpace()} busy={busy} />
          </> : <>
            <MenuRow icon="clock" label={t('docs.menu.history')} run={() => { close(false); navigate(historyTo); }} />
            {onComments ? <MenuRow icon="comment" label={t('docs.menu.comments')} run={() => { close(false); onComments(); }} /> : null}
            <MenuRow icon="link" label={t('docs.menu.copyLink')} run={() => void copy()} />
            {/* People who manage the space can also take the whole space; everyone else gets this page at once. */}
            <MenuRow icon="download" label={t('docs.menu.export')} run={() => (project.access === 'manager' ? setExporting(true) : void page())} more={project.access === 'manager'} busy={saving} />
            <MenuRow icon="doc" label={importing ? t('docs.menu.importing') : t('docs.menu.import')} run={() => { close(); startImport(); }} busy={importing}
              describedBy={importError ? importErrorId : undefined} />
            {onRename ? <MenuRow icon="edit" label={t('docs.page.rename')} run={() => { close(false); onRename(); }} /> : null}
            {/* The tree's other way to move a page, on the phone too (C-83). */}
            {onMove ? <MenuRow icon="list" label={t('docs.menu.moveTo')} run={() => { close(); onMove(); }} /> : null}
            {/* The menu closes onto its button first, so the dialog gives focus back to it. A line sets the destructive row apart, as every menu does. */}
            {onDelete ? <><div className="wiki-menu__sep" role="separator" /><MenuRow icon="trash" label={t('docs.delete.title')} run={() => { close(); onDelete(); }} /></> : null}
          </>}
        </div>
      ) : null}
    </span>
  );
}

function MenuRow({ label, run, busy, more, describedBy, icon }: { label: string; run(): void; busy?: boolean; more?: boolean; describedBy?: string; icon?: IconName }) {
  // A menu's rows lead with their icon, as the "…" menus' do (founder direction 2026-11-17 visual review).
  return (
    <button type="button" role="menuitem" className={`wiki-menu__row${icon ? ' wiki-menu__row--icon' : ''}`} onClick={run} aria-busy={busy || undefined} aria-haspopup={more ? 'menu' : undefined}
      aria-describedby={describedBy}>{icon ? <Icon name={icon} size={15} /> : null}<span className="wiki-menu__t">{label}</span>{more ? <Icon name="chevron-right" size={14} /> : null}</button>
  );
}

/** The browser refused the clipboard: the exact link, selected, to copy by hand. */
function CopyFallback({ path, close }: { path: string; close(): void }) {
  const t = useT('docs');
  const ref = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  return (
    <div className="doc-notice wiki-copy" role="group" aria-label={t('docs.copy.label')}>
      <label className="ui-vh" htmlFor={fieldId}>{t('docs.copy.label')}</label>
      <input id={fieldId} ref={ref} className="ui-input wiki-copy__field" readOnly value={`${window.location.origin}${path}`}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } }} />
      <span role="status">{t('docs.copy.blocked', { keys: COPY_KEYS })}</span>
      <button type="button" className="ui-btn ui-btn--quiet" onClick={close}>{t('docs.copy.done')}</button>
    </div>
  );
}

/** The people writing on the page with you, as faces (the shape that marks their caret, then initials). */
export function Faces({ people }: { people: { id: string; name: string }[] }) {
  const t = useT('docs');
  if (!people.length) return null;
  return (
    <span className="wiki-head__faces" aria-label={t('docs.faces.writing', { names: people.map((person) => person.name).join(', ') })} role="img">
      {people.slice(0, 3).map((person) => <span key={person.id} className="wiki-face" aria-hidden="true">{initialsOf(person.name)}</span>)}
    </span>
  );
}
function initialsOf(name: string) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts.at(-1)![0] ?? '' : '')).toUpperCase();
}

/** "Jonas is here too", "Jonas and Maja are here too", "Jonas and 2 others are here too". */
export function hereToo(people: { name: string }[], t: T = say): string {
  const first = (name: string) => name.trim().split(/\s+/)[0] ?? name;
  if (!people.length) return '';
  if (people.length === 1) return t('docs.here.one', { first: first(people[0]!.name) });
  if (people.length === 2) return t('docs.here.two', { first: first(people[0]!.name), second: first(people[1]!.name) });
  return t('docs.here.many', { first: first(people[0]!.name), count: people.length - 1 });
}

/** The wiki of a space with no pages yet: start one, or import a Markdown file. */
export function NoPages() {
  const t = useT('docs');
  const { project, importing, importError, importErrorId, startImport } = useWiki();
  return (
    <div className="wiki-page wiki-empty">
      {/* The one empty state of the app (founder direction 2026-11-17 visual review): its icon, title, line and the two actions. */}
      <EmptyState icon="book" title={t('docs.empty.title')} action={<div className="wiki-empty__acts">
        <NewPage primary />
        <Button variant="outline" onClick={startImport} busy={importing} aria-describedby={importError ? importErrorId : undefined}>{t('docs.menu.import')}</Button>
      </div>}>{t('docs.empty.body', { space: project.name })}</EmptyState>
      {importError ? <p className="doc-notice" id={importErrorId} role="alert"><Icon name="alert" size={14} />{importError}</p> : null}
    </div>
  );
}

/** Time words that stay true while the page stays open. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), every); return () => window.clearInterval(timer); }, [every]);
  return now;
}
