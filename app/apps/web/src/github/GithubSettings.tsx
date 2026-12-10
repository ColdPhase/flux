import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigation, useRevalidator } from 'react-router';
import type { GithubBinding, GithubCapabilities, GithubRepository, GithubRuleDefault, GithubTaskLink } from '@flux/contracts';
import { ApiError } from '../api/client';
import { bindGithubRepository, disconnectGithubAccount, disconnectGithubBinding, getGithubCapabilities, linkTaskPull, listGithubBindings, listGithubInstallations, listGithubRepositories, listTaskGithubLinks, saveGithubRuleDefault, startGithub } from './api';
import { useProjectShell, type ProjectShell } from '../project/data';
import { Button, Icon, Spinner } from '../ui';
import { Select, Option } from '../ui/Select';
import { useShellData } from '../app/data';
import { useWorkChoices } from '../work/useDetailReads';
import { WorkPagination } from '../work/WorkPagination';
import '../app/settings.css';
import './github.css';
import { Rich, formatDateTime, useT, type T } from '../i18n';
// A refusal the server worded (below 500) is shown as it is: it is the server's own text.
const failure = (t: T, cause: unknown) => cause instanceof ApiError && cause.status < 500 ? cause.message : t('github.settings.failure');
// The words of a pull request's state in this space's settings (the server's own codes stay out of the interface).
const EXECUTION: Record<GithubTaskLink['facts']['execution'], string> = {
  draft: 'github.settings.execution.draft', checks_pending: 'github.settings.execution.checksPending', checks_failed: 'github.settings.execution.checksFailed',
  ready_for_review: 'github.settings.execution.readyForReview', merged: 'github.settings.execution.merged', closed_unmerged: 'github.settings.execution.closedUnmerged',
};
const LINK_STATE: Record<GithubTaskLink['state'], string> = { current: 'github.settings.linkState.current', stale: 'github.settings.linkState.stale', unavailable: 'github.settings.linkState.unavailable' };
export function GithubSettings() {
  const shell = useProjectShell();
  const { me } = useShellData();
  // A different project gets a fresh private projection, including its pending requests.
  return shell ? <GithubProjectSettings key={`${me.user.id}:${shell.project.id}`} shell={shell} /> : null;
}
function GithubProjectSettings({ shell }: { shell: ProjectShell }) {
  const t = useT('github');
  const projectId = shell.project.id;
  const [capabilities, setCapabilities] = useState<GithubCapabilities | null>(null);
  // The default as last saved here; the link form discloses it (#74 G-1a).
  const [savedDefault, setSavedDefault] = useState<{ value: GithubRuleDefault | null } | null>(null);
  const ruleDefault = savedDefault ? savedDefault.value : capabilities?.ruleDefault ?? null;
  const [bindings, setBindings] = useState<GithubBinding[]>([]); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const loadRequest = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    loadRequest.current?.abort(); const controller = new AbortController(); loadRequest.current = controller;
    return getGithubCapabilities(projectId, controller.signal).then(async (current) => {
      try {
        const rows = current.status === 'configured' && current.authorization === 'connected'
          ? await listGithubBindings(projectId, controller.signal) : [];
        if (controller.signal.aborted) return;
        setBindings(rows); setCapabilities(current);
      } catch (cause) { if (!controller.signal.aborted) { setCapabilities(current); setBindings([]); setError(failure(t, cause)); } }
    }).catch((cause) => { if (!controller.signal.aborted) { setCapabilities(null); setBindings([]); setError(failure(t, cause)); } });
  }, [projectId, t]);
  useEffect(() => { void load(); return () => loadRequest.current?.abort(); }, [load]);
  function refresh() { setCapabilities(null); setBindings([]); setError(''); return load(); }
  async function connect(purpose: 'authorize' | 'install') {
    setBusy(true); setError('');
    try { const result = await startGithub(projectId, purpose); const url = new URL(result.url);
      if (url.origin !== 'https://github.com') throw new Error('Invalid authorization origin'); window.location.assign(url.toString());
    } catch (cause) { setError(failure(t, cause)); setBusy(false); }
  }
  async function disconnect(id: string) {
    setBusy(true); setError(''); try { await disconnectGithubBinding(id); await refresh(); }
    catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); }
  }
  return <div className="pane-scroll"><div className="pane-in github-settings">
    {/* The way back is the one of every settings sub-page, "‹ Space settings" above the title as "‹ AI" (visual review 2026-11-17 V12). */}
    <Link className="sset-back" to={`/projects/${projectId}/settings`}><Icon name="chevron-left" size={12} />{t('github.settings.back')}</Link>
    <div className="github-settings__head"><div><h2>{t('github.settings.title')}</h2><p>{t('github.settings.lead', { name: shell.project.name })}</p></div></div>
    <p className="github-settings__note">{t('github.settings.note')}</p>
    {error ? <p role="alert" className="github-settings__error">{error}</p> : null}
    {!capabilities ? error ? <Button variant="secondary" onClick={() => void refresh()}>{t('github.settings.checkAccess')}</Button> : <Spinner label={t('github.settings.loading')} /> : capabilities.status === 'unavailable'
      ? <section><h3>{t('github.settings.unavailableTitle')}</h3><p>{t('github.settings.unavailableText')}</p><Button variant="secondary" onClick={() => void refresh()}>{t('github.settings.checkAgain')}</Button></section>
      : capabilities.authorization !== 'connected'
        ? <section><h3>{capabilities.authorization === 'uncertain' ? t('github.settings.reconnectTitle') : t('github.settings.authorizeTitle')}</h3><p>{t('github.settings.authorizeText')}</p><Button busy={busy} onClick={() => void connect('authorize')}>{t('github.settings.continue')}</Button></section>
        : <>
          <div className="github-settings__actions"><Button variant="secondary" busy={busy} onClick={() => void refresh()}>{t('github.settings.refresh')}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void connect('authorize')}>{t('github.settings.reconnect')}</Button>
            {shell.project.access === 'manager' ? <Button variant="secondary" disabled={busy} onClick={() => void connect('install')}>{t('github.settings.install')}</Button> : null}
            <Button variant="secondary" disabled={busy} onClick={async () => { setBusy(true); try { await disconnectGithubAccount(); await refresh(); } catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); } }}>{t('github.settings.disconnectAccount')}</Button></div>
          <p className="github-settings__note" data-testid="github-delivery">{t('github.settings.updates', { delivery: capabilities.delivery === 'poll' ? 'poll' : 'live' })}</p>
          <section><h3>{t('github.settings.connected')}</h3>{bindings.length ? <ul className="github-settings__repos">{bindings.map((binding) => <li key={binding.id}>
            <a href={binding.url} target="_blank" rel="noreferrer">{binding.owner}/{binding.name}</a><span>{binding.private ? t('github.settings.private') : t('github.settings.public')}</span>
            {shell.project.access === 'manager' ? <Button variant="secondary" disabled={busy} onClick={() => void disconnect(binding.id)}>{t('github.settings.disconnect')}</Button> : null}</li>)}</ul> : <p>{error ? t('github.settings.unverified') : t('github.settings.noRepos')}</p>}</section>
          {shell.project.access === 'manager' ? <RepositoryPicker projectId={projectId} onBound={refresh} /> : null}
          {shell.project.access === 'manager' && bindings.length ? <RuleDefault projectId={projectId} current={ruleDefault} onSaved={(value) => setSavedDefault({ value })} /> : null}
          {bindings.length ? <PullReferences projectId={projectId} bindings={bindings} canLink ruleDefault={ruleDefault} /> : null}
        </>}
    {/* Said only where there are pull requests to link (#1372): on a server without GitHub, or before a repository is connected, it explains nothing. */}
    {capabilities?.status !== 'unavailable' && bindings.length ? <p className="github-settings__note">{t('github.settings.howItMoves')}</p> : null}
  </div></div>;
}
/** A manager's default (#74 G-1a): whoever links a required PR to a task without a rule turns its rule on. */
function RuleDefault({ projectId, current, onSaved }: { projectId: string; current: GithubRuleDefault | null; onSaved: (value: GithubRuleDefault | null) => void }) {
  const t = useT('github');
  const id = useId(); const value = current; const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function save(enabled: boolean, mode: GithubRuleDefault['mode']) {
    setBusy(true); setError('');
    try { onSaved((await saveGithubRuleDefault(projectId, enabled, mode)).ruleDefault); }
    catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); }
  }
  return <section><h3>{t('github.settings.defaultTitle')}</h3>
    <p>{t('github.settings.defaultText')}</p>
    <label className="github-settings__check"><input type="checkbox" checked={!!value} disabled={busy} onChange={(event) => void save(event.target.checked, value?.mode ?? null)} /> {t('github.settings.defaultOn')}</label>
    {value ? <div className="github-settings__form"><label htmlFor={`${id}-mode`}>{t('github.settings.whenMerged')}</label>
      <Select id={`${id}-mode`} value={value.mode ?? ''} disabled={busy} onChange={(next) => void save(true, (next || null) as GithubRuleDefault['mode'])}>
        <Option value="">{t('github.settings.modeAuto')}</Option><Option value="ready">{t('github.settings.modeReady')}</Option><Option value="complete">{t('github.settings.modeComplete')}</Option>
      </Select></div> : null}
    {error ? <p role="alert" className="github-settings__error">{error}</p> : null}
  </section>;
}
function RepositoryPicker({ projectId, onBound }: { projectId: string; onBound: () => Promise<void> }) {
  const t = useT('github');
  const id = useId(); const [installations, setInstallations] = useState<{ id: string; account: string }[]>([]); const [installation, setInstallation] = useState('');
  const [repositories, setRepositories] = useState<GithubRepository[]>([]); const [repository, setRepository] = useState(''); const [page, setPage] = useState(1); const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function listInstallations() { setBusy(true); setError(''); try { setInstallations(await listGithubInstallations(projectId)); } catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); } }
  async function listRepos(value: string, nextPage = 1) {
    setInstallation(value); setRepository(''); setRepositories([]); setMore(false); setPage(1); setError('');
    if (!value) return;
    setBusy(true);
    try { const window = await listGithubRepositories(projectId, value, nextPage); setRepositories(window.items); setMore(window.more); setPage(nextPage); }
    catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); }
  }
  async function bind(event: FormEvent) { event.preventDefault(); setBusy(true); setError(''); try { await bindGithubRepository(projectId, installation, repository); await onBound(); }
    catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); } }
  return <section><h3>{t('github.settings.addTitle')}</h3><p>{t('github.settings.addText')}</p>
    <Button variant="secondary" busy={busy} onClick={() => void listInstallations()}>{t('github.settings.chooseInstallation')}</Button>
    {installations.length ? <form onSubmit={(event) => void bind(event)} className="github-settings__form">
      <label htmlFor={`${id}-installation`}>{t('github.settings.installation')}</label><Select id={`${id}-installation`} value={installation} disabled={busy} onChange={(next) => void listRepos(next)}><Option value="">{t('github.settings.chooseAccount')}</Option>{installations.map((row) => <Option key={row.id} value={row.id}>{t('github.settings.installationOption', { account: row.account, id: row.id })}</Option>)}</Select>
      <label htmlFor={`${id}-repository`}>{t('github.settings.repository')}</label><Select id={`${id}-repository`} value={repository} disabled={busy || !installation} onChange={(next) => setRepository(next)}><Option value="">{t('github.settings.chooseRepository')}</Option>{repositories.map((row) => <Option key={row.repositoryId} value={row.repositoryId}>{t('github.settings.repositoryOption', { name: `${row.owner}/${row.name}`, private: row.private ? 'yes' : 'no' })}</Option>)}</Select>
      <div className="github-settings__actions">{page > 1 ? <Button variant="secondary" disabled={busy} onClick={() => void listRepos(installation, page - 1)}>{t('github.settings.previous')}</Button> : null}{more ? <Button variant="secondary" disabled={busy} onClick={() => void listRepos(installation, page + 1)}>{t('github.settings.more')}</Button> : null}<Button type="submit" busy={busy} disabled={!repository}>{t('github.settings.connect')}</Button></div>
    </form> : null}{error ? <p role="alert" className="github-settings__error">{error}</p> : null}
  </section>;
}
function PullReferences({ projectId, bindings, canLink, ruleDefault }: { projectId: string; bindings: GithubBinding[]; canLink: boolean; ruleDefault: GithubRuleDefault | null }) {
  const t = useT('github');
  const { me } = useShellData();
  const [search, setSearch] = useState('');
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const identityReady = navigation.state === 'idle' && revalidator.state === 'idle';
  const choices = useWorkChoices(me.user.id, projectId, identityReady ? { purpose: 'choices', choice: 'doc_refs', kind: 'work', q: search.trim() || undefined } : null);
  const canCommit = identityReady && choices.read.phase === 'ready';
  const tasks = choices.page?.items ?? [];
  // One explicitly chosen identity is private form state, never a growing page cache.
  const [chosen, setChosen] = useState<{ id: string; title: string } | null>(null);
  const id = useId(); const [task, setTask] = useState(''); const [binding, setBinding] = useState(''); const [number, setNumber] = useState('');
  const [role, setRole] = useState<'required_output' | 'related'>('required_output'); const [links, setLinks] = useState<GithubTaskLink[]>([]); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  async function openTask(value: string) { setTask(value); setChosen(tasks.find((row) => row.id === value) ?? (chosen?.id === value ? chosen : null)); setLinks([]); setError(''); if (!value) return; setBusy(true);
    try { setLinks(await listTaskGithubLinks(value)); } catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); } }
  async function link(event: FormEvent) { event.preventDefault(); setError(''); setBusy(true); try {
    await linkTaskPull(task, { bindingId: binding, number: Number(number), role }); setLinks(await listTaskGithubLinks(task));
  } catch (cause) { setError(failure(t, cause)); } finally { setBusy(false); } }
  const taskPicker = <><label htmlFor={`${id}-search`}>{t('github.settings.findTask')}</label><input id={`${id}-search`} type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
    <label htmlFor={`${id}-task`}>{t('github.settings.task')}</label><Select id={`${id}-task`} value={task} disabled={busy || choices.busy || !choices.page} onChange={(next) => void openTask(next)}><Option value="">{t('github.settings.chooseTask')}</Option>{chosen && !tasks.some((row) => row.id === chosen.id) ? <Option value={chosen.id}>{chosen.title}</Option> : null}{tasks.map((row) => <Option key={row.id} value={row.id}>{row.title}</Option>)}</Select>
    <WorkPagination {...choices} label={t('github.settings.taskChoices')} noun="tasks" />
    {choices.read.phase === 'unavailable' ? <p role="alert"><Rich area="github" k="github.settings.tasksFailed" components={[<button type="button" className="ui-link" onClick={choices.onRefresh} />]} /></p> : null}</>;
  return <section><h3>{canLink ? t('github.settings.linkTitle') : t('github.settings.linkedTitle')}</h3><p>{canLink ? t('github.settings.linkText') : t('github.settings.linkedText')}</p>
    {canLink ?
    <form onSubmit={(event) => void link(event)} className="github-settings__form">
      {taskPicker}
      <label htmlFor={`${id}-binding`}>{t('github.settings.repository')}</label><Select id={`${id}-binding`} value={binding} disabled={busy} onChange={(next) => setBinding(next)}><Option value="">{t('github.settings.chooseRepository')}</Option>{bindings.map((row) => <Option key={row.id} value={row.id}>{row.owner}/{row.name}</Option>)}</Select>
      <label htmlFor={`${id}-number`}>{t('github.settings.number')}</label><input id={`${id}-number`} type="number" min="1" required disabled={busy} value={number} onChange={(event) => setNumber(event.target.value)} />
      <label htmlFor={`${id}-role`}>{t('github.settings.relationship')}</label><Select id={`${id}-role`} value={role} disabled={busy} onChange={(next) => setRole(next as typeof role)}><Option value="required_output">{t('github.settings.requiredOutput')}</Option><Option value="related">{t('github.settings.relatedContext')}</Option></Select>
      {ruleDefault && role === 'required_output' ? <p className="github-settings__disclose" role="note">{t('github.settings.disclose')}</p> : null}
      <Button type="submit" busy={busy} disabled={!task || !binding || !number || !canCommit}>{t('github.settings.verify')}</Button>
    </form> : <div className="github-settings__form">{taskPicker}</div>}{error ? <p role="alert" className="github-settings__error">{error}</p> : null}
    {links.length ? <ul className="github-settings__pulls">{links.map((row) => <li key={row.id}><a href={row.facts.url} target="_blank" rel="noreferrer">#{row.facts.number} · {row.facts.title}</a>
      <span>{t('github.settings.pullMeta', { role: row.role === 'required_output' ? 'required' : 'related', execution: t(EXECUTION[row.facts.execution]), state: t(LINK_STATE[row.state]) })}</span>
      <span>{t('github.settings.pullFacts', { author: row.facts.author.login, sha: row.facts.headSha.slice(0, 12), date: formatDateTime(row.verifiedAt) })}</span></li>)}</ul>
      : task && !busy && !error ? <p className="github-settings__none">{t('github.settings.noPulls')}</p> : null}
  </section>;
}
