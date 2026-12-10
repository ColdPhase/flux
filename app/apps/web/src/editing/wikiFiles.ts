import { EditorSelection, Facet, StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, Direction, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import * as Y from 'yjs';
import { docFileMarkdown, looksLikePicture, type MessageFile, type PageFile } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { loadFileLimits } from '../api/files';
import { t } from '../i18n';
import { storePageFile } from '../composer/api';
import { sizeLimit, tooBig } from '../composer/draft';
import { pastedFiles } from '../composer/paste';
import { syntax } from './livePreview';
import { ownLine } from './fileLine';

// Pictures and files in a Wiki page (C-85, #1711), as the editor draws and takes them. The text keeps the reference exactly:
// `![caption](flux:file/<id>)` is a picture with its caption written under it, `[Name.pdf](flux:file/<id>)` alone on its line is the
// file card, and the same link inside a sentence is a link. A pasted, dropped or chosen file is a local placeholder at its place, with its
// progress, until it is stored; only then does its reference enter the shared text, on a line of its own, as one step Undo takes back.

const FILE_URL = /^flux:file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** What the page knows of a reference's file: `undefined` until the page has read it, `null` when it is not a file of this space. */
export type KnownFile = MessageFile | null | undefined;
/** A picture, a card or a link is drawn by React (`WikiFiles.tsx`) in the place its widget gives it; so is an upload's placeholder. */
export type FileMarkSpec =
  | { kind: 'picture'; fileId: string; file: KnownFile; caption: string }
  | { kind: 'card' | 'link'; fileId: string; file: KnownFile; name: string }
  | { kind: 'upload'; key: string };
export class FileHosts {
  private hosts = new Map<HTMLElement, { key: string; mark: FileMarkSpec }>();
  private listeners = new Set<() => void>();
  private snapshot: { key: string; host: HTMLElement; mark: FileMarkSpec }[] = [];
  private next = 0;
  add(host: HTMLElement, mark: FileMarkSpec) { this.hosts.set(host, { key: `f${this.next++}`, mark }); this.emit(); }
  remove(host: HTMLElement) { if (this.hosts.delete(host)) this.emit(); }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get = () => this.snapshot;
  private emit() {
    this.snapshot = [...this.hosts].map(([host, value]) => ({ host, ...value }));
    for (const listener of this.listeners) listener();
  }
}

/**
 * The files of the space the page's references name, as the page last read them: `asked` are the ids that read was about, so a reference
 * someone has just written is “being read”, never “Not available”, until the next read answers for it.
 */
export interface KnownFiles { asked: ReadonlySet<string>; files: ReadonlyMap<string, MessageFile> }
export const setPageFiles = StateEffect.define<KnownFiles>();
const knownFiles = StateField.define<KnownFiles>({
  create: () => ({ asked: new Set(), files: new Map() }),
  update: (value, transaction) => transaction.effects.reduce((current, effect) => (effect.is(setPageFiles) ? effect.value : current), value),
});
export const knownPageFiles = (state: EditorState) => state.field(knownFiles);
const known = (state: EditorState, fileId: string): KnownFile => {
  const field = state.field(knownFiles);
  return field.files.get(fileId) ?? (field.asked.has(fileId) ? null : undefined);
};
/** A stored page file as a reference shows it. */
const shownFile = (file: PageFile): MessageFile => ({ id: file.id, name: file.name, size: file.size,
  ...(file.pages !== undefined ? { pages: file.pages } : {}), ...(file.rows !== undefined ? { rows: file.rows } : {}),
  ...(file.durationMs !== undefined ? { durationMs: file.durationMs } : {}), ...(file.video !== undefined ? { video: file.video } : {}),
  ...(file.noText ? { noText: true as const } : {}) });
const sameFile = (a: KnownFile, b: KnownFile) => a === b || (!!a && !!b && a.id === b.id && a.name === b.name && a.size === b.size && a.video === b.video);

/** A widget whose place React fills; its size follows what React draws there (a picture's bytes arrive later). */
const observers = new WeakMap<HTMLElement, ResizeObserver>();
class FileWidget extends WidgetType {
  constructor(readonly mark: FileMarkSpec, readonly hosts: FileHosts, readonly block: boolean) { super(); }
  eq(other: FileWidget) {
    const a = this.mark, b = other.mark;
    if (a.kind !== b.kind || this.block !== other.block) return false;
    if (a.kind === 'upload' || b.kind === 'upload') return a.kind === 'upload' && b.kind === 'upload' && a.key === b.key;
    return a.fileId === b.fileId && sameFile(a.file, b.file) && ('caption' in a ? a.caption : a.name) === ('caption' in b ? b.caption : b.name);
  }
  toDOM(view: EditorView) {
    const host = document.createElement('span');
    host.className = `doc-file doc-file--${this.mark.kind}${this.block ? ' doc-file--block' : ''}`;
    if (this.mark.kind !== 'upload') host.dataset.fileId = this.mark.fileId;
    host.contentEditable = 'false';
    this.hosts.add(host, this.mark);
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => view.requestMeasure());
      observer.observe(host);
      observers.set(host, observer);
    }
    return host;
  }
  destroy(dom: HTMLElement) { observers.get(dom)?.disconnect(); observers.delete(dom); this.hosts.remove(dom); }
  get estimatedHeight() { return this.mark.kind === 'picture' ? 240 : this.mark.kind === 'link' ? -1 : 56; }
  /** Its own controls (open, Download, Retry) take the clicks; the keyboard reaches the text by moving onto its line. */
  ignoreEvent() { return true; }
}

