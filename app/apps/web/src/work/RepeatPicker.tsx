import { useId, useRef, useState } from 'react';
import { REPEAT_MAX_EVERY, dayInZone, nextRepeatDay, normalizeRepeat, repeatChoices, repeatWords, sameRepeat, weekdayName, type TaskRepeat } from '@flux/contracts';
import { Button, Icon } from '../ui';
import { browserZone } from '../app/timeZone';
import { dayWords, taskNumber } from './format';

// The Repeat section of the due day's picker (#1698, C-94; design task-fields.md "Repeat"): Never, Every day, Every weekday, Every week on the day,
// Every 2 weeks on the day, Every month on its number, and Custom…, with a note under it of when the next one appears. A choice saves at once.

const UNITS = [{ unit: 'day', words: 'days' }, { unit: 'week', words: 'weeks' }, { unit: 'month', words: 'months' }] as const;
const WEEK = [1, 2, 3, 4, 5, 6, 7] as const;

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
  const heading = useId();
  const today = dayInZone(new Date(), browserZone());
  const base = dueOn ?? today;
  const choices = repeatChoices(base);
  const ready = choices.some((choice) => sameRepeat(choice.rule, repeat));
  const [custom, setCustom] = useState(false);
  const customButton = useRef<HTMLButtonElement>(null);
  // The fields close and the focus goes back to "Custom…", never to the page, where Esc no longer closes the picker.
  const closeCustom = () => { setCustom(false); requestAnimationFrame(() => customButton.current?.focus({ preventScroll: true })); };
  const [draft, setDraft] = useState<Draft>(() => draftOf(repeat, base));
  const rule = ruleOf(draft);
  const customChosen = custom || (!!repeat && !ready);
  const next = repeat ? nextRepeatDay(repeat, base, today) : null;

  const choose = (value: TaskRepeat | null) => { if (!disabled) void onChoose(value); };
  const field = (patch: Partial<Draft>) => setDraft((was) => ({ ...was, ...patch }));
  const toggle = (weekday: number) => field({ weekdays: draft.weekdays.includes(weekday) ? draft.weekdays.filter((day) => day !== weekday) : [...draft.weekdays, weekday].sort((a, b) => a - b) });

  return (
    <section className="rpt" aria-labelledby={heading}>
      <h3 id={heading} className="rpt__h">Repeat</h3>
      <div role="radiogroup" aria-labelledby={heading} className="rpt__opts">
        {choices.map((choice) => {
          const on = sameRepeat(choice.rule, repeat) && !custom;
          return (
            <button key={choice.words} type="button" role="radio" aria-checked={on} className="rpt__opt" data-on={on ? '' : undefined} aria-disabled={disabled || undefined}
              onClick={() => { setCustom(false); choose(choice.rule); }}>
              <span>{choice.words}</span>{on ? <Icon name="check" size={14} /> : null}
            </button>
          );
        })}
        <button ref={customButton} type="button" role="radio" aria-checked={customChosen} className="rpt__opt" data-on={customChosen ? '' : undefined} aria-disabled={disabled || undefined}
          aria-expanded={custom} onClick={() => { setDraft(draftOf(repeat, base)); setCustom(!custom); }}>
          <span>{customChosen && !custom && repeat && !ready ? `Custom · ${customWords(repeat)}` : 'Custom…'}</span>{customChosen && !custom ? <Icon name="check" size={14} /> : null}
        </button>
      </div>
      {custom ? (
        <div className="rpt__custom" role="group" aria-label="Custom repeat">
          <label className="rpt__every"><span>Every</span>
            <input type="number" inputMode="numeric" min={1} max={REPEAT_MAX_EVERY} value={draft.every} aria-label="Every how many" className="rpt__num"
              onChange={(event) => field({ every: event.target.value })} />
          </label>
          <div role="radiogroup" aria-label="Unit" className="rpt__units">
            {UNITS.map(({ unit, words }) => (
              <button key={unit} type="button" role="radio" aria-checked={draft.unit === unit} className="rpt__unit" data-on={draft.unit === unit ? '' : undefined}
                onClick={() => field({ unit })}>{Number(draft.every) === 1 ? words.slice(0, -1) : words}</button>
            ))}
          </div>
          {draft.unit === 'week' ? (
            <div role="group" aria-label="On which days" className="rpt__days">
              {WEEK.map((weekday) => (
                <button key={weekday} type="button" role="checkbox" aria-checked={draft.weekdays.includes(weekday)} aria-label={weekdayName(weekday)} className="rpt__day"
                  data-on={draft.weekdays.includes(weekday) ? '' : undefined} onClick={() => toggle(weekday)}>{weekdayName(weekday).slice(0, 2)}</button>
              ))}
            </div>
          ) : null}
          {draft.unit === 'month' ? (
            <label className="rpt__every"><span>On day</span>
              <input type="number" inputMode="numeric" min={1} max={31} value={draft.monthDay} aria-label="Day of the month" className="rpt__num" onChange={(event) => field({ monthDay: event.target.value })} />
              <small className="rpt__hint">the last day of a shorter month</small>
            </label>
          ) : null}
          <div className="rpt__acts">
            <Button variant="primary" size="sm" disabled={!rule} aria-disabled={disabled || undefined} onClick={() => { if (rule && !disabled) void onChoose(rule).then((ok) => { if (ok) closeCustom(); }); }}>Done</Button>
            <Button variant="quiet" size="sm" onClick={closeCustom}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {repeat && next ? <p className="rpt__note">When {taskNumber({ number })} is done, the next one appears in To do for {dayWords(next)}, with the same owners, labels and an unticked checklist.</p> : null}
      {repeat ? <p className="rpt__note">Clearing the day stops the repeat.</p> : null}
    </section>
  );
}

/** "every 3 days" for the Custom row once a custom rule is set. */
const customWords = (repeat: TaskRepeat) => repeatWords(repeat).replace(/^Every/, 'every');
