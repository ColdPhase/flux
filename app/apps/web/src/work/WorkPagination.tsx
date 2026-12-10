import type { WorkPage } from '@flux/contracts';
import { Button } from '../ui';
import { useFormat, useT } from '../i18n';
import './work-pagination.css';

/**
 * `compactComplete`: a complete single page shows no actions. `stepsWhenPaged`: Previous and Next show only when
 * there is another page (single-page pagination is not shown, Spokój rule 4). Refresh shows only with `onRefresh`: a list that updates live
 * (the Tasks List, #1419) has none.
 */
/** What a page counts: the plural of each is its own message (`work.pages.*`), so callers name it as before. */
export type PageNoun = 'objects' | 'tasks' | 'links' | 'decisions' | 'matches';
const NOUN_CASES: Record<PageNoun, string> = { objects: 'other', tasks: 'tasks', links: 'links', decisions: 'decisions', matches: 'matches' };

export function WorkPagination({ page, busy, onCursor, onRefresh, label, noun = 'objects', caption, compactComplete = false, stepsWhenPaged = false }: {
  page: WorkPage<unknown> | null; busy: boolean;
  onCursor: (cursor: string) => void; onRefresh?: () => void;
  label?: string; noun?: PageNoun; caption?: string; compactComplete?: boolean; stepsWhenPaged?: boolean;
}) {
  const t = useT('work');
  const { number } = useFormat();
  const counted = NOUN_CASES[noun];
  // Plain words (#1372): a whole list says how many it holds ("9 tasks"), a page of a longer one says where it is ("1–50 of 123 tasks"), and an empty one says nothing.
  const one = !!page && !page.before && !page.previousCursor && !page.nextCursor;
  // A failed read is said by the page itself, with its Try again (#1369); the bar does not say it a second time.
  const range = !page ? busy ? t('work.pages.loading') : ''
    : !page.total ? ''
    : !page.items.length ? t('work.pages.none', { noun: counted, total: page.total })
    : one && page.items.length === page.total ? t('work.pages.all', { noun: counted, total: page.total })
    : t('work.pages.range', { noun: counted, from: number(page.before + 1), to: number(page.before + page.items.length), total: page.total });
  return <nav className="ws-pages" aria-label={label ?? t('work.pages.label')} aria-busy={busy}>
    <span className="ws-pages__range" role="status">{caption ? t('work.pages.caption', { caption, range }) : range}</span>
    {!compactComplete || !page || page.previousCursor || page.nextCursor ? <div className="ws-pages__actions">
      {!stepsWhenPaged || page?.previousCursor || page?.nextCursor ? <>
        <Button variant="secondary" size="sm" disabled={!busy && !page?.previousCursor} aria-disabled={busy || !page?.previousCursor} onClick={() => { if (!busy && page?.previousCursor) onCursor(page.previousCursor); }}>{t('work.pages.previous')}</Button>
        <Button variant="secondary" size="sm" disabled={!busy && !page?.nextCursor} aria-disabled={busy || !page?.nextCursor} onClick={() => { if (!busy && page?.nextCursor) onCursor(page.nextCursor); }}>{t('work.pages.next')}</Button>
      </> : null}
      {onRefresh ? <Button variant="secondary" size="sm" onClick={onRefresh}>{t('work.pages.refresh')}</Button> : null}
    </div> : null}
  </nav>;
}
