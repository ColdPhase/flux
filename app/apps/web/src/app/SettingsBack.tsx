import { Link } from 'react-router';
import { useT } from '../i18n';
import { Icon, MEDIA, useMediaQuery } from '../ui';
import './settings.css';

/**
 * The way back from a page inside Settings › AI (F-026 §7 Agents and AI: "‹ AI"): one place on every one of them, above the page's own title, and
 * 44 px high on touch (#1362). On the phone the header's Back leads to AI, so the page does not carry a second one (#1377).
 */
export function SettingsBack({ to = '/settings/agents', children }: { to?: string; children?: string }) {
  const t = useT('shell');
  const phone = useMediaQuery(MEDIA.phone);
  const place = children ?? t('shell.settings.ai');
  if (phone) return null;
  return <Link className="sset-back" to={to} aria-label={t('shell.settings.backTo', { place })}><Icon name="chevron-left" size={12} />{place}</Link>;
}
