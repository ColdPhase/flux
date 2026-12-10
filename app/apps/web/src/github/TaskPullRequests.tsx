import { useEffect, useId, useState } from 'react';
import {
  githubTaskRulePath, githubTaskRuleResumePath, type GithubRuleChange, type GithubRuleMode, type GithubTaskLink,
  type GithubTaskRuleView, type Project, type WorkItem,
} from '@flux/contracts';
import { ApiError, request } from '../api/client';
import { getGithubCapabilities, getGithubTaskRule, listTaskGithubLinks } from './api';
import { Button, Icon } from '../ui';
import { Select, Option } from '../ui/Select';
import { STATUS_LABEL, shortDate } from '../work/format';
import { Rich, useT, type T } from '../i18n';
import './task-pull-requests.css';

// "Let linked PRs move this task" in task Details (#74 G-1a). The rule's state and its automatic changes are part of
// the task: everyone who can read the task sees them. The linked PRs themselves (titles, links) stay behind each
// reader's own GitHub access, so a reader without it sees PR numbers only.

const EXECUTION: Record<GithubTaskLink['facts']['execution'], string> = {
  draft: 'github.task.execution.draft', checks_pending: 'github.task.execution.checksPending', checks_failed: 'github.task.execution.checksFailed',
  ready_for_review: 'github.task.execution.readyForReview', merged: 'github.task.execution.merged', closed_unmerged: 'github.task.execution.closedUnmerged',
};

function reason(t: T, change: GithubRuleChange) {
  const pr = { hasPr: change.pullNumber ? 'yes' : 'no', number: change.pullNumber ?? 0 };
  switch (change.code) {
    case 'pull_open': return t('github.task.reason.open', pr);
    case 'pull_reopened': return t('github.task.reason.reopened', pr);
    case 'check_failed': return t('github.task.reason.checkFailed', { ...pr, check: change.checkName ?? '' });
    case 'checks_passed': return t('github.task.reason.checksPassed', pr);
    case 'pull_closed': return t('github.task.reason.closed', pr);
    case 'merged_done': return t('github.task.reason.mergedDone');
    case 'merged_ready': return t('github.task.reason.mergedReady');
    case 'suspended_manual': return t('github.task.reason.manual');
    case 'suspended_access': return t('github.task.reason.access', { hasWho: change.setUpBy?.name ? 'yes' : 'no', who: change.setUpBy?.name ?? '' });
    case 'suspended_repository': return t('github.task.reason.repository');
  }
}

function failure(t: T, cause: unknown) {
  if (cause instanceof ApiError && cause.code === 'VERSION_CONFLICT') return t('github.task.error.conflict');
  if (cause instanceof ApiError && cause.code === 'GITHUB_RULE_NEEDS_REQUIRED_PR') return t('github.task.error.needsRequired');
  if (cause instanceof ApiError && cause.status === 403) return t('github.task.error.readOnly');
  if (cause instanceof ApiError && (cause.status === 404 || cause.status === 503)) return t('github.task.error.access');
  return t('github.task.error.generic');
}

type RuleTask = Pick<WorkItem, 'id' | 'version' | 'status' | 'checklist' | 'githubRule'>;

