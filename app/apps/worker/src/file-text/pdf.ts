import { cleanText } from './clean.js';
import { encodePng, greyIfGrey, scaleDown, toGrey, toPixels, type DecodedPicture } from './png.js';
import type { Extracted, PagePicture } from './text.js';

/**
 * The text layer of a PDF (C-63, #1382), read by PDF.js 6.5.438's legacy build (the version the preview uses, #1349) in this process: no
 * worker (the fake worker runs in this thread), no `eval`, no fonts loaded, no images decoded, no network. A scan has no text layer and
 * is `empty`; a password-protected file is `encrypted`; anything PDF.js cannot parse is `unreadable`. At most `pages` pages are read, and
 * reading stops when `chars` characters are found; the parent kills this process at its time and memory limits.
 */
export interface PdfLimits { pages: number; chars: number; pictures?: PictureLimits }
/**
 * The pictures of one batch of a PDF without text (C-69, #1658): its pages `from` to `pages`, at most `totalBytes` of them. A batch after the
 * first (`from` above 1) is of a PDF the worker already read without text: its text is not read again.
 */
export interface PictureLimits { from?: number; pages: number; side: number; pixels: number; pictureBytes: number; totalBytes: number; untilMs: number;
  /** With OCR on (C-70): each page is also given grey, at most this many px on its long side, for OCR alone (never stored). */
  ocrSide?: number;
  /** The most one such page's PNG may be (C-70). */
  ocrPageBytes?: number }

interface TextItem { str?: string; hasEOL?: boolean }
interface PdfPage {
  getTextContent(options?: Record<string, unknown>): Promise<{ items: TextItem[] }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  objs: { get(id: string, callback: (value: unknown) => void): void };
  cleanup(): void;
}
interface PdfDocument { numPages: number; getPage(number: number): Promise<PdfPage> }
interface PdfTask { promise: Promise<PdfDocument>; destroy(): Promise<void> }
interface PdfJs { getDocument(options: Record<string, unknown>): PdfTask; OPS: Record<string, number> }

export async function extractPdf(bytes: Uint8Array, limits: PdfLimits, pdfjsDirectory: string): Promise<Extracted> {
  if (new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).indexOf('%PDF-') < 0) return { ok: false, reason: 'unreadable' };
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as PdfJs;
  // A later batch of a PDF read without text (#1658): only the pictures of its pages.
  if (limits.pictures && (limits.pictures.from ?? 1) > 1) return noText(await pagePictures(pdfjs, bytes, limits.pictures, pdfjsDirectory).catch(() => null));
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false,
    disableAutoFetch: true, disableStream: true, stopAtErrors: false, maxImageSize: 1, verbosity: 0,
    cMapUrl: `${pdfjsDirectory}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${pdfjsDirectory}/standard_fonts/`,
  });
  let document: PdfDocument;
  try { document = await task.promise; }
  catch (error) {
    const name = (error as { name?: string }).name ?? '';
    return { ok: false, reason: name === 'PasswordException' ? 'encrypted' : 'unreadable' };
  }
  const segments: { text: string; page: number }[] = [];
  let found = 0;
  const last = Math.min(document.numPages, limits.pages);
  for (let number = 1; number <= last && found < limits.chars; number++) {
    let page: PdfPage;
    try { page = await document.getPage(number); } catch { continue; }
    try {
      const { items } = await page.getTextContent({ includeMarkedContent: false });
      const lines: string[] = [];
      for (const item of items) {
        if (typeof item.str !== 'string') continue;
        lines.push(item.str);
        if (item.hasEOL) lines.push('\n');
      }
      const text = cleanText(lines.join(''));
      if (text) { segments.push({ text, page: number }); found += text.length; }
    } catch { /* one unreadable page does not hide the others */ }
    page.cleanup();
  }
  const pages = document.numPages;
  await task.destroy().catch(() => undefined);
  if (segments.length) return { ok: true, segments, pages };
  // No text layer (C-69, #1557): a scan, an exported map, slides saved as pictures. A model that sees pictures is given its pages instead.
  return noText(limits.pictures ? await pagePictures(pdfjs, bytes, limits.pictures, pdfjsDirectory).catch(() => null) : null, pages);
}

