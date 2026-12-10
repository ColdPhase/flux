import { useCallback, useRef } from 'react';
import { ME_PATH, type WorkItem, type WorkRowProjection, type WorkStatus } from '@flux/contracts';
import { ApiError, NetworkError, request } from '../api/client';
import { useShellData } from '../app/data';
import { noteChange, useToast, useToastScope } from '../ui';
import { t } from '../i18n';
import type { MeResponse } from '../api/auth';
import { undoTaskCreation, updateWork } from './api';
import { STATUS_LABEL, taskNumber } from './format';

// One-tap task state (F-026 S9): the state glyph, or the keys 1-5, change a task's state; a toast says so
// and offers Undo (the key Z), which restores the previous state through the same versioned command.

/** Keys 1-5 in the order of the glyphs in the final design. */
export const STATE_KEYS: Record<string, WorkStatus> = { '1': 'open', '2': 'in_progress', '3': 'blocked', '4': 'done' };

/** A tap on the glyph moves work forward: To do, Doing, Done, then back to To do; Blocked goes on to Doing. */
export const nextStatus = (status: WorkStatus): WorkStatus =>
  status === 'open' ? 'in_progress' : status === 'in_progress' ? 'done' : status === 'blocked' ? 'in_progress' : 'open';

export type StateTarget = Pick<WorkRowProjection, 'id' | 'number' | 'title' | 'status' | 'blocker' | 'version'> & Partial<Pick<WorkRowProjection, 'waitingFor' | 'waitingOn' | 'dropped' | 'cameOfIt'>>; // i18n-skip: a type or a handler, not text

/** A state named in a sentence, as its column is: "moved to Doing", "back to To do" (#868). */
const word = (status: WorkStatus) => STATUS_LABEL[status];

/** A calm sentence for a refused or failed change; the view then shows the stored state. */
export function changeError(error: unknown, item: Pick<StateTarget, 'number' | 'title'>) {
  const name = { number: taskNumber(item), title: item.title };
  if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') return t('work.change.conflict', name);
  if (error instanceof ApiError && error.code === 'TASK_PREREQUISITES_UNMET') return t('work.change.prerequisites', name);
  if (error instanceof ApiError && error.status === 404) return t('work.change.gone', name);
  if (error instanceof ApiError && error.status === 403) return t('work.change.readOnly');
  if (error instanceof NetworkError) return t('work.change.offline', name);
  return t('work.change.failed', name);
}

/**
 * The one phrasing of a state change, on the board, the list and the panel (#763 C2), the same for every state (personas-27): "#4 moved to
 * Blocked", "#7 moved to Done".
 */
export const stateWords = (item: Pick<StateTarget, 'number'>, status: WorkStatus) => t('work.change.moved', { number: taskNumber(item), state: word(status) });

/** What Undo sends to put a task back as it was before a state change: a put-back blocker and person are not said again. */
export function restoreOf(item: Pick<StateTarget, 'status' | 'blocker'> & Partial<Pick<StateTarget, 'waitingFor' | 'waitingOn' | 'dropped' | 'cameOfIt'>>) { // i18n-skip: a type or a handler, not text
  // Every Undo is a restore: what it puts back is not said again, and the conversation line of the move it undoes goes (personas-26).
  // Leaving Done clears "dropped" and its line, so they go back with the state (#868).
  return { status: item.status, ...(item.status === 'blocked' && item.blocker ? { blocker: item.blocker } : {}),
    ...(item.status === 'blocked' && item.waitingFor ? { waitingFor: { kind: 'human' as const, id: item.waitingFor.id } } : {}),
    ...(item.status === 'blocked' && item.waitingOn ? { waitingOn: { kind: item.waitingOn.kind, id: item.waitingOn.id } } : {}),
    ...(item.status === 'done' && item.dropped ? { dropped: true } : {}), ...(item.status === 'done' && item.cameOfIt ? { cameOfIt: item.cameOfIt } : {}),
    restore: true as const };
}

/**
 * Changes a task's state and shows "#6 done" with Undo. `saved` receives each stored result (the change and its undo)
 * so the caller can show it before its own reads catch up. Resolves to the stored task, or null when refused.
 * `offer` shows the same toast for a change the caller stored itself (a drag or "Move to…" on the board).
 */
