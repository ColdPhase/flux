// Finds user-facing English written into a component instead of coming from a message file (#1586, C-95, docs/development/i18n.md).
// It looks at what a person reads: the words between JSX tags, the attributes that are read aloud or shown (aria-label, title, placeholder,
// alt), and the string values of the properties components pass as labels (`label: '…'`). It is a heuristic with a short list of
// things it ignores, so a finding is either a string to move into `locales/en/<area>.json` or, when it is not for people (a
// test id, a key), a line that says so with a trailing `// i18n-skip: why`.

export interface Finding { line: number; text: string }

const ATTRIBUTES = ['aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext', 'title', 'placeholder', 'alt', 'label', 'hint', 'helper', 'description', 'emptyText', 'ariaLabel', 'data-tip'];
const PROPERTIES = ['label', 'title', 'hint', 'text', 'message', 'description', 'placeholder', 'tooltip', 'summary', 'heading', 'caption'];

const words = (text: string) => /[\p{L}]{2,}/u.test(text);

/** Code with comments blanked out (line numbers kept) so a comment's words are not read as the screen's. */
export function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (match, lead: string) => lead + ' '.repeat(match.length - lead.length));
}

export function hardCodedText(source: string): Finding[] {
  const lines = source.split('\n');
  const clean = withoutComments(source).split('\n');
  const found: Finding[] = [];
  const add = (index: number, text: string) => {
    if (!words(text.replace(/\$\{[^}]*\}/g, ' '))) return; // the words of a template, not the names inside its values
    if (/i18n-skip/.test(lines[index] ?? '')) return;
    found.push({ line: index + 1, text: text.trim().slice(0, 60) });
  };
  // Text between tags that spans lines is read as one piece, so look at the whole code with its line starts.
  // What a developer reads (a thrown error, a console line) is not the screen's.
  const code = clean.join('\n').replace(/\b(?:new \w*Error|console\.\w+)\(\s*(['"`])(?:(?!\1)[^\n])*\1/g, (match) => ' '.repeat(match.length));
  const lineOf = (offset: number) => code.slice(0, offset).split('\n').length - 1;
  const CODE = /\b(else|if|return|const|let|var|function|catch|try|finally|case|default|new|await|async|typeof|import|export)\b|=>|&&|\|\||[;=]|\w\(|\)\s*[?:]|\s\?\s|\s:\s|\)\)|\bnull\b/;
  // Words after a tag (`<b>Words</b>`, `<>Words`) and words after an expression in a tag (`{n} items`) up to the next tag.
  for (const match of code.matchAll(/(?<=[>}])([^<>{}]*)</g)) {
    const text = match[1]!;
    const before = code.slice(Math.max(0, match.index - 2), match.index);
    if (before.endsWith('=>') || before.endsWith('->') || before.endsWith('?>')) continue;
    if (/^\s*$/.test(text) || CODE.test(text)) continue;
    add(lineOf(match.index + (text.length - text.trimStart().length)), text);
  }
  for (const attribute of ATTRIBUTES) {
    for (const match of code.matchAll(new RegExp(`[\\s{]${attribute}=(?:"([^"]*)"|\\{\\s*'([^']*)'\\s*\\}|\\{\`([^\`]*)\`\\})`, 'g'))) add(lineOf(match.index), match[1] ?? match[2] ?? match[3] ?? '');
  }
  for (const property of PROPERTIES) {
    for (const match of code.matchAll(new RegExp(`[\\s{,]${property}: ?(?:'((?:[^'\\\\]|\\\\.)*)'|"([^"]*)"|\`([^\`]*)\`)`, 'g'))) {
      const text = (match[1] ?? match[2] ?? match[3] ?? '').replace(/\\'/g, "'");
      if (/^[a-z][\w-]*$/.test(text)) continue; // an identifier or key ('submit'), not words
      add(lineOf(match.index), text);
    }
  }
  // A sentence written as a string anywhere (a ternary's branch, an argument, a template): a capital, then more words ("Nothing is pinned yet.").
  for (const match of code.matchAll(/(['"`])([A-Z][a-z]+[.,!?:…]?(?: [\w’'.,…·–()?!-]+)+)\1/g)) add(lineOf(match.index), match[2]!);
  // A template with words and a value in it ("Inbox, ${count} new"): the words are one message and the value is its argument.
  for (const match of code.matchAll(/`([A-Z][a-z]+[^`\n]*\$\{[^`\n]*)`/g)) {
    const shown = match[1]!.replace(/\$\{[^}]*\}/g, 'x');
    if (/^[A-Z][a-z]+[.,!?:…]?(?: [\w’'.,…·–()?!-]+)+/.test(shown)) add(lineOf(match.index), shown);
  }
  // Words with a value joined on: 'Due ' + date. A single word may be a label, so only a capital then a space and a plus.
  for (const match of code.matchAll(/(['"])([A-Z][^'"\n]*\s)\1\s*\+/g)) add(lineOf(match.index), match[2]!);
  // A single capitalised word as a label's value in a ternary or default (`compact ? 'New' : …`) is read as the property rule above.
  return [...new Map(found.map((item) => [`${item.line}:${item.text}`, item])).values()].sort((a, b) => a.line - b.line);
}

/**
 * What a converted file may not do with its messages and its dates (#1586, C-95): join a message to other text (`t('a.b') + x`, `${t('a.b')} …`:
 * the order of words is the language's, so a sentence is one message with arguments) and make its own `Intl` formatter or call
 * `toLocaleDateString()` (the language in use is the person's choice, not the browser's: `i18n/format.ts`). A line that is right says `// i18n-skip: why`.
 */
export function misuse(source: string): Finding[] {
  const lines = source.split('\n');
  const code = withoutComments(source);
  const found: Finding[] = [];
  const look = (pattern: RegExp, rule: string) => {
    for (const match of code.matchAll(pattern)) {
      const line = code.slice(0, match.index).split('\n').length - 1;
      if (!/i18n-skip/.test(lines[line] ?? '')) found.push({ line: line + 1, text: `${rule}: ${match[0].trim().slice(0, 40)}` });
    }
  };
  look(/\bt\(\s*'[\w.]+'[^)\n]*\)\s*\+|\+\s*t\(\s*'[\w.]+'|\$\{\s*t\(/g, 'a message joined to other text (make it one message with arguments)');
  look(/\bIntl\.(?:DateTimeFormat|NumberFormat|RelativeTimeFormat|ListFormat)\b|\.toLocale(?:Date|Time)?String\(/g, 'a date or number written outside i18n/format.ts');
  return found.sort((a, b) => a.line - b.line);
}
