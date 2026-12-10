import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { CompanyLanguage, CompanyLanguages, LanguageOption } from '@flux/contracts';
import { Button, Icon, SearchField, useToast } from '../ui';
import { MoreMenu, type MoreItem } from '../app/HeaderParts';
import { awaitField } from '../ui/keys';
import { focusOnOpen } from '../ui/focusField';
import { Rich, formatNumber, useT, type T } from '../i18n';
import { getCompanyLanguages, problemText, setCompanyLanguages } from './api';

/** A pack's size as Settings says it: "0.5 MB", "12 MB" (the number in the language in use). */
const ONE_DECIMAL: Intl.NumberFormatOptions = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
export const megabytes = (bytes: number) => `${bytes < 9_950_000 ? formatNumber(bytes / 1_000_000, ONE_DECIMAL) : formatNumber(Math.round(bytes / 1_000_000))} MB`;

/** What a chosen language gives, after its English name (README Settings › Company › Languages). */
function stateLine(t: T, language: CompanyLanguage, rereading: number) {
  switch (language.scans) {
    case 'downloading': return t('people.lang.downloading', { size: megabytes(language.packBytes), rereading });
    case 'waiting': return t('people.lang.waitingDownload', { size: megabytes(language.packBytes) });
    case 'failed': return null;
    default: return t('people.lang.ready', { wordForms: language.wordForms ? 'yes' : 'no' });
  }
}

/** What adding a language would give: search's word forms, and OCR's pack (in Flux already, or a download of its size). */
function optionLine(t: T, option: LanguageOption, scansOn: boolean) {
  return t('people.lang.option', { wordForms: option.wordForms ? 'yes' : 'no', scansOn: scansOn ? 'yes' : 'no', packShipped: option.packShipped ? 'yes' : 'no', size: megabytes(option.packBytes) });
}

/**
 * Settings › Company › Languages (C-84, #1586): the company's languages in order, the first the default; the owner moves, removes and adds them.
 * Search and OCR follow in the background, and this card says how far they are, asking again every few seconds until they are done.
 */
