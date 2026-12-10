import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { REPEAT_MAX_EVERY, dayInZone, nextRepeatDay, normalizeRepeat, sameRepeat, type TaskRepeat } from '@flux/contracts';
import { Button, Icon } from '../ui';
import { browserZone } from '../app/timeZone';
import { useT } from '../i18n';
import { dayWords, taskNumber } from './format';
import { repeatChoiceTexts, repeatTextInline, weekdayShort, weekdayWord } from './repeatText';

// The Repeat section of the due day's picker (#1698, C-94; design task-fields.md "Repeat"): Never, Every day, Every weekday, Every week on the day,
// Every 2 weeks on the day, Every month on its number, and Custom…, with a note under it of when the next one appears. A choice saves at once.
// The choices are one radio group (the ARIA pattern): one Tab stop, the chosen one (the first when none is), and the arrow keys move to the next
// choice and choose it (the Unit choices in Custom… too). Custom… reveals its fields; the press, Enter or Space on it moves focus into the first of them.

const UNITS = [{ unit: 'day', key: 'work.repeat.unit.day' }, { unit: 'week', key: 'work.repeat.unit.week' }, { unit: 'month', key: 'work.repeat.unit.month' }] as const;
const WEEK = [1, 2, 3, 4, 5, 6, 7] as const;
/** The step of an arrow key in a radio group (1 next, -1 previous), 0 for any other key or one with a modifier. */
const arrowStep = (event: KeyboardEvent) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
  return event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
};

/** A draft of "Custom…": the fields as typed, turned into a rule only when they make a whole one. */
interface Draft { unit: TaskRepeat['unit']; every: string; weekdays: number[]; monthDay: string }

const draftOf = (repeat: TaskRepeat | null, dueOn: string): Draft => {
  if (repeat?.unit === 'week') return { unit: 'week', every: String(repeat.every), weekdays: [...repeat.weekdays], monthDay: String(Number(dueOn.slice(8, 10))) };
  if (repeat?.unit === 'month') return { unit: 'month', every: String(repeat.every), weekdays: [], monthDay: String(repeat.monthDay) };
  return { unit: repeat?.unit ?? 'day', every: String(repeat?.every ?? 1), weekdays: [new Date(`${dueOn}T00:00:00Z`).getUTCDay() || 7], monthDay: String(Number(dueOn.slice(8, 10))) };
};

const ruleOf = (draft: Draft): TaskRepeat | null => normalizeRepeat(draft.unit === 'day' ? { unit: 'day', every: Number(draft.every) }
  : draft.unit === 'week' ? { unit: 'week', every: Number(draft.every), weekdays: draft.weekdays }
    : { unit: 'month', every: Number(draft.every), monthDay: Number(draft.monthDay) });

