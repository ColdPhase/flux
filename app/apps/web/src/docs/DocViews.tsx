import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DocMention, MessageFile } from '@flux/contracts';
import { Link, redirect, useLoaderData, useLocation, useNavigate, useSearchParams, type LoaderFunctionArgs, type ShouldRevalidateFunctionArgs } from 'react-router';
import type { Doc, DocVersion, DocVersionSummary, LiveDocBootstrap } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, useT, type T } from '../i18n';
import { Button, Icon } from '../ui';
import { Select, Option } from '../ui/Select';
import { useShellData } from '../app/data';
import { ReplaceWith } from '../place/redirect';
import { useRegisterLiveHere } from '../live/LiveProvider';
import { docUrl, getDoc, getLiveDoc, getVersion, listVersions } from './api';
import { authorLabel, longDate, shortDate } from './format';
import { NoPages, PageFrame, scrollPage, useReferenceClicks } from './WikiParts';
import { PageReference, useReferenceRows } from './WikiRead';
import { MarkdownDocument, type MdFile, type MdReference } from './MarkdownDocument';
import { PageFileMark } from './WikiFiles';
import { headingsOf, markdownDocument, workReferencesOf, type MdBlock } from './markdownDocument';
import { markdownDiff } from './markdownDiff';
import type { AgentOwners } from '../agents/owners';
import { useAgentOwners } from '../agents/owners';
import { useWiki } from './wiki-context';
import { editingCapability } from '../editing/capability';
import './docs.css';

// A space's Wiki (#112, #869): the page, edited where it is read; an earlier version, read as it was written; and the
// History with compare and restore. Everything here is visible to the people with access to the space.

/**
 * The page editor comes with the page: the loader has its code before the first render, so the page never changes kind
 * after it is on screen. If that code cannot load, the page is read as saved.
 */
let editorModule: typeof import('../editing/WikiEditor') | null = null;
const loadEditor = () => (editorModule ? Promise.resolve() : import('../editing/WikiEditor').then((module) => { editorModule = module; }, () => undefined));

/** A doc of another project is not found here, whatever its id. */
function inProject(doc: Doc, projectId: string | undefined) {
  if (doc.projectId.toLowerCase() !== (projectId ?? '').toLowerCase()) throw new Response('Not found', { status: 404 }); // i18n-skip: the response's status text; the error page draws the status, never this
}

/** The Wiki without a page to open: the space has none yet (otherwise the loader opens one). */
export function WikiHome() {
  return <NoPages />;
}

/** Live: the room's head read with the page (null when the room is not reachable now, and the editor connects itself). */
export type PageMode = { live: true; head: LiveDocBootstrap | null } | { live: false };
interface PageData { doc: Doc; mode: PageMode }

export async function docLoader({ params, request }: LoaderFunctionArgs): Promise<PageData> {
  const [doc, mode] = await Promise.all([
    getDoc(params.docId!, request.signal),
    // The shared room's head comes with the page, so the editor opens it without a second read.
    editingCapability().then((capability): Promise<PageMode> | PageMode => capability !== 'configured' ? { live: false }
      : getLiveDoc(params.docId!, request.signal).then((head) => ({ live: true, head }), (cause: unknown) =>
        (cause instanceof ApiError && cause.code === 'LIVE_EDITING_DISABLED' ? { live: false } : { live: true, head: null }))),
    loadEditor(),
  ]);
  inProject(doc, params.projectId);
  return { doc, mode };
}

/** The open page is its own source: only a move to another page reads it again. Opening or closing a comment (`?comment=`) is not one. */
export function docShouldRevalidate({ currentUrl, nextUrl }: ShouldRevalidateFunctionArgs) {
  const rest = (url: URL) => { const params = new URLSearchParams(url.search); params.delete('comment'); return params.toString(); };
  return currentUrl.pathname !== nextUrl.pathname || rest(currentUrl) !== rest(nextUrl);
}

