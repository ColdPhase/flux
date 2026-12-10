import { useLayoutEffect, useRef } from 'react';
import { Link } from 'react-router';
import { useT, type T } from '../i18n';
import { Avatar, BottomNav, FluxLogo, Icon, IconButton, publishTopEdge, type BottomNavItem } from '../ui';

/**
 * The phone's chrome (F-026 §4 Phone, S2): one floating tab capsule Home · Projects · Inbox with a
 * round Search beside it, one floating "+" above it, and a header of plain icons. A space's views are the
 * underline tabs in the header's second row (#873, #1239); a direct message's header is a space's without them (#1374).
 * A conversation gets the whole screen: the dock is not rendered there.
 */

/** The places of the tab capsule; Messages live inside Projects. */
export function phonePlaces(t: T, pathname: string, inboxUnread: number): BottomNavItem[] {
  // Only Home itself is Home (#763 NV-1); My tasks is a page reached from its row, with "‹ Home".
  const home = pathname === '/';
  const inbox = /^\/inbox(\/|$)/.test(pathname);
  const projects = /^\/(projects|dm)(\/|$)/.test(pathname);
  return [
    { id: 'home', label: t('shell.nav.home'), to: '/', icon: 'home', current: home },
    { id: 'projects', label: t('shell.nav.spaces'), to: '/projects', icon: 'grid', current: projects },
    { id: 'inbox', label: t('shell.nav.inbox'), to: '/inbox', icon: 'inbox', current: inbox, ...(inboxUnread ? { countLabel: t('shell.phone.somethingNew'), dot: true } : {}) },
  ];
}

/** Where the dock is not drawn: a conversation (a project's, a direct message, an agent's chat), and forms that start something. */
export function phoneHidesDock(pathname: string): boolean {
  if (pathname === '/dm/new') return true;
  if (/^\/agents\/[^/]+$/.test(pathname)) return true;
  if (/^\/projects\/[^/]+(\/conversations\/[^/]+)?$/.test(pathname)) return true;
  // Spokój (rule 7): a project's views keep the header's Search, not the capsule.
  if (/^\/projects\/[^/]+\/(tasks|docs|agents)(\/|$)/.test(pathname)) return true;
  return /^\/dm\/[^/]+$/.test(pathname);
}

/**
 * The places that offer "+": lists and views, not editors, settings or Search. The Messages list is not one: its one "+" is its own
 * "+ New message", so a "+" never means two things on one screen (#1419).
 */
export function phoneOffersCreate(pathname: string): boolean {
  return /^\/(inbox|projects|tasks)?$/.test(pathname) || /^\/projects\/[^/]+\/(tasks|docs|agents)$/.test(pathname);
}

/**
 * The floating capsule (places and round Search) and the "+" above it, which opens the Create window straight on Task (#1438 point 8). Inside a project's views
 * (Spokój rule 7) the capsule steps aside: Search is in the header, and only the "+" floats.
 */
export function PhoneDock({ places, onSearch, onCreate, create, capsule = true }: { places: BottomNavItem[]; onSearch: () => void; onCreate: () => void; create: boolean; capsule?: boolean }) {
  const t = useT('shell');
  const fab = useRef<HTMLButtonElement>(null);
  // Feedback (the toast) stays 8 px clear of the "+" wherever it really is: above the capsule, or alone above the
  // bottom safe area. Publish its top edge instead of assuming the dock's padding and the "+" size (#639).
  useLayoutEffect(() => {
    const node = fab.current;
    return node ? publishTopEdge(node, '--ui-fab-inset', node.parentElement ? [node.parentElement] : []) : undefined;
  }, [create]);
  return (
    <div className={`phone-dock app__viewbar${capsule ? '' : ' phone-dock--solo'}`}>
      {create ? (
        <button ref={fab} type="button" className="phone-fab" aria-label={t('shell.phone.create')} aria-haspopup="dialog" onClick={onCreate}>
          <Icon name="plus" size={24} />
        </button>
      ) : null}
      {capsule ? (
        <>
          <BottomNav className="phone-dock__bar" label={t('shell.phone.mainPlaces')} items={places} />
          <button type="button" className="phone-dock__search" aria-label={t('shell.nav.search')} onClick={onSearch}><Icon name="search" size={22} /></button>
        </>
      ) : null}
    </div>
  );
}

/**
 * Scrolls the page so all of `element` is above the phone's floating "+", with 8 px to spare (personas-35: the "+" covered the expanded Inbox
 * card's Discuss). Its top stays in view: a card taller than the room is brought to the top instead. Nothing happens without the "+".
 */
export function clearOfCreate(element: HTMLElement) {
  const fab = document.querySelector<HTMLElement>('.phone-fab');
  const scroller = element.closest<HTMLElement>('.pane-scroll');
  if (!fab || !scroller) return;
  const room = scroller.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const over = rect.bottom - Math.min(room.bottom, fab.getBoundingClientRect().top - 8);
  if (over <= 0) return;
  scroller.scrollTop += Math.min(over, Math.max(0, rect.top - room.top - 8));
}

/** A plain chevron (no fill, a 44 px hit area) that leads back to where the person came from. */
export function PhoneBack({ onBack }: { onBack: () => void }) {
  const t = useT('shell');
  return <IconButton icon="chevron-left" label={t('shell.phone.back')} size={24} className="phead__round phead__back" data-tip-align="start" onClick={onBack} />;
}

/** The account's round avatar: Settings, the account and signing out live behind it. */
export function PhoneAvatar({ id, name }: { id: string; name: string }) {
  const t = useT('shell');
  return <Link to="/settings" className="phead__avatar" aria-label={t('shell.phone.settingsAccount')}><Avatar name={name} id={id} size="md" /></Link>;
}

export function PhoneHomeLead() {
  return <span className="phead__logo"><FluxLogo size={28} /></span>;
}
