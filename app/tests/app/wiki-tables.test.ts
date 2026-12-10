import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import './support/editing-words.js';
import { RefHosts, previewDecorations, setFocus } from '../../apps/web/src/editing/livePreview.js';
import { pageStateForTest, tablesForTest } from '../../apps/web/src/editing/tables.js';
import { MD_MAX_DEPTH, markdownDocument } from '../../apps/web/src/docs/markdownDocument.js';

// The Wiki's Markdown as the page draws it (C-78, #1646, #1664, #1666) and a Markdown file as a document (#1663): pure state and data,
// no browser. The browser suites (test_wiki_tables.py, test_file_preview.py) drive the same code by the keyboard and the pointer.

const TABLE = '| Bed | Crop | Note |\n| :- | :-: | --: |\n| **1. North** | **Early tomatoes** | a \\| b |\n|  | [Herbs](https://example.com) |\n';

describe('a Wiki table read for writing cell by cell (C-78)', () => {
  test('each cell is its text between the pipes, trimmed; an escaped pipe stays in its cell and a short row has its cells only', () => {
    const doc = `Intro\n\n${TABLE}\nAfter`;
    const [table] = tablesForTest(pageStateForTest(doc, false));
    assert.ok(table);
    assert.equal(table.columns, 3);
    assert.deepEqual(table.align, ['left', 'center', 'right']);
    assert.deepEqual(table.rows.map((row) => row.map((cell) => cell.text)), [['Bed', 'Crop', 'Note'], ['**1. North**', '**Early tomatoes**', 'a \\| b'], ['', '[Herbs](https://example.com)']]);
    assert.equal(doc.slice(table.from, table.to), TABLE.trimEnd());
  });

  test('a table inside a quote is read past its quote marks', () => {
    const [table] = tablesForTest(pageStateForTest('> | A | B |\n> | - | - |\n> | one | two |', false));
    assert.deepEqual(table?.rows.map((row) => row.map((cell) => cell.text)), [['A', 'B'], ['one', 'two']]);
  });
});

describe('the page never writes into a drawn table except through its cells', () => {
  const doc = `Intro\n\n${TABLE}\nAfter`;
  const start = () => pageStateForTest(doc);
  const tableOf = (state: ReturnType<typeof start>) => tablesForTest(state)[0]!;

  test('Backspace at the start of the line under a table joins nothing to its last row', () => {
    let state = start();
    const { to } = tableOf(state);
    state = state.update({ selection: { anchor: to + 1 } }).state;
    state = state.update({ changes: { from: to, to: to + 1 }, userEvent: 'delete.backward' }).state;
    assert.equal(state.doc.toString(), doc);
  });

  test('typing from the page into the table\'s text is not written there; a change that only borders it keeps its own side', () => {
    let state = start();
    const { from } = tableOf(state);
    state = state.update({ changes: { from: from + 3, insert: 'X' }, userEvent: 'input.type' }).state;
    assert.equal(state.doc.toString(), doc);
    // From the line above to inside the first row: only the part above the table goes.
    state = state.update({ changes: { from: 2, to: from + 4 }, userEvent: 'delete.selection' }).state;
    assert.ok(state.doc.toString().startsWith(`In\n${TABLE}`), JSON.stringify(state.doc.toString()));
  });

  test('a selection that takes the whole table removes it, as asked', () => {
    let state = start();
    const { from, to } = tableOf(state);
    state = state.update({ selection: { anchor: from - 1, head: to + 1 } }).state;
    state = state.update({ changes: { from: from - 1, to: to + 1 }, userEvent: 'delete.selection' }).state;
    assert.equal(state.doc.toString(), 'Intro\n\nAfter');
  });

  test('a caret that lands in a drawn table writes in its first cell from above, and in its last cell from below', () => {
    let state = start();
    const table = tableOf(state);
    const down = state.update({ selection: { anchor: table.from }, userEvent: 'select' }).state;
    assert.equal(down.selection.main.head, table.rows[0]![0]!.from);
    state = state.update({ selection: { anchor: table.to + 1 } }).state;
    const up = state.update({ selection: { anchor: table.to }, userEvent: 'select' }).state;
    const last = table.rows[table.rows.length - 1]!;
    assert.equal(up.selection.main.head, last[last.length - 1]!.to);
  });

  test('words typed on the blank line under a table start a paragraph: a blank line stays between them, so they never become a row', () => {
    let state = start();
    const { to } = tableOf(state);
    state = state.update({ selection: { anchor: to + 1 } }).state;
    state = state.update({ changes: { from: to + 1, insert: 'H' }, selection: { anchor: to + 2 }, userEvent: 'input.type' }).state;
    assert.equal(state.doc.toString(), doc.replace('|\n\nAfter', '|\n\nH\nAfter'));
    assert.equal(state.selection.main.head, to + 3, 'the caret is after the letter, on its own line');
    state = state.update({ changes: { from: to + 3, insert: 'i' }, selection: { anchor: to + 4 }, userEvent: 'input.type' }).state;
    assert.equal(state.doc.toString(), doc.replace('|\n\nAfter', '|\n\nHi\nAfter'), 'the next letter is only that letter');
    assert.deepEqual(tablesForTest(state)[0]!.rows.length, tableOf(start()).rows.length, 'the table keeps its rows');
    // A line break typed there (Enter) is only that.
    const enter = start().update({ selection: { anchor: to + 1 } }).state.update({ changes: { from: to + 1, insert: '\n' }, userEvent: 'input' }).state;
    assert.equal(enter.doc.toString(), doc.replace('|\n\nAfter', '|\n\n\nAfter'));
  });

  test('changes from another person or from undo (no user event) reach the table as they are', () => {
    let state = start();
    const { from } = tableOf(state);
    state = state.update({ changes: { from: from + 2, to: from + 5, insert: 'Rank' } }).state;
    assert.ok(state.doc.toString().includes('| Rank | Crop | Note |'));
  });
});

