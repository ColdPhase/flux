import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useRevalidator } from 'react-router';
import { AGENT_LIMITS, assistantModelName, groupModelsByFamily, type AgentMemoryItem, type AssistantModelGroup, type MyAgent } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useShellData } from '../app/data';
import { SettingsBack } from '../app/SettingsBack';
import { NotAvailable } from '../app/NotAvailable';
import { AskMeFirst } from '../agent-connection/AskMeFirst';
import { refreshAssistantModel, useAssistantModel } from '../assistant/model';
import { Button, Icon, Kreska, Spinner } from '../ui';
import { Option, OptionGroup, Select } from '../ui/Select';
import { readKeyModelsAgain, setKeyModelPrice } from '../ai/api';
import { modelLine } from './agentLabel';
import { addAgentMemory, deleteAgentMemory, deleteMyAgent, editAgentMemory, getAgentMemory, updateMyAgent } from './api';
import './my-agents.css';
import { writeNow } from '../ui/focusField';
import { Rich, t, useT } from '../i18n';
import { formatDate, formatNumber } from '../i18n/format';

// One agent's page (F-036 AG-1, #857; mockup AiAgents), the same for Assistant: who it is, its name and saved instructions, its Ask me
// first switch, its model behind More (it starts on its connection's default, #1419), what it remembers and Delete. Its schedules are
// only in its chat (#1419). Every field saves as it is left and shows what the server kept. Only the owner reaches this page; another
// person's agent is not found.

const failure = (cause: unknown, fallback = t('myagents.page.saveFailed')) => (cause instanceof ApiError && cause.status < 500 && cause.message ? cause.message : fallback);
const when = (iso: string) => {
  const date = new Date(iso);
  const now = new Date();
  return date.toDateString() === now.toDateString() ? t('myagents.memory.today') : formatDate(date, { day: 'numeric', month: 'short' });
};

/** "$4" from micro-dollars, for a price the owner types. */
const dollars = (value: string) => {
  const number = Number(value.trim());
  return value.trim() && Number.isFinite(number) && number >= 0 && number <= 1000 ? Math.round(number * 1_000_000) : null;
};

/** "Input $2, output $10 per 1M tokens" as the Connect AI window words a model's price, "$2 / $10" (F-026 §7: "Claude Opus 5.5 · $4 / $20"). */
const shortPrice = (note: string) => {
  const found = /^Input (\$[\d.,]+), output (\$[\d.,]+) per 1M tokens$/.exec(note);
  return found ? `${found[1]} / ${found[2]}` : note;
};

/**
 * An API key's models on an agent (CA-2, #1218): one dropdown by family, newest first, each with its price, "Price unknown, enter
 * it" (choosing it asks for the price first, then chooses it) or "no longer offered" (not choosable). A list that couldn't be
 * read says so with Try again; the saved model stays.
 */
