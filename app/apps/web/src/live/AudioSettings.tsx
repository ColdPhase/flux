import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import '../app/settings.css';
import { useT } from '../i18n';
import { Button, Icon, IconButton, MEDIA, Sheet, useMediaQuery, useStripOnlyModal, useToast } from '../ui';
import { Option, Select } from '../ui/Select';
import { Slider } from '../ui/Slider';
import { SwitchRow } from '../ui/SwitchRow';
import { closeAudioSettings, openAudioSettings, toggleAudioSettings, useAudioSettingsOpen, useAudioSnapshot } from './audio-settings-state';
import { meterWord } from './audio-prefs';
import type { CallAudio, MeterState } from './call-audio';
import { DeviceButton } from './DeviceButton';
import type { LiveValue } from './LiveProvider';
import { Popover } from './Popover';
import { deviceName, said } from '../i18n/say';
import './audio-settings.css';

/** Words (message keys) for a meter that is not running; "Speaking" and "Quiet" come from the level itself. */
const METER_WORDS: Partial<Record<MeterState, string>> = {
  idle: 'call.meter.starting',
  starting: 'call.meter.starting',
  blocked: 'call.meter.blocked',
  none: 'call.meter.none',
  unavailable: 'call.meter.unavailable',
};

/**
 * The level as a bar and one word that is its text alternative (it changes only when the word does): the bar moves with the voice, and
 * "Speaking" holds for a moment, so the word does not flicker between syllables. Shared by Audio settings and the preview before a call (#1706).
 */
