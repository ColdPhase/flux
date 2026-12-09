import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';

/**
 * `<Navigate replace>` for a page that only leads on to another one (a page by its id to its place in its Wiki, a version that is the page itself, a
 * place that is gone to the nearest one the person can open), keeping the entry's state, so the origin it was followed from stays (#592). It does nothing once the address bar has left this page: a Back
 * pressed while the page the redirect came from was still being drawn leaves the address on the entry Back returned to while the router shows
 * this page until that entry's reads arrive, and a redirect begun then replaced the entry Back had returned to, so the person was on the page again.
 */
export function ReplaceWith({ to, state }: { to: string; state?: unknown }) {
  const navigate = useNavigate();
  const here = useLocation();
  useEffect(() => {
    if (window.location.pathname !== here.pathname || window.location.search !== here.search) return;
    void navigate(to, { replace: true, state });
  }, [navigate, to, state, here.pathname, here.search]);
  return null;
}
