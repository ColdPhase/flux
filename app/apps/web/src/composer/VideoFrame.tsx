import { useEffect, useRef, useState } from 'react';
import { filePath, fileVideoPath, type MessageFile } from '@flux/contracts';
import { send } from '../api/client';
import { Icon, IconButton } from '../ui';
import { playTime } from './fileKind';

// A video in a message (C-61, #1761): a large frame in the bubble, the poster with its play glyph and duration. Pressing it plays the video in
// place, with the browser's controls and a full-screen button; Download is in the message's ⋯ menu only (work/messageActions.tsx).

/** What the server says about a video's playable copy (VIDTX, #1761): ready or absent plays; preparing and failed say so and do not play. */
export type VideoState = 'ready' | 'preparing' | 'failed';
/** `videoState` is added to the file object by the conversion work; it is optional here until every server sends it. */
export type VideoFile = MessageFile & { videoState?: VideoState | null };

/** The poster Flux read through the access-checked route, with its own size so the frame keeps the video's shape. */
export interface FramePoster { url: string; width?: number; height?: number }

/** A frame is as tall as the video's own shape allows, within a portrait phone video's 3:4 and a panorama's 2:1; the poster is cropped to it. */
const SHAPE = { min: 3 / 4, max: 2, fallback: 16 / 9 };
const shapeOf = (poster: FramePoster | null) => poster?.width && poster.height ? Math.min(SHAPE.max, Math.max(SHAPE.min, poster.width / poster.height)) : SHAPE.fallback;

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

function Player({ file, poster, focus, onFailed }: { file: VideoFile; poster: FramePoster | null; focus: boolean; onFailed: (why: 'unplayable' | 'denied') => void }) {
  const player = useRef<HTMLVideoElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const video = player.current;
    if (!video) return;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one press mounts it once; `focus` is that press's
  }, []);
  // The player's error does not say why: the download route tells a lost file from one this browser cannot play.
  const onError = () => {
    send(filePath(file.id), { method: 'HEAD', leavesReads: true, cache: 'no-store' })
      .then((response) => onFailed(response.ok ? 'unplayable' : 'denied')).catch(() => onFailed('unplayable'));
  };
  const onPlay = (video: HTMLVideoElement) => { if (playing && playing !== video) playing.pause(); playing = video; };
  return <>
    {/* The browser's own full-screen button is hidden while the frame's own is the one (the same everywhere; Download is the ⋯ menu's); in full screen the browser's returns. */}
    <video ref={player} className="video-frame__video" src={fileVideoPath(file.id)} poster={poster?.url} controls playsInline preload="metadata" aria-label={file.name}
      controlsList={(full ? 'nodownload' : 'nodownload nofullscreen') as 'nodownload'} onPlay={(event) => onPlay(event.currentTarget)} onError={onError} />
    <IconButton className="video-frame__full" icon="full" size={18} label="Full screen" onClick={() => { if (player.current) enterFullscreen(player.current); }} />
  </>;
}

/** One video of a message: the frame with the poster, the play glyph and the time; plays in place; says so when it is being prepared or cannot be played. */
export function VideoFrame({ file, poster }: { file: VideoFile; poster: FramePoster | null }) {
  const [mode, setMode] = useState<'idle' | 'playing' | 'unplayable' | 'denied'>('idle');
  const [byKey, setByKey] = useState(false);
  const state = file.videoState ?? 'ready';
  const note = state === 'preparing' ? 'Preparing the video…' : state === 'failed' || mode === 'unplayable' ? "This video can't be played here." : null;
  if (mode === 'denied') return <p className="video-frame__lost" role="alert">You no longer have access to this file.</p>;
  return (
    <div className="video-frame" data-video-state={note ? (state === 'preparing' ? 'preparing' : 'failed') : 'ready'} data-playing={mode === 'playing' || undefined}
      style={{ aspectRatio: shapeOf(poster) }} role="group" aria-label={`Video ${file.name}`}>
      {note ? <>
        {poster ? <img className="video-frame__poster" src={poster.url} alt="" draggable={false} /> : null}
        <p className="video-frame__note" role="status">{note}</p>
      </> : mode === 'playing' ? <Player file={file} poster={poster} focus={byKey} onFailed={setMode} /> : (
        <button type="button" className="video-frame__open" onClick={(event) => { setByKey(event.detail === 0); setMode('playing'); }} aria-label={`Play ${file.name}`}>
          {poster ? <img className="video-frame__poster" src={poster.url} alt="" draggable={false} /> : <span className="video-frame__name">{file.name}</span>}
          <span className="video-frame__play"><Icon name="play" size={22} /></span>
          {file.durationMs !== undefined ? <span className="video-frame__time">{playTime(file.durationMs)}</span> : null}
        </button>
      )}
    </div>
  );
}
