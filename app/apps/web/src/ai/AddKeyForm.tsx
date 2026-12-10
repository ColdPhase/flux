import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { AI_PROVIDERS, API_KEY_DAILY_BUDGET_CENTS, isAiProviderKind, type AiProviderKind, type BackgroundComputeConnection,
  type ConnectBackgroundComputeCommand } from '@flux/contracts';
import { ApiError } from '../api/client';
import { t, useT } from '../i18n';
import { formatNumber } from '../i18n/format';
import { Button, Input } from '../ui';
import { connectBackgroundCompute } from './api';
import { ConnectionFields } from './ConnectionFields';
import './background.css';

// The form that adds one API key with its one daily budget (F-020 PROV-1, #854): Provider and API key, then the Model once the key's models
// are read (#1218), already chosen (#1424); the Daily budget (it has a default) and the Name (optional) are behind More. The key exists
// only in its password input and the same-origin requests, never in app storage. The Connect AI window is the one place that shows it.

/** The daily budget a new key starts with, as the field shows it ("5.00"). */
const DEFAULT_BUDGET = (API_KEY_DAILY_BUDGET_CENTS.default / 100).toFixed(2);
export const money = (cents: number) => formatNumber(cents / 100, { style: 'currency', currency: 'USD' });
export const budgetProblem = () => t('ai.key.budgetProblem', { min: money(API_KEY_DAILY_BUDGET_CENTS.min), max: money(API_KEY_DAILY_BUDGET_CENTS.max) });
/** A daily budget typed in US dollars, in whole cents; null when it is not one Flux accepts. */
export function budgetCents(value: FormDataEntryValue | null): number | null {
  const cents = Math.round(Number(String(value ?? '').trim()) * 100);
  return Number.isInteger(cents) && cents >= API_KEY_DAILY_BUDGET_CENTS.min && cents <= API_KEY_DAILY_BUDGET_CENTS.max ? cents : null;
}
const modelProblem = (provider: AiProviderKind) => t(AI_PROVIDERS[provider].keylessModelList ? 'ai.key.modelProblemKeyless' : 'ai.key.modelProblemChoose');
const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } }; // i18n-skip: reads the browser's time zone, shows nothing
/** USD per 1M tokens typed by the owner, in micro-dollars; null when left empty. */
function ownerPrice(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const number = Number(text);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 1_000_000) : NaN;
}

export function keyFailure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'BACKGROUND_KEY_CUSTODY_UNAVAILABLE') return t('ai.key.failure.custody');
    // The model is refused, not the key (RT-1 rule 2, #1441): the key stays in its field for another model, so only the reason is said.
    if (error.code === 'AI_TOOLS_REQUIRED') return error.message;
    // A key its provider refused to the check (#1594: an endpoint's or OpenRouter's, which no list read first): it stays to be corrected.
    if (error.code === 'AI_KEY_REFUSED') return t('ai.key.failure.refused', { reason: error.message.replace(/\.$/, '') });
    // So is a daily budget below one request (v0.2.1 release gate, J31): the key stays in its field and only the budget changes.
    if (error.code?.startsWith('AI_BUDGET')) return t('ai.key.failure.budget', { reason: error.message.replace(/\.$/, '') });
    // Provider, model, endpoint and price refusals carry a safe, specific reason.
    if ((error.status === 400 || error.status === 422) && error.code?.startsWith('AI_')) return t('ai.key.failure.cleared', { reason: error.message.replace(/\.$/, '') });
    if (error.status === 401) return t('ai.key.failure.session');
    if (error.status === 404) return t('ai.key.failure.gone');
    if (error.status === 400) return t('ai.key.failure.values');
  }
  return t('ai.key.failure.generic');
}

/** The form as its page sees it: it can be cleared when the person backs out. */
export interface AddKeyFormHandle { reset(): void; focusFirst(): void }

