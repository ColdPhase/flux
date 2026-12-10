import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import {
  AGENT_RUNTIME_CONSOLE_INPUT_CHARS, AGENT_RUNTIME_CONSOLE_SIZE,
  type AgentRuntimeConsoleClientMessage, type AgentRuntimeConsoleError, type AgentRuntimeConsoleServerMessage, type AgentRuntimeStatus,
} from '@flux/contracts';
import { useT, type T } from '../i18n';
import { Button, Icon, Spinner } from '../ui';
import { consoleSocketUrl } from './api';
import { CLAUDE_CODE } from './copy';

// The sign-in console's terminal (F-022 T4 #279, T6 #281): xterm.js over the session-bound WebSocket to the
// PTY in the owner's runtime, which runs exactly the chosen `claude auth login` or `codex login` command.
// What the CLI prints arrives as binary messages and is only drawn; what the owner types or pastes goes to
// the CLI's own prompt. For ChatGPT's device sign-in the server also sends the code and its page, which the
// slot read in memory (F-027 A12), so the card shows them large; the terminal then sits under "Show
// details". Nothing here is stored. Loaded only on the sign-in pages.

export interface ConsoleOutcome {
  signedIn: boolean;
  /** Journey 6's two ChatGPT sign-in failures, or Google's refusal of the account (C-82), when the CLI reported one. */
  problem?: 'device_auth_disabled' | 'code_expired' | 'not_eligible' | null;
  ended: 'exited' | 'timed_out' | null;
  error: AgentRuntimeConsoleError | 'cancelled' | 'superseded' | null;
  status: AgentRuntimeStatus | null;
}

type Phase = 'connecting' | 'starting' | 'running' | 'checking';
const PHASE_TEXT: Record<Phase, string> = {
  connecting: 'agentruntime.phase.connecting',
  starting: 'agentruntime.phase.starting',
  running: 'agentruntime.phase.running',
  checking: 'agentruntime.phase.checking',
};
const phaseText = (t: T, phase: Phase, name: string) => t(PHASE_TEXT[phase], { name });
/**
 * How the owner's input reaches the CLI: `code`, a pasted sign-in code for its prompt; `terminal`, typed
 * straight into the terminal (Codex reads an API key or access token to the end of its input, so Flux has
 * no field for it, only an "end of input" button); `none`, ChatGPT's device sign-in needs no input.
 */
export type ConsoleInput = 'code' | 'terminal' | 'none';

const clamp = (value: number, range: { min: number; max: number }) => Math.max(range.min, Math.min(range.max, value));

/** The pieces of `text` that fit one input message each. */
function chunks(text: string): string[] {
  const out: string[] = [];
  const points = [...text];
  for (let start = 0; start < points.length; start += AGENT_RUNTIME_CONSOLE_INPUT_CHARS) out.push(points.slice(start, start + AGENT_RUNTIME_CONSOLE_INPUT_CHARS).join(''));
  return out;
}

const safeLink = (value: string) => {
  try { const url = new URL(value); return url.protocol === 'https:' ? url : null; } catch { return null; }
};

