// The map was removed (C-75, #1688). A map's or a thought's address that a message still holds (a thought's Copy link, #1376) is shown as
// the plain text it was written as: no chip, no link and no link card, since the place it named is gone and Flux has no map read to name
// the thought by. The stored body keeps the address as it was written.

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PATH = new RegExp(`^(?:/projects/${UUID})?/map(?:/${UUID})?/?$`, 'i');

/** Whether an address is one of this Flux's former map addresses (`/map/:id`, `/projects/:p/map/:id`, with or without `#thought-:id`). */
export function oldMapAddress(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return typeof window !== 'undefined' && url.origin === window.location.origin && !url.search && PATH.test(url.pathname);
}
