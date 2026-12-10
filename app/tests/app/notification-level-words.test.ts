import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOTIFICATION_LEVELS, NOTIFICATION_REASONS } from '@flux/contracts';
import { channelsOf } from '@flux/core';
import { LEVEL_REASONS, REASON_KEY } from '../../apps/web/src/notifications/levels.js';
import { inEnglish } from './support/say-words.js';

// Settings › Notifications › Tell me about (#1173): the line under each level names what reaches the person at that level by push and
// email, no more and no less. The rules are core's (`channelsOf`); the words are the `notifications.reason.*` and `notifications.level.*`
// messages (`levelWords.ts` joins them as the language joins a list, which a node test cannot load: it joins them the English way).
const REASON_WORDS = Object.fromEntries(NOTIFICATION_REASONS.map((reason) => [reason, inEnglish({ key: REASON_KEY[reason] })])) as Record<(typeof NOTIFICATION_REASONS)[number], string>;
const list = (reasons: readonly (typeof NOTIFICATION_REASONS)[number][]) => {
  const words = reasons.map((reason) => REASON_WORDS[reason]);
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
};
const needsYouLine = list(LEVEL_REASONS.needsYou).replace(/^./, (letter) => letter.toUpperCase());
const LEVELS = [
  { id: 'needsYou', detail: needsYouLine },
  { id: 'everything', detail: inEnglish({ key: 'notifications.level.also', values: { list: list(LEVEL_REASONS.everything.filter((reason) => !LEVEL_REASONS.needsYou.includes(reason))) } }) },
  { id: 'nothing', detail: inEnglish({ key: 'notifications.level.nothingLine' }) },
];

const sent = (level: (typeof NOTIFICATION_LEVELS)[number]) => NOTIFICATION_REASONS.filter((reason) => channelsOf({ level, emailMe: true })[reason].push);

test('each level names exactly the reasons that interrupt at that level', () => {
  for (const level of NOTIFICATION_LEVELS) assert.deepEqual([...LEVEL_REASONS[level]].sort(), [...sent(level)].sort(), level);
  // Email goes to no reason that push does not reach, so naming what pushes names what is emailed too.
  for (const level of NOTIFICATION_LEVELS) {
    for (const reason of NOTIFICATION_REASONS) if (channelsOf({ level, emailMe: true })[reason].email) assert.ok(LEVEL_REASONS[level].includes(reason), `${level} emails ${reason}`);
  }
});

test('the lines say it in words, every reason once', () => {
  const line = (id: string) => LEVELS.find((level) => level.id === id)!.detail;
  assert.deepEqual(LEVELS.map((level) => level.id), [...NOTIFICATION_LEVELS]);
  assert.equal(line('needsYou'), 'Questions, mentions, messages to you, tasks that need you, decisions about your work, invitations to a call, agents waiting for you and reminders you set');
  assert.equal(line('everything'), 'Also new messages in your spaces, every reply in conversations you are part of and calls started in your spaces');
  assert.equal(line('nothing'), 'No push or email. Everything still waits in the Inbox');
  for (const reason of LEVEL_REASONS.needsYou) assert.ok(line('needsYou').toLowerCase().includes(REASON_WORDS[reason]), reason);
  // Nothing is promised that is not sent: no word of a reason that does not interrupt at Only what needs me.
  for (const reason of NOTIFICATION_REASONS.filter((item) => !LEVEL_REASONS.needsYou.includes(item))) assert.ok(!line('needsYou').includes(REASON_WORDS[reason]), reason);
  for (const words of ['blocked', 'Decisions,']) assert.ok(!line('needsYou').includes(words), `the line does not promise "${words}"`);
  // F-036 item 10 (#1186): an agent waiting for your OK is one of the reasons Only what needs me sends, and its words say so.
  assert.ok(LEVEL_REASONS.needsYou.includes('approval'));
  assert.ok(line('needsYou').endsWith('agents waiting for you and reminders you set'));
});
