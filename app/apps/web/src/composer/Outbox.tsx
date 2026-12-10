import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button, Icon, Kreska } from '../ui';
import { useT } from '../i18n';
import { useSmallMoments } from '../app/smallMoments';
import { lineListeners, lines, subscribeLines, useConnection } from './connection';
import type { DraftFile, PendingSend } from './draft';
import { MessageBubble, FileIcon, typeLine, useObjectUrl } from './Attachments';
import { selectedFile, uploadLabel } from './draft';
import { detailLine, looksLikePhoto } from './fileKind';
import './composer.css';

/**
 * The state of a message the person sent (#264, HIG-59/66): on the message itself, quiet while it
 * goes ("Sending…", "Uploading…", "Waiting to send") and an alert with Retry and Remove when
 * it was not sent. Nothing is shown once it is stored (HIG-69).
 */
export function OutboxStatus({ item, inline = false, onRetry, onRemove }: { item: PendingSend; inline?: boolean; onRetry: () => void; onRemove: () => void }) {
  const t = useT('composer');
  if (item.state === 'failed') {
    return (
      <div className="outbox-status is-failed" role="alert">
        <Icon name="alert" size={13} />
        <span className="outbox-status__text">{t('composer.outbox.notSent')}{item.error ? <span className="outbox-status__why">. {item.error}</span> : null}</span>
        <span className="outbox-status__acts">
          <Button variant="link" size="sm" onClick={onRetry}>{t('composer.outbox.retry')}</Button>
          <Button variant="link" size="sm" onClick={onRemove}>{t('composer.outbox.remove')}</Button>
        </span>
      </div>
    );
  }
  // In a meta row (where the stored message's time will be) it is a phrase, so it takes no extra line.
  if (inline && (item.state === 'sending' || item.state === 'uploading')) return <span className={`outbox-status is-${item.state}`}><span className="outbox-status__dot" aria-hidden="true" /><span className="outbox-status__text">{item.state === 'uploading' ? t('composer.upload.starting') : t('composer.upload.sending')}</span></span>;
  return <PendingStatus item={item} onRetry={onRetry} onRemove={onRemove} />;
}

function PendingStatus({ item, onRetry, onRemove }: { item: PendingSend; onRetry: () => void; onRemove: () => void }) {
  const t = useT('composer');
  const connection = useConnection();
  const label = item.state === 'uploading' ? t('composer.upload.starting') : item.state === 'waiting' ? t('composer.outbox.waiting') : t('composer.upload.sending');
  return (
    <div className={`outbox-status is-${item.state}`}>
      {item.state === 'waiting' ? <Icon name="clock" size={13} /> : <span className="outbox-status__dot" aria-hidden="true" />}
      <span className="outbox-status__text">{label}{item.state === 'waiting' && item.error ? <span className="outbox-status__why">. {item.error}</span> : null}</span>
      {/* While the browser is online but Flux did not answer, the person may try now; offline, it goes on its own. */}
      {item.state === 'waiting' ? <span className="outbox-status__acts">
        {connection !== 'offline' ? <Button variant="link" size="sm" onClick={onRetry}>{t('composer.outbox.retry')}</Button> : null}
        <Button variant="link" size="sm" onClick={onRemove}>{t('composer.outbox.remove')}</Button>
      </span> : null}
    </div>
  );
}

/**
 * The files of a message not stored yet: nothing can be downloaded before it is. Photos show from the
 * picked bytes with the send state on the photo itself (#348): sending, "sends when you're back", Retry.
 * The on-photo Retry repeats the message's own Retry for the pointer, so assistive technology hears one.
 */
export function PendingFiles({ files, send, body }: { files: readonly DraftFile[]; send?: { state: PendingSend['state']; onRetry?: () => void }; body?: ReactNode }) {
  const t = useT('composer');
  const photos = files.filter((file) => looksLikePhoto(file.name) && selectedFile(file.uploadId));
  const others = files.filter((file) => !photos.includes(file));
  return <>
    {photos.length ? <div className={`photo-grid photo-grid--${Math.min(photos.length, 4)} is-pending`}>
      <ul className="photo-grid__tiles" aria-label={t('composer.photo.count', { count: photos.length })}>
        {photos.slice(0, 4).map((file, index) => <PendingPhoto key={file.uploadId} file={file} send={send} more={index === 3 ? photos.length - 4 : 0} />)}
      </ul>
    </div> : null}
    <MessageBubble>{body}
      {others.length ? <ol className="message-files is-pending" aria-label={t('composer.files.count', { count: others.length })}>{others.map((file) => <li key={file.uploadId}>
        <span className="file-row"><FileIcon name={file.name} /><span className="file-row__text"><span className="file-row__name">{file.name}</span><small>{typeLine(file.staged ?? file, detailLine(file.staged))}{file.state === 'uploading' ? ` · ${uploadLabel(file)}` : null}</small></span></span>
      </li>)}</ol> : null}
    </MessageBubble>
  </>;
}

