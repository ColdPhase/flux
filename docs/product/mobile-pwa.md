# Mobile and tablet PWA

**Accepted founder requirement, 27 September 2026 (F-010).** Flux must be a
first-class mobile workspace as well as a desktop application. Android phones
and tablets, iPhones and iPads are required product targets. Users must be able
to install Flux as a PWA, launch it from their home screen, collaborate comfortably
with touch, and receive authorized Web Push notifications. This is part of the
complete application release; agents choose and review the implementation without
waiting for founder approval.

**Founder direction [#266](https://github.com/ColdPhase/flux/issues/266) item 10,
2026-10-05:** "we do not need a real iPhone etc." The product requirement above is
unchanged; only its evidence changes. MOB acceptance uses browser emulation in
Docker plus documented platform requirements from dated primary sources (see
[Acceptance evidence](#acceptance-evidence)). Physical Android, iPhone and iPad
sessions are optional extra evidence and never a release gate. No Android
Emulator or iOS Simulator is needed either (#266 item 6).

This supplements the original [foundation](FLUX-FOUNDATION.md), especially areas
8.1–8.16 and the design/attention principles. Preserve that original document.
Include mobile use in persona journeys, architecture, design proposals, the
coverage matrix, task contracts and final integrated verification from the start.

The later [F-015 adaptive-workspace contract](../design/adaptive-workspaces.md)
extends this to a continuous small-phone → tablet → desktop → 4K/ultrawide
experience. ADAPT-1–ADAPT-5 and [#151](https://github.com/ColdPhase/flux/issues/151)
add useful wide-screen capacity and cross-layout continuity without reducing any
MOB criterion. The final design (#336) owns integrated UX; #20 remains responsible for mobile
installation, interaction and notification evidence.

## Required outcomes

| ID | User-visible outcome | Acceptance evidence |
| --- | --- | --- |
| MOB-1 | Install and launch Flux on Android, iPhone and iPad; recognizable icon/name, standalone window, stable identity and deep links | Manifest, icons and service worker meet each platform's documented install requirements; in emulation, the standalone display mode, cold launch, login/session recovery and reopening the correct project from a link |
| MOB-2 | Productive layouts on phones and tablets, in portrait, landscape and tablet split view | Real content and all key journeys at emulated phone/tablet viewports. Includes a simulated on-screen keyboard: the viewport shrinks by about 40–50% while a field has focus, and the field, Send and draft must survive (see [Acceptance evidence](#acceptance-evidence)). Also safe-area insets, rotation, zoom and touch. No clipped composer or actions, no accidental page-wide scrolling, and no focus zoom: editable controls are at least 16 px on coarse pointers. |
| MOB-3 | Full mobile collaboration: capture, conversations, files, projects, tasks, decisions, search, maps and agent results | Integrated phone/tablet journeys with real persisted data, including opening a notification and continuing the linked work |
| MOB-4 | Relevant push notifications with consent and user control | Subscribe, deliver with app backgrounded/not open, open the intended authorized item, mute/unsubscribe, reject permission, expire a subscription and recover delivery without duplicate notifications; delivery through the push mock and a real push service endpoint, and Apple/Chrome display rules met as documented |
| MOB-5 | Recover safely from weak connectivity, suspension and updates | Preserve drafts, show pending/failed state, reconnect without double submission or data loss, and upgrade the service worker without losing in-progress input |
| MOB-6 | Self-hosting includes mobile installation and push operations | Documented HTTPS deployment, origin/subpath handling, push configuration, required outbound connectivity, diagnostics and end-to-end delivery from a self-hosted instance |
| MOB-7 | Mobile quality is verified independently before release | A dated engine/viewport/input matrix that includes the simulated on-screen keyboard, a documented-requirements checklist with dated sources (WebKit/Apple focus-zoom and keyboard behaviour, Chrome `interactive-widget`), observable journey evidence, a separate visual review and interaction/accessibility testing. Physical-device results are optional. |

## Acceptance evidence

Founder direction #266 item 10, 2026-10-05. Each MOB criterion closes on two
kinds of evidence, both tied to the tested commit:

1. **Emulation in Docker.** Chromium and WebKit through Playwright at the
   [adaptive matrix](../design/adaptive-workspaces.md#viewport-and-input-verification-matrix)
   phone/tablet viewports, with touch, coarse pointer, device scale factor,
   rotation, reduced viewport height, safe-area insets and the standalone
   `display-mode` path where the engine can apply it (otherwise a forced test
   flag on the same code path). The manifest and service worker are served over
   HTTPS; push goes through the existing push mock and, for transport, a real
   push service endpoint (the [fixture](../development/mobile-push-verification.md)'s
   desktop provider path). Record engine versions, viewport, scale and throttling.
   **The on-screen keyboard is simulated** (founder decision by @Zamojski5 on
   #268, 2026-10-05). While a field has focus, the test shrinks the viewport the
   way a phone keyboard does, by about 40–50% of the height at 390×844 and on a
   tablet. It does this through a viewport or CDP device-metrics change, with the
   matching `visualViewport` resize and scroll events. It then checks:
   - the focused field and the composer's Send stay visible and tappable above
     the keyboard, and nothing the person needs is hidden behind it;
   - the draft, the scroll position and the selection survive opening and
     closing the keyboard;
   - focusing does not zoom the page: every editable control (`input`,
     `textarea`, `select`, `contenteditable`) computes at least 16 px on a coarse
     pointer. iOS Safari is reported to zoom into a smaller focused field; this
     is a report, not a vendor statement (see the focus-zoom row below).

   This is recorded as emulation. Chromium's `interactive-widget=resizes-content`
   shrinks the layout viewport, but iOS Safari does not support it (MDN
   browser-compat-data, retrieved 2026-10-05). So the iPhone behaviour also needs
   the keyboard and focus-zoom rows under
   [Documented platform requirements](#documented-platform-requirements-266-checked-2026-10-05),
   plus the app's handling of `visualViewport`.
2. **Documented platform requirements.** A checklist that maps each Apple,
   Android/Chrome and standards requirement below to the Flux code or test that
   meets it, with dated primary sources. Observations, vendor statements and
   inferences stay labelled separately.

Emulation does not run iOS Add to Home Screen, OS permission prompts or OS
notification display; Chrome calls device mode "a first-order approximation".
The founder accepts that residual risk. The documented requirements cover these
steps. A later physical report that contradicts them reopens the affected
criterion. Physical sessions remain useful extra evidence, recorded with exact
device/OS/browser versions; they are never a release gate.

**Existing physical evidence.** [#20 session 1](https://github.com/ColdPhase/flux/issues/20),
2026-10-05, `main` `fdb70955`: Android Chrome installed, `fcm.googleapis.com`
subscription, provider 201, display not recorded. iPhone Home Screen app installed,
`web.push.apple.com` subscription, provider 403 (the fixture signed with
`mailto:…@example.test`; #263 now signs with its https origin and warns about
contacts Apple may refuse). iPad not tested. This is retained evidence, not a blocker.

## Interaction and layout

- Design navigation, panels, conversations and primary actions for reach and touch.
  A map/canvas has useful touch gestures and an accessible alternate route to its
  objects; dragging or hovering cannot be the only way to do essential work.
- Choose layouts from available space. Use the tablet area for useful parallel
  context and collapse panels deliberately on phones. Maintain reading position
  and draft state across rotation, pane changes and background/foreground changes.
- Support the virtual keyboard, browser chrome changes, safe-area insets, text
  enlargement and reduced motion. Keep focused fields and send/confirm actions
  visible. Aim for at least 44 CSS px touch areas for primary actions.
- Check 320/360/390 CSS px phone widths, wider phones and 768/1024 CSS px tablet
  layouts, plus split-view widths, in emulated touch contexts. Use the broader
  [adaptive viewport/input matrix](../design/adaptive-workspaces.md#viewport-and-input-verification-matrix),
  including landscape/short heights, real text enlargement and intermediate
  widths. Samples do not replace continuous adaptation checks.
- Measure startup, long-list rendering, scrolling, reconnection and key input
  under recorded CPU and network throttling that approximates low-end phones
  (throttling is relative to the host, so record the host). Agents record useful
  performance budgets with measurements; a desktop screenshot is insufficient.

## Installation, offline behavior and updates

Provide the manifest, appropriate icons, install guidance, service worker and
secure deployment needed by the supported platforms. Feature-detect installation
and notification capabilities. Give platform-appropriate steps when the browser
cannot expose an install button.

Define a safe offline policy: an understandable disconnected view, durable drafts
and explicit pending operations. Server collaboration and agent execution resume
when connectivity returns. Avoid duplicate writes after retries. State what data
is retained on the device; partition it by account/workspace and clear sensitive
cached data on logout. Recheck server permissions when reconnecting or following
a deep link. Handle storage eviction and service-worker/schema upgrades explicitly.

**First-install update identity, 2026-10-11 (#380 bounded repair).** Actual WebKit
registration at `216f0018` briefly exposed its first installed worker as both
`registration.waiting` and the current controller, then activated it. The earlier
installed-plus-controller predicate falsely announced an update over phone
controls. The peer-accepted correction offers only an installed actual waiting
worker distinct from the current controller; stale waiting announcements clear
when that worker leaves waiting. Existing waiting updates, genuine changed-version
updates in each tab, explicit one-time Reload and draft preservation remain
required in Chromium and WebKit. No worker blocking or visual token change is
part of this correction.

**Update prompt placement, 2026-10-22 (#20 partial slice).** The prompt was a layer
pinned to the top of the window. On a phone it covered the header, so in WebKit
`test_settings` test_07 (Back) failed once with `div.pwa-update` intercepting every tap for
30 s (independent #452 review). The final design draws no update prompt; it follows the
offline banner: a card that takes its own room and never covers content. Contract:

- The prompt is a row above the shell, signed in or not. It publishes its height
  (`--pwa-update-h`), and the shell, the sign-in page and the error page give up exactly
  that much, so no header, Back, dock, Create or composer control is ever under it, at
  any width or text size, and the page does not scroll because of it.
- It pads its own top safe-area inset; while it is shown the shell below does not add the
  inset again. Emulation cannot apply insets, so this is **device** only.
- **Later** puts it away for this document and leaves the worker waiting; **Reload** is
  the only action that activates the update. A newer waiting worker, or a new document,
  offers it again. Nothing activates an update by itself.
- A first install, a second tab and a second profile offer nothing (unchanged, #380).

Browser evidence: `app/tests/ui/test_update_prompt.py` (Chromium and WebKit through
`FLUX_UI_BROWSER`) runs with service workers active and a waiting worker, and asserts that
real taps reach Back, the section links, the main places, the project views and the
composer while the prompt is on screen. It also checks that nothing is under the prompt, on
a phone, at 320 px with large text, on a computer and on the sign-in page. A negative control
restores the old layer and expects the check to fail. Dismissal and the first-load cases are covered there too.

## Push, privacy and operations

Ask for notification permission after a clear user action and explain the useful
events it enables: mentions/replies, assigned work, decisions and agent outcomes.
Users control categories, quiet periods and projects. Keep an in-app notification
inbox usable when push is unavailable, denied or disabled by the operating system.

Persist subscriptions per user/device with authorization, revocation and expiry.
Authorize the event recipient at delivery time and the target again when opened.
The person chooses what the lock screen shows: the text by default, or only who and
where with **Hide previews** ([Lock-screen privacy](#lock-screen-privacy)). Never send
private project text to a user whose access was removed. Protect subscription endpoints against
cross-account changes and forged requests; bound retries and remove dead endpoints.
Treat subscription endpoint URLs/keys as sensitive configuration.

Self-hosted deployments need documented HTTPS and outbound access to the relevant
browser push services. Show operational delivery failures and permission states.
An accepted send is not proof that an OS displayed a notification; power/network
policies and user settings affect delivery. The agent runtime executes server-side
or in its supported runtime and must survive the mobile web app being suspended.

### While Flux is open (#1243)

Founder report and direction (Hubert, 2026-11-10 and 2026-11-12,
[#1243](https://github.com/ColdPhase/flux/issues/1243)): in v0.2.0 nothing told a person
that someone wrote to them or called while Flux was open elsewhere, and nothing led
anyone to turn push on. The rules below are the contract; the card is drawn in the
[final design](../design/final/README.md#notices).

- **An in-app notice** is a card of its own (bottom right on a computer, top under the
  safe area on a phone), separate from the Undo toasts. One at a time: the newest
  replaces the older, and several from one place are grouped ("3 new messages in Tool
  library"). It stays about 6 s, pauses while hovered or focused, and has Close. A call
  notice with **Join** stays until the call ends or the person closes it.
- **What decides it is the server's**, the same as push: the notification generator
  stores the Inbox row and, when the person's level lets that reason interrupt, it is
  not muted, and it is not quiet hours, it also records one `<source>.notice.v1` event
  for that person alone on the live stream ([notifications](../development/notifications.md)).
  The open tab reads that one item and shows it. There is no new polling: an idle tab
  stays at 0 requests a minute (#862).
- **The tab decides only where you are.** No notice for the place on screen (the space
  or the direct message you are in, while the tab is visible), and none for your own
  actions (the actor is never notified). Something that arrived while the tab was hidden
  is not shown later as a notice; push and the Inbox have it. How old a notice is, is
  measured on the server's clock (against the freshest event the tab has seen), never on
  the device's.
- **Push follows the same rule: none for the place being read** (founder report, Hubert, 2026-11-21, [#1643](https://github.com/ColdPhase/flux/issues/1643):
  on the phone, push kept arriving for the space that was open and being read). Safari has no invisible push (every push event must show a
  notification), so the service worker cannot hide one: the server does not send it. A tab that shows a space or a direct message, in a visible
  window that the person uses, reports it: `PUT /api/v1/reading` with a tab id and the place, once the place has settled for 1.2 s and every 20 s while it is
  on screen (a report that says the same as the last waits 10 s after it, so a busy conversation costs a few reports a minute), and with no place when the
  window goes to the background, the page is hidden or closed, the place is left, or nobody has used the window (pointer, keys, touch, scroll) for 5 minutes:
  a computer left showing a space does not keep the phone quiet. The report is authorized like the place itself (a place the person
  cannot read is not found) and is told to the worker through `pg_notify` (`flux_reading`); nothing is stored. The worker keeps who reads what in memory
  for 45 s after a tab's last report (a closed tab or a lost network stops counting by itself), and a `push.send` job for a **message-like** notification
  (a message, a reply, a mention, a question, a direct message) of the place a tab shows is skipped with the reason "the recipient is reading this place".
  A call, an assigned task, a review, an approval and an invitation are still pushed; so is every message after the person went to the background or
  to another place, and a message to another person. A space shown to its end also moves the person's return point (Home's "New messages", [#1650](https://github.com/ColdPhase/flux/issues/1650)).
- **Accessible.** `role=status`, announced politely; it never takes focus, never covers
  the composer, Send or an open dialog, and is instant with reduced motion.
- **Sound** (founder decisions, Hubert, 2026-11-12 and 2026-11-13, #1419 item 18): one switch,
  **Sounds**, in its own card in Settings › Notifications, **on** by default. It covers a soft
  tone for a direct message, a mention or a question to you and one soft two-note chime for a
  direct call invitation (#1223, F-039). An open tab plays a sound only with a new notice card,
  so it follows the level and quiet hours, and a burst that joins the card shown does not sound again.
  Never a loop, never for a call started in a space, never for a reply or a new message in a space.
- **The tab and the app** (founder decision, 2026-11-12). The tab title gets "(N)" and
  the favicon a dot (`/icons/icon-dot.svg`) while unread notifications wait that would
  notify you under your level (direct messages, mentions, questions, tasks, call
  invitations… at Only what needs me; every reason at Everything; none at Nothing),
  counted among your newest 100 unread Inbox items (`notifying` on `GET /api/v1/needs-you`, read
  with the sidebar's count, so no new request). The installed app shows the same number
  with `navigator.setAppBadge` where the engine supports it. Reading the items clears it.
- **Asking for push.** After the first direct message, mention or question to you
  arrives (seen as a notice, or in Home's waiting items), Home shows one dismissible
  card, last on the page, once: "Get notified when someone writes to you or calls ·
  Turn on · Not now" ([drawn](../design/final/README.md#asking-for-notifications)).
  **Turn on** calls `Notification.requestPermission()` directly from the tap, before any
  other await. It shows only while the browser has not been asked (`default`), the server
  can push, and no Not now was given in the last 14 days (remembered per person in this
  browser). Block shows how to allow notifications again in the browser or system
  settings. On iPhone and iPad in Safari, the card first explains Add to Home Screen with
  its steps; the Home Screen app then makes the offer. Android adds Install Flux where the
  browser offers installation. The same offer, with the same conditions, sits in the call
  strip's invitation when someone invites you to a call (#1223), and needs no earlier
  message.

**What triggers what.** One table for the in-app notice, push and the count on the
tab and the badge. The level is the lowest level that interrupts: "Everything" includes
everything "Only what needs me" does; "Nothing" interrupts for none of them. Quiet hours
hold the notice, the sound and push alike; the Inbox always keeps the row.

| What happens | Reason | Interrupts at |
| --- | --- | --- |
| A direct message to me | `dm` | Only what needs me |
| A mention of me | `mention` | Only what needs me |
| An answer to a question I asked (#1424 decision 1) | `mention` ("Ada answered you in Tool library") | Only what needs me |
| A question to me (`@me …?`, or an agent's question card) | `question` | Only what needs me |
| A task assigned to me, waiting for me, or able to continue | `assigned` | Only what needs me |
| A task of mine reaching its due date (`dueOn`) | not yet a notification: the date shows on the task and in My tasks | Only what needs me, once it is one |
| A decision about my work, or one my agent proposed | `review` | Only what needs me |
| My agent waiting for my OK | `approval` | Only what needs me |
| My agent finished a task ("Done: #4 …" in its chat) | not yet a notification: the chat is unread (its name is bold in Messages) | Everything, once it is one |
| A reply in a conversation I am part of | `reply` | Everything |
| A new message in a space I am in (one that opens a conversation) that does not name me (C-65, #1550) | `message`: push and notice only, never an Inbox item, never email | Everything |
| A call started in my space ([F-039](live-collaboration.md), #1223) | the call's notice | Notice at Only what needs me; push at Everything |
| An invitation to a call | `invitation` | Only what needs me (with the chime) |
| Being added to a space | not yet a notification | Only what needs me, once it is one |

## Platform research and release gate

Record exact tested engine versions and the platform versions each documented
requirement applies to. Cover current and previous major iOS/iPadOS releases and
representative supported Android phone/tablet environments at release time, plus
desktop regression checks. Choose a documented minimum supported baseline based
on documented capabilities and tests. Installation and OS notification delivery
are accepted on the documented requirements plus emulation
([Acceptance evidence](#acceptance-evidence)); real devices are optional.

Research checked 27 September 2026; these are documentation observations, not
Flux implementation or device-test results:

- [MDN installation guide](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable),
  updated 7 September 2026: installation behavior varies by platform; the
  `beforeinstallprompt` mechanism is unavailable on iOS. Flux needs an iOS-specific
  installation path as well as browser-provided prompts where supported.
- [MDN Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API):
  subscriptions and service-worker push events are separate from the visible app.
  Recheck the current compatibility information before selecting the release baseline.
- [WebKit's introduction of iOS/iPadOS Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/),
  **historical baseline, 16 February 2023**: iOS/iPadOS 16.4 introduced Web Push
  for home-screen web apps, with permission requested through user interaction.
  This historical source does not prove today's device compatibility; verify the
  current supported releases and install/permission path against current
  documentation before shipping (sources checked 2026-10-05 below).

### Platform facts used by the PWA/Web Push foundation (#41)

Checked 27 September 2026 while implementing [#41](https://github.com/ColdPhase/flux/issues/41).
These are vendor documentation statements plus our inferences, not device results.

- **iOS/iPadOS need a Home Screen web app.** Apple's
  [Sending web push notifications in web apps and browsers](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
  (vendor documentation) says web push is available to "Home Screen web apps in
  iOS 16.4 or later" and to Safari 16 on macOS 13+. *Inference:* in an iPhone/iPad
  Safari tab the client shows add-to-Home-Screen guidance instead of a push button.
- **Permission follows a gesture.** The same Apple page says to let the user grant
  permission "with a gesture, such as clicking or tapping a button" and to call the
  subscription method "immediately from the gesture's event handler". MDN's
  [`Notification.requestPermission()`](https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static)
  (modified 11 June 2025) also says to request it in response to user interaction.
  Flux's click handler calls `enablePushNotifications()` directly, and that function
  reaches `requestPermission()` before any other `await` (`push.ts:95-97`). This is a
  Flux implementation choice, not a vendor requirement. It subscribes only after the
  prompt resolves to `granted`. *Observed* in #20 session 1
  (2026-10-05): an installed iPhone Home Screen app returned a `web.push.apple.com`
  subscription through this flow.
- **VAPID limits.** Apple's page states the JWT audience must be the push service
  origin, the expiry at most one day ahead, the public key must match the one given to
  `PushManager.subscribe`, and senders should not refresh the JWT more than once per
  hour. The worker signs 12-hour tokens and reuses them per push service origin.
- **Outbound access.** Apple asks restricted networks to allow `https://*.push.apple.com`.
- **Observed in Docker (Playwright 1.63.0, headless Chromium):** the service worker
  registers and controls the page over HTTPS with a self-signed certificate
  (`--ignore-certificate-errors`), offline navigation shows the fallback page, and
  `Notification.permission` starts as `denied` in headless mode, so real permission
  and OS delivery cannot be shown there.

### Documented platform requirements (#266, checked 2026-10-05)

Retrieved 2026-10-05 for the [acceptance evidence](#acceptance-evidence). Vendor
or standards statements unless marked as a report or an inference.

- **On-screen keyboard, Chrome on Android.** [Prepare for viewport resize behavior changes coming to Chrome on Android](https://developer.chrome.com/blog/viewport-resize-behavior)
  (last updated 2022-10-28): from Chrome 108, "If you don't include
  `interactive-widget` in the viewport meta tag, Chrome will use the default
  behavior, which is `resizes-visual`". `interactive-widget=resizes-content`
  restores the earlier behaviour. Flux: `app/apps/web/index.html` sets
  `interactive-widget=resizes-content`; the simulated keyboard is
  `test_phone_shell.py` test_11 (#267).
- **On-screen keyboard, iPhone and iPad.**
  - Support: [MDN browser-compat-data, `interactive-widget`](https://github.com/mdn/browser-compat-data/blob/main/html/elements/meta/name/viewport/interactive-widget.json)
    (retrieved 2026-10-05) lists `chrome_android` 108, `firefox_android` 133 and
    `safari` `false`; `safari_ios` mirrors Safari. So iOS keeps the layout
    viewport while the keyboard is up.
  - Apple guidance: the HIG's [Virtual keyboards](https://developer.apple.com/design/human-interface-guidelines/virtual-keyboards)
    (page change noted 2025-06-09, retrieved 2026-10-05) says "Using the layout
    guide also helps you keep important parts of your interface visible while
    the virtual keyboard is onscreen".
  - Flux: on touch screens, the app follows `visualViewport` while the keyboard
    is up (`AppLayout.tsx`, #267). This is an inference from the support data;
    it is unverified on a physical iPhone.
- **Focus zoom on iOS (report).** No Apple or WebKit statement about zooming into
  focused fields below 16 px was found (searched 2026-10-05). The 16 px threshold
  is a widely reported WebKit behaviour, so treat it as a report and an
  inference, not a vendor requirement.
  - The HIG's [Text fields](https://developer.apple.com/design/human-interface-guidelines/text-fields)
    (page change noted 2023-06-05, retrieved 2026-10-05) asks to "match the size
    of a text field to the quantity of anticipated text".
  - Flux: a coarse-pointer rule sets every editable control to at least 16 px
    (`ui/ui.css`), and `test_phone_shell.py` test_12 checks it on six screens.
- **Apple Web Push.** [Sending web push notifications in web apps and browsers](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
  (undated page): web push for "Home Screen web apps in iOS 16.4 or later";
  permission through a gesture, subscribing "immediately from the gesture's event
  handler"; Safari "doesn't support invisible push notifications" and revokes
  permission if a push is not shown at once; allow `https://*.push.apple.com`;
  the VAPID public key must match the subscription's; refresh the JWT at most hourly.
  A 403 `BadJwtToken` means the JWT is missing, signed with the wrong key, its
  subject "isn't a URL or `mailto:`", its audience isn't the push service origin,
  or its expiry is more than one day ahead. A 410 means "The device token has expired."
- **Apple VAPID contact, reports.** [Apple Developer Forums 725473](https://developer.apple.com/forums/thread/725473)
  (February 2023): a malformed `mailto: <address>` subject caused `BadJwtToken`.
  [yuvomi v1.66.2 release notes](https://newreleases.io/project/github/ulsklyc/yuvomi/release/v1.66.2):
  Apple refused an `admin@localhost` contact. *Inference* from these and #20
  session 1: use a `mailto:` at a real domain or the public https origin.
  [RFC 8292 §2.1](https://www.rfc-editor.org/rfc/rfc8292#section-2.1) says `sub`
  SHOULD be a `mailto:` or `https:` contact URI.
- **Apple Home Screen apps.** [WebKit, Web Push for Web Apps on iOS and iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
  (16 February 2023): push only after Add to Home Screen; the request must follow
  direct user interaction; the Badging API is available. [WebKit Features in
  Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)
  (15 September 2025): on iOS/iPadOS 26 "every website added to the Home Screen
  opens as a web app" by default, and a manifest is no longer required for that.
- **Android/Chrome install.** [web.dev, What does it take to be installable?](https://web.dev/articles/install-criteria)
  (updated 19 September 2024): HTTPS; a manifest with `name` or `short_name`,
  192 and 512 px icons, `start_url`, a `display` of `fullscreen`, `standalone`,
  `minimal-ui` or `window-controls-overlay`, and no `prefer_related_applications: true`;
  plus an engagement heuristic (one click/tap and 30 seconds).
- **Android/Chrome push.** [Chrome, Web Push Interoperability Wins](https://developer.chrome.com/blog/web-push-interop-wins)
  (2016): Chrome's Web Push relies on Firebase Cloud Messaging, which accepts the
  standard Web Push protocol; with VAPID no GCM/FCM account is needed. [web.dev,
  Subscribing a user](https://web.dev/articles/push-notifications-subscribing-a-user)
  (2016): Chrome requires `userVisibleOnly: true`. #20 session 1 observed an
  `fcm.googleapis.com` endpoint and provider 201 from Android Chrome.
- **Standards.** [MDN Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)
  (modified 28 May 2025): an active service worker is required and push events
  arrive whether or not the page is open. [W3C Push API](https://www.w3.org/TR/push-api/).
  [MDN `display-mode`](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/display-mode)
  (modified 20 April 2026): reports the display mode actually applied, which can
  differ from the manifest's request.
- **Emulation limits.** [Chrome DevTools device mode](https://developer.chrome.com/docs/devtools/device-mode)
  (updated 20 February 2024): "a first-order approximation"; CPU throttling is
  relative to the host. [Playwright emulation](https://playwright.dev/docs/emulation)
  covers user agent, screen, viewport, touch, `isMobile`, scale factor, permissions,
  color scheme, reduced motion and offline.

### Recheck and install sources (#20 closeout, checked 2026-10-30)

Fetched again on 2026-10-30 for the closing pass. Each item is labelled **vendor** (a
vendor or standards statement), **data** (compatibility data), **observed** (seen in
Flux's Docker runs) or **inference** (our conclusion).

- **Chrome install criteria, unchanged (vendor).** [web.dev, What does it take to be installable?](https://web.dev/articles/install-criteria)
  still says "Last updated 2024-09-19". Chrome fires `beforeinstallprompt` only when
  "the web app is not already installed", the user "clicked or tapped on the page at
  least once" and "spent at least 30 seconds viewing the page", the page is served over
  HTTPS, and the manifest has `short_name` or `name`, 192 and 512 px icons, `start_url`,
  a `display` of `fullscreen`, `standalone`, `minimal-ui` or `window-controls-overlay`,
  and no `prefer_related_applications: true`. Flux's manifest meets the manifest part
  (`pwa.test.ts`). The engagement part cannot be met in a test browser.
- **`beforeinstallprompt` (vendor; data).** [MDN, Window: beforeinstallprompt event](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeinstallprompt_event)
  (modified 26 October 2026) marks it "Limited availability". Calling `preventDefault()`
  "prevents the browser displaying its own install UI on some platforms", and `prompt()`
  shows the install dialog and resolves to the user's choice.
  [MDN browser-compat-data `api/Window.json`](https://github.com/mdn/browser-compat-data/blob/main/api/Window.json)
  (retrieved 2026-10-30) lists `beforeinstallprompt_event` in `chrome` 61, mirrored to
  `chrome_android`, `edge` and `webview_android`, and in `samsunginternet_android` 8.0.
  It lists `firefox` and `safari` as `false`, mirrored to `firefox_android` and
  `safari_ios`. `appinstalled_event` is listed in `chrome` 64 and `chrome_android` 57,
  and is `false` in Firefox and Safari.
  *Inference:* Flux keeps the event for its own **Install Flux** button
  (`pwa/install.ts`). On Safari and Firefox, Flux shows written steps instead.
- **iOS and iPadOS Home Screen apps (vendor).** [WebKit Features in Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)
  (15 September 2025): "By default, every website added to the Home Screen opens as a
  web app" on iOS 26 and iPadOS 26, and a web app experience "no longer requires a
  manifest file". Add to Home Screen stays a step the person takes in Safari's Share
  menu. No page can trigger it, so Flux shows "tap Share, then Add to Home Screen".
- **Apple Web Push, unchanged (vendor).** [Sending web push notifications in web apps and browsers](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
  (undated, read through its documentation JSON on 2026-10-30) still says "Add web push
  to Home Screen web apps in iOS 16.4 or later". The other statements are unchanged:
  the gesture rule ("call the push subscription method immediately from the gesture's
  event handler code"), "Safari doesn't support invisible push notifications", allowing
  `https://*.push.apple.com`, the VAPID rules, and 410 "The device token has expired".
  The page does not name iPadOS. *Inference* from the WebKit post of 16 February 2023:
  iPadOS follows iOS.
- **Test tools used as stand-ins (vendor; protocol definitions).** The
  [Chrome DevTools Protocol `ServiceWorker` domain](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/ServiceWorker.pdl)
  (retrieved 2026-10-30) is an "experimental domain". Its
  `deliverPushMessage(origin, registrationId, data)` hands a push message to a
  registration. [`Emulation.setEmulatedMedia`](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/Emulation.pdl)
  takes arbitrary `MediaFeature` name/value pairs, and the definition does not list
  them. Flux's tests use it for `display-mode: standalone`, and the run shows whether
  Chromium applied it (see the map below).

**What stays device-only (inference, accepted under #266 item 10).** These cannot be
run in Docker emulation:

- the real Chrome install dialog and its engagement heuristic;
- Safari's Add to Home Screen;
- OS permission prompts and notification display, including a tap on a real notification
  (the tests call the worker's own tap logic, `notificationTarget()`);
- safe-area insets and the iOS keyboard.

The rows below map each of these to the code that meets the documented rule.

### Requirement-to-evidence map (#20, MOB-7)

Code and test references were checked on `main` `a9157027` on 2026-10-10 (no change to the cited paths since `ecdceb95`). Vendor
sources are the ones listed above (retrieved 2026-10-05, not fetched again). Status:
**emulated** means exercised in Chromium or WebKit emulation in Docker; **code** means
implemented and covered by API or unit tests but not exercised in a browser;
**device** means it needs a real device or OS and is unverified here; **open** means
not implemented or not tested. Each row keeps the labels of its source.

| Requirement (source, type) | Flux code | Test or observation | Status |
| --- | --- | --- | --- |
| Installable manifest: `name` or `short_name`, 192 and 512 px icons, `start_url`, `display: standalone`, no `prefer_related_applications` (web.dev install criteria, 2024-09-19, vendor) | `app/apps/web/public/manifest.webmanifest` | `app/tests/app/pwa.test.ts:25`, `:42` | emulated (manifest only; Chrome's install prompt is not exercised) |
| Apple touch icon 180 px, `apple-mobile-web-app-capable`, manifest link (WebKit, 2023-02-16 and later, vendor) | `app/apps/web/index.html:5,14,16` | `app/tests/app/pwa.test.ts:56` | emulated (markup) |
| Service worker at scope `/` with a fetch handler; `sw.js` served uncached (MDN Push API, 2025-05-28, vendor) | `app/apps/web/src/pwa/register.ts`; `app/apps/web/src/pwa/sw.js:32` | `app/tests/app/e2e/pwa.e2e.ts` scope test; `pwa.test.ts:67` | emulated |
| iOS/iPadOS: web push only for Home Screen web apps, iOS 16.4 or later; Add to Home Screen is the install step (Apple, undated page; WebKit, 2023-02-16, vendor) | `app/apps/web/src/pwa/push.ts:33-34,78`; `NotificationsButton.tsx` (`needs-install` note) | none in a browser | code; Add to Home Screen is **device** only |
| Permission requested from a user gesture (Apple, vendor: "with a gesture, such as clicking or tapping a button"; MDN `Notification.requestPermission()`, 2025-06-11, vendor: request in response to user interaction) | `app/apps/web/src/pwa/NotificationsButton.tsx:49-51` calls `enablePushNotifications()` in the click handler; `push.ts:95-97` calls `requestPermission()` before any other `await` (Flux implementation choice, not a vendor requirement) | `pwa.e2e.ts` counts prompts on load (0). The gesture path is not browser-tested: headless permission starts `denied` | code; the prompt itself is **device** only |
| Subscribe "immediately from the gesture's event handler" (Apple, vendor) | `push.ts:97-110` subscribes after the awaited prompt, not synchronously | observed on an iPhone Home Screen app, #20 session 1 (2026-10-05) | observed; the literal "immediately" wording is **not** met, so it is open for review |
| `userVisibleOnly: true` required by Chrome (web.dev, 2016, vendor) | `push.ts:109,142` | observed: Android Chrome `fcm.googleapis.com` subscription and provider 201 (#20 session 1) | observed |
| A push must show a notification at once or Safari revokes permission (Apple, undated, vendor) | `app/apps/web/src/pwa/sw.js:74-86` (every `push` calls `showNotification`) | `push-browser.e2e.ts` closed-app test: the worker's real encrypted push, decrypted with the subscription keys and handed to the service worker through DevTools `deliverPushMessage` with no Flux window open, makes the handler call `showNotification` once with the server's title, body and tag | emulated (the handler's call); *observed* 2026-10-30: headless Chromium refuses the display itself ("No notification permission has been granted for this origin") even after `grantPermissions`, so display is **device** only |
| VAPID: `aud` is the push origin, `exp` at most one day ahead, `sub` a `mailto:` or https URI, public key matches (Apple, vendor; RFC 8292 §2.1) | `app/packages/core/src/push/config.ts:87-88,103-105` (subject validation and reachability warning); worker reuses its JWT per origin | `app/tests/app/push.test.ts:40`, `:63`; a 403 on 2026-10-05 before #263 changed the subject | code and API tests; FCM accepted (201); the iPhone 403 is not re-observed since #263 |
| A `404` or `410` from a push service removes the subscription; `503` is retried, `400`/`403` are not (Apple, vendor; worker behaviour) | `app/packages/core/src/push/delivery.ts:96-103` | `app/tests/app/push.test.ts:189`, `:254` | code and API tests |
| Outbound HTTPS to the push services (`*.push.apple.com`, `fcm.googleapis.com`) (Apple, vendor) | `docs/development/containers.md:256-257`; `app/apps/worker/src/push/public-lookup.ts` | `app/tests/app/push-public-lookup.test.ts:37`, `:52`, `:70` | documented and API-tested; FCM transport observed |
| Standalone detection with `display-mode` (MDN, 2026-04-20, vendor) and `navigator.standalone` (iOS Home Screen apps) | `app/apps/web/src/pwa/install.ts` `isStandalone()` (`standalone`, `fullscreen`, `minimal-ui` or `navigator.standalone`), used by the install row and the iOS push note | `app/tests/ui/test_pwa_device.py` test_06–test_08 (Chromium and WebKit): with the forced `navigator.standalone` flag, a cold launch at the manifest's `start_url` restores the session and offers no install; a link reopens that project; signed out, the link goes through `/sign-in?next=` and then opens that project | emulated with a forced flag; *observed* 2026-10-30: Chromium's `Emulation.setEmulatedMedia` did not apply `display-mode: standalone`, so the real display mode is **device** only |
| Install guidance where the browser offers no install button, and the browser's prompt where it does (contract, MOB-1; MDN `beforeinstallprompt`, 2026-10-26, vendor) | `app/apps/web/src/pwa/install.ts` keeps `beforeinstallprompt` from startup (`main.tsx`); `InstallFlux.tsx` is the last row of the Settings → Appearance card ("Install Flux", or "Flux on this phone" in This phone), so a late offer moves no other row. It is laid out like other settings rows, with the text on the left and a compact **Install Flux** button on the right that calls `prompt()` from the click. iPhone and iPad Safari get Share → Add to Home Screen at body size, said once, where the person is (#1424): in Notifications › "On this device" while the server can push, where notifications are turned on and the note never says "see below"; the install row says it only where that row is absent (a server that cannot push). Android without an offer gets the browser menu. The outcome is announced in a status line that exists empty first, and the focus moves to it. A dialog that fails to open leaves the button working, with a message. Installing through the browser menu (`appinstalled`) retitles the row "Flux is installed". Nothing shows once Flux runs installed. | `test_pwa_device.py` (Chromium and WebKit) covers: no row without an offer on a computer; an offer that is held (`defaultPrevented`), asks nothing until Enter, opens one dialog and moves no row; dismissal, a failing `prompt()` and `appinstalled`; iPhone, iPad (both user agents), and Android with and without an offer | emulated (the browser fires no real offer in a test, so the event is dispatched with the browser's shape); the real install dialog and Add to Home Screen are **device** only |
| Editable controls at least 16 px on a coarse pointer (WebKit report, not an Apple statement) | `app/apps/web/src/ui/ui.css:116` (`.ui-input`) | `app/tests/ui/test_phone_shell.py` `test_12`, six routes | emulated on six routes; other routes **open** |
| Simulated keyboard keeps the field and Send visible; the app follows `visualViewport` (contract; MDN browser-compat `interactive-widget`, 2026-03-26: Safari unsupported) | `app/apps/web/index.html:5`; `app/apps/web/src/app/AppLayout.tsx:263` | `test_phone_shell.py` `test_11` (Chromium and WebKit lanes) | emulated; the iOS keyboard is **device** only |
| Safe-area insets (MDN `env()`, 2026-09-12, vendor) | `index.html:5` (`viewport-fit=cover`); `app/apps/web/src/app/app.css:13,40,48` | none; emulation cannot apply insets | code; **device** only |
| Offline: an understandable offline page; API responses never cached (contract, MOB-5) | `sw.js:32-54`, `sw.js:38` (`/api` bypass) | `pwa.e2e.ts` offline test | emulated |
| Update: the new worker waits, the app asks, one reload on confirmation, and an unsent draft survives it (contract, MOB-5) | `app/apps/web/src/pwa/register.ts`; `app/apps/web/src/pwa/UpdatePrompt.tsx`; drafts in `composer/draft.ts` | `pwa.e2e.ts` update test; `pwa-update.e2e.ts`; `test_update_prompt.py` (placement, reach, dismissal) and test_10: a draft typed on a phone is still in the composer after **Reload** hands the page to the new worker; a negative control on the same page shows the draft is gone when its saved copy is removed | emulated (Chromium and WebKit) |
| Lock-screen privacy: generic title unless the server sent a full preview; tap-time recheck through `GET /api/v1/inbox/:id` (contract, #41) | `sw.js:72`, `sw.js:96-107`, `sw.js:112` | `push.test.ts:222` and `:246` (recheck and expiry, API level); `push-browser.e2e.ts` closed-app test runs the worker's own `notificationTarget()` in Chromium: the authorized item's address, which then opens the message, and the start page after the reader is removed from the workspace | emulated (tap logic; a real notification click is **device** only) |
| Hide previews: the payload says only who and where, for every kind of notice (contract, [#1346](https://github.com/ColdPhase/flux/issues/1346), [what a notification shows](#what-a-notification-shows)) | `packages/core/src/push/delivery.ts` (`buildPushPayload`); `packages/core/src/notifications/generate.ts` (`hiddenNotificationTitle`); the switch in `NotificationSettings.tsx`; `sw.js` shows a hidden title and no body | `notification-hide-previews-core.test.ts` runs the real generator and delivery for each kind (direct message, mention, question, reply, task, decision, agent waiting, invitation, call) and searches the payload for the content; `hide-previews.test.ts` decrypts what the push service receives for a direct message, a mention, a task and a call, on and off, and checks the switch persists; `sw-push-preview.test.ts` runs the service worker's push handler on a full, hidden, generic and broken payload; `test_notifications.py` test_13 toggles it in Settings and reloads | emulated (the push service is a mock; what a phone's lock screen then draws is **device** only) |
| Denied or revoked permission keeps the inbox usable (contract, MOB-4) | `NotificationsButton.tsx` `MESSAGES.denied` and `unsupported` | `push-browser.e2e.ts` denied test: the browser's real `denied` state, Settings says notifications are blocked and offers no button, and the new message's in-app notification (`/inbox/:id`) opens it; `push.test.ts:315` (push unavailable) | emulated (Chromium) |

**Status at the #20 closing pass (2026-10-30).** The map's earlier open rows now have
emulated evidence: install guidance and the browser's install offer, the standalone cold
launch, deep links and sign-in recovery (MOB-1); the browser's refused permission, a push to a
closed app and its tap logic (MOB-4); a draft across a service-worker update (MOB-5). The
operator walk-through is [Phones, tablets and push notifications](../operations/mobile-and-push.md)
(MOB-6). Phone and tablet layouts and journeys (MOB-2, MOB-3) are covered by
`test_phone_shell.py` (simulated keyboard and focus zoom), `test_phone_final.py`,
`test_adaptive_matrix.py` (23 viewports from 320 px, Chromium and WebKit, #151) and
`push-browser.e2e.ts` (open a notification on a phone and reply). #151's remaining parts are
computer-width ones. Engines: Chromium 151.0.7922.34 and WebKit 26.5 from the pinned
Playwright 1.62 image.

Still **device** only, as accepted under #266 item 10:

- the real install dialog and Add to Home Screen;
- the OS permission prompt and notification display;
- safe-area insets and the iOS keyboard.

A later physical report that contradicts a documented requirement reopens the affected
criterion.

### Lock-screen privacy

A push notification can appear on a locked or shared screen, so its content follows
the same audience as the thing it is about ([#41](https://github.com/ColdPhase/flux/issues/41),
[access policy](../development/access-policy.md)):

- A notification exists only for a recipient who can read its source (a workspace,
  project, draft or direct message) when it is created, and follows that person's
  preferences, muted places and quiet hours ([#116](../development/notifications.md)).
  A place the person muted (from its ⋯ menu or Settings, [#1249](https://github.com/ColdPhase/flux/issues/1249)) sends no
  push for an ordinary message (a reply or a direct message), but still for everything that needs them (a mention, a question, a task for
  them, a decision about their work, a call invitation, an agent waiting for their OK); a thread they
  unfollowed sends no reply notice, so no push. The push job rechecks the mute just before it sends; a thread's follow is decided when the
  notice is written, so a reply notice queued before an Unfollow is still sent.
- Right before sending, the worker rechecks the source through the access policy. A
  recipient who can no longer see the source receives nothing. The title and body
  are included only while the recipient can read the source; otherwise the device
  shows the fixed text "New activity in Flux" with an opaque notification id.
- What is shown is the person's choice, [below](#what-a-notification-shows).
- Tapping a notification never trusts the payload: the service worker asks
  `GET /api/v1/inbox/:id`, which rechecks access and the session, and opens the app at
  its start page when the answer is `404`.
- A subscription belongs to the session that created it. Signing out, revoking that
  session, revoking other sessions, resetting the password or deleting the account
  deletes it, so a handed-over or signed-out device stops receiving previews.
- The push payload is end-to-end encrypted to the device (RFC 8291), so the push
  service cannot read it. Operating-system settings (for example hiding previews on
  the lock screen) still apply on top. The tap-time fetch and generic preview are
  part of MOB-4/MOB-7 evidence in #20, verified as described in
  [Acceptance evidence](#acceptance-evidence).

#### What a notification shows

Founder decision (Hubert, 2026-11-13, [#1346](https://github.com/ColdPhase/flux/issues/1346),
from security audit C, [#1270](https://github.com/ColdPhase/flux/issues/1270)). Like
Slack and WhatsApp, Flux shows the text of a message on the lock screen **by default**,
and one switch removes it. The switch is **Hide previews** in Settings › Notifications
([drawn](../design/final/README.md#hide-previews)); it is off by default, belongs to the
person, and holds on every device they receive push on.

- **Off (the default).** The notification shows what the Inbox row shows: its title ("Ada
  mentioned you in Tool library") and a line of its content, which is the first words of the
  message, the task's title, the decision's title, the call's place or what the agent wants
  your OK for. The payload is `preview: "full"` with `notificationId`, `title`, `body` and
  `url`.
- **On.** The notification says only **who** and **where**, in fixed words, and carries no
  content: no message text, no file name, no task or decision title, no call topic and no
  link. The payload is `preview: "hidden"` with `notificationId` and `title` and nothing
  else, so what is withheld is not in the payload at all (encrypted or not), and the
  service worker has nothing to hide by itself. The title is `<who> <what happened> in
  <where>`, from the same fixed words an encrypted space's notices use (F-030), for every
  kind of notice:

  | Notice | Reason | With Hide previews on |
  | --- | --- | --- |
  | A direct message | `dm` | "Ada sent you a message" (in a group: "Ada sent you a message in “Lunch crew”", or "in a group" when it has no name) |
  | A mention of you, or an answer to your question | `mention` | "Ada mentioned you in Tool library" |
  | A question to you | `question` | "Ada asked you in Tool library" |
  | A reply in a conversation you are part of | `reply` | "Ada replied in Tool library" |
  | A new message in a space you are in (Everything only) | `message` | "Ada wrote in Tool library" |
  | A task for you, waiting for you, or able to continue | `assigned` | "Ada assigned you a task in Tool library" |
  | A decision about your work | `review` | "Ada asked for your review in Tool library" |
  | An agent waiting for your OK | `approval` | "Scout is waiting for your OK in Tool library" |
  | An invitation to a call | `invitation` | "Ada invited you to a call in Tool library" |
  | A call started in your space | `call` | "Ada started a call in Tool library" |

  *Who* is the person's or agent's name, or "Someone" or "An agent" when it is not known;
  *where* is the space's name or the direct message's. A notification that was made without a
  known reason or person (not one of the above) shows the fixed text "New activity in Flux".
  Hide previews applies the moment the push is sent, not when the notice was written, so
  switching it on also covers a notification already waiting to be sent.
- **What does not change.** The in-app notice, the Inbox row, the sound and the badge show
  the same as before; they are inside Flux, behind the person's session. Email never carries
  content either way: its subject and body are fixed. Tapping a notification works the same:
  the service worker asks `GET /api/v1/inbox/:id`, which rechecks access, so a hidden
  notification still opens the right message. An encrypted space's notices are already
  content-free, so the switch changes nothing for them. Operating-system lock-screen settings
  apply on top of both.
- **Offered only where it matters.** The switch is not shown on a Flux server that cannot
  push (no VAPID keys), like the push button. At the level **Nothing** it says "Not used
  while you hear about Nothing".

### Sign-out and this device's push subscription (#461)

Sign out first removes this device's browser push subscription, then sends
`POST /api/auth/sign-out`; the server ends the session and deletes its subscriptions.
Flux subscribes only after notification permission is `granted`, so the browser is
asked for a subscription (`getSubscription`, `unsubscribe`) only in that state. Any
other permission state (`default`, `denied`) goes straight to the request. The
notifications control in Account reads its state the same way. Without `granted`, a
subscription left by a permission revoked after subscribing is no longer reachable from
the server once the session ends.

*Observed* on 2026-10-10 in Playwright 1.62 WebKit, headless Linux, Docker (emulation;
no Safari device was used). In isolated probes on a fresh account's Home page,
`PushManager.getSubscription()` did not settle with notification permission `default`
or `granted`, whether the service worker was still installing or already active. The
page's script stopped running while the call was pending (a heartbeat timer stopped),
and a 30-second watch saw no answer. The same call returned `null` at once in Chromium.
On the unchanged code, the WebKit app-shell run stopped at the sign-out journey
`test_11a` on 2026-10-11 and had to be interrupted. Safari is not observed here, and
the reason the probes and the suite differ is not established. Flux therefore asks the
browser for a subscription only when permission is `granted`. A granted permission that
a browser never answers still holds sign-out, and no page-side timer can bound it,
because a blocked page runs no timers.

MOB-1 through MOB-7 are required in milestone 2 and its final acceptance report;
track implementation in [issue #20](https://github.com/ColdPhase/flux/issues/20).
Optional physical-device evidence can be collected in one disposable trusted-HTTPS
session; see [the device verification fixture](../development/mobile-push-verification.md).
Agents may create and sequence smaller issues, but cannot mark the full product
complete with mobile install, touch journeys or push delivery unverified by the
[acceptance evidence](#acceptance-evidence).
Native app-store packaging can be decided separately; PWA delivery is required.
