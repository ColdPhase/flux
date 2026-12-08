import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { messageLinkUrls, messagePreview, ownLink, oneLinePreviewText, parseInline, parseMessage, plainMessageText, plainPreviewText, withoutCiteMarks, type MessageBlock, type MessageInline } from '@flux/contracts';
import { plainWords } from '../../apps/web/src/work/messageWords.js';
import { plainInstruction } from '../../apps/web/src/my-agents/plainInstruction.js';

// The one parser of the message subset (#1247): `**bold**`, `*italic*`, `` `code` ``, fenced code, `- ` and `1. ` lists and `> ` quotes.
// It reads text and returns plain data, so what it returns is all the renderer can draw: text, bold, italic, code, quote, list, code block.

const t = (text: string): MessageInline => ({ kind: 'text', text });
const bold = (...children: MessageInline[]): MessageInline => ({ kind: 'bold', children });
const italic = (...children: MessageInline[]): MessageInline => ({ kind: 'italic', children });
const code = (text: string): MessageInline => ({ kind: 'code', text });
const text = (...inline: MessageInline[]): MessageBlock => ({ kind: 'text', inline });

describe('inline marks', () => {
  test('bold, italic and code, with the text between them kept as typed', () => {
    assert.deepEqual(parseInline('a **b** c *d* e `f` g'), [t('a '), bold(t('b')), t(' c '), italic(t('d')), t(' e '), code('f'), t(' g')]);
    assert.deepEqual(parseInline('no marks at all'), [t('no marks at all')]);
    assert.deepEqual(parseInline(''), []);
  });

  test('marks nest, and a triple star is bold italic', () => {
    assert.deepEqual(parseInline('**bold *and italic* mix**'), [bold(t('bold '), italic(t('and italic')), t(' mix'))]);
    assert.deepEqual(parseInline('*italic **and bold** mix*'), [italic(t('italic '), bold(t('and bold')), t(' mix'))]);
    assert.deepEqual(parseInline('***both***'), [bold(italic(t('both')))]);
    assert.deepEqual(parseInline('**bold *it***'), [bold(t('bold '), italic(t('it')))]);
  });

  test('a mark opens next to a word and closes next to one: spaces and glued stars are text', () => {
    for (const plain of ['2 * 3 * 4', 'a*b*c', 'a * b', '* not italic *', '**  spaced  **', 'a ** b', '5*3 and 2*4', 'lone *', '**', '****', '* *']) {
      assert.deepEqual(parseInline(plain), [t(plain)], plain);
    }
    // Scripts with no spaces between words have no word edge to wait for.
    assert.deepEqual(parseInline('这是**重点**内容'), [t('这是'), bold(t('重点')), t('内容')]);
    assert.deepEqual(parseInline('(*in brackets*) and "**quoted**"'), [t('('), italic(t('in brackets')), t(') and "'), bold(t('quoted')), t('"')]);
  });

  test('a mark that never closes stays as typed', () => {
    assert.deepEqual(parseInline('**open and never closed'), [t('**open and never closed')]);
    assert.deepEqual(parseInline('*also open'), [t('*also open')]);
    assert.deepEqual(parseInline('**a* b'), [t('**a* b')]);
    assert.deepEqual(parseInline('`no end'), [t('`no end')]);
    assert.deepEqual(parseInline('**bold** and **open'), [bold(t('bold')), t(' and **open')]);
  });

  test('marks run across the lines of one paragraph', () => {
    assert.deepEqual(parseInline('**two\nlines** here'), [bold(t('two\nlines')), t(' here')]);
  });

  test('a code span holds its marks and its references as text, and a longer fence holds a backtick', () => {
    assert.deepEqual(parseInline('`**not bold** and *not italic* #4 @Ada`'), [code('**not bold** and *not italic* #4 @Ada')]);
    assert.deepEqual(parseInline('`` a`b ``'), [code('a`b')]);
    assert.deepEqual(parseInline('``` x ``y`` ```'), [code('x ``y``')]);
    assert.deepEqual(parseInline('` padded `'), [code('padded')]);
    assert.deepEqual(parseInline('`  `'), [code('  ')]);
    // The marks of a span do not close a mark outside it.
    assert.deepEqual(parseInline('**a `b**c` d**'), [bold(t('a '), code('b**c'), t(' d'))]);
    assert.deepEqual(parseInline('*a `b*c` d*'), [italic(t('a '), code('b*c'), t(' d'))]);
    assert.deepEqual(parseInline('**`code in bold`**'), [bold(code('code in bold'))]);
  });

  test('references stay text for the renderer inside the marks: mentions, tasks, Wiki pages and web addresses', () => {
    assert.deepEqual(parseInline('**@Jonas Berg** did *#4*'), [bold(t('@Jonas Berg')), t(' did '), italic(t('#4'))]);
    assert.deepEqual(parseInline('see **[[Garden *beds* plan]]** now'), [t('see '), bold(t('[[Garden *beds* plan]]')), t(' now')]);
    // An address is read as it is: the stars of a path are not marks, and the stars around it are.
    assert.deepEqual(parseInline('**https://example.com/a**'), [bold(t('https://example.com/a'))]);
    assert.deepEqual(parseInline('*https://example.com/a*'), [italic(t('https://example.com/a'))]);
    assert.deepEqual(parseInline('https://example.com/*a*/b and *x*'), [t('https://example.com/*a*/b and '), italic(t('x'))]);
    assert.deepEqual(parseInline('(**https://example.com/a**).'), [t('('), bold(t('https://example.com/a')), t(').')]);
  });

  test('other marks are not part of the subset', () => {
    for (const plain of ['_under_ and __double__', '~~strike~~', '# heading', '## heading', '<b>html</b>', '![image](https://example.test/a.png)', '[link](https://example.test)', '| a | b |']) {
      assert.deepEqual(parseInline(plain), [t(plain)], plain);
      assert.equal(plainMessageText(plain), plain, plain);
    }
    // There is no escape: a mark that must show as typed goes in a code span.
    assert.deepEqual(parseInline('\\*kept\\*'), [t('\\'), italic(t('kept\\'))]);
    assert.deepEqual(parseInline('`**kept**`'), [code('**kept**')]);
  });

  test('deeply nested marks do not run away', () => {
    const deep = '*a '.repeat(50) + 'z' + '*'.repeat(50);
    assert.doesNotThrow(() => parseInline(deep));
  });
});

