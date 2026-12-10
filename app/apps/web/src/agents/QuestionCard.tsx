import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { formatTime, useT, type T } from '../i18n';
import type { AgentQuestion } from '@flux/contracts';
import { AGENT_QUESTION_LIMITS } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { Button, Icon } from '../ui';
import { answerAgentQuestion } from './api';
import './question.css';
import { rememberQuestion, useQuestion } from './questions';
import { writeNow } from '../ui/focusField';

/**
 * Shows a message's body only when the message carries no question: the question card then carries the question
 * as its heading, so the same words are never drawn twice (#347 P2-7). A null message id always shows the body.
 */
export function WhenNoQuestion({ projectId, messageId, children }: { projectId: string; messageId: string | null; children: ReactNode }) {
  const question = useQuestion(projectId, messageId ?? '');
  return messageId === null || !question ? <>{children}</> : null;
}

function failure(t: T, cause: unknown): string {
  if (cause instanceof NetworkError) return t('agents.question.offline');
  if (cause instanceof ApiError) {
    if (cause.code === 'QUESTION_ANSWERED') return t('agents.question.answered');
    if (cause.code === 'QUESTION_NOT_FOR_YOU') return t('agents.question.notForYou');
    if (cause.status === 403) return t('agents.question.noAccess');
  }
  return t('agents.question.notSent');
}

/**
 * An agent's question with ready-made answers (S14). Under the agent's message it adds one-tap answers for the person asked
 * and "Reply in your own words"; everyone else, and the asked person afterwards, sees the question and the answer. The reply
 * is that person's ordinary message in the same thread, so the card is never the only record. Renders nothing for a message
 * that carries no question.
 */
export function QuestionCard({ projectId, messageId, meId, writable }: { projectId: string; messageId: string; meId: string; writable: boolean }) {
  const question = useQuestion(projectId, messageId);
  if (!question) return null;
  return <Card question={question} meId={meId} writable={writable} />;
}

function Card({ question, meId, writable }: { question: AgentQuestion; meId: string; writable: boolean }) {
  const t = useT('agents');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const labelId = useId();
  const mine = question.askedUserId === meId;
  const answered = question.answer;
  const interactive = mine && writable && !answered;

  const send = async (key: string, command: { optionIndex: number } | { text: string }) => {
    if (busy) return;
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
    setBusy(key); setError('');
    try {
      rememberQuestion(await answerAgentQuestion(question.id, command, attempt.current.id));
      attempt.current = null;
      setTyping(false);
    } catch (cause) {
      setError(failure(t, cause));
      if (cause instanceof ApiError) attempt.current = null;
    } finally { setBusy(null); }
  };
  const submitText = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (value) void send(`text:${value}`, { text: value });
  };

  return (
    <section className="qcard" aria-labelledby={labelId} data-question-id={question.id} data-state={answered ? 'answered' : 'open'}>
      <b className="qcard__q" id={labelId}>{question.question}</b>
      {interactive ? null : (
        // Everyone else reads the answers offered here, so the thread's body (which WhenNoQuestion hides) loses nothing (#347 review finding 2).
        <ol className="qcard__offered" aria-label={t('agents.question.offered')}>{question.options.map((option) => <li key={option}>{option}</li>)}</ol>
      )}
      {answered ? (
        <p className="qcard__answer" role="status">
          <Icon name="check" size={14} />
          <span><span className="ui-vh">{t('agents.question.answeredLabel')} </span>{answered.text}</span>
          <span className="qcard__by">{t('agents.question.by', { name: answered.by.name, mine: answered.by.id === meId ? 'yes' : 'no' })} · <time dateTime={answered.at}>{formatTime(answered.at)}</time></span>
        </p>
      ) : interactive ? (
        <>
          <div className="qcard__options" role="group" aria-label={t('agents.question.ready')}>
            {question.options.map((option, index) => (
              <Button key={option} variant="outline" busy={busy === `option:${index}`} disabled={!!busy && busy !== `option:${index}`} onClick={() => void send(`option:${index}`, { optionIndex: index })}>{option}</Button>
            ))}
            {typing ? null : <Button variant="quiet" onClick={() => setTyping(true)} aria-expanded={false}>{t('agents.question.own')}</Button>}
          </div>
          {typing ? (
            <form className="qcard__own" onSubmit={submitText}>
              <label className="ui-vh" htmlFor={`${labelId}-own`}>{t('agents.question.yourAnswer')}</label>
              <input id={`${labelId}-own`} value={text} maxLength={AGENT_QUESTION_LIMITS.answer} autoFocus={writeNow} placeholder={t('agents.question.yourAnswer')} onChange={(event) => setText(event.target.value)} />
              <Button type="submit" variant="soft" disabled={!text.trim()} busy={!!busy && busy.startsWith('text:')}>{t('agents.question.send')}</Button>
              <Button variant="secondary" onClick={() => { setTyping(false); setText(''); }}>{t('agents.question.cancel')}</Button>
            </form>
          ) : null}
        </>
      ) : (
        <p className="qcard__waiting">{mine ? t('agents.question.cannotHere') : t('agents.question.waiting')}</p>
      )}
      {error ? <p className="qcard__error" role="alert">{error}</p> : null}
    </section>
  );
}
