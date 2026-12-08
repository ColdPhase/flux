import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigation } from 'react-router';
import { Icon, type IconName } from './Icon';
import { publishTopEdge } from './edgeInset';
import { choosesInPlace } from './motion';

export interface TabItem {
  id: string;
  label: string;
  /** Route for navigation tabs. Without it the item is an in-page tab button. */
  to?: string;
  /** Navigation tabs: false keeps the tab current on nested routes (e.g. a doc under Docs). */
  end?: boolean;
  /** Quiet count after the label, e.g. open tasks. */
  count?: number;
  /** Accessible wording for the count, e.g. "3 open tasks". */
  countLabel?: string;
  /** A small mark shown with the count under the label (a segmented control: the phone Board's status glyphs). Decorative: the label names the tab. */
  glyph?: ReactNode;
  /**
   * In-page tabs: the arrow keys, Home and End move focus to this tab without opening it; Enter, Space or a click opens it. For a tab that
   * leaves the panels for something of its own (the Create window's Space), which a key that only moves along the strip must not do.
   */
  manual?: boolean;
}

interface TabsProps {
  items: TabItem[];
  /** Selected id for in-page tabs; navigation tabs follow the current route. */
  value?: string;
  onChange?: (id: string) => void;
  label: string;
  className?: string;
  /** For in-page tabs: the id prefix of the tab panels they control. */
  panelIdPrefix?: string;
  /** `segmented`: the app's segmented control as tabs (README, Segmented controls, #1561): equal options in a pill track, one raised pill behind the current tab. */
  variant?: 'line' | 'segmented';
  /**
   * The views of a place that cannot be opened now (a locked space, F-026 §7 Spaces): the same row, every word `--t3`, no current tab, no mark and
   * no link or key, so the header keeps its shape and nothing moves when the place opens.
   */
  inactive?: boolean;
  /**
   * Navigation tabs: choosing a tab replaces the history entry instead of adding one, for tabs that are the views of one place (a space's
   * Conversation, Tasks, Map and Wiki): Back then leaves the place rather than walking back through its tabs (#1547).
   */
  replace?: boolean;
}

/** A quiet tab without a visible count still names it, e.g. "Tasks, 2 open" (an exact name). */
function quietName(item: TabItem): string | undefined {
  return item.count === undefined && item.countLabel ? `${item.label}${item.countLabel}` : undefined;
}

/** The label reserves its bold width, so the current tab's heavier weight never shifts its neighbours. */
function Label({ text }: { text: string }) {
  return <span className="ui-tabs__label" data-text={text}>{text}</span>;
}

/** The label, then the count, with the glyph before it when the tab has one. */
function Parts({ item }: { item: TabItem }) {
  return (
    <>
      <Label text={item.label} />
      {item.glyph ? <span className="ui-tabs__meta">{item.glyph}<Count item={item} /></span> : <Count item={item} />}
    </>
  );
}

function Count({ item }: { item: TabItem }): ReactNode {
  if (item.count === undefined) return null;
  return (
    <span className="ui-tabs__count">
      <span aria-hidden="true">{item.count}</span>
      <span className="ui-vh">{item.countLabel ?? `, ${item.count}`}</span>
    </span>
  );
}

