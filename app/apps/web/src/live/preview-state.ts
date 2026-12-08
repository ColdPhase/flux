import { useSyncExternalStore } from 'react';
import type { PreviewSession, PreviewSnapshot } from './preview';

const noSubscription = () => () => undefined;
const nothing = () => null;

/** The preview's devices as plain values, or `null` before the media code has loaded (#1706). */
export function usePreviewSnapshot(session: PreviewSession | null): PreviewSnapshot | null {
  return useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? nothing);
}
