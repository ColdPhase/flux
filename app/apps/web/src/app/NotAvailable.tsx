import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useT } from '../i18n';
import { EmptyState } from '../ui';

/**
 * A place that is gone, closed to this person or never existed: one pattern for every kind of place (README §7, #1371). An icon, one plain
 * sentence and one way back, inside the shell and under its header. It never says why: a place nobody may open is not told apart from one that is gone.
 */
// How many "not available" pages are on screen: the phone keeps its tab bar on one, even inside a space's address, so the page is never a dead
// end without a way to Home, Spaces and the Inbox (round 14, look-a B19).
let shown = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** Whether a place that is not available is the page on screen. */
export const useNotAvailableShown = () => useSyncExternalStore(subscribe, () => shown > 0, () => false);
function useShownMark(on: boolean) {
  useEffect(() => {
    if (!on) return undefined;
    shown += 1; listeners.forEach((listener) => listener());
    return () => { shown -= 1; listeners.forEach((listener) => listener()); };
  }, [on]);
}

export function NotAvailable({ title, back, bare = false, children }: { title: string; back?: { to: string; label: string }; bare?: boolean;
  /** What the person still holds of the place on this device: shown under the sentence, never lost with the place. */
  children?: ReactNode }) {
  const t = useT('app');
  useShownMark(!bare);
  const way = back ?? { to: '/', label: t('app.gone.home') };
  // Not a magnifier: nothing is being searched (round 14, look-a B7).
  const state = <EmptyState icon="alert" title={title} action={<Link className="ui-btn ui-btn--secondary" to={way.to}>{way.label}</Link>} />;
  // Without a shell (the first read of the app was refused) it is the whole page.
  if (bare) return <main className="page-center" data-not-available="">{state}{children}</main>;
  return (
    <div className="pane-scroll"><div className="pane-in" role="status" data-not-available="">
      {state}
      {children}
    </div></div>
  );
}

/**
 * A person who was in the company and is not any more (they left or were removed): every page of the company they can still reach (the
 * Inbox, My tasks, a conversation's address) says so, in Home's words, and how to come back (personas-37 P3-4). Home and Settings
 * keep their own pages.
 */
export function NoLongerIn({ company }: { company: string }) {
  const t = useT('app');
  return (
    <div className="pane-scroll"><div className="pane-in" data-no-longer-in="">
      <EmptyState icon="people" title={t('app.gone.noLongerIn', { company })} action={<Link className="ui-btn ui-btn--secondary" to="/">{t('app.gone.home')}</Link>}>
        <p>{t('app.gone.invite')}</p>
      </EmptyState>
    </div></div>
  );
}
