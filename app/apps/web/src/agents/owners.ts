import { useEffect, useRef, useState } from 'react';
import { useLocation, useRevalidator } from 'react-router';
import { removedName, type AgentProjectOwner, type Project } from '@flux/contracts';
import { useShellData } from '../app/data';
import { whenPageLive } from '../api/pageLeaving';
import { useStreamEvents } from '../api/stream';
import { listProjectPeople } from '../project/data';

/** Agent owners from this project's current authorized audience; no workspace roster or shared cache. */
export type AgentOwners = ReadonlyMap<string, string>;
const EMPTY: AgentOwners = new Map();

/**
 * A historical author or a native row's agent may lose its access; its owner name still needs a fresh
 * authorized audience, so the projected relation only selects a current audience entry, never a name. An owner who left the company or
 * was removed is the one name the server gives, "Stefan Kowal (removed)" (`removedName`, founder decision 2026-11-17, #1424).
 */
export function agentAuthorOwner(author: { id: string; projectOwner?: AgentProjectOwner }, owners: AgentOwners): string | undefined {
  const current = owners.get(author.id);
  if (current) return current;
  const projected = author.projectOwner;
  if (projected?.removedName !== undefined) return removedName(projected.removedName);
  return projected ? owners.get(`human:${projected.id}`) : undefined;
}

export function useAgentOwners(project: Pick<Project, 'id' | 'workspaceId'> | null | undefined): AgentOwners {
  const { me } = useShellData();
  // Read again on each visit of one of the space's pages; a task or decision opened over it (`?open=`) or a thread opened beside the
  // conversation is no new visit, so the rows under a sheet are not emptied of their owners' names and drawn twice while it moves (#1689).
  const location = useLocation();
  const page = location.pathname.replace(/\/conversations\/[^/]+\/?$/, '');
  const [arrival, setArrival] = useState({ page, key: location.key });
  if (arrival.page !== page) setArrival({ page, key: location.key });
  const visit = arrival.page === page ? arrival.key : location.key;
  const revalidator = useRevalidator();
  const projectId = project?.id;
  const scope = project ? `${me.user.id}:${project.workspaceId}:${project.id}:${visit}` : null;
  const [read, setRead] = useState<{ scope: string; owners: AgentOwners } | null>(null);
  const [boundary, setBoundary] = useState({ scope, phase: revalidator.state });
  if (boundary.scope !== scope || boundary.phase !== revalidator.state) {
    setBoundary({ scope, phase: revalidator.state });
    if (read) setRead(null);
  }
  const reload = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!scope || !projectId || revalidator.state !== 'idle') return;
    let current: AbortController | null = null;
    let waiting: () => void = () => undefined;
    const start = () => {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      // An access change or failed read never leaves an obsolete owner name visible.
      setRead(null);
      void listProjectPeople(projectId, controller.signal).then((people) => {
        if (controller.signal.aborted) return;
        const owners = new Map<string, string>(people.flatMap((person) => {
          if (person.kind === 'human') return [[`human:${person.id}`, person.name] as const];
          if (person.kind !== 'agent' || !person.agentOwner) return [];
          return [[person.id, person.agentOwner.name] as const];
        }));
        setRead({ scope, owners });
      }, () => { if (!controller.signal.aborted) setRead(null); });
    };
    // A page being left starts no read (#471); one whose navigation was cancelled reads once it is live.
    const load = () => { waiting(); waiting = whenPageLive(start); };
    reload.current = load;
    load();
    window.addEventListener('focus', load);
    window.addEventListener('online', load);
    return () => {
      waiting();
      current?.abort();
      reload.current = () => undefined;
      window.removeEventListener('focus', load);
      window.removeEventListener('online', load);
    };
  }, [scope, projectId, revalidator.state]);
  useStreamEvents(me.user.id, (event) => {
    if (event.workspaceId === project?.workspaceId && !event.kind.endsWith('observed.v1') && !event.kind.endsWith('.notice.v1')) reload.current();
  }, () => reload.current());
  return boundary.scope === scope && boundary.phase === revalidator.state && revalidator.state === 'idle' && read?.scope === scope ? read.owners : EMPTY;
}
