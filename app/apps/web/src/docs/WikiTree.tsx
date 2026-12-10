import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { DocSummary } from '@flux/contracts';
import { useT } from '../i18n';
import { Button, Icon, IconButton, MEDIA, Overlay, SearchField, useMediaQuery } from '../ui';
import { useBackLayer } from '../ui/backLayer';
import { docUrl } from './api';
import { ancestorsOf, childrenOf, filtered, ownPages, treeRows, visible, type Place, type TreeRow } from './wiki-tree';
import { useWiki } from './wiki-context';
import { NewPage } from './WikiParts';
import './wiki-tree.css';

// The Wiki's page tree (C-83, #1649; design guide "Wiki"): a 240 px column beside the page on the computer, folded to a 48 px rail, opened
// over the page when there is no room for it, and the "Pages" sheet on the phone. One tree, one way to switch pages.

/** The tree button's glyph: a trunk with two branches. */
export function PagesIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M2.5 3.5h11M4.5 3.5v9M4.5 8H7M4.5 12.5H7M9.5 8h4M9.5 12.5h4" />
    </svg>
  );
}

/** Where a dragged page would land on a row: right before it, under it, or right after it. */
type Zone = 'before' | 'onto' | 'after';

interface PageTreeProps {
  /** The phone's sheet: 44 px rows, "+" only on the current page's row, no dragging. */
  touch?: boolean;
  query: string;
  /** The match ↑ ↓ point at while finding, and Enter opens. */
  active: string | null;
  onChosen(docId: string): void;
  /** A page named under another was made (and is being opened). */
  onCreated?(): void;
  label: string;
}

/**
 * The ARIA tree of a space's pages: levels, expanded states and the current page. ↑ ↓ move, ← → fold and unfold, Enter opens. A row's "+"
 * names a new page under it in place; on the computer a row is dragged onto another (under it) or between two (beside them).
 */
