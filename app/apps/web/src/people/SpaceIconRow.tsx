import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useRevalidator } from 'react-router';
import { PICTURE_LIMITS, type Project, type SpaceIcon } from '@flux/contracts';
import { removeSpaceIcon, setSpaceEmoji, setSpacePicture } from '../project/api';
import { Button, Icon } from '../ui';
import { useFocusBack } from '../ui/focusBack';
import { SpaceFace } from '../ui/SpaceFace';
import { photoProblem } from './photos';
import { problemText } from './api';
import { useT } from '../i18n';

/** The picker's emoji (F-040, design README "Space icons"): 32 calm, common ones, in rows of 8. */
export const SPACE_EMOJI = [
  '🌱', '🌿', '🌻', '🍀', '🌊', '🔥', '⭐', '☀️',
  '🌙', '⚡', '💡', '🎯', '🚀', '🛠️', '📦', '📚',
  '📝', '📣', '💬', '🎨', '🎵', '📷', '🧪', '🔬',
  '💻', '📈', '💰', '🏠', '🏗️', '🚲', '☕', '❤️',
];

const KIND = (icon: SpaceIcon | null | undefined) => (icon?.emoji ? 'people.icon.kind.emoji' : icon?.picture ? 'people.icon.kind.picture' : 'people.icon.kind.letter');
type Choice = { emoji: string } | { file: File; url: string } | { letter: true };

/**
 * The space's icon (F-040, #1227) as the second row of its Name card: the tile and its kind, and Change for the people who can rename
 * the space. Change opens in place: the emoji, Choose a picture… and Use the letter, the tile beside the name showing the choice,
 * and one Save icon.
 */
export function SpaceIconRow({ project, manager, companyName, onChanged }: {
  project: Project; manager: boolean; companyName: string; onChanged: (message: string) => void;
}) {
  const t = useT('people');
  const revalidator = useRevalidator();
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const pictureUrl = choice && 'url' in choice ? choice.url : null;
  useEffect(() => () => { if (pictureUrl) URL.revokeObjectURL(pictureUrl); }, [pictureUrl]);
  const close = () => { setOpen(false); setChoice(null); setProblem(''); };
  useFocusBack(changeRef, open);
  async function pick(file: File | undefined) {
    if (!file) return;
    const found = await photoProblem(file, { bytes: PICTURE_LIMITS.spaceIconBytes, words: t('people.icon.limit') });
    if (found) { setChoice(null); setProblem(found); return; }
    setProblem('');
    setChoice({ file, url: URL.createObjectURL(file) });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!choice || busy) return;
    setBusy(true); setProblem('');
    try {
      if ('emoji' in choice) await setSpaceEmoji(project.id, choice.emoji);
      else if ('file' in choice) await setSpacePicture(project.id, choice.file);
      else await removeSpaceIcon(project.id);
      close();
      onChanged('letter' in choice ? t('people.icon.letterAgain', { name: project.name }) : t('people.icon.changed', { name: project.name }));
      revalidator.revalidate();
    } catch (error) {
      setProblem(problemText(error, { workspace: companyName }) || t('people.icon.saveFailed'));
    } finally { setBusy(false); }
  }
  // The tile beside the name shows the choice before it is saved.
  const shown: SpaceIcon | null = !choice ? project.icon : 'emoji' in choice ? { emoji: choice.emoji } : null;
  return (
    <div className="spset__icon" data-space-icon="">
      <div className="sset-row spset__name">
        <span className="spset__tile" aria-hidden="true">
          {choice && 'url' in choice ? <img className="space-face space-face--pic" alt="" src={choice.url} /> : <SpaceFace name={project.name} icon={shown} size={28} />}
        </span>
        <span className="spset__icon-b"><b>{t('people.icon.title')}</b><span className="sset-row__s">{choice ? t('people.icon.notSaved') : t(KIND(project.icon))}</span></span>
        {manager ? <Button ref={changeRef} variant="quiet" size="sm" aria-expanded={open} aria-controls={open ? formId : undefined} aria-label={open ? t('people.icon.cancelAria') : t('people.icon.changeAria', { name: project.name })}
          onClick={() => (open ? close() : setOpen(true))}>{open ? t('people.space.cancel') : t('people.space.change')}</Button> : null}
      </div>
      {open ? (
        <form id={formId} className="spset__icon-form" noValidate onSubmit={(event) => void save(event)}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
          <input ref={input} className="ui-vh" type="file" accept="image/png,image/jpeg,image/webp" tabIndex={-1} aria-hidden="true"
            onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = ''; }} />
          <div className="spset__emoji" role="group" aria-label={t('people.icon.kind.emoji')}>
            {SPACE_EMOJI.map((emoji) => {
              // The saved emoji is pressed until something else is chosen.
              const on = choice ? 'emoji' in choice && choice.emoji === emoji : project.icon?.emoji === emoji;
              return (
                <button key={emoji} type="button" className={`spset__emoji-b${on ? ' is-on' : ''}`} aria-pressed={on} aria-label={emoji}
                  onClick={() => { setProblem(''); setChoice({ emoji }); }}>
                  <span className="spset__tile" aria-hidden="true"><span className="space-face space-face--emoji">{emoji}</span></span>
                </button>
              );
            })}
          </div>
          {problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p> : null}
          <div className="details__actions">
            <Button variant="quiet" onClick={() => input.current?.click()}>{t('people.icon.choose')}</Button>
            {project.icon ? <Button variant="quiet" aria-pressed={!!choice && 'letter' in choice} onClick={() => { setProblem(''); setChoice({ letter: true }); }}>{t('people.icon.useLetter')}</Button> : null}
            {choice ? <Button type="submit" variant="primary" busy={busy}>{t('people.icon.save')}</Button> : null}
          </div>
        </form>
      ) : null}
    </div>
  );
}
