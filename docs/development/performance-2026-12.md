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

## Before (main at `cfda7282e`, GitHub Actions run 48214101569)

`phone_performance` failed 12 of its 16 sheet rows, and `test_navigation_requests` failed on one navigation:

| Phone sheet (4x CPU, Fast 4G) | tap to motion p75 | long tasks (longest) | dropped frames |
| --- | ---: | ---: | ---: |
| Task from a conversation card, open | 72.5 ms | 12 (87 ms) | 2.0 % |
| Task from a conversation card, close | 70.4 ms | 8 (70 ms) | 1.1 % |
| Thread from Replies, open | 85.8 ms | 3 (67 ms) | 10.7 % |
| Thread from Replies, close | 89.2 ms | 22 (88 ms) | 5.0 % |
| Task from a Board card, open | 73.3 ms | 15 (71 ms) | 0.4 % |
| Task from a Board card, close | 87.5 ms | 20 (102 ms) | 1.5 % |
| Create (+) | 74.7 ms | 3 (83 ms) | 9.4 % |
| Task from a List row, open | 74.2 ms | 20 (82 ms) | 0.8 % |
| Task from a List row, close | 103.6 ms | 20 (117 ms) | 2.0 % |

Tasks → Wiki made 8 requests, `GET /api/v1/docs/<id>/comments` twice (at most 6).

## What cost it, and what changed

**Observed** (a Chromium trace of a Board close at 4x CPU, local): one click task of 107 ms held the commit that closes the sheet, the whole page's
style worked out again when the root left `inert` (a forced recalculation of 584 elements by the focus that returns to the card, 25 ms), a second
forced recalculation by the control that comes back with the dock (`publishTopEdge`, 25 ms) and a third in the frame after, because the dock's
class changes the page's padding (15 ms). React also moves the focus back to the control that had it when a commit moves it.

- The focus returns to the opener in the task after the press, not inside it (`ui/Overlay.tsx`, `docs/design/motion.md` rule 3).
- A control that mounts is measured in the next frame, not in the commit (`ui/edgeInset.ts`, the same rule `publishHighestTopEdge` already had).
- Tasks reads again on a focus only when its last read is over a minute old (`work/ProjectTasks.tsx`), the shell's rule (`AppLayout`), where it was
  four requests and a flicker of the owners' labels on every focus.
- A Wiki page reads its comments once when its room starts (`comments/useDocComments.ts`).
- Styles that an earlier screen draws come with the code that draws them (the #1740 review's list): `.ws-pages*` with `WorkPagination`,
  `.message-body--removed` with `messageParts`, `.thread`, `.thread__pane` and `.thread__opening` with the entry chunk's `pending-view.css`
  (`tests/app/early-styles.test.ts` keeps them there). Geist is preloaded from `index.html`.
