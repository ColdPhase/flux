import { useEffect, useId, useState } from 'react';
import type { CompanyHandwriting, HandwritingProblem } from '@flux/contracts';
import { useToast } from '../ui';
import { Option, Select } from '../ui/Select';
import { ApiError } from '../api/client';
import { getCompanyHandwriting, problemText, setCompanyHandwriting } from './api';

const OFF = 'off';

/** What a picture costs at most, in dollars rounded up to the cent: "$0.04". */
const dollars = (micros: number) => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;

const PROBLEM: Record<HandwritingProblem, string> = {
  key_refused: 'The provider refused the key. Pictures wait; pick the key again once it works.',
  budget: 'The key’s daily budget is used up. Pictures wait for tomorrow.',
  rate_limited: 'The provider is busy. Flux tries again in a while.',
  unavailable: 'The provider didn’t answer. Flux tries again in a while.',
  price_unknown: 'Flux doesn’t know this model’s price, so it sends nothing. Enter the price on the key in Connect AI.',
  owner_gone: 'The owner who chose this key is no longer an owner. Pick a key of an owner.',
};

/**
 * Settings › Company › Handwriting (C-91, #1580): which of the owner's own API keys reads the pictures OCR could not, so search finds words in handwriting.
 * Everyone in the company but a guest sees which provider receives them; only the owner picks. Off until the owner picks a key.
 */
export function CompanyHandwritingSection({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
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
  const blocked = !view.scansOn ? 'This server doesn’t read text in scans and photos, so there is nothing to hand to a model.'
    : !view.aiOn ? 'This server doesn’t run AI on API keys.' : null;

  return (
    <section className="details__sec hand" aria-labelledby={headingId} data-company-handwriting={workspaceId}>
      <h4 id={headingId}>Handwriting</h4>
      <p className="sset-note sset-note--sub hand__lead">Search finds words in handwriting, such as notes, whiteboards and forms filled in by hand, when an AI model reads the pictures
        Flux couldn’t read by itself. It’s off until an owner turns it on.</p>
      <div className="sset-card hand__card">
        {view.canChange ? (
          <label className="hand__field">Pictures are read with
            <Select name="handwriting-key" aria-label="Pictures are read with" value={current} disabled={busy || !!blocked} aria-describedby={noteId} onChange={(next) => void choose(next)}>
              <Option value={OFF}>Off</Option>
              {view.options.map((option) => (
                <Option key={option.connectionId} value={option.connectionId} disabled={!!option.unusable}>
                  {option.name} · {option.providerName} · {option.modelName}{option.unusable ? ` (${option.unusable.replace(/\.$/, '')})` : ''}
                </Option>
              ))}
            </Select>
          </label>
        ) : (
          <p className="hand__state" data-handwriting-state={view.reader ? 'on' : 'off'}>{view.reader ? <>Read with <b>{view.reader.modelName}</b> · {view.reader.providerName}</> : 'Off'}</p>
        )}
      </div>
      <div id={noteId}>
        {blocked ? <p className="sset-note hand__note" data-handwriting-blocked="">{blocked}</p> : null}
        {!blocked && view.canChange && !usable.length ? <p className="sset-note hand__note">None of your keys has a model that sees pictures. Connect one in Connect AI.</p> : null}
        {view.reader ? (
          <p className="sset-note hand__note">Only pictures Flux couldn’t read, in spaces where AI is on, are sent to {view.reader.providerName}, one at a time. Never in encrypted spaces or direct messages.
            {view.reader.maxPictureMicros !== null ? ` A picture costs at most ${dollars(view.reader.maxPictureMicros)}, from the key’s daily budget.` : ''}</p>
        ) : !blocked ? <p className="sset-note hand__note">Nothing is sent to an AI provider.</p> : null}
        {view.reader && view.waiting > 0 && !view.problem ? <p className="sset-note hand__note" data-handwriting-waiting={view.waiting}>
          {view.waiting} {view.waiting === 1 ? 'picture is' : 'pictures are'} waiting to be read, earlier ones included.</p> : null}
        {view.reader && view.problem ? <p className="sset-note hand__note" role="status" data-handwriting-problem={view.problem}>{PROBLEM[view.problem]}</p> : null}
        {!view.canChange ? <p className="sset-note hand__note">Only the owner changes this.</p> : null}
      </div>
    </section>
  );
}