function PageTree({ touch = false, query, active, onChosen, onCreated, label }: PageTreeProps) {
  const t = useT('docs');
  const { project, docs, docId, open, setOpen, move } = useWiki();
  const all = useMemo(() => treeRows(docs), [docs]);
  const finding = query.trim() !== '';
  const rows = useMemo(() => (finding ? filtered(all, docs, query).rows : visible(all, open)), [all, docs, query, finding, open]);
  const [focused, setFocused] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: string; zone: Zone } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const tabStop = rows.some((row) => row.page.id === focused) ? focused : rows.some((row) => row.page.id === docId) ? docId : rows[0]?.page.id ?? null;
  const own = useMemo(() => (dragging ? ownPages(docs, dragging) : null), [docs, dragging]);
  // Each row's place among the rows of its parent, for the screen reader's "2 of 5".
  const places = useMemo(() => {
    const out = new Map<string, { at: number; of: number }>();
    const groups = new Map<string | null, string[]>();
    for (const row of rows) groups.set(row.page.parentId, [...(groups.get(row.page.parentId) ?? []), row.page.id]);
    for (const ids of groups.values()) ids.forEach((id, index) => out.set(id, { at: index + 1, of: ids.length }));
    return out;
  }, [rows]);
  // A page named under `adding` is named in a row after that page's last shown page.
  const namingAfter = useMemo(() => {
    if (!adding) return null;
    const start = rows.findIndex((row) => row.page.id === adding);
    if (start < 0) return null;
    let end = start;
    while (end + 1 < rows.length && rows[end + 1]!.depth > rows[start]!.depth) end++;
    return { id: rows[end]!.page.id, depth: rows[start]!.depth + 1, title: rows[start]!.page.title };
  }, [adding, rows]);

  // The current page is in view, its parents unfolded (once per page opened, so a branch the person folds stays folded).
  // Both run before the first paint, so the tree never shows a frame with the page's parents folded or the page out of view.
  const shownFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!docId || shownFor.current === docId || !docs.some((doc) => doc.id === docId)) return;
    shownFor.current = docId;
    const above = ancestorsOf(docs, docId);
    if (above.some((id) => !open.has(id))) setOpen((current) => new Set([...current, ...above]));
  }, [docId, docs, open, setOpen]);
  useLayoutEffect(() => {
    if (!docId) return;
    const row = list.current?.querySelector<HTMLElement>(`[data-page="${CSS.escape(docId)}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [docId, rows.length]);
  // The match being pointed at while finding stays in view.
  useEffect(() => {
    if (active) list.current?.querySelector<HTMLElement>(`[data-page="${CSS.escape(active)}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const toggle = useCallback((id: string, unfold?: boolean) => setOpen((current) => {
    const next = new Set(current);
    if (unfold ?? !next.has(id)) next.add(id); else next.delete(id);
    return next;
  }), [setOpen]);
  const focusRow = (id: string | undefined) => {
    if (!id) return;
    setFocused(id);
    list.current?.querySelector<HTMLElement>(`[data-page="${CSS.escape(id)}"]`)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, row: TreeRow) => {
    if (event.target !== event.currentTarget) return;
    const at = rows.findIndex((item) => item.page.id === row.page.id);
    const expanded = finding || open.has(row.page.id);
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); focusRow(rows[at + 1]?.page.id); break;
      case 'ArrowUp': event.preventDefault(); focusRow(rows[at - 1]?.page.id); break;
      case 'Home': event.preventDefault(); focusRow(rows[0]?.page.id); break;
      case 'End': event.preventDefault(); focusRow(rows.at(-1)?.page.id); break;
      case 'ArrowRight':
        event.preventDefault();
        if (!row.children) break;
        if (!expanded) toggle(row.page.id, true); else focusRow(rows[at + 1]?.page.id);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        if (row.children && expanded && !finding) toggle(row.page.id, false);
        else focusRow(row.page.parentId ?? undefined);
        break;
      case 'Enter': case ' ': event.preventDefault(); onChosen(row.page.id); break;
      // The row's "+" for the keyboard, which cannot reach a button that shows on hover: name a new page under this one.
      case '+': if (!touch || row.page.id === docId) { event.preventDefault(); toggle(row.page.id, true); setAdding(row.page.id); } break;
      default:
    }
  };

  // Dragging (the computer): a row's top and bottom quarters put the page beside it, the rest under it. Its own pages take nothing.
  const zoneOf = (event: DragEvent<HTMLElement>): Zone => {
    const box = event.currentTarget.getBoundingClientRect();
    const y = (event.clientY - box.top) / Math.max(1, box.height);
    return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'onto';
  };
  const placeFor = (row: TreeRow, zone: Zone): Place => {
    if (zone === 'onto') return { parentId: row.page.id };
    // Below an unfolded page with pages under it is its first page, where the line is drawn.
    if (zone === 'after' && row.children && open.has(row.page.id)) return { parentId: row.page.id, after: null };
    if (zone === 'after') return { parentId: row.page.parentId, after: row.page.id };
    const siblings = childrenOf(docs, row.page.parentId).filter((doc) => doc.id !== dragging);
    const at = siblings.findIndex((doc) => doc.id === row.page.id);
    return { parentId: row.page.parentId, after: at > 0 ? siblings[at - 1]!.id : null };
  };
  const canDrop = (row: TreeRow, zone: Zone) => !!dragging && (zone === 'onto' ? !own!.has(row.page.id) : !own!.has(row.page.parentId ?? '') && row.page.id !== dragging);
  const endDrag = () => { setDragging(null); setTarget(null); };

  return (
    <ul ref={list} role="tree" aria-label={label} className={`wiki-tree__list${touch ? ' wiki-tree__list--touch' : ''}`} onDragLeave={(event) => {
      if (!list.current?.contains(event.relatedTarget as Node | null)) setTarget(null);
    }}>
      {rows.map((row) => {
        const { page } = row;
        const current = page.id === docId;
        const expanded = row.children ? finding || open.has(page.id) : undefined;
        const zone = target?.id === page.id ? target.zone : null;
        const addable = !touch || current;
        const place = places.get(page.id);
        return (
          <Fragment key={page.id}>
          <li data-page={page.id} role="treeitem" aria-label={page.title} aria-level={row.depth + 1} aria-expanded={expanded}
            aria-setsize={place?.of} aria-posinset={place?.at}
            aria-selected={current} aria-current={current ? 'page' : undefined} tabIndex={page.id === tabStop ? 0 : -1}
            className={['wiki-tree__row', active === page.id ? 'is-active' : '', dragging === page.id ? 'is-dragged' : '', zone ? `is-drop-${zone}` : ''].filter(Boolean).join(' ')}
            style={{ '--depth': row.depth } as React.CSSProperties}
            draggable={!touch && !finding}
            onFocus={(event) => { if (event.target === event.currentTarget) setFocused(page.id); }}
            onKeyDown={(event) => onKeyDown(event, row)}
            onClick={(event: MouseEvent<HTMLLIElement>) => {
              if ((event.target as HTMLElement).closest('button, a')) return;
              onChosen(page.id);
            }}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move';
              // Not text/plain: a row let go over the page's text would be typed into it by the editor (Firefox needs some data to start a drag).
              event.dataTransfer.setData('application/x-flux-wiki-page', page.id);
              setDragging(page.id);
            }}
            onDragEnd={endDrag}
            onDragOver={(event) => {
              if (!dragging) return;
              const where = zoneOf(event);
              if (!canDrop(row, where)) { if (target) setTarget(null); return; }
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              if (target?.id !== page.id || target.zone !== where) setTarget({ id: page.id, zone: where });
            }}
            onDrop={(event) => {
              event.preventDefault();
              const id = dragging;
              const where = zoneOf(event);
              endDrag();
              if (!id || !canDrop(row, where)) return;
              void move(id, placeFor(row, where));
            }}>
            {row.children ? (
              <button type="button" className="wiki-tree__tw" tabIndex={-1} aria-hidden="true" onClick={() => !finding && toggle(page.id)}>
                <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
              </button>
            ) : <span className="wiki-tree__tw" aria-hidden="true" />}
            {/* The title is a link for a new tab or window; the row itself opens the page. */}
            <Link className="wiki-tree__t" to={docUrl(project.id, page.id)} tabIndex={-1} title={page.title} draggable={false}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onChosen(page.id);
              }}>{page.title}</Link>
            {addable ? (
              <IconButton icon="plus" size={14} label={t('docs.tree.newUnder', { title: page.title })} className="wiki-tree__add" tabIndex={-1} data-tip={touch ? undefined : t('docs.tree.newUnder', { title: page.title })}
                onClick={() => { toggle(page.id, true); setAdding(page.id); }} />
            ) : null}
          </li>
          {namingAfter?.id === page.id && adding ? (
            // The new page is named in place, after its parent's pages (C-83); Esc lets it go.
            <li role="none" className="wiki-tree__naming" style={{ '--depth': namingAfter.depth } as React.CSSProperties}>
              <NewPage parentId={adding} label={t('docs.tree.nameUnder', { title: namingAfter.title })} start
                onCancel={() => { const parent = adding; setAdding(null); focusRow(parent); }} done={() => { setAdding(null); onCreated?.(); }} />
            </li>
          ) : null}
          </Fragment>
        );
      })}
      {finding && !rows.length ? <li role="none" className="wiki-tree__empty">{t('docs.tree.noMatch', { query: query.trim() })}</li> : null}
    </ul>
  );
}