/** The reference's target while its line is written: the name stays text, the target reads as a file. */
class FileWord extends WidgetType {
  eq() { return true; }
  toDOM() { const span = document.createElement('span'); span.className = 'editing-ref'; const word = t('editing.file.word'); span.textContent = word; span.setAttribute('aria-label', `(${word})`); return span; }
  ignoreEvent() { return false; }
}

/** "Add a caption" under a picture without one, while the caret is on its line. */
class CaptionHint extends WidgetType {
  eq() { return true; }
  toDOM() { const span = document.createElement('span'); span.className = 'cm-md-caption-hint'; span.textContent = t('editing.file.caption'); span.setAttribute('aria-hidden', 'true'); return span; }
}

interface FileNode { kind: 'picture' | 'link'; node: SyntaxNode; fileId: string; open: SyntaxNode; close: SyntaxNode }
/** A Link or an Image node that refers to a page's file, with its marks. */
function fileNode(state: EditorState, node: SyntaxNode): FileNode | null {
  if (node.name !== 'Link' && node.name !== 'Image') return null;
  const marks: SyntaxNode[] = [];
  let url: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'LinkMark') marks.push(child);
    else if (child.name === 'URL') url = child;
  }
  const open = marks[0], close = marks[1];
  if (!open || !close || !url || open.from !== node.from) return null;
  const match = FILE_URL.exec(state.doc.sliceString(url.from, url.to));
  return match ? { kind: node.name === 'Image' ? 'picture' : 'link', node, fileId: match[1]!.toLowerCase(), open, close } : null;
}
const labelOf = (state: EditorState, file: FileNode) => state.doc.sliceString(file.open.to, file.close.from).replace(/\\(.)/g, '$1');
/** A link alone on its line (in a paragraph) is the file card; a picture is a block wherever it is. */
function aloneOnLine(state: EditorState, node: SyntaxNode) {
  const line = state.doc.lineAt(node.from);
  return line.text.trim() === state.doc.sliceString(node.from, node.to).trim() && node.parent?.name === 'Paragraph';
}

