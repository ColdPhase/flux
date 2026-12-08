import { Outlet, createBrowserRouter, useLocation, useMatches, useRouteError, useRouteLoaderData, type RouteObject, type ShouldRevalidateFunctionArgs } from 'react-router';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { markBooted, noteShown } from './place/memory';
import { ToastProvider, markMotionReady } from './ui';
import { UpdatePrompt } from './pwa';
import { AppLayout } from './app/AppLayout';
import { appLoader, type ShellData } from './app/data';
import { keepPagesOnRefresh, retryKeptPagesWith } from './app/keepPage';
import { PROJECT_THREAD_ROUTE, projectConversationLoader, projectThreadLoader } from './conversations/loader';
import { Booting, PlaceError, RouteCodeLoadError, RouteErrorPage } from './app/errors';
import { NotFoundView } from './app/views';
import { Home } from './app/Home';
import { AiNotForGuests } from './ai/AiNotForGuests';
import { projectShellLoader } from './project/data';
import { authPages, conversationPage, docViewsPage, mapPage, tasksPage, wikiPage } from './app/viewChunks';
import {
  forgotPasswordAction,
  forgotPasswordLoader,
  loginLoader,
  signInLoader,
  resetPasswordAction,
  setupLoader,
  signInAction,
  signOutAction,
  signOutLoader,
  signUpAction,
  joinSignUpAction,
  signUpLoader,
} from './auth/logic';

// The settings layout and its sections share one download.
let settings: Promise<typeof import('./app/SettingsHome')> | undefined;
const settingsPage = () => settings ??= import('./app/SettingsHome');

// Paths and nesting stay eager so matching needs no download. A secondary route loads its
// existing component/data functions together, without changing their authority or revalidation.
// Its failure is contained inside the mounted shell instead of replacing it.
function secondary(load: Extract<NonNullable<RouteObject['lazy']>, () => Promise<unknown>>) {
  return {
    ErrorBoundary: PlaceError,
    async lazy() {
      try { return await load(); }
      catch (cause) {
        // Router 8 retains route.lazy after a rejected module and renders HydrateFallback before
        // its error boundary. Finish registration, then fail the loader explicitly: no component,
        // destination data or successful action is invented. Reload resets the failed module cache.
        const error = new RouteCodeLoadError(cause);
        return { loader: () => { throw error; } };
      }
    },
  };
}
/**
 * A route whose component's code comes when the route is matched (#1178: the first visit downloads at most 250 KB before content), while its
 * loader, action and revalidation stay here and run at once, beside that download. Inside the app the code is fetched while the browser is
 * idle (`DeferredSurfaces`), so a move rarely waits for it. A failed download is said by the nearest error page, as a secondary route's is.
 */
function lazyComponent<T>(load: () => Promise<T>, pick: (module: T) => ComponentType) {
  return {
    async lazy() {
      try { return { Component: pick(await load()) }; }
      catch (cause) {
        const error = new RouteCodeLoadError(cause);
        return { Component: () => { throw error; } };
      }
    },
  };
}

/** The conversation's code that could not be downloaded is said inside the shell (#1178); any other error goes on to the locked panel and the page above. */
function ConversationCodeBoundary() {
  const error = useRouteError();
  if (!(error instanceof RouteCodeLoadError)) throw error;
  return <PlaceError />;
}

const sketch = secondary(async () => ({ Component: (await import('./sketch/SketchView')).SketchRoute }));
// A page by its id alone (a citation in a message, a task's source) goes to its place in its space's Wiki, as a message by its id does.
const material = secondary(async () => {
  const [page, data] = await Promise.all([import('./materials/MaterialView'), import('./materials/loader')]);
  return { Component: page.MaterialView, loader: data.materialLoader };
});

