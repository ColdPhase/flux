import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { drawablePictureType, filePath, pictureBounds, type MessageFile, type MessageReferenceCard } from '@flux/contracts';
import { readFileBytes } from '../api/files';
import { formatDateTime, useT } from '../i18n';
import { Icon, trapTab, type IconName } from '../ui';
import { detailLine, extensionOf, fileKind, fileLabel, fileSize, fileWord, looksLikePhoto, playTime, previewFormat, type FileKind } from './fileKind';
import { FileViewer } from './FileViewer';
import { VideoFrame } from './VideoFrame';
import { useFileLink } from './fileLink';
import { MessageReferences } from './References';
import './attachments.css';
import { useBackLayer } from '../ui/backLayer';

// Files, references and photos inside the message (#348, F-026 §6). Every byte is read through the
// ordinary download route, which checks the reader's current access on each request.

export { fileSize };

/** The page icon with its folded corner: the pictogram below the fold and the mono label under it (PDF on an inverted band). */
export function FileIcon({ name, size = 28 }: { name: string; size?: number }) {
  const kind = fileKind(name);
  const label = fileLabel(name);
  const band = kind === 'pdf';
  return (
    <svg className={`file-icon file-icon--${kind}`} data-kind={kind} width={size * 0.8} height={size} viewBox="0 0 24 30" aria-hidden="true">
      <path className="file-icon__page" d="M4.5 1.25h10.25l6 6V27.5a1.25 1.25 0 01-1.25 1.25h-15a1.25 1.25 0 01-1.25-1.25v-25a1.25 1.25 0 011.25-1.25z" />
      <path className="file-icon__fold" d="M14.75 1.25V6a1.25 1.25 0 001.25 1.25h4.75" />
      <g className="file-icon__glyph">{PICTOGRAM[kind]}</g>
      {band ? <rect className="file-icon__band" x="3.25" y="21.5" width="17.5" height="6" /> : null}
      <text className={`file-icon__label${band ? ' is-band' : ''}`} x="12" y="26.4" textAnchor="middle" fontSize="4.6">{label}</text>
    </svg>
  );
}

const PICTOGRAM: Record<FileKind, React.ReactNode> = {
  pdf: <path d="M8 10.5h8M8 13.25h8M8 16h5" />, // i18n-skip: SVG path data, not words
  document: <path d="M8 10.5h8M8 13.25h8M8 16h5" />, // i18n-skip: SVG path data, not words
  table: <><rect x="7" y="9.5" width="10" height="8" rx="1" /><path d="M7 12.2h10M7 14.8h10M10.3 9.5v8M13.7 9.5v8" /></>, // i18n-skip: SVG path data, not words
  sheet: <><rect x="7" y="9.5" width="10" height="8" rx="1" /><path d="M7 12.2h10M7 14.8h10M10.3 9.5v8M13.7 9.5v8" /></>, // i18n-skip: SVG path data, not words
  markdown: <path d="M6.75 17v-6.5l2.5 3 2.5-3V17M15.5 10.5V17M13.5 15l2 2 2-2" />, // i18n-skip: SVG path data, not words
  code: <path d="M9.5 10.5L7 13.5l2.5 3M14.5 10.5l2.5 3-2.5 3M12.8 10l-1.6 7" />, // i18n-skip: SVG path data, not words
  archive: <><path d="M12 8.25v.9M12 10.15v.9M12 12.05v.9" /><rect x="10.6" y="13.75" width="2.8" height="3.75" rx=".8" /></>, // i18n-skip: SVG path data, not words
  audio: <path d="M7 12.75v1.5M9 11v5M11 9.5v8M13 11.25v4.5M15 10v7M17 12.25v2.5" />, // i18n-skip: SVG path data, not words
  video: <><rect x="7" y="9.5" width="10" height="8" rx="2" /><path d="M11 11.5v4l3-2z" /></>, // i18n-skip: SVG path data, not words
  image: <><rect x="7" y="9.5" width="10" height="8" rx="1.5" /><path d="M7.5 16.75l3-3 2.25 2.25 1.5-1.5 2.25 2.25" /><circle cx="14.4" cy="11.9" r=".9" /></>, // i18n-skip: SVG path data, not words
  other: null, // i18n-skip: SVG path data, not words
};

export const typeLine = (file: { name: string; size: number }, detail?: string) => [fileWord(fileKind(file.name)), detail, fileSize(file.size)].filter(Boolean).join(' · ');

