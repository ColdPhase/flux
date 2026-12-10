import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { docHeadings } from '@flux/contracts';
import './support/editing-words.js';
import { RefHosts, codeAt, previewDecorations, previewFields, setFocus, taskAt, tickChange } from '../../apps/web/src/editing/livePreview.js';
import { filterRows, insertion, opensMenu, slashRows, slashStateForTest, INSERT_ROWS, ROW_MARKDOWN, type InsertKind } from '../../apps/web/src/editing/insertMenu.js';
import { flattenForTest, pageStateForTest, tablesForTest } from '../../apps/web/src/editing/tables.js';
import { headingsOf, markdownDocument, withoutOwnNumber, workReferencesOf, type MdBlock } from '../../apps/web/src/docs/markdownDocument.js';
import { markdownDiff } from '../../apps/web/src/docs/markdownDiff.js';
import { plainSnippet } from '../../apps/web/src/search/plain.js';
import { excerpt } from '@flux/core';

// The Wiki editor round (C-85, #1709, #1712, #1663): the "/" menu's rows as their one Markdown form, a checklist ticked by one character,
// Note and Warning callouts, code blocks, and History and an earlier version read by the one renderer. Pure state and data, no browser;
// test_wiki_blocks.py drives the same code in the page by the keyboard, the pointer and two people at once.

const page = (doc: string) => slashStateForTest(doc, previewFields);
type State = ReturnType<typeof page>;
/** The page after `/` and `letters` are typed at `at`, as keys. */
function typed(doc: string, at: number, letters = '') {
  let state = page(doc).update({ selection: { anchor: at } }).state;
  state = state.update({ changes: { from: at, insert: '/' }, selection: { anchor: at + 1 }, userEvent: 'input.type' }).state;
  for (const [index, letter] of [...letters].entries()) {
    const head = at + 1 + index;
    state = state.update({ changes: { from: head, insert: letter }, selection: { anchor: head + 1 }, userEvent: 'input.type' }).state;
  }
  return state;
}
/** The page once `kind` is inserted from the "/" typed at `at`, and where the caret stands (as `▍`). */
function inserted(doc: string, at: number, kind: InsertKind) {
  const state = typed(doc, at);
  const open = slashRows(state);
  assert.ok(open, 'the menu is open');
  const spec = insertion(state, open.from, open.to, kind);
  assert.ok(spec);
  const next = state.update({ changes: spec.changes, selection: spec.selection }).state;
  const head = next.selection.main.head;
  return next.doc.sliceString(0, head) + '▍' + next.doc.sliceString(head);
}

describe('the "/" menu opens where a block can start (C-85, #1709)', () => {
  test('"/" at the start of a line or after a space opens it; inside a word, a web address, inline code or a code block it is a slash', () => {
    assert.ok(slashRows(typed('', 0)), 'an empty page');
    assert.ok(slashRows(typed('Intro\n', 6)), 'a new line');
    assert.ok(slashRows(typed('Check this ', 11)), 'after a space');
    assert.ok(slashRows(typed('- ', 2)), 'in a new list item');
    assert.equal(slashRows(typed('and', 3)), null, 'and/or');
    assert.equal(slashRows(typed('see https:', 10)), null, 'https:/');
    assert.equal(slashRows(typed('run `cd ` now', 8)), null, 'inside inline code');
    assert.equal(slashRows(typed('```sh\ncd \n```', 9)), null, 'inside a code block');
    assert.equal(opensMenu(page('a b'), 2), true);
  });

  test('the letters after "/" filter the rows by the start of a word of their names; nothing left closes the menu and keeps the text', () => {
    assert.deepEqual(filterRows('').map((row) => row.name), INSERT_ROWS.map((row) => row.name));
    assert.deepEqual(filterRows('tab').map((row) => row.name), ['Table']);
    assert.deepEqual(filterRows('num l').map((row) => row.name), ['Numbered list']);
    assert.deepEqual(filterRows('list').map((row) => row.name), ['Bulleted list', 'Numbered list']);
    assert.deepEqual(filterRows('LINK').map((row) => row.name), ['Link to a page']);
    const filtered = typed('', 0, 'che');
    assert.deepEqual(slashRows(filtered)?.rows.map((row) => row.name), ['Checklist']);
    const none = typed('', 0, 'zz');
    assert.equal(slashRows(none), null);
    assert.equal(none.doc.toString(), '/zz', 'the typed text stays');
  });

  test('the caret leaving the line, the "/" deleted or a selection close it', () => {
    let state = typed('Intro\n', 6, 'ta');
    assert.ok(slashRows(state));
    assert.equal(slashRows(state.update({ selection: { anchor: 2 } }).state), null, 'the caret went to another line');
    assert.equal(slashRows(state.update({ selection: { anchor: 6 } }).state), null, 'the caret went before the "/"');
    assert.equal(slashRows(state.update({ selection: { anchor: 7, head: 9 } }).state), null, 'a selection');
    state = state.update({ changes: { from: 6, to: 7 }, selection: { anchor: 6 } }).state;
    assert.equal(slashRows(state), null, 'the "/" deleted');
  });

  test('a co-editor\'s text before the "/" moves the open menu with it', () => {
    const state = typed('Intro\n', 6, 'ta');
    const next = state.update({ changes: { from: 0, insert: 'New ' }, selection: { anchor: 13 } }).state;
    assert.deepEqual(slashRows(next) && { from: slashRows(next)!.from, query: slashRows(next)!.query }, { from: 10, query: 'ta' });
  });
});

