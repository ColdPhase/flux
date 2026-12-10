import { plainMessageText, type LiveContextRef, type LivePresentationRef } from '@flux/contracts';
import { ApiError } from '../api/client';
import { getConversation } from '../conversations/api';
import { getDoc } from '../docs/api';
import { getWork } from '../work/api';
import { getProject } from '../project/api';
import { t } from '../i18n';

/**
 * Where a live session lives and what can be shown in it (#59 §3). Anchors and fragments are
 * existing Flux objects; their titles are always read through the ordinary authorized API,
 * never from the session or its presentation trace.
 */
export type AnchorKind = LiveContextRef['type'];

export interface LiveAnchor {
  projectId: string;
  context: LiveContextRef;
  /** Human title of the object, e.g. the task title or the conversation's opening line. */
  label: string;
}

/** A fragment the current view can show: its object reference and how people would call it. */
export interface Presentable {
  ref: LivePresentationRef;
  label: string;
  /** "task", "doc v4". */
  what: string;
}

/** The noun for a kind, in the language in use, read where it is drawn (a getter: callers in other files index it as before). */
export const KIND_WORD: Record<AnchorKind, string> = {
  get space() { return t('live.kind.space'); },
  get conversation() { return t('live.kind.conversation'); },
  get work() { return t('live.kind.work'); },
  get doc() { return t('live.kind.doc'); },
};

export function excerpt(text: string, max = 72) {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function anchorPath(anchor: Pick<LiveAnchor, 'projectId' | 'context'>): string {
  const { projectId, context } = anchor;
  switch (context.type) {
    case 'space': return `/projects/${projectId}`;
    case 'conversation': return `/projects/${projectId}/conversations/${context.id}`;
    case 'work': return `/projects/${projectId}/tasks?open=work:${context.id}`;
    case 'doc': return `/projects/${projectId}/docs/${context.id}`;
  }
}

/** How a call is named where it shows: a call of the space is "Call in Gesture lamp" (F-041); any other keeps its object's title. */
export function callTitle(anchor: Pick<LiveAnchor, 'context' | 'label'>): string {
  return anchor.context.type === 'space' ? t('live.title.callIn', { label: anchor.label }) : anchor.label;
}

export function sameContext(a: LiveContextRef | null | undefined, b: LiveContextRef | null | undefined) {
  return !!a && !!b && a.type === b.type && a.id === b.id;
}

/** The anchor's title through its own API; null when it is no longer readable. */
export async function anchorLabel(projectId: string, context: LiveContextRef, signal?: AbortSignal): Promise<string | null> {
  try {
    switch (context.type) {
      case 'space': return context.id === projectId ? (await getProject(context.id, signal)).name : null;
      case 'conversation': return excerpt(plainMessageText((await getConversation(context.id, signal)).firstMessageBody));
      case 'work': return (await getWork(context.id, signal)).title;
      case 'doc': {
        const doc = await getDoc(context.id, signal);
        return doc.projectId === projectId ? doc.title : null;
      }
    }
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

export interface ResolvedFragment {
  label: string;
  what: string;
  /** Where the recipient reads it; null when it cannot be opened in Flux any more. */
  path: string | null;
  /** The heading of a live Wiki page the presenter has in view (`section-N`; 0: the top), C-79. */
  section?: number;
}

/**
 * Loads a shown fragment for this recipient through the object's own API. A removed or
 * hidden target resolves to a quiet "no longer available" instead of leaking anything.
 */
export async function resolveFragment(projectId: string, ref: LivePresentationRef, signal?: AbortSignal): Promise<ResolvedFragment> {
  try {
    switch (ref.type) {
      case 'work': {
        const item = await getWork(ref.id, signal);
        const changed = item.version !== ref.version;
        return { label: item.title, what: changed ? t('live.fragment.taskChanged') : t('live.fragment.task'), path: `/projects/${projectId}/tasks?open=work:${item.id}` };
      }
      case 'material': {
        const doc = await getDoc(ref.id, signal);
        if (doc.projectId.toLowerCase() !== projectId.toLowerCase()) return { label: t('live.fragment.gone'), what: t('live.fragment.goneWhat'), path: null };
        const page = `/projects/${projectId}/docs/${doc.id}`;
        // The live page, where everyone in the call is writing, at the heading the presenter has in view (C-79, #1662).
        if (ref.section !== undefined) return { label: doc.title, what: t('live.fragment.wikiPage'), path: ref.section > 0 ? `${page}#section-${ref.section}` : page, section: ref.section };
        // A saved version, shown from History (every saved source is a page since #1508).
        const latest = doc.version === ref.version;
        return { label: doc.title, what: latest ? t('live.fragment.wikiPage') : t('live.fragment.wikiEarlier', { version: ref.version }), path: latest ? page : `${page}/versions/${ref.version}` };
      }
      case 'message':
        // Messages have no location endpoint yet; Flux does not offer showing one (#62 notes).
        return { label: t('live.fragment.aMessage'), what: t('live.fragment.message'), path: null };
    }
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) return { label: t('live.fragment.gone'), what: t('live.fragment.goneWhat'), path: null };
    throw error;
  }
}