/** Whether the selection touches [from, to] while the person writes here (an editor without focus is the page as it reads). */
function touches(state: EditorState, view: EditorView, from: number, to: number) {
  return view.hasFocus && state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

/**
 * Where an upload's placeholder is drawn: mapped through every change of the text, as the shared text's changes reach the editor. Where its
 * reference goes is the upload's Yjs relative position (`PageUploads`), which stays with the text around it whoever writes there.
 */
export interface UploadPlace { key: string; at: number; order: number }
const uploadPlaces = StateEffect.define<{ add?: UploadPlace[]; move?: { keys: string[]; at: number }; remove?: string }>();
const placesField = StateField.define<UploadPlace[]>({
  create: () => [],
  update(value, transaction) {
    if (transaction.docChanged) value = value.map((place) => ({ ...place, at: transaction.changes.mapPos(place.at, 1) }));
    for (const effect of transaction.effects) {
      if (!effect.is(uploadPlaces)) continue;
      const { add, move, remove } = effect.value;
      if (add) value = [...value, ...add];
      if (move) value = value.map((place) => (move.keys.includes(place.key) ? { ...place, at: Math.min(move.at, transaction.newDoc.length) } : place));
      if (remove) value = value.filter((place) => place.key !== remove);
    }
    return value;
  },
});

/** The page's drawing of its pictures, files and uploads in the visible part of the text. */
function build(view: EditorView, hosts: FileHosts) {
  const state = view.state;
  const all: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const tree = state.field(syntax).tree;
  const line = (position: number, className: string) => all.push(Decoration.line({ class: className }).range(state.doc.lineAt(position).from));
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({ from, to, enter(entered) {
      const file = fileNode(state, entered.node);
      if (!file) return entered.name !== 'Link' && entered.name !== 'Image';
      const { node, fileId, open, close } = file;
      const label = labelOf(state, file);
      if (file.kind === 'picture') {
        // The picture stands where `![` was, the caption is the line's text under it, and the reference after it is hidden: the caret writes the
        // caption in place, and never lands inside the marks.
        line(node.from, 'cm-md-file cm-md-picture');
        const selected = state.selection.ranges.some((range) => range.from <= node.from && range.to >= node.to && !range.empty);
        if (selected) line(node.from, 'cm-md-file--selected');
        const picture = Decoration.replace({ widget: new FileWidget({ kind: 'picture', fileId, file: known(state, fileId), caption: label }, hosts, true) });
        all.push(picture.range(open.from, open.to)); atomic.push(picture.range(open.from, open.to));
        const rest = Decoration.replace({});
        all.push(rest.range(close.from, node.to)); atomic.push(rest.range(close.from, node.to));
        if (!label.trim() && touches(state, view, node.from, node.to)) all.push(Decoration.widget({ widget: new CaptionHint(), side: 1 }).range(open.to));
        return false;
      }
      const active = touches(state, view, node.from, node.to);
      if (active) {
        // The name is text while its line is written; its target is one unit that reads as a file.
        all.push(Decoration.mark({ class: 'cm-md-link' }).range(open.to, close.from));
        const word = Decoration.replace({ widget: new FileWord() });
        all.push(word.range(close.from, node.to)); atomic.push(word.range(close.from, node.to));
        return false;
      }
      const card = aloneOnLine(state, node);
      if (card) line(node.from, 'cm-md-file cm-md-file-card');
      const drawn = Decoration.replace({ widget: new FileWidget({ kind: card ? 'card' : 'link', fileId, file: known(state, fileId), name: label }, hosts, card) });
      all.push(drawn.range(node.from, node.to)); atomic.push(drawn.range(node.from, node.to));
      return false;
    } });
  }
  // An upload waits where its file will go, in the order the files were given.
  const places = [...state.field(placesField)].sort((a, b) => a.at - b.at || a.order - b.order);
  for (const place of places) all.push(Decoration.widget({ widget: new FileWidget({ kind: 'upload', key: place.key }, hosts, true), side: 1 }).range(place.at));
  return { all: Decoration.set(all, true), atomic: Decoration.set(atomic, true) };
}

function drawing(hosts: FileHosts) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    constructor(view: EditorView) { ({ all: this.decorations, atomic: this.atomic } = build(view, hosts)); }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged
        || update.startState.field(knownFiles) !== update.state.field(knownFiles) || update.startState.field(placesField) !== update.state.field(placesField)
        || update.startState.field(syntax) !== update.state.field(syntax)) {
        ({ all: this.decorations, atomic: this.atomic } = build(update.view, hosts));
      }
      // The page takes input again (a reconnect, a room opened afresh): files stored meanwhile go in now.
      if (update.startState.readOnly && !update.state.readOnly) { const uploads = update.state.facet(uploadsFacet); queueMicrotask(() => uploads?.flush()); }
    }
  }, {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
  });
}

