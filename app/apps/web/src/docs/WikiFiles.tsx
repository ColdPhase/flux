import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router';
import type { EditorView } from '@codemirror/view';
import { docFileIds, filePath, looksLikePicture, type MessageFile } from '@flux/contracts';
import { FileIcon, FileRow, PhotoViewer, typeLine, useFileBytes } from '../composer/Attachments';
import { FileViewer } from '../composer/FileViewer';
import { useFileLink } from '../composer/fileLink';
import { detailLine, previewFormat } from '../composer/fileKind';
import { knownPageFiles, setPageFiles, type FileHosts, type KnownFile, type PageUploads } from '../editing/wikiFiles';
import { readPageFiles } from './api';
import './wiki-files.css';

// The pictures and files of a Wiki page (C-85, #1711), as the editor, the reader, History and an old version draw them: a picture at most the
// column's width in its own proportions with its caption under it, opening the photo viewer; a file on its own line as the message's file card
// (preview, PDF viewer or player, and Download); a file inside a sentence as a link; and a reference that is not a file of this space as its
// name and “Not available”, never a broken image.

/** A picture of the page: its bytes as the reader may read them now, radius 16, its caption under it (the editor writes the caption itself). */
export function WikiPicture({ fileId, file, caption, withCaption }: { fileId: string; file: KnownFile; caption: string; withCaption: boolean }) {
  const bytes = useFileBytes(file ? fileId : null, 'image');
  const [open, setOpen] = useState(false);
  // A search result for this picture (C-63) opens it in the viewer, as a message's photo does.
  const link = useFileLink(file ? fileId : '');
  const viewing = open || link !== null;
  const close = () => { setOpen(false); link?.close(); };
  if (file === null || bytes.status === 'denied') return <><FileMissing name={caption || 'Picture'} block />{withCaption && caption ? <span className="doc-file__caption">{caption}</span> : null}</>;
  // Bytes that are no picture a browser may draw are the file's card (#1343).
  if (file && bytes.status === 'other') return <><WikiFileCard file={file} />{withCaption && caption ? <span className="doc-file__caption">{caption}</span> : null}</>;
  const ready = bytes.status === 'ready';
  return (
    <>
      <button type="button" className="doc-file__picture" data-picture-state={ready ? 'ready' : 'loading'} disabled={!ready || !file}
        style={ready && bytes.width && bytes.height ? { aspectRatio: `${bytes.width} / ${bytes.height}`, width: `min(100%, ${bytes.width}px)` } : undefined}
        onClick={() => setOpen(true)} aria-label={`Open picture ${caption || file?.name || ''}`.trim()}>
        {ready ? <img src={bytes.url} alt={caption || file?.name || ''} width={bytes.width} height={bytes.height} decoding="async" draggable={false} /> : null}
      </button>
      {withCaption && caption ? <span className="doc-file__caption">{caption}</span> : null}
      {viewing && file ? <PhotoViewer photos={[file]} start={0} context={caption ? { caption } : undefined} onClose={close} /> : null}
    </>
  );
}

/** Another file: the message's file card, at most 420 px wide on a computer and the column's width on a phone. */
export function WikiFileCard({ file }: { file: MessageFile }) {
  return <span className="doc-file__card"><FileRow file={file} /></span>;
}

