import { useRef } from 'react';
import { useNavigate } from 'react-router';
import { tellOperator } from '../assistant/api';
import { grantPerson } from '../people/api';
import { askState } from '../assistant/format';
import type { useConversationAssistant } from '../assistant/useConversationAssistant';
import { useShellActions } from '../app/shellContext';
import { useT } from '../i18n';
import type { AssistantAsk } from './useAssistantAsk';
import type { PaneCore } from './paneCore';

/**
 * What the ask bar says and offers (#68): the assistant's state. The assistant has exactly its owner's rights (F-036 AG-3), so it is in
 * every space its owner belongs to; nobody asks a manager to let it in. A company owner or admin can open a space without being in it
 * (C-15): there the bar says the assistant works only in spaces they are in, and offers Add me, the same step as in Settings › Company.
 */
export function useAskBar({ project, me, outside, guest, revalidateRef }: PaneCore, assistant: ReturnType<typeof useConversationAssistant>, ask: AssistantAsk) { // i18n-skip: a type signature, not text
  const t = useT('conversations');
  const navigate = useNavigate();
  const { openConnectAi } = useShellActions();
  const { setAskFailure } = ask;
  const state = askState(assistant.status, outside, guest);
  // A refused ask of someone who belongs here: the owner can no longer read here, so neither can their assistant. (Someone outside is told by the state.)
  const notIn = !outside && ask.askFailureCode === 'PERSONAL_RUN_NO_PROJECT_ACCESS';
  const notInText = t('conversations.ask.notIn');
  // A second press while the first is on its way, or while its answer is still being read, changes nothing: it would only meet "already added".
  const joining = useRef(false);
  function join() {
    if (joining.current) return;
    joining.current = true;
    void grantPerson(project.id, me.user.id, 'manager', crypto.randomUUID())
      .then(() => { setAskFailure(''); return revalidateRef.current(); }, () => setAskFailure(t('conversations.ask.joinFailed')))
      .finally(() => { joining.current = false; });
  }
  function onAction(action: string) {
    if (action === 'join') join();
    else if (action === 'connect') openConnectAi();
    else if (action === 'tell') void tellOperator(project.workspaceId, assistant.status?.setup.runtime.client).then(() => setAskFailure(t('conversations.ask.told')), () => setAskFailure(t('conversations.ask.tellFailed')));
    else if (action === 'key') navigate('/settings/ai-connections?new=1');
    else navigate('/settings/agents');
  }
  return { state, error: notIn ? notInText : ask.askFailure, onAction };
}
