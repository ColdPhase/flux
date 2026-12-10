/** The places a pending destination can be, named by the key of its words (`shell.route.opening`'s select), without depending on any of its downloaded route code. */
export type RoutePlace = 'signIn' | 'registration' | 'setup' | 'signOut' | 'passwordReset' | 'agentConnection' | 'apiKeys' | 'notificationSettings' | 'settings' | 'spaces' | 'wiki' | 'tasks' | 'agents' | 'github' | 'call' | 'inbox' | 'messages' | 'conversation' | 'home';
export function routePlace(pathname: string): RoutePlace {
  if (/^\/(login|sign-in)(\/|$)/.test(pathname)) return 'signIn';
  if (pathname === '/sign-up') return 'registration';
  if (pathname === '/setup') return 'setup';
  if (pathname === '/sign-out') return 'signOut';
  if (/^\/(forgot-password|reset-password)(\/|$)/.test(pathname)) return 'passwordReset';
  if (/^\/(connect-agent|consent)(\/|$)/.test(pathname)) return 'agentConnection';
  if (pathname === '/settings/agents/connect') return 'agentConnection';
  if (pathname === '/settings/ai-connections') return 'apiKeys';
  if (pathname.startsWith('/settings/notifications')) return 'notificationSettings';
  if (pathname.startsWith('/settings')) return 'settings';
  if (pathname === '/projects') return 'spaces';
  if (/(?:\/docs|\/materials)(\/|$)/.test(pathname)) return 'wiki';
  if (/\/tasks(\/|$)/.test(pathname)) return 'tasks';
  if (/\/agents(\/|$)/.test(pathname)) return 'agents';
  if (/\/github(\/|$)/.test(pathname)) return 'github';
  if (/\/live(\/|$)/.test(pathname)) return 'call';
  if (pathname.startsWith('/inbox')) return 'inbox';
  if (pathname.startsWith('/dm')) return 'messages';
  if (pathname.startsWith('/projects/')) return 'conversation';
  return 'home';
}
