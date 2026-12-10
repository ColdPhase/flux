import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import { installState, onInstallState, type InstallOutcome, type InstallState } from './install.js';

/**
 * Settings row for installing Flux on this device (#20, MOB-1): the browser's install dialog where it offers one, the
 * Home Screen steps on iPhone and iPad, the browser menu on Android, and nothing once Flux runs installed.
 *
 * A settings row like the others: title and text on the left, the one control on the right. It is placed last in its
 * card, so an offer that arrives late never moves another row. Once an offer has been shown the row stays for this
 * visit and says what happened in its status line, which exists (empty) before it is filled so the result is announced.
 */
export function InstallFlux({ title, phone, stepsSaidAbove = false }: {
  title: string; phone: boolean;
  /** The Home Screen steps are already said where the person is (notifications' "On this device"), so this row does not say them again (#1424). */
  stepsSaidAbove?: boolean;
}) {
  const t = useT('pwa');
  const [view, setView] = useState<InstallState>(() => installState());
  const [asking, setAsking] = useState(false);
  const [outcome, setOutcome] = useState<InstallOutcome | null>(null);
  const [offered, setOffered] = useState(view.state === 'available');
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => onInstallState((next) => {
    setView(next);
    if (next.state === 'available') setOffered(true);
  }), []);

  const installed = view.state === 'just-installed';
  if (view.state === 'apple-steps' && stepsSaidAbove) return null;
  if (view.state === 'apple-steps' || view.state === 'menu-steps') {
    const steps = view.state === 'apple-steps'
      ? t('pwa.install.appleSteps')
      : t('pwa.install.menuSteps');
    return (
      <div className="sset-row" data-testid="install-flux">
        <span className="sset-row__b"><span className="sset-row__t">{title}</span><span className="pwa-steps" role="note">{steps}</span></span>
      </div>
    );
  }
  if (!offered && !installed) return null;

  const message = installed ? (phone ? t('pwa.install.openPhone') : t('pwa.install.openComputer'))
    : outcome === 'dismissed' ? t('pwa.install.dismissed')
      : outcome === 'failed' ? t('pwa.install.failed')
        : '';
  const lead = phone ? t('pwa.install.leadPhone') : t('pwa.install.leadComputer');
  const install = view.state === 'available' ? view.install : null;
  return (
    <div className="sset-row" data-testid="install-flux">
      <span className="sset-row__b">
        <span className="sset-row__t">{installed ? t('pwa.install.installed') : title}</span>
        {installed || outcome === 'dismissed' ? null : <span className="sset-row__s">{lead}</span>}
        {/* Present and empty first, then filled: a live region that appears with its text is often not announced. */}
        <span className="sset-row__s" role="status" ref={status} tabIndex={-1}>{message}</span>
      </span>
      {install && !installed ? (
        <button
          type="button"
          className="ui-btn ui-btn--secondary ui-btn--sm"
          // aria-disabled, not disabled: a disabled button drops the keyboard focus while the browser's dialog is open.
          aria-disabled={asking || undefined}
          onClick={() => {
            if (asking) return;
            // Called directly in the click handler: the browser shows its install dialog only after a gesture.
            setAsking(true);
            void install().then((result) => {
              setAsking(false);
              setOutcome(result);
              // The button goes away unless the person can try again: keep the focus in the row, on its status line.
              if (result !== 'failed') requestAnimationFrame(() => status.current?.focus());
            });
          }}
        >
          {t('pwa.install.button')}
        </button>
      ) : null}
    </div>
  );
}