/** The picture whose caption starts (or ends) at `position`: Backspace and Delete there take the picture as a whole, in two steps. */
function pictureAround(state: EditorState, position: number, edge: 'start' | 'end') {
  let found: FileNode | null = null;
  state.field(syntax).tree.iterate({ from: Math.max(0, position - 2), to: Math.min(state.doc.length, position + 2), enter(entered) {
    if (found) return false;
    const file = fileNode(state, entered.node);
    if (file?.kind === 'picture' && (edge === 'start' ? file.open.to === position : file.close.from === position)) found = file;
    return !found;
  } });
  return found as FileNode | null;
}
/**
 * One arrow step over a hidden range (a picture's mark, or the reference after its caption) is taken by the editor, not the browser: the
 * browser has nothing to move over inside what is not drawn and leaves the caret where it was, so the caption could not be reached by key.
 */
function stepOver(atomic: (view: EditorView) => DecorationSet | undefined, right: boolean, extend: boolean) {
  return (view: EditorView) => {
    const selection = view.state.selection, range = selection.main;
    if (selection.ranges.length > 1 || (!extend && !range.empty)) return false;
    const head = range.head, forward = right === (view.textDirectionAt(head) === Direction.LTR);
    let target = -1;
    atomic(view)?.between(forward ? head : head - 1, forward ? head + 1 : head, (from, to) => {
      if (forward ? from === head : to === head) target = forward ? to : from;
    });
    if (target < 0) return false;
    view.dispatch({ selection: extend ? EditorSelection.range(range.anchor, target) : EditorSelection.cursor(target), scrollIntoView: true, userEvent: 'select' });
    return true;
  };
}
function selectPicture(edge: 'start' | 'end') {
  return (view: EditorView) => {
    const range = view.state.selection.main;
    if (!range.empty || view.state.selection.ranges.length > 1 || view.state.readOnly) return false;
    const picture = pictureAround(view.state, range.head, edge);
    if (!picture) return false;
    // The first Backspace selects the picture (it shows its ring), the second removes it; Undo brings it back, and its file stays.
    view.dispatch({ selection: EditorSelection.range(picture.node.from, picture.node.to), userEvent: 'select' });
    return true;
  };
}

/** One file given to the page, from the moment it is pasted, dropped or chosen until its reference is in the text (or the person removes it). */
export interface PageUpload {
  key: string;
  file: File;
  name: string;
  picture: boolean;
  state: 'queued' | 'sending' | 'waiting' | 'failed';
  progress: number;
  /** Why it failed, in the server's words (the operator's number for a file over the cap). */
  message: string | null;
  /** The person's own copy of a picture, shown until the stored one takes its place. */
  preview: string | null;
  uploadId: string;
  stored: PageFile | null;
  batch: string;
}

/**
 * The page's uploads: each file is sent through the page's own upload (`POST /api/v1/docs/:docId/files`), one at a time, and its reference
 * is written into the text once it is stored. Offline it waits and says so; a refused or failed one keeps its place with Retry and Remove and
 * leaves nothing in the text.
 */
