import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { INTERFACE_LANGUAGES, ME_LANGUAGE_PATH, ME_PATH, pickInterfaceLanguage, type MeResponse, type SetLanguage } from '@flux/contracts';
import { buildNotificationEmail, buildPushPayload, serverText, type NotificationRecord } from '@flux/core';
import { pool } from './support/db.js';
import { mailpitUrl } from './support/http.js';
import { addMember, expectStatus, person, project, workspace, type Person } from './support/people.js';
import { waitFor } from './support/wait.js';
import { email as plEmail } from '../../packages/core/src/i18n/locales/pl/email.js';
import { email as enEmail } from '../../packages/core/src/i18n/locales/en/email.js';
import { push as plPush } from '../../packages/core/src/i18n/locales/pl/push.js';
import { push as enPush } from '../../packages/core/src/i18n/locales/en/push.js';

// The interface language (#1586 part 2, C-95): a person's own choice, kept on the account, and the server's emails and push notifications
// written in it. The web app's own texts are checked by tests/app/i18n-catalogues.test.ts and the UI test test_interface_language.

const me = async (who: Person) => (expectStatus(await who.browser.request('GET', ME_PATH), 200) as MeResponse).user;
const choose = (who: Person, body: SetLanguage) => who.browser.request('PUT', ME_LANGUAGE_PATH, { body });

describe('the stored choice', () => {
  test('a new person follows their browser in English until it says another language', async () => {
    const who = await person('lang-new');
    const user = await me(who);
    assert.deepEqual([user.language, user.languageAuto], ['en', true]);
  });

  test('"same as this browser" saves the browser\'s language, and a chosen language stays whatever the browser says', async () => {
    const who = await person('lang-choice');
    expectStatus(await choose(who, { language: 'auto', browser: 'pl' }), 204);
    assert.deepEqual([(await me(who)).language, (await me(who)).languageAuto], ['pl', true]);
    expectStatus(await choose(who, { language: 'auto', browser: 'en' }), 204);
    assert.equal((await me(who)).language, 'en', 'a browser that changed language is followed');
    expectStatus(await choose(who, { language: 'pl', browser: 'en' }), 204);
    assert.deepEqual([(await me(who)).language, (await me(who)).languageAuto], ['pl', false], 'a chosen language is kept, not the browser\'s');
    expectStatus(await choose(who, { language: 'auto', browser: 'pl' }), 204);
    const row = (await pool.query<{ l: string; a: boolean }>('SELECT interface_language AS l, interface_language_auto AS a FROM auth_users WHERE id = $1', [who.id])).rows[0]!;
    assert.deepEqual([row.l, row.a], ['pl', true], 'it is one row of the account');
  });

  test('a language Flux is not translated into, and anything that is not a body, is refused', async () => {
    const who = await person('lang-bad');
    for (const body of [{ language: 'de', browser: 'en' }, { language: 'pl', browser: 'de' }, { language: '', browser: 'en' }, { language: 'pl' }, { browser: 'pl' }, { language: 'pl', browser: 'pl', extra: 1 }]) {
      assert.equal((await who.browser.request('PUT', ME_LANGUAGE_PATH, { body: body as never })).status, 400, JSON.stringify(body));
    }
    assert.equal((await me(who)).language, 'en');
  });

  test('the browser\'s language list picks the first language Flux ships, by its main subtag', () => {
    assert.equal(pickInterfaceLanguage(['de-DE', 'pl-PL', 'en']), 'pl');
    assert.equal(pickInterfaceLanguage(['pl']), 'pl');
    assert.equal(pickInterfaceLanguage(['fr', 'de']), 'en');
    assert.equal(pickInterfaceLanguage([]), 'en');
  });
});

describe('the server writes in the recipient\'s language', () => {
  test('the notification email: its subject and every line follow the language, English where nothing is said, with the company in one message', () => {
    const input = { origin: 'https://flux.example.org', to: 'a@example.org', emailId: 'e1', notificationId: 'n1', token: 'tok' };
    const english = buildNotificationEmail(input);
    assert.equal(english.subject, 'New activity in Flux');
    assert.match(english.text, /There is something new for you in Flux\./);
    const polish = buildNotificationEmail({ ...input, language: 'pl', company: 'Spółdzielnia Północ' });
    assert.equal(polish.subject, 'Nowa aktywność we Flux');
    assert.match(polish.text, /W Flux w firmie Spółdzielnia Północ jest dla Ciebie coś nowego\./);
    assert.match(polish.text, /https:\/\/flux\.example\.org\/inbox\/n1/);
    assert.equal(buildNotificationEmail({ ...input, language: 'xx' }).subject, 'New activity in Flux', 'a language Flux does not ship is English');
    assert.equal(buildNotificationEmail({ ...input, language: 'pl' }).headers['List-Unsubscribe'], english.headers['List-Unsubscribe'], 'the headers do not change');
  });

  test('the push notification: the fixed title a device shows when the source cannot be shown is in the recipient\'s language', () => {
    const notification: NotificationRecord = { id: randomUUID(), userId: randomUUID(), source: { type: 'project', id: randomUUID(), workspaceId: randomUUID() }, title: 'secret', body: 'secret', url: '/x', createdAt: new Date(), readAt: null, reason: 'mention' };
    const hidden = { visible: false, allowed: false, workspaceId: null };
    assert.equal(buildPushPayload(notification, hidden).title, 'New activity in Flux');
    assert.deepEqual(buildPushPayload(notification, hidden, { language: 'pl' }), { preview: 'generic', notificationId: notification.id, title: 'Nowa aktywność we Flux' });
  });

  test('every key of the English catalogue is in each language and no language has a key English has not, and plurals work', () => {
    assert.deepEqual(Object.keys(plEmail).sort(), Object.keys(enEmail).sort());
    assert.deepEqual(Object.keys(plPush).sort(), Object.keys(enPush).sort());
    assert.deepEqual([...INTERFACE_LANGUAGES], ['en', 'pl']);
    assert.equal(serverText('pl')('email.notification.intro', { company: 'none' }), 'W Flux jest dla Ciebie coś nowego.');
  });

  test('end to end: a person who chose Polish gets the notification email in Polish, and one who did not gets English', async () => {
    const owner = await person('Lena Owner');
    const polish = await person('Pola Polish');
    const english = await person('Eli English');
    const workspaceId = (await workspace(owner, 'Language co-op')).id;
    await addMember(owner, workspaceId, polish, 'member');
    await addMember(owner, workspaceId, english, 'member');
    const projectId = (await project(owner, workspaceId, 'Seed library', 'workspace')).id;
    expectStatus(await choose(polish, { language: 'pl', browser: 'en' }), 204);
    const mentioned = async (who: Person) => {
      const found = async () => (await (await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${who.email}"`)}`)).json() as { messages: { ID: string; Subject: string }[] }).messages;
      return waitFor(async () => { const mails = await found(); return mails.length ? mails : null; }, `the notification email to ${who.email}`);
    };
    expectStatus(await owner.browser.request('POST', `/api/v1/projects/${projectId}/conversations`, { body: { body: '@Pola Polish and @Eli English the list is ready', clientMessageId: randomUUID() } }), 201);
    assert.equal((await mentioned(polish))[0]!.Subject, 'Nowa aktywność we Flux');
    assert.equal((await mentioned(english))[0]!.Subject, 'New activity in Flux');
  });
});