function KeyModels({ group, chosen, agentName, onChoose, onError }: {
  group: AssistantModelGroup; chosen: string | null; agentName: string; onChoose: (model: string) => Promise<void>; onError: (cause: unknown) => void;
}) {
  const t = useT('myagents');
  const [pricing, setPricing] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const company = group.company;
  const current = chosen ? group.options.find((option) => option.id === chosen) : undefined;
  // A model its provider stopped offering is listed only on the agent that is on it: there it says why the agent is paused.
  const families = groupModelsByFamily(group.options.filter((option) => !option.retired || option.id === chosen).map((option) => ({ ...option, family: option.family ?? t('myagents.models.family') })));
  const priceFor = pricing ? group.options.find((option) => option.id === pricing) : undefined;

  async function savePrice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const inputMicros = dollars(input);
    const outputMicros = dollars(output);
    if (!pricing || inputMicros === null || outputMicros === null) { setProblem(t('myagents.models.priceProblem', { max: formatNumber(1000) })); return; }
    setBusy(true); setProblem('');
    try {
      await setKeyModelPrice(group.connection, { model: pricing, inputMicrosPerMTok: inputMicros, outputMicrosPerMTok: outputMicros });
      await onChoose(pricing);
      setPricing(null); setInput(''); setOutput('');
    } catch (cause) { onError(cause); }
    finally { setBusy(false); }
  }
  async function tryAgain() {
    setBusy(true);
    try { await readKeyModelsAgain(group.connection); await refreshAssistantModel(); }
    catch (cause) { onError(cause); }
    finally { setBusy(false); }
  }
  const listing = group.listing;
  return (
    <div className="agp__key-models">
      <Select aria-labelledby={`model-${group.connection}`} value={pricing ?? chosen ?? ''} placeholder={t('myagents.common.chooseModel')} disabled={busy}
        onChange={(next) => {
          const option = group.options.find((item) => item.id === next);
          if (!option || next === chosen) return;
          if (option.priced === false) { setPricing(next); setProblem(''); return; }
          setPricing(null);
          void onChoose(next);
        }}>
        {families.map((family) => (
          <OptionGroup key={family.family} label={family.family}>
            {family.models.map((option) => (
              <Option key={option.id} value={option.id} disabled={option.retired}>
                {t('myagents.models.option', { name: option.name, detail: option.retired ? t('myagents.models.retiredBy', { company }) : shortPrice(option.note) })}
              </Option>
            ))}
          </OptionGroup>
        ))}
      </Select>
      {current?.retired ? <p className="agp__hint" role="note">{t('myagents.models.retiredLine', { name: current.name, company, agent: agentName })}</p> : null}
      {group.options.some((option) => option.priced !== false && !option.retired) ? <p className="agp__hint">{t('myagents.models.pricesHint')}</p> : null}
      {pricing && priceFor ? (
        <form className="agp__price" onSubmit={(event) => void savePrice(event)} aria-label={t('myagents.models.priceLabel', { name: priceFor.name })}>
          <p className="agp__hint">{t('myagents.models.priceUnknown')}</p>
          <div className="agp__price-fields">
            <label>{t('myagents.models.input')}<input className="agp__input" name="inputPrice" type="number" min="0" max="1000" step="any" inputMode="decimal" required
              value={input} onChange={(event) => setInput(event.target.value)} /></label>
            <label>{t('myagents.models.output')}<input className="agp__input" name="outputPrice" type="number" min="0" max="1000" step="any" inputMode="decimal" required
              value={output} onChange={(event) => setOutput(event.target.value)} /></label>
          </div>
          {problem ? <p className="agp__hint" role="alert">{problem}</p> : null}
          <div className="agp__price-actions">
            <Button type="submit" busy={busy}>{t('myagents.models.savePrice')}</Button>
            <Button variant="quiet" onClick={() => { setPricing(null); setProblem(''); }}>{t('myagents.common.cancel')}</Button>
          </div>
        </form>
      ) : null}
      {listing && (listing.state === 'unavailable' || listing.state === 'key_refused') ? (
        <p className="agp__hint agp__listing" role="status">
          {listing.state === 'key_refused' ? t('myagents.models.keyRefused', { company }) : t('myagents.models.unreadable', { company })}
          <Button variant="link" size="sm" busy={busy} onClick={() => void tryAgain()}>{t('myagents.common.tryAgain')}</Button>
        </p>
      ) : null}
    </div>
  );
}

/** A plan with at most this many models keeps them as segments (the few of a Claude plan); more, the app's Select (#1332). */
const PLAN_SEGMENTS = 4;

/**
 * A plan's models on an agent (CA-2, #1332): exactly what the signed-in CLI lists, in its order and under its names. Up to four stay
 * segments; more, or an agent on a model the plan stopped offering, get the app's Select, where that model reads "no longer offered by
 * Claude" and cannot be chosen, with the line that says the agent is paused. A plan whose list was never read says so.
 */