describe('each row puts in its one Markdown form (C-85)', () => {
  test('on an empty line each prefix row is its marker, the caret after it', () => {
    for (const [kind, marker] of [['heading', '## '], ['subheading', '### '], ['bullets', '- '], ['numbers', '1. '], ['checklist', '- [ ] '], ['quote', '> ']] as const) {
      assert.equal(inserted('Intro\n\n', 7, kind), `Intro\n\n${marker}▍`, kind);
    }
  });

  test('the blocks: a table with two empty rows, Note and Warning, a code block and a divider', () => {
    assert.equal(inserted('Intro\n\n', 7, 'table'), 'Intro\n\n▍| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |');
    assert.equal(inserted('Intro\n\n', 7, 'note'), 'Intro\n\n> [!NOTE]\n> ▍');
    assert.equal(inserted('Intro\n\n', 7, 'warning'), 'Intro\n\n> [!WARNING]\n> ▍');
    assert.equal(inserted('Intro\n\n', 7, 'code'), 'Intro\n\n```text\n▍\n```');
    assert.equal(inserted('Intro\n\n', 7, 'divider'), 'Intro\n\n---\n▍');
    assert.equal(ROW_MARKDOWN.table!.split('\n').length, 4);
  });

  test('a block right under a line of text keeps it apart: a blank line before a table and a divider, none needed before a callout', () => {
    assert.equal(inserted('Intro\n', 6, 'table').split('▍')[0], 'Intro\n\n');
    assert.equal(inserted('Intro\n', 6, 'divider'), 'Intro\n\n---\n▍');
    assert.equal(inserted('Intro\n', 6, 'note'), 'Intro\n> [!NOTE]\n> ▍');
    assert.equal(inserted('> [!NOTE]\n> Rain\n', 17, 'warning'), '> [!NOTE]\n> Rain\n\n> [!WARNING]\n> ▍', 'a callout under a quote stays its own');
    assert.deepEqual(markdownDocument(inserted('> [!NOTE]\n> Rain\n', 17, 'warning').replace('▍', 'Sharp'), { wiki: true }).map((block) => block.tag === 'callout' && block.kind), ['note', 'warning']);
  });

  test('a table or a callout over a line of text gets a blank line after it, so the text is not read into it', () => {
    assert.equal(inserted('\nOutro', 0, 'note'), '> [!NOTE]\n> ▍\n\nOutro');
    assert.match(inserted('\nOutro', 0, 'table'), /\| {2}\| {2}\| {2}\|\n\nOutro$/);
  });

  test('after words a row starts a new line; the words after the caret go with the block', () => {
    assert.equal(inserted('Check this ', 11, 'heading'), 'Check this\n## ▍');
    assert.equal(inserted('Check this ', 11, 'note'), 'Check this\n> [!NOTE]\n> ▍');
    assert.equal(inserted('- ', 2, 'checklist'), '- - [ ] ▍', 'in a list item the marker is the item\'s words');
    const state = typed('Say  later', 4);
    const open = slashRows(state)!;
    const spec = insertion(state, open.from, open.to, 'note')!;
    assert.equal(state.update({ changes: spec.changes }).state.doc.toString(), 'Say\n> [!NOTE]\n> later');
  });

  test('each block is read by the page as what it inserts', () => {
    const blocks = (kind: InsertKind) => markdownDocument(inserted('', 0, kind).replace('▍', 'words'), { wiki: true }).map((block) => block.tag);
    assert.deepEqual(blocks('heading'), ['h2']);
    assert.deepEqual(blocks('checklist'), ['ul']);
    assert.deepEqual(blocks('note'), ['callout']);
    assert.deepEqual(blocks('warning'), ['callout']);
    assert.deepEqual(blocks('code'), ['pre']);
    assert.deepEqual(tablesForTest(pageStateForTest(inserted('', 0, 'table').replace('▍', ''), false))[0]?.rows.map((row) => row.length), [3, 3, 3]);
  });
});