export class PageUploads {
  private items = new Map<string, PageUpload>();
  private listeners = new Set<() => void>();
  private running = false;
  private order = 0;
  private view: EditorView | null = null;
  private readonly online = () => {
    for (const item of this.items.values()) if (item.state === 'waiting' && !item.stored) this.patch(item.key, { state: 'queued' });
    void this.pump();
    this.flush();
  };
  // Closes the text's current Undo step (the shared text's own history); set by the editor with its text.
  private boundary: () => void = () => {};
  // The page's shared text, and each upload's place in it as a Yjs relative position: where its reference goes once the file is stored.
  private text: Y.Text | null = null;
  private anchors = new Map<string, Y.RelativePosition>();
  constructor(readonly docId: string) {}
  /** The editor this page's files go into; the connection's return is listened to only while there is one. */
  attach(view: EditorView | null) {
    if (view && !this.view) window.addEventListener('online', this.online);
    if (!view && this.view) window.removeEventListener('online', this.online);
    this.view = view;
  }
  /** The text the page writes into and the Undo step boundary of its history. A text bound afresh (a room opened again) anchors the uploads where they are drawn. */
  bind(text: Y.Text | null, boundary: () => void) {
    this.boundary = boundary;
    if (text === this.text) return;
    this.text = text;
    this.anchors.clear();
    for (const place of this.view?.state.field(placesField) ?? []) this.anchor(place.key, place.at);
  }
  private anchor(key: string, at: number) {
    if (this.text) this.anchors.set(key, Y.createRelativePositionFromTypeIndex(this.text, Math.max(0, Math.min(at, this.text.length))));
  }
  /** Where the upload's reference goes now: its relative position in the shared text (its drawn place only while no text is bound). */
  private where(key: string, drawn: number) {
    const relative = this.anchors.get(key), text = this.text;
    const absolute = relative && text?.doc ? Y.createAbsolutePositionFromRelativePosition(relative, text.doc) : null;
    return absolute && absolute.type === text ? absolute.index : drawn;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get = (key: string) => this.items.get(key) ?? null;
  private emit() { for (const listener of this.listeners) listener(); }
  private patch(key: string, change: Partial<PageUpload>) {
    const item = this.items.get(key);
    if (!item) return;
    this.items.set(key, { ...item, ...change });
    this.emit();
  }

  /** Takes these files at `at` (in the given order, one after another); false when the page does not take input now. */
  add(files: readonly File[], at: number): boolean {
    const view = this.view;
    if (!view || view.state.readOnly || !files.length) return false;
    const batch = crypto.randomUUID();
    const places: UploadPlace[] = [];
    for (const file of files) {
      const key = crypto.randomUUID();
      const picture = looksLikePicture(file.name);
      this.items.set(key, { key, file, name: file.name, picture, state: 'queued', progress: 0, message: null, preview: picture ? URL.createObjectURL(file) : null,
        uploadId: crypto.randomUUID(), stored: null, batch });
      places.push({ key, at: Math.min(at, view.state.doc.length), order: this.order++ });
    }
    view.dispatch({ effects: uploadPlaces.of({ add: places }) });
    for (const place of places) this.anchor(place.key, place.at);
    this.emit();
    void loadFileLimits().finally(() => this.pump());
    return true;
  }

  retry(key: string) {
    const item = this.items.get(key);
    if (!item || item.state !== 'failed') return;
    this.patch(key, { state: item.stored ? 'waiting' : 'queued', message: null, progress: 0 });
    if (item.stored) this.flush(); else this.pump();
  }

  remove(key: string) {
    const item = this.items.get(key);
    if (!item || item.state === 'sending') return;
    if (item.preview) URL.revokeObjectURL(item.preview);
    this.items.delete(key);
    this.anchors.delete(key);
    this.view?.dispatch({ effects: uploadPlaces.of({ remove: key }) });
    this.emit();
  }

  destroy() {
    window.removeEventListener('online', this.online);
    for (const item of this.items.values()) if (item.preview) URL.revokeObjectURL(item.preview);
    this.items.clear();
    this.anchors.clear();
  }

  /** Sends the queued files one at a time: the page holds one large arrival at once. */
  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = [...this.items.values()].find((item) => item.state === 'queued');
        if (!next) break;
        if (!navigator.onLine) { this.patch(next.key, { state: 'waiting' }); continue; }
        if (next.file.size > sizeLimit(next.name)) { this.patch(next.key, { state: 'failed', message: tooBig(next.name) }); continue; }
        this.patch(next.key, { state: 'sending', progress: 0 });
        try {
          const stored = await storePageFile(this.docId, next.uploadId, next.file, (progress) => this.patch(next.key, { progress }));
          if (!this.items.has(next.key)) continue;
          this.patch(next.key, { stored, state: 'waiting', progress: 1 });
          this.place(next.key);
        } catch (cause) {
          if (!this.items.has(next.key)) continue;
          if (cause instanceof NetworkError && !navigator.onLine) this.patch(next.key, { state: 'waiting' });
          else this.patch(next.key, { state: 'failed', message: failure(cause) });
        }
      }
    } finally { this.running = false; }
  }

  /** Writes stored files' references into the text, where the page takes input. */
  flush() { for (const item of this.items.values()) if (item.stored && item.state === 'waiting') this.place(item.key); }

  private place(key: string) {
    const view = this.view, item = this.items.get(key);
    if (!view || !item?.stored) return;
    // A page that does not take input now (a reconnect) keeps the stored file waiting; it goes in when the page takes input again.
    if (view.state.readOnly) return;
    const place = view.state.field(placesField).find((candidate) => candidate.key === key);
    if (!place) return;
    const markdown = docFileMarkdown(item.stored, item.picture);
    const change = ownLine(view.state.doc, this.where(key, place.at), markdown);
    const length = view.state.doc.length;
    // The reference is one step of its own for Undo: what was typed before it and after it stays apart from it. The page knows its file at once.
    const files = view.state.field(knownFiles);
    const shown = { asked: new Set([...files.asked, item.stored.id]), files: new Map(files.files).set(item.stored.id, shownFile(item.stored)) };
    this.boundary();
    view.dispatch({ changes: { from: change.from, insert: change.insert }, effects: [uploadPlaces.of({ remove: key }), setPageFiles.of(shown)], userEvent: 'input.file' });
    this.boundary();
    if (view.state.doc.length === length) {
      // The page refused the text (its size, or text still waiting to be shared): the file is stored, and Retry writes its reference again.
      if (!view.state.field(placesField).some((candidate) => candidate.key === key)) view.dispatch({ effects: uploadPlaces.of({ add: [{ ...place }] }) });
      this.patch(key, { state: 'failed', message: t('editing.file.pageRefused') });
      return;
    }
    // The next files of the same paste or drop go after this one.
    const rest = [...this.items.values()].filter((other) => other.batch === item.batch && other.key !== key).map((other) => other.key);
    if (rest.length) {
      view.dispatch({ effects: uploadPlaces.of({ move: { keys: rest, at: change.end } }) });
      for (const other of rest) this.anchor(other, change.end);
    }
    if (item.preview) URL.revokeObjectURL(item.preview);
    this.items.delete(key);
    this.anchors.delete(key);
    this.emit();
  }
}

