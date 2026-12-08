import { docFileIds } from '@flux/contracts';
import { readFileBytes } from '../api/files';
import { readPageFiles } from './api';
import { pageFileName, pageMarkdown } from './markdown-file';
import { zip } from './zip';

// ⋯ › Export › This page (C-85, #1711): a page without pictures or files is one `.md`, as before; a page with them is a `.zip` holding the
// page's `.md`, each `flux:file/<id>` written as `files/<name>`, and the `files/` folder with their bytes (names made unique). A reference that
// is not a file of the space stays as it is. Made in the browser from what the reader may read now.

export interface PageDownload { blob: Blob; fileName: string }

/** Whether the page's text refers to any picture or file. */
export const hasPageFiles = (body: string) => docFileIds(body).length > 0;

export async function exportPage(docId: string, shown: { title: string; body: string; url?: string | null; version?: number }): Promise<PageDownload> {
  const fileName = pageFileName(shown.title, shown.version);
  const ids = docFileIds(shown.body);
  if (!ids.length) return { blob: new Blob([pageMarkdown(shown.title, shown.body, shown.url)], { type: 'text/markdown;charset=utf-8' }), fileName };
  const files = await readPageFiles(docId, ids);
  const used = new Set<string>();
  const entries: { name: string; bytes: Uint8Array }[] = [];
  const paths = new Map<string, string>();
  for (const file of files) {
    const bytes = await readFileBytes(file.id);
    if (!bytes) continue;
    const name = uniqueName(file.name, used);
    entries.push({ name: `files/${name}`, bytes });
    paths.set(file.id, `files/${name}`);
  }
  const body = shown.body.replace(/\]\(\s*flux:file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)/gi, (whole, id: string) => {
    const path = paths.get(id.toLowerCase());
    return path ? `](${linkPath(path)})` : whole;
  });
  const markdown = new TextEncoder().encode(pageMarkdown(shown.title, body, shown.url));
  return { blob: zip([{ name: fileName, bytes: markdown }, ...entries]), fileName: fileName.replace(/\.md$/, '.zip') };
}

/** A Markdown link destination for a path in the archive: spaces and brackets written as %XX, so every reader finds the file. */
const linkPath = (path: string) => encodeURI(path).replace(/\(/g, '%28').replace(/\)/g, '%29');

/** "photo.png", "photo (2).png", …: each file once in `files/`, whatever names the page's files share. */
function uniqueName(raw: string, used: Set<string>) {
  const clean = raw.replace(/[\\/:*?"<>|\p{Cc}]+/gu, '-').replace(/^\.+/, '').trim() || 'file';
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean, extension = dot > 0 ? clean.slice(dot) : '';
  let name = clean;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${extension}`;
  used.add(name.toLowerCase());
  return name;
}
