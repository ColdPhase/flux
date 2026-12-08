import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { tablesWhole } from '@flux/core';

// C-80 (#1659): a Wiki page's table stays a table, one rule for every text saved whole. Pure: no stack needed.
describe('a table stays a table (C-80, #1659)', () => {
  test('blank lines between a table\'s rows, its header and its delimiter row go; the text around keeps its own', () => {
    assert.equal(tablesWhole('Intro\n\n| A | B |\n\n| --- | --- |\n\n| 1 | 2 |\n\n| 3 | 4 |\n\nAfter'), 'Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\nAfter');
  });
  test('a cell whose text went on to the next lines is joined back onto its row, with a space', () => {
    assert.equal(tablesWhole('| A | B | C |\n| --- | --- | --- |\n| 1 | first part\n\nsecond part | x |\n| 2 | y | z |'),
      '| A | B | C |\n| --- | --- | --- |\n| 1 | first part second part | x |\n| 2 | y | z |');
  });
  test('two tables stay two, and a whole table, a code block and pipes without a delimiter row are untouched', () => {
    const two = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| c | d |\n| --- | --- |\n| 3 | 4 |';
    assert.equal(tablesWhole(two), two);
    const code = '```\n| a | b |\n\n| --- | --- |\n```';
    assert.equal(tablesWhole(code), code);
    const pipes = '| just | pipes |\n\n| more | pipes |';
    assert.equal(tablesWhole(pipes), pipes);
  });
  test('a row it cannot complete is left as written: a row that stops at a heading or another row, and a table without trailing pipes', () => {
    const atHeading = '| A | B |\n| --- | --- |\n| 1 | cut\n\n## Next';
    assert.equal(tablesWhole(atHeading), atHeading);
    const nextRow = '| A | B |\n| --- | --- |\n| 1 | 2\n| 3 | 4 |';
    assert.equal(tablesWhole(nextRow), nextRow);
    const open = '| a | b\n| --- | ---\n| 1 | 2\n| 3 | 4';
    assert.equal(tablesWhole(open), open);
  });
  test('it is idempotent', () => {
    const text = '| A | B |\n\n| --- | --- |\n\n| 1 | x\n\ny |';
    assert.equal(tablesWhole(tablesWhole(text)), tablesWhole(text));
  });
});

// Review of #1713: valid Markdown is never changed. Each case renders the same before and after, so tablesWhole must return it as written.
describe('valid Markdown around tables is left as written (C-80, #1659)', () => {
  const kept = (name: string, markdown: string) => assert.equal(tablesWhole(markdown), markdown, name);

  test('code blocks: a table-like text in a fenced block of either fence, with an info string, or unclosed, and a fence that stops a row', () => {
    kept('backticks with an info string', '```md\n| a | b |\n\n| --- | --- |\n| 1 | x\n\ny |\n```\nAfter');
    kept('tildes', '~~~\n| a | b |\n\n|---|---|\n~~~');
    kept('a longer fence holds a shorter one', '````\n```\n| a | b |\n\n| --- | --- |\n```\n````');
    kept('an unclosed fence runs to the end', '```\n| a |\n\n| --- |');
    kept('an indented code block', '    | a | b |\n\n    | --- | --- |');
    kept('a row is never joined across a fence', '| a | b |\n| --- | --- |\n| 1 | start\n```\ncode |\n```');
    // Outside the code block, a broken table after it is still mended.
    assert.equal(tablesWhole('```\n| x |\n\n| --- |\n```\n| a | b |\n\n| --- | --- |'), '```\n| x |\n\n| --- |\n```\n| a | b |\n| --- | --- |');
  });

  test('pipes inside inline code and escaped pipes in cells', () => {
    kept('escaped and raw pipes in inline code', '| expr | meaning |\n| --- | --- |\n| `a \\| b` | or |\n| `x|y` | raw |');
    kept('an escaped pipe in a cell, and at the end of a row', '| a | b |\n| --- | --- |\n| x \\| y | z |\n| 1 | ends with \\|\n| 2 | 3 |');
    kept('a header whose inline code splits it into more cells than its delimiter row is no table', '| `a|b` | c |\n\n| --- | --- |');
  });

  test('cells that hold line breaks as <br> stay one row each', () => {
    kept('br', '| step | notes |\n| --- | --- |\n| 1 | line one<br>line two |\n| 2 | a<br/>b<br />c |');
  });

  test('a list, a heading, a rule or a quote right after a table, with or without a blank line', () => {
    kept('list right after', '| a | b |\n| --- | --- |\n| 1 | 2 |\n- item one\n- item two');
    kept('list after a blank line', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- item one\n\n1. first');
    kept('heading right after', '| a | b |\n| --- | --- |\n| 1 | 2 |\n## Next');
    kept('rule after a blank line', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n---\n\ntext');
    kept('quote after a blank line', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n> a quote | with a pipe');
  });

  test('two tables in a row stay two: adjacent, after a blank line, and of different widths', () => {
    kept('adjacent', '| a | b |\n| --- | --- |\n| 1 | 2 |\n| c | d | e |\n| --- | --- | --- |\n| 3 | 4 | 5 |');
    kept('after a blank line', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| c | d |\n| :-- | --: |\n| 3 | 4 |');
    kept('of different widths', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| c | d | e |\n| --- | --- | --- |\n| 3 | 4 | 5 |');
  });

  test('a pipe-led line after a table and a blank line that is no row of it keeps its blank line', () => {
    kept('a formula', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n|x| is the absolute value of x.');
    kept('a one-cell note under a two-cell table', '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| Note: prices without VAT |');
    kept('a table and a blockquote and a table in a list', '> | a | b |\n>\n> | --- | --- |\n\n- item\n  | a | b |\n  | --- | --- |\n  | 1 | 2 |');
  });

  test('property: whole tables among other blocks come back unchanged, and mending is idempotent', () => {
    // A fixed seed, so a failure is the same on every run.
    let seed = 1659;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    const words = ['alpha', 'Etap 2', '`a\\|b`', '**bold**', 'x<br>y', 'café', 'a \\| b', '', 'a - b', '1.5', 'do piątku'] as const;
    const table = (broken: boolean) => {
      const width = 1 + Math.floor(random() * 4);
      const row = () => `| ${Array.from({ length: width }, () => pick(words)).join(' | ')} |`;
      const gap = () => (broken ? pick(['\n', '\n\n', '\n\n\n']) : '\n');
      const rows = [row(), `| ${Array.from({ length: width }, () => pick(['---', ':---', '---:', ':-:'])).join(' | ')} |`,
        ...Array.from({ length: Math.floor(random() * 4) }, row)];
      return rows.join(gap() as string);
    };
    const block = (broken: boolean) => pick([
      () => table(broken), () => table(false), () => `- ${pick(words)}\n- ${pick(words)}`, () => '```\n| a |\n\n| --- |\n```', () => `## Heading ${pick(words)}`,
      () => `A paragraph with ${pick(words)}`, () => '1. one\n2. two', () => '> a quote | with a pipe',
    ])();
    for (let index = 0; index < 2000; index++) {
      const whole = Array.from({ length: 1 + Math.floor(random() * 6) }, () => block(false)).join(pick(['\n\n', '\n\n\n']));
      assert.equal(tablesWhole(whole), whole, whole);
      const broken = Array.from({ length: 1 + Math.floor(random() * 6) }, () => block(true)).join(pick(['\n\n', '\n\n\n']));
      assert.equal(tablesWhole(tablesWhole(broken)), tablesWhole(broken), broken);
    }
  });
});