export function useLevelWord(active: boolean, read: () => number, fill: RefObject<HTMLSpanElement | null>): 'Speaking' | 'Quiet' {
  const [word, setWord] = useState<'Speaking' | 'Quiet'>('Quiet');
  useEffect(() => {
    if (!active) return undefined;
    const bar = fill.current;
    let frame = 0;
    let loudAt = -Infinity;
    let shown: 'Speaking' | 'Quiet' = 'Quiet';
    const tick = (now: number) => {
      const level = read();
      fill.current?.style.setProperty('--level', level.toFixed(3));
      if (meterWord(level) === 'Speaking') loudAt = now;
      const next = now - loudAt < 700 ? 'Speaking' : 'Quiet';
      if (next !== shown) { shown = next; setWord(next); }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(frame); bar?.style.setProperty('--level', '0'); setWord('Quiet'); };
    // `read` is a stable reader of one object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, fill]);
  return word;
}

/** The input level: a bar that follows the voice, and one word that is its text alternative. */
function Meter({ audio, state, sending }: { audio: CallAudio; state: MeterState; sending: boolean }) {
  const t = useT('call');
  const fill = useRef<HTMLSpanElement>(null);
  const word = useLevelWord(state === 'live', () => audio.level(), fill);

  if (state === 'ask') {
    return (
      <div className="lv-meter lv-meter--ask">
        <Button variant="secondary" icon="mic" onClick={() => void audio.testMicrophone()}>{t('call.audio.test')}</Button>
        <span className="lv-meter__note">{t('call.audio.onlyYou')}</span>
      </div>
    );
  }
  if (state !== 'live') return <p className="lv-meter__note" role="status">{METER_WORDS[state] ? t(METER_WORDS[state]!) : ''}</p>;
  const shown = word === 'Speaking' ? t('call.meter.speaking') : t('call.meter.quiet');
  return (
    <div className="lv-meter">
      <span className="lv-meter__row">
        <span className="lv-meter__track" role="img" aria-label={t('call.meter.level', { word: shown })}><span ref={fill} className="lv-meter__fill" /></span>
        <span className="lv-meter__word" aria-hidden="true">{shown}</span>
      </span>
      {!sending ? <span className="lv-meter__note">{t('call.audio.onlyYou')}</span> : null}
    </div>
  );
}

/**
 * Microphone and speakers of the call (#1244), in a popover under the strip or a sheet. Everything here is this person's own and
 * local: nothing is sent to anyone, and the meter listens only while this is open.
 */
export function AudioPanel({ live, onClose }: { live: LiveValue; onClose(): void }) {
  const t = useT('call');
  const audio = live.audio;
  const snap = useAudioSnapshot(audio);
  const micId = useId();
  const outId = useId();
  const sending = !!live.media?.people.find((person) => person.local)?.mic;
  useEffect(() => {
    void audio?.startMeter();
    return () => audio?.stopMeter();
  }, [audio]);
  if (!audio || !snap) return null;
  const { support, prefs } = snap;
  const switches = support.noiseSuppression || support.echoCancellation || support.autoGain;

  return (
    <div className="lv-panel lv-audio">
      <header className="lv-panel__head">
        <IconButton icon="x" label={t('call.audio.close')} onClick={onClose} className="lv-panel__close" />
        <h2 className="lv-panel__t">{t('call.audio.title')}</h2>
      </header>
      {snap.notice ? <p className="lv-audio__notice" role="status"><Icon name="alert" size={14} />{said(t, snap.notice)}</p> : null}

      <section className="lv-panel__sec" aria-labelledby={micId}>
        <h3 id={micId}>{t('call.microphone')}</h3>
        <Select aria-label={t('call.microphone')} className="lv-audio__select" value={snap.inputId} onChange={(id) => void audio.setMicDevice(id)} data-autofocus>
          {snap.inputs.map((device) => <Option key={device.id} value={device.id}>{deviceName(t, device)}</Option>)}
        </Select>
        <Meter audio={audio} state={snap.meter} sending={sending} />
        {support.gain ? <Slider label={t('call.audio.micVolume')} value={prefs.micVolume} onChange={(value) => void audio.setMicVolume(value)} /> : null}
        {switches ? (
          <div className="lv-audio__switches">
            {support.noiseSuppression ? <SwitchRow label={t('call.audio.noise')} checked={prefs.noiseSuppression} onChange={(on) => void audio.setSwitch('noiseSuppression', on)} /> : null}
            {support.echoCancellation ? <SwitchRow label={t('call.audio.echo')} checked={prefs.echoCancellation} onChange={(on) => void audio.setSwitch('echoCancellation', on)} /> : null}
            {support.autoGain ? <SwitchRow label={t('call.audio.gain')} checked={prefs.autoGain} onChange={(on) => void audio.setSwitch('autoGain', on)} /> : null}
          </div>
        ) : null}
      </section>

      <section className="lv-panel__sec" aria-labelledby={outId}>
        <h3 id={outId}>{t('call.audio.speakers')}</h3>
        <div className="lv-audio__out">
          {support.chooseOutput ? (
            snap.askOutput
              ? <Button variant="secondary" onClick={() => void audio.chooseOutputWithBrowser()}>{t('call.audio.chooseSpeakers')}</Button>
              : (
                <Select aria-label={t('call.audio.speakers')} className="lv-audio__select" value={snap.outputId} onChange={(id) => void audio.setSpeaker(id)}>
                  {snap.outputs.map((device) => <Option key={device.id} value={device.id}>{deviceName(t, device)}</Option>)}
                </Select>
              )
          ) : null}
          <Button variant="quiet" icon="hearing" aria-disabled={snap.testing || undefined} onClick={() => void audio.testSound()}>{snap.testing ? t('call.audio.playing') : t('call.audio.testSound')}</Button>
        </div>
        {support.outputVolume ? (
          <Slider label={t('call.audio.everything')} max={100} value={prefs.masterVolume} onChange={(value) => audio.setMaster(value)} />
        ) : null}
        {!support.chooseOutput || !support.outputVolume ? (
          <p className="lv-help">
            <Icon name="hearing" size={14} />
            <span>{support.outputVolume ? t('call.audio.systemOutput') : t('call.audio.phoneButtons')}</span>
          </p>
        ) : null}
      </section>
    </div>
  );
}

/**
 * The strip's microphone: its button, and on a computer a small arrow that opens Audio settings. The settings are a popover under
 * the strip, or a sheet where the strip's popovers cannot reach (a phone, or a thread sheet covering the work).
 */
export function MicControl({ live }: { live: LiveValue }) {
  const t = useT('call');
  const phone = useMediaQuery(MEDIA.phone);
  const stripOnly = useStripOnlyModal();
  const open = useAudioSettingsOpen();
  const snap = useAudioSnapshot(live.audio);
  const toast = useToast();
  const arrow = useRef<HTMLButtonElement>(null);
  const [as, setAs] = useState<'sheet' | 'popover'>('popover');
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setAs(phone || stripOnly ? 'sheet' : 'popover');
  }
  // A popover would sit under a thread sheet's frame: it closes when one opens (the strip's other popover does the same).
  useEffect(() => { if (open && as === 'popover' && stripOnly && !phone) closeAudioSettings(); }, [open, as, stripOnly, phone]);
  // Closed with the strip's devices (Quiet, leaving): nothing stays open for the next call.
  useEffect(() => () => closeAudioSettings(), []);
  // A device that disappeared says so once, however the settings are closed.
  const seen = useRef(snap?.alert?.id ?? 0);
  const alertId = snap?.alert?.id ?? 0;
  const alertMessage = snap?.alert?.message;
  useEffect(() => {
    if (alertId > seen.current && alertMessage) toast({ message: said(t, alertMessage) });
    seen.current = alertId;
  }, [alertId, alertMessage, toast, t]);

  const panel = <AudioPanel live={live} onClose={closeAudioSettings} />;
  return (
    <>
      <DeviceButton kind="mic" live={live} />
      {!phone && live.audio ? (
        <IconButton ref={arrow} icon="chevron-down" size={12} label={t('call.audioSettings')} className="lv-mic__more" aria-haspopup="dialog" aria-expanded={open}
          onClick={toggleAudioSettings} />
      ) : null}
      {live.audio ? (
        as === 'sheet'
          ? <Sheet open={open} onClose={closeAudioSettings} label={t('call.audioSettings')} className="lv-sheet">{panel}</Sheet>
          : <Popover open={open} onClose={closeAudioSettings} anchorRef={arrow} label={t('call.audioSettings')} className="lv-pop--audio">{panel}</Popover>
      ) : null}
    </>
  );
}

/** ⋯'s row: the same settings from every device, including the phone, which has no arrow beside its microphone. */
export function AudioSettingsRow({ onOpen }: { onOpen(): void }) {
  const t = useT('call');
  return (
    <button type="button" className="lv-audio-row" aria-haspopup="dialog" onClick={() => { onOpen(); openAudioSettings(); }}>
      <Icon name="hearing" size={16} />
      <span className="lv-audio-row__b"><b>{t('call.audioSettings')}</b><span>{t('call.audio.rowHint')}</span></span>
      <Icon name="chevron-right" size={14} />
    </button>
  );
}
