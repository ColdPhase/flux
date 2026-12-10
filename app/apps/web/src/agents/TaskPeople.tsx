import { useEffect, useState } from 'react';
import type { TaskPeople as People } from '@flux/contracts';
import { Avatar, Kreska } from '../ui';
import { formatList, useT } from '../i18n';
import { getTaskPeople } from './taskAgents';
import { useAgentHue } from './hues';
import './task-agent.css';

// Who is in a task: its people and their agents (#841, F-036 TA-1; mockup AiTask "In this task"). Shown when any of its people has an
// agent; a task of people with none has nothing more to say here. It is read again whenever the panel is and whenever the thread under
// it changes, so someone who writes in the thread appears in it.
export function TaskPeople({ workId, revision }: { workId: string; revision: unknown }) {
  const t = useT('agents');
  const hue = useAgentHue();
  const [people, setPeople] = useState<People['people'] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    getTaskPeople(workId, controller.signal).then((read) => setPeople(read.people), () => { if (!controller.signal.aborted) setPeople(null); });
    return () => controller.abort();
  }, [workId, revision]);
  if (!people?.some((person) => person.agents.length)) return null;
  const first = (name: string) => name.trim().split(/\s+/)[0] || name;
  const names = people.map((person) => first(person.name));
  const agents = people.reduce((count, person) => count + person.agents.length, 0);
  // "Basia and Ola, with Ola's agent", never "Basia and Ola and their agent" (round 15 ai P3): whose agents they are, when one person has them.
  const owners = people.filter((person) => person.agents.length);
  const owner = owners.length === 1 ? first(owners[0]!.name) : '';
  const words = t('agents.people.with', { names: formatList(names), single: owner ? 'yes' : 'no', owner, count: agents });
  return (
    <div className="wd-row" data-task-people="">
      <dt>{t('agents.people.inTask')}</dt>
      <dd>
        <span className="wd-people" role="img" aria-label={t('agents.people.with', { names: people.map((person) => person.name).join(', '), single: owner ? 'yes' : 'no', owner, count: agents })}>
          {people.map((person) => <Avatar key={person.id} name={person.name} id={person.id} size="sm" />)}
          {people.flatMap((person) => person.agents.map((agent) => <Kreska key={agent.id} size={16} hue={hue(agent)} />))}
        </span>
        <span className="wd-muted"> {words}</span>
      </dd>
    </div>
  );
}
