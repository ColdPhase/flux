import { useRef, useState, type ReactNode } from 'react';
import { useT, type T } from '../i18n';
import '../app/settings.css';
import { Button, Icon } from '../ui';
import { Slider } from '../ui/Slider';
import { SwitchRow } from '../ui/SwitchRow';
import { personSound, screenSoundKey } from './audio-prefs';
import { useAudioSnapshot } from './audio-settings-state';
import type { CallAudio } from './call-audio';
import type { LiveValue } from './LiveProvider';
import type { MediaPerson } from './media';
import { Popover } from './Popover';
import './audio-settings.css';

/**
 * One person's sound for me (#1244): their volume and Mute for me. Both are local to this browser; nobody is told and nobody
 * else's sound changes. Where the browser cannot set the media volume (iOS) only Mute for me is offered. While their shared screen
 * plays sound here, a second slider sets that sound apart from their voice ("Jonas’s screen", #1665, the founder's calls mockup of
 * 2026-12-08); Mute for me silences both.
 */
function PersonSoundBody({ audio, userId, name, screen }: { audio: CallAudio; userId: string; name: string | null; screen: string | null }) {
  const t = useT('call');
  const snap = useAudioSnapshot(audio);
  if (!snap) return null;
  const sound = personSound(snap.prefs, userId);
  const max = snap.boost ? 200 : 100;
  const labelWidth = screen ? '6rem' : '4.5rem';
  return (
    <div className="lv-person-sound">
      {name ? <p className="lv-person-sound__name">{name}</p> : null}
      {snap.support.outputVolume ? (
        <Slider label={t('call.sound.volume')} labelWidth={labelWidth} max={max} value={Math.min(sound.volume, max)}
          onChange={(value) => audio.setPerson(userId, { volume: value })} />
      ) : null}
      {snap.support.outputVolume && screen ? (
        <Slider label={screen} labelWidth={labelWidth} max={max} value={Math.min(personSound(snap.prefs, screenSoundKey(userId)).volume, max)}
          onChange={(value) => audio.setPerson(screenSoundKey(userId), { volume: value })} />
      ) : null}
      <SwitchRow label={t('call.sound.mute')} checked={sound.muted} onChange={(on) => audio.setPerson(userId, { muted: on })} />
      <p className="lv-person-sound__note">{t('call.sound.note')}</p>
    </div>
  );
}

/** The screen sound's slider, named as the stage names the screen ("Jonas’s screen"); none while they share no sound. */
function screenLabel(t: T, live: LiveValue, person: MediaPerson): string | null {
  return person.screenSound ? t('call.screenOf', { name: live.nameOf(person.userId).split(' ')[0]! }) : null;
}

/**
 * A remote person's face in the strip becomes a button that opens their sound; your own face and a call without sound settings
 * are shown as they were. A person muted for you shows the quiet mark in place of the microphone's.
 */
export function FaceSound({ live, person, children }: { live: LiveValue; person: MediaPerson; children: ReactNode }) {
  const t = useT('call');
  const audio = live.audio;
  const snap = useAudioSnapshot(audio);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (person.local || !audio || !snap) return <>{children}</>;
  const name = live.fullName(person.userId);
  const muted = personSound(snap.prefs, person.userId).muted;
  return (
    <span className="lv-facesound">
      <button ref={button} type="button" className="lv-facesound__btn" aria-haspopup="dialog" aria-expanded={open}
        aria-label={t('call.sound.from', { name, muted: muted ? 'yes' : 'no' })} data-tip={open ? undefined : t('call.sound.fromShort', { name })} onClick={() => setOpen((value) => !value)}>
        {children}
        {muted ? <span className="lv-face__muted lv-face__quiet" aria-hidden="true"><Icon name="quiet" size={9} /></span> : null}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={button} align="start" label={t('call.sound.fromShort', { name })} className="lv-pop--person">
        <PersonSoundBody audio={audio} userId={person.userId} name={name} screen={screenLabel(t, live, person)} />
      </Popover>
    </span>
  );
}

/** The same two rows under a person in ⋯ › Here now, behind a quiet Volume button, so every device reaches them. */
export function PersonSound({ live, person }: { live: LiveValue; person: MediaPerson }) {
  const t = useT('call');
  const audio = live.audio;
  const snap = useAudioSnapshot(audio);
  const [open, setOpen] = useState(false);
  if (person.local || !audio || !snap) return null;
  const muted = personSound(snap.prefs, person.userId).muted;
  const name = live.fullName(person.userId);
  return (
    <>
      <Button variant="quiet" icon={muted ? 'quiet' : 'hearing'} aria-expanded={open} aria-label={t('call.sound.from', { name, muted: muted ? 'yes' : 'no' })}
        onClick={() => setOpen((value) => !value)}>{muted ? t('call.sound.muted') : t('call.sound.volume')}</Button>
      {open ? <div className="lv-person__sound"><PersonSoundBody audio={audio} userId={person.userId} name={null} screen={screenLabel(t, live, person)} /></div> : null}
    </>
  );
}
