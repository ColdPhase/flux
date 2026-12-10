import { useLayoutEffect, useRef, useState } from 'react';
import { useLoaderData, useRevalidator, useSearchParams, type LoaderFunctionArgs } from 'react-router';
import { AI_PROVIDERS, type BackgroundComputeConnection } from '@flux/contracts';
import { keyUsageLine } from '../ai/connections';
import { ApiError } from '../api/client';
import { refreshAssistantModel } from '../assistant/model';
import { SettingsBack } from '../app/SettingsBack';
import { Button, Input } from '../ui';
import { listBackgroundConnections, revokeBackgroundConnection, updateBackgroundConnection } from './api';
import { budgetCents, budgetProblem, keyFailure, money } from './AddKeyForm';
import { useT } from '../i18n';
import { ConnectAiWindow } from './ConnectAiWindow';
import { GeminiSearchTerms, plainPrice, priceSourceText } from './ConnectionFields';
import './background.css';

/** Settings → AI → Your API keys: the owner's own keys, each with its one daily budget. A key is added in the Connect AI window, the one way (#1438 point 9). */
export async function aiConnectionsLoader({ request }: LoaderFunctionArgs) {
  return { connections: await listBackgroundConnections(request.signal) };
}
/**
 * Owner-only API keys (F-020 PROV-1, Connect AI #854): one or more, each with its own key and one daily budget, the only
 * limit on what runs on it. Removing a key stops what uses it, with no fallback.
 */
export function AiConnectionsSettings() {
  const initial = useLoaderData() as { connections: BackgroundComputeConnection[] };
  return <AiConnectionsPage initial={initial} />;
}