function PlanModelChoice({ group, chosen, agentName, onChoose }: { group: AssistantModelGroup; chosen: string | null; agentName: string; onChoose: (model: string) => void }) {
  const t = useT('myagents');
  // A model the plan's list does not hold at all (a list read after a new sign-in, or a Codex model Flux has not reviewed) is no longer offered
  // either: the agent is paused on it just the same (#1332), so it reads the same way.
  // The CLI's own default (no model, or the engine's label) is never one of them.
  const offered = group.options.filter((option) => !option.retired);
  const listed = chosen ? group.options.find((option) => option.id === chosen) : undefined;
  const unlisted = !listed && !!chosen && chosen !== 'claude-code' && chosen !== 'codex' && chosen !== 'antigravity' && offered.length > 0;
  const current = unlisted ? { id: chosen, name: assistantModelName(chosen), note: '', retired: true } : listed;
  const options = unlisted ? [...group.options, current!] : group.options;
  if (!group.options.length) return <p className="agp__hint" role="note">{t('myagents.models.notRead')}</p>;
  if (offered.length <= PLAN_SEGMENTS && !current?.retired) {
    return (
      <div className="seg seg--wrap" role="radiogroup" aria-labelledby={`model-${group.connection}`}>
        {offered.map((option, index) => {
          const on = chosen === option.id;
          // With none on (the CLI's own default), the first is the one the keyboard reaches.
          const reached = on || (index === 0 && !offered.some((item) => item.id === chosen));
          return (
            <button key={option.id} type="button" role="radio" className="seg__b" aria-checked={on} tabIndex={reached ? 0 : -1} data-model={option.id} data-connection={group.connection}
              onClick={() => { if (!on) onChoose(option.id); }}>{option.name}</button>
          );
        })}
      </div>
    );
  }
  return (
    <div className="agp__key-models">
      <Select aria-labelledby={`model-${group.connection}`} value={chosen ?? ''} placeholder={t('myagents.common.chooseModel')} onChange={(next) => { if (next !== chosen) onChoose(next); }}>
        {options.filter((option) => !option.retired || option.id === chosen).map((option) => (
          <Option key={option.id} value={option.id} disabled={option.retired}>{option.retired ? t('myagents.models.option', { name: option.name, detail: t('myagents.models.retiredBy', { company: group.company }) }) : option.note ? t('myagents.models.option', { name: option.name, detail: option.note }) : option.name}</Option>
        ))}
      </Select>
      {current?.retired ? <p className="agp__hint" role="note">{t('myagents.models.retiredLine', { name: current.name, company: group.company, agent: agentName })}</p> : null}
    </div>
  );
}

export function AgentPage() {
  const t = useT('myagents');
  const { agentId = '' } = useParams();
  const { agents } = useShellData();
  const agent = agents.find((item) => item.id === agentId);
  if (!agent) {
    return <NotAvailable title={t('myagents.common.missing')} back={{ to: '/settings/agents', label: t('myagents.page.back') }} />;
  }
  return <AgentSettings key={agent.id} agent={agent} />;
}

