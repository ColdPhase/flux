import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useRevalidator } from 'react-router';
import type { DocSummary, ObjectLink } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useT } from '../i18n';
import { Button, Input, useToast } from '../ui';
import { Select, Option } from '../ui/Select';
import { useShellActions, type AddToDocView } from '../app/shellContext';
import { addDocSection, createDoc, docUrl, getDoc, listProjectDocs } from './api';

// "Add to a Wiki page" from a decision (#112), in the Details panel. A decision is one live card, a reference line, never
// copied text (F-034). It is a new version of the page, the earlier text stays in the earlier version, and the page links back.
// Once added, the form closes back to the object, whose "In the Wiki" now lists the page, and one calm
// toast says where it went, with Open (#763 D4).

export function AddToDoc({ view }: { view: AddToDocView }) {
  const t = useT('docs');
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const toast = useToast();
  const { openDetails } = useShellActions();
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [title, setTitle] = useState(() => t('docs.addTo.defaultTitle'));
  const [attempt, setAttempt] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selectId = useId();
  const whereId = useId();
  // CW-9: a decision card goes under a heading the person picks; the end of the page by default.
  const [outline, setOutline] = useState<{ id: string; headings: string[] } | null>(null);
  const [chosenUnder, setUnder] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    listProjectDocs(view.projectId, controller.signal).then((items) => {
      setDocs(items);
      const already = items.find((doc) => view.inDocs.includes(doc.id));
      setTarget(already?.id ?? items[0]?.id ?? 'new');
    }, () => { if (!controller.signal.aborted) { setDocs([]); setTarget('new'); } });
    return () => controller.abort();
  }, [view.projectId, view.inDocs]);

  const chosen = docs?.find((doc) => doc.id === target) ?? null;
  const decisionTarget = view.from.type === 'decision' ? chosen?.id ?? null : null;
  useEffect(() => {
    if (!decisionTarget) return undefined;
    const controller = new AbortController();
    getDoc(decisionTarget, controller.signal).then((doc) => {
      setOutline({ id: decisionTarget, headings: doc.body.split('\n').map((line) => line.trim()).filter((line) => /^#{1,6}\s+\S/.test(line)) });
    }, () => undefined);
    return () => controller.abort();
  }, [decisionTarget]);
  const headings = outline && outline.id === decisionTarget ? outline.headings : [];
  const under = headings.includes(chosenUnder) ? chosenUnder : '';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || target === null) return;
    setBusy(true); setError('');
    try {
      const saved = chosen
        ? await addDocSection(chosen.id, chosen.version, view.from, attempt, under || undefined)
        : await createDoc(view.projectId, { title: title.trim() || view.from.title, from: view.from }, attempt);
      revalidator.revalidate();
      const where = chosen ? t('docs.addTo.added', { title: saved.title }) : t('docs.addTo.started', { title: saved.title });
      openDetails({ kind: view.from.type, id: view.from.id, projectId: view.projectId }, { back: 'keep' });
      toast({ message: where, tone: 'success', action: { label: t('docs.addTo.open'), onClick: () => void navigate(docUrl(view.projectId, saved.id)) } });
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'VERSION_CONFLICT') {
        setError(chosen ? t('docs.addTo.conflict', { title: chosen.title }) : t('docs.addTo.conflictPage'));
        setAttempt(crypto.randomUUID());
        setDocs(await listProjectDocs(view.projectId).catch(() => docs));
      } else if (cause instanceof ApiError && cause.status === 403) setError(t('docs.addTo.readOnly'));
      else if (cause instanceof ApiError && cause.code === 'DECISION_NOT_ACCEPTED') setError(t('docs.addTo.notAccepted'));
      else setError(cause instanceof Error ? cause.message : t('docs.addTo.failed')); // the server's own words, when it gives them
    } finally { setBusy(false); }
  }

  return (
    <form className="details wd" onSubmit={(event) => void submit(event)}>
      <h3 className="details__title">{view.from.title}</h3>
      <p className="details__lead">{t('docs.addTo.lead')}</p>
      <fieldset className="wd-form" disabled={busy || docs === null}>
        <label htmlFor={selectId}>{t('docs.kind.page')}</label>
        <Select id={selectId} value={target ?? ''} onChange={(next) => { setTarget(next); setAttempt(crypto.randomUUID()); setError(''); }}>
          {target === null ? <Option value="">{t('docs.addTo.loading')}</Option> : null}
          {(docs ?? []).map((doc) => <Option key={doc.id} value={doc.id}>{t('docs.addTo.option', { title: doc.title, linked: view.inDocs.includes(doc.id) ? 'yes' : 'no' })}</Option>)}
          <Option value="new">{t('docs.addTo.newPage')}</Option>
        </Select>
        {chosen && headings.length ? <>
          <label htmlFor={whereId}>{t('docs.addTo.where')}</label>
          <Select id={whereId} value={under} onChange={(next) => { setUnder(next); setAttempt(crypto.randomUUID()); }}>
            <Option value="">{t('docs.addTo.endOfPage')}</Option>
            {headings.map((heading, index) => <Option key={`${index}:${heading}`} value={heading}>{t('docs.addTo.under', { heading: heading.replace(/^#+\s+/, '') })}</Option>)}
          </Select>
        </> : null}
        {target === 'new' ? <Input label={t('docs.addTo.newTitle')} value={title} onChange={(event) => { setTitle(event.target.value); setAttempt(crypto.randomUUID()); }} maxLength={200} required /> : null}
      </fieldset>
      {target === null ? null : chosen ? <p className="wd-muted">{t('docs.addTo.cardGoes', { where: under ? 'section' : 'page', section: under.replace(/^#+\s+/, '') })}</p> : <p className="wd-muted">{t('docs.addTo.draft')}</p>}
      {error ? <p className="wd-error" role="alert">{error}</p> : null}
      <div className="wd-actions">
        <Button type="submit" variant="primary" busy={busy} disabled={target === null}>{!chosen ? t('docs.addTo.start') : t('docs.addTo.add')}</Button>
        {chosen ? <Link className="ui-btn ui-btn--quiet" to={docUrl(view.projectId, chosen.id)}>{t('docs.page.open')}</Link> : null}
      </div>
    </form>
  );
}

/** Docs that link to an object, from its links (the `source` of "Add to docs" or a mention). */
export function docsLinking(links: ObjectLink[], id: string) {
  const seen = new Map<string, { id: string; title: string; role: ObjectLink['role'] }>();
  for (const link of links) {
    if (link.to.id !== id || link.from.type !== 'doc') continue;
    const known = seen.get(link.from.id);
    if (!known || link.role === 'source') seen.set(link.from.id, { id: link.from.id, title: link.fromTitle, role: link.role });
  }
  return [...seen.values()];
}