/** A file inside a sentence: its name as a link that opens its preview (or downloads a kind Flux does not preview). */
export function WikiFileLink({ file, name }: { file: MessageFile; name: string }) {
  const format = file.video ? 'video' : previewFormat(file.name, file.size);
  const [open, setOpen] = useState(false);
  if (!format) return <a className="doc-file__link" href={filePath(file.id)} download={file.name} title={typeLine(file, detailLine(file))}>{name || file.name}</a>;
  return (
    <>
      <button type="button" className="doc-file__link" onClick={() => setOpen(true)} aria-haspopup="dialog" title={typeLine(file, detailLine(file))}>{name || file.name}</button>
      {open ? <FileViewer file={file} format={format} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** A reference whose file is gone, or that is not a file of this space: the name the text gives it, and “Not available”. */
export function FileMissing({ name, block }: { name: string; block: boolean }) {
  return block
    ? <span className="doc-file__missing" role="note"><FileIcon name={name} /><span className="doc-file__missing-text"><span>{name}</span><small>Not available</small></span></span>
    : <span className="doc-file__missing doc-file__missing--inline">{name} <small>(not available)</small></span>;
}

/**
 * A search result for a page's file (C-63, C-85) opens the page with `?file=<id>`, and the file's row or picture opens its preview. A file the text
 * no longer refers to stays with the page for History, and is found by its name all the same: no row draws it, so its preview opens over the page here.
 */
export function UnshownFileLink({ docId, body }: { docId: string; body: string }) {
  const wanted = new URLSearchParams(useLocation().search).get('file')?.toLowerCase() ?? null;
  const shown = wanted !== null && docFileIds(body).includes(wanted);
  const [read, setRead] = useState<{ id: string; file: MessageFile | null } | null>(null);
  useEffect(() => {
    if (!wanted || shown || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(wanted)) return;
    const controller = new AbortController();
    readPageFiles(docId, [wanted], controller.signal).then(([found]) => { if (!controller.signal.aborted) setRead({ id: wanted, file: found ?? null }); }, () => undefined);
    return () => controller.abort();
  }, [docId, wanted, shown]);
  return !shown && read?.id === wanted && read.file ? <UnshownViewer file={read.file} /> : null;
}
function UnshownViewer({ file }: { file: MessageFile }) {
  const link = useFileLink(file.id);
  const format = file.video ? 'video' : previewFormat(file.name, file.size);
  if (!link) return null;
  if (looksLikePicture(file.name)) return <PhotoViewer photos={[file]} start={0} onClose={link.close} />;
  return format ? <FileViewer file={file} format={format} page={link.page} onClose={link.close} /> : null;
}

/** What one placed reference draws, whatever surface it is on. */
function FileMark({ kind, fileId, file, label, withCaption }: { kind: 'picture' | 'card' | 'link'; fileId: string; file: KnownFile; label: string; withCaption: boolean }) {
  if (kind === 'picture') return <WikiPicture fileId={fileId} file={file} caption={label} withCaption={withCaption} />;
  if (file === undefined) return kind === 'card' ? <span className="doc-file__card doc-file__card--loading" aria-busy="true"><FileIcon name={label} /><span>{label}</span></span> : <span>{label}</span>;
  if (file === null) return <FileMissing name={label} block={kind === 'card'} />;
  return kind === 'card' ? <WikiFileCard file={file} /> : <WikiFileLink file={file} name={label} />;
}

/** A file on its way into the page: the person's own picture (or the file's card) with its progress, waiting, or with Retry and Remove. */
function UploadPlaceholder({ uploads, uploadKey }: { uploads: PageUploads; uploadKey: string }) {
  const item = useSyncExternalStore(uploads.subscribe, () => uploads.get(uploadKey));
  if (!item) return null;
  const words = item.state === 'failed' ? item.message ?? 'The file could not be stored.'
    : item.state === 'waiting' ? (item.stored ? 'Waiting to go into the page' : 'Waiting for the connection')
      : item.state === 'queued' ? 'Waiting to upload' : `Uploading ${Math.round(item.progress * 100)}%`;
  return (
    <span className="doc-file__upload" data-upload-state={item.state} aria-live="polite">
      {item.picture && item.preview
        ? <span className="doc-file__upload-picture"><img src={item.preview} alt="" draggable={false} /></span>
        : <span className="doc-file__upload-card"><FileIcon name={item.name} /><span className="doc-file__upload-name">{item.name}</span></span>}
      <span className="doc-file__upload-line">
        {item.picture ? <span className="doc-file__upload-name">{item.name}</span> : null}
        <span role={item.state === 'failed' ? 'alert' : 'status'}>{words}</span>
        {item.state === 'failed' ? <>
          <button type="button" className="doc-file__upload-act" onClick={() => uploads.retry(item.key)}>Retry</button>
          <button type="button" className="doc-file__upload-act" onClick={() => uploads.remove(item.key)}>Remove</button>
        </> : null}
      </span>
      {item.state === 'sending' ? <span className="doc-file__progress" aria-hidden="true"><span style={{ width: `${Math.round(item.progress * 100)}%` }} /></span> : null}
    </span>
  );
}

/** The editor's pictures, files and uploads, drawn by React into the places the editor gives them. */
export function EditorFileMarks({ hosts, uploads }: { hosts: FileHosts; uploads: PageUploads }) {
  const placed = useSyncExternalStore(hosts.subscribe, hosts.get);
  return <>{placed.map(({ key, host, mark }) => createPortal(mark.kind === 'upload'
    ? <UploadPlaceholder uploads={uploads} uploadKey={mark.key} />
    : <FileMark kind={mark.kind} fileId={mark.fileId} file={mark.file} label={mark.kind === 'picture' ? mark.caption : mark.name} withCaption={false} />, host, key))}</>;
}

/**
 * The editor learns which of its references are files of the space: read when the references change (the page renders again as its text
 * changes), when the window gets focus, and again after a failed read.
 */
export function useEditorPageFiles(view: EditorView | null, docId: string) {
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') setFocusTick((value) => value + 1); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  // The view's text is outside React; the editor renders again when it changes, and the ids are read then.
  const ids = view ? docFileIds(view.state.doc.toString()) : [];
  const key = ids.join();
  useEffect(() => {
    if (!view) return;
    const wanted = key ? key.split(',') : [];
    const current = knownPageFiles(view.state);
    if (!wanted.length) { if (current.asked.size || current.files.size) view.dispatch({ effects: setPageFiles.of({ asked: new Set(), files: new Map() }) }); return; }
    const controller = new AbortController();
    let retry = 0;
    const load = () => readPageFiles(docId, wanted, controller.signal).then((files) => {
      if (controller.signal.aborted || !view.dom.isConnected) return;
      view.dispatch({ effects: setPageFiles.of({ asked: new Set(wanted), files: new Map(files.map((file) => [file.id, file])) }) });
    }, () => { if (!controller.signal.aborted) retry = window.setTimeout(() => void load(), 5000); });
    void load();
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, [view, docId, key, focusTick]);
}

/**
 * The reader's pictures and files: the server's placeholders (`span.doc-file`) in the sanitized page, drawn with the files the version
 * resolved. `html` says when the page's nodes were made again.
 */
export function ProseFiles({ root, html, files }: { root: HTMLElement | null; html: string; files: readonly MessageFile[] }): ReactNode {
  const [hosts, setHosts] = useState<{ host: HTMLElement; kind: 'picture' | 'card' | 'link'; fileId: string; label: string }[]>([]);
  useLayoutEffect(() => {
    if (!root) return;
    const found = [...root.querySelectorAll<HTMLElement>('span.doc-file[data-file-id]')].map((host) => {
      const kind = host.classList.contains('doc-file--picture') ? 'picture' as const : host.classList.contains('doc-file--card') ? 'card' as const : 'link' as const;
      // The caption or name the text gave it is kept on the node, as React replaces what it holds; it is emptied before the page is painted.
      host.dataset.label ??= host.textContent ?? '';
      host.textContent = '';
      return { host, kind, fileId: host.dataset.fileId!, label: host.dataset.label };
    });
    let gone = false;
    queueMicrotask(() => { if (!gone) setHosts(found); });
    return () => { gone = true; setHosts([]); };
  }, [root, html]);
  const byId = new Map(files.map((file) => [file.id, file]));
  return <>{hosts.map(({ host, kind, fileId, label }, index) => createPortal(
    <FileMark kind={kind} fileId={fileId} file={byId.get(fileId) ?? null} label={label} withCaption />, host, `${index}:${fileId}`))}</>;
}
