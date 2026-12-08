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