function AgentSettings({ agent }: { agent: MyAgent }) {
  const t = useT('myagents');
  const { choice, failed: modelFailed } = useAssistantModel();
  const [retryingModels, setRetryingModels] = useState(false);
  const revalidator = useRevalidator();
  const navigate = useNavigate();
  const [name, setName] = useState(agent.name);
  const [instructions, setInstructions] = useState(agent.instructions);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const [more, setMore] = useState(false);

  const group = choice?.groups.find((item) => item.connection === agent.model.connection);
  // An agent uses "your AI" (#1424): the connection is named only for a person who has several; an agent with none to use says so. Said only
  // of a connection that was read: while the read is pending or has failed, the line says nothing about it.
  const several = (choice?.groups.length ?? 0) > 1;
  const uses = !choice ? 'none' : group ? (several ? 'label' : 'ai') : 'needs';
  const picked = group?.options.find((option) => option.id === agent.model.model);
  // Opus and the Claude limit are named only to someone whose Claude plan offers Opus (#1173); an API key spends its own budget.
  const opus = !!choice?.groups.some((item) => item.account === 'claude_plan' && item.options.some((option) => option.id === 'opus'));
  // The model in words beside More ("Sonnet · Claude plan"). More opens by itself while the agent is paused on a model that is no longer offered,
  // as the Model below reads it (a retired model, or a plan's model its list does not hold, #1332), so the line that says so is in view.
  const model = modelLine(agent, choice);
  const chosen = agent.model.model;
  const paused = !!group && (picked ? !!picked.retired
    : group.account !== 'api_key' && !!chosen && chosen !== 'claude-code' && chosen !== 'codex' && chosen !== 'antigravity' && group.options.some((option) => !option.retired));
  const showModel = more || paused;

  async function save(change: Parameters<typeof updateMyAgent>[1], message: string) {
    setError('');
    try {
      await updateMyAgent(agent.id, change);
      await Promise.all([revalidator.revalidate(), refreshAssistantModel()]);
      setSaved(message);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaved(''), 2500);
    } catch (cause) {
      setError(failure(cause));
      // What the server kept is what shows.
      setName(agent.name); setInstructions(agent.instructions);
    }
  }
  const saveName = () => { const next = name.trim(); if (!next) { setName(agent.name); return; } if (next !== agent.name) void save({ name: next }, t('myagents.page.saved')); else setName(next); };
  const saveInstructions = () => { if (instructions !== agent.instructions) void save({ instructions }, t('myagents.page.saved')); };

  async function readModelsAgain() {
    setRetryingModels(true);
    try { await refreshAssistantModel(); } finally { setRetryingModels(false); }
  }
  // A part of the page that could not be loaded says so in its own place, with Try again (F-026 "A place that could not be loaded").
  const modelsFailed = modelFailed ? (
    <p className="nset__error" role="alert"><Icon name="alert" size={14} />{t('myagents.page.modelsFailed')}
      <Button variant="link" size="sm" busy={retryingModels} onClick={() => void readModelsAgain()}>{t('myagents.common.tryAgain')}</Button></p>
  ) : null;

  async function remove() {
    setDeleting(true); setError('');
    try {
      await deleteMyAgent(agent.id);
      await Promise.all([revalidator.revalidate(), refreshAssistantModel()]);
      navigate('/settings/agents', { replace: true });
    } catch (cause) { setError(failure(cause, t('myagents.page.deleteFailed'))); setDeleting(false); }
  }

  return (
    <div className="pane-scroll"><div className="pane-in nset agp" data-agent-page={agent.id}>
      <SettingsBack />
      <header className="agp__head">
        <Kreska size={40} hue={agent.colour} />
        <div className="agp__who">
          <h2 className="agp__name">{agent.name}</h2>
          <p className="agp__sub">{t('myagents.page.sub', { uses, label: group?.label ?? '' })}</p>
        </div>
        <Link className="ui-btn ui-btn--primary agp__message" to={`/agents/${agent.id}`}>{t('myagents.page.message', { name: agent.name })}</Link>
      </header>
      <span className="nset__saved agp__saved" role="status" aria-live="polite">{saved ? <><Icon name="check" size={14} />{saved}</> : null}</span>

      <section className="sset-card agp__card" aria-label={t('myagents.page.settings')}>
        <label className="agp__label" htmlFor="agent-name">{t('myagents.page.name')}</label>
        <input id="agent-name" className="agp__input" value={name} maxLength={80} autoComplete="off" onChange={(event) => setName(event.target.value)}
          onBlur={saveName} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />

        <label className="agp__label" htmlFor="agent-instructions">{t('myagents.page.instructions')}</label>
        <textarea id="agent-instructions" className="agp__input agp__text" rows={5} value={instructions} maxLength={AGENT_LIMITS.instructions} onChange={(event) => setInstructions(event.target.value)}
          onBlur={saveInstructions} placeholder={t('myagents.page.instructionsPlaceholder')} />

        <div className="agp__ask"><AskMeFirst connectionId={agent.connectionId} initial={agent.mayDo} /></div>
      </section>
      {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}

      <div className="agp__more">
        {/* Named apart from the header's ⋯ More, which a screen reader lists beside it; the visible word starts the name (WCAG 2.5.3). */}
        <Button variant="quiet" size="sm" icon={showModel ? 'chevron-down' : 'chevron-right'} aria-label={t('myagents.page.moreLabel')} aria-expanded={showModel} aria-controls="agent-more" onClick={() => setMore(!showModel)}>{t('myagents.page.more')}</Button>
        {showModel || !choice ? null : <span className="agp__hint" data-agent-model="">{t('myagents.page.modelLine', { needs: model.needsConnection ? 'yes' : 'no', name: model.name, hasConnection: model.connection ? 'yes' : 'no', connection: model.connection })}</span>}
      </div>
      {showModel ? null : modelsFailed}
      {showModel ? (
      <section className="sset-card agp__card" id="agent-more" aria-label={t('myagents.page.more')}>
        <p className="agp__label" id="agent-model">{t('myagents.page.model')}{opus ? <span className="agp__hint">{t('myagents.page.opusHint')}</span> : null}</p>
        {choice?.groups.length ? (
          <div className="agp__models" role="group" aria-labelledby="agent-model">
            {choice.groups.map((item) => (
              <div key={item.connection} className="agp__model-group">
                {/* A person with one connection has nothing to choose between: its name is not asked or shown (#1424). */}
                <span className={several ? 'agp__group-name' : 'ui-vh'} id={`model-${item.connection}`}>{item.label}</span>
                {item.account === 'api_key' ? (
                  <KeyModels group={item} chosen={agent.model.connection === item.connection ? agent.model.model : null} agentName={agent.name}
                    onChoose={(model) => save({ connection: item.connection, model }, t('myagents.page.modelChanged'))} onError={(cause) => setError(failure(cause))} />
                ) : (
                  <PlanModelChoice group={item} chosen={agent.model.connection === item.connection ? agent.model.model : null} agentName={agent.name}
                    onChoose={(model) => void save({ connection: item.connection, model }, t('myagents.page.modelChanged'))} />
                )}
              </div>
            ))}
            {picked && picked.seesPictures === false ? <p className="agp__hint" role="note">{t('myagents.page.noPictures', { name: picked.name })}</p> : null}
          </div>
        ) : modelsFailed ?? <p className="nset__note"><Rich area="myagents" k="myagents.page.connectFirst" components={[<Link key="back" className="ui-link" to="/settings/agents" />]} /></p>}
      </section>
      ) : null}

      <Remembers agent={agent} />

      <div className="agp__delete">
        {confirming ? (
          <div className="details__confirm" role="group" aria-label={t('myagents.page.deleteLabel', { name: agent.name })}>
            <p>{t('myagents.page.deleteAsk', { name: agent.name })}</p>
            <div className="aset__actions">
              <Button variant="danger" busy={deleting} onClick={() => void remove()}>{t('myagents.page.deleteLabel', { name: agent.name })}</Button>
              <Button variant="quiet" onClick={() => setConfirming(false)}>{t('myagents.page.keep')}</Button>
            </div>
          </div>
        ) : (
          <>
            <Button variant="quiet" className="agp__delete-btn" onClick={() => setConfirming(true)}>{t('myagents.page.deleteLabel', { name: agent.name })}</Button>
            <span className="agp__hint">{t('myagents.page.deleteHint')}</span>
          </>
        )}
      </div>
    </div></div>
  );
}