/** A message citing a doc version (#36 citation) opens it in the doc reader. */
export function redirectDocMaterial(projectId: string, docId: string, version?: number) {
  return redirect(`/projects/${projectId}/docs/${docId}${version ? `/versions/${version}` : ''}`);
}

/** The page: edited where it is read (#869). */
export function DocPage() {
  const t = useT('docs');
  const { doc, mode } = useLoaderData() as PageData;
  const { project } = useWiki();
  const { me } = useShellData();
  const Editor = editorModule?.PageEditor;
  // The page is shown live (C-79): the editor says which heading is in view, so the Show this page is comes from it; the page read as saved
  // (its editor could not load) is shown at its top.
  useRegisterLiveHere({ projectId: project.id, context: { type: 'doc', id: doc.id }, label: doc.title },
    Editor ? null : { ref: { type: 'material', id: doc.id, version: doc.version, section: 0 }, label: doc.title, what: t('docs.kind.page') });
  if (!Editor) return <ReadPage doc={doc} shown={doc} notice={<p className="doc-notice" role="alert"><Icon name="alert" size={14} />{t('docs.page.editorFailed')}</p>} />;
  return <Editor key={`${me.user.id}:${doc.id}`} doc={doc} project={project} userId={me.user.id} mode={mode} />;
}

interface VersionData { doc: Doc; shown: DocVersion }

export async function docVersionLoader({ params, request }: LoaderFunctionArgs): Promise<VersionData> {
  const doc = await getDoc(params.docId!, request.signal);
  inProject(doc, params.projectId);
  const version = Number(params.version);
  const shown = Number.isInteger(version) && version >= 1 && version !== doc.version ? await getVersion(doc.id, version, request.signal) : doc;
  return { doc, shown };
}

/** An earlier version, read as it was written. Restoring it is not offered here: it lives in one place, the version's row in History (#1424, 2026-11-17). */
export function VersionPage() {
  const t = useT('docs');
  const { doc, shown } = useLoaderData() as VersionData;
  const { project } = useWiki();
  const base = docUrl(project.id, doc.id);
  useRegisterLiveHere({ projectId: project.id, context: { type: 'doc', id: doc.id }, label: doc.title },
    { ref: { type: 'material', id: doc.id, version: shown.version }, label: shown.title, what: t('docs.live.earlier', { version: shown.version }) });
  const earlier = shown.version !== doc.version;
  const location = useLocation();
  // The current version is the page itself (round 15 new P2-4: Search's Wiki result opened "/versions/4", "You are reading a saved
  // version", although version 4 was the page): it opens the page, keeping where it was followed from and the section an answer cited
  // (C-62, `#section-2`), at whose heading the page opens.
  if (!earlier) return <ReplaceWith to={`${base}${location.hash}`} state={location.state} />;
  return (
    <ReadPage doc={doc} shown={shown} notice={(
      <p className="doc-notice doc-notice--version"><Icon name="undo" size={14} /><span>{t('docs.version.reading')}</span>
        {/* The ways on are a row of their own under the sentence, at its edge (founder direction 2026-11-17 visual review). */}
        <span className="doc-notice__links"><Link to={base}>{t('docs.version.openCurrent')}</Link>
          <Link to={`${base}/history?from=${shown.version}&to=${doc.version}`}>{t('docs.version.whatChanged')}</Link></span></p>
    )} />
  );
}

/**
 * A saved version's text drawn by the one renderer (#1663, C-85), as the page reads: its references are the page's chips, read with this
 * person's access now, and its headings carry their `section-N` anchors.
 */
