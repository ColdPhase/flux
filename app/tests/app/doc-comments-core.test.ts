import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { carryPassage, mapOffset, textChanges } from '@flux/contracts';
import { formatState, pageForTest, pressForTest, toggleInline, toggleLines, type InlineFormat } from '../../apps/web/src/editing/format.js';

// Pure parts of #1710 and #1648 (C-85): how a passage is carried when a native write replaces a page's text, and what the format bar's
// buttons write. No browser: test_wiki_comments.py drives the same code in the page.

describe('a passage carried into a replaced text (C-85 (18))', () => {
  const before = 'Late returns\n\nWe keep only what a new tool costs.\nThe deposit pays for a new one.\n\nTag it red.\n';

  test('the changes are line by line, refined to the characters that differ, and turn the old text into the new', () => {
    const after = 'Updated.\n\nLate returns\n\nWe keep only what a new drill costs.\nThe deposit pays for a new one.\n';
    const changes = textChanges(before, after);
    let rebuilt = '', at = 0;
    for (const change of changes) { rebuilt += before.slice(at, change.from) + change.insert; at = change.to; }
    assert.equal(rebuilt + before.slice(at), after);
    assert.deepEqual(textChanges(before, before), []);
  });

  test('a passage on unchanged lines keeps its words; text typed at its edges stays outside', () => {
    const from = before.indexOf('deposit pays'), to = from + 'deposit pays'.length;
    const after = `A new first line.\n${before}`;
    assert.deepEqual(carryPassage(before, after, textChanges(before, after), from, to), { from: from + 18, to: to + 18 });
    // Inserted exactly at the start goes before it, at the end after it.
    assert.equal(mapOffset([{ from, to: from, insert: 'X' }], from, 1), from + 1);
    assert.equal(mapOffset([{ from: to, to, insert: 'X' }], to, -1), to);
  });

  test('a passage whose line was rewritten is found by its words, or keeps what is left of it, or is on removed text', () => {
    const from = before.indexOf('deposit pays'), to = from + 'deposit pays'.length;
    const moved = 'Tag it red.\n\nAbout money: the deposit pays for a new one.\n';
    const carried = carryPassage(before, moved, textChanges(before, moved), from, to);
    assert.equal(carried && moved.slice(carried.from, carried.to), 'deposit pays');
    const gone = 'Late returns\n\nTag it red.\n';
    assert.equal(carryPassage(before, gone, textChanges(before, gone), from, to), null);
  });
});

const state = pageForTest;
type Page = ReturnType<typeof pageForTest>;
function applied(start: Page, spec: Parameters<typeof pressForTest>[1]) {
  const next = pressForTest(start, spec);
  assert.ok(next, 'the press changes something');
  return { text: next.doc.toString(), selected: next.sliceDoc(next.selection.main.from, next.selection.main.to), state: next };
}
const select = (doc: string, words: string) => { const at = doc.indexOf(words); return state(doc, at, at + words.length); };

describe('the format bar writes one form each, and a pressed button takes off exactly its markers (#1710)', () => {
  test('bold, italic, strikethrough and code wrap the selected words and keep them selected', () => {
    const doc = 'Put a red tag on it so nobody takes it home.';
    for (const [format, marked] of [['bold', '**red tag**'], ['italic', '*red tag*'], ['strike', '~~red tag~~'], ['code', '`red tag`']] as [InlineFormat, string][]) {
      const result = applied(select(doc, 'red tag'), toggleInline(select(doc, 'red tag'), format));
      assert.equal(result.text, doc.replace('red tag', marked));
      assert.equal(result.selected, 'red tag');
      assert.equal(formatState(result.state)[format], true, `${format} reads as pressed`);
      // Pressed again: exactly its markers go.
      assert.equal(applied(result.state, toggleInline(result.state, format)).text, doc);
    }
  });

  test('spaces at the ends of the selection stay outside the marks; each selected line gets its own pair, after its list marker', () => {
    const doc = 'Take a tool and bring it back.';
    assert.equal(applied(select(doc, ' a tool '), toggleInline(select(doc, ' a tool '), 'bold')).text, 'Take **a tool** and bring it back.');
    const list = '- First step\n- Second step\n';
    const both = state(list, 0, list.length - 1);
    assert.equal(applied(both, toggleInline(both, 'italic')).text, '- *First step*\n- *Second step*\n');
  });

  test('a partly marked selection gets the mark over all of it, with one pair', () => {
    const doc = 'Write **your name** on the sheet.';
    const start = select(doc, 'your name** on');
    assert.equal(formatState(start).bold, false);
    assert.equal(applied(start, toggleInline(start, 'bold')).text, 'Write **your name on** the sheet.');
  });

  test('heading and list turn each selected line into one, and back into text when pressed', () => {
    const doc = 'Before the doors open\nTurn off the alarm\n';
    const all = state(doc, 0, doc.length - 1);
    const headed = applied(all, toggleLines(all, 'heading'));
    assert.equal(headed.text, '## Before the doors open\n## Turn off the alarm\n');
    assert.equal(formatState(headed.state).heading, true);
    assert.equal(applied(headed.state, toggleLines(headed.state, 'heading')).text, doc);
    const listed = applied(all, toggleLines(all, 'list'));
    assert.equal(listed.text, '- Before the doors open\n- Turn off the alarm\n');
    assert.equal(applied(listed.state, toggleLines(listed.state, 'list')).text, doc);
    // A heading becomes a list item in place of its marker.
    const heading = state('## Opening\n', 3, 8);
    assert.equal(applied(heading, toggleLines(heading, 'list')).text, '- Opening\n');
  });

  test('inside a code block the bar has Comment only', () => {
    const doc = 'Intro\n\n```\nalarm code 1234\n```\n';
    assert.equal(formatState(select(doc, 'alarm code')).inCode, true);
    assert.equal(formatState(select(doc, 'Intro')).inCode, false);
  });
});
