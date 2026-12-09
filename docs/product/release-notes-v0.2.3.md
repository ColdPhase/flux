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

## Known issues

- **Antigravity is verified against an emulation of Google, not a real sign-in.** Google's sign-in and Code Assist services were
  learnt from the shipped `agy` 1.5.26 binary and the open-source Gemini CLI on 2026-12-08 and emulated in the test stack
  (`scripts/check_cli_runtime_antigravity.sh`); the real `agy` signs in, runs, refreshes and signs out against that emulation. A real
  Google sign-in and a real run had not been made when this was written. A drift check fails when a newer pinned `agy` names
  endpoints the emulation does not implement ([research, section 6](research/antigravity-2026-12.md)).
