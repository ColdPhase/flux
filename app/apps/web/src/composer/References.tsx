import type { MessageReferenceCard, MessageReferenceKind } from '@flux/contracts';
import { Icon } from '../ui';
import { useT } from '../i18n';

// A message's old references to map thoughts (#469, F-026 §6). The map was removed (C-75, #1688) and nothing new is cited, but a stored
// message keeps what it cited: the server makes each card for the reader who asks, so a thought the reader may not read arrives as an
// "unavailable" card with nothing of it. A card is the thought's title as plain text and opens nothing; this file only draws what it is given.

/** On the card the kind is one short word, so the title keeps its room on a phone (#469 visual review). */
const SHORT: Record<MessageReferenceKind, string> = { thought: 'composer.reference.thought' };

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
/** The one line at the card's right: who wrote the thought. */
export function referenceContext(card: Extract<MessageReferenceCard, { state: 'available' }>): string {
  return card.author ? firstName(card.author) : '';
}

/** One reference of a stored message. It shares the Wiki card's shape, so it sits in the same bubble and obeys the same 44 px rule. */
export function ReferenceCard({ card }: { card: MessageReferenceCard }) {
  const t = useT('composer');
  if (card.state === 'unavailable') {
    return <div className="wiki-card ref-card is-unavailable" role="note" data-ref={card.kind} data-ref-state="unavailable">
      <span className="wiki-card__glyph" aria-hidden="true"><Icon name="lock" size={14} /></span>
      <span className="wiki-card__text"><small>{t(SHORT[card.kind])}</small><strong>{t('composer.reference.unavailable')}</strong></span>
    </div>;
  }
  const context = referenceContext(card);
  return <div className="wiki-card ref-card is-plain" role="note" data-ref={card.kind} data-ref-state="available">
    <span className="wiki-card__text"><small>{t(SHORT[card.kind])} · {card.place}</small><strong>{card.title}</strong></span>
    {context ? <span className="ref-card__ctx">{context}</span> : null}
  </div>;
}

/** The cards a message cites, in the order they were attached. Nothing when it cites nothing. */
export function MessageReferences({ references }: { references?: readonly MessageReferenceCard[] }) {
  if (!references?.length) return null;
  return <>{references.map((card, index) => <ReferenceCard key={index} card={card} />)}</>;
}
