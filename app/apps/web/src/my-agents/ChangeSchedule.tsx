import { useId, useState } from 'react';
import type { AssistantJob, AssistantJobSchedule } from '@flux/contracts';
import { Button } from '../ui';
import { Option, Select } from '../ui/Select';
import { TimeField } from '../ui/TimeField';
import type { AgentSchedulesState } from './useAgentSchedules';
import { useT } from '../i18n';
import { formatDate } from '../i18n/format';

// Change (F-036 AG-9, #858; mockup AgentReports "Turned on · Change"): what a schedule does, in the owner's own words, and for a daily, weekday or
// weekly one the time. Any other time is changed by telling the agent. Change edits the wording only: the web addresses a run of the schedule may
// read were fixed when it was prepared, from the owner's own request (C-30), so an address typed here is not read; the owner asks the agent again.

/** A time input wants "09:00"; a schedule may hold "9:00". */
const clockValue = (at: string) => (/^\d:\d\d$/.test(at) ? `0${at}` : at);

/** A week's day names in the language in use, Monday first (the 1st of January 2024 was a Monday). */
const dayName = (index: number) => formatDate(new Date(2024, 0, 1 + index), { weekday: 'long' });
const DAYS = [0, 1, 2, 3, 4, 5, 6];

/** The kinds whose time is one clock time (and a weekday): the others are changed by telling the agent. */
const timed = (schedule: AssistantJobSchedule): schedule is Extract<AssistantJobSchedule, { kind: 'daily' | 'weekdays' | 'weekly' }> =>
  schedule.kind === 'daily' || schedule.kind === 'weekdays' || schedule.kind === 'weekly';

export function ChangeSchedule({ job, state, agentName, onDone }: { job: AssistantJob; state: AgentSchedulesState; agentName: string; onDone: () => void }) {
  const t = useT('myagents');
  const id = useId();
  const [text, setText] = useState(job.text);
  const [at, setAt] = useState(timed(job.schedule) ? clockValue(job.schedule.at) : '');
  const [weekday, setWeekday] = useState(job.schedule.kind === 'weekly' ? job.schedule.weekday : 1);
  const same = text.trim() === job.text && (!timed(job.schedule) || (at === clockValue(job.schedule.at) && (job.schedule.kind !== 'weekly' || weekday === job.schedule.weekday)));
  async function save() {
    if (same) { onDone(); return; }
    const schedule: AssistantJobSchedule | null = !timed(job.schedule) || !at ? null
      : job.schedule.kind === 'weekly' ? { kind: 'weekly', at, weekday } : { kind: job.schedule.kind, at };
    if (await state.change(job, { text, ...(schedule ? { schedule } : {}) })) onDone();
  }
  return (
    <form className="agc__change" aria-label={t('myagents.sched.changeLabel', { title: job.title })} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className="agp__label" htmlFor={`${id}-text`}>{t('myagents.change.text', { name: agentName })}</label>
      <textarea id={`${id}-text`} className="agp__input agp__text" rows={3} maxLength={4000} value={text} onChange={(event) => setText(event.target.value)} />
      <p className="agp__hint">{t('myagents.change.hint', { name: agentName })}</p>
      {timed(job.schedule) ? (
        <div className="agc__change-when">
          {job.schedule.kind === 'weekly' ? (
            <Select aria-label={t('myagents.change.day')} value={weekday} onChange={(next) => setWeekday(Number(next))}>
              {DAYS.map((index) => <Option key={index} value={index + 1}>{dayName(index)}</Option>)}
            </Select>
          ) : <span className="agp__hint">{job.schedule.kind === 'daily' ? t('myagents.change.daily') : t('myagents.change.weekdays')}</span>}
          <TimeField aria-label={t('myagents.change.time')} value={at} onChange={setAt} />
        </div>
      ) : <p className="agp__hint">{t('myagents.change.tell', { name: agentName })}</p>}
      <div className="agc__change-actions">
        <Button type="submit" variant="primary" size="sm" busy={state.busy === job.id} disabled={!text.trim()}>{t('myagents.common.save')}</Button>
        <Button type="button" variant="secondary" size="sm" onClick={onDone}>{t('myagents.common.cancel')}</Button>
      </div>
    </form>
  );
}
