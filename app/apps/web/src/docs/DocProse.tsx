import { useCallback, useLayoutEffect, useState, type MouseEventHandler } from 'react';
import type { MessageFile } from '@flux/contracts';
import { ProseFiles } from './WikiFiles';

/** Wrap actual table nodes; attribute text in the sanitized HTML is never rewritten. */
function tableRegions(root: HTMLDivElement) {
  for (const table of root.querySelectorAll('table')) {
    if (table.parentElement?.dataset.docTableRegion === 'true') continue;
    const region = root.ownerDocument.createElement('div');
    region.className = 'doc-table';
    region.dataset.docTableRegion = 'true';
    region.setAttribute('role', 'region');
    region.setAttribute('aria-label', 'Table');
    region.tabIndex = 0;
    table.before(region);
    region.append(table);
  }
}

/**
 * Both reading and editor preview receive only the server's sanitized HTML. `files` are the page's pictures and files the version resolved
 * (C-85): the server's placeholders are drawn with them, and any other reference as “Not available”.
 */
export function DocProse({ html, files, onReady, onClick }: {
  html: string;
  files: readonly MessageFile[];
  onReady?: (element: HTMLDivElement | null) => void;
  onClick?: MouseEventHandler<HTMLDivElement>;
}) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => { setElement(node); onReady?.(node); }, [onReady]);
  useLayoutEffect(() => { if (element) tableRegions(element); }, [element, html]);
  return <>
    <div className="doc-prose" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
    {html.includes('doc-file') ? <ProseFiles root={element} html={html} files={files} /> : null}
  </>;
}