describe('a checklist is ticked by one character (C-85, #1712)', () => {
  const doc = 'Plan\n\n- [ ] Order seeds\n- [x] Fix the gate\n  - [ ] Oil the hinge\n> - [X] Quoted\n- plain';
  const state = pageStateForTest(doc, false);
  const lineAt = (text: string) => doc.indexOf(text);

  test('the box of each item, done or not, also nested and quoted; a plain item has none', () => {
    assert.deepEqual(taskAt(state, lineAt('Order')), { done: false, mark: lineAt('- [ ] Order') + 3 });
    assert.equal(taskAt(state, lineAt('Fix'))?.done, true);
    assert.equal(taskAt(state, lineAt('Oil'))?.done, false);
    assert.equal(taskAt(state, lineAt('Quoted'))?.done, true);
    assert.equal(taskAt(state, lineAt('plain')), null);
    assert.equal(taskAt(state, 0), null);
  });

  test('ticking changes ` ` to `x` and back and nothing else of the text', () => {
    for (const words of ['Order', 'Fix', 'Oil', 'Quoted']) {
      const change = tickChange(state, lineAt(words))!;
      const next = state.update({ changes: change }).state.doc.toString();
      assert.equal(next.length, doc.length);
      const differing = [...next].filter((char, index) => char !== doc[index]);
      assert.equal(differing.length, 1, words);
      assert.match(differing[0]!, /^[ x]$/);
    }
  });

  test('two people ticking two items at once keep both ticks (the changes touch one character each)', () => {
    const a = tickChange(state, lineAt('Order'))!;
    const b = tickChange(state, lineAt('Oil'))!;
    const both = state.update({ changes: [a, b] }).state.doc.toString();
    assert.match(both, /- \[x\] Order seeds/);
    assert.match(both, / {2}- \[x\] Oil the hinge/);
  });

  test('the page draws each box in place of its marker, with its words as its name, while the caret is not before the words', () => {
    const drawn = previewDecorations(state.update({ effects: setFocus.of(false) }).state, new RefHosts());
    const boxes = drawn.filter((range) => (range.value.spec as { widget?: { constructor: { name: string } } }).widget?.constructor.name === 'CheckBox');
    assert.equal(boxes.length, 4);
    const first = boxes[0]!.value.spec.widget as { done: boolean; words: string };
    assert.deepEqual({ done: first.done, words: first.words }, { done: false, words: 'Order seeds' });
    assert.equal(doc.slice(boxes[0]!.from, boxes[0]!.to), '- [ ] ');
  });

  test('a person who can only read sees the boxes locked', () => {
    const boxes = (readOnly: boolean) => previewDecorations(slashStateForTest(doc, previewFields, readOnly), new RefHosts())
      .map((range) => range.value.spec.widget as { constructor: { name: string }; locked?: boolean } | undefined)
      .filter((widget) => widget?.constructor.name === 'CheckBox').map((widget) => widget!.locked);
    assert.deepEqual(boxes(true), [true, true, true, true]);
    assert.deepEqual(boxes(false), [false, false, false, false]);
  });
});

