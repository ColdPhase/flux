import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Route } from 'playwright';
import { taskDiscussionPath, type ConversationMessage, type WorkItem } from '@flux/contracts';
import { workUseCases } from '../../../apps/server/src/work/adapters.js';
import { taskDiscussionUseCases } from '../../../apps/server/src/work/task-discussions.js';
import { db, pool } from '../support/db.js';
import { addMember, expectStatus, grant, removeFromSpace, password, person, project, workspace, type Person } from '../support/people.js';

// Genuine trusted core agent writes plus real authenticated Chromium rendering/replies.
// This does not certify an external MCP client or built-in instruction activation.
const upstream = new URL(process.env.FLUX_API_URL ?? 'http://api:8080');
const origin = new URL(process.env.FLUX_PUBLIC_ORIGIN!);
const proxy = http.createServer((request, response) => {
  const forward = http.request({ host: upstream.hostname, port: upstream.port || 80,
    method: request.method, path: request.url, headers: request.headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
  });
  forward.on('error', () => response.destroy());
  request.pipe(forward);
});
proxy.on('upgrade', (request, socket, head) => {
  const target = net.connect(Number(upstream.port || 80), upstream.hostname, () => {
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
    for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
    target.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) target.write(head);
    target.pipe(socket); socket.pipe(target);
  });
  target.on('error', () => { target.destroy(); socket.destroy(); });
  socket.on('error', () => { target.destroy(); socket.destroy(); });
});

