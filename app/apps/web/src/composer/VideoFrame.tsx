import { useEffect, useRef, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import { filePath, fileVideoPath, fileVideoStatePath, VIDEO_MEDIA_TYPES, VIDEO_READY_EVENT, type FileVideoState, type MessageFile, type VideoState } from '@flux/contracts';
import { send } from '../api/client';
import { useT } from '../i18n';
import { subscribe } from '../api/stream';
import { Icon, IconButton } from '../ui';
import { fileSize, playTime } from './fileKind';

// A video in a message (C-61, C-96, #1761): a large frame in the bubble, the poster with its play glyph and duration. Pressing it plays the video in
// place, with the browser's controls and a full-screen button; Download is in the message's ⋯ menu (work/messageActions.tsx), or on the frame itself
// where the place has no ⋯ menu (a task's comments, a decision's discussion, a Wiki page's file card) and where the video cannot be played here.

/** The poster Flux read through the access-checked route, with its own size so the frame keeps the video's shape. */
export interface FramePoster { url: string; width?: number; height?: number }

/** A frame is as tall as the video's own shape allows, within a portrait phone video's 3:4 and a panorama's 2:1; the picture is cropped to it. */
const SHAPE = { min: 3 / 4, max: 2, fallback: 16 / 9 };
const clampShape = (width: number, height: number) => Math.min(SHAPE.max, Math.max(SHAPE.min, width / height));
/** The video's own size when the server has read it (from the first paint), else its poster's, else 16:9. */
const shapeOf = (size: { width?: number; height?: number }, poster: FramePoster | null) =>
  size.width && size.height ? clampShape(size.width, size.height) : poster?.width && poster.height ? clampShape(poster.width, poster.height) : SHAPE.fallback;

/** The latest state read of each video in this tab: a frame drawn again (scrolled back, a list read again) does not go back to `preparing`. */
const statuses = new Map<string, FileVideoState>();
const RANK: Record<VideoState, number> = { preparing: 0, ready: 1, failed: 1 };
const types = new Map<string, boolean>();
/** Whether this browser says it can play the original's container (the server serves the original while a video is preparing and when it failed). */
const playsOriginal = (video: NonNullable<MessageFile['video']>): boolean => {
  const type = VIDEO_MEDIA_TYPES[video];
  if (!types.has(type)) types.set(type, typeof document !== 'undefined' && document.createElement('video').canPlayType(type) !== '');
  return types.get(type)!;
};

/**
 * Where the video's conversion is: the message's own word, and, while it says `preparing`, the server's answer to the frame's own question, asked on mount, on the
 * stream's `<place>.video_ready.v1` (which names the place, not the file) and on a resync. A state only moves on from `preparing`, never back.
 */
function useVideoStatus(file: MessageFile): FileVideoState {
  const owner = (useRouteLoaderData('app') as { me?: { user?: { id?: string } } } | undefined)?.me?.user?.id;
  const [read, setRead] = useState<FileVideoState | undefined>(() => statuses.get(file.id));
  const own: FileVideoState = { ...(file.videoState ? { videoState: file.videoState } : {}), ...(file.width && file.height ? { width: file.width, height: file.height } : {}) };
  const newer = read?.videoState && RANK[read.videoState] > RANK[own.videoState ?? 'preparing'] ? read : null;
  const status: FileVideoState = { videoState: (newer ?? own).videoState, width: own.width ?? read?.width, height: own.height ?? read?.height };
  const waiting = file.video && status.videoState === 'preparing';
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    const ask = () => {
      send(fileVideoStatePath(file.id), { cache: 'no-store' }).then((response) => response.ok ? response.json() as Promise<FileVideoState> : null).then((next) => {
        if (alive && next) { statuses.set(file.id, next); setRead(next); }
      }).catch(() => undefined);
    };
    ask();
    const stop = owner ? subscribe(owner, { onEvent: (event) => { if (VIDEO_READY_EVENT.test(event.kind)) ask(); }, onResync: ask }) : undefined;
    return () => { alive = false; stop?.(); };
  }, [waiting, owner, file.id]);
  return status;
}

