// The text function's shape (`T` of `../i18n`, which needs Vite and so cannot be imported by the Node unit tests of this folder).
type Translate = (key: string, values?: Record<string, string | number | Date>) => string;

/**
 * A message by key and arguments, made where the words are not known: the classes of this folder (the call's sound, the camera) run in
 * Node unit tests, which cannot import `../i18n` (it needs Vite). The place that shows it says it in the language in use (#1586, C-95).
 */
export interface Say { key: string; values?: Record<string, string | number> }

export const say = (key: string, values?: Say['values']): Say => (values ? { key, values } : { key });

export const said = (t: Translate, what: Say): string => t(what.key, what.values);

/** A device in a list: the name the browser gave it, or the words Flux made for it. */
export const deviceName = (t: Translate, device: { label: string; say?: Say }): string => (device.say ? said(t, device.say) : device.label);
