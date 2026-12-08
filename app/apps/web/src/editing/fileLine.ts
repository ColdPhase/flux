import type { Text } from '@codemirror/state';

// Where a new reference to a Wiki page's file goes in its text (C-85, #1711). Pure, so it is tested without a browser (wiki-files.test.ts).

/**
 * Where a file's reference goes: on a line of its own at `at`, with an empty line on either side of it. An empty line takes it; at the start of a
 * line of text it goes before that line; anywhere else after the line the caret is on. Answers the change and where the reference ends.
 */
export function ownLine(doc: Text, at: number, markdown: string): { from: number; insert: string; end: number } {
  const line = doc.lineAt(Math.max(0, Math.min(at, doc.length)));
  const before = line.number > 1 ? doc.line(line.number - 1) : null;
  const after = line.number < doc.lines ? doc.line(line.number + 1) : null;
  if (!line.text.trim()) {
    const lead = before && before.text.trim() ? '\n' : '';
    const tail = after && after.text.trim() ? '\n' : '';
    return { from: line.from, insert: `${lead}${markdown}${tail}`, end: line.from + lead.length + markdown.length };
  }
  if (at <= line.from + (line.text.length - line.text.trimStart().length)) {
    const lead = before && before.text.trim() ? '\n' : '';
    return { from: line.from, insert: `${lead}${markdown}\n\n`, end: line.from + lead.length + markdown.length };
  }
  const tail = after && after.text.trim() ? '\n' : '';
  return { from: line.to, insert: `\n\n${markdown}${tail}`, end: line.to + 2 + markdown.length };
}
