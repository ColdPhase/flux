import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import type { WorkRowProjection, WorkStatus } from '@flux/contracts';
import { AgentIdentity, Icon, Kreska, StatusGlyph, initials } from '../ui';
import { Morph } from '../ui/Morph';
import { agentAuthorOwner, type AgentOwners } from '../agents/owners';
import { useAgentHue, type ColouredAgent } from '../agents/hues';
import type { AgentHue } from '../ui';
import { named } from '../docs/format';
import { STATUS_LABEL, blockedLine, dueShort, isFinished, noOwnerWord, statusPhrase, taskNumber } from './format';
import { STATE_KEYS, nextStatus, type StateTarget } from './taskState';
import { useShellPanel } from '../app/shellContext';
import { OwnerFaces, ownerNames } from './owners';
import { ChecklistCount, LabelPills, MessageCount, PriorityMark, RepeatMark, SubtaskCount } from './taskMarks';
import { useT, type T } from '../i18n';

// A task row as drawn (F-026 S-P-Tasks): the state glyph (one tap changes the state), the title, "#number" and
// who or what it waits for, then the owner or a "Blocked" pill. Swipe left (touch or pen) reveals Done.

const ACTION = 76;
const LOCK = 8;

function meta(item: WorkRowProjection, meId: string, owners: AgentOwners, hue: (agent: ColouredAgent) => AgentHue | undefined, t: T) {
  const waiting = isFinished(item) ? 0 : item.prerequisiteCounts.unmet;
  const owner = item.owners.length === 1 ? item.owners[0]! : null;
  // An agent keeps its one label, "Planner · Ada's agent", in every state and for every reader (L1414–1416, L277): its owner comes from the
  // row's projected owner when the reader's audience does not list the agent; a person with the same name does not get it. Several owners
  // are their short names, "Ada (you), Jonas" (#1669).
  const who = !item.owners.length ? noOwnerWord()
    : !owner ? ownerNames(item.owners, meId)
    : owner.kind === 'agent'
      ? <AgentIdentity icon={false} name={owner.name} owner={agentAuthorOwner(owner, owners)} hue={hue(owner)} />
      : named(owner, meId);
  const rest = [
    // Its due day in the card's words, "Due 21 Nov" (round 15 look-3 e: the List showed none).
    // What it waits for, in the words the board, the panel, Home and the Inbox use (personas-28).
    item.status === 'blocked' ? blockedLine(item, meId) : null,
    waiting ? t('work.row.waitsFor', { count: waiting }) : null,
    // The rule a task follows is in its panel or sheet, not on the row (#763 LD-2).
    item.relations.sourceMessages > 0 ? t('work.row.fromMessage') : null,
  ].filter(Boolean);
  // The word for the state is part of the line, so the glyph is never alone (guide: a word always accompanies it).
  return (
    <>
      {/* The priority's mark before the number, `☑ 2/5`, `↳ 1/3` and the discussion's message count after the due day (each only when it is not zero, whole: the line wraps between them, never inside one, #1696) and the labels last, in the row's one line (#1692 to #1694). */}
      <PriorityMark priority={item.priority} />{item.priority === 'normal' ? null : ' '}
      <span className="ui-task-number">{taskNumber(item)}</span>
      {' · '}{who}
      <Morph value={item.status} changeKey={item.id} className="ws-task__word">{` · ${statusPhrase(item)}`}</Morph>
      {item.dueOn ? <>{' · '}<span className="ws-item__part">{dueShort(item.dueOn)}<RepeatMark repeat={item.repeat} /></span></> : null}
      {rest.map((part) => ` · ${part}`).join('')}
      {item.checklistCounts.total ? <>{' · '}<ChecklistCount counts={item.checklistCounts} /></> : null}
      {item.subtaskCounts.total ? <>{' · '}<SubtaskCount counts={item.subtaskCounts} /></> : null}
      {item.messageCount ? <>{' · '}<MessageCount count={item.messageCount} /></> : null}
      {item.labels.length ? <>{' '}<LabelPills labels={item.labels} className="ws-item__lbls" /></> : null}
    </>
  );
}

export interface TaskRowProps {
  item: WorkRowProjection;
  meId: string;
  owners: AgentOwners;
  writable: boolean;
  muted?: boolean;
  onOpen: () => void;
  onChange: (item: StateTarget, status: WorkStatus) => void;
}

