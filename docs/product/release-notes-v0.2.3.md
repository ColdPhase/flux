# Flux v0.2.3

Flux v0.2.3 speaks Polish, plays the videos people send, and gives agents the same way of working as people. Each person picks an interface
language, and the company's owner picks the languages it works in, which search, scan reading and agents follow. A video in a message is a
large frame that plays in the chat, and the server converts a phone's video so that every browser plays it. Tasks keep one order in a column for
everyone, with a toolbar of chips, Filter and View; a task has several owners, a checklist, a priority, labels and a repeat. A call shows a
preview before you join, can blur your background, and keeps the voice clear on a weak connection. The Wiki is a tree of pages, takes pictures and
files, and has a format bar and comments on a passage. Agents place tasks in a column, list them with the toolbar's filters and run on a Google AI
plan through Antigravity, and the owner can let a model read handwriting in pictures. The map is removed for now.

Documentation: <https://coldphase.github.io/flux/>. Flux is open source under the AGPL-3.0.

## Upgrading

A folder installed from v0.2.1 or v0.2.2 upgrades to v0.2.3 with `./flux upgrade` ([upgrade](https://coldphase.github.io/flux/operate/upgrade/)). v0.2.0 was installed from loose Compose files, so install v0.2.3 fresh instead; v0.2.0's data is still tested to upgrade.
It checks the download against `SHA256SUMS` and its signature first and refuses, changing nothing, when it cannot; takes a backup; stops API and
worker; migrates; and starts them again. Your data, files, settings, agents, encrypted spaces and sessions stay. The "Upgrades from" line of the
release page names the versions this release was tested to upgrade. From v0.2.2 on, `./flux upgrade --check` first shows the plan: the schema
change, each migration, the size of the backup and a rough time.

```sh
cd /srv/flux
./flux upgrade             # the upgrade itself (./flux upgrade v0.2.3 names the version)
```

- **Old videos are converted in the background after the upgrade, newest first.** Every video already sent in a space, a direct message or an
  agent's chat is queued once ([#1761](https://github.com/ColdPhase/flux/issues/1761), [C-96](decisions.md)). The worker converts one at a time at the lowest priority, so Flux stays usable;
  until a video is done it plays as it was sent where the browser can, and a frame says "Preparing the video…" where it cannot. A video sent
  after the upgrade goes to the front of the queue. A big archive takes hours, not minutes, and the copies need room in the files volume (a copy is
  at most 1280 pixels on its longer side). Videos of encrypted spaces are not converted.
- **The worker now has at least 1 GiB of memory, with or without OCR.** The video converter (up to 320 MiB) runs beside the file reader (up to
  384 MiB), so `./flux` raises a smaller `FLUX_WORKER_MEMORY` (the default is 512m) to `1g` and says so when it does. Plan for 512 MB more
  on the host than v0.2.2 needed without OCR.
- **The images carry ffmpeg 8.1.4** (Alpine 3.24), run only in the worker's sandbox, which needs Landlock as the file reader does; without it a
  video is not converted and plays as sent. The images also move to Better Auth 1.7.29, pg-boss 12.41 and the other pending updates, Python
  3.14.11 in the agent runtime and `pgvector` 0.8.7-2 in the database image, and Node gets the 2026f time-zone files ([below](#havanas-time-is-right)).
- **No setting is renamed or removed**; `docker/.env` keeps working as it is.
- **Languages and handwriting start where v0.2.2 was.** The company's languages are Polish and English (what search and OCR used), every person is
  English and follows the browser (a Polish browser's owner gets Polish at the first visit), and handwriting is off until an owner chooses a key.
- **A downgrade is not supported.** Migrations are forward-only; the way back is the backup `./flux upgrade` took, in `backups/`.

### What changes for existing data

v0.2.2 is at schema 112 and v0.2.3 at schema 128. Each migration runs in its own transaction while API and worker are stopped, after the backup,
so no other program holds a table; none deletes a row of yours.

| Migration | What it does to existing rows |
| --- | --- |
| `0113_task_description_markdown` | A task's description may be 20,000 characters and a change of it is a line of the task's history. Only widens. |
| `0114_live_shown_section` | A Show of a Wiki page names the heading its presenter has in view. Earlier Shows keep none. |
| `0115_pdf_pictures_every_page` | A PDF without text keeps the pictures of every page up to 100 (it was 10). **Queues once the PDFs v0.2.2 read without text that may have more than ten pages**: the worker reads them on from page 11 in the background, behind files sent later. |
| `0116_antigravity_client` | The runtime tables may name `antigravity`. Existing rows do not change. |
| `0117_page_files` | A Wiki page's own files (`project_files.doc_id`). No page has any after the upgrade. |
| `0118_wiki_page_tree` | A page may have a parent and a place among its siblings. **Every page becomes a top-level page**, listed by title as the page switcher did. |
| `0119_company_languages` | One row for the company's languages, Polish and English, and the files OCR already read are marked as read in both. Nothing is read or indexed again. |
| `0120_doc_comments` | Two empty tables for comments on a passage of a page. |
| `0121_task_owners` | A task's owner becomes a row in a list of owners. **A task with an owner keeps it as its only owner**; the history of owner changes and the events that named one person now name a list. |
| `0122_task_checklist_priority_labels` | Every "Done when" statement becomes an unticked checklist item, every task becomes Normal and the label tables start empty ([below](#a-checklist-you-tick-a-priority-and-labels)). An agent's waiting proposal that changed only a task's "Done when" is closed as skipped, because the field it named is now the checklist; one that changed more keeps the rest. |
| `0123_handwriting_reading` | One setting row with nothing chosen. No file changes. |
| `0124_interface_language` | Each person gets a language (English) and "follows the browser". |
| `0125_task_repeat_reminders` | Repeat and the task a repeat came from on tasks, a table for reminders and the `reminder` notification reason. No task repeats and no reminder is set. |
| `0126_task_column_order` | **Every task gets a place in its column, in the order v0.2.2 showed it** (newest first within a space and a status), so the Board and the List look the same after the upgrade. |
| `0127_video_copies` | Video state, copy, size, hash and the conversion queue. **Every sent, ready video of a plain place becomes `preparing` and is queued once.** |
| `0128_video_size` | Two empty columns, the picture's width and height; the worker fills them as it reads each queued video. |

Everything else of this release changes no stored data: the toolbar's filters, the call view and the notices are computed from what v0.2.2 stored.

## Flux speaks Polish

- **Each person picks the interface language** in Settings › Account › Language: "Same as this browser", English or Polski, each by its own name. It applies
  at once, with no Save. A new person follows the browser, and while they do the browser's language is kept on the account, so **emails and push follow
  it too** ([#1586](https://github.com/ColdPhase/flux/issues/1586), [C-95](decisions.md)). Dates, times and numbers are written the way the language writes them, and counts take Polish's four
  plural forms (1 zadanie, 2 zadania, 5 zadań). Lines about what someone did say "utworzył(a)", because Flux does not know a person's gender.
- **Polish is in every screen a person uses:** the shell, Home, search, Settings and Account, People and sign-in, Connect AI, agents and API keys,
  conversations and the composer, direct messages, the Tasks board, List and toolbar, Create, the Wiki and its editor, calls, the install and
  notification screens of the PWA, the error pages and the lines that say Flux is busy or offline.
- **Dates and times follow the interface language, not the browser's region.** English is written the way the design draws it (en-GB): "3 Nov 2026" and a 24-hour clock, "14:34", also in a browser set to the United States, which showed "2:34 PM" before; Polish writes "3 lis 2026" and "14:34".
- **Still in English:** typed words in the day picker ("today", "tomorrow", "noon"), the call's receiver-quality warnings, the words the server writes, apart from the notification email and the generic push title (for example its error messages and
  the reason a task is blocked, as it was written), what people and agents write, the document viewer's page labels, the launcher and logs, and the
  documentation. A message a language does not have yet reads in English, never blank. A new language is a folder of files
  ([developer guide](../development/i18n.md)).
- **The owner picks the company's languages** in Settings › Company › Languages: one to six, the first the default ([#1586](https://github.com/ColdPhase/flux/issues/1586), [C-84](decisions.md)).
  Search learns the word forms of those languages (a language with no stemmer is searched by its words as written, and says so), and a changed list
  rebuilds the index in the background while search keeps answering. Scan reading (OCR) follows the list: ten languages ship in the image
  (Polish, English, German, French, Spanish, Italian, Portuguese, Dutch, Ukrainian, Russian), another is downloaded when the owner adds it, with
  its size shown and its hash checked, and only while `FLUX_FILE_OCR` is on (offline: `./flux ocr-language add <language> <file>`). **Agents write in
  the language of the task or the instruction, otherwise in the company's first language.**

## Videos play in the message

- **A video is a large frame that plays in the chat** ([#1761](https://github.com/ColdPhase/flux/issues/1761), [C-96](decisions.md)). In a space, a direct message and an agent's chat the frame has the
  video's own shape (at most 360 px wide, the bubble's width on a phone) with its first picture, a play mark and the duration. Press it and the video plays
  in place; its full-screen button asks the browser for full screen (an iPhone too), and **Download** is in the message's ⋯ menu. One video plays at a time.
  Task comments, decisions, Wiki pages and a thread's first message draw the same frame.
- **The server converts a video a browser may not play.** A phone's HEVC or H.264 file, a MOV or an AV1 video fails in some browsers (an H.264 MP4 did not
  play in Firefox on Linux), so the worker makes one copy in VP9 and Opus in WebM, which every supported browser plays, in a sandbox with no network, no
  writing outside the copy, and limits on memory, time and size. The original stays for **Download**. A WebM that already plays everywhere is not
  converted; a video longer than 30 minutes or larger than 3840 × 2160 plays as sent where the browser can.
- **The frame never waits.** While the copy is made the original plays where the browser can, the frame holds its shape from the first paint, and it
  moves to the copy by itself, never in the middle of a play. Where the browser cannot play the original the frame says "Preparing the video…", and when a
  conversion failed, "This video can't be played here." with a Download button.
- Encrypted spaces are unchanged: a video there is an ordinary file, the server cannot read it, and it downloads instead of playing. A backup of the files
  volume holds the copies; a space's export holds the originals.

## Tasks

- **A column has one order for everyone** ([#1695](https://github.com/ColdPhase/flux/issues/1695), [C-93](decisions.md)). A new task and a task whose status changes land on top. Drag a card above or
  below another (a thin line shows the place), or press Alt+Up or Alt+Down on a focused card; on a phone a long press and a drag moves it within its
  status. Others see the move live, and the List grouped by status reads the same order. A drop onto a card that has since moved to another column is refused and changes nothing.
- **The toolbar has search, quick chips, Filter and View** ([#1696](https://github.com/ColdPhase/flux/issues/1696)). The chips are Mine, This week and Urgent. Filter has People, Labels, Due and
  Priority (several choices in one section match any of them, every section must match). View chooses Board or List and groups the List by Status,
  Person, Due, Label or Priority. The choices are in the address, so a link and Back keep them; "5 of 14 tasks" and Clear filters show when any is on,
  and a phone has one Filter sheet. A task with two owners is under each when grouped by Person.
- **Agents do the same as people** ([#1756](https://github.com/ColdPhase/flux/issues/1756)). `flux_place_task` puts a task in a column before, after or at the edge of another, and `flux_list_work`
  reads a column in the Tasks tab's order and filters by mine, priority, labels, owners and due day, with the toolbar's rules. An agent's move
  of another person's task always waits for the OK of the agent's owner.
- **A task has several owners** ([#1669](https://github.com/ColdPhase/flux/issues/1669), [C-76](decisions.md)): everyone who is to do it, people or agents, with the same rights and notices. Two read
  "Ada (you) and Kai".
- **A task's description is Markdown you edit in place**, up to 20,000 characters, a change of it is a line in the task's history, and people add subtasks
  ([#1671](https://github.com/ColdPhase/flux/issues/1671)).

## A checklist you tick, a priority and labels

A task's "Done when" list is now a **checklist** you tick (up to 20 items; "Checklist 3 of 5" with a thin bar in the panel, "☑ 2/5" on a card and
a List row), a task has a **priority** (Urgent, High, Normal or Low, a mark and a filter, never a sort) and up to ten **labels** of its space
(a name and one of seven colours, made from the task's own picker; renamed and deleted in Space settings). Agents read, add and tick checklist
items (named as the one who ticked), set the priority and make and set labels ([#1692](https://github.com/ColdPhase/flux/issues/1692),
[#1693](https://github.com/ColdPhase/flux/issues/1693), [#1694](https://github.com/ColdPhase/flux/issues/1694), [C-89](decisions.md)). Migration 0122
turns every task's "Done when" statement into an unticked item with the same words in the same place, makes every task Normal and adds the two label
tables (empty); the statements of an encrypted space, which a migration cannot open, are read as items and written in the new shape at the first change.
The agent tools and the project export change in place (`criteria` is `checklist`; no old name is kept). With *Ask me first* an agent's tick waits for
its owner's OK like every other change.

## Repeating tasks and a reminder of your own

A task can **repeat** (Never, Every day, Every weekday, Every week or 2 weeks on its day, Every month on its number, or Custom) and be **reminded** to you
at a time you choose. When a repeating task is done the next one appears in To do with the next due day, the same words, owners, labels and priority, an
unticked checklist and the same repeat; the finished one stays as history (an Undo of the Done takes the untouched next one back, and exactly one is made however
often Done is sent). A reminder is only yours: at its time it is an Inbox item with *Open* and *Remind me later* (3 hours) and a push by your own settings and quiet
hours, in your own time zone through summer time; one on a task you can no longer read is dropped, and one on a finished task says Done. Agents create and change
repeating tasks and can remind their own owner ([#1697](https://github.com/ColdPhase/flux/issues/1697), [#1698](https://github.com/ColdPhase/flux/issues/1698),
[C-94](decisions.md)). Migration 0125 adds the repeat and where the next task came from to tasks, a table for reminders and the `reminder` notification
reason; nothing is converted, no existing task repeats and no reminder is set. Reminders are not part of the space export (they are a person's own); the
export carries each task's due day, repeat and the task it came from.

## Calls

- **A preview before you join** ([#1706](https://github.com/ColdPhase/flux/issues/1706), [C-86](decisions.md)). Every way into a call first shows your camera, the microphone level, the device choice and
  Background, with one button, **Join** or **Start call**. Nothing is sent to the server or the others until you press it.
- **Camera background: None, Blur, Sand or Slate** ([#1708](https://github.com/ColdPhase/flux/issues/1708), [C-92](decisions.md)), made on your device in a worker, so the page does no work per frame;
  the model and the pictures are part of Flux and nothing is fetched from another site. A browser that cannot do it (Safari and Firefox today) says "This
  browser can't change the background." **When the background stalls**, with no processed frame for 3 s while the camera still gives frames, the call goes
  back to the plain camera, others see the moving picture again, and the Camera sheet says that sentence; the next page load tries again ([#1751](https://github.com/ColdPhase/flux/issues/1751)).
- **The call view** ([#1707](https://github.com/ColdPhase/flux/issues/1707), [C-87](decisions.md)) opens with the header's **In call**: a tile for everyone, **Grid** or **Speaker**, **Pin** for yourself only,
  and a shared screen as the big one, with full screen and zoom. The starter sees who joined at once, and the presenter sees who is following. A Show
  of a Wiki page moves with its presenter and ends with **Stop showing**.
- **On a weak connection the voice stays clear** ([#1700](https://github.com/ColdPhase/flux/issues/1700), [C-88](decisions.md)). Flux measures loss and round-trip time from the browser's own statistics over
  about 20 s: **weak from 4 % lost in either direction or a median round trip of 600 ms**, good again below 3 % and 450 ms. While your link is weak you see a
  quiet notice and bars, the screens you watch come in their smallest picture (5 frames a second, sent whole) and wait a little for a lost packet, and the
  others learn your link is weak. A slow viewer no longer takes the quality of a fast one: a viewer on a good link still gets the full capture of a shared screen.

## Wiki

- **Pages are a tree** ([#1649](https://github.com/ColdPhase/flux/issues/1649), [C-83](decisions.md)): a column beside the page (a rail when folded, a **Pages** sheet on a phone) with sub-pages, Find a page,
  "+ New page", and a drag or **Move to…** with Undo. A page cannot go under itself. Agents create and move pages.
- **Pictures and files go into a page** by paste or drop ([#1711](https://github.com/ColdPhase/flux/issues/1711), [C-85](decisions.md)): they stay with the page, are found by search, are in the export, and
  agents read them, wherever the person could read them.
- **Type "/" to insert** checklists, notes, warnings, code and tables, and **select words for a format bar** (Bold, Italic, Strikethrough, Code, Link,
  Heading, List, Comment). **A comment on a passage** opens a thread beside the page that follows the passage as others edit; a deleted passage keeps its
  thread "On removed text".
- A table is edited cell by cell in place, lists draw inside quotes, a link to a page shows its title, a Markdown file opens formatted, and History reads a
  page the way the page draws it ([#1646](https://github.com/ColdPhase/flux/issues/1646), [#1664](https://github.com/ColdPhase/flux/issues/1664), [#1666](https://github.com/ColdPhase/flux/issues/1666), [#1647](https://github.com/ColdPhase/flux/issues/1647)).

## AI agents

- **Agents give a task to another person at once**, with that person as owner, make the fewest tasks that cover a request with the day it names as the due
  day, and write Wiki pages that hold only the document ([#1655](https://github.com/ColdPhase/flux/issues/1655), [#1656](https://github.com/ColdPhase/flux/issues/1656), [#1659](https://github.com/ColdPhase/flux/issues/1659), [C-80](decisions.md)). *Ask me first* still makes the task wait as a proposal.
- **A local client's file for a Wiki page waits under *Ask me first*,** and Approve answers a comment it kept ([#1745](https://github.com/ColdPhase/flux/issues/1745)). Saving an AI key no longer says "This
  model can't use tools" when the provider refused the check for a moment ([#1718](https://github.com/ColdPhase/flux/issues/1718)). A private chat forgets what it read of a direct message once AI is off there.
- **A PDF of pictures keeps every page up to 100** for agents and OCR, not only the first 10 ([#1658](https://github.com/ColdPhase/flux/issues/1658)).

## Handwriting in search

Settings › Company › Handwriting lets the company's owner choose one of their own API keys (Anthropic, OpenAI or Gemini) whose model reads the
pictures and scans that Flux's own text reading (OCR) could not read: notes, whiteboards, forms filled in by hand. What the model writes down is
the file's text, found by search and by agents only where they could see the file ([#1580](https://github.com/ColdPhase/flux/issues/1580),
[C-91](decisions.md)). **It is off, and nothing is sent anywhere, until an owner chooses a key**; the setting names the provider. Only pictures OCR
found nothing in are sent, never from an encrypted space, a direct message or an agent's chat, or a space whose AI is off. A picture costs at most
a few cents from the key's own daily budget, and none is sent over 5 MB or past a scan's fifth page. It needs `FLUX_FILE_OCR=on` and AI on API
keys. Upgrading from v0.2.2 changes no file; once an owner chooses a key, the earlier pictures OCR could not read are read once, newest first.

## Google AI plans through Antigravity

People can sign in with their own Google account in Connect AI (Settings → AI → *Google AI plan*), and their agents run in Google's
unmodified Antigravity CLI in their own place in the agent runtime, with the same Flux tools, sandbox, network limits and *Ask me
first* as on a Claude or ChatGPT plan ([#1645](https://github.com/ColdPhase/flux/issues/1645), [C-82](decisions.md)). The operator
turns it on by adding `antigravity` to `FLUX_AGENT_RUNTIME` ([agent runtime guide](../operations/agent-runtime.md#by-hand));
`runtime-install` downloads the pinned version (1.5.26) and checks its sha512. Migration 0116 lets the runtime tables name
`antigravity`; existing rows do not change.

## Havana's time is right

Quiet hours and the day of "last active" are no longer an hour off for people in `America/Havana` ([#1338](https://github.com/ColdPhase/flux/issues/1338);
the known issue of v0.2.1 and v0.2.2). Node.js still ships time-zone data 2026e, while PostgreSQL has 2026f (Cuba keeps -04 until 2027-11-07), so
the application image now gives Node the four ICU time-zone files of 2026f (ICU's own, from `unicode-org/icu-data`, each checked by its hash),
and the database image holds its time-zone data at the same release. The database image's build fails when its release is not the one named
for Node, and a test compares the wall clock Node and PostgreSQL give in every zone both know. No stored data changes. When a Node 24 ships 2026f or later, the extra files
are deleted ([containers guide](../development/containers.md#time-zone-data-one-iana-release-in-node-and-postgresql)).

## Phone, notifications and speed

- **Sheets start at once and close once** on a phone: one × closes a task, Replies stays open, and a tapped notification shows no actions ([#1689](https://github.com/ColdPhase/flux/issues/1689)). Closing a task
  is **a third faster** (88 to 56 ms from a Board card, 103 to 69 ms from a List row), Tasks stops re-reading on every window focus, messages stop
  moving as a thread opens, and scrolling up loads earlier messages by itself.
- **Several tasks from one agent are one notification**: "Ada's Planner gave you 3 tasks", and "Ada's Claude Code is waiting for you on 3 tasks" for those waiting
  for your OK within 10 minutes ([#1724](https://github.com/ColdPhase/flux/issues/1724)). What you are reading sends no push.
- **A speed check of the whole app on a phone and a computer** ([#1690](https://github.com/ColdPhase/flux/issues/1690), `scripts/check_performance.sh`): INP within 200 ms on a phone (136 measured) and 100 ms on a
  computer (88), LCP 1.5 s on a phone, scrolling at 60 frames a second, the first screen 231.5 KB of 250. Budgets not yet met are in [known issues](#known-issues).

## The map is removed for now

A space shows **Conversation, Tasks and Wiki** ([#1688](https://github.com/ColdPhase/flux/issues/1688), [C-75](decisions.md)). My map, Create › Thought, "Add to map", linked thoughts, Show or Follow map in a call
and thoughts in search are gone. **Every map stays in the database and in a backup** for a later plugin (a research memo says how a space can turn
modules on and how people or their AI can add them). Create has four kinds and its link is **+ From a message**. The upgrade deletes nothing.

## Known issues

- **Antigravity is verified against an emulation of Google, not a real sign-in** ([#1645](https://github.com/ColdPhase/flux/issues/1645)). Google's sign-in and Code Assist services were
  learnt from the shipped `agy` 1.5.26 binary and the open-source Gemini CLI on 2026-12-08 and emulated in the test stack
  (`scripts/check_cli_runtime_antigravity.sh`); the real `agy` signs in, runs, refreshes and signs out against that emulation. A real
  Google sign-in and a real run had not been made when this was written. A drift check fails when a newer pinned `agy` names
  endpoints the emulation does not implement ([research, section 6](research/antigravity-2026-12.md)).
- **Three review points of the weak-connection work stay open** ([#1739](https://github.com/ColdPhase/flux/issues/1739)): the delay with a shared screen on a 1 Mbit/s link (256 to 290 ms, not a written gate),
  when the weak-connection notice appears (it follows LiveKit's own rating), and a strong viewer gets the layer its tile asks for rather than the full capture. The gates of
  [#1700](https://github.com/ColdPhase/flux/issues/1700) pass: 125 ms one-way delay, and on the weak link the screen runs at 6.6 fps, never more than 0.5 s without a frame.
- **Some speed budgets are still missed on a phone** ([#1689](https://github.com/ColdPhase/flux/issues/1689), [#1690](https://github.com/ColdPhase/flux/issues/1690)): opening a sheet from the Board, the List or a conversation card keeps one task over 50 ms,
  and opening a thread or Create drops more than 5 % of frames. Opening a sheet no longer re-draws the view under it, and long lists scroll at 60 fps; long lists
  still draw every row.
- **In Safari on a computer, a key typed in the first moment after the Inbox's Reply button can be lost** ([#1815](https://github.com/ColdPhase/flux/issues/1815)):
  the thread finishing its drawing can take the cursor for an instant, and a letter typed then runs as a shortcut. It was seen in automated WebKit runs
  ("Sue" for "Sure" in one of three). R from the Inbox keeps every key; the same hold for the Reply button is in [#1823](https://github.com/ColdPhase/flux/pull/1823).
- **On an iPhone the Camera sheet's second video stays blank without a 1.5 s re-attach** ([#1752](https://github.com/ColdPhase/flux/issues/1752)); the re-attach is kept and the cause is not found.

## Check your download

`SHA256SUMS` lists every other file of the release. `release.json` names the source commit and the exact images
(`ghcr.io/coldphase/flux@sha256:…`, `ghcr.io/coldphase/flux-agent-runtime@sha256:…` and `ghcr.io/coldphase/flux-database@sha256:…`).
`SHA256SUMS.sigstore.json` is the release workflow's keyless signature of `SHA256SUMS`; check it, the images' signatures (`cosign verify`)
and the build provenance (`gh attestation verify`) as [signatures](https://coldphase.github.io/flux/operate/upgrade/#signatures) shows.

## Full list of changes

The [changelog](https://github.com/ColdPhase/flux/blob/main/CHANGELOG.md) lists everything in this release.