export function TaskPullRequests({ item, project, writable, reload }: { item: RuleTask; project: Project; writable: boolean; reload: () => void }) {
  const t = useT('github');
  const [links, setLinks] = useState<GithubTaskLink[]>([]);
  const [view, setView] = useState<GithubTaskRuleView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const modeId = useId();
  const hasRule = !!item.githubRule;
  // A rule change (Ready to close, a pause) keeps the task version; its own timestamp reloads the history.
  const ruleStamp = item.githubRule?.updatedAt ?? '';
  // The private PR projection needs this reader's own GitHub authorization; without it the rule still shows.
  useEffect(() => {
    const controller = new AbortController(); const { signal } = controller;
    (async () => {
      const [capabilities, rule] = await Promise.all([
        getGithubCapabilities(project.id, signal).catch(() => null),
        hasRule ? getGithubTaskRule(item.id, signal).catch(() => null) : Promise.resolve(null),
      ]);
      const pulls = capabilities?.status === 'configured' && capabilities.authorization === 'connected'
        ? await listTaskGithubLinks(item.id, signal).catch((): GithubTaskLink[] => []) : [];
      if (!signal.aborted) { setLinks(pulls); setView(rule); }
    })().catch(() => undefined);
    return () => controller.abort();
  }, [project.id, item.id, item.version, ruleStamp, hasRule]);

  const rule = item.githubRule;
  const required = links.filter((link) => link.role === 'required_output');
  if (!rule && !links.length) return null;
  const on = !!rule && rule.state !== 'off';
  const mode: GithubRuleMode = rule?.mode ?? (item.checklist.length ? 'ready' : 'complete');
  const pullUrl = new Map(links.map((link) => [link.id, link.facts.url]));

  async function send(path: string, method: 'PUT' | 'POST', body: Record<string, unknown>) {
    setBusy(true); setError('');
    try { await request(path, { method, body: { ...body, expectedVersion: item.version } }); reload(); }
    catch (cause) { setError(failure(t, cause)); if (cause instanceof ApiError && cause.status === 409) reload(); }
    finally { setBusy(false); }
  }

  return (
    <section className="details__sec wd-gh" aria-labelledby={`wd-gh-${item.id}`}>
      <h4 id={`wd-gh-${item.id}`}>{t('github.task.title')}</h4>
      {links.length ? (
        <ul className="wd-links">
          {links.map((link) => (
            <li key={link.id}>
              <a className="wd-link" href={link.facts.url} target="_blank" rel="noreferrer">
                <span>#{link.facts.number} · {link.facts.title}</span>
                <small>{t('github.task.pullMeta', { role: link.role === 'required_output' ? 'required' : 'related', execution: t(EXECUTION[link.facts.execution]) })}</small>
                <Icon name="link" size={14} />
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {rule?.state === 'suspended' ? (
        <div className="wd-gh-note" role="status">
          <p>{t('github.task.paused', { reason: rule.suspendedReason === 'manual_change' ? 'manual' : rule.suspendedReason === 'repository_unavailable' ? 'repo' : 'access', hasWho: rule.setUpBy?.name ? 'yes' : 'no', who: rule.setUpBy?.name ?? '' })}</p>
          {writable ? <Button variant="secondary" busy={busy} onClick={() => void send(githubTaskRuleResumePath(item.id), 'POST', {})}>{t('github.task.resume')}</Button> : null}
        </div>
      ) : null}
      {writable && (required.length || on) ? (
        <div className="wd-gh-rule">
          <label className="wd-gh-toggle">
            <input type="checkbox" role="switch" checked={on} disabled={busy || (!on && !required.length)}
              onChange={(event) => void send(githubTaskRulePath(item.id), 'PUT', { enabled: event.target.checked })} />
            <span>{t('github.rule.toggle')}</span>
          </label>
          <p className="wd-muted">{t('github.task.explain', { finishes: mode === 'complete' && !item.checklist.length ? 'yes' : 'no' })}</p>
          {on ? (
            <div className="wd-gh-mode">
              <label htmlFor={modeId}>{t('github.task.whenMerged')}</label>
              <Select id={modeId} value={mode} disabled={busy} onChange={(next) => void send(githubTaskRulePath(item.id), 'PUT', { enabled: true, mode: next })}>
                <Option value="ready">{t('github.task.showReady')}</Option>
                <Option value="complete">{t('github.task.markDone')}</Option>
              </Select>
            </div>
          ) : null}
          {on && rule?.setUpBy ? <p className="wd-muted">{t('github.task.setUpBy', { who: rule.setUpBy.name })}</p> : null}
        </div>
      ) : on ? <p className="wd-muted">{t('github.task.moves', { hasWho: rule?.setUpBy ? 'yes' : 'no', who: rule?.setUpBy?.name ?? '' })}</p> : null}
      {error ? <p className="wd-error" role="alert">{error}</p> : null}
      {view?.changes.length ? (
        <ol className="wd-gh-history" aria-label={t('github.task.history')}>
          {view.changes.map((change) => (
            <li key={change.id}>
              <span className="wd-gh-history__what">
                {change.from !== change.to ? <b>{STATUS_LABEL[change.to]}</b> : null}
                {change.pullNumber && pullUrl.has(change.linkId ?? '') ? <a href={pullUrl.get(change.linkId!)} target="_blank" rel="noreferrer">{reason(t, change)}</a> : reason(t, change)}
              </span>
              <small>{t('github.task.change', { hasWho: change.setUpBy?.name ? 'yes' : 'no', who: change.setUpBy?.name ?? '', date: shortDate(change.at), hasSha: change.headSha ? 'yes' : 'no', sha: change.headSha?.slice(0, 7) ?? '' })}</small>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

/** One tap finishes a task whose required PRs are all merged; it is an ordinary, versioned status change by this person. */
export function ReadyToClose({ item, writable, busy, done }: { item: Pick<WorkItem, 'githubRule'>; writable: boolean; busy: boolean; done: () => void }) {
  const t = useT('github');
  if (!item.githubRule?.readyToClose) return null;
  return (
    <div className="wd-gh-ready" role="status">
      <Icon name="check" size={14} />
      <p><Rich area="github" k="github.task.readyToClose" components={[<b />]} /></p>
      {writable ? <Button variant="primary" busy={busy} onClick={done}>{t('github.task.markDoneButton')}</Button> : null}
    </div>
  );
}