describe('Note and Warning callouts, and code blocks (C-85, #1712)', () => {
  test('`> [!NOTE]` and `> [!WARNING]` are callouts with their words; other kinds and a marker with words after it stay quotes', () => {
    const [note, warning, tip, inline] = markdownDocument('> [!NOTE]\n> Water **twice**.\n\n> [!warning]\n> Sharp.\n> - [ ] gloves\n\n> [!TIP]\n> Mulch.\n\n> [!NOTE] same line', { wiki: true });
    assert.deepEqual(note, { tag: 'callout', kind: 'note', children: [{ tag: 'p', children: ['Water ', { tag: 'strong', children: ['twice'] }, '.'] }] });
    assert.equal(warning?.tag === 'callout' && warning.kind, 'warning');
    assert.deepEqual(warning?.tag === 'callout' && warning.children.map((block) => block.tag), ['p', 'ul']);
    assert.equal(tip?.tag, 'blockquote');
    assert.equal(inline?.tag, 'blockquote');
  });

  test('the page draws a callout\'s head as its icon and word until the caret is on it', () => {
    const doc = '> [!NOTE]\n> Water twice.';
    const state = pageStateForTest(doc, false).update({ selection: { anchor: doc.length } }).state;
    const heads = (at: State) => previewDecorations(at, new RefHosts())
      .filter((range) => (range.value.spec as { widget?: { constructor: { name: string } } }).widget?.constructor.name === 'CalloutHead');
    assert.equal(heads(state).length, 1);
    assert.equal(heads(state.update({ selection: { anchor: 4 }, effects: setFocus.of(true) }).state).length, 0, 'the caret on the head shows its text');
  });

  test('Copy takes a code block\'s code without its fences, also in a quote', () => {
    const doc = 'Run:\n\n```sh\ncd /srv\n./start\n```\n\n> ```\n> quoted\n> ```';
    const state = pageStateForTest(doc, false);
    assert.equal(codeAt(state, doc.indexOf('```sh')), 'cd /srv\n./start');
    assert.equal(codeAt(state, doc.indexOf('> ```') + 2), 'quoted');
    assert.deepEqual(markdownDocument(doc)[1], { tag: 'pre', lang: 'sh', text: 'cd /srv\n./start' });
  });

  test('a block of several lines inside a quote or a list item is all of its code, in Copy, History and a file alike (the parser splits its text at each line\'s marks)', () => {
    const find = (blocks: MdBlock[]): MdBlock | undefined => blocks.flatMap((block) => (block.tag === 'pre' ? [block]
      : block.tag === 'blockquote' || block.tag === 'callout' ? [find(block.children)] : block.tag === 'ul' || block.tag === 'ol' ? block.items.map((item) => find(item.children)) : []))[0];
    for (const [name, doc, code] of [
      ['a quote', '> ```sh\n> a\n>   b\n>\n> c\n> ```', 'a\n  b\n\nc'],
      ['a quote in a quote', '> > ```\n> > x\n> > > keep\n> > ```', 'x\n> keep'],
      ['a list item after its words', '- step\n\n  ```sh\n  a\n    b\n\n  c\n  ```', 'a\n  b\n\nc'],
      ['a list item that starts with it', '- ```sh\n  a\n  b\n  ```', 'a\nb'],
      ['a numbered item', '1. Run:\n\n   ```\n   ./a\n   ./b\n   ```', './a\n./b'],
      ['a list in a quote', '> - ```\n>   a\n>   b\n>   ```', 'a\nb'],
      ['a Note', '> [!NOTE]\n> ```\n> a\n> b\n> ```', 'a\nb'],
    ] as const) {
      const state = pageStateForTest(doc, false);
      assert.equal(codeAt(state, doc.indexOf('```')), code, `${name}: Copy`);
      assert.equal((find(markdownDocument(doc)) as { text: string }).text, code, `${name}: the reader`);
    }
  });

  test('a file that ends its lines with CR LF has no CR in its words or its code', () => {
    const blocks = markdownDocument('Two\r\nlines\r\n\r\n```sh\r\na\r\nb\r\n```\r\n');
    assert.deepEqual(blocks[0], { tag: 'p', children: ['Two', { tag: 'br' }, 'lines'] });
    assert.deepEqual(blocks[1], { tag: 'pre', lang: 'sh', text: 'a\nb' });
  });
});

