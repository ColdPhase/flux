import type { T } from '../i18n';

/**
 * A message by key and arguments, made where the words are not known: the classes of this folder (the call's sound, the camera) run in
 * Node unit tests, which cannot import `../i18n` (it needs Vite). The place that shows it says it in the language in use (#1586, C-95).
 */
export interface Say { key: string; values?: Record<string, string | number> }

export const say = (key: string, values?: Say['values']): Say => (values ? { key, values } : { key });

export const said = (t: T, what: Say): string => t(what.key, what.values);

/** A device in a list: the name the browser gave it, or the words Flux made for it. */
export const deviceName = (t: T, device: { label: string; say?: Say }): string => (device.say ? said(t, device.say) : device.label);
