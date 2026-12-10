import { useEffect, useState } from 'react';
import { dayInZone, dayNumber, dayOf, instantInZone, reminderChoices, type TaskReminder } from '@flux/contracts';
import { Button, useToast } from '../ui';
import { DateField } from '../ui/DateField';
import { TimeField } from '../ui/TimeField';
import { browserZone } from '../app/timeZone';
import { clearTaskReminder, getTaskReminder, setTaskReminder } from './api';
import { dayWords } from './format';
import { PropertyMenu, type PropertyOption } from './PropertyMenu';
import { formatDate } from '../i18n/format';
import { t, useT } from '../i18n';

// The panel's Remind me row (#1697, C-94; design task-fields.md "Remind me"): a reminder is the person's own, "Tomorrow, 9:00 · only you", chosen
// from four ready times on their own clock or "Pick a date and time…", and cleared from the same menu. It is not a field of the task, so it is read
// and saved beside it and changes no version.

const CHOICE_WORDS = { later_today: 'taskpanel.remind.laterToday', tomorrow: 'taskpanel.remind.tomorrow', day_before_due: 'taskpanel.remind.dayBefore', next_monday: 'taskpanel.remind.nextMonday' } as const;
const PICK = 'pick';
const CLEAR = 'clear';
const CLOCK_HERE: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', hourCycle: 'h23', timeZone: browserZone() };
const minutesOf = (value: string) => { const [hours, minutes] = value.split(':').map(Number); return (hours ?? 0) * 60 + (minutes ?? 0); };

/** "Tomorrow, 9:00" or "Mon 14 Dec, 9:00": the day in the person's own words and their own clock. */
export function reminderWords(at: string, now = new Date()): string {
  const zone = browserZone();
  const moment = new Date(at);
  const day = dayInZone(moment, zone);
  const today = dayInZone(now, zone);
  const tomorrow = dayOf(dayNumber(today) + 1);
  const words = day === today ? t('taskpanel.remind.today') : day === tomorrow ? t('taskpanel.remind.tomorrow') : dayWords(day);
  return t('taskpanel.remind.at', { day: words, time: formatDate(moment, CLOCK_HERE).replace(/^0/, '') });
}

export function ReminderField({ workId, dueOn, disabled, onFail }: { workId: string; dueOn: string | null; disabled?: boolean; onFail: (cause: unknown) => void }) {
  const t = useT('taskpanel');
  const [reminder, setReminder] = useState<TaskReminder | null | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const toast = useToast();
  const zone = browserZone();
  // One field for each task (the panel keys it by the task), so a reminder read for another task never shows here.
  useEffect(() => {
    const controller = new AbortController();
    getTaskReminder(workId, controller.signal).then((read) => setReminder(read.reminder), () => { if (!controller.signal.aborted) setReminder(null); });
    return () => controller.abort();
  }, [workId]);

  const save = async (at: string | null) => {
    try {
      const stored = at ? await setTaskReminder(workId, at) : await clearTaskReminder(workId);
      setReminder(stored.reminder);
      return true;
    } catch (cause) { onFail(cause); return false; }
  };

  const choices = reminderChoices(now, zone, dueOn);
  const options: PropertyOption[] = [
    ...choices.map((choice) => ({ value: choice.id, label: t(CHOICE_WORDS[choice.id]), hint: choice.clock })),
    { value: PICK, label: t('taskpanel.remind.pick') },
    ...(reminder ? [{ value: CLEAR, label: t('taskpanel.remind.clear') }] : []),
  ];
  const chosen = reminder ? choices.find((choice) => choice.at === reminder.at)?.id ?? '' : '';

  if (picking) {
    return <PickMoment zone={zone} onCancel={() => setPicking(false)} onSet={async (at) => { if (await save(at)) { setPicking(false); toast({ message: t('taskpanel.remind.set', { when: reminderWords(at) }), tone: 'success' }); return true; } return false; }} />;
  }
  return (
    <PropertyMenu label={t('taskpanel.remind.label')} value={chosen} options={options} disabled={disabled || reminder === undefined} checks onOpen={() => setNow(new Date())}
      onChoose={(value) => {
        if (value === PICK) { setPicking(true); return; }
        if (value === CLEAR) { void save(null); return; }
        const choice = choices.find((entry) => entry.id === value);
        if (choice) void save(choice.at).then((ok) => { if (ok) toast({ message: t('taskpanel.remind.set', { when: reminderWords(choice.at) }), tone: 'success' }); });
      }}>
      {reminder ? <><span>{reminderWords(reminder.at)}</span><span className="wd-muted"> · {t('taskpanel.remind.onlyYou')}</span></> : <span className="wd-muted">{reminder === undefined ? '…' : t('taskpanel.remind.notSet')}</span>}
    </PropertyMenu>
  );
}

/** "Pick a date and time…": a day, a time on the person's own clock and Set. Esc leaves it. */
function PickMoment({ zone, onSet, onCancel }: { zone: string; onSet: (at: string) => Promise<boolean>; onCancel: () => void }) {
  const t = useT('taskpanel');
  const [day, setDay] = useState(() => dayInZone(new Date(Date.now() + 86_400_000), zone));
  const [time, setTime] = useState('09:00');
  const [busy, setBusy] = useState(false);
  const [late, setLate] = useState(false);
  const at = day && /^\d{2}:\d{2}$/.test(time) ? instantInZone(day, minutesOf(time), zone) : null;
  return (
    <span className="wd-remind-pick" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); } }}>
      <DateField aria-label={t('taskpanel.remind.day')} value={day} onChange={(next) => { if (next) { setDay(next); setLate(false); } }} />
      <TimeField aria-label={t('taskpanel.remind.time')} value={time} onChange={(next) => { setTime(next); setLate(false); }} />
      <Button variant="primary" size="sm" busy={busy} disabled={!at} onClick={() => {
        // A moment at least a minute ahead, on the person's own clock; the server holds the same rule.
        if (!at || at.getTime() < Date.now() + 60_000) { setLate(true); return; }
        setBusy(true); void onSet(at.toISOString()).finally(() => setBusy(false));
      }}>{t('taskpanel.remind.confirm')}</Button>
      <Button variant="quiet" size="sm" onClick={onCancel}>{t('taskpanel.action.cancel')}</Button>
      {late ? <span className="wd-muted wd-remind-note" role="status">{t('taskpanel.remind.ahead')}</span> : null}
    </span>
  );
}
