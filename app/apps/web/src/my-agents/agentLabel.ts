import { assistantModelName, type AssistantModelChoice, type MyAgent } from '@flux/contracts';
import { t, type T } from '../i18n';

/**
 * What an agent runs on, in words (#1424, founder decision 2026-11-14: agents use "your AI"). "Opus", and "Opus · Claude plan" only for a person
 * who has several connections. An agent whose connection is gone says "Needs a connection" and never the name of a model of a key that is no
 * longer there; while the choice is still loading there is nothing to say yet.
 */
export function modelLine(agent: Pick<MyAgent, 'model'>, choice: AssistantModelChoice | null): { name: string; connection: string; needsConnection: boolean } {
  if (!choice) return { name: '', connection: '', needsConnection: false };
  const group = choice.groups.find((item) => item.connection === agent.model.connection);
  if (!group) return { name: t('myagents.model.needsConnection'), connection: '', needsConnection: true };
  const option = group.options.find((item) => item.id === agent.model.model);
  return { name: option?.name ?? assistantModelName(agent.model.model), connection: choice.groups.length > 1 ? group.label : '', needsConnection: false };
}

/** Its tag: "Ask me first on" or "Ask me first off", the name of the switch on its page (AG-3, #1419, #1424). */
/** `t` is the one of the `myagents` area (the tag is said in its messages, wherever it is drawn). */
export const mayDoLabel = (t: T, agent: Pick<MyAgent, 'mayDo'>) => t(MAY_DO_KEYS[agent.mayDo]);
const MAY_DO_KEYS = { act: 'myagents.mayDo.act', ask: 'myagents.mayDo.ask' } as const;

/** The first line of the instructions, as the one line about what the agent is for in the list. */
export const jobLine = (agent: Pick<MyAgent, 'instructions'>): string => agent.instructions.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