let browser: Browser;
const contexts: BrowserContext[] = [];
async function fixturePhase<T>(promise: Promise<T>, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Actor fixture timed out: ${phase}`)), 15_000);
    timer.unref();
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
async function closeFixtureContexts(phase: string): Promise<void> {
  const closing = contexts.splice(0);
  const outcomes = await Promise.allSettled(closing.map((context) => fixturePhase(context.close(), phase)));
  const failures: unknown[] = [];
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') {
      contexts.push(closing[index]);
      failures.push(outcome.reason);
    }
  });
  if (failures.length) throw new AggregateError(failures, `Actor fixture failed: ${phase}`);
}
before(async () => {
  await new Promise<void>((resolve) => proxy.listen(Number(origin.port || 80), origin.hostname, resolve));
  browser = await chromium.launch();
});
afterEach(async () => {
  // A preceding journey's live pages and fixture routes must not survive into another one.
  await closeFixtureContexts('context cleanup');
});
after(async () => {
  const failures: unknown[] = [];
  try { await closeFixtureContexts('final context cleanup'); } catch (cause) { failures.push(cause); }
  try { await fixturePhase(browser?.close() ?? Promise.resolve(), 'browser cleanup'); } catch (cause) { failures.push(cause); }
  proxy.closeAllConnections();
  try {
    await fixturePhase(new Promise<void>((resolve) => proxy.close(() => resolve())), 'proxy cleanup');
  } catch (cause) { failures.push(cause); }
  if (failures.length) throw new AggregateError(failures, 'Actor fixture final cleanup failed');
});

async function signedIn(who: Person, width: number, touch = false) {
  const context = await browser.newContext({ baseURL: origin.origin, viewport: { width, height: 900 },
    isMobile: touch, hasTouch: touch, serviceWorkers: 'block' });
  contexts.push(context);
  const signed = await context.request.post('/api/auth/sign-in/email', {
    data: { email: who.email, password }, headers: { origin: origin.origin },
  });
  assert.equal(signed.status(), 200, await signed.text());
  return context;
}


function isFinishedFixtureRoute(cause: unknown): boolean {
  // Playwright can finish/continue a superseded route before its fixture response is fulfilled.
  // This public handled-route error does not always populate Request.failure(); no network
  // cancellation reason is inferred. Fetch/JSON/other fulfillment failures still throw.
  return cause instanceof Error && cause.message.includes('route.fulfill: Route is already handled!');
}

/** F-026 / #481: a 32px face on the author's side; neutral notices retain their left column. */
async function assertAuthorColumn(row: Locator, width: number) {
  await row.waitFor();
  if (await row.evaluate((el) => el.matches('.project-convo__message.is-mine, .thread__root.is-mine'))) {
    assert.equal(await row.locator(':scope > .author-face, :scope > .ui-avatar, :scope > .thread__root-meta').count(), 0, 'own messages have no visible avatar or name (Spokój)');
    assert.match((await row.getAttribute('aria-label')) ?? '', /^(Your message|Message from you)$/);
    return;
  }
  const geometry = await row.evaluate((el) => {
    const face = el.querySelector<HTMLElement>(':scope > :is(.ui-avatar, .author-face), :scope > .thread__root-meta > :is(.ui-avatar, .author-face)')!;
    const meta = el.querySelector<HTMLElement>('.project-convo__message-meta, .thread__root-meta, .convo-notice__meta')!;
    // A task's one card (#1424) starts the content column; its name line is inside it.
    const card = el.querySelector<HTMLElement>(':scope > .convo-notice__card');
    const r = el.getBoundingClientRect();
    const f = face.getBoundingClientRect();
    const m = (card ?? meta).getBoundingClientRect();
    return { display: getComputedStyle(face).display,
      rowX: r.x, rowRight: r.right, faceX: f.x, faceRight: f.right, faceWidth: f.width, faceHeight: f.height,
      own: el.matches('.project-convo__message.is-mine, .thread__root.is-mine'),
      metaX: m.x, metaRight: m.right, direction: getComputedStyle(meta).flexDirection };
  });
  assert.notEqual(geometry.display, 'none', 'the phone retains the full author avatar');
  assert.ok(Math.abs(geometry.faceWidth - 32) <= 0.01 && Math.abs(geometry.faceHeight - 32) <= 0.01,
    'both author shapes have the required 32px size');
  assert.ok(Math.abs(geometry.own ? geometry.faceRight - geometry.rowRight : geometry.faceX - geometry.rowX) <= 1, JSON.stringify(geometry));
  const gap = geometry.own ? geometry.faceX - geometry.metaRight : geometry.metaX - geometry.faceRight;
  assert.ok(Math.abs(gap - (width <= 680 ? 10 : 12)) <= 1, 'the author name follows its face column with the required gap');
  assert.equal(geometry.direction, 'row', 'metadata keeps its reading order');
}

/**
 * Samples the author over rendered frames. `disturb` runs after the first sample and exists only for the
 * negative control: a late layout change that moves the identity must fail this check (#367).
 */
async function captureVisibleAuthor(page: Page, row: Locator, name: string, evidence: string | undefined,
  disturb?: () => Promise<unknown>) {
  const meta = row.locator('.project-convo__message-meta, .thread__root-meta, .convo-notice__meta');
  await meta.scrollIntoViewIfNeeded();
  if (await page.evaluate(() => matchMedia('(hover: hover)').matches)) await meta.hover();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.getAnimations().every((animation) =>
    animation.effect?.getTiming().iterations === Infinity || (!animation.pending && animation.playState !== 'running')));
  const inspect = () => row.evaluate((element) => {
    const label = element.querySelector<HTMLElement>('.agent-for, .convo-notice__meta strong')!;
    const meta = element.querySelector<HTMLElement>('.project-convo__message-meta, .thread__root-meta, .convo-notice__meta')!;
    const face = element.querySelector<HTMLElement>(':scope > :is(.ui-avatar, .author-face), :scope > .thread__root-meta > :is(.ui-avatar, .author-face)')!;
    const parts = [];
    const authorName = meta.querySelector<HTMLElement>('.agent-id__name, :scope > strong')!;
    const tag = meta.querySelector<HTMLElement>('.agent-tag');
    const identities = [['label', label], ['meta', meta], ['face', face], ['name', authorName]] as const;
    const targets = [...identities, ...(tag ? [['tag', tag] as const] : [])];
    for (const [name, part] of targets) {
      const ancestors = [];
      for (let node: HTMLElement | null = part; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        ancestors.push({ opacity: Number(style.opacity), display: style.display,
          visibility: style.visibility, hidden: node.hidden, inert: node.inert, ariaHidden: node.getAttribute('aria-hidden') });
      }
      const r = part.getBoundingClientRect();
      const points = [[0.1, 0.5], [0.5, 0.5], [0.9, 0.5]];
      const uncovered = points.every(([x, y]) => {
        const hit = document.elementFromPoint(r.x + r.width * x, r.y + r.height * y);
        return !!hit && (hit === part || part.contains(hit));
      });
      parts.push({ name, x: r.x, y: r.y, width: r.width, height: r.height, ancestors,
        inViewport: r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        uncovered });
    }
    const sample = { text: label.innerText, parts };
    const feed = element.closest<HTMLElement>('.project-convo__feed');
    const bounds = element.getBoundingClientRect();
    return { sample, frameSignals: { rowY: bounds.y, rowHeight: bounds.height, scrollTop: feed?.scrollTop,
      scrollHeight: feed?.scrollHeight, feedWidth: feed?.clientWidth, feedHeight: feed?.clientHeight,
      opening: feed?.classList.contains('is-opening') } };
  });
  const samples = [];
  const frameSignals = [];
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const observation = await inspect();
    const sample = observation.sample;
    assert.ok(sample.parts.every((part) => part.width > 0 && part.height > 0 && part.inViewport && part.uncovered),
      `${name}: the actual full author and face are in the viewport and uncovered: ${JSON.stringify(sample.parts.filter((part) => !(part.width > 0 && part.height > 0 && part.inViewport && part.uncovered)).map((part) => ({ ...part, ancestors: undefined })))}`);
    assert.ok(sample.parts.every((part) => part.ancestors.every((a, index) => a.opacity === 1 && a.display !== 'none'
      && a.visibility === 'visible' && !a.hidden && !a.inert
      && (a.ariaHidden !== 'true' || (part.name === 'face' && index === 0)))),
    `${name}: visible identity has no hidden ancestor; only the decorative face itself may be aria-hidden`);
    samples.push(sample);
    frameSignals.push(observation.frameSignals);
    if (i === 0 && disturb) await disturb();
  }
  if (evidence) writeFileSync(join(evidence, `${name}-frame-observations.json`), JSON.stringify({ samples, frameSignals }, null, 2), { mode: 0o600 });
  assert.deepEqual(samples[1], samples[0], `${name}: visible identity is stable over rendered frames`);
  assert.deepEqual(samples[2], samples[1], `${name}: visible identity remains stable over rendered frames`);
  if (evidence) {
    await page.screenshot({ path: join(evidence, `${name}.png`), fullPage: true });
    const { sample: after } = await inspect();
    assert.deepEqual(after, samples[2], `${name}: the author stays visible throughout the raw capture`);
    writeFileSync(join(evidence, `${name}-visibility.json`), JSON.stringify({ before: samples[2], after }, null, 2));
  }
}

test('agent root renders without a human DM link, real human reply persists, and readers retain genuine history',
  { timeout: 90_000 }, async () => {
    const [owner, reader] = await Promise.all(['Casey Human', 'Lee Reader'].map(person));
    const ws = await workspace(owner, 'Actual task authors');
    await addMember(owner, ws.id, reader, 'member');
    const place = await project(owner, ws.id, 'Measured trial', 'restricted');
    await grant(owner, place.id, reader, 'contributor');
    const task = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/work`, {
      body: { title: 'Inspect the actual trial', clientCommandId: randomUUID() },
    }), 201) as WorkItem;
    const agent = expectStatus(await owner.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, {
      body: { name: 'Trial analyst', owner: 'self' },
    }), 201) as { id: string };
    const actor = { kind: 'agent' as const, id: agent.id };
    const command = { body: 'The measured result needs a human counterexample.', clientMessageId: randomUUID() };
    const root = await taskDiscussionUseCases(db).contribute(actor, task.id, command);
    const stored = (await pool.query('SELECT * FROM project_messages WHERE id=$1', [root.id])).rows[0];
    const context = await signedIn(owner, 1280);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const path = `/projects/${place.id}/conversations/${root.conversationId}`;
    await page.goto(path);
    // A task's discussion is no root of the space's conversation (#868, #1048): its link opens the thread at once, and the
    // agent's first line is the thread's opening message, not a row of the stream.
    const row = page.locator(`#thread-root-${root.id}`);
    await row.waitFor();
    assert.equal(await page.locator(`#message-${root.id}`).count(), 0, 'the discussion\'s root is not a row of the stream');
    await assertAuthorColumn(row, 1280);
    assert.match(await row.innerText(), /.+'s Trial analyst/);
    assert.equal(await row.locator('.kreska').count() > 0, true, 'an agent author is Kreska, never initials (#339)');
    assert.equal(await row.locator('a[href*="/dm/new"]').count(), 0);
    assert.equal(await row.locator('.message-time time').getAttribute('datetime'), root.createdAt);
    // One project conversation (UI116-1): the thread opens beside the stream, with the root, its replies and the reply box.
    // The thread's audience is the space's, the default, so its composer says nothing about it (#871).
    await page.getByRole('textbox', { name: 'Reply', exact: true }).waitFor();
    assert.equal(await page.locator('#thread .project-convo__composer .composer__audience').count(), 0);
    // One placeholder for a thread, whoever started it (#504 AC-2).
    const composer = page.getByRole('textbox', { name: 'Reply', exact: true });
    assert.equal(await composer.getAttribute('placeholder'), 'Reply in thread…');
    await composer.fill('I checked the trial: the counterexample is real.');
    const savedReply = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === taskDiscussionPath(task.id));
    await page.getByRole('button', { name: 'Send reply', exact: true }).click();
    const replyResponse = await savedReply;
    assert.equal(replyResponse.status(), 201, await replyResponse.text());
    const humanCommand = replyResponse.request().postDataJSON();
    assert.equal(humanCommand.kind, 'text');
    assert.equal(humanCommand.body, 'I checked the trial: the counterexample is real.');
    assert.match(humanCommand.clientMessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const receipt = await replyResponse.json() as ConversationMessage;
    await assertAuthorColumn(page.locator(`#message-${receipt.id}`), 1280);
    await page.getByText('I checked the trial: the counterexample is real.', { exact: true }).waitFor();
    const read = expectStatus(await owner.browser.request('GET', `/api/v1/conversations/${root.conversationId}`), 200) as { messages: ConversationMessage[] };
    const human = read.messages[1]!;
    assert.equal(read.messages.length, 2);
    assert.deepEqual(human, receipt);
    assert.equal(human.authorId, owner.id);
    assert.equal(Object.hasOwn(human, 'author'), false);
    assert.deepEqual(expectStatus(await owner.browser.request('POST', taskDiscussionPath(task.id), {
      body: humanCommand,
    }), 201), receipt);
    const replayed = expectStatus(await owner.browser.request('GET', `/api/v1/conversations/${root.conversationId}`), 200) as { messages: ConversationMessage[] };
    assert.deepEqual(replayed.messages, read.messages);
    assert.deepEqual(await taskDiscussionUseCases(db).contribute(actor, task.id, command), root);
    await page.reload();
    await row.waitFor();
    assert.equal(await page.locator(`#thread-root-${root.id}`).count(), 1);
    assert.equal(await page.locator(`#message-${root.id}`).count(), 0);
    await assertAuthorColumn(row, 1280);
    await row.locator('.agent-for').filter({ hasText: "Casey's" }).waitFor();
    const notice = page.locator(`.convo-notice[data-work-id="${task.id}"]`);
    await assertAuthorColumn(notice, 1280);
    assert.equal(await notice.locator('.convo-notice__meta strong').innerText(), 'Casey Human (you)');
    const evidence = process.env.FLUX_E2E_EVIDENCE_DIR;
    if (evidence) { mkdirSync(evidence, { recursive: true }); await page.screenshot({ path: join(evidence, 'agent-root-desktop.png'), fullPage: true }); }
    expectStatus(await owner.browser.request('DELETE', `/api/v1/agents/${agent.id}`), 200);
    for (const width of [1280, 390]) {
      const readerContext = await signedIn(reader, width);
      const view = await readerContext.newPage();
      view.on('pageerror', (error) => errors.push(error.message));
      await view.goto(path);
      const agentRow = view.locator(`#thread-root-${root.id}`);
      await agentRow.waitFor();
      assert.equal(await view.locator(`#message-${root.id}`).count(), 0, 'the reader\'s stream has no row for the discussion\'s root');
      await assertAuthorColumn(agentRow, width);
      await agentRow.locator('.agent-for').filter({ hasText: "Casey's" }).waitFor();
      assert.match(await agentRow.innerText(), /Casey's\s*Trial analyst/);
      assert.equal(await agentRow.locator('a[href*="/dm/new"]').count(), 0);
      const humanRow = view.locator(`#message-${human.id}`);
      await humanRow.waitFor();
      await assertAuthorColumn(humanRow, width);
      assert.equal(await humanRow.locator(`a[href$="with=${owner.id}"]`).count(), 1);
      const thread = view.locator('#thread');
      // A space has no read-only reader since #903 (Member and Admin): the person added to it writes in the thread beside the history.
      await thread.getByRole('textbox', { name: 'Reply', exact: true }).waitFor();
      assert.equal(await view.getByText('You have read access to this space.').count(), 0);
      if (evidence) await view.screenshot({ path: join(evidence, `mixed-authors-reader-${width}.png`), fullPage: true });
      if (width === 390) {
        await view.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        await assertAuthorColumn(humanRow, width);
        await assertAuthorColumn(agentRow, width);
        assert.equal(await view.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0,
          'full author names and faces fit the phone at enlarged text');
        if (evidence) await view.screenshot({ path: join(evidence, 'mixed-authors-reader-390-text200.png'), fullPage: true });
        await captureVisibleAuthor(view, agentRow, 'agent-owner-reader-390-text200', evidence);
        await view.getByRole('button', { name: 'Close replies', exact: true }).click();
        await view.locator('#thread').waitFor({ state: 'detached' });
        const event = view.locator(`.convo-notice[data-work-id="${task.id}"]`);
        await assertAuthorColumn(event, width);
        assert.equal(await event.locator('.convo-notice__meta strong').innerText(), 'Casey Human');
        await captureVisibleAuthor(view, event, 'task-event-reader-390-text200', evidence);
      }
    }
    assert.deepEqual((await pool.query('SELECT * FROM project_messages WHERE id=$1', [root.id])).rows[0], stored);
    const workspaceAgent = expectStatus(await owner.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, {
      body: { name: 'Workspace analyst', owner: 'self' },
    }), 201) as { id: string };
    const workspaceActor = { kind: 'agent' as const, id: workspaceAgent.id };
    const workspaceTask = await workUseCases(db).createWork(workspaceActor, place.id, { title: 'Check the workspace trial' });
    const workspaceRoot = await taskDiscussionUseCases(db).contribute(workspaceActor, workspaceTask.id, {
      body: 'The workspace agent recorded this observation.', clientMessageId: randomUUID(),
    });
    for (const touch of [false, true]) {
      const workspaceContext = await signedIn(reader, 390, touch);
      const workspaceView = await workspaceContext.newPage();
      workspaceView.on('pageerror', (error) => errors.push(error.message));
      await workspaceView.emulateMedia({ colorScheme: 'dark' });
      await workspaceView.goto(`/projects/${place.id}/conversations/${workspaceRoot.conversationId}`);
      assert.equal(await workspaceView.evaluate(() => matchMedia('(pointer: coarse)').matches), touch,
        'both the actual narrow mouse window and touch-emulated phone are exercised');
      await workspaceView.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      // The workspace agent's first line is the opening message of the thread its link opens; the stream has one line for the event.
      const workspaceRow = workspaceView.locator(`#thread-root-${workspaceRoot.id}`);
      await assertAuthorColumn(workspaceRow, 390);
      await workspaceRow.locator('.agent-for').waitFor();
      assert.equal(await workspaceRow.locator('a[href*="/dm/new"]').count(), 0);
      assert.equal(await workspaceView.locator(`#message-${workspaceRoot.id}`).count(), 0);
      assert.equal(await workspaceView.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
      await captureVisibleAuthor(workspaceView, workspaceRow, `workspace-agent-author-390-dark-text200${touch ? '-touch' : ''}`, evidence);
      await workspaceView.getByRole('button', { name: 'Close replies', exact: true }).click();
      await workspaceView.locator('#thread').waitFor({ state: 'detached' });
      const workspaceEvent = workspaceView.locator(`.convo-notice[data-work-id="${workspaceTask.id}"]`);
      await assertAuthorColumn(workspaceEvent, 390);
      await workspaceEvent.locator('.agent-for').waitFor();
      assert.match(await workspaceEvent.innerText(), /.+'s\s*Workspace analyst/);
      await captureVisibleAuthor(workspaceView, workspaceEvent, `workspace-agent-event-390-dark-text200${touch ? '-touch' : ''}`, evidence);
      assert.equal(await workspaceView.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
      if (touch) {
        // Negative control (#367): a late line above the author, as when a task chip used to gain its number
        // after the reference read answered, moves the identity about 39px between frames and must fail.
        // Centre the identity first (#343 aligned authors) so the shift keeps it in view and the frame-stability check is what rejects.
        await workspaceEvent.locator('.project-convo__message-meta, .convo-notice__meta').first()
          .evaluate((element: HTMLElement) => element.scrollIntoView({ block: 'center' }));
        await assert.rejects(captureVisibleAuthor(workspaceView, workspaceEvent, 'negative-control-late-line', undefined,
          () => workspaceEvent.evaluate((element: HTMLElement) => { element.style.paddingTop = '39px'; })),
        (cause: unknown) => cause instanceof assert.AssertionError && cause.message.includes('visible identity is stable over rendered frames'));
        await workspaceEvent.evaluate((element: HTMLElement) => { element.style.paddingTop = ''; });
      }
    }
    assert.deepEqual(errors, []);
  });


test('native agent owners retry failed reads, fence stale permission answers and survive same-tab account changes',
  { timeout: 90_000 }, async () => {
    const [owner, casey, guest] = await Promise.all(['Scoped Manager', 'Scoped Casey', 'Scoped Guest'].map(person));
    const ws = await workspace(owner, 'Owner projection');
    await addMember(owner, ws.id, casey, 'member');
    await addMember(owner, ws.id, guest, 'guest');
    const place = await project(owner, ws.id, 'Owner scope', 'restricted');
    await grant(owner, place.id, casey, 'contributor');
    await grant(owner, place.id, guest, 'contributor');
    // Casey's agent has Casey's rights (F-036 AG-3): the manager watching this page changes them by changing Casey's access.
    // A task goes to a person's own agent only through that person (AG-5, #904), so Casey gives it, not the manager.
    const agent = expectStatus(await casey.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, {
      body: { name: 'Scoped analyst', owner: 'self' },
    }), 201) as { id: string };
    const work = workUseCases(db);
    const actor = { kind: 'agent' as const, id: agent.id };
    const task = await work.createWork({ kind: 'human', id: casey.id }, place.id, { title: 'Scoped owner task', owners: [actor] });
    const proposal = await work.proposeDecision(actor, place.id, { title: 'Scoped agent decision', rationale: 'Measured by an actual authorized actor' });
    await taskDiscussionUseCases(db).contribute(actor, task.id, { body: 'Current scoped agent reply', clientMessageId: randomUUID() });
    const elsewhere = await project(owner, ws.id, 'Other owner scope', 'restricted');
    await grant(owner, elsewhere.id, guest, 'contributor');
    await grant(owner, elsewhere.id, casey, 'contributor');
    const otherTask = await work.createWork({ kind: 'human', id: casey.id }, elsewhere.id, { title: 'Other scoped task', owners: [actor] });
    await removeFromSpace(owner, elsewhere.id, casey);
    const context = await signedIn(owner, 1440);
    const page = await context.newPage();
    const capture = async (name: string, ownerSelector: string) => {
      // A route may still be settling after a fast input. Wait for real animation completion;
      // do not disable production motion or accept a DOM label hidden by a leaving panel.
      await page.waitForFunction(() => document.getAnimations().every((animation) =>
        animation.effect?.getTiming().iterations === Infinity || (!animation.pending && animation.playState !== 'running')));
      const inspect = () => page.evaluate((selector) => [...document.querySelectorAll<HTMLElement>(selector)].map((label) => {
        const rect = label.getBoundingClientRect();
        const ancestors = [];
        for (let node: HTMLElement | null = label; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          ancestors.push({ tag: node.tagName, className: node.className, display: style.display,
            visibility: style.visibility, opacity: Number(style.opacity), hidden: node.hidden,
            inert: node.inert, ariaHidden: node.getAttribute('aria-hidden') });
        }
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        // The board's transparent stretched task button owns hits over its metadata.
        // Accept that same card/row hit surface, but reject a different overlay or panel.
        const surface = label.closest('.tb-card, .ws-item, .wd-activity, .details');
        return { text: label.innerText, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          inViewport: rect.x >= 0 && rect.y >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
          uncovered: !!hit && (hit === label || label.contains(hit) || !!surface?.contains(hit)),
          hitTarget: hit ? { tag: hit.tagName, className: hit.className } : null, ancestors };
      }), ownerSelector);
      await page.locator(ownerSelector).first().waitFor();
      // Three rendered frames must show the same full ownership relation and geometry.
      const samples = [];
      for (let frame = 0; frame < 3; frame++) {
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        samples.push(await inspect());
      }
      for (const labels of samples) {
        assert.ok(labels.length > 0, `${name}: an actual owner label is rendered`);
        for (const label of labels) {
          assert.equal(label.text.trim(), "Scoped's");
          assert.ok(label.rect.width > 0 && label.rect.height > 0 && label.inViewport && label.uncovered, `${name}: owner is visibly drawn and uncovered`);
          assert.ok(label.ancestors.every((node) => node.display !== 'none' && node.visibility === 'visible' && node.opacity >= .999
            && !node.hidden && !node.inert && node.ariaHidden !== 'true'), `${name}: every owner ancestor is visible at full opacity`);
        }
      }
      assert.deepEqual(samples[1], samples[0], `${name}: settled layout`);
      assert.deepEqual(samples[2], samples[1], `${name}: settled layout`);
      const evidence = process.env.FLUX_E2E_EVIDENCE_DIR;
      if (evidence) {
        mkdirSync(evidence, { recursive: true });
        await page.screenshot({ path: join(evidence, `339-${name}.png`), fullPage: true });
        const after = await inspect();
        assert.deepEqual(after, samples[2], `${name}: owner remains visible throughout the raw capture`);
        writeFileSync(join(evidence, `339-${name}-visibility.json`), JSON.stringify({ url: page.url(), before: samples[2], after }, null, 2));
      }
    };
    const endpoint = `**/api/v1/projects/${place.id}/people`;
    // Entering a space reads its people inside the space's own fresh read (#1109), so the first owner label comes from that read, not from
    // an address the page asks for. A later read of the people (the tab coming back) is the one that can fail: it must take the label away.
    await page.goto(`/projects/${place.id}/tasks?view=board`);
    const card = page.locator(`[data-card-id="${task.id}"]`);
    await card.waitFor();
    await card.locator('.agent-for').waitFor();
    assert.equal((await card.locator('.agent-for').innerText()).trim(), "Scoped's", 'the space read named the owner');
    let failedRead!: () => void;
    const readFailed = new Promise<void>((resolve) => { failedRead = resolve; });
    await page.route(endpoint, (route) => {
      failedRead();
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"TEMPORARY_UNAVAILABLE"}' });
    });
    const spaceRead = page.waitForResponse((r) => r.url().endsWith(`/api/v1/projects/${place.id}/space-shell`) && r.ok());
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await fixturePhase(readFailed, 'people read failed with 503');
    await spaceRead;
    // The same refresh reads the space again and that read still names the owner, so after it the card shows exactly
    // the current owner, never a stale one, over rendered frames.
    await card.locator('.agent-for').waitFor();
    for (let frame = 0; frame < 3; frame++) {
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      assert.equal(await card.locator('.agent-for').count(), 1, 'a failed people read keeps the owner the space read names');
      assert.equal((await card.locator('.agent-for').innerText()).trim(), "Scoped's");
    }
    await page.unrouteAll({ behavior: 'wait' });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await card.locator('.agent-for').waitFor();
    assert.equal((await card.locator('.agent-for').innerText()).trim(), "Scoped's", '503 was not cached');
    await capture('scoped-owner-board', '.tb-card__owner .agent-for');
    await page.getByRole('radio', { name: 'List', exact: true }).click();
    const row = page.locator(`[data-work-id="${task.id}"]`);
    await row.locator('.agent-for').waitFor();
    assert.equal(await row.locator('.agent-tag').count(), 0, 'the label says agent, so there is no tag');
    assert.equal(await row.locator('.ws-av').count(), 0);
    await capture('scoped-owner-list', '.ws-item .agent-for');
    // Decisions have no row in Tasks (#342); the proposing agent's owner shows in the decision's own details below.
    // The row's open button is `.ws-item`; the status glyph is a second button in the same row (#346).
    await row.locator('button.ws-item').click();
    await page.locator('.wd-activity .agent-for').waitFor();
    assert.equal(await page.locator('.wd-activity .wd-act__item:not(.wd-act__item--message) .agent-tag').count(), 0);
    assert.equal((await page.locator('.wd-activity .agent-for').innerText()).trim(), "Scoped's");
    await capture('scoped-owner-task-details', '.wd-activity .agent-for');
    await page.keyboard.press('Escape');
    await page.locator('#details').waitFor({ state: 'detached' });
    await page.goto(`/projects/${place.id}?open=decision:${proposal.id}`);
    await page.locator('.details .agent-for').waitFor();
    assert.equal((await page.locator('.details .agent-for').innerText()).trim(), "Scoped's");
    await capture('scoped-owner-decision-details', '.details .agent-for');
    await page.keyboard.press('Escape');
    await page.locator('#details').waitFor({ state: 'detached' });
    await page.goto(`/projects/${place.id}/tasks`);
    await page.locator(`a[data-tab="tasks"][href^="/projects/${place.id}/tasks"]`).click();
    await page.getByRole('radio', { name: 'List', exact: true }).click();
    await row.locator('.agent-for').waitFor();
    // The same workspace has a second project with different agent rights. A workspace-keyed
    // owner cache would wrongly reuse the first project's authorized name here.
    // Casey made the task there, so the rail reads "Other owner scope, new activity" for the manager.
    await page.getByRole('link', { name: /^Other owner scope/ }).click();
    await page.locator(`a[data-tab="tasks"][href^="/projects/${elsewhere.id}/tasks"]`).click();
    await page.getByRole('radio', { name: 'Board', exact: true }).click();
    await page.locator(`[data-card-id="${otherTask.id}"]`).waitFor();
    assert.equal(await page.locator(`[data-card-id="${otherTask.id}"] .agent-for`).count(), 0);
    await page.getByRole('link', { name: /^Owner scope/ }).first().click();
    await page.locator(`a[data-tab="tasks"][href^="/projects/${place.id}/tasks"]`).click();
    await page.getByRole('radio', { name: 'List', exact: true }).click();
    await row.locator('.agent-for').waitFor();
    // A response completed under old authority is held while a real grant changes. The stream
    // must fence the held response as well as clear the current label.
    let release!: () => void;
    let held!: () => void;
    // The held read failing (a refusal, an answer that does not name the agent) ends the phase with that cause, not with 15 s of waiting for it.
    let failHeld!: (cause: unknown) => void;
    const gotHeld = new Promise<void>((resolve, reject) => { held = resolve; failHeld = reject; });
    gotHeld.catch(() => undefined);
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let currentRead!: () => void;
    const gotCurrentRead = new Promise<void>((resolve) => { currentRead = resolve; });
    let heldDone!: () => void;
    const gotHeldDone = new Promise<void>((resolve) => { heldDone = resolve; });
    let once = true;
    const pendingHandlers = new Set<Promise<void>>();
    const handlerFailures: unknown[] = [];
    const handlePeople = async (route: Route) => {
      if (!once) {
        const response = await route.fetch();
        assert.equal(response.status(), 200, 'the current authorized people read succeeds');
        const people = await response.json() as { id: string }[];
        try {
          await route.fulfill({ response });
        } catch (cause) {
          // The production scope fence can abort a superseded request while its fixture fetch finishes.
          // Only an already-finished fixture route is expected; every other handler error still fails.
          if (!isFinishedFixtureRoute(cause)) throw cause;
          return;
        }
        if (!people.some((person) => person.id === agent.id)) currentRead();
        return;
      }
      once = false;
      let response!: Awaited<ReturnType<Route['fetch']>>;
      try {
        response = await route.fetch();
        assert.equal(response.status(), 200, 'the people read that is held succeeds');
        const originalPeople = await response.json() as { id: string }[];
        assert.ok(originalPeople.some((person) => person.id === agent.id), 'the held wire answer was genuinely authorized before the deny');
      } catch (cause) {
        failHeld(cause);
        throw cause;
      }
      held();
      await gate;
      try {
        await route.fulfill({ response });
      } catch (cause) {
        if (!isFinishedFixtureRoute(cause)) throw cause;
      }
      heldDone();
    };
    const peopleHandler = (route: Route) => {
      const pending = handlePeople(route);
      pendingHandlers.add(pending);
      void pending.then(() => pendingHandlers.delete(pending), (cause: unknown) => {
        handlerFailures.push(cause);
        pendingHandlers.delete(pending);
      });
      return pending;
    };
    // The page can be revalidating when the tab comes back: a stream event's revalidation, or the Tasks view's own refresh of a moment ago,
    // which a loaded machine draws out. The owners hook is then not mounted and listens to nothing, and the read it makes once the
    // revalidation ends is answered from the space read that revalidation made (#1109), so no request goes out at all. A focus sent then
    // never produced the read this phase holds (#1624: "authorized answer held" timed out in a full run, never alone). Put the page in
    // that state here, so every run has it, and send the focus only once the hook is live again: its label is drawn only while it is idle
    // with an answer, and a label drawn on two frames running means its listeners are on.
    const spaceShell = `**/api/v1/projects/${place.id}/space-shell`;
    const slowShell = async (route: Route) => { await new Promise((resolve) => setTimeout(resolve, 1500)); await route.continue(); };
    await page.route(spaceShell, slowShell);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction((id) => !document.querySelector(`[data-work-id="${id}"] .agent-for`), task.id);
    await page.unroute(spaceShell, slowShell);
    await page.route(endpoint, peopleHandler);
    try {
      await fixturePhase(page.waitForFunction((id) => {
        const frames = window as unknown as { labelFrames?: number };
        frames.labelFrames = document.querySelector(`[data-work-id="${id}"] .agent-for`) ? (frames.labelFrames ?? 0) + 1 : 0;
        if (frames.labelFrames < 2) return false;
        window.dispatchEvent(new Event('focus'));
        return true;
      }, task.id), 'owners live again after the revalidation');
      await fixturePhase(gotHeld, 'authorized answer held');
      await removeFromSpace(owner, place.id, casey);
      await page.waitForFunction((id) => !document.querySelector(`[data-work-id="${id}"] .agent-for`), task.id);
      await fixturePhase(gotCurrentRead, 'delivered current answer without agent');
      release();
      await fixturePhase(gotHeldDone, 'held answer handler finished');
      // Remove this fixture only after releasing its old real answer. Drain every actual
      // callback explicitly instead of waiting on Playwright's separate internal route latch.
      await fixturePhase(page.unroute(endpoint, peopleHandler), 'people fixture removed');
      const outcomes = await fixturePhase(Promise.allSettled([...pendingHandlers]), 'people callbacks drained');
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected' && !handlerFailures.includes(outcome.reason)) handlerFailures.push(outcome.reason);
      }
      if (handlerFailures.length) throw new AggregateError(handlerFailures, 'People fixture callbacks failed');
    } finally {
      // A failed assertion must still release the real old answer before context cleanup.
      release();
    }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction((id) => !document.querySelector(`[data-work-id="${id}"] .agent-for`), task.id);
    assert.equal(await row.locator('.agent-for').count(), 0, 'an old authorized response cannot reintroduce the relation');
    // The same live document signs into a guest account after permissions changed.
    await page.evaluate(() => { (window as unknown as { sameDocument: boolean }).sameDocument = true; });
    // The name at the foot of the sidebar opens Settings and Sign out is in its Account section (#1419): router navigation, the same document.
    await page.getByRole('link', { name: /Scoped Manager, Settings$/ }).click();
    await page.getByRole('link', { name: /^Account/ }).first().click();
    await page.getByRole('heading', { name: 'Account', exact: true }).waitFor();
    await page.locator('form[action="/sign-out"] button').click();
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    await page.getByLabel('Email').fill(guest.email); await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    // A space the guest has not opened yet reads "Owner scope, new".
    await page.getByRole('link', { name: /^Owner scope/ }).first().click();
    await page.locator(`a[data-tab="tasks"][href^="/projects/${place.id}/tasks"]`).click();
    await page.locator(`[data-card-id="${task.id}"]`).waitFor();
    assert.equal(await page.locator(`[data-card-id="${task.id}"] .agent-for`).count(), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { sameDocument: boolean }).sameDocument), true);
    assert.equal((await context.request.get(`/api/v1/workspaces/${ws.id}/members`)).status(), 403, 'guest cannot request the roster');
    await grant(owner, place.id, casey, 'contributor');
    await page.locator(`[data-card-id="${task.id}"] .agent-for`).waitFor();
    assert.equal((await page.locator(`[data-card-id="${task.id}"] .agent-for`).innerText()).trim(), "Scoped's", 'guest sees only project-authorized identity');
    const evidence = process.env.FLUX_E2E_EVIDENCE_DIR;
    if (evidence) { mkdirSync(evidence, { recursive: true }); await page.screenshot({ path: join(evidence, '339-scoped-agent-owner-board.png'), fullPage: true }); }
  });
