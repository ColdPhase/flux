import { useEffect, useId, useState } from 'react';
import type { CompanyHandwriting, HandwritingProblem } from '@flux/contracts';
import { useToast } from '../ui';
import { Option, Select } from '../ui/Select';
import { ApiError } from '../api/client';
import { Rich, formatNumber, useT } from '../i18n';
import { getCompanyHandwriting, problemText, setCompanyHandwriting } from './api';

const OFF = 'off';

/** What a picture costs at most, in dollars rounded up to the cent: "$0.04". */
const DOLLARS: Intl.NumberFormatOptions = { style: 'currency', currency: 'USD' };
const dollars = (micros: number) => formatNumber(Math.ceil(micros / 10_000) / 100, DOLLARS);

const PROBLEM: Record<HandwritingProblem, string> = {
  key_refused: 'people.hand.problem.keyRefused',
  budget: 'people.hand.problem.budget',
  rate_limited: 'people.hand.problem.rateLimited',
  unavailable: 'people.hand.problem.unavailable',
  price_unknown: 'people.hand.problem.priceUnknown',
  owner_gone: 'people.hand.problem.ownerGone',
};

/**
 * Settings › Company › Handwriting (C-91, #1580): which of the owner's own API keys reads the pictures OCR could not, so search finds words in handwriting.
 * Everyone in the company but a guest sees which provider receives them; only the owner picks. Off until the owner picks a key.
 */
export function CompanyHandwritingSection({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const t = useT('people');
  const [view, setView] = useState<CompanyHandwriting | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const headingId = useId();
  const noteId = useId();

  useEffect(() => {
    const controller = new AbortController();
    getCompanyHandwriting(workspaceId, controller.signal).then(setView, () => undefined);
    return () => controller.abort();
  }, [workspaceId]);
  // While pictures wait for a model, the card asks again every few seconds so the count goes down.
  const working = !!view?.reader && view.waiting > 0 && !view.problem;
  useEffect(() => {
    if (!working) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => { if (document.visibilityState !== 'hidden') getCompanyHandwriting(workspaceId, controller.signal).then(setView, () => undefined); }, 5000);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [workspaceId, working, view]);
  if (!view) return null;

  const choose = async (value: string) => {
    setBusy(true);
    try { setView(await setCompanyHandwriting(workspaceId, value === OFF ? null : value)); } catch (error) {
      toast({ message: error instanceof ApiError && error.code?.startsWith('HANDWRITING_') ? error.message : problemText(error, { workspace: workspaceName }), tone: 'danger' });
    } finally { setBusy(false); }
  };
  const usable = view.options.filter((option) => !option.unusable);
  const current = view.reader ? (view.options.find((option) => option.model === view.reader!.model && option.provider === view.reader!.provider)?.connectionId ?? OFF) : OFF;
  const blocked = !view.scansOn ? t('people.hand.noScans')
    : !view.aiOn ? t('people.hand.noAi') : null;

  return (
    <section className="details__sec hand" aria-labelledby={headingId} data-company-handwriting={workspaceId}>
      <h4 id={headingId}>{t('people.hand.title')}</h4>
      <p className="sset-note sset-note--sub hand__lead">{t('people.hand.lead')}</p>
      <div className="sset-card hand__card">
        {view.canChange ? (
          <label className="hand__field">{t('people.hand.readWithLabel')}
            <Select name="handwriting-key" aria-label={t('people.hand.readWithLabel')} value={current} disabled={busy || !!blocked} aria-describedby={noteId} onChange={(next) => void choose(next)}>
              <Option value={OFF}>{t('people.hand.off')}</Option>
              {view.options.map((option) => (
                <Option key={option.connectionId} value={option.connectionId} disabled={!!option.unusable}>
                  {t('people.hand.option', { name: option.name, provider: option.providerName, model: option.modelName, unusable: option.unusable ? 'yes' : 'no', reason: option.unusable?.replace(/\.$/, '') ?? '' })}
                </Option>
              ))}
            </Select>
          </label>
        ) : (
          <p className="hand__state" data-handwriting-state={view.reader ? 'on' : 'off'}>{view.reader ? <Rich area="people" k="people.hand.readWith" values={{ model: view.reader.modelName, provider: view.reader.providerName }} components={[<b />]} /> : t('people.hand.off')}</p>
        )}
      </div>
      <div id={noteId}>
        {blocked ? <p className="sset-note hand__note" data-handwriting-blocked="">{blocked}</p> : null}
        {!blocked && view.canChange && !usable.length ? <p className="sset-note hand__note">{t('people.hand.noModel')}</p> : null}
        {view.reader ? (
          <p className="sset-note hand__note">{t('people.hand.sent', { provider: view.reader.providerName, hasCost: view.reader.maxPictureMicros !== null ? 'yes' : 'no', cost: view.reader.maxPictureMicros !== null ? dollars(view.reader.maxPictureMicros) : '' })}</p>
        ) : !blocked ? <p className="sset-note hand__note">{t('people.hand.nothingSent')}</p> : null}
        {view.reader && view.waiting > 0 && !view.problem ? <p className="sset-note hand__note" data-handwriting-waiting={view.waiting}>
          {t('people.hand.waiting', { count: view.waiting })}</p> : null}
        {view.reader && view.problem ? <p className="sset-note hand__note" role="status" data-handwriting-problem={view.problem}>{t(PROBLEM[view.problem])}</p> : null}
        {!view.canChange ? <p className="sset-note hand__note">{t('people.hand.ownerOnly')}</p> : null}
      </div>
    </section>
  );
}