/** What the agent remembers: only what its owner told it, each item with where it came from. Edit changes or deletes it. */
function Remembers({ agent }: { agent: MyAgent }) {
  const t = useT('myagents');
  const [items, setItems] = useState<AgentMemoryItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // A read that failed leaves the list unread (never an empty one: "Nothing yet." would be false) and says so, with Try again (#1424).
  useEffect(() => {
    const controller = new AbortController();
    getAgentMemory(agent.id, controller.signal).then((list) => { setItems(list); setFailed(false); }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [agent.id, attempt]);

  const stop = () => { setEditing(null); setAdding(false); setText(''); setError(''); };
  async function submit(event: FormEvent) {
    event.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true); setError('');
    try {
      if (editing) {
        const next = await editAgentMemory(agent.id, editing, { body });
        setItems((list) => (list ?? []).map((item) => (item.id === next.id ? next : item)));
      } else {
        const next = await addAgentMemory(agent.id, { body });
        setItems((list) => [...(list ?? []), next]);
      }
      stop();
    } catch (cause) { setError(failure(cause)); }
    finally { setBusy(false); }
  }
  async function remove(item: AgentMemoryItem) {
    setBusy(true); setError('');
    try {
      await deleteAgentMemory(agent.id, item.id);
      setItems((list) => (list ?? []).filter((other) => other.id !== item.id));
      stop();
    } catch (cause) { setError(failure(cause, t('myagents.page.deleteFailed'))); }
    finally { setBusy(false); }
  }
  const form = (
    <form className="agp__memory-form" onSubmit={(event) => void submit(event)}>
      <label className="ui-vh" htmlFor="memory-text">{t('myagents.memory.label', { name: agent.name })}</label>
      <textarea id="memory-text" className="agp__input agp__text" rows={2} value={text} maxLength={AGENT_LIMITS.memoryItem} autoFocus={writeNow} onChange={(event) => setText(event.target.value)} />
      <div className="aset__actions">
        <Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>{t('myagents.common.save')}</Button>
        {editing ? <Button variant="danger" disabled={busy} onClick={() => void remove(items!.find((item) => item.id === editing)!)}>{t('myagents.common.delete')}</Button> : null}
        <Button variant="secondary" onClick={stop}>{t('myagents.common.cancel')}</Button>
      </div>
      {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
    </form>
  );
  return (
    <section className="agp__remembers" aria-labelledby="agent-remembers">
      <div className="agp__remembers-head">
        <h3 className="sset-sub agp__h" id="agent-remembers">{t('myagents.memory.title')}</h3>
        <span className="agp__hint">{t('myagents.memory.hint', { name: agent.name })}</span>
        {items && !adding && !editing ? <Button variant="quiet" size="sm" onClick={() => { setAdding(true); setText(''); }}>{t('myagents.memory.add')}</Button> : null}
      </div>
      {items === null && !failed ? <p className="sset-note"><Spinner label={t('myagents.memory.loading')} /></p> : null}
      {failed ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{t('myagents.memory.failed')}
        <Button variant="link" size="sm" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }}>{t('myagents.common.tryAgain')}</Button></p> : null}
      {adding ? <div className="sset-card agp__memory-edit">{form}</div> : null}
      {items?.length ? (
        <ul className="sset-card agp__memory" aria-label={t('myagents.memory.list', { name: agent.name })}>
          {items.map((item) => (
            <li key={item.id} className="sset-row agp__item" data-memory-item={item.id}>
              {editing === item.id ? form : (
                <>
                  <span className="sset-row__b">
                    <span className="sset-row__t agp__item-text">{item.body}</span>
                    <span className="sset-row__s">{item.source} · {when(item.createdAt)}</span>
                  </span>
                  <Button variant="quiet" size="sm" aria-label={t('myagents.memory.editLabel', { body: item.body })} onClick={() => { setEditing(item.id); setAdding(false); setText(item.body); setError(''); }}>{t('myagents.memory.edit')}</Button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : items && !adding ? <p className="sset-note">{t('myagents.memory.empty')}</p> : null}
    </section>
  );
}