/** Only one video plays at a time: the one that starts pauses the one that was playing. */
let playing: HTMLVideoElement | null = null;

type Fullscreenable = HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitRequestFullscreen?: () => Promise<void> | void };
/** The browser's own full screen for the video; iPhone's WebKit has no element fullscreen, only the video's `webkitEnterFullscreen`. */
export function enterFullscreen(video: HTMLVideoElement): void {
  const target = video as Fullscreenable;
  const legacy = () => { try { target.webkitEnterFullscreen?.(); } catch { /* metadata not loaded yet: nothing to show */ } };
  if (typeof target.requestFullscreen === 'function') { target.requestFullscreen().catch(legacy); return; }
  if (typeof target.webkitRequestFullscreen === 'function') { void target.webkitRequestFullscreen(); return; }
  legacy();
}

/** The video route serves the original while a video is preparing and the converted copy once there is one: a frame that saw it become ready asks for a URL of its own (`?copy`), so a browser never reuses the original's bytes. */
const sourceFor = (file: MessageFile, swapped: boolean) => swapped ? `${fileVideoPath(file.id)}?copy` : fileVideoPath(file.id);

function Player({ file, swapped, poster, focus, onFailed }: { file: MessageFile; swapped: boolean; poster: FramePoster | null; focus: boolean; onFailed: (why: 'unplayable' | 'denied') => void }) {
  const t = useT('composer');
  const player = useRef<HTMLVideoElement>(null);
  const [full, setFull] = useState(false);
  const wanted = sourceFor(file, swapped);
  // The source the player holds: it moves to the converted copy when the conversion finishes, but never in the middle of a play (that would restart it).
  const [src, setSrc] = useState(wanted);
  useEffect(() => { if (wanted !== src && player.current?.paused) setSrc(wanted); }, [wanted, src]);
  useEffect(() => {
    const video = player.current;
    if (!video) return;
    // Idempotent for React's StrictMode, which runs this effect, its cleanup and this effect again: the cleanup took the source away, so it is put back.
    if (video.getAttribute('src') !== src) video.setAttribute('src', src);
    // The press that mounted it asked to play; a refusal (no sound before a press on the player) leaves the controls to the person.
    void video.play().catch(() => undefined);
    // The Play button this replaced had the keyboard's focus: it goes to the player (its controls, Space pauses), not to the page's top.
    if (focus) video.focus({ preventScroll: true });
    const sync = () => setFull(document.fullscreenElement === video || (video as Fullscreenable & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen === true);
    document.addEventListener('fullscreenchange', sync);
    video.addEventListener('webkitbeginfullscreen', sync);
    video.addEventListener('webkitendfullscreen', sync);
    // Leaving the conversation stops the video and its download.
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      video.removeEventListener('webkitbeginfullscreen', sync);
      video.removeEventListener('webkitendfullscreen', sync);
      if (playing === video) playing = null;
      video.pause(); video.removeAttribute('src'); video.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one press mounts it once; `focus` is that press's, and a new source is React's `src` prop
  }, []);
  // The player's error does not say why: the download route tells a lost file from one this browser cannot play.
  const onError = () => {
    send(filePath(file.id), { method: 'HEAD', leavesReads: true, cache: 'no-store' })
      .then((response) => onFailed(response.ok ? 'unplayable' : 'denied')).catch(() => onFailed('unplayable'));
  };
  const onPlay = (video: HTMLVideoElement) => { if (playing && playing !== video) playing.pause(); playing = video; };
  return <>
    {/* The browser's own full-screen button is hidden while the frame's own is the one (the same everywhere; Download is the ⋯ menu's); in full screen the browser's returns. */}
    <video ref={player} className="video-frame__video" src={src} poster={poster?.url} controls playsInline preload="metadata" aria-label={file.name}
      controlsList={(full ? 'nodownload' : 'nodownload nofullscreen') as 'nodownload'} onPlay={(event) => onPlay(event.currentTarget)} onError={onError} />
    <IconButton className="video-frame__full" icon="full" size={18} label={t('composer.video.full')} onClick={() => { if (player.current) enterFullscreen(player.current); }} />
  </>;
}

/**
 * One video of a message: the frame with the poster, the play glyph and the time (a video with no poster says its name and its time or size); plays in place.
 * While the server prepares its copy (C-96) the frame plays the original where this browser can, and says "Preparing the video…" where it cannot; where the
 * conversion failed, or the player errors, it says so with Download on the frame. `download`: the place has no ⋯ menu, so the frame carries Download too.
 */
export function VideoFrame({ file, poster, download = false }: { file: MessageFile; poster: FramePoster | null; download?: boolean }) {
  const t = useT('composer');
  const status = useVideoStatus(file);
  const [mode, setMode] = useState<'idle' | 'playing' | 'unplayable' | 'denied'>('idle');
  const [byKey, setByKey] = useState(false);
  const state = status.videoState;
  // A frame that was drawn while the video was preparing and saw it become ready moves to the copy (never in the middle of a play, Player).
  const [sawPreparing, setSawPreparing] = useState(state === 'preparing');
  if (state === 'preparing' && !sawPreparing) setSawPreparing(true);
  const playable = state === undefined || state === 'ready' || (!!file.video && playsOriginal(file.video));
  const kind = mode === 'unplayable' || (!playable && state === 'failed') ? 'failed' : !playable ? 'preparing' : null;
  if (mode === 'denied') return <p className="video-frame__lost" role="alert">{t('composer.file.lost')}</p>;
  const save = <a className="video-frame__save" href={filePath(file.id)} download={file.name} data-tip={t('composer.file.download')} aria-label={t('composer.file.downloadNamed', { name: file.name })}><Icon name="download" size={18} /></a>;
  return (
    <div className="video-frame" data-video-state={mode === 'unplayable' ? 'failed' : state ?? 'ready'} data-playing={mode === 'playing' || undefined}
      style={{ aspectRatio: shapeOf(status, poster) }} role="group" aria-label={t('composer.video.group', { name: file.name })}>
      {kind ? <>
        {poster ? <img className="video-frame__poster" src={poster.url} alt="" draggable={false} /> : <span className="video-frame__name">{file.name}</span>}
        {!poster ? <span className="video-frame__time">{file.durationMs !== undefined ? playTime(file.durationMs) : fileSize(file.size)}</span> : null}
        <p className="video-frame__note" role="status">{kind === 'preparing' ? t('composer.video.preparing') : t('composer.video.failed')}</p>
        {kind === 'failed' ? <a className="video-frame__get" href={filePath(file.id)} download={file.name}><Icon name="download" size={16} />{t('composer.file.download')}</a> : null}
      </> : mode === 'playing' ? <>
        <Player file={file} swapped={sawPreparing && state === 'ready'} poster={poster} focus={byKey} onFailed={setMode} />
        {download ? save : null}
      </> : (
        <>
          <button type="button" className="video-frame__open" onClick={(event) => { setByKey(event.detail === 0); setMode('playing'); }} aria-label={t('composer.video.play', { name: file.name })}>
            {poster ? <img className="video-frame__poster" src={poster.url} alt="" draggable={false} /> : <span className="video-frame__name">{file.name}</span>}
            <span className="video-frame__play"><Icon name="play" size={22} /></span>
            {file.durationMs !== undefined ? <span className="video-frame__time">{playTime(file.durationMs)}</span> : !poster ? <span className="video-frame__time">{fileSize(file.size)}</span> : null}
          </button>
          {download ? save : null}
        </>
      )}
    </div>
  );
}