export const AddKeyForm = forwardRef<AddKeyFormHandle, {
  onAdded: (added: BackgroundComputeConnection) => void;
  onCancel?: () => void;
}>(function AddKeyForm({ onAdded, onCancel }, ref) {
  const t = useT('ai');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // No provider chosen yet, or the key in the field refused (#1218, #1424): Connect waits until there is something to connect.
  const [blocked, setBlocked] = useState(true);
  // A line said about a model (Connect while the list was still being read) goes when the key is refused: no model field is on screen then.
  const onBlocked = useCallback((next: boolean) => { setBlocked(next); if (next) setError(''); }, []);
  // A key is entered (every provider needs one, an endpoint that needs none takes a placeholder): Connect waits for it, the same for all (atlas v0.2.2).
  // The field keeps no state of its own, so this follows what is typed in it and is cleared wherever the form clears it.
  const [keyEntered, setKeyEntered] = useState(false);
  // The daily budget and the name are behind More (#1424). Both stay in the form, so a closed More still sends the budget's default;
  // it opens by itself when the problem is in it.
  const [more, setMore] = useState(false);
  const [budgetText, setBudgetText] = useState(DEFAULT_BUDGET);
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const focusError = useRef(false);
  useLayoutEffect(() => {
    if (!focusError.current) return;
    focusError.current = false;
    errorRef.current?.focus();
  });
  useImperativeHandle(ref, () => ({
    reset() { formRef.current?.reset(); setError(''); setMore(false); setKeyEntered(false); setBudgetText(DEFAULT_BUDGET); },
    focusFirst() { formRef.current?.querySelector<HTMLSelectElement | HTMLButtonElement>('[name="provider"], button')?.focus({ preventScroll: true }); },
  }), []);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const chosen = String(data.get('provider') ?? '');
    if (!isAiProviderKind(chosen)) { setError(t('ai.key.chooseProvider')); return; }
    const input = ownerPrice(data.get('inputPrice'));
    const output = ownerPrice(data.get('outputPrice'));
    if (Number.isNaN(input) || Number.isNaN(output) || (input === null) !== (output === null)) {
      setError(t('ai.key.pricesNumbers')); return;
    }
    const budget = budgetCents(data.get('dailyBudget'));
    if (budget === null) { setMore(true); setError(budgetProblem()); return; }
    const name = String(data.get('connectionName') ?? '').trim();
    const model = String(data.get('model') ?? '').trim();
    // Never saved on a model nobody chose: Enter in the key field, or Connect while the models are still being read, stops here.
    if (!model) { setError(modelProblem(chosen)); return; }
    // Never saved on a model that can't be used: the daily budget prices every request, so a model no price list knows needs the
    // owner's price here, in the same step (PROV-3, #1424, #1465); 0 is a price (a server you pay for otherwise). The form asks for the
    // price (its price fields are there) exactly when the list it read does not price the model.
    if (form.elements.namedItem('inputPrice') && input === null) { setError(t('ai.key.priceProblem')); focusError.current = true; return; }
    const command: ConnectBackgroundComputeCommand = {
      ...(name ? { name } : {}),
      provider: chosen, model,
      ...(chosen === 'openai_compatible' ? { baseUrl: String(data.get('baseUrl') ?? '').trim() } : {}),
      ...(input !== null && output !== null ? { price: { inputMicrosPerMTok: input, outputMicrosPerMTok: output } } : {}),
      apiKey: String(data.get('apiKey') ?? '').trim(),
      dailyBudgetCents: budget, timeZone: browserZone(),
    };
    setBusy(true); setError('');
    // A model that cannot use tools, or a budget below one request, is refused with the key still good: the key stays in its field, so another
    // model or budget can be chosen. A refused key stays too, to be corrected where it was typed (#1594).
    let keepKey = false;
    try {
      onAdded(await connectBackgroundCompute(command));
    } catch (cause) {
      keepKey = cause instanceof ApiError && (cause.code === 'AI_TOOLS_REQUIRED' || cause.code === 'AI_KEY_REFUSED' || !!cause.code?.startsWith('AI_BUDGET'));
      if (cause instanceof ApiError && cause.code?.startsWith('AI_BUDGET')) setMore(true);
      setError(keyFailure(cause)); focusError.current = true;
    }
    finally {
      const key = form.elements.namedItem('apiKey');
      if (!keepKey && key instanceof HTMLInputElement) { key.value = ''; setKeyEntered(false); }
      command.apiKey = ''; data.delete('apiKey');
      setBusy(false);
    }
  }

  return <>
    {error ? <p id="background-connect-error" ref={errorRef} className="background-settings__error" role="alert" tabIndex={-1}>{error}</p> : null}
    <form ref={formRef} onSubmit={(event) => void connect(event)}
      onInput={(event) => { const field = event.target; if (field instanceof HTMLInputElement && field.name === 'apiKey') setKeyEntered(field.value.trim() !== ''); }}>
      <fieldset disabled={busy} className="background-settings__fields">
        <ConnectionFields disabled={busy} onBlocked={onBlocked} keyHelpId="background-key-help" />
        <div className="background-settings__more-row">
          <Button variant="quiet" size="sm" icon={more ? 'chevron-down' : 'chevron-right'} aria-label={t('ai.key.moreLabel')} aria-expanded={more} aria-controls="background-more"
            onClick={() => setMore(!more)}>{t('ai.key.more')}</Button>
          {more ? null : <span className="background-settings__help" data-testid="budget-line">{t('ai.key.budgetLine', { amount: budgetText.trim() || '?' })}</span>}
        </div>
        {/* The budget and the name side by side on the computer, so the window keeps Connect in view with More open (#1424). */}
        <div id="background-more" className="background-settings__more" hidden={!more}>
          <div className="background-settings__budget-field">
            <Input label={t('ai.key.budgetLabel')} name="dailyBudget" inputMode="decimal" autoComplete="off" defaultValue={DEFAULT_BUDGET}
              onChange={(event) => setBudgetText(event.target.value)} aria-describedby="background-budget-help" />
            <p id="background-budget-help" className="background-settings__help">{t('ai.key.budgetHelp')}</p>
          </div>
          <Input label={t('ai.key.nameLabel')} name="connectionName" autoComplete="off" maxLength={80} placeholder={t('ai.key.namePlaceholder')} />
        </div>
        {/* Cancel, then the one primary, on the right: the choose step's Cancel and Continue keep their side here (#1424). */}
        <div className="background-settings__actions background-settings__actions--end">
          {onCancel ? <Button onClick={onCancel}>{t('ai.common.cancel')}</Button> : null}
          <Button type="submit" variant="primary" busy={busy} disabled={blocked || !keyEntered}>{t('ai.key.connect')}</Button>
        </div>
      </fieldset>
    </form>
  </>;
});
