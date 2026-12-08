import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { docFileIds, docFileMarkdown, looksLikePicture } from '@flux/contracts';
import { ownLine } from '../../apps/web/src/editing/fileLine.js';
import { crc32, zip } from '../../apps/web/src/docs/zip.js';
import { markdownDocument, plainOf } from '../../apps/web/src/docs/markdownDocument.js';

// The pure parts of a Wiki page's pictures and files (C-85, #1711), without a browser: the Markdown forms, where a reference goes in the text,
// and the page's .zip. The browser suite (test_wiki_files.py) drives the same code by paste, drop and the keyboard.

const id = '0b6d6f0e-5c1a-4c3e-9f1e-2a7b8c9d0e1f';

describe('the Markdown of a page\'s file', () => {
  test('a picture with its caption, a picture without one, and a file by its name; brackets in a label are escaped', () => {
    assert.equal(docFileMarkdown({ id, name: 'shelf.png' }, true, 'The front shelf, ready at 10:00'), `![The front shelf, ready at 10:00](flux:file/${id})`);
    assert.equal(docFileMarkdown({ id, name: 'shelf.png' }, true), `![](flux:file/${id})`);
    assert.equal(docFileMarkdown({ id, name: 'Alarm panel [v2].pdf' }, false), `[Alarm panel \\[v2\\].pdf](flux:file/${id})`);
    assert.deepEqual([looksLikePicture('a.JPG'), looksLikePicture('a.webp'), looksLikePicture('a.svg'), looksLikePicture('a.pdf')], [true, true, false, false]);
  });

  test('the ids a text refers to, each once, lowercase, and only well-formed references', () => {
    const other = 'AAAAAAAA-1111-4222-8333-444444444444';
    const text = `![a](flux:file/${id})\n[b](flux:file/${id}) and [c]( flux:file/${other} )\n[d](flux:file/not-an-id) [e](flux:doc/${id})`;
    assert.deepEqual(docFileIds(text), [id, other.toLowerCase()]);
  });
});

describe('where a reference goes: on a line of its own', () => {
  // The editor's text as ownLine reads it: its lines by number and by position.
  const textOf = (text: string) => {
    const lines = text.split('\n');
    const starts = lines.reduce<number[]>((all, line, index) => [...all, index ? all[index - 1]! + lines[index - 1]!.length + 1 : 0], []);
    const line = (number: number) => ({ number, from: starts[number - 1]!, to: starts[number - 1]! + lines[number - 1]!.length, text: lines[number - 1]! });
    return { length: text.length, lines: lines.length, line, lineAt: (position: number) => line(starts.filter((start) => start <= position).length) };
  };
  const at = (text: string, position: number) => {
    const change = ownLine(textOf(text) as unknown as Parameters<typeof ownLine>[0], position, 'REF');
    return `${text.slice(0, change.from)}${change.insert}${text.slice(change.from)}`;
  };
  test('after the line the caret is on, before a line when at its start, and in an empty line', () => {
    assert.equal(at('One.\n\nTwo.', 2), 'One.\n\nREF\n\nTwo.');
    assert.equal(at('One.\nTwo.', 4), 'One.\n\nREF\n\nTwo.');
    assert.equal(at('One.\nTwo.', 5), 'One.\n\nREF\n\nTwo.');
    assert.equal(at('One.\nTwo.', 2), 'One.\n\nREF\n\nTwo.');
    assert.equal(at('One.\n\nTwo.\n', 11), 'One.\n\nTwo.\n\nREF');
    assert.equal(at('', 0), 'REF');
    assert.equal(at('One.', 4), 'One.\n\nREF');
  });
});

describe('the page\'s .zip', () => {
  test('CRC-32 of the standard check value', () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  });

  test('a stored archive with UTF-8 names that another implementation reads back byte for byte, its checksums right', async () => {
    const page = new TextEncoder().encode('# Półka\n\n![Shelf](files/shelf.png)\n');
    const picture = Uint8Array.from({ length: 2048 }, (_, index) => (index * 7) % 256);
    const archive = Buffer.from(await zip([{ name: 'półka.md', bytes: page }, { name: 'files/shelf.png', bytes: picture }], new Date(2026, 11, 8, 10, 30)).arrayBuffer());
    assert.equal(archive.readUInt32LE(0), 0x04034b50);
    assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
    assert.equal(archive.readUInt16LE(archive.length - 22 + 10), 2, 'two entries');
    const dir = mkdtempSync(join(tmpdir(), 'page-zip-'));
    try {
      writeFileSync(join(dir, 'page.zip'), archive);
      // Python's zipfile: testzip() reads every entry and checks its CRC-32.
      const read = JSON.parse(execFileSync('python3', ['-I', '-c', 'import base64, json, sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\n'
        + 'print(json.dumps({"bad": z.testzip(), "entries": {i.filename: [i.compress_type, base64.b64encode(z.read(i)).decode()] for i in z.infolist()}}))',
      join(dir, 'page.zip')], { encoding: 'utf8' })) as { bad: string | null; entries: Record<string, [number, string]> };
      assert.equal(read.bad, null, 'every checksum is right');
      assert.deepEqual(Object.keys(read.entries), ['półka.md', 'files/shelf.png'], 'UTF-8 names');
      assert.deepEqual(read.entries['files/shelf.png'], [0, Buffer.from(picture).toString('base64')], 'stored, byte for byte');
      assert.deepEqual(read.entries['półka.md'], [0, Buffer.from(page).toString('base64')]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the readers draw a page\'s pictures and files from its Markdown (the one renderer, C-85)', () => {
  test('a picture, a link and a card are file nodes of a Wiki page, with their caption or name; any other text reads them as words', () => {
    const text = `Open at 7:00.\n\n![The oven door, closed](flux:file/${id})\n\n[Alarm panel manual.pdf](flux:file/${id})\n\nSee [the manual](flux:file/${id}) first.`;
    const blocks = markdownDocument(text, { wiki: true });
    const files = blocks.flatMap((block) => (block.tag === 'p' ? block.children : [])).flatMap((node) => (typeof node !== 'string' && node.tag === 'file' ? [node] : []));
    assert.deepEqual(files.map((node) => [node.id, node.picture, plainOf(node.children)]),
      [[id, true, 'The oven door, closed'], [id, false, 'Alarm panel manual.pdf'], [id, false, 'the manual']]);
    // A task's description or a Markdown file is no page: its `flux:file` link is words, never a file (no access is given by a reference).
    const plain = markdownDocument(text);
    assert.equal(plain.flatMap((block) => (block.tag === 'p' ? block.children : [])).some((node) => typeof node !== 'string' && node.tag === 'file'), false);
  });
});