function VersionProse({ blocks, mentions, files, projectId, owners, onReady }: {
  blocks: MdBlock[]; mentions: readonly DocMention[]; files: readonly MessageFile[]; projectId: string; owners: AgentOwners; onReady?: (element: HTMLDivElement | null) => void;
}) {
  const refs = useMemo(() => workReferencesOf(blocks), [blocks]);
  const { rows, sources } = useReferenceRows(projectId, refs);
  const byKey = useMemo(() => new Map(mentions.map((item) => [`${item.type}:${item.id}`, item])), [mentions]);
  const reference = useCallback((ref: MdReference, key: string) => {
    const row = rows.get(`${ref.type}:${ref.id}`);
    return <PageReference key={key} reference={ref} mention={byKey.get(`${ref.type}:${ref.id}`)} row={row} source={row ? sources.get(row.id) : undefined} owners={owners} />;
  }, [rows, sources, byKey, owners]);
  // The pictures and files its version resolved (C-85); any other reference of the text is drawn as “Not available”.
  const byId = useMemo(() => new Map(files.map((file) => [file.id, file])), [files]);
  const file = useCallback((placed: MdFile, key: string) => <PageFileMark key={key} kind={placed.kind} fileId={placed.id} file={byId.get(placed.id) ?? null} label={placed.label} />, [byId]);
  return <div className="doc-prose" ref={onReady}><MarkdownDocument blocks={blocks} wiki reference={reference} file={file} /></div>;
}

