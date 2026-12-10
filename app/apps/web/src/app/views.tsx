import { useT } from '../i18n';
import { NotAvailable } from './NotAvailable';

/** An address nothing answers to (the router's last route): the one "not available" page (#1371). */
export function NotFoundView() {
  const t = useT('shell');
  return <NotAvailable title={t('shell.error.noPage')} />;
}