describe('a list inside a quote (#1664)', () => {
  test('each item\'s marker is drawn as its bullet after the quote marks, at any depth, bullets and numbers', () => {
    const doc = '> **Note:**\n>\n> * **Water:** daily\n> - second\n> 1. third\n>   * nested\n\nAfter';
    const state = pageStateForTest(doc, false);
    const widgets = previewDecorations(state, new RefHosts()).filter((range) => range.value.spec.widget && !range.value.spec.block);
    const marks = widgets.map((range) => doc.slice(range.from, range.to));
    for (const expected of ['* ', '- ', '1. ', '* ']) assert.ok(marks.includes(expected), `${JSON.stringify(expected)} in ${JSON.stringify(marks)}`);
    // A caret on an item's line shows its raw marker there, as for a list outside a quote.
    const at = doc.indexOf('> - second') + 5;
    const writing = state.update({ selection: { anchor: at }, effects: setFocus.of(true) }).state;
    const shown = previewDecorations(writing, new RefHosts()).filter((range) => range.value.spec.widget && !range.value.spec.block).map((range) => doc.slice(range.from, range.to));
    assert.ok(!shown.includes('- '), `the line being written keeps its "-": ${JSON.stringify(shown)}`);
    assert.ok(shown.includes('* ') && shown.includes('1. '), 'the other items keep their bullets');
    // Each one starts after its line's quote marks: the bullet hangs inside the quote's bar.
    for (const range of widgets.filter((found) => /^[*\-1]/.test(doc.slice(found.from, found.to)))) {
      const line = state.doc.lineAt(range.from);
      assert.match(doc.slice(line.from, range.from), /^>\s*$/, `the marker at ${range.from} follows only the quote mark`);
    }
  });
});

