import { DOC_LIMITS } from '@flux/contracts';

// Markdown files in and out of the wiki (#136, UI116-4). A downloaded page is its title as a
// level-1 heading followed by the Markdown text exactly as saved; importing that file gives the
// same title and text back. Nothing here talks to the server.

/** A page holds DOC_LIMITS.body characters; UTF-8 needs at most 4 bytes for each. */
export const IMPORT_MAX_BYTES = DOC_LIMITS.body * 4;

const MARKDOWN_NAME = /\.(md|markdown)$/i;

/**
 * Why a file cannot become a page, as a code and its numbers: this module stays free of the interface's words (node tests read it), so the
 * Wiki says it in the person's language where the refusal is drawn. `name` is the file's own, empty when it has none.
 */
export type ImportProblem =
  | { code: 'notMarkdown' | 'empty' | 'notText'; name: string }
  | { code: 'tooLarge'; name: string; bytes: number }
  | { code: 'tooLong'; name: string; characters: number };

export type ImportedPage = { ok: true; title: string; body: string } | { ok: false; problem: ImportProblem };

/** The file name without its Markdown extension, as words: "bench-notes.md" → "Bench notes". */
function titleFromName(name: string) {
  const words = name.replace(MARKDOWN_NAME, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words[0]!.toLocaleUpperCase() + words.slice(1) : '';
}

/** A leading `# Title` line becomes the page title; otherwise the file name does. */
export function splitTitle(text: string, fileName: string): { title: string; body: string } {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const heading = first >= 0 ? /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(lines[first]!) : null;
  if (heading) {
    const rest = lines.slice(first + 1);
    while (rest.length && rest[0]!.trim() === '') rest.shift();
    return { title: heading[1]!.trim(), body: rest.join('\n') };
  }
  return { title: titleFromName(fileName), body: text };
}

/** Shortens to the server's limit, counted as it counts (UTF-16 units), never splitting a character. */
function clip(value: string, limit: number) {
  if (value.length <= limit) return value;
  let out = '';
  for (const char of value) {
    if (out.length + char.length > limit) break;
    out += char;
  }
  return out.trimEnd();
}

/**
 * Reads a chosen file as a new page, or says plainly why it cannot become one: only .md or
 * .markdown text in UTF-8, not empty, and within the page length the server accepts.
 */
export async function readMarkdownFile(file: File): Promise<ImportedPage> {
  const name = file.name;
  const textType = !file.type || file.type.startsWith('text/') || file.type === 'application/octet-stream';
  if (!MARKDOWN_NAME.test(file.name) || !textType) return { ok: false, problem: { code: 'notMarkdown', name } };
  if (!file.size) return { ok: false, problem: { code: 'empty', name } };
  if (file.size > IMPORT_MAX_BYTES) {
    return { ok: false, problem: { code: 'tooLarge', name, bytes: file.size } };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    return { ok: false, problem: { code: 'notText', name } };
  }
  if (text.includes('\u0000')) return { ok: false, problem: { code: 'notText', name } };
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const { title, body } = splitTitle(text, file.name);
  if (body.length > DOC_LIMITS.body) {
    return { ok: false, problem: { code: 'tooLong', name, characters: body.length } };
  }
  return { ok: true, title: clip(title, DOC_LIMITS.title) || 'Imported page', body }; // i18n-skip: stored in the page
}

/** The page as one Markdown file: `# Title`, a blank line, then the saved text. */
export function pageMarkdown(title: string, body: string, url: string | null = null) {
  // A former saved source's link (#1508) closes the file, as it closes the page and its file in a space's export.
  const text = [body.trimEnd(), url ? `<${url}>` : ''].filter(Boolean).join('\n\n');
  return text ? `# ${title}\n\n${text}\n` : `# ${title}\n`;
}

/** A file name from a title, keeping letters of every script: "Jak działa lampka" → "jak-działa-lampka.md". */
export function pageFileName(title: string, version?: number) {
  const slug = clip(title.toLocaleLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, ''), 80).replace(/-+$/, '');
  return `${slug || 'page'}${version ? `-v${version}` : ''}.md`; // i18n-skip: an exported file name
}

/** Hands the browser a file to save, without a server round trip. */
export function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