function failure(cause: unknown) {
  if (cause instanceof NetworkError) return t('editing.file.unreachable');
  if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) return t('editing.file.cannotAdd');
  return cause instanceof ApiError ? cause.message : t('editing.file.notStored');
}

const uploadsFacet = Facet.define<PageUploads, PageUploads | null>({ combine: (values) => values[0] ?? null });

/**
 * Adds files to the page at `at` (the caret by default), each on a line of its own, as a paste or a drop does: what the “/” menu's
 * Image or file calls (#1709). False when the page takes no input now.
 */
export function insertFileIntoPage(view: EditorView, files: readonly File[], at = view.state.selection.main.head): boolean {
  return view.state.facet(uploadsFacet)?.add(files, at) ?? false;
}

/** Opens the system's file picker (on a phone: Photos, Camera or Files) and adds what is chosen at the caret. */
export function pickFilesForPage(view: EditorView) {
  const at = view.state.selection.main.head;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])];
    input.remove();
    if (files.length) insertFileIntoPage(view, files, at);
    view.focus();
  }, { once: true });
  document.body.append(input);
  input.click();
}

/**
 * The page's pictures and files: their drawing, the paste and drop of files, and the keys that take a picture whole. `uploads` sends them;
 * `hosts` receives the places React fills.
 */
export function wikiFiles(hosts: FileHosts, uploads: PageUploads): Extension {
  const plugin = drawing(hosts);
  const atomic = (view: EditorView) => view.plugin(plugin)?.atomic;
  return [
    knownFiles, placesField, uploadsFacet.of(uploads), plugin,
    EditorView.domEventHandlers({
      paste(event, view) {
        if (view.state.readOnly) return false;
        const files = pastedFiles(event.clipboardData);
        if (!files.length) return false;
        event.preventDefault();
        return insertFileIntoPage(view, files);
      },
      dragover(event, view) {
        if (view.state.readOnly || ![...(event.dataTransfer?.types ?? [])].includes('Files')) return false;
        event.preventDefault();
        return false;
      },
      drop(event, view) {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!files.length) return false;
        // A file dropped on a page that takes no input is not opened by the browser either.
        event.preventDefault();
        if (view.state.readOnly) return true;
        const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
        insertFileIntoPage(view, files, at);
        return true;
      },
    }),
    keymap.of([{ key: 'Backspace', run: selectPicture('start') }, { key: 'Delete', run: selectPicture('end') },
      { key: 'ArrowLeft', run: stepOver(atomic, false, false), shift: stepOver(atomic, false, true) },
      { key: 'ArrowRight', run: stepOver(atomic, true, false), shift: stepOver(atomic, true, true) }]),
  ];
}