/** A PDF without text: its pages' pictures of this batch, how many pages it has, the last page this batch read and whether its bytes ended it (#1658). */
function noText(read: { pictures: PagePicture[]; pages: number; reached: number; full: boolean } | null, pages?: number): Extracted {
  if (!read) return { ok: false, reason: 'empty', ...(pages ? { pages } : {}) };
  return { ok: false, reason: 'empty', pages: read.pages, reached: read.reached, ...(read.full ? { full: true } : {}), ...(read.pictures.length ? { pictures: read.pictures } : {}) };
}

/**
 * The pictures of a PDF without text (C-69): of each page of this batch, the largest picture drawn on it (a scan or an export is one picture
 * a page), decoded by PDF.js in this sandboxed process (only now: the text read decodes none), scaled down and written as a PNG. A page with
 * no picture, or one too large to decode, has none. `reached` is the last page read (#1658); a picture that does not fit in `totalBytes` ends
 * the batch before its page (`full`).
 */
async function pagePictures(pdfjs: PdfJs, bytes: Uint8Array, limits: PictureLimits, pdfjsDirectory: string): Promise<{ pictures: PagePicture[]; pages: number; reached: number; full: boolean }> {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false,
    disableAutoFetch: true, disableStream: true, stopAtErrors: false, maxImageSize: limits.pixels, isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false, verbosity: 0, cMapUrl: `${pdfjsDirectory}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${pdfjsDirectory}/standard_fonts/`,
    wasmUrl: `${pdfjsDirectory}/wasm/`,
  });
  const pictures: PagePicture[] = [];
  const from = limits.from ?? 1;
  let reached = from - 1;
  let full = false;
  try {
    const document = await task.promise;
    const painted = new Set([pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintImageXObjectRepeat, pdfjs.OPS.paintInlineImageXObject]);
    let total = 0;
    let ocrTotal = 0;
    for (let number = from; number <= Math.min(document.numPages, limits.pages); number++) {
      // The pages made so far are kept rather than lost to the parent's time bound (`performance.now()` counts from this process's start).
      if (performance.now() > limits.untilMs) break;
      reached = number;
      let page: PdfPage;
      try { page = await document.getPage(number); } catch { continue; }
      try {
        const { fnArray, argsArray } = await page.getOperatorList();
        let largest: DecodedPicture | null = null;
        for (let index = 0; index < fnArray.length; index++) {
          if (!painted.has(fnArray[index]!)) continue;
          const reference = argsArray[index]?.[0];
          const decoded = (typeof reference === 'string' ? await objectOf(page, reference) : reference) as DecodedPicture | null;
          if (decoded?.data && decoded.width * decoded.height > (largest ? largest.width * largest.height : 0)) largest = decoded;
        }
        const pixels = largest ? toPixels(largest) : null;
        if (pixels) {
          const png = encodePng(scaleDown(greyIfGrey(pixels), limits.side));
          // The page OCR reads: bounded like a stored picture, a page over it is simply not read by OCR.
          const grey = png.length <= limits.pictureBytes && limits.ocrSide ? encodePng(scaleDown(toGrey(pixels), limits.ocrSide)) : null;
          const ocr = grey && grey.length <= (limits.ocrPageBytes ?? 0) ? grey : null;
          // A picture that does not fit in what is left of the batch's bytes ends the batch, and the next begins with its page (#1658).
          if (png.length <= limits.pictureBytes && (total + png.length > limits.totalBytes || ocrTotal + (ocr?.length ?? 0) > limits.totalBytes)) full = true;
          else if (png.length <= limits.pictureBytes) {
            total += png.length;
            ocrTotal += ocr?.length ?? 0;
            pictures.push({ page: number, width: png.readUInt32BE(16), height: png.readUInt32BE(20), png: png.toString('base64'), ...(ocr ? { ocr: ocr.toString('base64') } : {}) });
          }
        }
      } catch { /* one page that cannot be drawn does not hide the others */ }
      page.cleanup();
      if (full) { reached = number - 1; break; }
    }
    return { pictures, pages: document.numPages, reached, full };
  } finally { await task.destroy().catch(() => undefined); }
}

/** A decoded picture of the page, or null when PDF.js has none under that name in time. */
function objectOf(page: PdfPage, id: string): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5_000);
    try { page.objs.get(id, (value) => { clearTimeout(timer); resolve(value); }); } catch { clearTimeout(timer); resolve(null); }
  });
}
