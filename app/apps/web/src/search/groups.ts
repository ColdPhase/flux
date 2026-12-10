import type { SearchKind, SearchResult } from '@flux/contracts';

/** The people group's message key: the name of a group is its key, translated where it is drawn. */
export const PEOPLE_GROUP = 'search.group.people';

/**
 * The kinds a group lists under one name (project and direct messages together, #1419 item 20). A decision is
 * listed as a decision, under Decisions, as it is named everywhere else: under Tasks it opened over a Tasks view that could not find it.
 */
const GROUPS: { name: string; kinds: SearchKind[] }[] = [
  { name: 'search.group.tasks', kinds: ['work'] },
  { name: 'search.group.decisions', kinds: ['decision'] },
  { name: 'search.group.messages', kinds: ['message', 'dm_message'] },
  { name: 'search.group.wiki', kinds: ['doc', 'comment'] },
  { name: 'search.group.files', kinds: ['file'] },
  { name: 'search.group.spaces', kinds: ['project'] },
  { name: PEOPLE_GROUP, kinds: ['person'] },
];

/**
 * The results in groups by kind. A group's `label` is a message key. The server ranks them (best first), and so do the groups: the one that holds the best match is first, then the
 * one that holds the next best, so a weak match in Tasks never stands above the message that answers the question (#1424). Inside a group the
 * results keep the server's order.
 */
export function groupResults(items: SearchResult[]): { label: string; items: SearchResult[] }[] {
  const groups: { label: string; items: SearchResult[] }[] = [];
  for (const item of items) {
    const label = GROUPS.find((group) => group.kinds.includes(item.kind))?.name;
    if (!label) continue;
    const group = groups.find((other) => other.label === label);
    if (group) group.items.push(item); else groups.push({ label, items: [item] });
  }
  return groups;
}