export function RepeatPicker({ number, dueOn, repeat, disabled, onChoose }: {
  number: number;
  /** The task's due day, or null while it has none (a repeat then sets today). */
  dueOn: string | null;
  repeat: TaskRepeat | null;
  disabled?: boolean;
  onChoose: (rule: TaskRepeat | null) => Promise<boolean>;
}) {
  const t = useT('work');
  const heading = useId();
  const today = dayInZone(new Date(), browserZone());
  const base = dueOn ?? today;
  const choices = repeatChoiceTexts(base);
  const ready = choices.some((choice) => sameRepeat(choice.rule, repeat));
  const [custom, setCustom] = useState(false);
  const customButton = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const everyField = useRef<HTMLInputElement>(null);
  const reveal = useRef(false);
  const rowsId = useId();
  // The fields close and the focus goes back to "Custom…", never to the page, where Esc no longer closes the picker.
  const closeCustom = () => { setCustom(false); requestAnimationFrame(() => customButton.current?.focus({ preventScroll: true })); };
  const [draft, setDraft] = useState<Draft>(() => draftOf(repeat, base));
  const rule = ruleOf(draft);
  const customChosen = custom || (!!repeat && !ready);
  const next = repeat ? nextRepeatDay(repeat, base, today) : null;
  // The one Tab stop of the group: the chosen choice, else Custom… while its fields are open or a rule of its own is set, else the first.
  const chosen = choices.findIndex((choice) => sameRepeat(choice.rule, repeat) && !custom);
  const stop = chosen >= 0 ? chosen : customChosen ? choices.length : 0;
  // A press on Custom… moves focus into the first field it reveals, so a screen reader reads where it went.
  useLayoutEffect(() => {
    if (!custom || !reveal.current) return;
    reveal.current = false;
    everyField.current?.focus({ preventScroll: true });
  }, [custom]);

  const choose = (value: TaskRepeat | null) => { if (!disabled) void onChoose(value); };
  const openCustom = () => { setDraft(draftOf(repeat, base)); setCustom(true); };
  /** An arrow moves to the next (or previous) choice and chooses it, wrapping round; Custom… is chosen by revealing its fields, which keep focus off. */
  const onArrow = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = arrowStep(event);
    const radios = [...(group.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])];
    const at = radios.findIndex((radio) => radio === document.activeElement);
    if (!delta || at < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const to = (at + delta + radios.length) % radios.length;
    radios[to]?.focus({ preventScroll: true });
    const choice = choices[to];
    if (!choice) { if (!custom) openCustom(); return; }
    setCustom(false);
    if (!sameRepeat(choice.rule, repeat)) choose(choice.rule);
  };
  /** The Unit choices are a radio group the same way: one Tab stop (the chosen unit), and an arrow chooses the next or previous one. */
  const onUnitArrow = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = arrowStep(event);
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const at = radios.findIndex((radio) => radio === document.activeElement);
    if (!delta || at < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const to = (at + delta + radios.length) % radios.length;
    radios[to]?.focus({ preventScroll: true });
    field({ unit: UNITS[to]!.unit });
  };
  const field = (patch: Partial<Draft>) => setDraft((was) => ({ ...was, ...patch }));
  const toggle = (weekday: number) => field({ weekdays: draft.weekdays.includes(weekday) ? draft.weekdays.filter((day) => day !== weekday) : [...draft.weekdays, weekday].sort((a, b) => a - b) });

  return (
    <section className="rpt" aria-labelledby={heading}>
      <h3 id={heading} className="rpt__h">{t('work.repeat.heading')}</h3>
      <div ref={group} role="radiogroup" aria-labelledby={heading} className="rpt__opts" onKeyDown={onArrow}>
        {choices.map((choice, index) => {
          const on = sameRepeat(choice.rule, repeat) && !custom;
          return (
            <button key={choice.words} type="button" role="radio" aria-checked={on} tabIndex={index === stop ? 0 : -1} className="rpt__opt" data-on={on ? '' : undefined} aria-disabled={disabled || undefined}
              onClick={() => { setCustom(false); choose(choice.rule); }}>
              <span>{choice.words}</span>{on ? <Icon name="check" size={14} /> : null}
            </button>
          );
        })}
        <button ref={customButton} type="button" role="radio" aria-checked={customChosen} aria-controls={custom ? rowsId : undefined} tabIndex={stop === choices.length ? 0 : -1} className="rpt__opt"
          data-on={customChosen ? '' : undefined} aria-disabled={disabled || undefined}
          onClick={() => { if (custom) setCustom(false); else { reveal.current = true; openCustom(); } }}>
          <span>{customChosen && !custom && repeat && !ready ? t('work.repeat.customRow', { words: repeatTextInline(repeat) }) : t('work.repeat.custom')}</span>{customChosen && !custom ? <Icon name="check" size={14} /> : null}
        </button>
      </div>
      {custom ? (
        <div id={rowsId} className="rpt__custom" role="group" aria-label={t('work.repeat.customAria')}>
          <label className="rpt__every"><span>{t('work.repeat.every')}</span>
            <input ref={everyField} type="number" inputMode="numeric" min={1} max={REPEAT_MAX_EVERY} value={draft.every} aria-label={t('work.repeat.everyAria')} className="rpt__num"
              onChange={(event) => field({ every: event.target.value })} />
          </label>
          <div role="radiogroup" aria-label={t('work.repeat.unitAria')} className="rpt__units" onKeyDown={onUnitArrow}>
            {UNITS.map(({ unit, key }) => (
              <button key={unit} type="button" role="radio" aria-checked={draft.unit === unit} tabIndex={draft.unit === unit ? 0 : -1} className="rpt__unit" data-on={draft.unit === unit ? '' : undefined}
                onClick={() => field({ unit })}>{t(key, { count: Number(draft.every) })}</button>
            ))}
          </div>
          {draft.unit === 'week' ? (
            <div role="group" aria-label={t('work.repeat.daysAria')} className="rpt__days">
              {WEEK.map((weekday) => (
                <button key={weekday} type="button" role="checkbox" aria-checked={draft.weekdays.includes(weekday)} aria-label={weekdayWord(weekday)} className="rpt__day"
                  data-on={draft.weekdays.includes(weekday) ? '' : undefined} onClick={() => toggle(weekday)}>{weekdayShort(weekday)}</button>
              ))}
            </div>
          ) : null}
          {draft.unit === 'month' ? (
            <label className="rpt__every"><span>{t('work.repeat.onDay')}</span>
              <input type="number" inputMode="numeric" min={1} max={31} value={draft.monthDay} aria-label={t('work.repeat.monthDayAria')} className="rpt__num" onChange={(event) => field({ monthDay: event.target.value })} />
              <small className="rpt__hint">{t('work.repeat.lastDay')}</small>
            </label>
          ) : null}
          <div className="rpt__acts">
            <Button variant="primary" size="sm" disabled={!rule} aria-disabled={disabled || undefined} onClick={() => { if (rule && !disabled) void onChoose(rule).then((ok) => { if (ok) closeCustom(); }); }}>{t('work.repeat.done')}</Button>
            <Button variant="quiet" size="sm" onClick={closeCustom}>{t('work.repeat.cancel')}</Button>
          </div>
        </div>
      ) : null}
      {repeat && next ? <p className="rpt__note">{t('work.repeat.next', { number: taskNumber({ number }), day: dayWords(next) })}</p> : null}
      {repeat ? <p className="rpt__note">{t('work.repeat.stops')}</p> : null}
    </section>
  );
}
