import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Styles that an earlier screen draws arrive with the code that draws them, not with a lazy chunk that comes later (#1690, from the #1740
// review): a class drawn by a module of the first screen, or by a surface that opens over any place, whose rule is only in a view's own
// stylesheet is unstyled until that view's chunk has loaded, and the layout moves when it does. Each row names the code, the sheet it imports
// and the classes that sheet must define; the view's own sheet must not define them again. Source-level, so it needs no build.
const web = join(process.cwd(), 'apps/web');
const read = (path: string) => readFileSync(join(web, path), 'utf8');
// A rule of its own for the class: it starts a rule, alone or first in a list (`.thread .x { }` is a rule for something else).
const defines = (css: string, name: string) => new RegExp(`^\\.${name}\\s*[{,]`, 'm').test(css);

const ROWS: { code: string; sheet: string; classes: string[]; notIn: string[] }[] = [
  { code: 'src/work/WorkPagination.tsx', sheet: 'src/work/work-pagination.css', classes: ['ws-pages', 'ws-pages__range', 'ws-pages__actions'], notIn: ['src/work/work.css'] },
  { code: 'src/app/messageParts.tsx', sheet: 'src/app/message-time.css', classes: ['message-body--removed', 'message-edited', 'project-convo__via', 'message-time'], notIn: ['src/app/one-conversation.css', 'src/app/project-conversation.css'] },
  { code: 'src/app/AppLayout.tsx', sheet: 'src/app/pending-view.css', classes: ['thread', 'thread__pane', 'thread__opening'], notIn: ['src/app/one-conversation.css'] },
];

describe('styles an earlier screen draws come with the code that draws them', () => {
  for (const row of ROWS) {
    test(`${row.code} imports ${row.sheet}, which defines ${row.classes.join(', ')}`, () => {
      const file = row.sheet.split('/').pop()!;
      assert.ok(new RegExp(`import '[^']*${file.replace('.', '\\.')}';`).test(read(row.code)), `${row.code} imports ${file}`);
      const css = read(row.sheet);
      for (const name of row.classes) {
        assert.ok(defines(css, name), `${file} defines .${name}`);
        for (const other of row.notIn) assert.equal(defines(read(other), name), false, `${other} no longer defines .${name} (it is in ${file})`);
      }
    });
  }
});