function Root() {
  // The first screen of this document is on show: from now on, Back and Forward are returns that find their place (#592).
  // The first screen's own entry is no return, even when a place of it renders again after this (a deep link's error page inside the shell).
  const { key } = useLocation();
  noteShown(key);
  const firstKey = useRef(key);
  useEffect(() => { markBooted(firstKey.current); }, []);
  const shell = useRouteLoaderData('app') as ShellData | undefined;
  const inApp = useMatches().some((match) => match.id === 'app');
  const [session, setSession] = useState<string | null>(null);
  const observed = shell ? JSON.stringify([shell.me.user.id, shell.me.session.id]) : null;
  if (observed && observed !== session) setSession(observed);
  // Nothing moves while the first screen is put up (#593 AC-6). The shell's own first commit, not the boot screen's, is
  // the first screen (a deep link opens its panel a moment after it): motion starts a quarter of a second after it painted.
  const shown = !inApp || shell !== undefined;
  useEffect(() => {
    if (!shown) return undefined;
    let timer = 0;
    const frame = requestAnimationFrame(() => { timer = window.setTimeout(markMotionReady, 250); });
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [shown]);
  // A failed/offline loader is not proof of sign-out. Keep its last known scope
  // while the app route remains matched; auth routes or a confirmed new session retire it.
  const scopeKey = inApp ? observed ?? session : null;
  // The update prompt is shown on every page, signed in or not; reloading is the person's choice.
  // It is a row above the page, so it comes first: the shell below gives up the room it takes (#20).
  return <ToastProvider scopeKey={scopeKey}><UpdatePrompt /><Outlet /></ToastProvider>;
}

/** The address without `?open=`, the rest of its query in one order. */
const withoutOpen = (url: URL) => { const params = new URLSearchParams(url.search); params.delete('open'); params.sort(); return params.toString(); };

/**
 * `?open=` names the task or decision a place shows in its panel and stays in the address while it is open (F-026 §4), so it is no data of
 * the shell or the space: a navigation whose query differs only by it (leaving an opened object for Settings, Back to where it was followed
 * from) does not read them again. Train 28 took the flag off at once and read nothing; keeping it made every way out of an opened object
 * read the whole shell again, and Settings waited on that read. Anything else that asks for a read still reads: a submission, a revalidation
 * on its way (a space just created), another query, or the route's own param (`key`).
 */
const ignoringOpen = (key?: string) => ({ currentUrl, nextUrl, currentParams, nextParams, formMethod, actionStatus, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) => {
  if (!defaultShouldRevalidate || formMethod || actionStatus !== undefined || currentUrl.search === nextUrl.search) return defaultShouldRevalidate;
  if (withoutOpen(currentUrl) !== withoutOpen(nextUrl) || (key && currentParams[key] !== nextParams[key])) return true;
  return router.state.revalidation !== 'idle';
};

export const router = createBrowserRouter([
  {
    Component: Root,
    HydrateFallback: Booting,
    ErrorBoundary: RouteErrorPage,
    children: [
      {
        // The sign-in pages are not part of a signed-in first visit (#1178): their code comes with the page, beside its loader.
        ...lazyComponent(authPages, (page) => page.AuthLayout),
        children: [
          // Better Auth sends a signed OAuth continuation here, including forced reauthentication.
          { path: 'login', loader: loginLoader, action: signInAction, ...lazyComponent(authPages, (page) => page.SignInPage) },
          { path: 'sign-in', loader: signInLoader, action: signInAction, ...lazyComponent(authPages, (page) => page.SignInPage) },
          { path: 'sign-up', loader: signUpLoader, action: signUpAction, ...lazyComponent(authPages, (page) => page.SignUpPage) },
          // The setup link (#1471): `/setup#<token>`, the owner's account while no company exists.
          { path: 'setup', loader: setupLoader, action: signUpAction, ...lazyComponent(authPages, (page) => page.SignUpPage) },
          { path: 'forgot-password', loader: forgotPasswordLoader, action: forgotPasswordAction, ...lazyComponent(authPages, (page) => page.ForgotPasswordPage) },
          { path: 'reset-password', action: resetPasswordAction, ...lazyComponent(authPages, (page) => page.ResetPasswordPage) },
          { path: 'claim', ...lazyComponent(authPages, (page) => page.ClaimPage) },
          // An invite link (F-035): `/join#<token>`, signed in or not.
          { path: 'join', action: joinSignUpAction, ...secondary(async () => ({ Component: (await import('./auth/JoinPage')).JoinPage })) },
          { path: 'sign-out', loader: signOutLoader, action: signOutAction, ...lazyComponent(authPages, (page) => page.SignOutPage) },
          { path: 'connect-agent', ...secondary(async () => { const page = await import('./agent-connection/pages'); return { Component: page.AgentConnectionPage, loader: page.agentConnectionEntryLoader }; }) },
          { path: 'consent', ...secondary(async () => { const page = await import('./agent-connection/pages'); return { Component: page.AgentConsentPage, loader: page.agentConsentLoader }; }) },
          // Linked from notification email (#116); works without signing in.
          { path: 'unsubscribe', ...secondary(async () => ({ Component: (await import('./notifications/NotificationSettings')).UnsubscribePage })) },
        ],
      },
      // A read that refreshes a shown page and fails to get an answer keeps the page (#1141); the sign-in routes above keep nothing.
      keepPagesOnRefresh<RouteObject>({
        id: 'app',
        path: '/',
        loader: appLoader,
        shouldRevalidate: ignoringOpen(),
        Component: AppLayout,
        ErrorBoundary: RouteErrorPage,
        children: [{
          // A failed read of a place is said here, inside the shell, which stays: "<place> couldn’t be loaded" with Try again (#1369). A place
          // whose workspace waits to be unlocked shows the locked panel in the same way, at the same address (F-030, #655).
          ErrorBoundary: PlaceError,
          children: [
          { index: true, Component: Home },
          { path: 'spaces/:workspaceId', ...lazyComponent(() => import('./encryption/LockedSpace'), (page) => page.LockedSpacePage) },
          { path: 'projects', ...secondary(async () => ({ Component: (await import('./app/ProjectsIndex')).ProjectsIndex })) },
          {
            // One project (#117): its header, audience, state line and view tabs share this data.
            id: 'project',
            path: 'projects/:projectId',
            loader: projectShellLoader,
            shouldRevalidate: ignoringOpen('projectId'),
            children: [
              // One conversation (UI116-1): the stream stays mounted while a root's thread opens beside it. Its code is not part of the first
              // visit (#1178): it comes beside the conversation's reads, and inside the app while the browser is idle.
              // A thread opened or closed reads only the thread (its own route), and a task, decision or file the panel opens or closes (`?open=`)
              // reads nothing (#1689): the sheet moves at once, and the 500 messages under it are not read and drawn again.
              { loader: projectConversationLoader, shouldRevalidate: ignoringOpen('projectId'), ErrorBoundary: ConversationCodeBoundary,
                ...lazyComponent(conversationPage, (page) => page.ProjectConversation),
                children: [{ index: true }, { id: PROJECT_THREAD_ROUTE, path: 'conversations/:conversationId', loader: projectThreadLoader, shouldRevalidate: ignoringOpen('conversationId') }] },
              // A message by its id alone (CW-2): the loader finds its thread and opens it there.
              { path: 'messages/:messageId', ...secondary(async () => ({ loader: (await import('./conversations/messageRoute')).messageLoader })) },
              { path: 'github', ...secondary(async () => ({ Component: (await import('./github/GithubSettings')).GithubSettings })) },
              // The space's settings (F-037, #874; ⋯ › Settings): its name, people, AI switch, Leave space and Delete space.
              { path: 'settings', ...secondary(async () => ({ Component: (await import('./people/SpaceSettings')).SpaceSettings })) },
              // Opening or closing a card's task (`?open=`) reads nothing of the board (#1689).
              { path: 'tasks', shouldRevalidate: ignoringOpen(), ...secondary(async () => { const page = await tasksPage(); return { Component: page.ProjectTasks, loader: page.projectTasksLoader }; }) },
              { path: 'map', ...secondary(async () => ({ Component: (await mapPage()).ProjectMap })) },
              { path: 'map/:sketchId', ...sketch },
              {
                // The Wiki (#112, #869): the page, edited where it is read; its title switches pages.
                id: 'wiki',
                path: 'docs',
                ...secondary(async () => { const page = await wikiPage(); return { Component: page.WikiLayout, loader: page.wikiLoader, shouldRevalidate: page.wikiShouldRevalidate }; }),
                children: [
                  { index: true, ...secondary(async () => ({ Component: (await docViewsPage()).WikiHome })) },
                  { path: ':docId', ...secondary(async () => { const page = await docViewsPage(); return { Component: page.DocPage, loader: page.docLoader, shouldRevalidate: page.docShouldRevalidate }; }) },
                  { path: ':docId/versions/:version', ...secondary(async () => { const page = await docViewsPage(); return { Component: page.VersionPage, loader: page.docVersionLoader }; }) },
                  { path: ':docId/history', ...secondary(async () => { const page = await docViewsPage(); return { Component: page.DocHistory, loader: page.docHistoryLoader }; }) },
                ],
              },
              // An invitation's link (#62): opens the session's work with the invitation card.
              { path: 'live/:sessionId', ...secondary(async () => ({ Component: (await import('./live/LiveOpen')).LiveOpen })) },
            ],
          },
          { path: 'materials/:materialId', ...material },
          { path: 'materials/:materialId/versions/:version', ...material },
          { path: 'tasks', ...secondary(async () => ({ Component: (await import('./app/TasksView')).TasksView })) },
          { path: 'map', ...secondary(async () => ({ Component: (await import('./sketch/MyMap')).MyMap })) },
          { path: 'map/:sketchId', ...sketch },
          { path: 'dm', ...secondary(async () => ({ Component: (await import('./dm/DmIndex')).DmIndex })) },
          { path: 'dm/new', ...secondary(async () => ({ Component: (await import('./dm/DmIndex')).NewDm })) },
          { path: 'dm/:dmId', ...secondary(async () => { const page = await import('./dm/DmConversation'); return { Component: page.DmConversation, loader: page.dmLoader }; }) },
          // An agent is a private conversation in Messages (F-036 AG-4, #857).
          { path: 'agents/:agentId', ...secondary(async () => ({ Component: (await import('./my-agents/AgentConversation')).AgentConversation })) },
          { path: 'inbox', ...secondary(async () => ({ Component: (await import('./notifications/InboxView')).InboxView })) },
          { path: 'inbox/:id', ...secondary(async () => ({ Component: (await import('./notifications/InboxView')).InboxOpen })) },
          // Settings (#350, F-026).
          {
            path: 'settings',
            ...secondary(async () => ({ Component: (await settingsPage()).SettingsLayout })),
            children: [
              { index: true, ...secondary(async () => ({ Component: (await settingsPage()).SettingsHome })) },
              { path: 'appearance', ...secondary(async () => ({ Component: (await settingsPage()).SettingsAppearance })) },
              { path: 'account', ...secondary(async () => ({ Component: (await settingsPage()).SettingsAccount })) },
              { path: 'company', ...secondary(async () => ({ Component: (await settingsPage()).SettingsCompany })) },
              { path: 'notifications', ...secondary(async () => ({ Component: (await import('./notifications/NotificationSettings')).NotificationSettings })) },
              { path: 'notifications/verify', ...secondary(async () => ({ Component: (await import('./notifications/NotificationSettings')).VerifyAddress })) },
              { path: 'agents', ...secondary(async () => ({ Component: (await settingsPage()).SettingsAgents })) },
              { path: 'shortcuts', ...secondary(async () => ({ Component: (await settingsPage()).KeyboardShortcuts })) },
              // A guest has no AI (AG-2, #959): every address below leads them to the one line at Settings › AI.
              { Component: AiNotForGuests, children: [
                // F-022 T4: the console and terminal load only when this route opens.
                { path: 'agents/claude-code', ...secondary(async () => ({ Component: (await import('./agent-runtime/ClaudeCodeSignIn')).ClaudeCodeSignIn })) },
                // #763 AG-2: managing your agent connections is a Settings page; `/connect-agent` without a client's sign-in leads here.
                { path: 'agents/connect', ...secondary(async () => { const page = await import('./agent-connection/pages'); return { Component: page.AgentConnectionSettings, loader: page.agentConnectionLoader }; }) },
                { path: 'agents/codex', ...secondary(async () => ({ Component: (await import('./agent-runtime/CodexSignIn')).CodexSignIn })) },
                // C-82 (#1645): the Google AI plan through Antigravity.
                { path: 'agents/antigravity', ...secondary(async () => ({ Component: (await import('./agent-runtime/AntigravitySignIn')).AntigravitySignIn })) },
                // One of your agents (F-036 AG-1, #857).
                { path: 'agents/:agentId', ...secondary(async () => ({ Component: (await import('./my-agents/AgentPage')).AgentPage })) },
                { path: 'ai-connections', ...secondary(async () => { const page = await import('./ai/AiKeysSettings'); return { Component: page.AiConnectionsSettings, loader: page.aiConnectionsLoader }; }) },
              ] },
            ],
          },
          // The header names it as such (#763 NV-1): it is no place of the sidebar.
          { path: '*', Component: NotFoundView, handle: { notFound: true } },
          ],
        }],
      // The shell's read is the same on every page: offline, a move to another place keeps the sidebar and the header (round 15).
      }, ['app']),
    ],
  },
]);
retryKeptPagesWith(() => router.revalidate());