/** Whether a navigation to `path` opens this tab's route. */
function opens(item: TabItem, path: string | null): boolean {
  const to = item.to?.split(/[?#]/)[0]?.replace(/(.)\/$/, '$1');
  const at = path?.replace(/(.)\/$/, '$1');
  if (!at || !to?.startsWith('/')) return false;
  return at === to || (item.end === false && at.startsWith(to.endsWith('/') ? to : `${to}/`));
}

/**
 * View switcher: labels with one 2px mark under the whole current label that slides
 * between tabs (translate + scaleX of a 1px bar, so only transform animates).
 * Both kinds are an ARIA tab list. In-page tabs are buttons that select a panel; navigation tabs are links to
 * routes (aria-current as well as aria-selected), opened on Enter or Space, and the arrow keys only move focus
 * between them, so moving along the row never loads a view (#1239).
 * Navigation feedback (#155, UI116-5): the mark slides to a chosen tab at once, while its view loads;
 * the tab becomes current (aria-current) when its content shows. A newer choice retargets the mark, and
 * a navigation that ends elsewhere returns it.
 */
export function Tabs({ items, value, onChange, label, className, panelIdPrefix, variant = 'line', inactive = false, replace }: TabsProps) {
  const segmented = variant === 'segmented';
  const barRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const placedRef = useRef(false);
  const shownRef = useRef<HTMLElement | null>(null);
  const isNav = items.some((item) => item.to);
  const navigation = useNavigation();
  const pendingPath = isNav && navigation.state !== 'idle' ? navigation.location?.pathname ?? null : null;
  const { pathname } = useLocation();
  // Route tabs: the one that opens at this address, and so the one tab stop of the row (the first, where none opens, e.g. a space's settings).
  const currentId = isNav ? items.find((item) => opens(item, pathname))?.id : undefined;

  const place = useCallback((animate: boolean, chosen?: HTMLElement) => {
    const bar = barRef.current;
    const indicator = indicatorRef.current;
    if (!bar || !indicator) return;
    const current = chosen ?? bar.querySelector<HTMLElement>('[data-pending]') ?? bar.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"]');
    if (!current) { indicator.style.opacity = '0'; placedRef.current = false; return; }
    // When the strip scrolls sideways (five tabs at 320px), bring a newly current tab into view
    // once; later renders leave the person's own scrolling alone.
    if (shownRef.current !== current) {
      shownRef.current = current;
      const scroller = [bar, bar.parentElement].find((el): el is HTMLElement => !!el && el.scrollWidth > el.clientWidth + 1);
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        const tab = current.getBoundingClientRect();
        if (tab.left < box.left) scroller.scrollLeft -= box.left - tab.left + 8;
        else if (tab.right > box.right) scroller.scrollLeft += tab.right - box.right + 8;
      }
    }
    const style = getComputedStyle(current);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    // The first placement, wherever the current tab turns up (a bar whose tabs are not current yet when it first renders), does
    // not animate: the mark is there, it does not grow out of nothing (#863 rule 5).
    if (!animate || !placedRef.current) indicator.style.transition = 'none';
    placedRef.current = true;
    indicator.style.opacity = '1';
    if (segmented) {
      // The raised pill covers the whole current tab and slides to the next one with `transform` only. The options are equal, so its width never changes.
      indicator.style.transform = `translateX(${current.offsetLeft}px)`;
      indicator.style.width = `${current.offsetWidth}px`;
    } else {
      // The mark spans the whole current label (#266 PF-1), so the current place reads at a glance;
      // it slides and resizes between tabs with transform only.
      indicator.style.transform = `translateX(${current.offsetLeft + padLeft}px) scaleX(${Math.max(1, current.offsetWidth - padLeft - padRight)})`;
    }
    indicator.dataset.target = current.dataset.tab ?? '';
    if (indicator.style.transition === 'none') { void indicator.offsetWidth; indicator.style.transition = ''; }
  }, [segmented]);

  // Measured again after a render that changed the current tab or what the tabs say (the route, the value, a count): only then, as a
  // measure brings the page's layout up to date, and a panel or sheet opened over the view re-renders the row (#1689). A size change of
  // the row or a font swap is the observer's below.
  const labels = items.map((item) => `${item.id}:${item.label}:${item.count ?? ''}`).join('|');
  const placedAt = useRef<{ tab: HTMLElement | null; labels: string } | null>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    const tab = bar?.querySelector<HTMLElement>('[data-pending]') ?? bar?.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"]') ?? null;
    if (placedAt.current?.tab === tab && placedAt.current.labels === labels) return;
    placedAt.current = { tab, labels };
    place(true);
  });

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const observer = new ResizeObserver(() => place(false));
    observer.observe(bar);
    // Webfont swaps change label widths without resizing the bar. Fonts already in place need no second measure in the frame that opens
    // the tabs (#1689): the observer's first report places them, and a font that arrives later says so (`loadingdone`).
    const fontsArrived = () => place(false);
    if (document.fonts && document.fonts.status !== 'loaded') void document.fonts.ready.then(fontsArrived);
    document.fonts?.addEventListener?.('loadingdone', fontsArrived);
    return () => { observer.disconnect(); document.fonts?.removeEventListener?.('loadingdone', fontsArrived); };
  }, [place]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isNav) {
      // Route tabs: the arrows, Home and End move focus only (the person opens a view with Enter or Space); a link has no Space.
      const tabs = [...(barRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
      const at = tabs.indexOf((event.target as HTMLElement).closest<HTMLElement>('[role="tab"]') as HTMLElement);
      if (at < 0) return;
      if (event.key === ' ') { event.preventDefault(); tabs[at]!.click(); return; }
      const to = event.key === 'ArrowRight' ? (at + 1) % tabs.length : event.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
      if (to < 0) return;
      event.preventDefault();
      tabs[to]!.focus();
      return;
    }
    // From the tab holding focus (a manual tab can hold it without being the current one), else from the current one.
    const focused = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]')?.dataset.tab;
    const index = items.findIndex((item) => item.id === (focused ?? value));
    const last = items.length - 1;
    const next = event.key === 'ArrowRight' ? (index + 1) % items.length
      : event.key === 'ArrowLeft' ? (index - 1 + items.length) % items.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
    if (next < 0) return;
    event.preventDefault();
    const target = items[next]!;
    if (!target.manual) onChange?.(target.id);
    barRef.current?.querySelector<HTMLElement>(`[data-tab="${target.id}"]`)?.focus();
  };

  const indicator = <span ref={indicatorRef} className="ui-tabs__indicator" aria-hidden="true" />;

  if (inactive) {
    return (
      <div className={['ui-tabs', 'ui-tabs--inactive', className].filter(Boolean).join(' ')}>
        <div className="ui-tabs__bar" role="tablist" aria-label={label}>
          {items.map((item) => <span key={item.id} role="tab" className="ui-tabs__tab" data-tab={item.id} aria-disabled="true"><Label text={item.label} /></span>)}
        </div>
      </div>
    );
  }

  if (isNav) {
    return (
      <nav className={['ui-tabs', segmented ? 'ui-tabs--seg' : null, className].filter(Boolean).join(' ')} aria-label={label}>
        <div ref={barRef} className="ui-tabs__bar" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
          {items.map((item, index) => {
            const selected = item.id === currentId;
            return (
              <Link key={item.id} to={item.to ?? '.'} replace={replace} role="tab" className="ui-tabs__tab" data-tab={item.id} data-pending={opens(item, pendingPath) ? '' : undefined} aria-label={quietName(item)}
                aria-selected={selected} aria-current={selected ? 'page' : undefined} tabIndex={selected || (currentId === undefined && index === 0) ? 0 : -1}
                onClick={(event) => {
                  // The mark starts moving in the next frame, from the click, before the router renders the
                  // pending navigation (#155); later renders keep it there or return it.
                  if (choosesInPlace(event)) place(true, event.currentTarget);
                  event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }}>
                <Parts item={item} />
              </Link>
            );
          })}
          {indicator}
        </div>
      </nav>
    );
  }

  return (
    <div className={['ui-tabs', segmented ? 'ui-tabs--seg' : null, className].filter(Boolean).join(' ')}>
      <div ref={barRef} className="ui-tabs__bar" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {items.map((item) => {
          const selected = item.id === value;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              className="ui-tabs__tab"
              data-tab={item.id}
              aria-label={quietName(item)}
              id={panelIdPrefix ? `${panelIdPrefix}-tab-${item.id}` : undefined}
              aria-controls={panelIdPrefix ? `${panelIdPrefix}-${item.id}` : undefined}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange?.(item.id)}
            >
              <Parts item={item} />
            </button>
          );
        })}
        {indicator}
      </div>
    </div>
  );
}