/**
 * One stored file: icon, name, "type · size" and Download. A file Flux can preview (C-60) opens the viewer from its name and keeps
 * Download as its own button; any other file's whole row downloads under its name. A video is everywhere a large frame that plays in place (C-61,
 * #1761): where the message has the ⋯ menu (`framed`) its Download is in that menu, and anywhere else (a task's comments, a decision's discussion, a
 * Wiki page's file card) the frame carries a Download icon of its own.
 */
export function FileRow({ file, framed = false }: { file: MessageFile; framed?: boolean }) {
  return file.video ? <VideoRow file={file} download={!framed} /> : <PlainFileRow file={file} />;
}

/** The frame's poster, when the sender's browser drew one, read through the access-checked route. */
function VideoRow({ file, download }: { file: MessageFile; download: boolean }) {
  const poster = useFileBytes(file.poster ?? null, 'image');
  return <VideoFrame file={file} download={download} poster={poster.status === 'ready' ? { url: poster.url, width: poster.width, height: poster.height } : null} />;
}

function PlainFileRow({ file }: { file: MessageFile }) {
  const t = useT('composer');
  // A video is one because the server read its bytes (C-61), not because of its name; its poster, when the sender's browser drew one,
  // stands in for the page icon. (A place without a message menu keeps this row: a task's comments, a decision's, a Wiki page's file.)
  const format = file.video ? 'video' : previewFormat(file.name, file.size);
  const [clicked, setClicked] = useState(false);
  // A search result for this file (C-63) opens its preview too, at the page that matched.
  const link = useFileLink(file.id);
  const open = clicked || link !== null;
  const setOpen = (on: boolean) => { setClicked(on); if (!on) link?.close(); };
  const poster = useFileBytes(file.video && file.poster ? file.poster : null, 'image');
  if (format) return (
    <div className="file-row file-row--preview" data-file-kind={fileKind(file.name)} data-video={file.video || undefined}>
      <button type="button" className="file-row__open" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={t(file.video ? 'composer.video.play' : 'composer.file.preview', { name: file.name })}>
        {file.video && poster.status === 'ready'
          ? <span className="file-row__poster"><img src={poster.url} alt="" draggable={false} /><span className="file-row__play"><Icon name="play" size={14} /></span></span>
          : <FileIcon name={file.name} />}
        <span className="file-row__text"><span className="file-row__name">{file.name}</span><small>{typeLine(file, detailLine(file))}</small></span>
      </button>
      <a className="file-row__act" href={filePath(file.id)} download={file.name} data-tip={t('composer.file.download')} aria-label={t('composer.file.downloadNamed', { name: file.name })}><Icon name="download" size={16} /></a>
      {open ? <FileViewer file={file} format={format} page={link?.page ?? null} poster={poster.status === 'ready' ? poster.url : undefined} onClose={() => setOpen(false)} /> : null}
    </div>
  );
  return (
    <a className="file-row" href={filePath(file.id)} download={file.name} data-file-kind={fileKind(file.name)}>
      <FileIcon name={file.name} />
      <span className="file-row__text"><span className="file-row__name">{file.name}</span><small>{typeLine(file, detailLine(file))}</small></span>
      <span className="file-row__act" data-tip={t('composer.file.download')}><Icon name="download" size={16} /><span className="ui-vh">{t('composer.file.download')}</span></span>
    </a>
  );
}

/**
 * Bytes of one stored file, read through the access-checked route. A photo is one only when its bytes are an image within `PICTURE_BOUNDS`
 * by every size its headers claim (#1343): a file stored under an earlier rule, or never cleaned, is a file row, never a bitmap a browser
 * must allocate. A photo's own size comes with it, so its tile reserves its place.
 */