describe('History and an earlier version read by the one renderer (#1663)', () => {
  test('a ticked item is the item removed and the item added; a changed word is marked inside its paragraph', () => {
    const before = markdownDocument('- [ ] Order seeds\n- [ ] Fix the gate\n\nWater the beds daily.', { wiki: true });
    const after = markdownDocument('- [ ] Order seeds\n- [x] Fix the gate\n\nWater the beds weekly.', { wiki: true });
    const { blocks, changed, words } = markdownDiff(before, after);
    assert.equal(changed, true);
    const list = blocks[0]!;
    assert.equal(list.tag, 'ul');
    assert.deepEqual(list.tag === 'ul' && list.items.map((item) => [item.task, item.change ?? null]), [[false, null], [false, 'removed'], [true, 'added']]);
    // The removed words stand where they were, a space apart from the added ones (as History drew them before).
    assert.deepEqual(blocks[1], { tag: 'p', children: ['Water the beds ', { tag: 'del', children: ['daily'] }, ' ', { tag: 'ins', children: ['weekly'] }, '.'] });
    assert.ok(words.added >= 1 && words.removed >= 1);
  });

  test('a new callout is added whole; a changed code line is marked in the code; the same page is no change', () => {
    const before = markdownDocument('Intro\n\n```sh\nmake\n```', { wiki: true });
    const after = markdownDocument('Intro\n\n> [!WARNING]\n> Back up first.\n\n```sh\nmake all\n```', { wiki: true });
    const { blocks } = markdownDiff(before, after);
    assert.deepEqual(blocks.map((block) => [block.tag, block.change ?? null]), [['p', null], ['callout', 'added'], ['pre', null]]);
    const code = blocks[2]!;
    assert.ok(code.tag === 'pre' && code.marked?.some((part) => typeof part !== 'string' && part.tag === 'ins'));
    assert.equal(markdownDiff(after, after).changed, false);
  });

  test('a page\'s references are chips with their kind and id; an unknown flux: target is words', () => {
    const id = '0b4e8f9a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    const [paragraph] = markdownDocument(`See [#4 Gate](flux:work/${id}) and [x](flux:nothing/${id}).`, { wiki: true });
    assert.deepEqual(paragraph?.tag === 'p' && paragraph.children[1], { tag: 'ref', type: 'work', id, children: ['#4 Gate'] });
    assert.deepEqual(workReferencesOf(markdownDocument(`- [ ] [#4 Gate](flux:work/${id})`, { wiki: true })), [`work:${id}`]);
    assert.equal(markdownDocument(`[x](flux:work/${id})`).some((block) => JSON.stringify(block).includes('"ref"')), false, 'a file is not a page: no chips');
  });

  test('the headings carry the anchors an answer cites (docHeadings, C-62), also in quotes, lists and callouts', () => {
    const text = '# Plan\n\n> ## Quoted\n\n- ### Listed\n\n> [!NOTE]\n> ## In a note\n\n#### Deep\n\nTitle\n===\n\n```\n# not a heading\n```';
    const blocks: MdBlock[] = markdownDocument(text, { wiki: true });
    assert.deepEqual(headingsOf(blocks).map((heading) => heading.text), docHeadings(text));
    assert.deepEqual(headingsOf(blocks).map((heading) => heading.id), docHeadings(text).map((_, index) => `section-${index + 1}`));
  });
});

describe('a task\'s chip does not say its number twice (C-85)', () => {
  test('a link text that starts with the task\'s own #number loses it, whatever else it says; the text itself is never rewritten', () => {
    assert.equal(withoutOwnNumber('#14 Two drills still out', 14), 'Two drills still out');
    assert.equal(withoutOwnNumber('#14', 14), '');
    assert.equal(withoutOwnNumber('Two drills still out', 14), 'Two drills still out');
    assert.equal(withoutOwnNumber('#140 Two drills', 14), '#140 Two drills', 'another number stays');
    assert.equal(withoutOwnNumber('#15 Two drills', 14), '#15 Two drills');
    assert.equal(withoutOwnNumber('#14: drills', 14), '#14: drills');
  });
});

describe('search and lists read the words, not the drawing (C-85)', () => {
  test('a snippet drops a checklist\'s box and a callout\'s marker', () => {
    const words = (parts: { text: string; match: boolean }[]) => plainSnippet(parts)?.map((part) => (part.match ? `[${part.text}]` : part.text)).join('').trim();
    assert.equal(words([{ text: '- [ ] Order ', match: false }, { text: 'seeds', match: true }]), 'Order [seeds]');
    assert.equal(words([{ text: '- [x] Fix the ', match: false }, { text: 'gate', match: true }]), 'Fix the [gate]');
    assert.equal(words([{ text: '> [!NOTE]\n> Water ', match: false }, { text: 'twice', match: true }]), 'Water [twice]');
    assert.equal(words([{ text: '> [!WARNING]\n> Sharp ', match: false }, { text: 'edges', match: true }]), 'Sharp [edges]');
  });

  test('a page\'s excerpt is its first words, past a callout\'s marker and a box', () => {
    assert.equal(excerpt('> [!NOTE]\n> Water twice a day.'), 'Water twice a day.');
    assert.equal(excerpt('- [x] Order seeds'), 'Order seeds');
  });
});

describe('a table cell holds one line (#1715 review)', () => {
  test('a pasted line break, with its spaces and empty lines, is one space, whatever its form', () => {
    assert.equal(flattenForTest('three\r\nfour'), 'three four');
    assert.equal(flattenForTest('three \r\n four'), 'three four');
    assert.equal(flattenForTest('a\n\n\nb\rc'), 'a b c');
    assert.equal(flattenForTest('one line'), 'one line');
    assert.equal(flattenForTest(`${' '.repeat(100_000)}x`).length, 100_001, 'a long run of spaces costs its length');
  });
});
