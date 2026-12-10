# How fast the app feels, December 2026 (#1690, #1689)

This page records what [#1690](https://github.com/ColdPhase/flux/issues/1690) (the whole app faster, measured on a phone and a computer) and the
remainder of [#1689](https://github.com/ColdPhase/flux/issues/1689) (phone sheets and panels) measured and changed, how to measure it again, and
what is left. **Observed** marks measured numbers, **Inferred** marks conclusions drawn from them. The server side and the request counts are in
[performance-2026-11.md](performance-2026-11.md).

## How it is measured

- `phone_performance.py` (the `phone` phase of `./scripts/check_performance.sh`): the phone's sheets and panels, Chromium at 390 x 844, 4x CPU
  throttling and "Fast 4G". Per open and close: tap to motion, requests, long tasks within 300 ms of the tap, dropped frames, interaction p75.
- `interactions_performance.py` (the `interactions` phase, new): the whole app on a computer (1440 x 900, no throttling) and on a phone (the same
  throttling), on a space of 1000 messages (every 25th a root with two replies), 300 tasks and a Wiki of 300 pages in a tree: moves between views
  and spaces, send, open a thread and a task, change a status, drag a card, open and type in a Wiki page, Search, the Inbox, a cold start (LCP,
  JS and CSS asked for before it) and scrolling the long conversation (frames a second, heap growth). It reports every number and fails when a
  #1690 budget fails. `FLUX_PERF_PHASES=interactions ./scripts/check_performance.sh`, or on GitHub Actions through `scripts/ci_test.sh`.
- `test_navigation_requests.py`: the requests of each navigation (at most 6 here, none repeated); `tests/app/first-screen-budget.test.ts`: the
  first screen's JS and CSS (250 KB brotli).

## Before and after

Chromium on GitHub Actions (`scripts/ci_test.sh`), one runner per shard. **Observed**: the same commit gives 10 to 30 % different timings from one
runner to the next, and a long-task count at the 50 ms edge (a task of 49 ms is not one, 51 ms is) swings from 2 to 20 between runs; the Owner,
Due and Search pickers, which this batch does not touch, move by 10 to 25 % too. So each number below is the **median of the runs named**, with
the range where it matters, never a single run.

- Before: `phone_performance` on main at `cfda7282e` (run 48214101569) and `interactions_performance` on main at `ae1e2cbeb` (runs 48540639287
  and 48546133010; the module added to that tree and nothing else), which also gives a second `phone_performance` run.
- After: this branch (runs 48222458352, 48225788949, 48228461921, 48537389005 for the sheets; 48225788949, 48537389005, 48543596166 and the
  head's own run 48553138720 for the moves).

### Phone sheets (`phone_performance`, 4x CPU, Fast 4G; budgets of #1689: motion p75 ≤ 100 ms, no long task over 50 ms, dropped frames ≤ 5 %)

Long tasks are the count of 51 ms and longer tasks within 300 ms of the tap, over 20 samples (20 is "every sample").

| Sheet | tap to motion p75, before → after | long tasks, before → after | dropped frames, before → after |
| --- | ---: | ---: | ---: |
| Task from a conversation card, open | 72 → 71 ms | 15 → 18 | 2.0 → 0.0 % |
| Task from a conversation card, close | 70 → 69 ms | 13 → 7 | 1.3 → 2.6 % |
| Thread from Replies, open | 86 → 74 ms | 5 → 4 | 11.5 → 9.1 % |
| Thread from Replies, close | 88 → 87 ms | 21 → 20 | 5.9 → 6.6 % |
| Task from a Board card, open | 72 → 72 ms | 18 → 20 | 0.8 → 0.4 % |
| **Task from a Board card, close** | **88 → 56 ms** | **20 → 2** | 1.5 → 1.0 % |
| Create (+) | 74 → 85 ms | 4 → 7 | 9.9 → 11.9 % |
| Task from a List row, open | 81 → 87 ms | 20 → 20 | 1.2 → 0.4 % |
| **Task from a List row, close** | **103 → 69 ms** | **20 → 2** | 3.2 → 1.5 % |
| Long press on a message, Owner, Due and Search (not touched) | 40 to 57 ms | 0 to 1 | 0.0 to 7.1 % |

Tap to motion is within 100 ms in every run but the slowest runner's (up to 117 ms) and the INP of every sheet (24 to 128 ms) is within 200 ms
in all of them. The failing budgets are the long tasks of the opens and of the thread close, and the dropped frames of the thread, Create and the
long press.

### Whole app (`interactions_performance`, new; 1000 messages, 300 tasks, 300 Wiki pages)

Phone (4x CPU, Fast 4G) and computer (no throttling), against the #1690 budgets. "Before" is two runs, "after" is four. Every row not listed is
within budget before and after (computer INP ≤ 88 ms, phone INP ≤ 136 ms, computer moves ≤ 113 ms).

| Row | Budget | Before | After |
| --- | --- | ---: | ---: |
| Phone: Spaces → a space, p75 / long tasks over 100 ms | 300 ms / 0 | 257 to 258 ms / 6 to 8 (135 ms) | 272 to 305 ms / 10 (150 to 170 ms) |
| Phone: Conversation → Tasks, p75 | 300 ms | 287 ms | 314 to 329 ms |
| Phone: Wiki → Conversation, long tasks over 100 ms | 0 | 0 to 2 (124 ms) | 7 to 10 (130 to 168 ms) |
| Phone: Open a thread, long task over 100 ms | 0 | 0 | 0 to 1 (104 ms) |
| Computer: Open a thread, long tasks over 50 ms | 0 | 10 to 11 (64 to 75 ms) | 10 to 11 (76 to 94 ms) |
| Computer: Home → a space, long tasks over 50 ms | 0 | 0 to 1 (56 ms) | 3 to 9 (57 to 81 ms) |
| Phone cold start, LCP / FCP | 2500 ms | 1344 to 1356 / 464 ms | 1504 to 1536 / 456 to 560 ms |
| Computer cold start, LCP | none | 216 to 224 ms | 256 to 300 ms |
| Scroll through 1000 messages, fps / heap growth | 55 fps / 50 MB | 60 / 27.2 MB (computer), 60 / 0.2 MB (phone) | the same |
| First screen (`first-screen-budget.test.ts`) | 250 KB brotli | 231.4 KB | 231.5 KB |

**The after column is slower than the before column on the busy-space moves and on the cold start, and this batch does not explain it.** It is
what the CI runs say; the same machine says otherwise. Alternating main's tree (3 runs), this branch at an earlier head (2) and its final head
(2) on one machine (unminified builds, the module's phone profile, CI's sizes), main / earlier head / final head: Conversation → Tasks 282, 289,
290 / 274, 288 / 259, 288 ms; Spaces → a space 274, 258, 260 / 259, 260 / 259, 261 ms; Wiki → Conversation 253, 244, 244 / 255, 242 / 245, 257 ms;
tasks over 100 ms, 0 to 5 in every run; cold-start LCP 1388 to 1468 / 1460, 1504 / 1348, 1420 ms. The gap in the table is not shown to be code
and not shown to be the runner: **unverified, to look at again in the next batch's run**. One piece of the cold start was mine and was taken out:
preloading the Geist font (the #1740 review's item) delayed the first paint by 86 ms on a first visit and by 190 ms on a visit with the font
cached (Fast 4G, 4x CPU, ten samples each, locally), and the swap it was meant to hide moves nothing (layout shift 0.000), so it is not in this
change; the CI's FCP is back at 456 ms.

## What cost it, and what changed

**Observed** (a Chromium trace of a Board close at 4x CPU, local): one click task of 107 ms held the commit that closes the sheet, the whole page's
style worked out again when the root left `inert` (a forced recalculation of 584 elements by the focus that returns to the card, 25 ms), a second
forced recalculation by the control that comes back with the dock (`publishTopEdge`, 25 ms) and a third in the frame after, because the dock's
class changes the page's padding (15 ms). React also moves the focus back to the control that had it when a commit moves it.

- The focus returns to the opener in the task after the press, not inside it (`ui/Overlay.tsx`, `docs/design/motion.md` rule 3).
- A control that mounts is measured in the next frame, not in the commit (`ui/edgeInset.ts`, the same rule `publishHighestTopEdge` already had).
- The thread's close gives the focus back in a task of its own, and an empty composer that mounts reads nothing (`app/OneConversation.tsx`,
  `ui/useAutoGrow.ts`).
- Tasks reads again on a focus only when its last read is over a minute old (`work/ProjectTasks.tsx`), the shell's rule (`AppLayout`), where it was
  four requests and a flicker of the owners' labels on every focus.
- A Wiki page reads its comments once when its room starts (`comments/useDocComments.ts`).
- Styles that an earlier screen draws come with the code that draws them (the #1740 review's list): `.ws-pages*` with `WorkPagination`,
  `.message-body--removed` with `messageParts`, `.thread`, `.thread__pane` and `.thread__opening` with the entry chunk's `pending-view.css`
  (`tests/app/early-styles.test.ts` keeps them there).
- Tasks → Wiki made 8 requests, `GET /api/v1/docs/<id>/comments` twice; it makes 7 now, none repeated (`test_navigation_requests.py` holds it at 7; 6
  needs a change on the server).

## What is left, with the cause

Unmet, and kept open in #1690 (nothing was lowered):

1. **A phone sheet's open puts one task of 51 to 65 ms on the main thread, every time** (Board, List, conversation card: 15 to 20 of 20 samples;
   the budget is none over 50 ms). **Observed** (a trace of a Board open, 4x CPU, tracing on, so a task 2 to 2.5 times as long as the CI's): the click task
   is JavaScript of 96 to 126 ms that holds a forced recalculation of the style (30 to 42 ms for 57 elements, 25 to 34 ms of it in
   `Document::rebuildLayoutTree`) and a forced layout (16 to 20 ms), both made by the focus that the surface takes in its open effect, then
   19 ms of style for the whole page (680 elements) when `#root` turns inert. **Inferred**: most of it is the work of showing the sheet's own
   new nodes, which has to be done once, and the inert flip is a seventh of the task. Turning `#root` inert one task later
   would take 17 ms off (measured by letting the flip wait a task: 147 to 157 ms → 130 to 140 ms) and still not bring it under 50 ms, and it
   changes when the page behind stops answering, which about fifty places in the UI tests read; it was not done. What would: showing the sheet's frame
   first and mounting its content in the next task (a design question for the sheet: the first frame today is already its content).
2. **Thread open, Create and the long press drop 6.5 to 16 % of their frames** (budget 5 %), and the thread's close has a task of 58 to 126 ms in
   every sample. Not found: the CPU profile of the close is flat (React's render and commit of 35 ms, no function above 4 ms).
3. **A busy space's conversation mounts in one commit of about 50 rows of 25 elements each**: phone Spaces → a space and Wiki → Conversation have
   10 tasks of 130 to 170 ms (budget 100 ms) and Conversation → Tasks p75 is 287 to 329 ms (budget 300 ms); on the computer, Open a thread has
   10 to 11 tasks of 64 to 94 ms and Home → a space up to 9 of 57 to 81 ms (budget 50 ms). The CPU profile is flat (`RootItem`, `useTouchActions`,
   the message text's parsing); two forced layouts are visible (`useSpareHeight`, `scrollerOf` in `LoadEarlier`). A real fix mounts the rows
   in stages or windowed: a change to the conversation, not a hot spot.
4. **The Home screen shifts on a phone's cold start** (layout shift 0.11 to 0.22, over the 0.1 "good" line, which is not one of the #1690
   budgets): `home__need` grows from 141 to 311 px when its cards arrive and `home__rows` moves down by 132 and then 170 px. **Observed** locally, with and without
   the font preload. Reserve the cards' height from the first frame.

## Round 2 (2026-12-10): what draws again behind a sheet

**Observed** (reading the code; no profiler trace): a task or thread sheet changes the address, and `OneConversation` (`useLocation`) and the Tasks view
(`useSearchParams`) draw again for it, so the conversation's stream built every row's element again and the board's cards were drawn again, in the tasks
after the tap. `ConversationStream` and `TaskBoard` are now `memo`s with props that keep their identity across such a change (the roots object, the
`reveal` object, the filter compared by value, the board's handlers). An Overlay that opens in the commit where another closes (`onClose(); item.run()`)
now takes the closing one's opener, so its close gives the focus back there (the #1753 review's P3, by reading; no UI test covers it yet).

Chromium on GitHub Actions, `phone_performance`, one run each: main at `79dbbd868` (run 48654466930) and this branch at `3ffd7f3dc` (run 48655484912).
Runner noise is 10 to 30 %, so only the long-task counts of the conversation card are a likely change.

| Sheet | tap to motion p75 | long tasks | dropped frames |
| --- | ---: | ---: | ---: |
| Task from a conversation card, open | 72 → 67 ms | 16 → 8 | 0.0 → not read |
| Task from a conversation card, close | 85 → 67 ms | 18 → 4 | 7.1 → 4.7 % |
| Thread from Replies, open / close | 88 → 74 / 87 → 89 ms | 1 → 3 / 22 → 20 | 11.3 → 8.7 / 13.3 → 10.3 % |
| Task from a Board card, open / close | 74 → 74 / 55 → 56 ms | 17 → 18 / 2 → 2 | 0.8 → 0.4 / 7.0 → 3.9 % |
| Create (+) | 75 → 74 ms | 4 → 4 | 9.4 → 9.1 % |
| Task from a List row, open / close | 89 → 75 / 71 → 70 ms | 20 → 20 / 7 → 4 | 0.8 → 0.0 / 8.4 → 1.0 % |

Still unmet, nothing lowered: the open of a Board card, a List row and a conversation card keeps its one long task (the sheet's own mount), and the
thread's close keeps 20 of 22. **Not done: windowed or staged row mounting.** No recorded rule forbids it (`content-visibility` is named in #1689), but
the stream turns `overflow-anchor` off and keeps the reader's place by its own anchors (`anchorRef`, the unread divider, `restore`, `reveal`), so rows
of an estimated height (`content-visibility: auto`) would shift the reader as they are drawn, and mounting only the newest rows first needs those
anchors to reach rows that are not there yet; it is a change to the conversation's place-keeping, not a CSS line.
`interactions_performance` failed on main (the Board/List switch moved into View in #1755: `.seg__b[data-mode='list']` is not in the toolbar); this
branch fixes the module. **Observed** on the fixed module at `43ad9db00` (Chromium, GitHub Actions, run 48659208922, one run, so noise of 10 to 30 % applies): it
runs to the end and still fails the #1690 budgets on the same rows as the "after" table above (computer: Open a thread 10 long tasks over 50 ms, longest
121 ms, Home → a space 3, Wiki → Conversation 1; phone: Spaces → a space 10 over 100 ms, longest 161 ms, Conversation → Tasks p75 318.5 ms, Wiki →
Conversation 10, Open a thread 1). Long list: scrolling 1000 messages holds 60 fps on both (worst frame gap 316.7 ms on the computer, 16.8 ms on the
phone), heap growth 33.1 MB on the computer and 0.3 MB on the phone (budget 50 MB). Interaction p75 (INP) on the computer is 16 to 72 ms in every
step (Open a thread 72, Send a message 48), on the phone 24 to 136 ms (Send a message 136, Open a task 120, Open a thread 104). **Inferred**:
no row is outside the range of the earlier runs of the module, so the memos did not make a budget fail that passed (the module has failed these rows
since it was added); the module has no run of main with the harness fixed to compare against.

## How to measure it again

```sh
FLUX_PERF_PHASES=interactions ./scripts/check_performance.sh        # the whole app, computer and phone, on your machine
scripts/ci_test.sh --shards 2 <pushed SHA> ui chromium phone_performance interactions_performance   # on GitHub Actions
```

Compare medians of at least three runs, and read the three untouched sheets (Owner, Due, Search) beside the rows you changed: they tell how
fast that runner was.