function AiConnectionsPage({ initial }: { initial: { connections: BackgroundComputeConnection[] } }) {
  const t = useT('ai');
  const [params, setParams] = useSearchParams();
  const revalidator = useRevalidator();
  const [connections, setConnections] = useState(initial.connections);
  // The Connect AI window on its API key step: from "Add a key", or from a link that asks for a key (`?new=1`, #854, #1438 point 9).
  const [adding, setAdding] = useState(params.get('new') === '1');
  const [busy, setBusy] = useState(false);
  /** The key whose Remove asks first: a deletion waits for an OK, and nothing brings a removed key back (#1424). */
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const statusRef = useRef<HTMLParagraphElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  // Focus moves once the element it names is committed (#271). A requestAnimationFrame callback
  // can run before React renders the new error or the restored button, and then focuses nothing.
  const focusAfterRender = useRef<'status' | 'error' | 'add' | null>(null);
  useLayoutEffect(() => {
    const target = focusAfterRender.current;
    const node = target === 'status' ? statusRef.current : target === 'error' ? errorRef.current : target === 'add' ? addRef.current : null;
    if (!node) return;
    focusAfterRender.current = null;
    node.focus();
  });
  // "Change" on a key in Connect AI leads here with the key named: its row comes into view.
  const shown = params.get('key');
  useLayoutEffect(() => {
    if (shown) document.getElementById(`connection-${shown}`)?.scrollIntoView({ block: 'start' });
  }, [shown]);
  const announce = (message: string) => {
    setSaved(message);
    focusAfterRender.current = 'status';
  };
  function closeWindow() {
    setAdding(false);
    if (params.has('new')) setParams((current) => { const next = new URLSearchParams(current); next.delete('new'); return next; }, { replace: true });
    focusAfterRender.current = 'add';
  }

  async function changeBudget(target: BackgroundComputeConnection, value: FormDataEntryValue | null) {
    if (busy) return;
    const budget = budgetCents(value);
    if (budget === null) { setError(budgetProblem()); focusAfterRender.current = 'error'; return; }
    setBusy(true); setError(''); setSaved('');
    try {
      const changed = await updateBackgroundConnection(target.id, { dailyBudgetCents: budget });
      setConnections((current) => current.map((item) => (item.id === changed.id ? changed : item)));
      announce(t('ai.keys.budgetSaved', { name: changed.name, amount: money(changed.dailyBudgetCents) }));
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === 'AI_BUDGET_TOO_SMALL' ? `${cause.message}.` : keyFailure(cause));
      focusAfterRender.current = 'error';
    }
    finally { setBusy(false); }
  }

  /** Keeps the key and puts the focus back on the Remove that asked. */
  function keepKey(id: string) {
    setRemoving(null);
    requestAnimationFrame(() => document.getElementById(`remove-${id}`)?.focus());
  }

  async function disconnect(target: BackgroundComputeConnection) {
    if (busy) return;
    setBusy(true); setError(''); setSaved('');
    try {
      await revokeBackgroundConnection(target.id);
      setConnections((current) => current.filter((item) => item.id !== target.id));
      announce(t('ai.keys.removed'));
    } catch (cause) { setError(keyFailure(cause)); focusAfterRender.current = 'error'; }
    finally { setBusy(false); }
  }

  return <div className="pane-scroll"><div className="pane-in sset-in background-settings">
    <SettingsBack />
    <header className="background-settings__head">
      <h2>{t('ai.keys.title')}</h2>
      {/* One short line (v0.2.1 UI audit): each key says its own budget below. */}
      <p>{t('ai.keys.privacy')}</p>
    </header>
    <p ref={statusRef} className="background-settings__saved" tabIndex={-1} role="status">{saved}</p>
    <section className="background-settings__section" aria-labelledby="background-current">
      <div className="background-settings__section-head">
        <h3 id="background-current">{t('ai.keys.section')}</h3>
        <Button ref={addRef} icon="plus" disabled={busy} onClick={() => { setAdding(true); setError(''); setSaved(''); }}>{t('ai.keys.add')}</Button>
      </div>
      {connections.length ? null : <p className="background-settings__help">{t('ai.keys.empty')}</p>}
      {error ? <p ref={errorRef} className="background-settings__error" role="alert" tabIndex={-1}>{error}</p> : null}
      <ul className="background-settings__connections">
        {connections.map((item) => <li key={item.id} id={`connection-${item.id}`} className="background-settings__connection" aria-labelledby={`connection-${item.id}-name`}>
          <div className="background-settings__connection-head">
            <h4 id={`connection-${item.id}-name`}>{item.name}</h4>
          </div>
          <p className="background-settings__usage" data-testid="key-usage">{keyUsageLine(item)}</p>
          <dl className="background-settings__metadata">
            <div><dt>{t('ai.keys.provider')}</dt><dd>{AI_PROVIDERS[item.provider].label}</dd></div>
            {/* The model's one name, as Connect AI said it (the provider's "Claude Sonnet 5.7"; release audit ffcb07c: this page said "Sonnet 5"). */}
            <div><dt>{t('ai.keys.model')}</dt><dd>{item.modelName}</dd></div>
            {item.baseUrl ? <div><dt>{t('ai.keys.endpoint')}</dt><dd>{item.baseUrl}</dd></div> : null}
            <div><dt>{t('ai.keys.price')}</dt><dd>{item.price
              ? t('ai.keys.priceLine', { price: plainPrice(item.price), source: priceSourceText(item.price, item.provider) })
              : t('ai.keys.priceUnknown')}</dd></div>
            <div><dt>{t('ai.keys.key')}</dt><dd>{t('ai.keys.ending', { last: item.keyLastFour })}</dd></div>
          </dl>
          {item.provider === 'gemini' ? <GeminiSearchTerms /> : null}
          <form className="background-settings__budget" noValidate onSubmit={(event) => { event.preventDefault(); void changeBudget(item, new FormData(event.currentTarget).get('dailyBudget')); }}>
            {/* The app's own field, not the browser's number box (#1362); a bad amount is said in the line above the keys. */}
            <Input label={t('ai.key.budgetLabel')} name="dailyBudget" inputMode="decimal" autoComplete="off" defaultValue={(item.dailyBudgetCents / 100).toFixed(2)}
              aria-describedby={`connection-${item.id}-budget`} />
            <Button type="submit" disabled={busy}>{t('ai.keys.saveBudget')}</Button>
          </form>
          <p id={`connection-${item.id}-budget`} className="background-settings__help">{t('ai.keys.budgetNote', { zone: item.timeZone })}</p>
          <div className="background-settings__actions">
            {removing === item.id ? (
              <div className="background-settings__confirm" role="group" aria-label={t('ai.keys.removeLabel', { name: item.name, last: item.keyLastFour })}
                onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); keepKey(item.id); } }}>
                <p>{t('ai.keys.removeAsk')}</p>
                <div className="background-settings__actions">
                  <Button variant="danger" size="sm" busy={busy} onClick={() => { setRemoving(null); void disconnect(item); }}>{t('ai.keys.removeKey')}</Button>
                  <Button variant="secondary" size="sm" autoFocus disabled={busy} onClick={() => keepKey(item.id)}>{t('ai.keys.keepIt')}</Button>
                </div>
              </div>
            ) : <Button id={`remove-${item.id}`} variant="quiet" size="sm" className="background-settings__remove" disabled={busy} onClick={() => setRemoving(item.id)}
              aria-label={t('ai.keys.removeLabel', { name: item.name, last: item.keyLastFour })}>{t('ai.keys.remove')}</Button>}
          </div>
          <p className="background-settings__help">{t('ai.keys.removeNote', { own: item.provider === 'openai_compatible' ? 'yes' : 'no', provider: AI_PROVIDERS[item.provider].label })}</p>
        </li>)}
      </ul>
    </section>
    {adding ? <ConnectAiWindow startAt="key" runtime={null} runtimeFailed={false} apiKeys manager={false} have={new Set()} onClose={closeWindow} onLocalClient={closeWindow}
      onConnected={(added) => {
        void listBackgroundConnections().catch(() => (added ? [added, ...connections] : connections)).then(setConnections);
        // The first key gives a person their Assistant on the server: the shell's agents and the models are read again, so Back to AI is not stale (#959).
        void revalidator.revalidate(); void refreshAssistantModel();
        closeWindow();
        announce(added ? t('ai.keys.saved', { amount: money(added.dailyBudgetCents) }) : t('ai.keys.savedPlain'));
      }} /> : null}
  </div></div>;
}
