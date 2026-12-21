# What genesiscz wants from a UI

The maintainer of GenesisTools (genesiscz) reviews every surface by using it for real, usually in the middle of a
task, often with agents working beside them. Their requests come as screenshots with a list of what got in the way.
This file generalizes those requests into principles, so an agent can find the next gap of the same kind before they
have to point at it. Each principle names where it came from; `SKILL.md` ("What the owner asks for") holds the older,
widget-specific lines. Principles 1 to 13 came from the native windows. Principles 14 to 28 came from the work web
dashboard (`src/work/ui`, reviewed 2026-12-08 to 2026-12-15); they hold for a native view too, and
[checklist.md](checklist.md#any-surface-native-or-web-2026-12-15) has them as short check lines.

Use it two ways: before you design or change a surface (do these without being asked), and when you audit one (each
principle is a question to ask of every view).

## 1. One engine per concept, every surface reaches it

A behavior the CLI already has (a bounded clip with a tone, an answer with choices and a comment, the look-alikes one
answer settles) is the behavior the window has, through the same TypeScript code. A second implementation in Swift
always drifts and always misses something: the meetings window played audio from a time to the end with no tone,
while `tools meetings listen` cut a clip and beeped at the asked point (2026-11-09).

Ask: does this view call the engine the CLI calls, or does it rebuild part of it? What does the CLI do that the view
does not?

## 2. Nothing moves under the pointer or the eye

A confirmation, an error or a new row never pushes content. Notices float over the content (the GenesisKit notice,
with Undo, for a configurable time, 30 s for a decision). An answered or removed row keeps its place, marks itself
and folds its controls with a short animation; it does not vanish and pull the list up. Lists never reorder while they
read them.

Ask: after each action, is the next thing they want to look at still where it was?

## 3. Every reference is live

A time is a play button for that span. A count opens what it counts. A file, a commit, a frame, a document line, a
person is a link to it. A reference they have to copy and look up by hand is a defect.

Ask: which text on screen names something they could want to see or hear, and does a click give it to them?

## 4. Show the moment, not the whole stream

Audio or video plays a bounded span around the point in question, with the point marked (a marker on a timeline, a
tone) and a way to jump straight to it. Never play to the end by default, never make them wait 5 to 10 s for the part
that matters. Zooming out, switching views or opening details never stops what plays.

## 5. A question says what it asks at a glance

A question or decision is structured: who, what was said, when, what it decides, the choices. Bullet points, the
quoted text set apart from the explanation, the decisive part first. If they must read a whole paragraph to learn
what is being asked, it is a defect. The answer controls sit next to the question, with the likely answer first.

## 6. Answer in place, fast, and reversibly

The common action is one click or one key; editing a suggestion happens in its row (double click or Return), with
an own answer and a comment always possible. After an answer the chosen control stays highlighted, the next item
comes up by itself (it plays, it is selected), and every answer has Undo or "Revert and edit" right there.

**A decision and what it caused are one transaction** (the owner, 2026-11-11, the "This also affects" sheet):

- Undo of a decision undoes everything it carried with it (the look-alikes it settled, the lines it rewrote, the
  dictionary entry it taught), in one step. Leaving the carried items decided after an Undo is a defect.
- Changing a decision to another answer asks again about the items it carried, with the new answer, because they
  were settled for the old one. Never keep them silently on the old answer, never move them silently to the new one.
- Each carried item can be rejected on its own, in the same place it is shown: struck through, and unstruck by one
  more click. A rejected item leaves the transaction (it is no longer tied to that decision), so a later Undo or
  change does not touch it.
- **Every play, open or show button does something.** A clip longer than the limit plays its start and says so; it
  never answers with an error notice (`too-long`, 2026-11-11).

## 7. One component per concept

The same thing looks and behaves the same everywhere: one play control, one row, one notice, one timeline. Two
buttons that do the same thing with two designs (a "Play" button on questions, a bare time link on items) are a
defect even when both work. Shared pieces live in GenesisKit.

## 8. Opinionated means configurable, near where it acts

Every choice a reasonable user could want another way (how much context to play, a tone and its sound, autoplay,
how long a notice stays, a placement, an order) is a setting with the best pick as its default
(`.claude/rules/opinionated-settings.md`). For a working surface they want those settings reachable from the surface
itself (a side panel or popover), not only in a far Settings window.

## 9. Say what the system knows, and what an action will also change

If the engine knows that one fix also affects other items, sections or meetings, the action says so before it
happens and lets them choose: "Just this" or a selection, each part checkable on the spot (playable, viewable). A
merge or a rename names what it touches. Silent side effects and silent no-ops are defects.

Rules for that list (the owner, 2026-11-11):

- **Never list what is already being asked.** An item whose span, target or text equals the one being decided
  (a look-alike over exactly the same range) is the same question: merge it, do not ask it twice. Asking again for
  what was just picked reads as the engine not knowing what it does.
- **Each listed item carries the same evidence as the item that asked.** If the question quotes only the words one
  speaker said while three talked over each other, every look-alike in the list quotes its own speaker's words the
  same way, with its play control. An item shown only by a label and a time cannot be judged, so it cannot be
  confirmed.
- **Name things by what a person sees**: "Speaker range 29:33–30:23" and the people in it, never a bare id ("114",
  "i43") in a sheet, a notice or an error.

## 10. Build from what is already known

Inputs complete from the data the system already has (calendar people, contacts, earlier meetings, project names)
and still accept a new value. A list of people, projects or terms that exists in three places is one list they can
manage (add, merge, rename) in one view.

## 11. Windows stay where they put them; agents never take their place

A floating panel they opened stays open until they close it; focus moving to another app (often an agent's) does not
close it (the capture picker, 2026-11-09). Background work never steals focus or moves their pointer.

## 12. Failures are readable and actionable

An error shows what failed, why, and the next step, in the surface's own style, with buttons such as "Copy context
for agents" or "Draft an issue" (the recorder failure notice, 2026-11-09). Raw stderr in grey text is a defect.

## 12a. A state that differs looks different

Suggested, confirmed, rejected and pending are different states, and each has its own color AND its own glyph, so it
reads at a glance and also without color (the owner, 2026-11-11: a suggested speaker chip was indistinguishable from a
confirmed one). A slightly different shade of the same chip is not a different look. Pick from the shared hues
(`KitHue`): a suggestion is tentative (a blue tint, a dashed or outlined chip, a "sparkles" or "questionmark" glyph,
the confidence shown), a confirmed answer is solid (green, a checkmark), a rejected one is struck through. Check every
place the state shows (row, chip, timeline marker, sheet) uses the same pair.

## 13. More data, shown honestly

When the system reads less than is there (OCR missing small text, a transcript missing a stretch), they want it to
read more, and the view to show both what changed and everything it read ("All text" beside "Changed lines",
2026-11-09), with the counts.

## 14. A name before an id

A person, a session, an agent, a project or an item shows by the name somebody would say, with what tells two of
them apart beside it (the project, the model, when it last worked). The id stays behind the name: in the tooltip, in
a detail line, and behind a copy button, because they do need it for a command. A list where rows differ only by an
id is a list they cannot use (the work web's person picker and Workers page listed `claude-code-1a2b3c4d` rows; the
maintainer, 2026-12-15: "I have no … clue who is what, it is missing a name; it is missing a copy session id").

Ask: for each id, hash or key on screen: what would they call this thing, where does that name live (a session
title, a handoff, a branch), and is it the first thing in the row? Can they copy the id in one click? Which two rows
look the same?

## 15. Every word on screen explains itself

A label that comes from the data model ("Text", "body", "ref", a kind, an enum value) means nothing to a reader. A
label says what the thing is in their words, and a label that names an origin says the origin of what ("In the
text", "In a comment by Alice") and takes them there (an attachment row carried the word "Text", which meant "this
link was found in the item's text"; the maintainer, 2026-12-15: 'what is "Text"?').

Ask: for each label, chip and column title: is it a word of the user or a word of the schema? Could they explain it
to a newcomer without the code? If they hover it or click it, do they learn more?

## 16. A value changes where it shows, from the real choices

What they can read and the system lets them change has its control on it: a pen on the row, a click on the cell, a
picker on the chip. The picker lists the things that exist (the live sessions, the people who worked here, the tags
in use with how often each is used), searchable, with enough beside each choice to pick the right one, and it still
takes a new value. Free text for something the system could list is a defect. A hover on a cut value shows all of it
(the maintainer, 2026-12-15: "Can you place a pen icon there so i can edit it?", "on hover i should see a tooltip
with the whole link", "it would be nice to be able to select a worker here (maybe just give a list of sessions …
so i can assign it)"; 2026-12-09: tags as a select with autocomplete and usage counts).

Ask: for each value: can it change? Is the control on the value, or do they have to open something else? Does the
control offer what exists, and can they tell the choices apart?

## 17. A link lands on the thing

A click on a reference opens that one thing, or the list filtered to it with the filter shown and one click to clear
it. A link to a whole list with a fragment (`/workers#worker-…`) leaves them to find the row. Lists of one family
(activity, workers, items) share one filter bar: the same controls, words and address parameters, so a filter learned
once works on each. Arriving with a filter in the address shows that filter as a chip. And a link is a real link:
Cmd-click and middle click open a new tab, and the address can be copied (the maintainer, 2026-12-15: "clicking that
worker just opens …/workers#worker-claude-code-1a2b3c4d but that shows the whole list. there should be the similar
filter like we have in the activity"; 2026-12-09: "cannot cmd + click").

Ask: where does each link land, and is the thing it named the first thing they see? When they arrive by a link, can
they see why the list is short and undo it? Does the sibling list have the same filter bar?

## 18. A list has a way to all of it

A list longer than a screen says how many rows exist and how many it shows, and has search, the filters of its
family, a sort and a way to the rest ("Show 50 more"). A plain capped list hides data, and they cannot know. Rows
that look alike (five items titled "Update the translations") carry what tells them apart: the project, the parent,
the id (the calendar's list of items with no due day; the maintainer, 2026-12-15: "maybe there should be a filter /
search / autocomplete in this list? Now its just plain list and i can't even load more...").

Ask: how many things belong in this list, and does the list say so? What happens at the cap? Can they find one row
by typing? Is the list also a side panel somewhere, and does that copy have the same tools?

## 19. An empty state does the next step, and every door can do it

An empty view never only states a fact and names data they should add. Before you write "give items an estimate",
check that every door that makes items (the CLI, the MCP tools, an agent's handoff, the web form, the native window)
has that field; a hint that names a step no door offers is an invented instruction. Then the view itself shows the
rows that lack the value, with the control to give it in place, and other views of the same data (by count, not
estimated, not planned). A start screen with no query is not empty either: it offers what they most likely came for
(last opened, newly added, changed lately, their earlier searches), each a block (principle 27) (the maintainer,
2026-12-15, about "No open item has an estimate yet. Give items an estimate…": "does the surfaces / doors of where
the agents are doing this even have field for that? Also i guess you should then be able to see lists / tree of those
which have no estimate"; about search: 'empty "welcome" screen of search should probably give me some "probably
searching for this" / "last open" / "newly added"'; 2026-12-09: "no way to add a work item").

Ask: what do they do next from this empty view, and can they do it here? Which doors write the missing value, and
which do not? What would they want on this screen before they type anything?

## 20. A view names its lens, and they can change it

A view that places things by one field of several (a calendar by due day, a chart by estimate, a board by state)
says in words which field it uses, and lets them switch to the others that make sense (start, created, updated,
closed). The switch stays honest: it says what the other lens cannot do (a drop can write a due day, it cannot
write a creation day) and where the rows with no value for it are (the maintainer, 2026-12-15: "maybe i should be
able to see the calendar based on a specific column - i guess creation date isnt the same as due date and maybe i
just want to see all that were created today etc? but make it somehow smart so it doesnt confuse me").

Ask: by which field does this view place, group or count, and does it say so on screen? Which other field would a
person expect? What happens to a row that has no value, and to an action that makes no sense under the new lens?

## 21. A time reads whole, and urgency has a colour

A time shows its day and its clock time together ("9. 12. 17:48"), not a bare "17:48" under a far header. A long day
name carries the short numeric date beside it ("Wednesday 23. 10."). A relative time ("3 d ago") has the exact time
behind it on hover, and the text follows one setting (relative, dates, as fits). A thing with a life in time shows
its times as columns they can show and sort: created, updated, start, due, closed, waiting since, snoozed until.
What is late, due soon or stale carries a tone AND a second cue (a glyph, the words "2 d late"), and the limits
(soon is 3 days, stale is 14) are settings (the maintainer, 2026-12-15: "you can also include the date in the time.
the date can also have (23. 10.) format next to the title"; "i am kinda missing time columns ... and on several
places there could be various colorization based on the time remaining / overdue").

Ask: for each time: can they tell the day and the exact moment without looking elsewhere? For each list: which times
does a row have, and can they see and sort each? What is late here, and does it read late without colour?

## 22. Their text and the app's chrome never look alike

Text they wrote (a markdown body with its own headings, a comment, a proof) and the words of the app (field names,
section titles, hints) differ at a glance: a container, a type scale, a rule between them. In a detail where a
property label and a heading of their markdown have the same size and weight, they cannot tell a field from content
(the maintainer, 2026-12-10: "flat, hard to read, what is a field and what is a title of the markdown").

Ask: squint at the view: which lines are the app speaking, and which are the user's words? Would a `## Heading`
inside a body be read as a section of the view? Does a long body push the fields out of sight?

## 23. One component, a variant per host, and room follows the content

A thing that shows in several places (a detail as a page, a dialog, a side panel, a peek) is one component with a
variant per host. Each variant is laid out for its width and scrolls to its own last line. Space goes where the
content needs it: a column of fixed labels is as wide as its longest label, and the values get the rest. Where the
split is a taste, they drag it: a grip resizes the whole component and the width is kept per host, and an inner grip
between two columns moves only the split, taking from the other column and never from the container. Use the grip
that exists (the reading column of the markdown viewer), so the highlight and the feel are the same everywhere (the
maintainer, 2026-12-15: "I should be able to resize the whole detail component? see how dev-dashboard does it with
the markdown viewer - you can use the same component … and also resize the right panel / left panel (which doesnt
resize the container just takes the width from the opposite part)", "the value column can be just wider because
left is static"; 2026-12-10: "variants per host, each responsive"; 2026-12-09: "the detail cannot scroll").

Ask: in how many places does this thing show, and was each one looked at, at its real widths? Does each scroll to
its end? Where is room wasted beside content that is cut? What can they drag, and is the width there after a reload?

## 24. A thing shows its family

A thing that lives in a tree shows where it stands, in its own detail: the path above it, itself, and its children
(folded when there are many, with their count and progress), each one a link. They should not have to go back to
the tree view to learn what an item belongs to (the References section of an item; the maintainer, 2026-12-15:
"maybe we should see a parent (tree?) / children (maybe folded) here too?").

Ask: does this thing have a parent, children or siblings? From its detail, can they see them and reach each in one
click? Do the counts beside them count the same set as the rows under them?

## 25. A category is a label with a look they own

A type, a severity, a project, a tag: each value of a category is a label with a colour, an icon and a fill that
they set in one settings place, reached from the label itself. A value nobody styled gets a generated look that is
stable for that value (the same tomorrow and on every screen) and never takes the hue the app uses for an alarm.
One label component draws it everywhere: the row, the card, the filter, the detail, the picker. The label's colour
stays inside its chip; the tones for late and failed keep their meaning (the maintainer, 2026-12-15: 'the "Types"
and "Severity" and "Project" probably should be a "labelS" that i can like change color / icon / background of that
label etc somewhere in the settings and they should be auto-generated for those which dont have it already').

Ask: which values on screen are categories? Does each have the same look on every screen, from one component? Where
do they change it, and how do they get there from the label? What does a value nobody styled look like?

## 26. The note of an action shows where a reader looks, and what it names is a link

An action that takes a note (the proof of a finish, the reason of a drop, the why of a reopen) puts that note where
a reader of the thing looks for what happened: in its story, among the comments, with who and when. A note kept
only in a field of the record reads as "closed without a word". The note is markdown, and what it names (a merge
request, a commit, another item, a path) is a link to it. A wrong note can be corrected, and the correction is in
the history. Where a note is missing, the row says so (the maintainer, 2026-12-15, relayed from another session:
"why did you close the workitems without any note / proof? … did you link it correctly? … You should be able to do
normal markdown there … maybe that should automatically become a comment when closing with a message").

Ask: for each action that takes a text: where does the text show afterwards, and would a reader find it without
knowing the field exists? Are the things it names links? Can it be corrected? What does the row say when the note
is missing?

## 27. Build blocks, not screens

A section that answers one question ("last opened", "newly added", "changed lately", "not estimated", "waits for
me") is a block: one component with its own data, title, count, empty state and a link to all of it, registered by
name in one table. Screens are made of blocks, and a setting says which blocks a screen shows and how many rows.
Before you build a section, look for the block, the list, the row, the cell and the picker that exist, and use them.
When a second screen needs something that lives inside the first, lift it out first; a copy is the defect of
principle 7 with a delay (the maintainer, 2026-12-15: "be sure to reuse the components that are already done if
possible. Make sure you have a good set of building blocks / views that you can re-use wherever"; "again this is a
bunch of building blocks such as the last open which can be also shown somewhere on another screen").

Ask: which sections of this screen would help on another screen? Does each one work with no prop of this screen?
Which block, row or cell did the change reuse, which did it copy, and which new piece did only one face adopt?

## 28. Many copies open at once cost nothing

They keep many tabs and windows of one surface open for days. Each copy registers its listeners once (never in a
path a render runs), a change made in one copy reaches the others once and settles (a copy that applies a received
change must not announce it again), and a hidden copy does only what its visible parts need (the count in its tab
title), paced. Test with N copies, never one: open five, change one setting, then count the listeners and the CPU
of each (2026-12-15: one browser process per open tab of the work web sat at 100% CPU, because a `storage` listener
was added on every render and one saved setting made every other tab redraw without end; a second defect behind
it: a hidden tab read every query again on every change).

Ask: what does this surface register on something global (the window, the document, a store, a socket, a timer),
and how many of each exist after ten renders? What does a copy do when another copy writes? What does a hidden copy
do each second, and which of that can a person see?

## How to use this in an audit

For each view: walk principles 1 to 28 (with 12a) as questions, note each gap with the screenshot or the code line, score it 1
to 10 by how often they would meet it and how much it slows them, and propose the fix in terms of the shared engine and
GenesisKit component it should use. Find gaps of the same kind as their examples; do not stop at their examples.
