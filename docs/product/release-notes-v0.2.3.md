# Flux v0.2.3 (draft)

Draft notes, filled in by each change of the v0.2.3 milestone; the release's summary is written when the milestone is accepted.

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

## Handwriting in search

Settings › Company › Handwriting lets the company's owner choose one of their own API keys (Anthropic, OpenAI or Gemini) whose model reads the
pictures and scans that Flux's own text reading (OCR) could not read: notes, whiteboards, forms filled in by hand. What the model writes down is
the file's text, found by search and by agents only where they could see the file ([#1580](https://github.com/ColdPhase/flux/issues/1580),
[C-91](decisions.md)). **It is off, and nothing is sent anywhere, until an owner chooses a key**; the setting names the provider. Only pictures OCR
found nothing in are sent, never from an encrypted space, a direct message or an agent's chat, or a space whose AI is off. A picture costs at most
a few cents from the key's own daily budget, and none is sent over 5 MB or past a scan's fifth page. It needs `FLUX_FILE_OCR=on` and AI on API
keys. Upgrading from v0.2.2 changes no file; once an owner chooses a key, the earlier pictures OCR could not read are read once, newest first.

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

## Known issues

- **Antigravity is verified against an emulation of Google, not a real sign-in.** Google's sign-in and Code Assist services were
  learnt from the shipped `agy` 1.5.26 binary and the open-source Gemini CLI on 2026-12-08 and emulated in the test stack
  (`scripts/check_cli_runtime_antigravity.sh`); the real `agy` signs in, runs, refreshes and signs out against that emulation. A real
  Google sign-in and a real run had not been made when this was written. A drift check fails when a newer pinned `agy` names
  endpoints the emulation does not implement ([research, section 6](research/antigravity-2026-12.md)).
