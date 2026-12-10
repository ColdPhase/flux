# Task fields: checklist, priority, labels, repeat and remind me

Part of the final design "Prostota" ([README](README.md)), kept in its own file because the README is at its size limit
(`docs/agents/evaluation.md#evidence-size`). It is the same design source: the task panel, Create's Task, the Board card and the List row in
the README refer to it. Decisions C-89 and C-94 in `docs/product/decisions.md`; issues
[#1692](https://github.com/ColdPhase/flux/issues/1692), [#1693](https://github.com/ColdPhase/flux/issues/1693) and
[#1694](https://github.com/ColdPhase/flux/issues/1694), [#1697](https://github.com/ColdPhase/flux/issues/1697) and [#1698](https://github.com/ColdPhase/flux/issues/1698). Founder direction, Hubert, 2026-12-08, mockup boards 2 and 6 and the pickers board.

- **Checklist** (C-89, [#1692](https://github.com/ColdPhase/flux/issues/1692); founder direction, Hubert, 2026-12-08, mockup boards 2 and 6): it replaces "Done when", which
  Flux never checked off. The panel's **Checklist** section sits between the rows and the subtasks. Its heading reads "Checklist" with "3 of 5" in `--t3` and a
  thin progress bar (4 px, at most 120 px, `--hov` track, `--t1` fill) after it; with no items the section is one quiet line, **+ Add an item**. Each item is a row of
  28 px (44 px on the phone, a finger's width) with a 16 px checkbox (20 px on the phone, 6 px radius, a `--t3` edge, which is the 3:1 a control's edge needs against the page, where `--line2` is not; ticked, a `--inv` fill with a check) and its text: **a tap or
  Space on the box ticks it**, and a ticked item reads in `--t2` with **who ticked it** at the right in `--t3` ("Jonas", "Ada's Planner"; the phone shows it in the
  box's name for a screen reader, not in the row). The text is edited where it is read: a click (a tap) on it opens a one-line field with its
  words, Enter saves, Esc cancels, leaving the field saves; with the field open a **×** at the right ("Delete item") removes the item at once, and on the computer the same × shows
  while the row is hovered or has the focus. **Deleting offers Undo** (principle 6, the app's 10 s toast "Item deleted · Undo"), which puts the item back where it was, with its
  words, ticked again only when the person undoing had ticked it; the other item commands have no toast, because a tick or a rename is as quick to take back as to make. **+ Add an item** opens a one-line field, Enter adds the item and the field stays open for the next, Esc closes it, as
  **+ Add a subtask** does. At most 20 items of 1 to 1,000 characters. Ticking writes no line in the task's discussion: the history says it ("Jonas ticked
  “Dry one probe at 105 °C”", "Ada's Planner unticked …", "Ada added …", "Ada changed …", "Ada deleted …"). Every item change is made on the item as it is now, with no
  version to match, so two people ticking at once both land; the card's `☑ 2/5` and the panel update live for everyone. A task whose creation was undone is read only.
  A person's tick is theirs and an agent's is its own, named as its owners are ("Ada's Planner"). **Create's Task takes items** too: under Details, **+ Add an item** (one-line
  field, Enter adds, the field stays open); each shows unticked with a × and is a checklist item of the new task. **A card and a List row show `☑ 2/5`**
  (the check-in-a-box icon in `--t3`, done of all) when the task has items, after the due day, and nothing when it has none.
- **Priority** (C-89, [#1693](https://github.com/ColdPhase/flux/issues/1693)): one field, `priority`: Urgent, High, **Normal** (the default) or Low. The panel's **Priority** row (between Owners and
  Labels) shows the mark and the word and opens a menu of the four, each with its mark and its key **1 to 4** (a key cap on `--sub` at the right; Urgent 1, High 2, Normal 3, Low 4), the
  chosen one with a check, and Normal says "· no mark on the card". The marks, 14 px, on a card, a List row and in the panel: **Urgent** a filled `--inv` rounded square (4 px) with a bold "!" in
  `--oninv`; **High** three `--t1` bars of rising height; **Low** the same three bars with only the first in `--t3` and the other two in `--line2`; **Normal** nothing (the panel shows "Normal"
  with a dash). Each mark has the name "Priority: Urgent" for a screen reader. **Priority is a mark and a filter; it never sorts a column** (the order in a column is the space's, shared by everyone, #1695: [tasks-order-toolbar.md](tasks-order-toolbar.md)).
  Create's Task has a **Priority** chip beside Owners, Due and Link: "Priority" while Normal, the mark and its word once chosen, opening the same menu (a sheet on the phone, a row in its properties card).
- **Labels** (C-89, [#1694](https://github.com/ColdPhase/flux/issues/1694)): labels belong to a space: a name of 1 to 40 characters, unique in the space whatever its case, and a colour. A task has 0 to 10. They are
  pills (see [Label colours](#label-colours)) under the title on a card, in a List row's line and in the panel's **Labels** row, which ends with a 24 px **+**. The **+** (and Create's **Labels** chip) opens the
  picker, a popover of 280 px (a sheet on the phone): a search field, the space's labels each with a checkbox, its colour dot and the number of tasks that have it (`--t3`), a tick adds it to the
  task and unticking takes it off at once; when the search matches no label, one row, **+ Create label “Irrigation”**, opens a row of the seven colours (20 px dots, the chosen one ringed in `--t1`; Teal
  first) and makes the label, which the task has at once. A line under it says "Labels belong to the space. Anyone in it can add one; rename or delete in Space settings." **A guest cannot create a label**
  (they use the labels there are). **Space settings has a Labels section** for the space's admins, under People: each label as a row with its dot (a button that opens the seven colours), its name edited where it is read
  (Enter saves, Esc cancels) and a **Delete** asked once in place ("Delete Hardware? It comes off 6 tasks."); deleting takes the label off every task and nothing else. A rename or a colour changes every pill at once.
  The history says "Ada added the label Hardware" and "Ada took off the label Hardware".

- **On the phone's half sheet** the rows keep this order and scroll in the panel's own scroller above the message field. Status, Owners, Priority and Labels show on
  opening at the common phone sizes (390×844, 412×915, 430×932); the rows after them (From, Due, Remind me, In this task) come into view whole by scrolling, none
  stays behind the field. `test_adaptive_matrix` holds both.

## Label colours

A task's labels (C-89, [#1694](https://github.com/ColdPhase/flux/issues/1694)) are the one colour outside the agents' (see the README's [Agent colours](README.md#agent-colours)). They take a colour each from the same
muted palette, seven of it: Teal, Indigo, Ochre, Clay, Sage and Plum from its table, and **Grey** (`--t3`: light `#636363`, dark `#A1A1A1`); Rose is for agents only. A label is a pill with a 6 px dot in its colour and its name
in `--t2` on the colour at 10 % (`color-mix` over the surface), 20 px high on a card and a List row and 22 px in the panel. The name carries the meaning, so the colour is never alone (principle 4), and
`scripts/check_contrast.py` holds the name on every pill to the same APCA bound as `--t2` in both themes on the surfaces a pill sits on (the page, a card, a row's subtle fill); on the hover fill it holds the WCAG 4.5:1 bound.
- **Repeat** (C-94, [#1698](https://github.com/ColdPhase/flux/issues/1698)): the **Due** row's date picker has a **Repeat** section under the month (a heading "Repeat" in `--t3`, then rows of 32 px, 44 px on the phone, the chosen one
  with a check and a `--hov` ground): **Never**, **Every day**, **Every weekday**, **Every week on Friday**, **Every 2 weeks on Friday**, **Every month on the 4th** (the weekday and the number are the picked day's) and
  **Custom…**. **By keyboard** the choices are one radio group: Tab reaches the chosen one (the first when none is chosen) and passes the rest, and the arrow keys move to the next or previous choice and
  choose it (round at the ends), and the Unit choices of Custom… work the same way; Enter, Space or a press on Custom… moves focus into its first field (its row says it controls those fields), and an Esc pressed in the first frame after the picker opens closes it and gives focus back to the
  Due button, as a later one does. Custom opens in place: "Every [ 1 ] [day | week | month]", for weeks seven weekday toggles (Mo to Su, 32 px, the chosen ones `--inv`) and for months a day of the month (1 to 31, "on the 31st: the last day of a shorter
  month" in `--t3`); Done saves it, Esc keeps what it was. A note under the section says when the next one comes: "When #1 is done, the next one appears in To do for Fri 18 Dec, with the same owners, labels and an unticked
  checklist." (`--t3`, 12 px); with Never the note is gone. Choosing a repeat for a task with no due day sets **today** and the picker shows it; **Clear** on the due day clears the repeat too (the picker says so once: "Clearing
  the day stops the repeat"). **A repeating task shows ↻** (the two-arrows icon, 13 px, `--t3`, the name "Repeats" for a screen reader) after the due day on a **Board card** and a **List row**, and the panel's Due row reads
  "Fri 18 Dec · ↻ Every 2 weeks on Friday". Marking a repeating task Done needs no extra step and its toast is the same as any task's ("#4 moved to Done", Undo), whose Undo takes the next task back with the Done (principle 6). The history says "Ada set the repeat to Every 2 weeks on Friday", "Ada stopped the repeat".
- **Remind me** (C-94, [#1697](https://github.com/ColdPhase/flux/issues/1697)): the panel's **Remind me** row (the last field row, right after Due, below Status, Owners, Priority and Labels) reads "Not set" in `--t3`, or "Tomorrow, 9:00 · only you" (the day in words, the time, and "only you" in `--t3`:
  nobody else sees it, and it is not in the task's history). It opens a menu (a sheet on the phone): **Later today** 18:00, **Tomorrow** 9:00, **The day before it's due** 9:00, **Next Monday** 9:00 (each with its clock at the
  right in `--t3`; the ones already past are not offered) and **Pick a date and time…**, which opens the date picker with a time field (the person's own clock; the minute step is 5); the chosen one carries a check and a
  **Clear** closes the menu. The note under the menu reads "A reminder is only yours. At its time it is an item in your Inbox and a push if your notifications allow it." A reminder that has come is gone from the row.
  **In the Inbox** it is an item like the others, kind word **Reminder**: the title "#1 Calibrate the soil moisture probes in the raised beds", the line "Reminder · Doing · overdue since Fri 4 Dec" (the state as it is **now**: "Done" for
  a finished task; the due day only when it is overdue or today) and two buttons: **Open** (the task's panel) and **Remind me later** (the same reminder 3 hours ahead; the item is put away and the toast says "Reminder set for 21:00", with no Undo: a reminder is put off again or cleared from the task's Remind me row). A reminder is never grouped with anyone else's notices, and a reminder on a task you can no longer read does not come.