/** "Find a page": filters the tree as you type; ↑ ↓ point at a match and Enter opens it (↓ with nothing typed goes into the tree). */
function useFind(onChosen: (docId: string) => void) {
  const { docs } = useWiki();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string | null>(null);
  const matches = useMemo(() => (query.trim() ? filtered(treeRows(docs), docs, query).matches : []), [docs, query]);
  const pointed = active && matches.includes(active) ? active : matches[0] ?? null;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>, tree: HTMLElement | null) => {
    if (event.key === 'Enter' && pointed) { event.preventDefault(); onChosen(pointed); setQuery(''); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (!matches.length) {
      if (event.key === 'ArrowDown') tree?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus();
      return;
    }
    const at = pointed ? matches.indexOf(pointed) : -1;
    setActive(matches[(at + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length]!);
  };
  return { query, setQuery: (value: string) => { setQuery(value); setActive(null); }, active: query.trim() ? pointed : null, onKeyDown };
}

/** The column's own content: the tree button and Find a page, the tree, and "+ New page" pinned at the bottom. */
function TreeBody({ onChosen, onCreated, toggle, toggleLabel, expanded }: { onChosen(docId: string): void; onCreated?(): void; toggle(): void; toggleLabel: string; expanded: boolean }) {
  const t = useT('docs');
  const { project } = useWiki();
  const find = useFind(onChosen);
  const body = useRef<HTMLDivElement>(null);
  return (
    <>
      <div className="wiki-tree__top">
        <TreeButton onClick={toggle} label={toggleLabel} expanded={expanded} />
        <SearchField className="wiki-find wiki-tree__find" iconSize={14} placeholder={t('docs.tree.find')} aria-label={t('docs.tree.find')} autoComplete="off"
          value={find.query} onValue={find.setQuery} onKeyDown={(event) => find.onKeyDown(event, body.current)} />
      </div>
      <div className="wiki-tree__scroll" ref={body}>
        <PageTree query={find.query} active={find.active} onChosen={(id) => { find.setQuery(''); onChosen(id); }} onCreated={onCreated} label={t('docs.tree.pagesIn', { space: project.name })} />
      </div>
      <div className="wiki-tree__foot"><NewPage done={onCreated} /></div>
    </>
  );
}

function TreeButton({ onClick, label, expanded, controls }: { onClick(): void; label: string; expanded: boolean; controls?: string }) {
  return (
    <button type="button" className="ui-icon-btn wiki-tree__btn" aria-label={label} data-tip={label} data-tip-align="start" aria-keyshortcuts="]"
      aria-expanded={expanded} aria-controls={controls} onClick={onClick}>
      <PagesIcon />
    </button>
  );
}

export type TreeMode = 'column' | 'rail' | 'sheet';

/**
 * The tree on the computer and the tablet: the column, or its rail. The rail's button unfolds the column when there is room for it and the
 * person folded it; when the folding rules fold it (no room, or 1000 px and under) the button opens the tree over the page, which closes once
 * a page is chosen, with Esc or a press outside it.
 */
export function TreeColumn({ mode, ruled, floating, setFloating, setFolded }: {
  mode: Exclude<TreeMode, 'sheet'>; ruled: boolean; floating: boolean; setFloating(open: boolean): void; setFolded(folded: boolean): void;
}) {
  const t = useT('docs');
  const { project } = useWiki();
  const navigate = useNavigate();
  const float = useRef<HTMLElement>(null);
  const railButton = useRef<HTMLDivElement>(null);
  const floatId = useId();
  const choose = (docId: string) => { setFloating(false); navigate(docUrl(project.id, docId)); };
  useBackLayer(floating, () => setFloating(false));
  useEffect(() => {
    if (!floating) return;
    const away = (event: PointerEvent) => {
      if (!float.current?.contains(event.target as Node) && !railButton.current?.contains(event.target as Node)) setFloating(false);
    };
    const esc = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setFloating(false);
      railButton.current?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    float.current?.querySelector<HTMLElement>('.wiki-tree__find input')?.focus({ preventScroll: true });
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [floating, setFloating]);
  if (mode === 'column') {
    return (
      <nav className="wiki-tree" aria-label={t('docs.tree.pages')}>
        <TreeBody onChosen={choose} toggle={() => setFolded(true)} toggleLabel={t('docs.tree.fold')} expanded />
      </nav>
    );
  }
  return (
    <>
      <nav className="wiki-tree wiki-tree--rail" aria-label={t('docs.tree.pages')}>
        <div ref={railButton}>
          <TreeButton label={floating ? t('docs.tree.close') : t('docs.tree.show')} expanded={floating} controls={floating ? floatId : undefined}
            onClick={() => (ruled ? setFloating(!floating) : setFolded(false))} />
        </div>
      </nav>
      {floating ? (
        // A non-modal dialog over the page: it takes Esc before the panel beside it does.
        <aside ref={float} id={floatId} className="wiki-tree wiki-tree--float" role="dialog" aria-label={t('docs.tree.pages')}>
          <TreeBody onChosen={choose} onCreated={() => setFloating(false)} toggle={() => { setFloating(false); railButton.current?.querySelector('button')?.focus(); }} toggleLabel={t('docs.tree.close')} expanded />
        </aside>
      ) : null}
    </>
  );
}

/** The phone's "Pages" sheet: a grabber, "Pages" and ×, Find a page, the tree in 44 px rows, and New page at the bottom. Back closes it first. */
export function PagesSheet({ open, onClose }: { open: boolean; onClose(): void }) {
  const t = useT('docs');
  const { project } = useWiki();
  const navigate = useNavigate();
  const titleId = useId();
  const choose = (docId: string) => { onClose(); navigate(docUrl(project.id, docId)); };
  const find = useFind(choose);
  const body = useRef<HTMLDivElement>(null);
  return (
    <Overlay open={open} onClose={onClose} placement="bottom" labelledBy={titleId} className="ui-list-sheet wiki-pages-sheet">
      <div className="ui-grabber" aria-hidden="true"><span /></div>
      <div className="wiki-pages-sheet__head">
        <h2 id={titleId}>{t('docs.tree.pages')}</h2>
        <IconButton icon="x" label={t('docs.tree.close')} size={18} onClick={onClose} />
      </div>
      <SearchField className="wiki-find wiki-tree__find" placeholder={t('docs.tree.find')} aria-label={t('docs.tree.find')} autoComplete="off"
        value={find.query} onValue={find.setQuery} onKeyDown={(event) => find.onKeyDown(event, body.current)} />
      <div className="wiki-pages-sheet__tree" ref={body}>
        <PageTree touch query={find.query} active={find.active} onChosen={(id) => { find.setQuery(''); choose(id); }} onCreated={onClose} label={t('docs.tree.pagesIn', { space: project.name })} />
      </div>
      <div className="wiki-pages-sheet__foot"><NewPage done={onClose} /></div>
    </Overlay>
  );
}

/**
 * ⋯ › Move to…: the tree as a picker, with "Top level" first (C-83). The page itself and its own pages cannot be chosen; the place it is in
 * now is marked. Choosing a place moves it there, after the pages already under it.
 */
export function MovePageDialog({ page, onClose }: { page: { id: string; title: string } | null; onClose(): void }) {
  const t = useT('docs');
  const phone = useMediaQuery(MEDIA.phone);
  return (
    <Overlay open={page !== null} onClose={onClose} placement={phone ? 'bottom' : 'center'} label={t('docs.movePicker.title')} className="delspace-win wiki-move-win">
      {page ? <MovePicker key={page.id} page={page} onClose={onClose} /> : null}
    </Overlay>
  );
}

function MovePicker({ page, onClose }: { page: { id: string; title: string }; onClose(): void }) {
  const t = useT('docs');
  const { docs, move } = useWiki();
  const rows = useMemo(() => treeRows(docs), [docs]);
  const own = useMemo(() => ownPages(docs, page.id), [docs, page.id]);
  const parentNow = docs.find((doc) => doc.id === page.id)?.parentId ?? null;
  const list = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => { list.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus(); }, []);
  const choose = (parentId: string | null) => { onClose(); if (parentId !== parentNow) void move(page.id, { parentId }); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const options = [...(list.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])];
    const at = options.indexOf(document.activeElement as HTMLElement);
    options[(at + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]?.focus();
  };
  const option = (id: string | null, label: ReactNode, depth: number, disabled: boolean, name: string) => (
    <button key={id ?? 'top'} type="button" className="wiki-menu__row wiki-move__row" style={{ '--depth': depth } as React.CSSProperties}
      disabled={disabled} aria-current={id === parentNow ? 'true' : undefined} aria-label={id === parentNow ? t('docs.movePicker.here', { name }) : name}
      onClick={() => choose(id)}>
      <span className="wiki-menu__t">{label}</span>
      {id === parentNow ? <Icon name="check" size={15} /> : null}
    </button>
  );
  return (
    <div className="delspace wiki-move" role="dialog" aria-labelledby={titleId}>
      <h2 id={titleId}>{t('docs.movePicker.heading', { title: page.title })}</h2>
      <div ref={list} className="wiki-move__list" role="group" aria-label={t('docs.movePicker.places')} onKeyDown={onKeyDown}>
        {option(null, t('docs.movePicker.top'), 0, false, t('docs.movePicker.top'))}
        {rows.map((row) => option(row.page.id, row.page.title, row.depth + 1, own.has(row.page.id), t('docs.movePicker.under', { title: row.page.title })))}
      </div>
      <div className="newspace__foot"><Button variant="secondary" onClick={onClose}>{t('docs.common.cancel')}</Button></div>
    </div>
  );
}

/** The pages right under a page: what the Delete dialog says moves up one level. */
export const pagesUnder = (docs: readonly DocSummary[], id: string) => docs.filter((doc) => doc.parentId === id).length;