describe('hostile bodies are read in linear time', () => {
  // `messagePreview` runs the parser in the API for every conversation list, notification and return, and the web app on every message, so no
  // body that fits the limit (100,000 characters) may take longer than a blink. Quadratic readers take seconds on these; the bound is generous
  // for a loaded machine (the best of three runs, 20 to 50 milliseconds on a quiet one) and still 20 times below the seconds a quadratic reader takes.
  const BOUND_MS = 200;
  const inputs: [string, string][] = [
    ['a mark that never closes, many times', '*a '.repeat(30000)],
    ['bold marks that never close', '**a *b '.repeat(14000)],
    ['backtick runs of every width, never closed', Array.from({ length: 440 }, (_, i) => '*x ' + '`'.repeat(i + 1)).join(' ')],
    ['backtick runs of a few widths, never closed', '` `` ``` '.repeat(10000)],
    ['an unclosed backtick run after each mark', ('*a ' + '`'.repeat(3) + ' ').repeat(10000)],
    ['stars and marks mixed', ('*a ' + '**b ').repeat(14000)],
    ['only stars', '*'.repeat(99990)],
    ['one long word', 'a'.repeat(99990)],
    ['many short links', 'http://a.example/x '.repeat(5000)],
    ['many wiki marks', '[[a *b* c]] '.repeat(8000)],
    ['wiki marks that never close', '[['.repeat(49000)],
    ['cite marks cut short', ' [task:00000000-0000-4000-8000-00000000000'.repeat(2300)],
    ['a text, 99,990 blank lines, a quote', `x${'\n'.repeat(99990)}> q`],
    ['a list, 50,000 blank lines, a text', `- a\n${'\n'.repeat(50000)}x`],
    ['a text, 50,000 blank lines, a list', `x${'\n'.repeat(50000)}- a`],
    ['a quote, 50,000 blank lines, a text', `> q\n${'\n'.repeat(50000)}x`],
    ['a text, 50,000 blank lines, a code block', `x${'\n'.repeat(50000)}\n\`\`\`\ncode\n\`\`\``],
    ['a code block, 50,000 blank lines, a text', `\`\`\`\ncode\n\`\`\`${'\n'.repeat(50000)}x`],
    ['blank lines between 20,000 list items', '- a\n\n'.repeat(20000)],
    ['blank lines of spaces next to a list', `x\n${'  \n'.repeat(30000)}- a`],
    ['alternating blocks', '- a\n> q\n```\nc\n```\nt\n'.repeat(5000)],
    ['an open fence of many lines', `\`\`\`\n${'line\n'.repeat(20000)}`],
    ['many fences that never close', '```a\n'.repeat(20000)],
  ];
  for (const [name, body] of inputs) {
    test(name, () => {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        parseMessage(body);
        plainMessageText(body);
        messagePreview(body);
        best = Math.min(best, performance.now() - started);
      }
      assert.ok(best < BOUND_MS, `${name}: ${Math.round(best)} ms for ${body.length} characters`);
    });
  }
});

