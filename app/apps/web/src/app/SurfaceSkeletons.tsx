import { Icon } from '../ui';
import { useT } from '../i18n';
import { TASK_ROW_KEYS } from '../work/taskPanelRows';
import '../search/search.css';
import './surface-skeletons.css';

const ESC = 'Esc'; // i18n-skip: the key's name on the keycap

/**
 * What a deferred surface shows while its code or its reads arrive (#863 rule 6): its own layout in quiet bars, at the heights the
 * content will have, so nothing jumps when the content takes its place. They live in the eager bundle with their own stylesheet,
 * because the surface's code and styles are what is being waited for.
 */

/**
 * The Details panel while its reads arrive. It draws only layout it knows. A task whose title the opener knew (`title`, from the row or card
 * that was pressed) gets the real title in the real title box, however many lines it takes, and below it one property row for each of the
 * panel's own (`TASK_ROW_KEYS`, the list `WorkDetails` names its rows from, so a row added there is drawn here), the empty Checklist's one line
 * ("Add an item"), the place of "Add a description" and a section (a task has no action row since its one action, Add to a thought, went with the
 * map, C-75), whose heights do not depend on anything unknown: nothing in it moves when the content takes its place. Every other opening (a task opened from a link, a decision, any other
 * view) shows a title bar and some quiet lines: the heights below a title that wraps, or a decision's lead of unknown length, are not
 * known, so no rows or sections are drawn at guessed places.
 */
export function DetailsSkeleton({ title }: { title?: string }) {
  const t = useT('shell');
  if (title) {
    return (
      <div className="details wd wd--task wd-skeleton wd-skeleton--task" aria-busy="true">
        <div className="wd__scroll">
          <span className="ui-vh" role="status">{t('shell.skeleton.loading')}</span>
          {/* The "#4 · Rain barrel monitor" line above the title (#1364), one line of the same text size, so the title does not move. */}
          <p className="wd-skeleton__ref" aria-hidden="true"><i />&nbsp;</p>
          <h3 className="details__title wd-skeleton__name"><span>{title}</span></h3>
          <div className="wd-skeleton__rows">{TASK_ROW_KEYS.map((row) => <div key={row} className={`wd-skeleton__row wd-skeleton__row--${row}`}><i /><i /></div>)}</div>
          <div className="wd-skeleton__sec wd-skeleton__chk"><i /></div>
          <div className="wd-skeleton__adddesc"><i /></div>
          <div className="wd-skeleton__sec"><i /><i /><i /></div>
        </div>
      </div>
    );
  }
  return (
    <div className="details wd wd-skeleton" aria-busy="true">
      <span className="ui-vh" role="status">{t('shell.skeleton.loading')}</span>
      <div className="wd-skeleton__bar"><i /></div>
      <div className="wd-skeleton__sec"><i /><i /><i /><i /></div>
    </div>
  );
}

/**
 * Search (⌘K) while its code arrives, in the final size by construction: it is the dialog's own markup and classes (`search/search.css` is
 * loaded with it) with bars where the labels are. What decides the dialog's height is known before the code is here: the number of recent
 * places (up to four, minus the one in view) and the one action (Go to Inbox), and on the computer the footer's sentence. The close control sits in the
 * field row, as the real one does.
 */
export function JumpSkeleton({ places, phone, onClose }: { places: number; phone: boolean; onClose: () => void }) {
  const t = useT('shell');
  const hint = t('shell.skeleton.hint');
  const bars = (count: number, offset: number) => Array.from({ length: count }, (_, index) => (
    <li key={index} className="jump__opt jump-skeleton__opt"><i /><b style={{ width: `${[46, 58, 38, 52, 44, 60, 40][(index + offset) % 7]}%` }} /></li>
  ));
  return (
    <div className="jump__in jump-skeleton" aria-busy="true">
      <span className="ui-vh" role="status">{t('shell.skeleton.openingSearch')}</span>
      <div className="jump__field">
        <div className="ui-search jump__search"><Icon name="search" size={16} className="ui-search__icon" /><span className="jump-skeleton__input"><b /></span></div>
        <button type="button" className="jump__close" onClick={onClose} aria-keyshortcuts={phone ? undefined : 'Escape'}>{phone ? t('shell.route.cancel') : <>{t('shell.panel.close')}<kbd aria-hidden="true">{ESC}</kbd></>}</button>
      </div>
      <div className="jump__body" aria-hidden="true">
        {phone && !places ? <p className="jump__hint">{hint}</p> : null}
        <ul className="jump__list">
          {places ? <><li className="jump__sh">{t('shell.skeleton.recent')}</li>{bars(places, 0)}</> : null}
          <li className="jump__sh">{t('shell.skeleton.actions')}</li>{bars(1, 1)}
        </ul>
      </div>
      {phone ? null : (
        <p className="jump__foot" aria-hidden="true">
          <span className="jump__hint-line">{hint}</span>
          <span className="jump__keyhint"><kbd>↑</kbd><kbd>↓</kbd> {t('shell.skeleton.move')}</span><span className="jump__keyhint"><kbd>↵</kbd> {t('shell.skeleton.open')}</span>
        </p>
      )}
    </div>
  );
}
