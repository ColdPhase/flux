import { LABEL_COLOURS, checklistCounts, type LabelColour, type TaskLabel, type TaskPriority, type TaskRepeat } from '@flux/contracts';
import { Icon } from '../ui';
import { t as say, useT } from '../i18n';
import { repeatText } from './repeatText';
import './taskFields.css';

// What a task shows of its priority, labels and checklist, the same on a card, a List row and the panel (C-89; #1692, #1693, #1694; design README
// "Priority", "Labels", "Checklist"). Colour is never alone: a mark has its name for a screen reader, a pill carries its words.

const PRIORITY_KEYS: Record<TaskPriority, string> = { urgent: 'work.priority.urgent', high: 'work.priority.high', normal: 'work.priority.normal', low: 'work.priority.low' };
/** A priority's word ("Urgent", "Pilny"), in the language in use: read where it is drawn, by any area. */
export const priorityWord = (priority: TaskPriority) => say(PRIORITY_KEYS[priority]);

/**
 * A priority's mark, 14 px (#1693). Urgent is a filled `--inv` rounded square with a bold "!" in `--oninv`; High is three `--t1` bars of rising
 * height; Low is the same bars with only the first in `--t3` and the others in `--line2`. Normal has none: nothing on a card and a List row,
 * a dash in the panel (`dash`).
 */
export function PriorityMark({ priority, dash = false, className }: { priority: TaskPriority; dash?: boolean; className?: string }) {
  const t = useT('work');
  const name = t('work.mark.priority', { priority: priorityWord(priority) });
  const classes = ['pri', `pri--${priority}`, className].filter(Boolean).join(' ');
  if (priority === 'urgent') {
    return (
      <svg className={classes} width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={name} focusable="false">
        <rect width="14" height="14" rx="4" className="pri__fill" />
        <path d="M7 3.4v4.1" className="pri__bang" /><circle cx="7" cy="10.3" r="1.1" className="pri__dot" />
      </svg>
    );
  }
  if (priority === 'normal') return dash ? <span className={classes} aria-hidden="true">–</span> : null;
  return (
    <svg className={classes} width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={name} focusable="false">
      <rect x="1.5" y="8" width="2.6" height="4.5" rx="1" className="pri__bar pri__bar--1" />
      <rect x="5.7" y="5" width="2.6" height="7.5" rx="1" className="pri__bar pri__bar--2" />
      <rect x="9.9" y="2" width="2.6" height="10.5" rx="1" className="pri__bar pri__bar--3" />
    </svg>
  );
}

/** One label as a pill (#1694): a 6 px dot in its colour and its name in `--t2` on the colour at a tenth; 20 px high, 22 in the panel. */
export function LabelPill({ label, className, size }: { label: Pick<TaskLabel, 'name' | 'colour'>; className?: string; size?: 'panel' }) {
  return <span className={['lbl', `lbl--${label.colour}`, size === 'panel' && 'lbl--panel', className].filter(Boolean).join(' ')}><span className="lbl__dot" aria-hidden="true" /><span className="lbl__name">{label.name}</span></span>;
}

/** A task's labels as pills in a row that wraps; nothing when it has none. Spans, so it can stand in a row that is one button (a List row). */
export function LabelPills({ labels, className, size }: { labels: readonly TaskLabel[]; className?: string; size?: 'panel' }) {
  const t = useT('work');
  if (!labels.length) return null;
  return <span className={['lbls', className].filter(Boolean).join(' ')} role="list" aria-label={t('work.mark.labels')}>{labels.map((label) => <span key={label.id} role="listitem"><LabelPill label={label} size={size} /></span>)}</span>;
}

/** The colour's dot, as a picker's row and the colour row show it. */
export function ColourDot({ colour, size = 8, className }: { colour: LabelColour; size?: number; className?: string }) {
  return <span className={['lbl-dot', `lbl--${colour}`, className].filter(Boolean).join(' ')} style={{ width: size, height: size }} aria-hidden="true" />;
}

const COLOUR_KEYS: Record<LabelColour, string> = { teal: 'work.colour.teal', indigo: 'work.colour.indigo', ochre: 'work.colour.ochre', clay: 'work.colour.clay', sage: 'work.colour.sage', plum: 'work.colour.plum', grey: 'work.colour.grey' };
/** A label colour's name, in the language in use (read where it is drawn, by any area). */
export const colourWord = (colour: LabelColour) => say(COLOUR_KEYS[colour]);
export { LABEL_COLOURS };

/** `☑ 2/5` on a card and a List row (#1692): the check-in-a-box icon and the ticked of all; nothing when the task has no items. */
export function ChecklistCount({ checklist, counts, className }: { checklist?: readonly { done: boolean }[]; counts?: { done: number; total: number }; className?: string }) {
  const t = useT('work');
  const { done, total } = counts ?? checklistCounts(checklist ?? []);
  if (!total) return null;
  return (
    <span className={['chk-count', className].filter(Boolean).join(' ')} title={t('work.mark.checklist', { done, total })}>
      <Icon name="check-box" size={13} /><span className="ui-vh">{t('work.mark.checklist', { done, total })}</span><span aria-hidden="true">{done}/{total}</span>
    </span>
  );
}

/** `↳ 1/3` on a card and a List row (#1696): the corner arrow and the subtasks that are Done of all; nothing when the task has none. */
export function SubtaskCount({ counts, className }: { counts: { done: number; total: number }; className?: string }) {
  const t = useT('work');
  if (!counts.total) return null;
  return (
    <span className={['chk-count', 'sub-count', className].filter(Boolean).join(' ')} title={t('work.mark.subtasks', counts)}>
      <Icon name="subtask" size={13} /><span className="ui-vh">{t('work.mark.subtasks', counts)}</span><span aria-hidden="true">{counts.done}/{counts.total}</span>
    </span>
  );
}

/** The speech bubble and the number of messages in the task's discussion on a card and a List row (#1696); nothing when there are none. */
export function MessageCount({ count, className }: { count: number; className?: string }) {
  const t = useT('work');
  if (!count) return null;
  return (
    <span className={['chk-count', 'msg-count', className].filter(Boolean).join(' ')} title={t('work.mark.messages', { count })}>
      <Icon name="comment" size={13} /><span className="ui-vh">{t('work.mark.messages', { count })}</span><span aria-hidden="true">{count}</span>
    </span>
  );
}

/** `↻` after the due day on a card and a List row (#1698, C-94): the task repeats. Its name is "Repeats, every 2 weeks on Friday" for a screen reader. */
export function RepeatMark({ repeat, className }: { repeat: TaskRepeat | null; className?: string }) {
  const t = useT('work');
  if (!repeat) return null;
  return (
    <span className={['rpt-mark', className].filter(Boolean).join(' ')} title={repeatText(repeat)}>
      <Icon name="refresh" size={13} /><span className="ui-vh">{t('work.mark.repeats', { words: repeatText(repeat).toLowerCase() })}</span>
    </span>
  );
}
