import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { INTERFACE_LANGUAGES } from '@flux/contracts';
import { hardCodedText, misuse, withoutComments } from './support/i18n-strings.js';

// The interface's message files (#1586 part 2, C-95, docs/development/i18n.md): `apps/web/src/locales/<language>/<area>.json`, English the
// source. A screen is never half-translated: every language has every area and every key, no key is orphaned, every message is valid ICU,
// a message uses the same arguments in every language and Polish plurals have all of their forms. And the areas listed in
// `i18n-converted/<area>.json` (one file per area, so parallel batches never edit the same file) hold no user-facing English written into the component.
const root = resolve(import.meta.dirname, '../..');
const web = join(root, 'apps/web/src');
const locales = join(web, 'locales');
const catalogue = (language: string, area: string) => JSON.parse(readFileSync(join(locales, language, `${area}.json`), 'utf8')) as Record<string, string>;
const areas = readdirSync(join(locales, 'en')).filter((name) => name.endsWith('.json')).map((name) => name.replace(/\.json$/, '')).sort();
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? (name === 'locales' ? [] : walk(path)) : /\.tsx?$/.test(path) ? [path] : []; });
/** Stream event kinds that look like a message key because an area has the name of their namespace. */
const EVENT_KINDS = new Set(['dm.notice.v1', 'dm.observed.v1']);
const sources = walk(web).map((path) => ({ path, name: relative(web, path), text: readFileSync(path, 'utf8') }));

/** The names of the arguments of a compiled ICU message: a part is text, `[name]`, or `[name, type, { branch: parts }]`, branches included. */
function argumentsOf(parts: unknown, found = new Set<string>()): string[] {
  for (const part of parts as unknown[]) {
    if (typeof part === 'string' || !Array.isArray(part)) continue;
    found.add(part[0] as string);
    if (part[2] && typeof part[2] === 'object') for (const branch of Object.values(part[2] as object)) if (Array.isArray(branch)) argumentsOf(branch, found);
  }
  return [...found].sort();
}

describe('the message files', () => {
  test('English has areas, and every language has the same areas', () => {
    assert.ok(areas.includes('shell') && areas.includes('account'), 'the shell and the account are converted');
    for (const language of INTERFACE_LANGUAGES) {
      assert.deepEqual(readdirSync(join(locales, language)).filter((name) => name.endsWith('.json')).map((name) => name.replace(/\.json$/, '')).sort(), areas, `${language} has exactly the areas English has`);
    }
    assert.deepEqual(readdirSync(locales).sort(), [...INTERFACE_LANGUAGES].sort(), 'every folder is a shipped language');
  });

  test('every key is named by its area, English and each language have the same keys, and every message is valid ICU with the same arguments', () => {
    for (const area of areas) {
      const english = catalogue('en', area);
      for (const key of Object.keys(english)) assert.ok(key.startsWith(`${area}.`) && /^[a-z0-9]+(\.[a-zA-Z0-9]+)+$/.test(key), `${area}: "${key}" is named <area>.<thing>.<part>`);
      for (const language of INTERFACE_LANGUAGES) {
        const messages = catalogue(language, area);
        assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), `${language}/${area} has the keys of English, no more and no fewer`);
        for (const [key, text] of Object.entries(messages)) {
          assert.equal(typeof text, 'string', `${language}/${key} is text`);
          assert.doesNotThrow(() => compileMessage(text), `${language}/${key} is valid ICU`);
          assert.deepEqual(argumentsOf(compileMessage(text)), argumentsOf(compileMessage(english[key]!)), `${language}/${key} uses the arguments of English`);
        }
      }
    }
  });

  test('every key in the code is in English, and every key in English is used', () => {
    const known = new Set(areas.flatMap((area) => Object.keys(catalogue('en', area))));
    const text = sources.map((source) => withoutComments(source.text)).join('\n');
    const used = new Set<string>();
    // A key may end in `.v1` like any other. Only the stream's event kinds do (`dm.notice.v1`: the area `dm` and an event namespace share a name), so those are listed by name
    // and every other string of the shape is checked as a key against English (and so, by the test above, against every language).
    for (const area of areas) for (const match of text.matchAll(new RegExp(`['"\`](${area}(?:\\.[a-zA-Z0-9]+)+)['"\`]`, 'g'))) if (!EVENT_KINDS.has(match[1]!)) used.add(match[1]!);
    for (const kind of EVENT_KINDS) assert.ok(text.includes(kind), `${kind} is still an event kind in the code (delete it from EVENT_KINDS)`);
    assert.deepEqual([...used].filter((key) => !known.has(key)).sort(), [], 'a key the code asks for that no English file has');
    assert.deepEqual([...known].filter((key) => !used.has(key)).sort(), [], 'a key in English that no code uses (delete it from every language)');
  });

  test('Polish counts like Polish: 1 zadanie, 2 zadania, 5 zadań, 22 zadania, 1,5 zadania, and every Polish plural has one, few, many and other', () => {
    const i18n = setupI18n({ locale: 'pl', messages: { pl: { n: compileMessage('{count, plural, one {# zadanie} few {# zadania} many {# zadań} other {# zadania}}') } } });
    const said = (count: number) => i18n._('n', { count });
    assert.deepEqual([0, 1, 2, 4, 5, 12, 22, 25, 1.5].map(said), ['0 zadań', '1 zadanie', '2 zadania', '4 zadania', '5 zadań', '12 zadań', '22 zadania', '25 zadań', '1,5 zadania']);
    for (const area of areas) {
      for (const [key, text] of Object.entries(catalogue('pl', area))) {
        for (const plural of text.matchAll(/\{(\w+), plural,/g)) {
          const from = text.indexOf(plural[0]);
          const body = text.slice(from, from + 600);
          // A plural written for Polish names every form its counts take.
          for (const form of ['one', 'few', 'many', 'other']) assert.ok(new RegExp(`\\b${form} \\{`).test(body) || /=\d \{/.test(body), `pl/${key}: the plural of ${plural[1]} has "${form}"`);
        }
      }
    }
  });
});