export default function SignInConsole({ ticket, methodTitle, onEnd, cliName = CLAUDE_CODE, input = 'code', openLabel, company = 'Claude', site = 'claude.ai' }: {
  ticket: string; methodTitle: string; onEnd: (outcome: ConsoleOutcome) => void; cliName?: string; input?: ConsoleInput; openLabel?: string;
  /** Who the code card signs in to, and the page that gives the code: Claude and claude.ai, or Google (Antigravity, C-82). */
  company?: string; site?: string;
}) {
  const t = useT('agentruntime');
  const host = useRef<HTMLDivElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [device, setDevice] = useState<{ url: URL; code: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const problemRef = useRef<ConsoleOutcome['problem']>(null);
  const [link, setLink] = useState<URL | null>(null);
  const [code, setCode] = useState('');
  const [details, setDetails] = useState(false);
  const [pasted, setPasted] = useState<'sent' | 'unreadable' | 'empty' | null>(null);
  const endRef = useRef(onEnd);
  const cancelled = useRef(false);
  useEffect(() => { endRef.current = onEnd; }, [onEnd]);

  useEffect(() => {
    const element = host.current!;
    const narrow = window.matchMedia('(max-width: 640px)').matches;
    const open = (event: MouseEvent | null, uri: string) => { event?.preventDefault(); if (safeLink(uri)) window.open(uri, '_blank', 'noopener,noreferrer'); };
    const term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
      fontSize: narrow ? 13 : 14,
      lineHeight: 1.2,
      cursorBlink: true,
      convertEol: false,
      scrollback: 500,
      theme: { background: '#16181d', foreground: '#e8e9ec', cursor: '#e8e9ec', selectionBackground: '#3a4252' },
      // The CLI marks its sign-in URL as a hyperlink (OSC 8); only https links open, in a new tab.
      linkHandler: { activate: (event, text) => open(event, text), allowNonHttpProtocols: false },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((event, uri) => open(event, uri)));
    // The same hyperlink also becomes a large "Open the sign-in page" button, easier to tap on a phone.
    term.parser.registerOscHandler(8, (data) => {
      const uri = data.slice(data.indexOf(';') + 1);
      const url = uri ? safeLink(uri) : null;
      if (url) setLink(url);
      return false;
    });
    term.open(element);
    try { fit.fit(); } catch { /* not laid out yet */ }

    const socket = new WebSocket(consoleSocketUrl());
    socket.binaryType = 'arraybuffer';
    socketRef.current = socket;
    let ended = false;
    const finish = (outcome: ConsoleOutcome) => {
      if (ended) return;
      ended = true;
      endRef.current(outcome);
    };
    const send = (message: AgentRuntimeConsoleClientMessage) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    const size = () => ({ cols: clamp(term.cols, AGENT_RUNTIME_CONSOLE_SIZE.cols), rows: clamp(term.rows, AGENT_RUNTIME_CONSOLE_SIZE.rows) });
    socket.addEventListener('open', () => send({ t: 'attach', ticket, ...size() }));
    socket.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) { term.write(new Uint8Array(event.data)); return; }
      let message: AgentRuntimeConsoleServerMessage;
      try { message = JSON.parse(String(event.data)) as AgentRuntimeConsoleServerMessage; } catch { return; }
      if (message.t === 'state') setPhase(message.state);
      else if (message.t === 'device') { const url = safeLink(message.url); if (url) setDevice({ url, code: message.code }); }
      else if (message.t === 'link') { const url = safeLink(message.url); if (url) setLink(url); }
      else if (message.t === 'problem') problemRef.current ??= message.problem;
      else if (message.t === 'done') finish({ signedIn: message.disposition === 'accepted' && message.signedIn, ended: message.ended,
        error: message.disposition === 'superseded' ? 'superseded' : null, status: message.status, problem: problemRef.current });
      else finish({ signedIn: false, ended: null, error: message.code, status: null, problem: problemRef.current });
    });
    socket.addEventListener('close', () => finish({ signedIn: false, ended: null, error: cancelled.current ? 'cancelled' : 'ended', status: null, problem: problemRef.current }));
    const typed = term.onData((data) => { for (const part of chunks(data)) send({ t: 'in', d: part }); });
    let resizeTimer = 0;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        try { fit.fit(); } catch { return; }
        send({ t: 'size', ...size() });
      }, 120);
    });
    observer.observe(element);
    return () => {
      ended = true;
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      typed.dispose();
      // Leaving the page ends the sign-in: the runtime stops the command when this connection closes.
      socket.close(1000, 'left');
      term.dispose();
    };
  }, [ticket]);

  function paste(event: FormEvent) {
    event.preventDefault();
    const socket = socketRef.current;
    const value = code.trim();
    if (!value || !socket || socket.readyState !== WebSocket.OPEN) return;
    for (const part of chunks(`${value}\r`)) socket.send(JSON.stringify({ t: 'in', d: part } satisfies AgentRuntimeConsoleClientMessage));
    setCode('');
  }

  /** [ Paste ]: the clipboard's text goes to the CLI's own prompt, never stored. */
  async function pasteFromClipboard() {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    let value: string;
    try { value = (await navigator.clipboard.readText()).trim(); } catch { setPasted('unreadable'); setDetails(true); return; }
    if (!value) { setPasted('empty'); return; }
    for (const part of chunks(`${value}\r`)) socket.send(JSON.stringify({ t: 'in', d: part } satisfies AgentRuntimeConsoleClientMessage));
    setPasted('sent');
  }
  const cancel = () => { cancelled.current = true; socketRef.current?.close(1000, 'cancel'); };
  /** Ctrl-D (twice: the first ends a line without Enter) tells the CLI its input is complete. */
  const endInput = () => { const socket = socketRef.current; if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'in', d: '\u0004\u0004' } satisfies AgentRuntimeConsoleClientMessage)); };
  async function copyAndOpen() {
    if (!device) return;
    // Open first, inside the tap, so a phone's popup rules allow it; copying may then finish or fail quietly.
    window.open(device.url.href, '_blank', 'noopener,noreferrer');
    try { await navigator.clipboard.writeText(device.code); setCopied(true); } catch { setCopied(false); }
  }
  const terminal = <div className="rt-term" ref={host} aria-label={t('agentruntime.console.terminal', { cli: cliName })} />;
  const deviceSignIn = input === 'none';
  const claudeCard = input === 'code';

  return (
    <section className="nset__sec rt-console" aria-labelledby="rt-console-h">
      <h3 id="rt-console-h">{methodTitle}</h3>
      {deviceSignIn ? (
        <div className="rt-device" aria-live="polite">
          {device ? (
            <>
              <p className="rt-device__lead">{t('agentruntime.console.enterCode', { host: device.url.host })}</p>
              <p className="rt-device__code" aria-label={t('agentruntime.console.code', { code: device.code.split('').join(' ') })}>{device.code}</p>
              <Button variant="primary" onClick={() => void copyAndOpen()}><Icon name="link" size={14} />{t('agentruntime.console.copyOpen')}</Button>
              <p className="nset__note" role="status">{t('agentruntime.console.deviceNote', { copied: copied ? 'yes' : 'no' })}</p>
            </>
          ) : <p className="rt-phase" role="status"><Spinner />{phase === 'running' ? t('agentruntime.console.gettingCode') : phaseText(t, phase, cliName)}</p>}
          <details className="rt-more"><summary>{t('agentruntime.console.details')}</summary>{terminal}</details>
        </div>
      ) : claudeCard ? (
        <div className="rt-device" aria-live="polite">
          <p className="rt-device__lead">{t('agentruntime.console.signInTo', { company })}</p>
          <ol className="rt-steps"><li>{t('agentruntime.console.stepOpen', { site })}</li><li>{t('agentruntime.console.stepPaste')}</li></ol>
          {link ? (
            <div className="aset__actions">
              <a className="ui-btn ui-btn--primary rt-open" href={link.href} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} />{openLabel ?? t('agentruntime.console.openClaude')}</a>
              <Button variant="secondary" disabled={phase !== 'running'} onClick={() => void pasteFromClipboard()}>{t('agentruntime.console.paste')}</Button>
            </div>
          ) : <p className="rt-phase" role="status"><Spinner />{phase === 'running' ? t('agentruntime.console.gettingPage', { company }) : phaseText(t, phase, cliName)}</p>}
          <p className="nset__note" role="status">
            {t('agentruntime.console.pasteNote', { state: pasted ?? 'none', cli: cliName })}
          </p>
          <details className="rt-more" open={details} onToggle={(event) => setDetails(event.currentTarget.open)}><summary>{t('agentruntime.console.details')}</summary>
            {terminal}
            <form className="rt-code" onSubmit={paste}>
              <label htmlFor="rt-code">{t('agentruntime.console.pasteLabel')}</label>
              <div className="rt-code__row">
                <input id="rt-code" className="ui-input" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="send" maxLength={2048} />
                <Button type="submit" variant="secondary" disabled={!code.trim() || phase !== 'running'}>{t('agentruntime.console.send')}</Button>
              </div>
            </form>
          </details>
        </div>
      ) : <p className="rt-phase" role="status">{phase === 'running' ? null : <Spinner />}{phaseText(t, phase, cliName)}</p>}
      {!deviceSignIn && !claudeCard ? terminal : null}
      {input === 'terminal' ? (
        <div className="rt-code">
          <p className="nset__note">{t('agentruntime.console.terminalNote', { cli: cliName })}</p>
          <div className="aset__actions"><Button variant="secondary" disabled={phase !== 'running'} onClick={endInput}>{t('agentruntime.console.finish')}</Button></div>
        </div>
      ) : null}
      <div className="aset__actions"><Button variant="quiet" onClick={cancel}>{t('agentruntime.console.cancel')}</Button></div>
    </section>
  );
}