export function CompanyLanguagesSection({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const t = useT('people');
  const [view, setView] = useState<CompanyLanguages | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState('');
  const [said, setSaid] = useState('');
  const toast = useToast();
  const addRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  // Focus after a change is found in the section by its parts (the rows' ⋯, the search field), as the rows are drawn again.
  const part = (selector: string) => document.querySelector<HTMLElement>(`[data-company-languages="${CSS.escape(workspaceId)}"] ${selector}`);

  useEffect(() => {
    const controller = new AbortController();
    getCompanyLanguages(workspaceId, controller.signal).then(setView, () => undefined);
    return () => controller.abort();
  }, [workspaceId]);
  // While search is rebuilt, a pack downloads or pictures are read again, the card asks again every 3 s.
  const working = !!view && (view.search.rebuilding || view.rereading > 0 || view.languages.some((language) => language.scans === 'downloading' || language.scans === 'waiting'));
  useEffect(() => {
    if (!working) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => { if (document.visibilityState !== 'hidden') getCompanyLanguages(workspaceId, controller.signal).then(setView, () => undefined); else setView((current) => current && { ...current }); }, 3000);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [workspaceId, working, view]);
  useEffect(() => { if (adding) focusOnOpen(formRef.current?.querySelector<HTMLElement>('input')); }, [adding]);

  const options = useMemo(() => {
    const text = filter.trim().toLocaleLowerCase();
    return (view?.options ?? []).filter((option) => !text || option.name.toLocaleLowerCase().includes(text) || option.native.toLocaleLowerCase().includes(text) || option.code === text);
  }, [view, filter]);
  if (!view) return null;

  const codes = view.languages.map((language) => language.code);
  const save = async (next: string[]) => {
    setBusy(true);
    try {
      const saved = await setCompanyLanguages(workspaceId, next);
      flushSync(() => setView(saved));
      return true;
    } catch (error) {
      toast({ message: problemText(error, { workspace: workspaceName }), tone: 'danger' });
      return false;
    } finally { setBusy(false); }
  };
  const move = async (language: CompanyLanguage, step: -1 | 1) => {
    const at = codes.indexOf(language.code);
    const next = [...codes];
    next.splice(at, 1);
    next.splice(at + step, 0, language.code);
    if (!(await save(next))) return;
    setSaid(t('people.lang.movedTo', { language: language.native, position: at + step + 1, total: next.length }));
    part(`[data-language="${CSS.escape(language.code)}"] .lang__more`)?.focus({ preventScroll: true });
  };
  const remove = async (language: CompanyLanguage) => {
    const was = codes;
    if (!(await save(codes.filter((code) => code !== language.code)))) return;
    setSaid('');
    requestAnimationFrame(() => (part('.lang__more') ?? part('.lang__add'))?.focus({ preventScroll: true }));
    toast({ message: t('people.lang.removed', { language: language.native }), tone: 'success', action: { label: t('people.lang.undo'), key: 'Z', onClick: () => void save(was) } });
  };
  const add = async (option: LanguageOption) => {
    if (!(await save([...codes, option.code]))) return;
    setSaid(t('people.lang.added', { language: option.native }));
    setFilter('');
    requestAnimationFrame(() => part('.lang__form input')?.focus({ preventScroll: true }));
  };
  const closeAdding = () => { setAdding(false); setFilter(''); requestAnimationFrame(() => addRef.current?.focus()); };
  const full = codes.length >= view.max;
  const percent = view.search.total ? Math.min(99, Math.floor(((view.search.done ?? 0) / view.search.total) * 100)) : null;
  const failedPack = view.languages.some((language) => language.scans === 'failed');
  const downloading = view.languages.some((language) => language.scans === 'downloading');

  return (
    <section className="details__sec lang" aria-labelledby={headingId} data-company-languages={workspaceId}>
      <h4 id={headingId}>{t('people.lang.title')}</h4>
      <p className="sset-note sset-note--sub lang__lead">{t('people.lang.lead')}</p>
      <ul className="people__list sset-card lang__list" aria-label={t('people.lang.list')}>
        {view.languages.map((language, at) => {
          const items: MoreItem[] = view.canChange ? [
            ...(at > 0 ? [{ label: t('people.lang.moveUp'), icon: 'chevron-up' as const, run: () => void move(language, -1) }] : []),
            ...(at < codes.length - 1 ? [{ label: t('people.lang.moveDown'), icon: 'chevron-down' as const, run: () => void move(language, 1) }] : []),
            ...(codes.length > 1 ? [{ label: t('people.lang.remove'), icon: 'trash' as const, run: () => void remove(language) }] : []),
          ] : [];
          const line = stateLine(t, language, view.rereading);
          return (
            <li className="people__item" key={language.code} data-language={language.code} data-scans={language.scans}>
              <div className="people__row lang__row">
                <Icon name="check" size={14} className="lang__check" />
                <span className="people__who" lang={language.code}>
                  <b>{language.native}</b>
                  <span>
                    <Rich area="people" k="people.lang.row" values={{ name: language.name, isDefault: at === 0 ? 'yes' : 'no', hasLine: line ? 'yes' : 'no', line: line ?? '' }} components={[<span lang="en" />]} />
                    {language.scans === 'failed' ? <Rich area="people" k="people.lang.packFailed" values={{ hasError: language.error ? 'yes' : 'no', error: language.error ?? '', command: `./flux ocr-language add ${language.pack} <file>`, url: language.packUrl ?? '' }}
                      components={[<code />, <span className="lang__url" />]} /> : null}</span>
                </span>
                {items.length ? <MoreMenu label={t('people.lang.more', { language: language.native })} size={14} className="lang__more" items={items} /> : null}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="ui-vh" role="status" aria-live="polite">{said}</p>
      {!view.scansOn ? <p className="sset-note lang__note">{t('people.lang.noScans')}</p> : null}
      {view.scansOn && view.rereading > 0 && !downloading ? <p className="sset-note lang__note">{t('people.lang.rereading', { count: view.rereading })}</p> : null}
      {view.search.rebuilding ? <p className="sset-note lang__note" data-search-rebuilding="">{t('people.lang.learning', { hasPercent: percent !== null ? 'yes' : 'no', percent: percent ?? 0 })}</p> : null}
      {view.search.failed || (failedPack && view.canChange) ? (
        <>
          {view.search.failed ? <p className="sset-note lang__note">{t('people.lang.learnFailed', { error: view.search.failed })}</p> : null}
          {view.canChange ? <div className="sset-lead lang__actions"><Button variant="quiet" size="sm" busy={busy} onClick={() => void save(codes)}>{t('people.lang.tryAgain')}</Button></div> : null}
        </>
      ) : null}
      {view.canChange ? (full ? <p className="sset-note lang__note">{t('people.lang.full')}</p> : (
        <>
          <div className="sset-lead lang__actions">
            <Button ref={addRef} variant="quiet" icon="plus" className="lang__add" aria-expanded={adding}
              onClick={() => { if (adding) { closeAdding(); return; } if (!window.matchMedia('(hover: none)').matches) awaitField(); setAdding(true); }}>{t('people.lang.add')}</Button>
          </div>
          {adding ? (
            <div className="sset-card lang__form" role="group" aria-label={t('people.lang.add')} ref={formRef}
              onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); closeAdding(); } }}>
              <SearchField className="ui-input lang__filter" phoneIcon aria-label={t('people.lang.search')} placeholder={t('people.lang.search')} value={filter} onValue={setFilter}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (options.length === 1 && !busy) void add(options[0]!);
                }} />
              <ul className="people__list lang__options" aria-label={t('people.lang.toAdd')}>
                {options.slice(0, 8).map((option) => (
                  <li className="people__item" key={option.code} data-option={option.code}>
                    <div className="people__row lang__row">
                      <span className="people__who" lang={option.code}><b>{option.native}</b><span><span lang="en">{option.name}</span> · {optionLine(t, option, view.scansOn)}</span></span>
                      <Button variant="secondary" size="sm" disabled={busy} aria-label={t('people.lang.addNamed', { name: option.name })} onClick={() => void add(option)}>{t('people.lang.addButton')}</Button>
                    </div>
                  </li>
                ))}
              </ul>
              {!options.length ? <p className="sset-note lang__none">{t('people.lang.noMatch')}</p> : null}
              {options.length > 8 ? <p className="sset-note lang__none">{t('people.lang.moreHidden', { count: options.length - 8 })}</p> : null}
              <div className="sset-lead"><Button variant="quiet" className="lang__close" onClick={closeAdding}>{t('people.lang.close')}</Button></div>
            </div>
          ) : null}
        </>
      )) : <p className="sset-note lang__note">{t('people.lang.ownerOnly')}</p>}
    </section>
  );
}
