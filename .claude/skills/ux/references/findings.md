# Wrong on the first try (ledger)

Newest first. **Do not read this file whole** (90 KB): search it by the words of your surface, gesture and component
(`rg -n -i 'sidebar|drag' findings.md`), or print its index (`rg -n '^- 20' findings.md | cut -c1-150`), and read the
entries that match. Each entry: date, symptom as the user saw it, cause, fix, commit. A new entry goes to the top;
its general lesson goes to checklist.md or motion.md as well.

An entry is specific: it names the screen and the element by the words on them, quotes what the screen showed, and
gives the code line that drew it. An entry that could describe another app stops nobody from making the mistake again.

- 2026-12-31 16:40 — **The resting widget kept its display busy all day, and hid what was wrong with it.** The owner asked
  "maybe its some widget or some overlay" about a full WindowServer. An audit of the collapsed state found:
  - *Redraws nobody sees.* The rings of working sessions (`SpinningArc`) moved at every display refresh, and the three
    rails redrew whole with their shadows, 65 to 75 times a second. Fix: eight steps a second on one clock, no system
    shadow on a resting rail (`EdgePanelController.settle`), still rings while covered, locked or asleep.
  - *A dead link looked alive.* With the hub's watch gone the rail kept its old counts and turning rings; only the open
    panel said "Disconnected". Fix: the rail's bottom button becomes an orange bolt that reconnects.
  - *The hover list vanished instead of folding* in 133 of 475 closes: AppKit rounds a window to whole points and the
    test allowed half a point. Fix: one point (`EdgePanelGeometry.shrinks`).
  - *A popup opened on a locked screen* and closed after 15 seconds with nobody there. Fix: it waits for the return.
  - *"Some sources are unavailable" for a whole day*, because the change log of a long session passed 16 MiB. Fix: read
    its last 2 MB.
  - *Work for views nobody drew*: a hidden top panel, and modules that watched files while only their button showed.
- 2026-12-28 06:31 — **Work web: every item without children showed "This page could not be shown. Maximum update depth exceeded",
  and Triage drew three lines of text over each other.** The owner met the first on /item/w_bq64rmum. A walk of 158 item
  pages, 18 routes at 4 widths and 20 addresses with bad values found the rest:
  - *The crash.* The blocker count took any outline on screen, also the one the control reads itself: its answer switched
    its own read off, the count went away and the read came on again (`loadedBlockedBy`, detail/model.ts). It came with a
    review fix that no one opened a leaf item after. Look for: a query whose `enabled` depends on the query cache; open
    the page by its address, with nothing else loaded.
  - *Triage: rows of 32 px with 60 px of text.* `.work-row` sat outside any CSS layer, so it beat every utility beside it
    ("work-row h-auto", "border-0", "px-0", "text-foreground"): 47 kinds of element ignored their own class list. The base
    classes now sit in `@layer components` (styles.css). Look for: an app class and a utility that set one property.
  - *An item page 25,000 px wide.* A session without a title carries its whole prompt as its name, in a grid without
    `minmax(0, 1fr)` (timeline.module.css). Look for: the longest value of each name in the real store.
  - *`/me?tab=nope` and `/workload?from=nope` stopped the page.* The router hands a page the values that `validateSearch`
    left out. Read the address through `usePageSearch` (lib/search.ts).

- 2026-12-27 01:40 — **The widget's hover list, one answer of a monitor: a count over an empty list, a button to a place without
  the message, and a 324 pt column for a long text.** The owner opened "AWS leak sweep …" and met four defects in a row:
  - *"5 earlier answers" stood over "No earlier unread answers remain."* Opening an entry marks it read, and the reader
    of its group (`readInboxGroupEntries`, unread.ts) took its start only from the unread entries: the open itself
    emptied the list. Messages never had one. Now the start may be read, and read entries fill the page, marked "read".
    Look for: a list that is asked for by the same click that changes what it filters by.
  - *"Open in its session" led to "No session · Claude Code · idle 1mo ago"* with a composer, five old decisions and no
    message. A post without a session is filed under a placeholder id, and only messages carried their sender; answers
    were treated as a session's. Now every such post names its sender, offers no session, and opens in the inbox of
    every session with the post on top (`WidgetModel.requestedItem`). Look for: every button that says where it leads;
    press it and find the thing you came for on the next screen, also when that thing is read or old.
  - *The placeholder's screen offered Conversation, Changes, a terminal and "Reply to Claude…"*, and an answered decision
    waited there seven weeks with "3 cmux panes match this session": the pane search looked for the word "unknown". Now
    `WidgetSession.hasNoAgent` drops them, and a delivery to nobody is refused before any search. Look for: a stand-in
    id that flows into a lookup as if it were real.
  - *A long answer read in a 324 pt column, 8 lines at a time.* The list now grows to 640 pt while an entry was opened,
    and stays so until it closes: narrowing on fold would leave the pointer outside and close the list
    (`previewEntryWidth`).

- 2026-12-16 03:04 — **Native Work screen: the first check of the installed app found 8 defects (one major) that 145 kit
  tests and 40 hub tests had passed, and 23 of its 52 checks could not run.** The app was built from `a46804336e`;
  the fixes are `a48ad50285` on the unified branch. Kinds of the web round came back on the native screen, and the
  method added two of its own:
  - *One action, two rows with the same words.* In the inspector's History one claim read as two rows "Claude Code
    5e55a0b1 claimed it 16. 12. 01:27". The store writes a `claimed` change and the `moved` change it causes (open
    to active) in one moment with the next seq, and `WorkItemDetail.swift:244` and `:249` each said "claimed it".
    The web's item activity, its Activity page and its Watching list drew the same pair. Now a move joins the row of
    its claim or give-back when the moment, the actor and the words are the same (`WorkItemDetail.oneRowPerAction`,
    and `oneRowPerAction` in the web's `features/detail/model.ts`). Look for: every command that writes more than
    one change; read its rows in every list of changes, on both screens.
  - *The fixed chip won over the name.* At the default 640 pt the Worker row read "Claude C…" and kept "# 5e55a0b1"
    whole: the copy chip had `.fixedSize()`, so only the name could give way. This is "the wrong part gave way" of
    the web round, in a piece that the web's fix never reached. Now the chip's short id gives way first (its glyph,
    its copy and its tooltip stay). Look for: a fixed-size neighbour of a name, at the default width and not only at
    the widest.
  - *A raw id until a slow read landed.* For the first 4 s the Worker and "Created by" rows read "claude-c…" and
    "claude-code 7a1c0de5", because the harness name came only from the `sessions` read. The web's worker face had
    the same hole. Both now name a harness from the table that the harness drivers generate. Look for: every name
    that comes from a read; look at the screen before that read ends, and with the read failed.
  - *An id twice and no name.* An Assignee that is a session id nobody knows read "a5516e…" beside "# a5516e0e". It
    now reads "Session" beside the chip. Look for: the last step of each fallback chain, where two parts can fall
    back to the same value.
  - *A word of the schema, and a stale name.* The list header said "0 containers" right over "Plan tree 1". The hub
    window was named "Agents" while it showed Work, and the Window menu and Mission Control read that name. Look for:
    each noun on screen against the heading of the section it counts; the window's title after every mode switch.
  - *Two smaller ones.* The letter mark "O" of the project "orchard" read as a zero ("0 orchard"), because the mark
    was monospaced. At a 300 pt list the state circle and the type glyph of "Repair the lantern import" stood under
    the short title.
  - *The check itself touched the owner's app.* The live hub ran on a sandbox home and still wrote the owner's hub
    defaults (the Work inspector width from 640 to 800, the window frame), because `UserDefaults` are per app. A
    background click and an accessibility press each made it the front app, and one moved its window to another
    display. `live-testing.md` holds both traps now.
  - Rule for the process: 23 checks need the keyboard or the pointer (the session picker with a typed name, the
    inline draft, the create sheet draft, the failure lines, the double-click reset of the panel, every hover
    tooltip). The kit's tests cover their logic, and no running app showed them. A plan for a native round names
    these checks before the build, and either has the owner's consent for a live window with his focus or lists them
    as not run. Also: no app-target file compiled until the join, because no package ran the app's tests, and three
    compile errors in `HubWork.swift` waited there.
- 2026-12-15 22:23 — **Work web: the verifier, the second walk and the third check of the same round found 19, 18 and 17
  defects, and the last check found 6 (none major).** Each check ran after a fix round, on the fixes of the round
  before. For three checks the count did not fall, because each fix round added surface; only the severity fell (major
  defects per check: 5, 3, 4, 2, 0). The fixes are inside `1a80ef0a75` and `97f7436196` on the unified branch. The
  round landed as a few squashed commits, so the single commits that the entry below names exist no more. The kinds
  that are new beside the eight below:
  - *A fix took something else away.* The undo of a reorder in the tree put the item out of its parent, because the
    undo read a field that a tree node does not carry. New item, opened from a page without a project, dropped the
    typed title. A new line with an item's path took the room of the title in the list. A merge request in a proof
    was no link any more. Look for: after each fix, its neighbours: the undo of the action, the same dialog opened
    from every page, the row with its longest title, every link the text had before.
  - *The wrong part gave way.* In Properties the Worker row cut the session's name to one letter and kept its id
    whole. "In the tree" cut seven of eleven titles and kept every ref. A relative time was cut in a narrow cell, and
    a board card's last line was cut into fragments. Look for: for every row, write down which part gives way first
    (the model, the id, the path, and the name last), then test the longest real title at the narrowest width.
  - *One concept, several drawings.* A changed label look did not reach the board card, the filter chip, the peek and
    the Overview. One session was drawn four ways. Two different lines said that typed words were kept. The Drop
    dialog said the same thing three ways, and its button had three names ("Drop", "Drop item", "Drop 1 item"). Look
    for: once a shared piece exists, search every screen for a second drawing of the same thing, and read the same
    dialog on every screen that opens it.
  - *A failure line that lied, and then one that repeated.* With the server away the tree said "The screen keeps what
    it read last" over an empty list: the component branched on `isError`, which is also true when a second read
    fails while the rows of the first are still there. A page not opened since the load became the browser's error
    page, because its code was a chunk of its own. After the fix every list kept its rows under a line of its own:
    19 identical lines and 18 Retry buttons on the Overview. Now one line speaks for a page, and its Retry reads
    all of them. Look for: every page with the server stopped, once after a first read and once before it; count the
    failure lines, and read each one against the rows under it.
  - *Sentences made from parts.* "178 of the 178 items here … holds most of them", "1 hours", "Not saved" twice in
    one line, a promise to keep typed words after a drag, a space before a colon, an announcement that starts with a
    ref. Look for: each sentence with one, with all and with none; each sentence that two helpers build, read whole.
  - *A generated colour met a meaning.* Late, today and soon were told by colour alone. Generated labels took the
    alarm hues. Two of three projects wore the purple of Critical. After that fix a project still wore the green that
    a person had given to Bug, because the generator knew only the generated looks. Look for: every generated look
    beside every look a person can choose, in each theme, by computed colour.
  - *A thing that acted without the person.* A peek opened by itself over rows that appeared under a resting pointer.
    "Change the look" landed with its row under the top bar. The Unpin cross of a pinned row sat under the sidebar's
    rail, so a click hid the sidebar: a CSS rule outside a layer beat the utility classes. The grip between two
    columns never drew, because a child's layout effect read a ref that the parent had not set yet. Look for:
    `elementFromPoint` at the centre of every small control; a landing measured 0.3 s, 1 s and 3 s after the click;
    a hover surface with the pointer at rest while the list under it changes.
  - Rule for the process: one browser check after every fix round, until a check finds no major defect. A check gets
    the implementers' "For the browser pass" lists and a counted limit of tool calls (the third check used 743 calls
    against a limit of 200; the fourth, told to count, used 235). A walker never gives an item to a live session,
    and takes pictures of findings only.