describe('a Markdown file as a document (#1663, C-60)', () => {
  const FILE = [
    '# Sensor notes', '', 'Mount **sensor 3** on the *post*. See https://example.org/guide and [the map](https://example.org/map).', 'Next line.', '',
    '## Readings', '', '| Bed | Signal |', '| --- | ---: |', '| **far east** | -112 |', '| north |', '', '### Checks', '',
    '- [x] bracket fitted', '- [ ] battery swapped', '', '> Keep it **above** the hedge.', '', '---', '', '```py', 'def rssi():', '    return -112', '```', '',
    '<script>alert(1)</script>', '', '<img src="x" onerror="alert(1)"> [bad](javascript:alert(1)) ![pixel](https://leak.invalid/p.png)', '',
  ].join('\n');
  const blocks = markdownDocument(FILE);

  test('headings, paragraphs with marks, links and line breaks, a table with bold in its cells, a task list, a quote, a rule and code', () => {
    assert.deepEqual(blocks.map((block) => block.tag), ['h1', 'p', 'h2', 'table', 'h3', 'ul', 'blockquote', 'hr', 'pre', 'p', 'p']);
    assert.deepEqual(blocks[1], { tag: 'p', children: ['Mount ', { tag: 'strong', children: ['sensor 3'] }, ' on the ', { tag: 'em', children: ['post'] }, '. See ',
      { tag: 'a', href: 'https://example.org/guide', children: ['https://example.org/guide'] }, ' and ', { tag: 'a', href: 'https://example.org/map', children: ['the map'] }, '.', { tag: 'br' }, 'Next line.'] });
    assert.deepEqual(blocks[3], { tag: 'table', align: [null, 'right'], head: [['Bed'], ['Signal']], rows: [[[{ tag: 'strong', children: ['far east'] }], ['-112']], [['north'], []]] });
    assert.deepEqual(blocks[5], { tag: 'ul', items: [{ task: true, children: [{ tag: 'p', children: ['bracket fitted'] }] }, { task: false, children: [{ tag: 'p', children: ['battery swapped'] }] }] });
    assert.deepEqual(blocks[8], { tag: 'pre', lang: 'py', text: 'def rssi():\n    return -112' });
  });

  test('raw HTML, a script and a javascript: link are words; an image is a link to it and nothing else', () => {
    assert.deepEqual(blocks[9], { tag: 'p', children: ['<script>alert(1)</script>'] });
    assert.deepEqual(blocks[10], { tag: 'p', children: ['<img src="x" onerror="alert(1)"> bad ', { tag: 'a', href: 'https://leak.invalid/p.png', children: ['pixel'] }] });
    const tags = new Set<string>();
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') { const node = value as Record<string, unknown>; if (typeof node.tag === 'string') tags.add(node.tag); Object.values(node).forEach(walk); }
    };
    walk(blocks);
    for (const tag of tags) assert.ok(['h1', 'h2', 'h3', 'p', 'strong', 'em', 'a', 'br', 'table', 'ul', 'blockquote', 'hr', 'pre'].includes(tag), tag);
    const hrefs: string[] = [];
    const links = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(links);
      else if (value && typeof value === 'object') { const node = value as Record<string, unknown>; if (node.tag === 'a') hrefs.push(String(node.href)); Object.values(node).forEach(links); }
    };
    links(blocks);
    for (const href of hrefs) assert.match(href, /^(https?:\/\/|mailto:)/);
  });

  test('a `|` of code in a table cell is written `\\|` and read as `|`, as the Wiki\'s reader shows it; outside a table it stays', () => {
    const [table, paragraph] = markdownDocument('| Command |\n| --- |\n| `ls \\| wc` |\n\n`a \\| b`');
    assert.deepEqual(table?.tag === 'table' && table.rows, [[[{ tag: 'code', text: 'ls | wc' }]]]);
    assert.deepEqual(paragraph, { tag: 'p', children: [{ tag: 'code', text: 'a \\| b' }] });
  });

  test('a bracket that links nowhere is the text typed, and one whose reference the text defines is that link (C-81: `[[Page]]` stays whole for its chip)', () => {
    const [words] = markdownDocument('See [[Soil notes]], [note] and [the map][m] or [M][].\n\n[m]: https://example.org/map\n[bad]: javascript:alert(1)\n\n[x][bad]');
    assert.deepEqual(words, { tag: 'p', children: ['See [[Soil notes]], [note] and ', { tag: 'a', href: 'https://example.org/map', children: ['the map'] }, ' or ',
      { tag: 'a', href: 'https://example.org/map', children: ['M'] }, '.'] });
    assert.deepEqual(markdownDocument('[x][bad]\n\n[bad]: javascript:alert(1)'), [{ tag: 'p', children: ['x'] }], 'a defined reference to anything but the web or mail is its words');
  });

  test(`past ${MD_MAX_DEPTH} levels of quotes, lists or marks the rest is the text as typed, so 20,000 characters cannot run the page out of stack (C-81)`, () => {
    const depth = (value: unknown): number => Array.isArray(value) ? Math.max(0, ...value.map(depth))
      : value && typeof value === 'object' ? 1 + Math.max(0, ...Object.values(value as Record<string, unknown>).map(depth)) : 0;
    for (const text of ['>'.repeat(19_980) + ' the bottom', '- '.repeat(9_990) + 'the bottom', '> - '.repeat(4_990) + 'the bottom', '*'.repeat(9_990) + 'x' + '*'.repeat(9_990)]) {
      const blocks = markdownDocument(text);
      assert.ok(depth(blocks) < 8 * MD_MAX_DEPTH, `bounded: ${depth(blocks)} for ${text.slice(0, 12)}…`);
      assert.match(JSON.stringify(blocks), /the bottom|x/, 'and every word is still there');
    }
    const quotes = markdownDocument('>'.repeat(19_980) + ' the bottom');
    let quote: unknown = quotes[0];
    for (let level = 0; level < MD_MAX_DEPTH; level++) { assert.equal((quote as { tag: string }).tag, 'blockquote'); quote = (quote as { children: unknown[] }).children[0]; }
    assert.deepEqual(quote, { tag: 'p', children: ['>'.repeat(19_980 - MD_MAX_DEPTH) + ' the bottom'] });
    // Real text keeps its structure.
    assert.deepEqual(markdownDocument('> - **one**'), [{ tag: 'blockquote', children: [{ tag: 'ul', items: [{ task: null, children: [{ tag: 'p', children: [{ tag: 'strong', children: ['one'] }] }] }] }] }]);
  });

  test('an ordered list keeps its first number, and a list inside a quote is a list', () => {
    assert.deepEqual(markdownDocument('3. three\n4. four').map((block) => block.tag === 'ol' && block.start), [3]);
    const [quote] = markdownDocument('> * one\n> * two');
    assert.equal(quote?.tag, 'blockquote');
    assert.deepEqual(quote?.tag === 'blockquote' && quote.children.map((block) => block.tag), ['ul']);
  });
});