export function useStateChanges(saved: (item: WorkItem) => void, done: () => void) {
  const toast = useToast();
  const { me } = useShellData();
  const userId = me.user.id;
  const sessionId = me.session.id;
  const currentScope = useToastScope();
  // A toast and its Undo outlive the page, not the session: whatever completes or is pressed after the
  // account changed (or ended) does nothing and shows nothing of the earlier person's.
  const sameSession = useCallback(async () => {
    if (!currentScope()) return false;
    try {
      const active = await request<MeResponse>(ME_PATH);
      return currentScope() && active.user.id === userId && active.session.id === sessionId;
    } catch (cause) {
      // Only a definite ended session retires this last known identity. A network
      // or server failure must keep the actual state-change error/success visible.
      return currentScope() && !(cause instanceof ApiError && cause.status === 401);
    }
  }, [currentScope, sessionId, userId]);
  const busy = useRef(new Set<string>());
  const offer = useCallback((item: StateTarget, stored: WorkItem, status: WorkStatus) => {
    toast({
      message: stateWords(item, status), tone: 'neutral', mascot: status === 'done' ? 'wink' as const : undefined,
      action: {
        label: t('work.undo'), key: 'Z',
        onClick: () => {
          const back = restoreOf(item);
          void (async () => {
            if (!(await sameSession())) return;
            try {
              const restored = await updateWork(stored, back, crypto.randomUUID());
              if (!(await sameSession())) return;
              noteChange(restored.id);
              saved(restored);
              toast({ message: t('work.change.back', { number: taskNumber(item), state: word(item.status) }) });
            } catch (cause) {
              if (await sameSession()) toast({ message: changeError(cause, item), tone: 'danger' });
            } finally {
              done();
            }
          })();
        },
      },
    });
  }, [saved, done, toast, sameSession]);
  const change = useCallback(async (item: StateTarget, status: WorkStatus): Promise<WorkItem | null> => {
    if (status === item.status || busy.current.has(item.id)) return null;
    busy.current.add(item.id);
    try {
      const stored = await updateWork(item, { status }, crypto.randomUUID());
      if (!(await sameSession())) return null;
      noteChange(stored.id);
      saved(stored);
      offer(item, stored, status);
      return stored;
    } catch (cause) {
      if (await sameSession()) toast({ message: changeError(cause, item), tone: 'danger' });
      return null;
    } finally {
      busy.current.delete(item.id);
      done();
    }
  }, [saved, done, toast, sameSession, offer]);
  return { change, offer };
}

/** The state change alone (the list, the glyph, the keys): see `useStateChanges`. */
export function useStateChange(saved: (item: WorkItem) => void, done: () => void) {
  return useStateChanges(saved, done).change;
}

/** Said on the window when a task's creation was undone (`{ workId }`) or a proposal withdrawn (`{ decisionId }`, #1424 L) from its toast: a panel showing it closes (`AppLayout`). */
export const WORK_CREATION_UNDONE_EVENT = 'flux:work-creation-undone';

/**
 * The toast after a person creates a task (#763 B1, principle 6): "Task #13 created" with Undo (Z) on every create
 * path, while the server says this reader may still undo the creation. Undo is the #238 creation Undo: the task stays
 * as read-only history and leaves the board, counts and choosers. A window that created it passes `another`: "Another task" then
 * follows Undo (#1235), so entering several tasks is one step each, with no switch to remember.
 */
export function useCreatedToast(done?: () => void) {
  const toast = useToast();
  const currentScope = useToastScope();
  return useCallback((item: WorkItem, another?: () => void) => {
    const message = t('work.created.toast', { number: taskNumber(item) });
    const next = another ? { label: t('work.created.another'), onClick: another } : undefined;
    if (!item.creationUndo?.eligible) { toast({ message, tone: 'success', timeout: next ? 8000 : 4000, ...(next ? { action: next } : {}) }); return; }
    const commandId = crypto.randomUUID();
    toast({
      message, tone: 'neutral', ...(next ? { also: next } : {}),
      action: {
        label: t('work.undo'), key: 'Z',
        onClick: () => {
          void (async () => {
            try {
              await undoTaskCreation(item, commandId);
              // An undone creation closes the task's panel when it shows that task (audit 3274a05 P3 4): a panel that only said "Creation
              // undone" three times was left. The shell closes it; focus goes where closing gives it back (F-026 §4).
              window.dispatchEvent(new CustomEvent(WORK_CREATION_UNDONE_EVENT, { detail: { workId: item.id } }));
              if (currentScope()) toast({ message: t('work.created.undone', { number: taskNumber(item) }) });
            } catch (cause) {
              if (!currentScope()) return;
              toast({ tone: 'danger', message: cause instanceof ApiError && cause.status === 409
                ? t('work.created.stays', { number: taskNumber(item) }) : changeError(cause, item) });
            } finally { done?.(); }
          })();
        },
      },
    });
  }, [toast, currentScope, done]);
}