- 2026-12-15 20:18 — **Work web: the first walk of the built round in a browser found 20 defects that every code check had
  passed (five major). A second walk saw all 20 fixed on `b5589a0783`.** No one of them was hard. Each was a path
  nobody had walked: close the panel with words in it, open a link from another page, stop the server, make the
  window narrow. They fall into eight kinds, and each kind repeats.
  - *Typed words died with their component.* A comment typed in the item detail was gone after the detail closed,
    and the New item dialog threw a typed title away on Escape. Both kept the words in `useState` of a component
    that unmounts. Fix: the words are a draft of the item in one store, shown again with a line that says from when
    (`2736484e81`); the dialog keeps its words until Create or Cancel, or asks, by a setting (`34051db5da`).
    Look for: every `useState` that holds text a person types, in a thing that can close.
  - *A filter that the page did not show.* The Overview link "4 overdue" opened `/all?dueTo=…`. The page listed four
    rows, with no chip and no way to clear the filter, because that route mounted no filter bar (`d36ad3101a`).
    Look for: every link that carries a filter in its address, opened on every page that can receive it. Principle 20.
  - *A count and its rows were two sets.* The board left out a feature that held no other work, so its lane counts
    disagreed with the grid (`b9371b344c`). The grid's column "Done" counted done and dropped (`e426d9f05f`). The
    Children heading said one number and its progress bar another (`5e0ebda1ff`). Look for: each number on screen,
    counted by hand against the rows under it, and the word beside it against what it counts.
  - *A failure took the screen away, or said nothing.* A click on a state button while the server was away replaced
    the whole item with one error line (`05388e8da0`). The connection dot stayed green (`738f7e5f87`). Finish and
    Drop greyed their button with no reason (`11c048e9ef`, `20a7b5b76c`). Look for: every screen with the server
    stopped, before and after a click; every disabled control, for the words that say why.
  - *A row that did not name its thing.* An activity row said what changed but not on which item
    (`64338b80dd`, `9358591506`). Five search results titled "Update the translations" differed in nothing a
    person could read (`963a46cfa9`, `b391d51860`). Look for: seed three items with the same title, in two
    projects and under two parents, before you judge any list. Principles 14 and 24.
  - *A link to a place that was not there.* "Recent" kept addresses that had not loaded (`8cd0d7ce3f`). A click on
    "@dana" opened a page without Dana (`6834b5e95a`, finished by `01f006d657`: every item about that person).
    Look for: each kind of link clicked once, with the question "is the thing I clicked the thing I see". Principle 17.
  - *A narrow window hid controls with no sign.* Under 1000 px the project bar ended at "Vie" behind a sideways
    scroll (`54bbacc5c1`), and at 720 px the calendar left 65 px for a day (`5085b94ae5`). Look for: every route at
    1440, 1024 and 720, with `scrollWidth` against `clientWidth` on each bar. Principle 23.
  - *Small words that broke the family.* One chart skipped week labels unevenly (`eec10cd11b`), the Due picker's
    example read "dec 18" (`cd612c48d4`), and one field of a dialog had another arrow than its neighbours
    (`34051db5da`). Look for: the fields of one dialog side by side, and one date written on three screens.
  - Rule for the process: an implementer with no browser reports what a person should look at, and a walker with a
    browser does exactly those steps ([web.md](web.md)). "Typecheck and tests pass" said nothing about any of the 20.