describe('areas that are converted hold no hard-coded English', () => {
  const listDir = join(root, 'tests/app/i18n-converted');
  const lists = readdirSync(listDir).filter((name) => name.endsWith('.json')).sort().map((name) => ({ area: name.replace(/\.json$/, ''), entries: (JSON.parse(readFileSync(join(listDir, name), 'utf8')) as { converted: string[] }).converted }));
  const converted = { converted: lists.flatMap((list) => list.entries) };

  test('each list is named for an area with message files, names things that exist, and is sorted', () => {
    for (const list of lists) {
      assert.ok(areas.includes(list.area), `tests/app/i18n-converted/${list.area}.json is named for an area that has message files (${areas.join(', ')})`);
      assert.deepEqual([...list.entries].sort(), list.entries, `${list.area}: sorted`);
    }
    for (const entry of converted.converted) assert.ok(existsSync(join(web, entry)), `${entry} exists`);
    assert.equal(new Set(converted.converted).size, converted.converted.length, 'no entry is listed twice');
  });

  test('a converted file or folder has no user-facing text written in a component (use useT and a message file, or `// i18n-skip: why` for a line that is not for people)', () => {
    const inside = sources.filter((source) => converted.converted.some((entry) => (entry.endsWith('/') ? source.name.startsWith(entry) : source.name === entry)));
    assert.ok(inside.length >= 8, `the scan covers the converted files (found ${inside.length})`);
    const found = inside.flatMap((source) => hardCodedText(source.text).map((item) => `${source.name}:${item.line} ${JSON.stringify(item.text)}`));
    assert.deepEqual(found, [], 'move these into apps/web/src/locales/en/<area>.json with their Polish, and read them with useT (docs/development/i18n.md)');
  });

  test('a converted file joins no message to other text and makes no date or number of its own (one message with arguments; i18n/format.ts)', () => {
    const inside = sources.filter((source) => converted.converted.some((entry) => (entry.endsWith('/') ? source.name.startsWith(entry) : source.name === entry)));
    const found = inside.flatMap((source) => misuse(source.text).map((item) => `${source.name}:${item.line} ${item.text}`));
    assert.deepEqual(found, [], 'see docs/development/i18n.md, "Write a message"');
  });

  test('the finder finds what it should (self-test)', () => {
    const found = (code: string) => hardCodedText(code).map((item) => item.text);
    assert.deepEqual(found('<p className="x">Nothing here yet.</p>'), ['Nothing here yet.']);
    assert.deepEqual(found('<Button aria-label="Close" title="Close it">{t(\'a.b\')}</Button>'), ['Close', 'Close it']);
    assert.deepEqual(found("const items = [{ label: 'Move up', run }];"), ['Move up']);
    assert.deepEqual(found("const text = ok ? 'Saved. People see it.' : t('a.b');"), ['Saved. People see it.']);
    assert.deepEqual(found("<p>{count} items <b>left</b></p>"), ['items', 'left']);
    assert.deepEqual(found("<p>{t('a.b')}</p> // Nothing here yet.\n/* <p>Hidden words</p> */"), []);
    assert.deepEqual(found('<p aria-label="Flux">x</p> // i18n-skip: the name\n<p>Flux again</p>'), ['Flux again']);
    assert.deepEqual(found("const ok = a > b ? 1 : 2; const k = items.map((x) => x.id);"), []);
    // What the first version missed: a template with words and a value, a tooltip attribute, a word joined to a value.
    assert.deepEqual(found('<a aria-label={n ? `Inbox, ${n} new` : t(\'a.b\')} data-tip="Inbox" />'), ['Inbox', 'Inbox, x new']);
    assert.deepEqual(found("const line = 'Due ' + date; const none = `${a}-${b}`; const url = `/projects/${id}`;"), ['Due']);
    assert.deepEqual(found("<p title={`${name}`}>{x}</p>"), []);
    const bad = (code: string) => misuse(code).map((item) => item.text.split(':')[0]);
    assert.equal(bad("const s = t('a.b') + ' ' + name;").length, 1);
    assert.equal(bad("const s = `${t('a.b')}, ${t('a.c')}`;").length, 2);
    assert.equal(bad("const s = new Intl.DateTimeFormat(undefined).format(d) + d.toLocaleDateString();").length, 2);
    assert.deepEqual(bad("const s = t('a.b', { name }); const d = formatDate(x); // t('a.b') + x\nconst k = new Intl.NumberFormat('en'); // i18n-skip: a wire format"), []);
  });
});