export function TaskRow({ item, meId, owners, writable, muted, onOpen, onChange }: TaskRowProps) {
  const t = useT('work');
  const hue = useAgentHue();
  // The task is the one open in the panel. Each row reads it for itself, so a panel opened or closed draws only the row it marks, not the
  // whole list in the press that moves the sheet (#1689).
  const shown = useShellPanel((panel) => panel.shownObject?.kind === 'work' && panel.shownObject.id === item.id);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ id: number; x: number; y: number; base: number; locked: boolean; wasOpen: boolean } | null>(null);
  const suppress = useRef(false);
  const row = useRef<HTMLLIElement>(null);
  const open = dx <= -ACTION;
  const finished = item.status === 'done';

  // A tap outside a revealed action closes it.
  useEffect(() => {
    if (!open) return;
    const away = (event: globalThis.PointerEvent) => { if (!row.current?.contains(event.target as Node)) setDx(0); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  const down = (event: PointerEvent) => {
    if (!writable || event.pointerType === 'mouse' || (event.target as Element).closest('.ws-task__glyph')) return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, base: dx, locked: false, wasOpen: open };
  };
  const move = (event: PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    const mx = event.clientX - g.x;
    const my = event.clientY - g.y;
    if (!g.locked) {
      if (Math.abs(my) > LOCK && Math.abs(my) > Math.abs(mx)) { gesture.current = null; return; }
      if (Math.abs(mx) < LOCK) return;
      g.locked = true;
      setDragging(true);
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }
    setDx(Math.max(-ACTION, Math.min(0, g.base + mx)));
  };
  const up = (event: PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    gesture.current = null;
    if (!g.locked) {
      // A tap on a revealed row closes it; the click that follows must not open the task.
      if (g.wasOpen) { setDx(0); suppress.current = true; window.setTimeout(() => { suppress.current = false; }, 300); }
      return;
    }
    setDragging(false);
    suppress.current = true;
    window.setTimeout(() => { suppress.current = false; }, 0);
    setDx((now) => now < -ACTION / 2 ? -ACTION : 0);
  };
  const cancel = () => { gesture.current = null; setDragging(false); setDx(0); };

  const key = (event: KeyboardEvent) => {
    const status = STATE_KEYS[event.key];
    if (!writable || !status || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    event.preventDefault();
    onChange(item, status);
  };
  const click = (event: MouseEvent) => {
    if (suppress.current) { event.preventDefault(); event.stopPropagation(); return; }
    if (open) { setDx(0); return; }
    onOpen();
  };
  const word = STATUS_LABEL[item.status];
  const label = writable ? t('work.row.setTo', { word, next: STATUS_LABEL[nextStatus(item.status)] }) : word;
  return (
    <li ref={row} className={`ws-task${item.owners.length === 1 && item.owners[0]!.kind === 'agent' ? ' ws-task--agent' : ''}${dragging ? ' is-dragging' : ''}${open ? ' is-open' : ''}`} data-work-kind="work" data-work-id={item.id} data-status={item.status}>
      {writable && !finished ? (
        <div className="ws-task__acts">
          <button type="button" className="ws-task__done" tabIndex={open ? 0 : -1} aria-hidden={open ? undefined : true}
            onClick={() => { setDx(0); onChange(item, 'done'); }}><Icon name="check" size={18} />{t('work.state.done')}<span className="ui-vh"> {taskNumber(item)}</span></button>
        </div>
      ) : null}
      <div className="ws-task__fg" style={{ transform: dx ? `translateX(${dx}px)` : undefined }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onKeyDown={key}>
        {writable ? (
          <button type="button" className="ws-task__glyph" aria-label={label} title={t('work.row.keys', { label })} aria-keyshortcuts="1 2 3 4"
            onClick={() => onChange(item, nextStatus(item.status))}>
            <StatusGlyph status={item.status} changeKey={item.id} />
          </button>
        ) : <span className="ws-task__glyph ws-task__glyph--still" role="img" aria-label={word}><StatusGlyph status={item.status} changeKey={item.id} /></span>}
        <button type="button" className={`ws-item${muted ? ' ws-item--muted' : ''}`} aria-current={shown ? 'true' : undefined} onClick={click}>
          <span className="ws-item__b"><span className="ws-item__t">{item.title}</span><span className="ws-item__s">{meta(item, meId, owners, hue, t)}</span></span>
          <span className="ws-item__r">
            {item.owners.length > 1 ? <OwnerFaces owners={item.owners} meId={meId} hue={hue} decorative />
              : item.owners[0]?.kind === 'agent' ? <Kreska size={20} hue={hue(item.owners[0])} />
              : item.owners[0] ? <span className="ws-av" aria-hidden="true">{initials(item.owners[0].name)}</span> : null}
          </span>
        </button>
      </div>
    </li>
  );
}