- 2026-12-15 17:35 — **Work web: one browser process per open tab sat at 100% CPU, after a column was shown and resized
  in one tab (the owner: "THERE WAS One browser helper … per the item/... tab i had open").**
  - *A listener per render.* `workSettingsStore()` (`src/work/ui/lib/settings.ts`) added a `storage` listener to the
    window each time it was called, and the settings hook calls it on every render. One saved setting then fired
    every listener in every other tab; each listener took the document in, which set state, which rendered, which
    added listeners. Tabs held millions of listeners and stopped answering. Fix: one shared store, the listener
    added once, and taking in a document equal to the one already held tells no subscriber (`e291050cd6`; tests: the
    same document tells nobody, ten calls add one listener). Seen after the fix on the owner's four open tabs:
    `storage: 1` in each.
  - *The first tool gave no answer.* `Runtime.evaluate` never returns on a busy main thread. `Debugger.pause` stopped
    it and showed the same frames in every sample (the store's `adopt`, `set`, the subscribers). Both are now
    `scripts/web-tabs.ts` (`listeners`, `pause`).
  - *A hidden tab worked as hard as a visible one.* Behind the first defect: every change of the journal made every
    open tab read all of its queries (one hidden tab: 168 requests and 8.9 MB in 30 s). A hidden tab now notes the
    change and reads once when it shows again (`714eda9c55`). That left the count in a hidden tab's title at its old
    value, so the hidden tab does one paced read of only the query its title shows (`6710fff1ab`).
  - Rule: [genesiscz.md](genesiscz.md) 28. Nothing global is registered in a path a render runs; a received change
    is never announced again; test with five copies and a hidden one ([web.md](web.md)), never with one tab.
- 2026-12-15 17:35 — **Work web, the owner's review by screenshot: thirteen things the first build got wrong on the item
  detail, the calendar, the workload, the search and the Workers page.** The fixes are on the branch
  `feat/2026-12-15-tools-work-ux4`. Each one is a kind that repeats, so each names its principle in
  [genesiscz.md](genesiscz.md).
  - *A clock time with no day.* An activity row of an item said "17:48" under a day heading far above it. The owner:
    "you can also include the date in the time. the date can also have (23. 10.) format next to the title". The
    shared timeline formatted a row with a clock-only format and a heading with a long day name
    (`src/utils/ui/arc/timeline/timeline.tsx:269`), and the caller asked for nothing else. Fix: "9. 12. 17:48" on the
    row, the short date beside the day name, the row format as a setting (`6389cad619`). Principle 21.
  - *A word of the schema as a label.* An attachment row ended in the word "Text". The owner: 'what is "Text"? Can
    you place a pen icon there so i can edit it? … on hover i should see a tooltip with the whole link'. The row
    printed the name of the field the link was found in (`attachmentsIn(input.body, "Text")`,
    `features/comments/attachment-model.ts:60`), with no control and a cut address. Fix: "In the text", "In the
    acceptance", "In a comment by …", a pen that opens that text in its editor, a copy control and the whole address
    in a tooltip (`9b07af856c`). Principles 15 and 16.
  - *A detail without the item's family.* References listed only the links (blocks, related). The owner: "maybe we
    should see a parent (tree?) / children (maybe folded) here too?". The section drew `groupRefs(data.refs)` and
    never read the parent or the children (`features/detail/References.tsx:32`). Fix: an "In the tree" block with
    the path above, the item, and its children folded behind their count (`177add2c9a`). Principle 24.
  - *A grip in one host, a fixed width in the others.* The item as a page and as a dialog had `max-width: 82rem` and
    a side column of 17 to 20 rem (`styles.css:405`, `ItemPanel.tsx:518`); only the drawer could be dragged. The
    owner: "I should be able to resize the whole detail component? see how dev-dashboard does it with the markdown
    viewer - you can use the same component … and also resize the right panel / left panel (which doesnt resize the
    container just takes the width from the opposite part)". Fix: the dev dashboard's reading column moved to
    `src/utils/ui/components/reading-column.tsx` and holds the detail on the page and in the dialog; a second grip
    between the two columns moves only the split (`3a5983409f`). Principle 23. Rule: what one host got, check on
    every host.
  - *Room given to the side that never changes.* In Properties, labels such as "Type" and "Due" stood in a column of
    8.5 rem and the values were cut. The owner: "the value column can be just wider because left is static".
    `grid-cols-[8.5rem_minmax(0,1fr)]` (`features/detail/parts.tsx:43`) was sized for a long label nobody has. Fix: a
    label column of 6 rem (`1a198da413`). Principle 23.
  - *A value with no control, and a link to a whole list.* The Worker row showed a name nobody could change, and its
    link was `/workers#worker-claude-code-<id>`. The owner: "it would be nice to be able to select a worker here
    (maybe just give a list of sessions from ai agents / t3 thread etc so i can assign it). Also clicking that worker
    just opens … but that shows the whole list. there should be the similar filter like we have in the activity".
    `WorkerLink` was `to="/workers" hash={workerAnchor(worker)}` (`features/overview/WorkerLink.tsx:33`), and nothing
    listed sessions. Fix: a `sessions` read on every door, "Give it to a session" on the row, and a Workers page that
    takes the filter the link sets (`a910fdd13b`, `94ba3d8e00`, `f2db5b0396`). Principles 16 and 17.
  - *A capped list with no tools.* The calendar's side list "No due day" showed 60 cards and then the text "and N
    more". The owner: "maybe there should be a filter / search / autocomplete in this list? Now its just plain list
    and i can't even load more...". `unscheduled.slice(0, SIDE_CARDS)` (`features/views/CalendarPage.tsx:202`) cut
    in the browser what it had filtered from the whole tree. Fix: the store answers `list --due none`, and one list
    component has search, the filters of the other lists, a sort, the count and "Show 50 more" (`d0a4d071af`,
    `c3fec7564d`). Principle 18.
  - *A view with one lens and no name for it.* The calendar placed items by due day only. The owner: "i guess
    creation date isnt the same as due date and maybe i just want to see all that were created today etc? but make it
    somehow smart so it doesnt confuse me". The model keyed its entries on `node.due` and `node.start`
    (`calendar-model.ts:71`). Fix: "Show by" due, start, created, changed or closed day, a line that says which, and
    a drop only where it can write (due and start), with the reason on the others (`264d9ba2ae`). Principle 20.
  - *An empty state that gave an order no door could follow.* The workload page said: "No open item has an estimate
    yet. Give items an estimate (and a start or due day) to see who holds how many hours." The owner: "does the
    surfaces / doors of where the agents are doing this even have field for that? Also i guess you should then be
    able to see lists / tree of those which have no estimate". The page built rows only from items with an estimate
    and fell back to a sentence (`WorkloadPage.tsx:180`); nobody had checked the doors, and the handoff doors took no
    estimate, start or due day. Fix: the views Hours, Items, Not estimated and Not planned, with the estimate and
    the due day changed in the row (`a9e93de551`). Principle 19.
  - *A start screen of one sentence.* Search with no query showed a grey paragraph about operators
    (`SearchPage.tsx:114`). The owner: 'empty "welcome" screen of search should probably give me some "probably
    searching for this" / "last open" / "newly added" … again this is a bunch of building blocks such as the "last
    open" which can be also shown somewhere on another screen'. Fix: eight blocks in one registry
    (`features/blocks/`), the page is made of them, and a setting picks which and how many rows (`6b5ac79c74`).
    Principles 19 and 27.
  - *Categories as plain words.* Type, Severity and Project in Properties were quiet text. The owner: 'probably
    should be a "labelS" that i can like change color / icon / background of that label etc somewhere in the
    settings and they should be auto-generated for those which dont have it already'. The quiet combobox prints the
    option's word, and no label component existed. Fix: a label chip with a look per value, from the settings or
    generated (`61807789ca`). Principle 25.
  - *Ids where names belong.* The person picker and the Workers page listed "claude-code 1a2b3c4d". The owner: "I
    have no … clue who is what, it is missing a name; it is missing a copy session id". Both drew the store's worker
    string as it was (`components/pickers/data.ts:77`, `PersonPicker.tsx:33`). Fix: one worker name component (the
    session's title, harness, model, a live mark, a copy control for the id), and picker groups "Live sessions" and
    "Worked here before" (`94ba3d8e00`, `f2db5b0396`). Principle 14.
  - *Times with no columns and one tone.* The tree and the list printed plain dates; only a past due day had a
    warning tone, and a close time had no column. The owner: "i am kinda missing time columns ... and on several
    places there could be various colorization based on the time remaining / overdue etc". The cells printed
    `formatDate(day)` (`features/grid/columns.tsx:260`), and a tree node carried no close time. Fix: the close time
    on every node, the columns Closed, Waiting since and Snoozed until, and one time cell with one verdict (late,
    today, soon, stale) as a tone with words, its limits as settings (`13327b5493`, `345ec3a39a`). Principle 21.
  - *A proof that did not read as one* (asked in another session of the owner, the same day). Finished items looked
    closed "without any note / proof": the proof was text in a block of the detail (`features/detail/Outside.tsx:104`),
    a merge request number and a commit id in it were bare words, it could not be corrected, and the Comments filter
    kept only lines with a comment text (`Activity.tsx:207`), so a close note was not there. The owner: "did you
    link it correctly? … You should be able to do normal markdown there … maybe that should automatically become a
    comment when closing with a message". Fix: `proof-edit` on every door with its own change in the history, bare
    references linked to the item's forge, and close notes shown and counted under Comments (`d72f015cb2`,
    `e085958905`, `2bd1ab5b64`). Principle 26.
  - *What the thirteen share.* Each was built to its own acceptance line and checked alone: on one host, on one
    face, on a seeded store of a few rows, in one tab. The checks that find this kind are generic and are now in
    [checklist.md](checklist.md#any-surface-native-or-web-2026-12-15): a second host, a list past its cap, an id
    where a name belongs, a hint against every door, five tabs. And a new shared piece that only some faces adopt is
    the next review's first screenshot: `scripts/web-scan.ts` counts the faces that still draw the old way.
- 2026-12-07 22:57 — **A row click left the arrow keys with no target.** In the hub's Work list, Up, Down, Left and Right
  did nothing after a click on a row, while Cmd F reached the window. The list is `.focusable()` and `select` sets
  its `@FocusState`, but on macOS the default focus interaction counts as `.activate`, and an activate focus exists
  only with all-controls keyboard navigation on (Apple, `FocusInteractions.activate`). That setting is off on a new
  Mac, so the assignment did nothing. Unit tests passed, because they call the model, not the keys. Fix:
  `.focusable(interactions: .edit)`, which a click focuses by Apple's documentation (the hub Work list and the
  notify grid, `e27789d6f4`; not yet seen working on the real window, because the check stopped when the owner used
  the Mac). Rule: test a keyboard path with real key events on a real window, with the system keyboard
  navigation setting as a new Mac has it. Send the key to the process (`tools control hotkey --to-pid`) and send
  one control key (Cmd F) first, so "the key never arrived" and "the view has no focus" are told apart.
- 2026-11-19 01:36 — **Test what fits in the first window.** The Work drawing test found the Spotted heading below one
  handoff. A long list of handoffs hid every spotted item in a 1300 × 820 pt window. Opening the same window with
  that group folded showed the spotted items immediately (**40ec20ac50**). Test a crowded first group in
  a fixed-height window. Check which rows are visible before scrolling and which section a count opens.
- 2026-11-19 — **Hiding a form emptied its answers and deleted its staged picture.** The client used absence from
  a filtered, capped inbox response as its signal to discard the draft. Keep the draft and pending imports by form
  ID until submission succeeds. To test it, hide a form while a picture is loading, restore it, and read the saved
  picture bytes before sending. Commit: `1ee3412ff4`.
- 2026-11-11 01:20 — **A sandbox home that half the app ignores puts real data into a picture.** A worker took pictures of the
  hub under `GENESIS_TOOLS_HOME=<scratch>`, and the Agents mode and the Activity page drew real session titles and
  account names. The app asked the hub server on the real home's socket: `ToolsServerClient.defaultSocketPath` joined
  `.genesis-tools` to the real home by hand, as about 40 other Swift paths did, while three copies of the override
  lived in other files. Now every Swift path goes through `GenesisToolsHome` (GenesisKitBase/Paths), and lint-rules
  `swift-hand-joined-genesis-tools` fails a hand join. Rule: before you keep a picture made under a sandbox home,
  look for one real title or name in it; one hit means some path still reads the real home.
- 2026-11-10 19:56 — **A transcript that did not load showed a red triangle and "tools call exceeded 30s", with nothing to
  click (the owner: "this definitely deserves 1. details 2. a button to bug report").**
  - *The pane drew the error's own words.* `TranscriptLoadState.failed(String)` carried `localizedDescription`, and the
    placeholder printed it in red monospace. The words named the mechanism, not what the person missed, and the
    failure window and issue draft the recorder had since the day before were one module away. Fix: GenesisKit
    `FailureInline` (`.pane`, `.compact`) with Try again, Details and Report a bug, and `FailureReport.toolsCall`, the
    one report of a failed `tools` call: "The transcript did not load: the tools call did not answer in 30 s.", what
    ran (`ai sessions tail`), the typed command, and as its log the call's app-perf.log line plus every call of the
    minute before, read off the main thread from the file's tail.
  - *The failing call had no name once it failed.* `ToolsBridge.run` made a trace id and threw it away with the error.
    Fix: a task-local `ToolsCallLedger` the caller binds around its work; the bridge and the hub's runner note each
    call's start and end in it. A queue hop (`DispatchQueue.global`) leaves the task, so the hub's runner carries the
    ledger across by hand. Rule: when an id exists for tracing, the error the person sees must be able to reach it.
  - *The same defect in about twenty more places.* The sweep found raw error strings in red or grey in the hub (Agents,
    Activity, Inbox, decisions, PR threads, Changes, digest, insights, searches), the widget's error pill, the Daemon
    settings page, the Meetings notices, and a session list refresh that only wrote a perf mark while the sidebar kept
    a stale list. Rule: a failure has one shape everywhere (`.claude/rules/macos-app.md`, "A load or an action that
    failed"), and `rg 'Text\((verbatim: )?[^)]*(error|failure|localizedDescription)'` over `src/macos` is the check.
- 2026-11-10 18:45 — **A unit in a sentence is a unit nobody sees, and a dropped write is a dead click.** The Meetings
  "Ask each time" card was seven rows of two-line sentences, each beside the system's text field and a stepper 13 pt
  wide; the field said "48" and the sentence had to say "hours". Two more things were wrong under it: the system
  stepper wrote the setting at every repeat of a held button, and the settings model dropped a write that arrived
  while the write before it of the same key still ran, so the second of two quick presses did nothing. Now the
  number, its unit and its steps are one control (`KitNumberField`: one write for each gesture), every row has a
  glyph, the rows stand in two groups, the two calendar numbers have one picture, and the model keeps the newest
  value and writes it next. Rule: put the unit in the control; when a control can fire faster than its host saves,
  test two quick changes and read the saved value, not the screen.
- 2026-11-10 17:23 — **Meetings window, the first hour on a real meeting: a whole-meeting play that always started at
  00:00, and a timeline the reader could zoom into but not out of.**
  - *Every seek in the recording played its start.* The recording is Ogg Opus. The system player (`AVAudioPlayer`)
    opens it, takes `currentTime`, reports the asked time, and decodes from the file's first second: the clock said
    1:29:43 and the sound was the greeting. The player's tests used a fake sound that seeks, on a file named
    `upload.ogg`. Found by a probe, not by ear: play at volume 0 with the meter on and compare the level sequence
    after a seek to three times (identical on the Ogg file, different on WAV, AAC, MP3 and FLAC copies). Fix: the
    file plays itself only in a coding that was measured to seek; any other one plays as cut stretches, which seek in
    every format, and the next stretch is cut ahead. Rule: a fake of a system API has no format limits; measure the
    real API on the user's real file once, and keep the allow list to what was measured.
  - *An action did half of its sentence when its state was already on.* "Show 48:46 to 1:27:00" moved the sound only
    when nothing of the meeting played yet; over a whole-meeting play it changed the view and left the sound and the
    breadcrumb where they were. Rule: test an action twice in a row, and from every state its guard reads.
  - *A zoom with no way back.* A click on a merged pin zoomed the timeline; the breadcrumb named what plays, not what
    shows, and nothing went back. Fix: the ranges zoomed to are a trail, the breadcrumb names them after the playing
    level, a click goes back, and "Back" stands beside the view choice. Rule: every view change the reader makes by a
    click has a visible level and a click that undoes it.
  - *A count that no zoom took apart.* Two items a second apart stayed "2" at every zoom: the zoom's smallest view
    (10 s) still put them within one mark's width. Fix: rows (two by default, a setting): close pins stand under
    each other with their texts, a count is the last resort, and a count that a zoom would not take apart opens a
    list of its rows. Rule: when "click to expand" can end in the same picture, the click does something else there.
  - *A ruler that did not name its ends.* A view from 48:46 showed "50:00" as its first time, and a time had no
    line, so the reader could not see where 50:00 is. Fix: the view's start and end are labels at its two ends, and
    each round mark has a line through the waveform. Rule: an axis names both ends, and a label has a mark.
  - *My first picture of the fix had no waveform.* The service answers one connection's reads in order, and the
    dock's waveform read stood behind the rows read the tab had sent; the picture was taken 900 ms after the window
    showed. Rule: a picture waits for the data it is about, not for a fixed time.
  Commits bb79a4d6d5 (the player) and a9d792e509 (the timeline).
- 2026-11-10 07:20 — **A list picks one shape for all its rows, and drops in a stated order what the reader needs least.**
  The Meetings review rows at the window's smallest size (900 x 600 pt): a decided row was "Q4 2 → Alex Example …"
  (one character of text, the status an ellipsis), and a playing row's small bar drew its flag over its times while
  the row's time wrapped. Each was one line squeezed, with every part still present. Now a narrow column drops who
  decided it (the mark says it is decided), then the words of the button (its glyph stays), then a question's text
  (its answer stays); the bar drops its times, then itself. Rule: for every one-line row, write down what goes first
  at half the width, and look at the smallest window before the largest.
- 2026-11-10 07:20 — **Weigh what you warn about.** The Speakers tab drew every sign as an orange warning that ended in
  "(weak sign)" or "(strong sign)": eight lines of one colour, so the one strong sign was lost. Now a strong sign is
  a filled warning and stands first, a weak one is a grey note, and the weight follows the sentence in small text.
  Rule: a level that exists in the data is a level in the drawing; words in brackets are not a level.
- 2026-11-10 07:20 — **Say a thing once per view.** Found in one pass over pictures of real meetings: "No project" as a badge
  and as the picker under it; "Follows playback" alone on a line under the filter; "430 rows wait for you" as a title
  under a bar that counted the same rows; "From ▶ 23:51" under a header with "▶ 23:51" on most of 430 rows; a
  speaker range that said its two names on two lines; a "Meetings" chip on every person beside "5 meetings"; four
  rule lines that each said "none"; a question as the card's title and again under "Asks" (my own change: I made
  the title the question and did not read what else the card printed). Rule: after a pass over a view, read it for
  the same fact twice, and when a title changes, read every part under it again.
- 2026-11-10 07:20 — **A picture mode needs the states a click makes.** The off-screen snapshot showed only the resting
  window, so the selected row, the open editor, the pin's card and the history sheet had never been looked at as
  pictures. Each got a flag (`--select`, `--edit`, `--card`, `--sheet`); a popover or a sheet is drawn alone in
  a window of its own size. The first card picture showed three defects at once. Rule: a state without a picture
  is a state nobody reviewed.
- 2026-11-10 04:58 — **Meetings window, a second look at a finished wave: defects that every test and a scored live
  check had passed.** Each one is a shape that will come back on another surface.
  - *Marks drew over each other*: the pin counts on the timeline strip, and "? Q7 ? Q9" banners over the speaker
    lanes. Both merged neighbours closer than a fixed gap (6 pt, 22 pt) that was smaller than the mark itself (16 pt,
    about 44 pt). Fix: the merge distance is the mark's drawn width; a group is anchored at its first member, so a
    chain cannot swallow a whole lane into one count; and no mark is placed closer than one width to the mark before
    it (`PinCluster.clusters`, `TalkTimeLayout.banners`). Rule: a merge threshold is the size of what is drawn, and
    its test asserts the spacing on a dense fixture, not on three hand-picked pins.
  - *A threshold that could never fire.* The dock folds "below 560 pt", and 560 pt is the window's minimum height. It
    never folded, and the smallest window kept about 90 pt of rows above a playing dock. Rule: check every size
    threshold against the window's reachable sizes; one outside that range is dead code with a setting on top.
  - *A folded question hid its answer.* The line showed the engine's one-line text, which ends in "→ answer", cut
    with an ellipsis before the arrow. Fix: the answer is its own field and its own text with a higher layout
    priority, so the question gives way first. Rule: in a one-line summary, the part the reader came for is its own
    text and never truncates.
  - *"Keep its place" drew a blank gap.* A row answered in this window kept its old height so that the next row did
    not move, but it drew one folded line at the top of that height: 150 to 280 pt of nothing. Fix: while it keeps its
    place it keeps its content, dimmed, with the decision where the choices were. Rule: room held for stability holds
    something; an empty hold reads as a rendering fault.
  - *Each time in a question started a new line.* The sentence was laid out as pieces (text, time, text), and a piece
    wider than the row got a row of its own, so "(" stood alone at a line's end. Fix: the text between two times flows
    as words, and a space is the trailing room of the item before it (`ReviewRowView.flow`). Rule: controls inside a
    sentence need word-level flow; look at the wrap in the narrowest column with a real long sentence.
  - *Item ids as words*: "It settles 1 item: i39", "Answered i116". Fix: a reference names the row in words ("Speaker
    range 1:45:15–1:53:22") and selects it on a click; a notice names a question by the label its row shows. The
    checklist already said "values from the data are mapped to words"; the miss was a string built from an action's
    payload, not from a view model. Rule: search the strings that notices, tooltips and history lines build from
    actions and events too.
  - *A wall of one warning.* Three "Silent from … to … while in the call" lines per speaker, their times plain text,
    and the chips of every sign after the last line. Fix: signs of one kind are one line with a chip per stretch, and
    a line's chips sit under that line. Rule: sentences that differ only in a time are one sentence and a list of live
    times.
  - *A picture from another time under a current caption.* "Screen at 17:28" beside a Moment at 54:35, because the
    screen capture had ended. Fix: outside the capture the caption reads "Last frame, 37 min earlier", its tooltip
    and VoiceOver give the full sentence, and the picture dims. Rule: when the nearest data is far from what was asked,
    say how far. The first wording ("Last screen frame, 17:28 · 37 min before this") was cut to "…37…" in the 290 pt
    header: a new caption is checked in its real width before it ships.
  - *The live check ran on a fallback and did not know.* Its sandbox home made the service's socket path 127 bytes;
    the window could not connect (the swift skill's gotchas, "Socket paths"), read everything through commands and
    drew no waveform. Rule: before a live check, read the app's perf log for a fallback line; a window on its fallback
    path is another product.
  - *My own first try of the folded line truncated the question at half the free room*: "Who agre…", then a wide
    blank, then "Revert and edit" on two lines. A one-line `Text` beside a `Spacer` of the same layout priority gets an
    equal share, not its ideal width, and a label with no `fixedSize` wraps when a neighbour grows. Fix: the text sits
    above the spacer's priority and below the answer's; the button's label is fixed. Rule: look at a picture of every
    row state after a layout change, with long and short values.
  - How they got through: the wave's tests pinned what was built (three pins, one banner, one silence), the live check
    scored requests, and nobody opened the densest real meeting to look for overlap, truncation and dead text. Rule:
    after "all green", open the densest real data at the smallest and at the default window size, and read every
    string and every mark.
- 2026-11-09 21:12 — **A PR commit link showed an empty hub for 20 s, then the whole PR, then the commit (the owner: "it
  shouldnt load the entire PR first ... focus on the commits alone THEN in smaller priority the rest").**
  - *The part a link names waited for the slowest source of the whole.* The pick needed the forge's commit list, which
    predated the commit, so it waited for `hub pr show` (18.9 s) while the review painted 450 files nobody asked for.
    Fix: the commit is read from the checkout the review already reads, and opens first; the forge's answer settles
    it later (unified 333dc73fc2). Rule: a link to a part (a commit, a file, a line) shows that part from the
    nearest source that has it, and the slow source only confirms or corrects.
  - *A push threw the reader's page away.* A new head built a new review: the file list went empty and 687 files were
    parsed again. Now the review follows the head in place and the page re-parses only what changed. Rule: a newer
    answer to the same question updates what is on screen; it never rebuilds the view. Bench: HubBench `headmove`.
- 2026-11-09 13:13 — **The recorder's failure note: a title cut at "{", and the whole log as a 340 pt column of raw text
  (the owner: "it should probably somehow nicely show me the error log ... the size should be also whole different").**
  - *The title was "The recording stopped at once (exit 1): {."* `ToolsRunner.problem` trimmed every line before it
    looked for `error:`, so the indented field `error: {` (four spaces in) of a WARN entry won over the real
    `error: …` line below it. Reproduced with the old function on the real start log (it returns `{`). Fix: only
    lines at column 0 can be
    the problem line, and the headline is now `FailureLog.headline` (GenesisKit), which reads the log as entries and
    fields. Rule: a CLI's pretty log nests fields under an entry; never search it line by line after trimming.
  - *The details were the raw output in a fixed 340 pt column, about 1,400 pt tall, with nothing to act on.* Raw
    output behind Details is the checklist's minimum, not a design. Fix: GenesisKit `FailureNoticePanel` +
    `FailureNoticeView` (Controls/FailureNotice/): a resizable window sized to its content up to a cap, the error as
    the headline, what ran and what to do under it, Try again (the same start), Copy context for agents (a markdown
    block with the command, exit, folder, build, log paths and the whole output), Copy log, Open log at this run's
    line, Show folder, and the log rendered with `MarkdownContentView` (warnings with pretty JSON and stacks folded
    to their first frame, then every step on one line; Raw log as a tab). Rule: a failure that carries a log gets a
    window an agent can be handed, not a pill.
  - *First try:* the details repeated the headline as their first section, and the posted row of the draft window
    gave every child its own identifier, so `tools control press --id issue-draft.done` found nothing. Fix: the
    details start at the warnings; one identifier per element. Commits **90d29a7267**, **397df157ff**, draft window
    **a6aec2e5bd**, form-shaped body **e042908699**. Rule: an `.accessibilityIdentifier` on a container names every
    child that has none; put it on the element a test presses.
- 2026-11-05 00:32 — **An `.offset` before a gesture leaves the click where the view was, not where it is drawn.**
  The recorder timeline placed each zoom, clip and hidden part with `.offset(x:)` and then added `.contentShape` and
  the tap or drag after it. `.offset` moves the drawing only; the modifiers after it see the unshifted frame, so a
  zoom's hit area sat at the lane's start (a click on the zoom added another one), every clip's hit area was the
  first clip's, and the zoom lane read the pointer one inset (28 pt) to the left, so a new zoom started right of
  the pointer (fixed in bd94636630 and cf8df6da07). How to see it: send real mouse events to an off-screen window and
  check what changed (`RecorderTimelineTests`). Rule: `.offset` is the last modifier of anything that takes a
  click, or place it with a layout (`.padding(.leading:)`, `.position`). A stationary real pointer can also miss
  the hover event when a row opens, scrolls or refreshes, so its first click must work without a mouse move. The
  resting label now handles the same tap (dafe8e779f). Test a click with no preceding move.
- 2026-11-01 21:52 — **Markdown viewer: task boxes, the reading position after a change on disk, file names as links.**
  - *The first task box drew at the small macOS control size (about 11 pt beside 16 px text).* `width:1em` on an
    `<input>` uses the input's own 13.33 px control font, and WebKit picks the control size from that. Fix:
    `font-size:inherit` before the em sizes (05dcd660c5). Lesson: size a form control in a web page from the text's
    font, never from the control's own `em`, and look at a rendered PNG before calling it done.
  - *A note an agent wrote to jumped to the top* (the owner: "it shouldnt jump to the start of the document"). The page
    kept a pixel offset across a render, and a writer that truncates first gave one render of an empty or partial
    file, which clamped the offset to 0 for good. Fix: keep the block at the top by its text and offset, hold that
    anchor through a render that had to fall back, and restore in the same JavaScript task as the new content
    (0b94dca56c). On the first try the selection did not come back: the new `gnPointAt` had the name of the find's
    own helper, declared later in the same script, which silently replaced it. A test now fails on any function the
    page script declares twice. Also first missed: typing in the top block changes its text, so the "block is gone"
    fallback pulled it to the edge on every keystroke; the same kind of block on the same line now keeps its offset.
    The source editor missed the hold on the first try (review round 2): a truncate-then-rewrite still left it at the
    top for good. It now holds its line the same way (`MarkdownSourceEditor.ReadingPlace`).
  - *Prose such as `UpgradePlan.md line 72` was a link to http://upgradeplan.md.* markdown-it's linkify
    reads `.md`, `.sh`, `.py`, `.rs` as country domains. Fix: such a schemaless name links only when the click's own
    resolver finds the file, and then as a relative link; otherwise it is text.
- 2026-11-01 21:13 — **Decision 31 read "a) a", "b) b" in the widget, "a", "b", "c" in the inbox of every session, and
  its reasoning sat under "Context" (the owner's screenshots of 20:38).**
  - *The options were the letters.* One agent posts `options: ["a", "b", "c"]` and writes each option's words only in
    the prompt as "a) …" lines (18 stored decisions, 16 from one session). Every surface drew the label it got, and
    every test fixture had options with words. Fix: one TypeScript rule (`decisionOptionLabels`, `shownDecisionText`
    in `src/question/lib/decisions/option-labels.ts`), applied when `question_post` saves and in every reader (hub
    Inbox, widget snapshot, CLI, the delivered answer), so old rows read right too. The prompt leaves out its "a) …"
    lines only when every one of them says exactly what its button says. Rule: before a display change ships, read
    the real stored shapes (a survey script over the log), not only the fixture.
  - *The reasoning was labelled Context.* `fromRecord` filled `context` with `row.context ?? row.reasoning` since
    2026-09-25, so the hub and the widget both showed the agent's reason for its pick as the decision's findings.
    Fix: Context is the reply's context only; the reasoning follows the proposal on the lightbulb line
    (`decisionPick`). Rule: a `??` between two fields that mean different things is a mislabel, not a fallback.
  - *Two surfaces never showed the question.* The inbox of every session's open entry had only its option buttons
    (now `WidgetPeekSummary`, setting `overviewSummary`, default on), and the hub's card never drew a titled
    decision's prompt (now `InboxItem.shownPrompt`).
  - The option words then drew their backticks: a label taken from a markdown prompt line is markdown, so the widget's
    option rows draw inline markdown now, as the hub's rows did (`WidgetOptionText.markdown`).
  - Commits on fix/2026-11-01-decision-letter-options: **525561959d** (TypeScript), **b513b117f9** (hub card),
    **6685a46379** (GenesisKit). Shots: `letters-{card,overview}-{before,after}-graphite.png` from
    `WidgetDecisionSurfacesTests.testRendersTheLetterDecisionBeforeAndAfter` (`WIDGET_DECISION_SHOTS=<folder>`).
- 2026-10-30 22:17 — **The alert popup's context ran under the option rows ("fix this overlap").**
  - *Six lines of the decision's summary were laid out, nine were drawn, and the last three sat under option a.*
    The summary was a selectable `Text` with `.lineLimit(6)`. A selectable `Text` draws its whole string while it is
    being selected (the screenshot showed a selection on line two), past the frame the line limit laid out, so
    anything under it is painted over. Off screen, with no selection, the same chain truncates correctly, which is why
    a snapshot never showed it. Fix: no line limit on the summary (`WidgetPeekView.summaryText`); the sender already
    cuts it near 600 characters (`decisionSummary` in `src/hub/lib/widget/snapshot.ts`), so the popup shows all of
    it. Test: `testDecisionCardsShowTheOwnAnswerComposerAndTheRecordedOutcome` reads the last word of a long summary. The overlap itself shows only
    while a selection is dragged.
  - The same shape is still on thirteen other texts (`.lineLimit` with `.textSelection(.enabled)`: the hub inbox title
    and branch, PR titles, a timeline detail, a PR thread, the cmux session line, a task's cwd, the recording notice,
    the local network prompt). Each
    draws past its row while a long value is selected. `ux-scan.ts` now lists them (`selectable-line-limit`): drop
    the limit, or the selection, or clip.
- 2026-10-30 15:50 — **The rm approval window, round two (❓ DECISION 183: "what features might be sensible there?").**
  - *A person could only say yes to everything or no.* Now a checkbox per row (all on; the title follows, "Delete 3
    of 5 items"; the sensor pauses with nothing ticked), two ways out ("Move to the trash", "Delete permanently"),
    a remember picker from the CLI's choices, and "Deny…" with a one-line note the agent reads.
  - *Nothing said who asked or let the person look.* Links to the session's inbox and terminal, "No reason given"
    dimmed, "Asked 3 minutes ago", a git badge per row (untracked / modified / ignored / clean with its last commit),
    a folder's "12 files, newest 2 hours ago", "Also asked by request …" for a duplicated path, gone items last, a
    total line, Quick Look on the eye button or the space bar, and the keys under the countdown.
  - *The window vanished the moment the sensor answered.* It stays 4 s with "Approved: moving to the trash" and
    `tools rm restore <id>` to copy; the reply goes out at once (`emitResultAndStay`).
  - The CLI side (selected rows, disposal, remember roots, deny note, git state, duplicates) is in
    `src/utils/rm/approval.ts` and `src/rm/commands/requests.ts`.
- 2026-10-30 15:25 — **The rm approval window (GenesisTools.app `rm.approve`): "the touchid confirmation is unpolished".**
  - *The Touch ID glyph was huge, cut by the window's left edge and drawn under the buttons.* `LAAuthenticationView`
    was made with `controlSize: .regular` (64 pt) and centred in a 32 pt host with no size constraints, so it drew at
    64 pt whatever the frame. Fix: `.small` (32 pt, the size of the lock and checkmark it alternates with), pinned to
    its `fittingSize`, and the host reports that size (swift gotchas, "Dialogs").
  - *An empty band under the buttons.* The 28 pt band the first version had on top had moved: `.ignoresSafeArea()`
    drew the view from the top, but the hosting controller's fitting size still carried the hidden title bar, so
    the panel was 28 pt too tall. Fix: `controller.safeAreaRegions = []`, no `.ignoresSafeArea()`. The vault and
    account windows share the presenter, so they lose the band too.
  - *The half row at the end of a long list looked drawn wrong.* The scroll cue faded the cut row to 15% over 18 pt.
    Fix: to clear over 28 pt.
  - To see the window without spending an approval: the request's rows through the `rm.approve` RPC, the answer
    ignored (`tools rm approve` itself is refused for an agent by the shell guard, and a touch there would delete).
- 2026-10-29 21:32 — **A row's controls exist only while the row is live, and the row says so once.** Dense lists
  (PRs, sessions, worktrees, agents, PR commits and threads, the widget's sessions, tasks and inbox) carried a button,
  a tooltip and a link per row at rest; with an accessibility client every update walked all of them (PRs sidebar
  drag stalls of 0.4 to 2.5 s). Now a row puts `.liveRow(selected:)` on its outer view and the shared components
  (`rowButton`, `IconButton`, `instantTooltip`, badges, `PathLabel`, `MenuButton`, `LiveButton`, `ExternalLink`) draw
  the same label with no control until the pointer arrives or the row is selected, open or replying. What the user
  sees: nothing moves on hover (a resting glyph keeps the button's footprint), the hover fill and tooltips appear on
  the first pointer move over the row, VoiceOver and `tools control` still press every control (`restingButton`).
  Rule: a new control in a row needs no gating of its own; a new shared control reads `rowLive` before it ships;
  a per-call `live ? x : nil` is the defect (the owner, 2026-10-29 21:30: "doing those checks INSIDE some util or
  component instead of every caller").
- 2026-10-29 19:41 — **Hub resizing, judged after Opus's pass: the right side of a dragged panel jumped, releases hitched, the monitor cried loop.**
  - *Right-aligned content jumped and was cut while the sidebar was dragged.* Opus laid the panel's content out in 12 pt
    buckets of the live width (`5dbafec4b5`), so times, chips and badges sat up to 12 pt past or short of the edge and
    jumped on every bucket change. His "53 → 10 ms per step" was the bucket's own artifact: most steps did no layout,
    p50 fell, p90 stayed at about 45 ms. Fix: the content follows the edge on every step (`GenResizeReveal`,
    `layout: { $0 }`); a step costs 17 to 22 ms in Worktrees and Sessions, which a hand does not see. Rule: never
    quantize what a dragged edge shows; judge a drag by p90 and by frame captures of the far edge
    (`.claude/skills/swift/scripts/resize/drag-frames.ts`), never by p50 alone.
  - *The PR threads list froze for 468 to 912 ms at release.* Opus hid the list from accessibility during the drag,
    and SwiftUI rebuilt every node at release. Fix: no accessibility toggle; the list is laid out once at its tallest
    and only the clip follows the edge (step gap p50 31 → 10 ms).
  - *Every sidebar drag ended with a hitch of 105 to 334 ms.* The host's body read the saved width and the drag's
    release flags, so a release re-ran it three times and re-rendered the whole sidebar; two unused
    `@Environment(\.genResizing)` reads re-rendered the session list and the file sidebar at the first step and at
    release. Fix: the rest length lives in `GenResizeDrag.rest`, the z order in `genResizeRaised`, the collapse hint
    in `genResizeCollapseHint`, the handle's collapse tint in `GenResizeHandle`; the neighbour holds through the
    release (`PaneHold`). Worktrees sidebar release 275 → 35 ms, Files 266 → 48, Sessions 329 → 137, PR overview
    112 → 85. Rule: a release re-runs no host body, the same rule as a step.
  - *`tools hub dev monitor` named every drag a layout loop* (`hub.modes: 31 width writes in 1 s`). The mode picker
    measured its width per step and `LayoutLoopWatch` counted writes. Fix: a loop see-saws, a drag runs one way and
    back, so the watch now needs 8 direction reversals too; the picker writes only its narrow flag
    (`measuredWidth(_:narrowerThan:_:)`). A watcher that cries on every normal use trains the reader to ignore it.
  - *The first test drags landed beside the edges* (the owner: "you were in a bad coordinates"). The resize edges are
    accessibility elements labelled "Resize <title>"; `hub-drags.ts` drags along their frames and counts a drag only
    when the hub logged its own `hub.resize <panel>` line, else MISSED. Rule: a drive-by test proves it hit by the
    app's own log, never by the pointer's coordinates.
  - *The PRs sidebar drag stalled 0.4 to 2.5 s* (the owner: "the PR left panel responsiveness is rly bad"). The hang
    sample put 22 to 38% in `AccessibilityNode.updateFocusResponder` walks of the window's responders (100 to 300 ms
    each): every PR row carried a button, a tooltip, a CI link and badge tooltips at rest, and the list re-rendered
    on every publish of the hub's models. Fix: `PRRow`, a value row (`Equatable`, `.equatable()`) whose controls exist
    only while hovered or selected (`LiveButton` pattern: `rowButton`, `liveTooltip`, `restingButton` for VoiceOver).
    Step gap p50 50 → 41 ms, p95 334 to 540 → 54, max 593 to 717 → 58, release 459 to 608 → 90 ms, no stall.
  - *Drags through `tools control` never resized anything* (the owner: "it should be able with the cursor from the
    overlay"). A window-addressed drag (`--background`) reached the SwiftUI `DragGesture` only sometimes. Fix:
    the handle's hit area is an AppKit view (`GenResizeDragSurface`), which takes every posted press; verified by
    the hub's log line (sidebar 60 steps, p50 27 ms per step). Rule: a control an agent must drive owns its press
    in AppKit.
  - *Still open:* the threads list's release costs 300 ms of SwiftUI layout under `NSHostingView.layout` (not
    attributed yet); the Agents sidebar drag costs 119 ms per step (its rows, untouched today); Sessions, Inbox and
    Activity releases 170 to 216 ms.
- 2026-10-29 18:08 — **The hub's Worktrees diff was empty after a switch from Sessions (the page had drawn all 94 files).**
  - *Two modes shared one diff view, and the closing pane took it back.* Sessions and Worktrees use the same
    `ReviewModel` when they show one checkout, so one `WKWebView` moves between two `RendererHost` containers. The
    Sessions container's last `updateNSView` ran after the Worktrees one had attached the view, so the view left with
    the closed pane. The page log looked healthy; only a live window capture (`tools control screenshot`) showed the
    blank pane, and only for the Sessions → Worktrees path (the other modes have no diff to steal it back).
    Fix: a container claims the view in `viewDidMoveToWindow`, and an update takes it only from a container that is
    out of the window (3cb1524e33). Rule: one AppKit view shared by several representables is claimed by the one
    that enters the window, never by whichever updates last; test every mode-to-mode path, not one switch.
- 2026-10-27 20:01 — **The widget's own answer field dropped and restored typed text, and ⌘A / ⌘C only beeped.**
  - *A late snapshot wrote an older draft into the field.* `hub widget watch` reads state.json when a snapshot starts
    and sends it 1 to 17 s later, and the model let any snapshot write a draft once its last save had landed. The
    saves showed it: 180 bytes stored at 19:41:18, then the field saved exactly the 101 bytes stored at 19:41:03.
    Fix: `FieldTextOwnership` (GenesisKit): a field with the keyboard, typed into in the last 3 s, with a save on the
    way, or whose snapshot was read before its last stored write (state.json's revision as the floor) keeps its text.
    Rule: a field that round-trips through stored state is never written by a snapshot older than its own last save.
  - *Edit shortcuts beeped in the widget panels and the widget's and Clicky's settings windows.* Those faces build
    their own main menu without an Edit menu, and ⌘A, ⌘C, ⌘X, ⌘Z only reach a field editor through one. Fix:
    `EditingPanel` sends them to the first responder, and `StandardEditing.menuItem()` is in both faces' menus.
    Rule: a face that sets `NSApp.mainMenu` adds `StandardEditing.menuItem()`.
- 2026-10-27 03:40 — **The hub Inbox and the widget's decision surfaces (UX audit F1 to F22, P1 to P14).**
  - *A primary button's blue was picked by eye.* White on the first "send blue" measured 4.19:1, and
    `SessionPalette.blue` as a fill 2.6:1. Fix: `GenPrimaryButtonStyle.blue` (0.12, 0.32, 0.80) with a test that
    computes the contrast of the white label. Lesson: a fill under text gets a computed 4.5:1 assertion, never a look.
  - *Typing a note staged the decision.* A 600 ms autosave after each pause wrote a staged note, showed "Send 1 answer"
    mid-sentence and reloaded every session (306 to 432 ms of main thread per load). Fix: the note stays in the card and
    in the model's `noteTexts`, and only Return, ⌘-Return, Stage note or a pick writes it. Rule: typing never writes
    the store; staging is an explicit act.
  - *One state, four words.* The same closed decision read "sent" in its header and "queued … when the decisions hook
    is on" in its footer; "D22" beside "Decision 22"; "3 answers waiting" for three open questions. Fix: one vocabulary
    in GenesisKit (`WidgetWords`, `LiveWidgetView.statusPhrase`) that the hub and the widget both call.
  - *A flash trigger built from the selection.* The planned `focusedItemID == id ? focusRequest : 0` changes again when
    the reveal clears and when another card is revealed, and `AttentionPulse` plays on every change, so the old card
    would flash a second time. Fix: a reveal count per item (`revealCounts[id]`). Rule: an attention trigger changes
    only for its own target. Caught in review, before it shipped.
  - *An option label kept the agent's letter* ("a) a) keep it" on 176 of 201 options), because the row drew the badge
    and the raw label. Fix: `InboxChoice.shownLabel` through `WidgetOptionText.text`, in the row and in ⌘F.
  - *A failed widget call showed Foundation's own words* ("The data couldn't be read because it isn't in the correct
    format.") as the whole error. Fix: `WidgetErrorText` maps the error to one sentence, the decoder's text goes behind
    Details, and the error offers Reconnect.
  - Commits **c69ce78bda** (widget), **68de680c8** (hub Inbox), **39de367d7** (After a send, the error text).
- 2026-10-26 14:22 — **The decision alert and the own answer (the owner's screenshot of DECISION 15: "this is still ugly").**
  - *The alert read as an empty card.* A fill and a border inside the panel (a card in a card), options drawn as radio
    circles that took no click, and a faint "Click to answer" pinned under a band of nothing. Fix: no card in the
    panel; the options are the inbox's option buttons (`WidgetOptionButton`, one view for the alert, a session's
    inbox and the inbox of every session); the footer has real buttons. Lesson: a thing drawn like a choice or an
    input must be one.
  - *"Write my own answer" did not focus the field, and the card jumped 103 pt up under the pointer.* The row was
    swapped for a new composer whose `.onAppear` focus ran before the field existed, and the reply composer above hid
    in the same update. Fix: the own answer is one field in both states, so the keyboard never moves between two
    views; the reply composer parks in its place at its height. Check: `testAClickOnTheOwnAnswerFieldTypesThereInPlace`
    clicks for real and asserts where the first responder is, the typed text and the field's frame.
  - *A test trap:* a key event posted to a hidden test window goes nowhere, because the window is never key. Insert
    the text into its first responder instead.
  - *A capture trap:* the hosted render of the whole panel drew the old code's decision card as a white block, while
    the new code's rendered. A `cacheDisplay` limit, not the look: retake it or check the live app before calling it a
    change.
- 2026-10-25 21:55 — **The git sidebar's Repository list (the owner's report, six points).** Branch feat/2026-10-25-repo-panel.
  - *A deleted file said "This file is not in a git repository", and the list then said it too.* git ran in the deleted
    file's folder. Fix: the nearest existing ancestor; the list keeps the last repository (02b5a96462).
  - *650 "deletions" were a folder moved by hand.* Fix: exact-content rename pairing shared by the sidebar, the hub and
    the CLI, one fixture for both languages (02b5a96462, 6a29a2b024).
  - *Last update topped out at a note 5 h old.* Two causes: the status never refreshed for other programs' edits, and
    untracked files sat in their own section below the tracked edits. Fix: a working-tree watcher (c6b4b56aea) and one
    merged list.
  - *I replaced the tab's content with commits.* The owner wanted the files as before, faster, and commits as their own
    tab. Lesson: a speed change keeps what the view shows; ask before moving content between views.
  - *"No unstaged changes in this file." flashed every few seconds.* Fix: a reload of the same request keeps its answer
    (c85a5ac03f). *The commit sheet's focus ring sat off the row.* Fix: its own ring (38199e7589).
  - *Sections could not fold.* Fix: foldable headings (d2c252e9b5).
- 2026-10-24 20:29 — **The hover list closed under a resting or scrolling pointer, about once a second.** The edge
  panel's clear window gave its alpha-0 pixels to the window below while the list laid out, so the panel read "the
  pointer left" and closed the preview 220 ms later. Two fixes of the same evening (a `.contentShape` on the glass
  surfaces, a tracking area for "pointer inside") passed their probes and did not stop it. Fix:
  `ignoresMouseEvents = false` on the panel (3e80832422). Rules: a clear window that must keep the pointer sets that
  flag explicitly and hides with `orderOut`, so no invisible window keeps taking clicks; "pointer inside" comes from
  the window's geometry, never from a hit test; click between the rows of a glass panel, not only on them; a fix is
  not done until the owner's own repro stops.
- 2026-10-24 18:09 — **A session was "missing" from the list because it showed under its first prompt.** Claude Code
  names a session itself (`ai-title` lines, the name its /resume list and the terminal tab show); the history reader
  knew only `custom-title` and the old `summary`, so the row read its first
  prompt while the owner looked for the session's name. Fix: `ai-title` is the summary (a `/rename` still wins), parser
  version 6. Rule: a row's title is the name the user sees for that thing elsewhere.
- 2026-10-24 18:09 — **"Loading this session's inbox…" on every switch, and the pane shrank and grew back.** The cards
  came only with a snapshot naming the session: a `hub widget call` process (330 ms), the watch's 180 ms debounce, the
  snapshot (65 to 105 ms). Fix: every snapshot carries the cards of up to 16 sessions that need you (`warmKeys`), the
  widget caches each session it saw (`WidgetSessionCache`), the pick goes to the watch's stdin at once, the pane keeps
  its height while a never-seen session loads, and nearby messages show the last read while a fresh one runs. Rule: a
  switch shows what is known at once and lets the fresh data replace it.
- 2026-10-24 15:51 — **"2 decisions were sent to 1 session" when nothing arrived.** The session ran in two Claude
  processes (one resumed twice in cmux); delivery refused to pick a receiver and queued the answers, and the widget
  counted every non-failure as sent. Fix: the receiver whose registry entry moved last, by 10 minutes or more, gets
  the answers; a send no receiver took says "Not delivered to <session>: <reason>" with a Send again button, for
  every kind of agent (`resend-answers`). Rule: a send reports what the receiver confirmed, never what was attempted,
  and every not-delivered result offers the retry in place.
- 2026-10-24 15:12 — **A recording stuck at "Starting" with no border, and Stop did nothing.** The first recording after a
  change to the native recorder's sources compiled it for 20 to 60 s. The controls showed only a spinner, no border
  was drawn (the recorder draws it once it runs), and the session CLI built synchronously, so its stdin reader was
  blocked and Stop was read only after the compile. Worse, opening the picker had started that compile through the
  target list, and the app's 20 s timeout killed it midway, so the recording compiled again from the start. Fix: an
  async build in its own process group (a cancelled or killed caller leaves it running, the next one reuses it), a
  `preparing` event that the controls show as "Preparing" with the reason, a dashed outline around the target from the
  first moment, Discard answered in under a second. Rule: a start that can be slow says why, stays cancellable, and
  shows what was chosen at once; never test a native flow only on a warm build (plant a one-line source change).
- 2026-10-23 23:11 — **The second recording of a session opened an invisible picker.** Every test and render made a
  fresh picker panel, so all passed, while the live widget reused one: after its first dismissal the panel came back at
  0x0, the recorder waited for a choice nobody could see, and the video button stuck on Stop. Found only by running the
  flow twice in the live app. Fix: a fresh hosting view per opening (`RecordingPickerPanelTests` opens it three times).
  Rule: a reusable panel gets a test that opens, dismisses and opens it again.
- 2026-10-23 21:13 — **Save draft chimed, flashed the session and showed nothing.** The widget treats a newer inbox item time
  as a new arrival, and the server stamped decisions with their last update, so the user's own draft looked like a
  new decision. Five saves in two minutes, each with a chime (decision log events 17:58 to 18:00). Fix: a decision's
  item time is when it was asked, never when it was last saved; Save draft stages the note and the card says "Draft saved".
- 2026-10-23 21:13 — **An answer click reordered and collapsed the list under the pointer.** Every new outgoing message
  scrolled the list to the bottom three times, also an answer sent from a card in the middle of the list. Only a
  composer message follows now (`followsOutgoing`). Rule: a list moves only when the user's own new content lands
  where the list scrolls to.
- 2026-10-23 21:13 — **A click that sends at once loses the user's chance to batch and correct.** Decision options now stage
  (the decision log's `drafted` state), the inbox says how many are staged, a review shows "3 decisions will be sent
  to 2 sessions", and closing with staged decisions asks Send now / Keep staged / Discard. Settings: `decisionClick`,
  `stagedOnLeave`.
- 2026-10-23 16:30 — **Widget round 2 and the markdown tab bar (the owner's screenshots 23-28).**
  - *Rail bubbles had no hover answer.* `.genHoverPlain` drew a rectangular plate a round bubble hid. Fix:
    `WidgetBubbleChrome`, a round ring that pulses once on enter and settles (opacity only).
  - *The hover list blinked and opened cut at the top.* One hover asked the panel for 336, 295 and 489 pt within 42 ms
    (`edge.request` lines in `~/.genesis-tools/logs/app-perf.log`): the list is rebuilt per hover and its first layout
    measured short. Fix: `FittedScroll(initialHeight:)` from the last height, shrinks wait 300 ms, side content pinned
    to the top. Lesson: log every resize request with its branch before guessing at a blink.
  - *A bubble showed its tooltip instead of the preview.* The panel's hover fires only on crossing its edge; after a
    collapse under a resting pointer it never fired again. Fix: a bubble the pointer reaches starts the panel hover;
    the bubble tooltip is off while previews are on (`bubbleTooltip`).
  - *A filter that emptied the list dropped the open panel's height.* Fix: `holdAgentFit` before a filter change.
  - *72 tabs wrapped into nine rows.* Fix: tab groups in GenesisKit (`MarkdownTabGrouping`), inline by default, the
    wrapped bar capped at 4 rows with a fade. A first engine split big groups into singletons, so everything landed in
    "Other": render the real data (`MARKDOWN_TAB_GROUPS_RENDER`) before calling a grouping rule done.
- 2026-10-23 15:17 — **The widget's inbox and session lists (the owner's review with seven screenshots).** Commit 5e0a6e328d.
  - *Only the text line of the composer took a click.* The `TextField` was one line inside a padded box. Fix: the
    box is the target (`LiveWidgetView.composer`, legacy `AgentWidgetView` too).
  - *A second click on a rail session ("4") did nothing.* Every session button called `openInboxNotification`
    again. Fix: `WidgetModel.toggleSession` / `toggleInboxOverview` collapse when that view is already open.
  - *"35 need you" with four rows.* The preview took `prefix(4)` of the visible sessions. Fix: `previewRows`, every
    session that needs you in a `FittedScroll`, an "Active too" filter, three orders, and a settings shortcut to
    Projects / Sessions `#inbox-preview`, which pulses.
  - *"99+ unread" opened one random session with no name or way to its terminal, and nothing else was reachable.*
    The button picked the newest item of the whole inbox. Fix: an inbox overview over every session (the snapshot
    now lists up to eight entries per session, `WidgetInboxSession.items`), each entry with its session and "Open in
    its session", a session inbox filter (All / Inbox entries / Decisions), and a cmux button on every session.
  - *A session opened from Sessions drew its inbox rows over the header.* The pane's one `ScrollView` kept the long
    Sessions list's offset. Fix: `.id(section + "|" + selectedKey)`.
  - *Sessions with and without sub-agents looked different.* Two row styles in one list. Fix: one top-level row.
  - The first cut put the cmux button on every row of a list of hundreds; the swift skill's dense-list rule caught
    it before commit (row-only controls, `WidgetHoverRow`).
- 2026-10-23 — **One press on a new tab group chip made the whole Genesis Markdown window ignore clicks.** The chip
  read `NSApp.currentEvent?.clickCount`, which raises for a non-mouse event; the exception left SwiftUI's event
  dispatch broken. I had checked the groups only as a rendered PNG and never pressed a chip in the real app, and my
  synthesized test clicks always made a mouse event current, so no test could see it. Fix: GenesisKit `MouseClick`,
  lint-rules `swift-current-event-click-count`, an exact-click test through `FrameProbe`, and the checklist line
  "a render is not a click". My first test also swept clicks across the toolbar and opened Obsidian and the Editor in
  the owner's apps; targets now come from `FrameProbe`.
- 2026-10-23 — **The alert flashed only the rail bubble, and the rail and the hover list disagreed on order.** The hover
  list opened after the alert bumped the flash counter, so its rows never saw the change; the rail kept a sticky
  order while the list sorted by attention. Fix: `AttentionPulse(since:)` plays the rest of a running flash on
  appear; the rail follows the list order, with "Keep places" as the setting for the old one.
- 2026-10-23 — **A hint line that appears under the focused row moves everything below it.** The Claude Code mods Git
  sidebar drew a button's description under its own row while the focus ring was on it, so every Tab shifted the
  rest of the pane. Fix (170c6ee191): one status bar with two fixed rows, pinned to the pane's foot; the body is built
  from one-row lines, so the plugin counts them and pins the bar only when they fit. Check: read the pane's text
  after each Tab and compare every line above the bar with the first read; nothing may differ but a live time.
- 2026-10-23 — **A slow call started from a render died when the next render came.** The engine aborts a replaced
  render hook's in-flight process, and the plugin remembered the aborted `tools genesis-tools probe` as "no link
  opens here" for 30 minutes, in every session: no hub button, no links. Fix (170c6ee191): start such work from the
  session start or a timer, let renders only read it, never keep an aborted result; a test with the real abort text.
- 2026-10-23 — **A full row squeezed one of its chips to nothing.** The cache band's flex row shrank the own chip to
  zero width when other sessions' chips filled it. Fix: every chip keeps its width and the row clips at its edge.
- 2026-10-15 01:07 — **The markdown viewer's dead clicks came back with 100 tabs open (cause not proven yet).**
  - *After an agent session opened many notes, the owner's tab clicks did nothing.* The window-background drag of
    a1e436652 was already off. The press log showed every tab press arriving at the hosting view, key and active, no
    modal, no sheet, CPU 9.7%, no hang logged then. So the presses arrived and SwiftUI did not act on them.
  - *Suspects, unproven:* three click layers on one tab (the tab's `Button`, an `.onTapGesture` on the tab, and an
    `.onTapGesture(count: 2)` on the whole tab bar), and a 2.5 s press-and-drag in the web view just before.
  - *The log could not tell a dropped click from a slow one*, so it now also writes `tab action select <title>
    via=button|tap`, `tab action close` and `tab bar double click` (5c8691e5b). A press with no action line after it
    is a click SwiftUI dropped. Read: `log show --predicate 'subsystem == "genesiskit" && category == "markdown.input"'`.
  - *With 100 tabs one accessibility hit test froze the main thread for 785 ms* (swift skill gotchas).
  - *A background click is no test here:* `tools control --background` on the inactive viewer arrived with key and
    active false, and macOS may spend that first click on activation. Without the user's focus, read the app's own log.
- 2026-10-15 00:50 — **The vault approval window (GenesisTools.app `vault.unlock`).**
  - *"This can be probably nicer": one block of text with full paths, the raw command, two UUIDs and five buttons
    in a row.* It was an `NSAlert`. Now a SwiftUI panel (GenesisKit Permissions/ApprovalDialog.swift): the reason
    first, four facts (session by its name, program from its project folder, folder, secret), the rest under
    Details, a remember choice, Deny and "Allow with Touch ID".
  - *The same window came back every three minutes.* The modal loop held the main queue, so the deadline never fired
    (see the swift gotchas), and a refusal was not final for the calling process. Both fixed; the account gate
    window had the same loop and moved to the same panel.
  - *"It wanted Touch ID and then the password two times, always."* The app read a keychain item another binary
    (bun) created. The app now keeps its own copy, stamped with the source item's modification date.
  - *The first SwiftUI version cut "Allow with Touch ID", wrapped the countdown, left an empty band on top and cut
    the script path.* See the swift gotchas, "Dialogs".
  - *A remembered approval was too broad.* `bun run <script>` was read as no script, so "always" covered every
    `bun run`; a relative script matched from any folder. The program is now the absolute script.
  - Unified d48b6131b, 12bf77b14, 64b3a6186.
- 2026-10-15 — **"Show in Sidebar" re-rooted the tree for a deep note.** The owner expected the folders to open and the
  tree to glide to the row; changing the root is "Navigate in Sidebar". Show in Sidebar now keeps the root at any
  depth; outside the root it re-roots at the deepest folder shared with the old root, then glides to the row.
- 2026-10-15 — **The tree header did not read as "the folder you are in".** A bare monospaced name looked like a
  button label. Now: a folder glyph in the accent, the parent folder muted, the name in semibold, on an accent tint,
  with back/forward arrows that restore the exact earlier tree (root, open folders, scroll offset).
- 2026-10-15 — **Text that grows with a sidebar's width grew too far** (+4 pt to 17 pt). Capped at +1.5 pt.
- 2026-10-15 — **A dead-end message needs a way out.** "File is gone" now makes the path a menu: open in the default
  app, show the folder in Finder, navigate to the folder in the sidebar.
- 2026-10-15 — **Every part of a location header should be a way to move.** The muted parent ("Projects /") looked
  like a link and did nothing; it now goes up a folder, as the arrow does, and Back returns.
- 2026-10-15 — **A create menu must say where the item lands.** "New file or folder in Design or …" left the target
  unclear. One possible folder: "New File in Notes…". Two (the open note's folder and the root): "New File in…"
  and "New Folder in…" submenus that list both by name.
- 2026-10-15 — **"Show in Sidebar" did nothing on a note another session had just written.** The file tree never
  re-read a folder after its first listing, so the new note had no row and the reveal had nothing to scroll to; the
  user saw no feedback at all. Fix: the tree watches its root (FSEvents) and a reveal re-reads a folder that lacks the
  file; the reveal jumps a far row to the nearer edge, glides the last stretch and pulses the row.
- 2026-10-14 22:43 — **Markdown viewer dead clicks, PostureWatcher's message, and the agent's own live-test mistakes.**
  - *Holding a tab moved the window a little; from then on no click in the viewer did anything (tabs, toolbar)
    until a restart, while accessibility presses still worked.* The window had `isMovableByWindowBackground = true`.
    An `NSHostingView` answers `mouseDownCanMoveWindow` for its whole area, so AppKit cannot tell a tab from
    background: the held press became a window drag, the drag took the mouse-up, and SwiftUI kept waiting for it.
    Reproduced only with a real press-and-drag (the window moved 16 x 8 pt, then a toolbar click and a tab click did
    nothing). A diagnostic click log (f7eaab043, category `markdown.input`) showed every press reaching the hosting
    view, key and active, no modal, no sheet. Fix: background dragging off; the title strip still drags through
    `TitlebarZoneView` (a1e436652).
  - *A blue, full-height 6 pt bar at the file sidebar's edge.* The divider became first responder while keyboard
    navigation (`AppleKeyboardUIMode`) was off and drew its focus ring. It takes focus only with keyboard navigation
    on (c9c23b851).
  - *⌘W did nothing while File › Close Tab worked.* `performKeyEquivalent` now handles ⌘W by key code (208c968c5);
    closing the last tab keeps the window for a new note, a second ⌘W closes it (6341a5e62).
  - *A tab click showed the previous tab's page.* `GenRenderSwap`'s `.onChange` sometimes did not fire on a real
    click; the body catches a missed switch (ca64b32e0, 0bfba27ca).
  - *PostureWatcher's "Sit up straight" sat in front of the work with no way to move it* ("maybe it can be movable
    like the camera window"). It is draggable with Transparent, one place per display (e3d832ff6). The first version
    handed the press to the window server (`performDrag(with:)`): live, only the first drag of each show moved it.
    A standalone non-activating panel with three scripted drags to x = 500, 200, 500 ended at 381, 81, 381 with
    `performDrag` and exactly on target with the view's own `mouseDragged` tracking (5a700ebd1). The drag reads each
    event's location, not `NSEvent.mouseLocation`, so a drag delivered in the background moves it too (941db1c37).
  - *Every screenshot of that message came out empty.* The effect panels use `sharingType = .none`, so
    `screencapture -R` showed the windows behind and a window capture came out white. Proof of placement is the
    window's bounds (`CGWindowListCopyWindowInfo`) and the saved value, not a picture.
  - *The agent's live tests disturbed the user* (rules now in live-testing.md): an own CGEvent poster took the owner's
    pointer for about a second per drag, and one drag that started on empty screen landed in the windows behind the
    target (ChatGPT, Brave); `lldb` attached to the running viewer plus a polling loop without a sleep froze the Mac
    (18:33); a ⌘W sent through System Events may have reached another front app; the viewer instance that later went
    dead held 11 extra off-screen 30-39 px windows, probably menus left open by System Events menu reads (unproven).
- 2026-10-13 18:18 — **Second pass on the owner's 15-item review, the transcript, the PRs view.**
  - *"X new" scrolled down but not to the bottom.* The pill's own click counted as the reader's, so rows that
    measured during the glide were not followed. The pill now chases the end for 2 s (eae978b26).
  - *Split / Unified did nothing.* The page and Swift paths were correct; the controls were native segmented
    `Picker`s. `GenSegmentedTabs` now (0f49adbed). A hosted page test first "reproduced" it falsely: a hidden page
    gets no animation frames (see the swift skill's gotchas).
  - *"This file is not in a git repository" flashed on open.* A tri-state lookup: pending shows nothing (5435005a9).
  - *The rendered diff looked heavy and tables read as striped.* Strips in the bar column instead of backgrounds;
    word marks stay (b24e9455d).
  - *The repository panel lagged while scrolling.* An AppKit hover view per row from `instantTooltip` (75281f361),
    after the lists moved off the main thread (7da16a1dd).
  - *A tab switch showed a blank page.* `GenRenderSwap` keeps the old page until the new one rendered, in the viewer
    and the hub's session switch (3c6033454, e2dbe79ca).
  - *The PRs view showed "gt-clone: no gh/glab driver for /Users/…/GenesisTools".* A clone whose origin is a local
    folder is not a hosted project: it is skipped quietly (1eb0848ad).
- 2026-10-13 17:22 — **Markdown viewer, one day of review (GenesisKit `Markdown/`, PRs #499, #501).**
  - *A note stuck at an empty preview.* The page sometimes missed a render. Every render now carries a tag the page
    keeps; the host confirms it and sends again (0273fba64, ef6bde0ae).
  - *Clicks on `[[notes/1234.analysis]]` did nothing.* The resolver read `.analysis` as a file extension and never
    tried `.md`. Note names hold dots; try `<name>.md` whenever the literal path is no file (2bcecb1d2).
  - *The git panel hung the window.* 3,416 rows, one button and tooltip each. Fold, page, lazy rows (ca5b6b5a6).
  - *"This file / Repository" looked like two loose buttons.* A native segmented `Picker` in a window that is not key.
    `GenSegmentedTabs` everywhere, not only in non-activating panels (ca5b6b5a6).
  - *Change bars covered list numbers; changed table rows had none.* One column of bars in an overlay (21dfc1e44).
  - *The window size was lost on every restart.* The autosave name was dropped by `NSWindowController.init`.
  - *"This file is not in a git repository" flashed for a second* while the repository lookup ran: a pending lookup
    and a negative answer were the same `nil`.
  - *The page went blank on every tab switch:* a fresh web view per tab.
  - *Tests wrote fixture folders and 5,000 entries into the user's notes vault* for a month (#500).
- 2026-10-11 — **A fitted panel that grew or shrank with "Source and context" dropped frames (largest gaps 37–59
  ms), and the side panel cut off its own header while it shrank.** Two causes. The outline (a Core Animation
  mask) started at the click while the content (a SwiftUI animation) started a frame or two later, because the
  main thread was still drawing the click: fix, both start on the first display frame (40568ffc1). And the
  composer's AppKit text field moved with the content, so every frame ran a hosting-view layout and rebuilt the key
  view loop (`FocusBridge.invalidateKeyViewLoop` in a `sample` of the fold); `ReshapeCostProbeTests` isolated it
  (gap p50 18–26 ms with the field, 8 ms with a drawn stand-in): fix, the composer draws a stand-in while
  `\.edgePanelMoving` is true (6f3de7867). Real app, one-card codex session, Source and context closed then opened,
  largest gap before (one run) → after (three runs): side shrink 41.2 → 12.5–18.7 ms, side grow 37.5 → 14.0–18.0
  ms, top shrink 47.3 → 12.5 and 25.0 ms (one run gave 79 ms; the front app changed during it), top grow 59.2 →
  12.5–20.8 ms. Gap p50 was 16.7 ms in 3 of 4 reshapes before and 8.3 ms in 10 of 12 after; first callback 13–26
  ms; one window resize per change; header and composer in every outline frame. The live checks first took the keyboard and lost the panel to the user's clicks elsewhere:
  passive mode (da23479e8, 69724feaa). `ax.swift` walked accessibility cycles without end: 772e6e2cb.
- 2026-10-11 — **Image viewer: the title row's "1 of 5" sat on top of the window title.** `.titlebarRow()` starts
  after `WindowTitlebar.leadingReserve`, which measures AppKit's title field; it was measured before the field was
  laid out, and a later title change ("A and B" while comparing) is never measured again. Fix: hide the AppKit
  title (`titleVisibility = .hidden`, the title stays set for the Window menu) and draw the name in the row with
  `.titlebarLabel()`. The title bar audit's "flat band under the strip" rule also fires on any canvas that
  letterboxes a picture; the viewer's snapshot test checks the zone and the row instead. eb2c0bcc5.
- 2026-10-10 — **Widget opened on a random display.** "Main display" fell back to `NSScreen.main`, which is the
  display with keyboard focus at launch, not the menu-bar display. Fix: `NSScreen.screens.first`. 24fdbb77a.
- 2026-10-10 — **Module navigation twice** in the expanded side panel (strip + in-panel row), and Flow and Voice
  Notes shared the `waveform` icon. Fix: row only on the top edge; `mic.fill` / `recordingtape`. 2b48b2ceb, 24fdbb77a.
- 2026-10-10 — **Capture was silent**: `screencapture -i -x` (`-x` suppresses the shutter sound).
- 2026-10-10 — **Settings told the user to run a command that does not exist** (`genesis focus forget`) and to
  hand-edit JSON for project rules; stored settings had readers but no control.
- 2026-10-10 — **Image attachments were 42 × 30 chips with a `photo` glyph.** Fix: GenesisKit `MediaThumbnailView`
  (off-main decode, cache keyed by file identity, in-place preview). 5008ca4a5.
- 2026-10-10 — **Disclosures reacted only on the chevron, buttons had no hand.** Fix: `GenDisclosure`; pointer built
  into the shared hover styles. eb0292629.
- 2026-10-10 — **Permission failures were grey text or an `.alert` inside a widget panel.** Fix: one
  `PermissionCenter` dialog with a denial simulation for the real app. 1fcecc6b3.
- 2026-10-10 — **Settings: two quick module toggles lost one.** A snapshot load that started before a preference
  write landed after it and replaced the optimistic state; the next toggle patched from stale data. Found only by a
  live pass that presses every switch and reads it back in a new process (`scripts/native/settings-v2.ts`). d5ae82bef.
- 2026-10-10 — **One accessibility identifier on four switches** (the same module in four edge cards). No test or
  assistive tool could address one. Identifiers must be unique per window. d5ae82bef.
- 2026-10-10 — **Expand jumped preview → full in one frame; collapse showed an empty card.** Per-frame window
  resizes plus a 250 ms content build before the first frame. Fixed with one resize + an animated mask. 417458101.