/** A saved version, read only. */
function ReadPage({ doc, shown, notice }: { doc: Doc; shown: DocVersion; notice: ReactNode }) {
  const t = useT('docs');
  const meId = useShellData().me.user.id;
  const { project } = useWiki();
  const owners = useAgentOwners(project);
  const [prose, setProse] = useState<HTMLElement | null>(null);
  const blocks = useMemo(() => markdownDocument(shown.body, { wiki: true }), [shown.body]);
  const headings = useMemo(() => headingsOf(blocks).map(({ id, text, level }) => ({ id, text, level })), [blocks]);
  const onClick = useReferenceClicks();
  const landing = useRef<() => void>(() => undefined);
  useEffect(() => () => landing.current(), []);
  const missing = shown.mentions.filter((item) => !item.path).length;
  const go = useCallback((id: string) => {
    const node = prose?.querySelector<HTMLElement>(`#${id}`);
    const scroller = prose?.closest<HTMLElement>('.wiki-main');
    if (!node || !scroller) return;
    landing.current();
    landing.current = scrollPage(scroller, () => (node.isConnected ? scroller.scrollTop + node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24 : null));
    node.focus({ preventScroll: true });
  }, [prose]);
  // A section an answer cited (C-62) opens at its heading: `#section-3`, once the page's headings are drawn with their anchors.
  const { hash } = useLocation();
  useEffect(() => { if (prose && /^#section-\d{1,3}$/.test(hash)) go(hash.slice(1)); }, [prose, hash, go]);
  return (
    <PageFrame docId={doc.id} title={shown.title} headings={headings} onHeading={go}
      meta={<Rich area="docs" k="docs.version.meta" values={{ version: shown.version, date: shortDate(shown.createdAt), author: authorLabel(shown.author, meId) }}
        components={[<time dateTime={shown.createdAt} title={longDate(shown.createdAt)} />]} />}
      shown={{ title: shown.title, body: () => shown.body, version: shown.version, current: shown.version === doc.version, url: shown.url }}
      notices={notice} onBodyClick={onClick}>
      {shown.body.trim()
        ? <VersionProse blocks={blocks} mentions={shown.mentions} files={shown.files} projectId={project.id} owners={owners} onReady={setProse} />
        : <p className="doc-muted doc-empty">{t('docs.version.empty')}</p>}
      {missing ? <p className="doc-notice"><Icon name="alert" size={14} />{t('docs.version.missing', { count: missing })}</p> : null}
    </PageFrame>
  );
}

interface HistoryData { doc: Doc; versions: DocVersionSummary[]; from: DocVersion | null; to: DocVersion }

export async function docHistoryLoader({ params, request }: LoaderFunctionArgs): Promise<HistoryData> {
  const doc = await getDoc(params.docId!, request.signal);
  inProject(doc, params.projectId);
  const search = new URL(request.url).searchParams;
  const versions = await listVersions(doc.id, request.signal);
  const pick = (value: string | null, fallback: number) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= doc.version ? number : fallback;
  };
  const toNumber = pick(search.get('to'), doc.version);
  const fromNumber = pick(search.get('from'), toNumber - 1);
  const [to, from] = await Promise.all([
    toNumber === doc.version ? Promise.resolve<DocVersion>(doc) : getVersion(doc.id, toNumber, request.signal),
    fromNumber >= 1 && fromNumber !== toNumber ? getVersion(doc.id, fromNumber, request.signal) : Promise.resolve(null),
  ]);
  return { doc, versions, from, to };
}

/** "2 words added, 1 removed", "3 words removed": what the comparison marks, in words. */
const wordChanges = (t: T, { added, removed }: { added: number; removed: number }) =>
  added && removed ? t('docs.changes.wordsBoth', { added, removed }) : added ? t('docs.changes.wordsAdded', { added }) : t('docs.changes.wordsRemoved', { removed });

/** What changed between two versions, as the page reads (#511 AC-1). There is no Markdown view: history shows the rendered version only (Hubert, 2026-11-13, #1376). */
function Changes({ from, to }: { from: DocVersion | null; to: DocVersion }) {
  const t = useT('docs');
  const meId = useShellData().me.user.id;
  const { project } = useWiki();
  const owners = useAgentOwners(project);
  const onClick = useReferenceClicks();
  // Both versions read by the one renderer's parse (#1663), compared as that data. The counts are the words the comparison below marks
  // (round 15 daily P3-7: a line count read "+1 −1" over one added word and nothing struck).
  const toBlocks = useMemo(() => markdownDocument(to.body, { wiki: true }), [to.body]);
  const page = useMemo(() => markdownDiff(from ? markdownDocument(from.body, { wiki: true }) : [], toBlocks), [from, toBlocks]);
  // A reference only the older version held is still drawn as it was: its mention comes from that version.
  const mentions = useMemo(() => [...to.mentions, ...(from?.mentions ?? []).filter((item) => !to.mentions.some((own) => own.type === item.type && own.id === item.id))], [from, to.mentions]);
  const stats = page.words;
  // The first version has nothing before it to compare with (round 14 new d, daily 9: "+0 −0 · The text is the same in both versions." under a
  // lone v1, and a first version all underlined as "added"): it is shown as it was written, or says it started with no text.
  const first = !from;
  return (
    <section className="doc-changes" aria-labelledby="doc-changes-h">
      <header className="doc-changes__top">
        <h3 id="doc-changes-h">
          {from ? <>v{from.version} → v{to.version}</> : <>{t('docs.changes.first', { version: to.version })}</>}
          {first || !page.changed ? null : <span className="doc-changes__stat"> · {wordChanges(t, stats)}</span>}
        </h3>
      </header>
      {/* Each version is named by who made it, the reader as "Jonas Berg (you)" (personas-36), so the sentence says "by", not a possessive. */}
      <p className="doc-changes__why">{from
        ? t('docs.changes.whyFrom', { fromAuthor: authorLabel(from.author, meId), fromDate: longDate(from.createdAt), toAuthor: authorLabel(to.author, meId), toDate: longDate(to.createdAt), reason: to.reason })
        : t('docs.changes.whyFirst', { author: authorLabel(to.author, meId), date: longDate(to.createdAt), reason: to.reason })}</p>
      {from && from.title !== to.title ? <ul className="doc-changes__facts"><li><Rich area="docs" k="docs.changes.title" values={{ from: from.title, to: to.title }} components={[<del />, <ins />]} /></li></ul> : null}
      {first ? (to.body.trim()
        ? <section className="doc-changes__page doc-changes__page--first" aria-label={t('docs.changes.firstText')} onClick={onClick}>
          <VersionProse blocks={toBlocks} mentions={to.mentions} files={to.files} projectId={project.id} owners={owners} /></section>
        : <p className="doc-muted">{t('docs.changes.noText')}</p>)
      : page.changed ? (
        <>
          <section className="doc-changes__page" aria-label={t('docs.changes.text')} onClick={onClick}>
            <VersionProse blocks={page.blocks} mentions={mentions} files={[...(from?.files ?? []), ...to.files]} projectId={project.id} owners={owners} />
          </section>
          <p className="doc-changes__key" aria-hidden="true"><Rich area="docs" k="docs.changes.key" components={[<ins />, <del />]} /></p>
        </>
      ) : <p className="doc-muted">{t('docs.changes.same')}</p>}
    </section>
  );
}

/**
 * Restore is an action, not an address (#946 review): the page opens with the version to bring back in its navigation
 * state, which no link can carry, and the page makes it the next version.
 */
function RestoreButton({ docUrl: base, version }: { docUrl: string; version: number }) {
  const t = useT('docs');
  const navigate = useNavigate();
  // On the chosen version's row of History: a button of the system (an outline, as a row's action).
  return <Button variant="outline" size="sm" icon="undo" className="doc-version__restore" onClick={() => navigate(base, { state: { restore: version } })}>{t('docs.history.restore')}</Button>;
}

/** History (⋯ › History): every version with who made it and when, what changed between two, and Restore. */
export function DocHistory() {
  const t = useT('docs');
  const { doc, versions, from, to } = useLoaderData() as HistoryData;
  const { project } = useWiki();
  const meId = useShellData().me.user.id;
  const [, setSearch] = useSearchParams();
  const base = docUrl(project.id, doc.id);
  const compare = (next: { from?: number; to?: number }) => {
    const target = next.to ?? to.version;
    const source = next.from ?? (next.to ? target - 1 : from?.version ?? target - 1);
    setSearch(source >= 1 && source !== target ? { from: String(source), to: String(target) } : { to: String(target) });
  };
  // Restore lives in one place (founder direction, Hubert 2026-11-17, #1424): the chosen version's row, when it is not the current page.
  return (
    <div className="wiki-page wiki-page--wide doc-history">
      <div className="wiki-head">
        <Link className="ui-btn ui-btn--quiet wiki-head__back" to={base}><Icon name="chevron-left" size={14} />{t('docs.history.back')}</Link>
        <p className="wiki-head__meta">{t('docs.history.head', { count: doc.version })}</p>
      </div>
      <h2 className="wiki-title__h wiki-title--plain">{doc.title}</h2>
      <div className="doc-history__grid">
        <section className="doc-history__list" aria-labelledby="doc-versions-h">
          <h3 className="doc-group__h" id="doc-versions-h">{t('docs.history.versions')}</h3>
          <ol className="doc-versions">
            {versions.map((item) => (
              <li key={item.version}>
                <button type="button" className="doc-version" aria-current={item.version === to.version ? 'true' : undefined} onClick={() => compare({ to: item.version })}>
                  <span className="doc-version__dot" aria-hidden="true" />
                  <span className="doc-version__b">
                    <span className="doc-version__t">{item.reason}</span>
                    <span className="doc-version__s">v{item.version} · {authorLabel(item.author, meId)} · {shortDate(item.createdAt)}</span>
                  </span>
                </button>
                {/* The chosen version's row says what can be done with it, in words (round 14 daily 9: a "Read" on every row was unclear): read it
                    as it was written (the page itself for the current one), and Restore it when it is not the page. */}
                {item.version === to.version ? (
                  <span className="doc-version__acts">
                    <Link className="ui-link doc-version__open" to={item.version === doc.version ? base : `${base}/versions/${item.version}`}>{item.version === doc.version ? t('docs.page.open') : t('docs.history.read')}</Link>
                    {item.version !== doc.version ? <RestoreButton docUrl={base} version={item.version} /> : null}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
        <div className="doc-history__diff">
          {to.version > 1 ? (
            <label className="doc-compare">{t('docs.history.compare')}
              <Select value={from?.version ?? ''} onChange={(next) => compare({ from: Number(next) })}>
                {versions.filter((item) => item.version < to.version).map((item) => <Option key={item.version} value={item.version}>{t('docs.history.option', { version: item.version, date: shortDate(item.createdAt) })}</Option>)}
              </Select>
            </label>
          ) : null}
          <Changes from={from} to={to} />
        </div>
      </div>
    </div>
  );
}
