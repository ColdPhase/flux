import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui';
import './message-format.css';

/**
 * A code block's bar (#1247, C-85): the language when one was written and Copy, which copies the code (`code()`, read when pressed) and
 * reads "Copied" for two seconds. Where there is no clipboard (a page that is not secure) it leaves the code selected (`select`), so the
 * keys copy it.
 */
export function CodeBar({ lang, code, select }: { lang: string | null; code: () => string; select: () => void }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    let next: 'copied' | 'failed' = 'copied';
    try { await navigator.clipboard.writeText(code()); } catch { next = 'failed'; select(); }
    setState(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <>
      {lang ? <span className="msg-codeblock__lang">{lang}</span> : <span />}
      {/* The mouse press keeps the caret where it is (a Wiki page's code is written in place). */}
      <Button variant="quiet" size="sm" icon={state === 'copied' ? 'check' : 'copy'} aria-label={state === 'idle' ? 'Copy code' : undefined}
        onMouseDown={(event) => event.preventDefault()} onClick={() => void copy()}>
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Press Ctrl+C' : 'Copy'}
      </Button>
      <span className="ui-vh" role="status">{state === 'copied' ? 'Code copied' : ''}</span>
    </>
  );
}

/**
 * A fenced code block of a message (#1247, F-026 §6): the text as it was typed, in the mono face on the `--sub` surface, one line per line
 * with a horizontal scroll of its own, and Copy. The code is a text node: nothing in it is read as a mark, a chip or a link. A Wiki page's
 * code block is this one (C-85); History's comparison draws its code with its marks (`children`), and Copy still copies `code`.
 */
export function CodeBlock({ code, lang = null, children }: { code: string; lang?: string | null; children?: ReactNode }) {
  const text = useRef<HTMLElement>(null);
  return (
    <div className="msg-codeblock" data-ref="code">
      <div className="msg-codeblock__bar">
        <CodeBar lang={lang} code={() => code} select={() => { if (text.current) window.getSelection()?.selectAllChildren(text.current); }} />
      </div>
      <pre className="msg-codeblock__pre" tabIndex={0} role="group" aria-label={lang ? `Code, ${lang}` : "Code"}><code ref={text}>{children ?? code}</code></pre>
    </div>
  );
}
