import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { WORK_LIMITS, type NativeWorkRow } from '@flux/contracts';
import { useShellData } from '../app/data';
import { Icon, Overlay, SearchField } from '../ui';
import { useBackLayer } from '../ui/backLayer';
import { useWorkChoices } from '../work/useDetailReads';
import { INSERT_ROWS, MENU_ID, rowId, type InsertRow } from './insertMenu';

// The "/" insert menu of a Wiki page as drawn (C-85, #1709, boards 1 and 6): on the computer a 300 px listbox under the "/", tied to the
// page's text (the focus stays there, `aria-activedescendant`); on the phone the Insert sheet with the same rows in two columns. The
// Task row's picker finds a task of the space or creates one.

/** The computer's menu: three groups of 34 px rows, each its icon, name and Markdown, and the keys in its footer. */
export function InsertMenu({ rows, active, top, left, onChoose }: { rows: InsertRow[]; active: InsertRow; top: number; left: number; onChoose: (row: InsertRow) => void }) {
  return (
    <div className="wiki-insert wiki-menu" style={{ top, left }} ref={(node) => { node?.scrollIntoView({ block: 'nearest' }); }}
      onMouseDown={(event) => event.preventDefault()}>
      <ul className="wiki-menu__list" id={MENU_ID} role="listbox" aria-label="Insert">
        {rows.map((row, index) => (
          <li key={row.kind} role="presentation">
            {index && rows[index - 1]!.group !== row.group ? <span className="wiki-insert__sep" role="separator" /> : null}
            <span id={rowId(row.kind)} role="option" aria-selected={row === active} className="wiki-menu__row wiki-insert__row" onClick={() => onChoose(row)}>
              <Icon name={row.icon} size={16} />
              <span className="wiki-insert__name">{row.name}</span>
              {row.kind === 'page' ? <span className="wiki-insert__keys" aria-hidden="true"><kbd>⌘</kbd><kbd>K</kbd></span>
                : row.hint ? <span className="wiki-insert__md" aria-hidden="true">{row.hint}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="wiki-insert__foot" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> choose · <kbd>Enter</kbd> insert · <kbd>Esc</kbd> close</p>
    </div>
  );
}

/**
 * The phone's Insert sheet (board 6): the app's list sheet (a grabber, the title and ×), the rows in two columns of 52 px with their icons on
 * tiles and no Markdown. While it is open the keyboard is hidden; it comes back with the caret in the new block.
 */
export function InsertSheet({ open, onChoose, onClose }: { open: boolean; onChoose: (row: InsertRow) => void; onClose: () => void }) {
  const titleId = useId();
  return (
    <Overlay open={open} onClose={onClose} placement="bottom" labelledBy={titleId} className="ui-list-sheet wiki-insert-sheet">
      <div className="ui-grabber" aria-hidden="true"><span /></div>
      <div className="wiki-insert-sheet__head">
        <h2 className="wiki-insert-sheet__title" id={titleId}>Insert</h2>
        <button type="button" className="ui-icon-btn wiki-insert-sheet__close" aria-label="Close" onClick={onClose}><Icon name="x" size={20} /></button>
      </div>
      <div className="wiki-insert-sheet__grid">
        {INSERT_ROWS.map((row) => (
          <button key={row.kind} type="button" className="ui-list-sheet__row wiki-insert-sheet__row" onClick={() => onChoose(row)}>
            <span className="ui-list-sheet__tile" aria-hidden="true"><Icon name={row.icon} size={18} /></span>{row.name}
          </button>
        ))}
      </div>
      <p className="wiki-insert-sheet__note">The same list on the computer: type / on a new line.</p>
    </Overlay>
  );
}

/** A task to put in the page: one of the space's, or a new one made from these words. */
export type PickedTask = { kind: 'task'; row: NativeWorkRow & { kind: 'work' } } | { kind: 'create'; title: string };

/**
 * Task from "/": find a task of the space by its words or number, or **Create task “…”** from the words typed here or, with none, the
 * words of the line the "/" is on. ↑ ↓ choose, Enter inserts, Esc closes.
 */
export function TaskPicker({ projectId, lineWords, busy, error, onPick, onClose }: {
  projectId: string; lineWords: string; busy: boolean; error: string | null; onPick: (picked: PickedTask) => void; onClose: () => void;
}) {
  const { me } = useShellData();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const needle = query.trim();
  const work = useWorkChoices(me.user.id, projectId, { purpose: 'choices', choice: 'doc_refs', kind: 'work', q: needle }, true);
  const tasks = useMemo(() => (work.page?.items ?? []).filter((row): row is NativeWorkRow & { kind: 'work' } => row.kind === 'work').slice(0, 30), [work.page]);
  const title = (needle || lineWords.trim()).replace(/\s+/g, ' ').slice(0, WORK_LIMITS.title);
  const options: PickedTask[] = [...tasks.map((row) => ({ kind: 'task' as const, row })), ...(title ? [{ kind: 'create' as const, title }] : [])];
  const current = Math.max(0, Math.min(active, options.length - 1));
  useBackLayer(true, onClose);
  useEffect(() => { input.current?.focus(); }, []);
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive(Math.min(options.length - 1, current + 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(Math.max(0, current - 1)); }
    else if (event.key === 'Enter') { event.preventDefault(); const option = options[current]; if (option && !busy) onPick(option); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
  };
  return (
    <div className="doc-picker" role="dialog" aria-label="Insert a task">
      <SearchField ref={input} className="doc-picker__search" iconSize={14} role="combobox" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={options[current] ? `${listId}-${current}` : undefined} maxLength={WORK_LIMITS.title} aria-label="Find a task, or name a new one"
        placeholder="Find a task or name a new one…" value={query} onValue={(next) => { setQuery(next); setActive(0); }} onKeyDown={onKey} />
      {work.read.phase === 'unavailable' ? <p className="doc-muted doc-picker__empty" role="alert">Could not load this space’s tasks. <button type="button" className="ui-link" onClick={work.onRefresh}>Retry</button></p> : null}
      {error ? <p className="doc-notice doc-picker__empty" role="alert">{error}</p> : null}
      <ul className="doc-picker__list" id={listId} role="listbox" aria-label="Tasks" aria-busy={busy || !work.page || undefined}>
        {options.map((option, index) => (
          <li key={option.kind === 'task' ? option.row.id : 'create'} id={`${listId}-${index}`} role="option" aria-selected={index === current}
            className={`doc-picker__opt${option.kind === 'create' ? ' doc-picker__opt--create' : ''}`}
            onMouseDown={(event) => { event.preventDefault(); if (!busy) onPick(option); }} onMouseEnter={() => setActive(index)}>
            {option.kind === 'task'
              ? <><span className="doc-picker__k">#{option.row.number}</span><span className="doc-picker__t">{option.row.title}</span></>
              : <><span className="doc-picker__k"><Icon name="plus" size={14} /></span><span className="doc-picker__t">Create task “{option.title}”</span></>}
          </li>
        ))}
      </ul>
      {!options.length && work.page ? <p className="doc-muted doc-picker__empty">No task matches. Type its name to create it.</p> : null}
      <p className="doc-picker__keys"><kbd>↑</kbd><kbd>↓</kbd> choose · <kbd>Enter</kbd> insert · <kbd>Esc</kbd> close</p>
    </div>
  );
}
