import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ProjectPerson } from '@flux/contracts';
import { useT } from '../i18n';
import { Avatar, Icon, IconButton, Kreska, usePop, type IconName } from '../ui';
import { activeFirst } from '../people/lastActive';
import { useFitInWindow } from '../ui/pickerPlace';
import { useBackLayer } from '../ui/backLayer';
import { useAgentWorkingIn } from './WorkingAgent';

/**
 * The people of a space as faces, one button to the space's people (F-026 §4 header). Agents are not members: they are not counted in "+N" and
 * have no face here except one that works for its owner right now on a task of `projectId`, drawn as Kreska after the people and only while it works (S13).
 * People are grey circles with initials. The faces touch, side by side as drawn, and what does not fit is one "+N" face. The button hugs them
 * and ends at the slot's right edge; the slot (`top__faces-slot`) keeps the width the header's other controls rely on whatever the number of
 * faces (#873), so no pill is wider than its faces (#1236). A header pane of 70 rem and up has room for three people, the agent and "+N"; a
 * narrower one for two people, the agent and "+N" (a two-digit one too), so both counts are drawn and the pane's width chooses (project-header.css).
 */
export function HeaderFaces({ people, meId, audience, projectId, onOpen }: { people: ProjectPerson[]; meId: string; audience: string; projectId?: string; onOpen: () => void }) {
  const t = useT('shell');
  const working = useAgentWorkingIn(projectId);
  // The people active now come first (#1236, #1225), then the others as the list has them.
  const humans = activeFirst(people, meId).filter((person) => person.kind === 'human');
  const shown = humans.slice(0, 3);
  /** What is left beyond `faces` people drawn: "+5", and "99+" from a hundred so it stays as wide as "+99". */
  const count = (faces: number) => (humans.length - faces > 99 ? '99+' : `+${humans.length - faces}`);
  const narrow = Math.min(humans.length, 2);
  return (
    <span className="top__faces-slot">
      <button type="button" className="top__audience top__faces" onClick={onOpen} aria-haspopup="dialog" title={audience}>
        <span className="ui-vh">{t('shell.header.whoCanSee', { audience })}</span>
        {shown.map((person, at) => <span key={person.id} className={`top__face${at === 2 ? ' top__face--wide' : ''}`}><Avatar name={person.name} id={person.id} size="sm" /></span>)}
        {working ? <Kreska size={20} expression="working" className="top__face" /> : null}
        {humans.length > narrow ? <span className="top__more-faces top__more-faces--narrow" aria-hidden="true">{count(narrow)}</span> : null}
        {humans.length > shown.length ? <span className="top__more-faces top__more-faces--wide" aria-hidden="true">{count(shown.length)}</span> : null}
      </button>
    </span>
  );
}

/**
 * `icon`: the row's icon, which leads it (a menu's rows lead with their icon, design §5).
 * `narrow`: offered here only when the header has no room for it (Spokój rule 3). `hint`: one small line under the label that says what the row
 * does (Mute: what still arrives, #1249). `count`: a number at the row's end (Pinned 3, C-74). `node` is a row that keeps its own
 * state (the header's Call); a click on its enabled `[data-more-row]` closes the menu.
 */
export type MoreItem = { label: string; run: () => void; icon?: IconName; keys?: string; checked?: boolean; narrow?: boolean | 'people'; hint?: string; count?: number }
  | { label: string; node: ReactNode };

/** The menu's rows that are shown: rows a wide header keeps in its own row are in the menu but hidden, and the keys skip them. */
const shownRows = (menu: HTMLElement | null) => [...(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])].filter((el) => el.getClientRects().length > 0);

/** More (⋯): the place's quieter actions, each with its key shown (F-026 §4, S18). `cue` is a small mark on the button (a call is live). No items, no ⋯. */
export function MoreMenu({ items, label: labelProp, icon = 'more', className, size, cue }: { items: MoreItem[]; label?: string; icon?: 'more' | 'plus'; className?: string; size?: number; cue?: (id: string, buttonId: string) => ReactNode }) {
  const t = useT('shell');
  const label = labelProp ?? t('shell.header.more');
  const [open, setOpen] = useState(false);
  // Back closes the open menu first (#1545).
  useBackLayer(open, () => setOpen(false));
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const buttonId = useId();
  const cueId = useId();
  const pop = usePop(open);
  useFitInWindow(open, menu, button);
  useEffect(() => {
    if (!open) return undefined;
    shownRows(menu.current)[0]?.focus();
    const away = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const close = () => { setOpen(false); button.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const shown = shownRows(menu.current);
    const at = shown.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); shown[(at + 1) % shown.length]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); shown[(at - 1 + shown.length) % shown.length]?.focus(); }
    else if (event.key === 'Tab') setOpen(false);
  };
  // A place with nothing for ⋯ (Home, My tasks) has no ⋯: an empty menu would open on nothing and keep the focus on its button (#1376
  // took the sidebar row, the one row these places had).
  if (!items.length) return null;
  return (
    <span className="top__more">
      {/* A mark on the button (a call is live) adds its words to the button's name: "More, a call is live in this space". */}
      <IconButton ref={button} id={buttonId} icon={icon} label={label} size={size} className={className} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)} />
      {cue ? cue(cueId, buttonId) : null}
      {pop.mounted ? (
        <div {...pop.props} ref={menu} id={id} className="newmenu__menu top__more-menu" role="menu" aria-label={label} onKeyDown={onKeyDown}
          onClick={(event) => { if ((event.target as Element).closest('[data-more-row]:not([aria-disabled="true"])')) close(); }}>
          {items.map((item) => 'node' in item ? <Fragment key={item.label}>{item.node}</Fragment> : (
            <button key={item.label} type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={item.checked}
              className={`newmenu__item${item.narrow ? ' top__more-narrow' : ''}${item.narrow === 'people' ? ' top__more-people' : ''}`} aria-keyshortcuts={item.keys} onClick={() => {
                button.current?.focus(); setOpen(false);
                // An item that leads to another page (Settings) leaves the focus to that page, never on this ⋯ (F-026 §4, persona round 30).
                const from = window.location.pathname;
                item.run();
                const trigger = button.current;
                let frames = 60;
                const leave = () => {
                  if (window.location.pathname !== from) { if (document.activeElement === trigger || document.activeElement === button.current) (document.activeElement as HTMLElement).blur(); return; }
                  if (frames-- > 0) requestAnimationFrame(leave);
                };
                requestAnimationFrame(leave);
              }}>
              {/* A menu's rows lead with their icon, as the message menu's (round 15 look-2 P3-6). */}
              {item.icon ? <Icon name={item.icon} size={16} /> : null}
              {item.hint ? <span className="top__more-text"><span>{item.label}</span><small>{item.hint}</small></span> : <span>{item.label}</span>}
              {item.count !== undefined ? <span className="top__more-count">{item.count}</span> : null}
              {item.keys ? <kbd aria-hidden="true">{item.keys}</kbd> : null}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}
