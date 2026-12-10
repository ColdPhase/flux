# The order in a column and the Tasks toolbar

Part of the final design "Prostota" ([README](README.md)), kept in its own file because the README is at its size limit
(`docs/agents/evaluation.md#evidence-size`). Decision C-93 in `docs/product/decisions.md`; issues
[#1695](https://github.com/ColdPhase/flux/issues/1695) and [#1696](https://github.com/ColdPhase/flux/issues/1696). Founder direction, Hubert, 2026-12-08, mockup boards 1, 3, 5, 6 and 7.

## The order in a column (#1695)

- **A card has a place in its column, shared by everyone in the space.** A new task is on top; a task whose status changes lands on top of its new column. The List grouped by
  Status shows the same order, and others see a move live.
- **By mouse or pen** a card is dragged above or below another, in its column or another. **A 2 px ink line (`--inv`) shows where it will land**: above the card whose middle the
  pointer has not passed, or under the last card. The line is drawn on the card, not between rows, so nothing moves while dragging. Dropping on its own place changes nothing; Esc
  cancels. Into another column the move is the status change (its Undo toast stays), then the place.
- **By keyboard**, Alt+Up and Alt+Down on the focused card move it one place up or down its column, the focus stays on it and a polite line says "“Title” is now 2 of 5 in To do".
  Space, the arrows and Space still move it between columns; 1 to 4 still set the status.
- **On the phone** a long press, then a drag, moves a card within the shown status (the app's own reorder, as the spaces list has); a move to another status is made in the panel.
- **Priority, label, owner and due day never sort a column**; they are marks and filters. Motion uses the tokens only.

## The toolbar (#1696)

- **Computer, one row:** `[Search tasks] [Mine] [This week] [Urgent] [active choices ×] … [Filter (n)] [View ▾] [+ Task]`. **Phone:** Row 1 is the search pill, a 44 px **Filter** with a
  badge and a 44 px **View**; Row 2 the chips in one row that scrolls sideways; then the status row as before. The same control is in the same place in both views.
- **Chips** Mine, This week (Due: This week) and Urgent (Priority: Urgent) are toggles; a pressed chip is ink (`--inv` with `--oninv`). Mine keeps its meaning: your tasks and your
  agents' tasks. Any other active choice is a chip with a ×; with anything active, **Clear filters** and "5 of 14 tasks" follow.
- **Filter** (a popover on the computer, a bottom sheet with Done on the phone) has People (the space's people and agents, and No owner), Labels (with their dots and counts), Due
  (Overdue, Today, This week, No date) and Priority; several choices of one section match any of them, and every section given must match. **Filter (n)** counts the choices.
- **View** opens "Show tasks as" (Board, List) and "Group the List by" (Status, Person, Due, Label, Priority); its button names the view ("Board", "List · Person").
  Grouped by Person a task with several owners is under each owner and No owner is its own group; by Label it is under each of its labels. A group holds the rows of the page loaded.
- **The address holds the filters:** `?people=human:<id>,none&labels=<id>&due=week&priority=urgent&group=person&q=text` next to `view`, `status` and `show=mine`; a change is a history
  entry, so Back and Forward restore it and a shared link opens the same view. The Board's columns and the List read them on the server, so paging stays right.

## What a card and a List row count (#1696)

- **The meta row** holds, in this order: the priority mark when it is not Normal, the number, the due day, **↻** when the task repeats (it always has a due day, C-94), `☑ 2/5` for the checklist
  (C-89), **`↳ 1/3` for its subtasks that are Done of all**, **a speech bubble and the number of messages in its discussion**, then the owner. **Each of the last three shows only when it is not
  zero or set**: no `0/0` and no `0` beside a bubble. A screen reader reads each in words ("Subtasks: 1 of 3 done", "6 messages in the discussion", "Repeats, every 2 weeks on Friday"); the
  Polish words follow the plural rules (1 wiadomość, 2 wiadomości, 5 wiadomości).
- **The row wraps whole items**: a line breaks between the due day with its ↻, a count with its icon and the next, never inside one. The Board's meta row is a wrapping flex row of such items with
  the owner at the right end; the List row's line is the same items in text, and on the phone it stays one line, so an item that does not fit is left out of sight whole, never cut in half.
- **Subtasks** are the tasks that are part of this one (C-81) whose creation was not undone, counted Done as the panel counts them ("1 of 2 done"). **Messages** are the discussion's messages,
  not the ones the assistant's Undo took back. Both come with the row in the work read (`subtaskCounts`, `messageCount`), in one grouped read for the whole page, never one read per task.