/** The share of bytes sent, as a ring that fills (its words beside it say the number). */
function Meter({ percent }: { percent: number }) {
  return <svg className="photo-grid__meter" width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
    <circle className="photo-grid__meter-track" cx="15" cy="15" r="12" />
    <circle className="photo-grid__meter-bar" cx="15" cy="15" r="12" pathLength={100} strokeDasharray={`${percent} 100`} transform="rotate(-90 15 15)" />
  </svg>;
}

function PendingPhoto({ file, send, more }: { file: DraftFile; send?: { state: PendingSend['state']; onRetry?: () => void }; more: number }) {
  const t = useT('composer');
  const url = useObjectUrl(selectedFile(file.uploadId), true);
  const state = send?.state ?? 'sending';
  // Its own bytes: a percentage while they go out, then "Sending" once all are out until the message is confirmed (#348).
  const uploading = file.state === 'uploading' && state !== 'failed' && state !== 'waiting';
  return <li className="photo-grid__tile" data-photo-state={state}>
    <span className="photo-grid__open">
      {url ? <img src={url} alt={file.name} draggable={false} /> : null}
      {more ? <span className="photo-grid__more" aria-hidden="true">+{more}</span> : null}
      <span className="photo-grid__state" aria-hidden="true">
        {state === 'failed' ? (send?.onRetry ? <button type="button" tabIndex={-1} className="photo-grid__retry" onClick={send.onRetry}>{t('composer.outbox.retry')}</button> : <span>{t('composer.outbox.notSent')}</span>)
          : state === 'waiting' ? <><Icon name="clock" size={22} /><span>{t('composer.outbox.whenBack')}</span></>
            : uploading && (file.progress ?? 0) < 100 ? <><Meter percent={file.progress ?? 0} /><span data-upload-progress={file.progress ?? 0}>{uploadLabel(file)}</span></>
              : <><span className="photo-grid__ring" /><span>{t('composer.outbox.sending')}</span></>}
      </span>
    </span>
  </li>;
}

/**
 * One polite announcement per send: "Sending…" when a message is sent, and "Waiting to send"
 * when it has to wait. Being stored says nothing; "Not sent" is an alert on the message.
 */
export function SendAnnouncer({ pending }: { pending: readonly PendingSend[] }) {
  const t = useT('composer');
  const region = useRef<HTMLParagraphElement>(null);
  const said = useRef(new Map<string, string>());
  const timer = useRef(0);
  useEffect(() => {
    let next = '';
    for (const item of pending) {
      const now = item.state === 'waiting' ? 'composer.outbox.waiting' : item.state === 'failed' ? null : 'composer.upload.sending';
      const before = said.current.get(item.id);
      if (!now || before === now || (before && now === 'composer.upload.sending')) continue;
      said.current.set(item.id, now);
      next = t(now);
    }
    const node = region.current;
    if (!next || !node) return;
    node.textContent = next;
    // Cleared after a moment, so the next send's same words are announced again.
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { node.textContent = ''; }, 1500);
  }, [pending, t]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <p ref={region} className="ui-vh" role="status" aria-live="polite" data-send-announcer="" />;
}

// Several composers can be on screen (the stream and a docked thread): the newest one's line shows and is the live region
// (on the phone the thread covers the stream).
// The registry is in `connection.ts`, so the shell's offline line can ask whether one is shown without loading this module.

/** A quiet line above a composer while sends cannot reach Flux (HIG-67): why, and what happens to messages. */
export function ConnectionLine() {
  const t = useT('composer');
  const state = useConnection();
  const moments = useSmallMoments();
  const [me] = useState(() => Symbol('connection-line'));
  useLayoutEffect(() => {
    lines.push(me);
    lineListeners.forEach((listener) => listener());
    return () => { lines.splice(lines.indexOf(me), 1); lineListeners.forEach((listener) => listener()); };
  }, [me]);
  const live = useSyncExternalStore(subscribeLines, () => lines[lines.length - 1] === me, () => false);
  const text = state === 'offline' ? t('composer.connection.offline')
    : state === 'unreachable' ? t('composer.connection.unreachable') : '';
  // The live region stays in place and empty while online, so the line is announced when it appears.
  // One line per screen: only the newest composer's line shows it.
  return <div className="connection-line-region" role={live ? 'status' : undefined} data-connection={state}>{text && live ? <p className={`connection-line${moments && state === 'offline' ? ' has-face' : ''}`}>{moments && state === 'offline' ? <Kreska expression="asleep" size={28} /> : null}{text}</p> : null}</div>;
}