type Bytes = { status: 'idle' | 'loading' } | { status: 'ready'; url: string; type: string; blob: Blob; width?: number; height?: number } | { status: 'other' } | { status: 'denied' };
const AUDIO_TYPE: Record<string, string> = { m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', weba: 'audio/webm' };
export function useFileBytes(fileId: string | null, as: 'image' | 'audio', enabled = true, name = ''): Bytes {
  const key = fileId && enabled ? `${fileId}:${as}:${name}` : '';
  const [result, setResult] = useState<{ key: string; bytes: Bytes }>({ key: '', bytes: { status: 'idle' } });
  useEffect(() => {
    if (!key || !fileId) return;
    const controller = new AbortController();
    let url = '';
    const settle = (bytes: Bytes) => setResult({ key, bytes });
    readFileBytes(fileId, { signal: controller.signal, cache: 'no-store' }).then((data) => {
      if (!data) { settle({ status: 'denied' }); return; }
      const type = as === 'image' ? drawablePictureType(data) : AUDIO_TYPE[extensionOf(name)] ?? 'audio/mpeg';
      if (!type) { settle({ status: 'other' }); return; }
      const size = as === 'image' ? pictureBounds(data) : null;
      const blob = new Blob([data as BlobPart], { type });
      url = URL.createObjectURL(blob);
      settle({ status: 'ready', url, type, blob, ...(size ?? {}) });
    }).catch(() => { if (!controller.signal.aborted) settle({ status: 'denied' }); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [key, fileId, as, name]);
  if (!key) return { status: 'idle' };
  return result.key === key ? result.bytes : { status: 'loading' };
}

/**
 * A photo kept as a small data: URL, made from the bytes the person chose while they could still be read. A message that waits
 * for the connection shows this copy: it needs no read of the file or of its object URL when the tile is drawn (a browser that
 * is offline may refuse those), so the waiting photo is always the real photo (#469, #348 AC-3). Keyed by the File, so it goes
 * with the file; the longest side is 1280 px, about what the largest tile shows at 3x.
 */
const previews = new WeakMap<Blob, string>();
const making = new WeakMap<Blob, Promise<void>>();
const PREVIEW_EDGE = 1280;
export function warmPreview(blob: Blob | null | undefined): Promise<void> {
  if (!blob || previews.has(blob) || !blob.type.startsWith('image/') || typeof createImageBitmap !== 'function') return Promise.resolve();
  const started = making.get(blob);
  if (started) return started;
  const work = (async () => {
    try {
      const bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, PREVIEW_EDGE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const url = canvas.toDataURL(blob.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.86);
      if (url.startsWith('data:image/')) previews.set(blob, url);
    } catch { /* the object URL below remains the thumbnail */ }
  })();
  making.set(blob, work);
  return work;
}

/**
 * A local File (a draft or a message not stored yet) as an object URL for its thumbnail. With `preferPreview` (a message that is
 * waiting to send) it shows the kept copy made by {@link warmPreview} when there is one.
 */
export function useObjectUrl(blob: Blob | null | undefined, preferPreview = false) {
  const [state, setState] = useState<{ blob: Blob; url: string } | null>(null);
  const kept = blob && preferPreview ? previews.get(blob) : undefined;
  useEffect(() => {
    if (!blob || kept) return;
    const url = URL.createObjectURL(blob);
    queueMicrotask(() => setState({ blob, url }));
    return () => URL.revokeObjectURL(url);
  }, [blob, kept]);
  return kept ?? (blob && state?.blob === blob ? state.url : '');
}

/** Decorative waveform bars, steady for one file. */
function Waveform({ seed, bars = 22 }: { seed: string; bars?: number }) {
  const heights = useMemo(() => {
    let hash = 2166136261;
    for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    const out: number[] = [];
    for (let i = 0; i < bars; i++) { hash = Math.imul(hash ^ (hash >>> 13), 1274126177); out.push(3 + ((hash >>> 0) % 13)); }
    return out;
  }, [seed, bars]);
  return <svg className="voice-note__wave" width={bars * 4} height="18" viewBox={`0 0 ${bars * 4} 18`} aria-hidden="true">{heights.map((h, i) => <rect key={i} x={i * 4 + 1} y={(18 - h) / 2} width="2" height={h} rx="1" />)}</svg>;
}

const clockOf = (seconds: number) => Number.isFinite(seconds) ? `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}` : '';

/** A voice note: waveform and Play. Its bytes are read only when the reader presses Play. */
export function VoiceNote({ file }: { file: MessageFile }) {
  const t = useT('composer');
  const [wanted, setWanted] = useState(false);
  const [playing, setPlaying] = useState(false);
  // The server read the playing time at upload (#469); the player's own metadata replaces it once the bytes are loaded.
  const [duration, setDuration] = useState(file.durationMs === undefined ? '' : playTime(file.durationMs));
  const audio = useRef<HTMLAudioElement>(null);
  const bytes = useFileBytes(wanted ? file.id : null, 'audio', wanted, file.name);
  useEffect(() => { if (bytes.status === 'ready' && wanted) void audio.current?.play().catch(() => setPlaying(false)); }, [bytes, wanted]);
  // The bytes are read after the press, so the player is started inside the press itself: a browser that allows playback only
  // from a user gesture (Safari) then plays them once they arrive, instead of needing a second press (#469).
  useEffect(() => { if (bytes.status === 'denied') audio.current?.pause(); }, [bytes.status]);
  const toggle = () => {
    if (!wanted) { setWanted(true); void audio.current?.play().catch(() => setPlaying(false)); return; }
    if (audio.current?.paused) void audio.current.play().catch(() => setPlaying(false)); else audio.current?.pause();
  };
  return (
    <div className="file-row voice-note" data-file-kind="audio">
      <FileIcon name={file.name} />
      <span className="file-row__text"><span className="file-row__name">{file.name}</span>
        <small className="voice-note__line"><Waveform seed={file.id} />{bytes.status === 'denied' ? t('composer.voice.unavailable') : duration || fileSize(file.size)}</small></span>
      <button type="button" className="voice-note__play" onClick={toggle} aria-pressed={playing} aria-label={t(playing ? 'composer.voice.pause' : 'composer.video.play', { name: file.name })} disabled={bytes.status === 'denied'}>
        <Icon name={playing ? 'pause' : 'play'} size={14} /></button>
      <audio ref={audio} src={bytes.status === 'ready' ? bytes.url : undefined} preload="metadata" onPlay={() => setPlaying(true)} onPlaying={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onLoadedMetadata={(event) => { const known = clockOf(event.currentTarget.duration); if (known) setDuration(known); }} />
    </div>
  );
}

/** What the full-screen viewer can do with a photo's message. Each one is optional: a surface without it hides the action. */
export interface PhotoActions { onReply?: () => void; onCreateTask?: () => void }
export interface PhotoContext extends PhotoActions { author?: string; at?: string; caption?: string; place?: string }

/** One photo tile: the verified image, or the file row when the bytes are not an image. */
function PhotoTile({ file, index, count, more, onOpen }: { file: MessageFile; index: number; count: number; more: number; onOpen: (index: number) => void }) {
  const t = useT('composer');
  const bytes = useFileBytes(file.id, 'image');
  if (bytes.status === 'other') return <li className="photo-grid__file"><FileRow file={file} /></li>;
  if (bytes.status === 'denied') return <li className="photo-grid__tile is-unavailable" data-photo-state="denied"><span>{t('composer.photo.unavailable')}</span></li>;
  return (
    <li className="photo-grid__tile" data-photo-state={bytes.status === 'ready' ? 'ready' : 'loading'}>
      <button type="button" className="photo-grid__open" onClick={() => onOpen(index)} disabled={bytes.status !== 'ready'}
        aria-label={t('composer.photo.open', { name: file.name, several: count > 1 ? 'yes' : 'no', index: index + 1, count, extra: more ? 'yes' : 'no', more })}>
        {bytes.status === 'ready' ? <img src={bytes.url} alt="" draggable={false} decoding="async" width={bytes.width} height={bytes.height} /> : null}
        {more ? <span className="photo-grid__more" aria-hidden="true">+{more}</span> : null}
      </button>
    </li>
  );
}

/** Photos without a file frame: radius 16, caption below; 2–4 form a grid with "+N" on the last one. */
export function PhotoGrid({ photos, context }: { photos: MessageFile[]; context?: PhotoContext }) {
  const t = useT('composer');
  const [clicked, setClicked] = useState<number | null>(null);
  // A search result for one of these photos (found by its name, #1424 B) opens the viewer at it, as a file row opens its preview.
  const link = useFileLink(photos.map((photo) => photo.id));
  const linked = link ? photos.findIndex((photo) => photo.id === link.fileId) : -1;
  const open = clicked ?? (linked >= 0 ? linked : null);
  const setOpen = (index: number | null) => { setClicked(index); if (index === null) link?.close(); };
  const shown = photos.slice(0, 4);
  const more = photos.length - shown.length;
  return (
    <div className={`photo-grid photo-grid--${Math.min(photos.length, 4)}`}>
      <ul className="photo-grid__tiles" aria-label={t('composer.photo.count', { count: photos.length })}>
        {shown.map((file, index) => <PhotoTile key={file.id} file={file} index={index} count={photos.length} more={index === shown.length - 1 ? more : 0} onOpen={setOpen} />)}
      </ul>
      <PhotoMeta photos={photos} />
      {open !== null ? <PhotoViewer photos={photos} start={open} context={context} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

/**
 * A single photo's name and size, on the photo's lower edge (founder check, Hubert 2026-11-17): the photo and the words sent with it are one
 * unit, so nothing stands between them, and the name never reads as another file's (round 15).
 */
function PhotoMeta({ photos }: { photos: MessageFile[] }) {
  const only = photos.length === 1 ? photos[0] : undefined;
  return only ? <p className="photo-meta">{only.name} · {fileSize(only.size)}</p> : null;
}

/**
 * The full-screen viewer, always dark: who sent it and when, "1 of N", the caption, and Reply, Create
 * task, Save and Share. It reads the photo again on open, so a reader who lost access sees nothing.
 */
export function PhotoViewer({ photos, start, context, onClose }: { photos: MessageFile[]; start: number; context?: PhotoContext; onClose: () => void }) {
  const t = useT('composer');
  const [index, setIndex] = useState(start);
  const [note, setNote] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // The viewer is open while it is mounted: Back closes it first (#1545).
  useBackLayer(true, onClose);
  const file = photos[index]!;
  const bytes = useFileBytes(file.id, 'image');
  const returnTo = useRef<Element | null>(null);
  // An action that takes the focus where it leads (Reply, Create task) ends the keeping below before it moves it.
  const leaving = useRef(false);
  useEffect(() => {
    returnTo.current = document.activeElement;
    const close = root.current?.querySelector<HTMLElement>('.photo-viewer__close');
    close?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // A modal keeps focus, as the file preview does: a photo opened by a search result (found by its name, #1424 B) opens while its
    // message is being shown and focused, and that focus must not leave Esc and Tab outside the viewer.
    const keep = (event: FocusEvent) => {
      if (leaving.current) return;
      if (root.current && event.target instanceof Node && !root.current.contains(event.target)) root.current.querySelector<HTMLElement>('.photo-viewer__close')?.focus();
    };
    document.addEventListener('focusin', keep);
    return () => { document.removeEventListener('focusin', keep); document.body.style.overflow = previous; (returnTo.current as HTMLElement | null)?.focus?.(); };
  }, []);
  const step = useCallback((by: number) => { setNote(''); setIndex((value) => Math.min(photos.length - 1, Math.max(0, value + by))); }, [photos.length]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1); return; }
    if (event.key === 'ArrowRight') { event.preventDefault(); step(1); return; }
    trapTab(event, root.current);
  };
  const share = async () => {
    const link = new URL(window.location.href).toString();
    try {
      if (bytes.status === 'ready' && navigator.canShare) {
        const shared = new File([bytes.blob], file.name, { type: bytes.type });
        if (navigator.canShare({ files: [shared] })) { await navigator.share({ files: [shared], title: file.name }); return; }
      }
      if (navigator.share) { await navigator.share({ title: file.name, url: link }); return; }
      await navigator.clipboard.writeText(link);
      setNote(t('composer.viewer.linkCopied'));
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) setNote(t('composer.viewer.shareFailed'));
    }
  };
  const actions: { key: string; icon: IconName; label: string; run?: () => void }[] = [
    { key: 'reply', icon: 'reply', label: t('composer.viewer.reply'), run: context?.onReply },
    { key: 'task', icon: 'add-task', label: t('composer.viewer.createTask'), run: context?.onCreateTask },
  ];
  const meta = [context?.at ? formatDateTime(context.at) : null, photos.length > 1 ? t('composer.viewer.position', { index: index + 1, count: photos.length }) : null].filter(Boolean).join(' · ');
  return createPortal(
    <div ref={root} className="photo-viewer" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown} data-theme-fixed="dark">
      <div className="photo-viewer__top">
        <button type="button" className="photo-viewer__round photo-viewer__close" onClick={onClose} aria-label={t('composer.viewer.close')}><Icon name="x" size={18} /></button>
        <div className="photo-viewer__who"><strong id={titleId}>{context?.author ?? file.name}</strong>{meta ? <span>{meta}</span> : null}</div>
        <span className="photo-viewer__spacer" aria-hidden="true" />
      </div>
      <div className="photo-viewer__stage">
        {photos.length > 1 ? <button type="button" className="photo-viewer__round photo-viewer__prev" onClick={() => step(-1)} disabled={index === 0} aria-label={t('composer.viewer.previous')}><Icon name="chevron-left" size={18} /></button> : null}
        {bytes.status === 'ready' ? <img src={bytes.url} alt={context?.caption || file.name} decoding="async" />
          : <p className="photo-viewer__empty" role={bytes.status === 'denied' ? 'alert' : undefined}>{bytes.status === 'denied' ? t('composer.viewer.lost') : bytes.status === 'other' ? t('composer.viewer.notPhoto') : t('composer.loading')}</p>}
        {photos.length > 1 ? <button type="button" className="photo-viewer__round photo-viewer__next" onClick={() => step(1)} disabled={index === photos.length - 1} aria-label={t('composer.viewer.next')}><Icon name="chevron-right" size={18} /></button> : null}
      </div>
      {photos.length > 1 ? <div className="photo-viewer__dots" aria-hidden="true">{photos.map((photo, i) => <span key={photo.id} className={i === index ? 'is-on' : undefined} />)}</div> : null}
      <div className="photo-viewer__caption">
        {context?.caption ? <p>{context.caption}</p> : null}
        <small>{[file.name, fileSize(file.size), context?.place ? t('composer.viewer.in', { place: context.place }) : null].filter(Boolean).join(' · ')}</small>
        <span className="photo-viewer__note" role="status">{note}</span>
      </div>
      <div className="photo-viewer__actions" role="group" aria-label={t('composer.viewer.actions')}>
        {actions.filter((item) => item.run).map((item) => <button key={item.key} type="button" className="photo-viewer__act" onClick={() => {
          // The action takes focus where it leads (the composer, the new task), so the opener does not take it back.
          returnTo.current = null; leaving.current = true; onClose(); item.run?.();
        }}><Icon name={item.icon} size={20} />{item.label}</button>)}
        <a href={filePath(file.id)} download={file.name}><Icon name="download" size={20} />{t('composer.viewer.save')}</a>
        <button type="button" className="photo-viewer__act" onClick={() => void share()} disabled={bytes.status !== 'ready'}><Icon name="share" size={20} />{t('composer.viewer.share')}</button>
      </div>
    </div>, document.body);
}

/**
 * Ordered stored files shared by roots, replies, Details and Agents (#154, #348): photos first as a
 * frameless grid, then file rows and voice notes. Each file downloads under its name. `framed`: the message has the ⋯ menu, which holds a video's Download; without it the video's frame has its own.
 */
export function MessageFiles({ files, context, framed = false }: { files?: MessageFile[]; context?: PhotoContext; framed?: boolean }) {
  const t = useT('composer');
  if (!files?.length) return null;
  const photos = files.filter((file) => looksLikePhoto(file.name));
  const others = files.filter((file) => !looksLikePhoto(file.name));
  return <>
    {photos.length ? <PhotoGrid photos={photos} context={context} /> : null}
    {others.length ? <ol className="message-files" aria-label={t('composer.files.count', { count: others.length })}>{others.map((file) => <li key={file.id}>
      {fileKind(file.name) === 'audio' ? <VoiceNote file={file} /> : <FileRow file={file} framed={framed} />}
    </li>)}</ol> : null}
  </>;
}

/** The one visible bubble shell for stored and queued messages on every conversation surface. */
export function MessageBubble({ children }: { children: ReactNode }) {
  return <div className="message-bubble">{children}</div>;
}

/**
 * The media comes first, a single photo's name and size on it; then its words, file rows and native references share one message bubble, joined
 * to the photo's lower edge as one unit of the photo's width (founder check, Hubert 2026-11-17: the words read as a second message).
 */
export function MessageContent({ files, context, body, references, framed = false, children }: { files?: MessageFile[]; context?: PhotoContext; body?: ReactNode; references?: readonly MessageReferenceCard[]; framed?: boolean; children?: ReactNode }) {
  const photos = files?.filter((file) => looksLikePhoto(file.name)) ?? [];
  const others = files?.filter((file) => !looksLikePhoto(file.name));
  return <>
    {photos.length ? <PhotoGrid photos={photos} context={context} /> : null}
    <MessageBubble>{body}<MessageFiles files={others} framed={framed} />{children}<MessageReferences references={references} /></MessageBubble>
  </>;
}

/** Whether a list of draft or sent files holds anything shown as a photo. */
export const hasPhotos = (files: readonly { name: string }[] | undefined) => !!files?.some((file) => looksLikePhoto(file.name));