export interface BottomNavItem extends TabItem {
  to: string;
  icon: IconName;
  /** Whether this place is the current one; it overrides the route match for places with several pages. */
  current?: boolean;
  /** A quiet dot for something new there (its words come from `countLabel`). */
  dot?: boolean;
}

/**
 * The phone's bar of main places (#266 PF-1): each an icon over its label, at thumb height. The current
 * place carries a pill behind its icon, a strong label and aria-current; the pill grows in,
 * so the change of place is felt as well as seen. A chosen place shows the pill at once while it loads
 * (as #155 does for the tabs).
 */
export function BottomNav({ items, label, className }: { items: BottomNavItem[]; label: string; className?: string }) {
  const ref = useRef<HTMLElement>(null);
  // The real footer includes its safe-area padding and any wrapping caused by text size.
  // Publish its top edge for body portals instead of assuming a fixed phone-bar height.
  useLayoutEffect(() => {
    const nav = ref.current;
    return nav ? publishTopEdge(nav, '--ui-bottomnav-inset') : undefined;
  }, []);
  const navigation = useNavigation();
  const pendingPath = navigation.state !== 'idle' ? navigation.location?.pathname ?? null : null;
  return (
    <nav ref={ref} className={['ui-bottomnav', className].filter(Boolean).join(' ')} aria-label={label}>
      {items.map((item) => {
        const content = <>
          <span className="ui-bottomnav__pill" aria-hidden="true"><Icon name={item.icon} size={20} />{item.dot ? <span className="ui-bottomnav__dot" /> : null}</span>
          <span className="ui-bottomnav__label">{item.label}</span>
        </>;
        const pending = pendingPath !== null && pendingPath === item.to ? '' : undefined;
        return item.current === undefined
          ? <NavLink key={item.id} to={item.to} end={item.end ?? true} className="ui-bottomnav__item" data-tab={item.id} data-pending={pending} aria-label={quietName(item)}>{content}</NavLink>
          : <Link key={item.id} to={item.to} className="ui-bottomnav__item" data-tab={item.id} data-pending={pending} aria-current={item.current ? 'page' : undefined} aria-label={quietName(item)}>{content}</Link>;
      })}
    </nav>
  );
}