describe('blocks', () => {
  test('a body without marks is one text block, exactly as typed', () => {
    assert.deepEqual(parseMessage('hello\nthere\n\nworld'), [text(t('hello\nthere\n\nworld'))]);
    assert.deepEqual(parseMessage('\n  spaced \n'), [text(t('\n  spaced \n'))]);
    assert.deepEqual(parseMessage(''), [text()]);
    assert.deepEqual(parseMessage('line one\r\nline two'), [text(t('line one\nline two'))]);
  });

  test('a fenced code block holds its lines literally, marks and quotes included', () => {
    assert.deepEqual(parseMessage('before\n```ts\nconst a = **1**;\n> not a quote\n- not a list\n```\nafter'), [
      text(t('before')), { kind: 'code', text: 'const a = **1**;\n> not a quote\n- not a list', lang: 'ts' }, text(t('after'))]);
    assert.deepEqual(parseMessage('```\nno language\n```'), [{ kind: 'code', text: 'no language', lang: null }]);
    assert.deepEqual(parseMessage('```\n\n  indented\n\n```'), [{ kind: 'code', text: '\n  indented\n', lang: null }]);
    assert.deepEqual(parseMessage('```\n```'), [{ kind: 'code', text: '', lang: null }]);
  });

  test('a longer fence closes only with as many backticks, and a fence left open runs to the end', () => {
    assert.deepEqual(parseMessage('````\n```\ninner\n```\n````'), [{ kind: 'code', text: '```\ninner\n```', lang: null }]);
    assert.deepEqual(parseMessage('```\nnever closed\nstill code'), [{ kind: 'code', text: 'never closed\nstill code', lang: null }]);
    assert.deepEqual(parseMessage('text\n```'), [text(t('text\n```'))], 'a fence with nothing after it is text');
    assert.deepEqual(parseMessage('```js and more words\nx\n```')[0], { kind: 'code', text: 'x', lang: 'js' });
    assert.deepEqual(parseMessage('```<script>\nx\n```')[0], { kind: 'code', text: 'x', lang: null }, 'a language that is not a short name is dropped');
  });

  test('three backticks inside a line are an inline span, not a fence', () => {
    assert.deepEqual(parseMessage('use ```code``` inline'), [text(t('use '), code('code'), t(' inline'))]);
    assert.deepEqual(parseMessage('```code``` first'), [text(code('code'), t(' first'))]);
  });

  test('lists: bullets and numbers, one level, continuation lines and a blank line between items', () => {
    assert.deepEqual(parseMessage('- a\n- **b**\n- c'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a')], [bold(t('b'))], [t('c')]] }]);
    assert.deepEqual(parseMessage('1. one\n2. two\n10. three'), [{ kind: 'list', ordered: true, start: 1, items: [[t('one')], [t('two')], [t('three')]] }]);
    assert.deepEqual(parseMessage('3. start at three\n4. next'), [{ kind: 'list', ordered: true, start: 3, items: [[t('start at three')], [t('next')]] }]);
    assert.deepEqual(parseMessage('- a\n  more of a\n- b'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a\nmore of a')], [t('b')]] }]);
    assert.deepEqual(parseMessage('- a\n\n- b'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a')], [t('b')]] }], 'a blank line between items keeps one list');
    assert.deepEqual(parseMessage('- a\n    - nested\n- b'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a')], [t('nested')], [t('b')]] }], 'an indented item is an item of the same list');
    assert.deepEqual(parseMessage('Steps:\n- a\n- b\nDone.'), [text(t('Steps:')), { kind: 'list', ordered: false, start: 1, items: [[t('a')], [t('b')]] }, text(t('Done.'))]);
    assert.deepEqual(parseMessage('- a\n1. b'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a')]] }, { kind: 'list', ordered: true, start: 1, items: [[t('b')]] }]);
    assert.deepEqual(parseMessage('- a\n\nA paragraph.'), [{ kind: 'list', ordered: false, start: 1, items: [[t('a')]] }, text(t('A paragraph.'))]);
  });

  test('a dash or a number without its space, or an empty item, is text', () => {
    for (const plain of ['-5 degrees', '--- rule', '-', '- ', '1.5 litres', '2024. A year', '1.', '+ plus', '* star item']) {
      assert.deepEqual(parseMessage(plain), [text(t(plain))], plain);
    }
  });

  test('quotes keep their attribution line and hold marks', () => {
    assert.deepEqual(parseMessage('> Jonas Berg:\n> the **hedge** is wet\nreply'), [
      { kind: 'quote', author: 'Jonas Berg', inline: [t('the '), bold(t('hedge')), t(' is wet')] }, text(t('reply'))]);
    assert.deepEqual(parseMessage('> just words'), [{ kind: 'quote', author: null, inline: [t('just words')] }]);
    assert.deepEqual(parseMessage('>tight'), [{ kind: 'quote', author: null, inline: [t('tight')] }]);
  });

  test('the blank lines beside a block give way to the block, and a paragraph between blocks is kept', () => {
    assert.deepEqual(parseMessage('Intro\n\n- a\n\nOutro'), [text(t('Intro')), { kind: 'list', ordered: false, start: 1, items: [[t('a')]] }, text(t('Outro'))]);
    assert.deepEqual(parseMessage('one\n\n\ntwo\n```\nx\n```'), [text(t('one\n\n\ntwo')), { kind: 'code', text: 'x', lang: null }]);
  });
});

describe('plain words', () => {
  test('what a reader sees, without the marks: previews, notifications and Copy text', () => {
    const body = '**Soil** is *low*, run `calibrate`.\n\n- check #12\n- ask @Ben\n\n1. dry\n2. read\n\n> Ben:\n> wet hedge\n\n```py\nx = **2**\n```';
    assert.equal(plainMessageText(body), 'Soil is low, run calibrate.\n- check #12\n- ask @Ben\n1. dry\n2. read\nBen:\nwet hedge\nx = **2**');
    assert.equal(plainMessageText('plain words stay'), 'plain words stay');
    assert.equal(plainMessageText('2 * 3 * 4 and `a`'), '2 * 3 * 4 and a');
    assert.equal(messagePreview('**Done** the sensors', 0), 'Done the sensors');
    assert.equal(messagePreview('', 2), '2 attached files');
    assert.equal(messagePreview('', 1), '1 attached file');
    assert.equal(messagePreview('**', 0), '**');
  });

  test('Copy text: the marks go, a Wiki page is its title, a mention and a task stay', () => {
    assert.equal(plainWords('**See** [[Calibration]] for #12 with @Ada\n> Ben:\n> wet'), 'See Calibration for #12 with @Ada\nBen:\nwet');
  });
});

describe('web addresses', () => {
  test('a star ends no address, so bold and italic around one stay marks', () => {
    assert.deepEqual(messageLinkUrls('**https://a.example/x** and *http://b.example/y* and https://c.example/z*'), ['https://a.example/x', 'http://b.example/y', 'https://c.example/z']);
    assert.deepEqual(messageLinkUrls('See (https://a.example/x), http://b.example/y. Again https://a.example/x'), ['https://a.example/x', 'http://b.example/y']);
  });
});

describe('an address of this Flux (#1647)', () => {
  const own = 'https://flux.example.test';
  const space = '1b0e8d0a-4c3e-4f5a-9b1c-2d3e4f5a6b7c';
  const page = '6a7b8c9d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
  const item = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
  test('is the chip of what it opens, read from its path: a Wiki page, a task, a decision, a message, a space, a conversation', () => {
    assert.deepEqual(ownLink(`${own}/projects/${space}/docs/${page}`, own), { kind: 'doc', projectId: space, docId: page, path: `/projects/${space}/docs/${page}` });
    assert.deepEqual(ownLink(`${own}/projects/${space.toUpperCase()}/docs/${page}/versions/3`, own), { kind: 'doc', projectId: space, docId: page, path: `/projects/${space.toUpperCase()}/docs/${page}/versions/3` });
    assert.equal(ownLink(`${own}/projects/${space}/tasks?open=work:${item}`, own)?.kind, 'task');
    assert.deepEqual(ownLink(`${own}/projects/${space}?open=decision:${item}`, own), { kind: 'decision', projectId: space, decisionId: item, path: `/projects/${space}?open=decision:${item}` });
    assert.deepEqual(ownLink(`${own}/projects/${space}/messages/${item}`, own), { kind: 'message', projectId: space, path: `/projects/${space}/messages/${item}` });
    assert.equal(ownLink(`${own}/projects/${space}`, own)?.kind, 'space');
    assert.deepEqual(ownLink(`${own}/dm/${item}#message-${page}`, own), { kind: 'dm', dmId: item, message: true, path: `/dm/${item}#message-${page}` });
    assert.equal(ownLink(`${own}/dm/${item}?thread=${page}#thread-message-${space}`, own)?.kind, 'dm');
    // Any other page of Flux opens inside it as a plain link; nothing of it is fetched.
    assert.equal(ownLink(`${own}/settings/profile`, own)?.kind, 'page');
    assert.equal(ownLink(`${own}/projects/${space}/settings`, own)?.kind, 'page');
  });
  test('another site, another port of the same name, and no known origin are web addresses with their card', () => {
    for (const address of [`https://elsewhere.example/projects/${space}/docs/${page}`, `https://flux.example.test:8443/projects/${space}/docs/${page}`,
      `https://flux.example.test.evil.example/projects/${space}/docs/${page}`]) {
      assert.equal(ownLink(address, own), null, address);
      assert.deepEqual(messageLinkUrls(address, own), [address], address);
    }
    assert.equal(ownLink(`${own}/projects/${space}/docs/${page}`, null), null);
    assert.equal(ownLink('not an address', own), null);
  });
  test('the same server over http or with a final dot is this Flux: never fetched, opened inside it', () => {
    for (const address of [`http://flux.example.test/projects/${space}/docs/${page}`, `https://FLUX.example.test./projects/${space}/docs/${page}`]) {
      assert.deepEqual(ownLink(address, own), { kind: 'doc', projectId: space, docId: page, path: `/projects/${space}/docs/${page}` }, address);
      assert.deepEqual(messageLinkUrls(address, own), [], address);
    }
  });
  test('a path that a link would open as another site is no in-app link, and the server still never fetches it', () => {
    for (const address of [`${own}//evil.example/login`, `${own}/\\evil.example/login`, `${own}/.//evil.example/login`]) {
      assert.equal(ownLink(address, own), null, address);
      assert.deepEqual(messageLinkUrls(address, own), [], address);
    }
  });
  test('gets no web card, and leaves its place among the three cards to another site\'s address', () => {
    const body = `${own}/projects/${space}/docs/${page} ${own}/projects/${space}/messages/${item} ${own}/projects/${space} https://a.example/x`;
    assert.deepEqual(messageLinkUrls(body, own), ['https://a.example/x']);
    assert.deepEqual(messageLinkUrls(body).length, 3, 'without the origin every address is a web address');
  });
});

describe('nothing in the data can be HTML', () => {
  /** Every string of the parse and the kinds of its nodes: all a renderer can be asked to draw. */
  function walk(blocks: MessageBlock[]): { kinds: Set<string>; strings: string[] } {
    const kinds = new Set<string>();
    const strings: string[] = [];
    const inline = (nodes: MessageInline[]) => nodes.forEach((node) => {
      kinds.add(node.kind);
      if (node.kind === 'text' || node.kind === 'code') strings.push(node.text); else inline(node.children);
    });
    for (const block of blocks) {
      kinds.add(block.kind);
      if (block.kind === 'text' || block.kind === 'quote') inline(block.inline);
      else if (block.kind === 'list') block.items.forEach(inline);
      else strings.push(block.text);
    }
    return { kinds, strings };
  }

  test('markup, script, event handlers and javascript: links stay words, and every node is one of the subset', () => {
    const hostile = [
      '<img src=x onerror="alert(1)">', '<script>alert(1)</script>', '[click](javascript:alert(1))', '**<b onmouseover="x">bold?</b>**', '`</code><iframe src="javascript:alert(1)">`',
      '```html\n<a href="javascript:alert(1)">x</a>\n```', '> <svg onload=alert(1)>', '- <details open ontoggle=alert(1)>', '1. <style>*{display:none}</style>',
      '![x](javascript:alert(1))', '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', '&lt;script&gt;', '\u0000**x**\u0000', '**' + '<'.repeat(100) + '**',
    ];
    const allowed = new Set(['text', 'bold', 'italic', 'code', 'quote', 'list']);
    for (const body of hostile) {
      const { kinds, strings } = walk(parseMessage(body));
      for (const kind of kinds) assert.ok(allowed.has(kind), `${body}: ${kind}`);
      // Nothing is dropped or rewritten: the hostile characters are text the renderer escapes as text.
      for (const needle of ['<img', '<script', 'javascript:', '<svg', '<details', '<style', 'onerror', 'onmouseover', 'onload']) {
        if (body.includes(needle)) assert.ok(strings.some((value) => value.includes(needle)), `${body}: ${needle} is kept as text`);
      }
    }
  });
});

describe('an agent\'s cite marks are never words for a reader (C-62, v0.2.1 real-model gate rows 28 and 37)', () => {
  const id = '40dc2d89-b0f0-411e-aa08-39e39094c2fa';
  test('a mark goes with the space before it; anything that only looks like one stays', () => {
    assert.equal(withoutCiteMarks(`A 300 EUR total [message:${id}], and the order [task:${id}]. See [doc:${id}#2].`), 'A 300 EUR total, and the order. See.');
    assert.equal(withoutCiteMarks('items[0] and [task:not-an-id] and [1]'), 'items[0] and [task:not-an-id] and [1]');
  });
  test('a preview is plain words: no marks, a page by its title, a list on its lines', () => {
    assert.equal(plainPreviewText(`**Why 200** [decision:${id}]\n- It fits [[Fair contacts]]\n- *Cheaper*`), 'Why 200\n- It fits Fair contacts\n- Cheaper');
    // A list reads as words in a one-line place (train 37 row 22: "Reasons: - Setup time…" in the Inbox); Copy text keeps it a list.
    assert.equal(oneLinePreviewText(`**Why 200** [decision:${id}]\n- It fits [[Fair contacts]]\n- *Cheaper*`), 'Why 200 It fits Fair contacts; Cheaper');
    assert.equal(oneLinePreviewText('Reasons:\n- Setup time: the stand needs 45 minutes.\n- Volunteers arrive at 8:00'), 'Reasons: Setup time: the stand needs 45 minutes. Volunteers arrive at 8:00');
    assert.ok(!/(^|\s)- /.test(oneLinePreviewText('Reasons:\n- Setup\n- Power')), 'no list dash is left');
    assert.equal(messagePreview(`Done [task:${id}]`), 'Done');
  });
});

describe('a schedule card says what it does in plain words (train 37 row 16)', () => {
  test('words about cite marks and tool names are left out; the rest is as the agent wrote it', () => {
    assert.equal(plainInstruction('Give a short list: task name, what changed (new, status, due date), and the cite mark. If nothing changed, say so.'),
      'Give a short list: task name, what changed (new, status, due date). If nothing changed, say so.');
    assert.equal(plainInstruction('List open tasks with flux_list_work. Add the cite mark after each line. Keep it short.'), 'List open tasks with list work. Keep it short.');
    assert.ok(!/cite/i.test(plainInstruction('Add cite marks to every line.')));
  });
});
