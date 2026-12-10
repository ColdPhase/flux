import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { WorkspaceMember } from '@flux/contracts';
import { Avatar, Button, Icon, SearchField } from '../ui';
import './space.css';
import { awaitField } from '../ui/keys';
import { focusOnOpen } from '../ui/focusField';
import { useT } from '../i18n';

/**
 * People chosen from the company (F-037, #874): the chosen ones are one-line chips in a field, and "Add people" opens the company's
 * list under it to tick more. Used by New space and by Space settings, so a person is picked the same way in both. In the settings
 * page one "Add people" button already opened it, so `listOnly` shows the list itself, with its search, and nothing else. `children` follow the
 * open list: "Someone new?" for a company owner or admin, the same in both places (#1424).
 */
export function PeoplePicker({ candidates, value, onChange, disabled = false, companyName, listOnly = false, none, children }: {
  candidates: WorkspaceMember[]; value: string[]; onChange: (ids: string[]) => void; disabled?: boolean; companyName: string; listOnly?: boolean;
  /** What the list says when nobody can be chosen: by default that the company has nobody else yet. */
  none?: string; children?: ReactNode;
}) {
  const t = useT('people');
  const [expanded, setOpen] = useState(false);
  const open = listOnly || expanded;
  const [filter, setFilter] = useState('');
  const listId = useId();
  const chosen = candidates.filter((member) => value.includes(member.userId));
  const shown = useMemo(() => {
    const text = filter.trim().toLowerCase();
    return candidates.filter((member) => !text || member.name.toLowerCase().includes(text) || member.email.toLowerCase().includes(text));
  }, [candidates, filter]);
  const toggle = (id: string, on: boolean) => onChange(on ? [...value, id] : value.filter((item) => item !== id));
  // Add people opens on its first field (F-026 §4): the search or the first person, else "Someone new?" when nobody else is in the company.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded) return;
    focusOnOpen(root.current?.querySelector<HTMLElement>('.pick__list input:not([disabled]), .pick__list ~ * input:not([disabled])'));
  }, [expanded]);
  return (
    <div className="pick" data-people-picker="" ref={root}>
      {listOnly ? null : <div className="pick__field">
        {chosen.length ? (
          <ul className="pick__chips" aria-label={t('people.picker.chosen')}>
            {chosen.map((member) => (
              <li className="pick__chip" key={member.userId}>
                <Avatar name={member.name} id={member.userId} size="sm" />
                <span className="pick__name">{member.name}</span>
                <button type="button" className="pick__x" aria-label={t('people.space.removeName', { name: member.name })} disabled={disabled} onClick={() => toggle(member.userId, false)}><Icon name="x" size={12} /></button>
              </li>
            ))}
          </ul>
        ) : null}
        <Button variant="quiet" size="sm" icon="plus" aria-expanded={open} aria-controls={open ? listId : undefined} disabled={disabled} onClick={() => { if (!expanded && !window.matchMedia('(hover: none)').matches) awaitField(); setOpen((on) => !on); }}>{t('people.space.add.people')}</Button>
      </div>}
      {open ? (
        <div className="pick__list" id={listId} role="group" aria-label={t('people.space.peopleIn', { name: companyName })}>
          {candidates.length ? <SearchField className="ui-input pick__filter" phoneIcon aria-label={t('people.picker.search')} placeholder={t('people.picker.searchHint')} value={filter} onValue={setFilter}
            // Enter picks the one person the search found, as New message's Find people does (persona round 31); it never sends the form.
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              const one = shown.length === 1 ? shown[0]! : null;
              if (one && !disabled && !value.includes(one.userId)) { toggle(one.userId, true); setFilter(''); }
            }} /> : null}
          {candidates.length ? (
            <ul>
              {shown.map((member) => (
                <li key={member.userId}>
                  <label className="pick__row">
                    <input type="checkbox" checked={value.includes(member.userId)} disabled={disabled} onChange={(event) => toggle(member.userId, event.target.checked)} />
                    <Avatar name={member.name} id={member.userId} size="md" />
                    <span className="pick__who"><b>{member.name}</b><span>{t('people.picker.who', { email: member.email, guest: member.role === 'guest' ? 'yes' : 'no' })}</span></span>
                  </label>
                </li>
              ))}
            </ul>
          ) : <p className="pick__none">{none ?? t('people.picker.nobody')}</p>}
          {candidates.length && !shown.length ? <p className="pick__none">{t('people.picker.noMatch')}</p> : null}
        </div>
      ) : null}
      {open ? children : null}
    </div>
  );
}
