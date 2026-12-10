import { FILE_LIMITS } from '@flux/contracts';
import { currentLanguage, formatNumber, loadArea, t } from '../i18n';

// Its words are read by other places' file rows (the Wiki's file cards), which have no component of the composer's to load them.
void loadArea(currentLanguage(), 'composer');
/**
 * What a file is, from its name alone (#348): the page icon's pictogram and mono label, and the word
 * in "type · size". Only a display hint: a photo is shown as one only after its bytes are checked.
 */
export type FileKind = 'pdf' | 'table' | 'sheet' | 'document' | 'markdown' | 'code' | 'archive' | 'audio' | 'video' | 'image' | 'other';

const BY_EXTENSION: Record<string, FileKind> = {
  pdf: 'pdf', csv: 'table', tsv: 'table', xlsx: 'sheet', xls: 'sheet', ods: 'sheet', numbers: 'sheet',
  docx: 'document', doc: 'document', odt: 'document', rtf: 'document', txt: 'document', pages: 'document',
  md: 'markdown', markdown: 'markdown',
  py: 'code', ts: 'code', tsx: 'code', js: 'code', jsx: 'code', json: 'code', go: 'code', rs: 'code', rb: 'code', java: 'code',
  kt: 'code', swift: 'code', c: 'code', h: 'code', cpp: 'code', cs: 'code', php: 'code', sh: 'code', sql: 'code', yaml: 'code',
  yml: 'code', toml: 'code', html: 'code', css: 'code', xml: 'code', ino: 'code',
  zip: 'archive', gz: 'archive', tgz: 'archive', tar: 'archive', '7z': 'archive', rar: 'archive',
  m4a: 'audio', mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', aac: 'audio', flac: 'audio', weba: 'audio',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video', m4v: 'video',
  jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', webp: 'image', heic: 'image', avif: 'image', svg: 'image', bmp: 'image', tif: 'image', tiff: 'image',
};

const WORD: Record<FileKind, string> = {
  pdf: 'composer.kind.pdf', table: 'composer.kind.table', sheet: 'composer.kind.sheet', document: 'composer.kind.document', markdown: 'composer.kind.markdown', code: 'composer.kind.code',
  archive: 'composer.kind.archive', audio: 'composer.kind.audio', video: 'composer.kind.video', image: 'composer.kind.image', other: 'composer.kind.other',
};

/** Images the viewer may show: their bytes are checked with `drawablePictureType`, never trusted by name. SVG is never one. */
const PHOTO = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);

export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
};
export const fileKind = (name: string): FileKind => BY_EXTENSION[extensionOf(name)] ?? 'other';
export const fileWord = (kind: FileKind) => t(WORD[kind]);
/** The mono label under the fold: the extension for most kinds, FILE when there is none to show. */
export function fileLabel(name: string): string {
  const ext = extensionOf(name);
  const kind = fileKind(name);
  if (kind === 'other' || !ext || ext.length > 4) return 'FILE';
  return ext === 'jpeg' ? 'JPG' : ext.toUpperCase();
}
/** A size as file rows and viewers show it, in the units people read: 512 B, 4.1 KB, 2.4 MB. */
const ONE_DECIMAL = { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false };
export const fileSize = (size: number) => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${formatNumber(size / 1024, ONE_DECIMAL)} KB` : `${formatNumber(size / (1024 * 1024), ONE_DECIMAL)} MB`;

/**
 * How a file is previewed in the viewer (C-60, #1252), by its name; null for a file that only downloads. HTML and PDF are framed from
 * the sandboxed preview route; Markdown is drawn as a document, as the Wiki page reads (#1663); text, source (an SVG too: as its text), JSON and
 * CSV/TSV are drawn as text. Nothing is ever drawn as
 * HTML on Flux's page.
 */
export type PreviewFormat = 'html' | 'pdf' | 'text' | 'markdown' | 'json' | 'csv' | 'tsv' | 'video';
const SOURCE = ['txt', 'log', 'py', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'go', 'rs', 'rb', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'sql', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'css', 'scss', 'xml', 'ino', 'lua', 'r', 'pl', 'diff', 'patch', 'svg'];
const PREVIEW: Record<string, PreviewFormat> = { html: 'html', htm: 'html', pdf: 'pdf', md: 'markdown', markdown: 'markdown', json: 'json', csv: 'csv', tsv: 'tsv',
  ...Object.fromEntries(SOURCE.map((extension) => [extension, 'text' as const])) };
/**
 * By name. A video is never one by its name: the server says it is (`MessageFile.video`, C-61), after reading its bytes. With `size`, a file drawn
 * as text or as a page (everything but a PDF) previews up to `FILE_LIMITS.wholeBytes` and a larger one only downloads (#1549); a PDF is drawn by
 * pages at any size.
 */
export const previewFormat = (name: string, size = 0): PreviewFormat | null => {
  const format = PREVIEW[extensionOf(name)] ?? null;
  return format && format !== 'pdf' && size > FILE_LIMITS.wholeBytes ? null : format;
};

/** Named like a photo (a hint only; the bytes decide). */
export const looksLikePhoto = (name: string) => PHOTO.has(extensionOf(name));

/** A playing time as the voice note shows it: 0:42, or 1:05:09 from an hour on. */
export function playTime(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const rest = String(seconds % 60).padStart(2, '0');
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${rest}` : `${Math.floor(seconds / 60)}:${rest}`;
}

/** The "detail" of "type · detail · size" (#469): pages, data rows or playing time, as the server read them from the bytes; empty when it did not. */
export function detailLine(detail: { pages?: number; rows?: number; durationMs?: number; noText?: true } | undefined): string {
  if (!detail) return '';
  // A PDF Flux found no text in (C-69, #1557): the row says so, so nobody expects search or an agent to read its words.
  if (detail.pages !== undefined) return t('composer.detail.pages', { count: detail.pages, noText: detail.noText ? 'yes' : 'no' });
  if (detail.noText) return t('composer.detail.noText');
  if (detail.rows !== undefined) return t('composer.detail.rows', { count: detail.rows });
  if (detail.durationMs !== undefined) return playTime(detail.durationMs);
  return '';
}
