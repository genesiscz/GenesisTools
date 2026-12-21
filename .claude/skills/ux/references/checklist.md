# Shippable checklist for a native view

VoiceOver or Full Keyboard Access activation or testing, changes to OS accessibility settings, and extended
accessibility-only work require explicit task-specific user confirmation. A generic UX, all-proposals or all-checks
request does not authorize them. Without confirmation, report them as unrun. Preserve IDs, labels, semantics and
completed fixes; ordinary authorized keyboard use and AX automation remain in scope.

Walk it for every view you change. Each line exists because it was missed at least once, or because one of the
skills distilled on 2026-10-24 states it and the app broke it ([sources.md](sources.md)). [audit.md](audit.md) says
how to find a violation in code.

Most sections are about the Swift app. The last two also cover the web dashboards (`src/*/ui`): walk them for every
web view you change, with [web.md](web.md) for the live part.

Sections: [Affordance](#affordance) · [Windows and overlays](#windows-and-overlays-2026-10-14) ·
[Layout](#layout) · [Widget and panel controls](#widget-and-panel-controls-2026-10-23-1440) ·
[Hit targets](#hit-targets) · [Keyboard](#keyboard) · [VoiceOver](#voiceover) · [Feedback](#feedback) ·
[Errors and recovery](#errors-and-recovery) · [Undo and destructive actions](#undo-and-destructive-actions) ·
[Empty and loading states](#empty-and-loading-states) · [Motion and Reduce Motion](#motion-and-reduce-motion) ·
[Attention and notifications](#attention-and-notifications) · [Counts, words and text](#counts-words-and-text) ·
[Settings](#settings) · [Real time and state](#real-time-and-state) ·
[Loading, swaps and diffs](#loading-swaps-and-diffs-2026-10-13-1722) ·
[Dragged edges](#dragged-edges-and-resizable-panels-any-window-2026-10-29) ·
[Any surface, native or web](#any-surface-native-or-web-2026-12-15) · [Web dashboards](#web-dashboards-2026-12-15)

## Affordance
- Every clickable thing shows the pointer cursor on hover and has a hover state. The hand comes from the shared styles
  (`genHover*`, `RowButtonStyle`, `MenuButton`); `.plain`, `.borderless` and a SwiftUI `Menu` have none.
- The whole row toggles a disclosure: text, icon and chevron, not the chevron alone. Use `GenDisclosure`, never
  `DisclosureGroup`, and test a click at the far right edge of the row.
- Icon-only buttons have an instant tooltip and an accessibility label.
- Media shows a real preview (image thumbnail, video poster with duration) through GenesisKit `MediaThumbnailView`;
  a click previews in place (`.mediaPreviewHost()`), and Esc closes the preview before the panel. An icon is only for
  a failed load, and then it says what failed and offers a retry.
- Images inside agent text are lifted into the card's typed `attachments` in the snapshot (TS), never parsed in the
  view: SwiftUI `Text(.init(markdown))` never draws an image.
- Items that can be acted on can be acted on in place: tick a task, expand an answer, create a new one.
  Opening another window is the exception, not the default.
- A custom button style draws a pressed state that differs from its hover state (`configuration.isPressed`).
- A drop target highlights (an accent outline or fill) while a drag is over it (`isTargeted`).
- Rest, hover and pressed keep the same size, padding and font weight; hover changes only opacity, fill, a ring or
  a layout-neutral scale. A hover reacts to enter and exit, never to every pointer move, and clears on exit.
- A click acts on mouse-up, so a press dragged off the control cancels it. No busy cursor as a loading cue: the
  element that waits shows it.
- Every context-menu action also has a visible control or a key: a right click is never the only way.
- Status and essential data show inline, not only on hover; what a hover preview shows is also reachable by click
  or keyboard.
- An overlay, scrim or note layer that is not a control passes clicks through (`.allowsHitTesting(false)`), unless
  it blocks on purpose. A `DragGesture(minimumDistance: 0)` on a container swallows the taps of its buttons.
- 🛑 A render is not a click. After any change to a clickable view, press it once in the REAL installed app
  (`tools control press --app <app> --desc <label>`; [live-testing.md](live-testing.md) has the presses that leave the
  user's screen alone, `tools control click` is not one) and read the app's own action log
  (`command log show --predicate 'subsystem == "genesiskit" AND category == "markdown.input"' --last 1m`). A PNG
  proved the tab groups looked right while one press on a group chip had made the whole window deaf (2026-10-23).
- Press each NEW kind of control at least once (a chip, a menu, a drop target), not only the old ones beside it.

## Windows and overlays (2026-10-14)
- No `isMovableByWindowBackground` on a window with SwiftUI content: the hosting view counts as background
  everywhere, so a held press on any control turns into a window drag and can leave SwiftUI waiting for a mouse-up.
  Drag regions are explicit: `.titlebarZone()` or a dedicated AppKit drag view.
- A custom AppKit view that can become first responder (a divider, a splitter) does so only with keyboard navigation
  on, and never draws the default focus ring over content.
- Anything that appears over the user's work by itself (a nag, a HUD, a pill) has a setting to turn it off and can be
  dragged away; it keeps its place per display and comes back fully on screen.
- A movable overlay tracks the drag in its own `mouseDragged` from each event's location and saves on mouse-up;
  `performDrag(with:)` moved a panel only on the first drag of a show.
- ⌘W closes the current tab; on a window with no tabs left it closes the window.
- A resizable window has a minimum size that keeps its UI usable.
- A floating panel is non-activating, does not hide when the app deactivates, becomes key only when it takes text,
  and never uses a shielding window level.
- Place a window by the pointer's screen, the window's own screen or the saved display, never by `NSScreen.main`
  alone.
- A modal that does not need an answer does not block quitting or an update (`preventsApplicationTerminationWhenModal
  = false`).
- A popover holds a short option or a detail; a reply, a form or a multi-step flow gets a panel, a sheet or inline UI.
- A window opened by the app goes through `DockTile.policy(for:)` for its activation policy, so it comes to the front
  and keeps the Dock icon while it is open.
- In a regular window, a selection takes the inactive look when the window is not key. A non-activating panel (the
  widget) keeps its look, since it is never key by design.
- State that can change outside the app (a privacy grant, a login, a file) is read again when the app becomes active
  or the window becomes key.

## Layout
- Equal, intentional insets on all four sides; controls aligned in one column; descriptions under titles.
- Panels size to their content up to a maximum; no large empty band above a composer. When something opens inside
  (a card, Source and context, "Show all"), the panel grows with it up to that maximum and only the rest scrolls;
  closing it shrinks the panel back.
- Every expand and collapse animates with GenesisKit `GenMotion` (one curve, 0.24 s open, 0.2 s close, instant
  under Reduce Motion): `GenDisclosure`, or a hand-made row's toggle in `GenMotion.perform` with the revealed view
  `.transition(.genReveal)` and the row clipped. Exceptions are deliberate: keyboard folds, "Show N more" pages
  above `GenMotion.maxAnimatedRows`, transcript `List` rows.
- Nothing is cut off: overflowing content scrolls with an edge cue (`.scrollOverflowContent()` +
  `.scrollOverflowHints()`); `.scrollIndicators(.visible)` does not keep overlay scrollers visible. The last row
  and badges are fully visible at the smallest window size.
- Segmented tabs in a non-activating panel: the native `Picker` greys its selection out of the key window; use
  `GenSegmentedTabs`.
- One navigation per surface; no two controls that do the same thing side by side, and no two reload buttons on
  screen at once.
- Text in a fixed frame has a line limit and truncates; a label that embeds a title or a path otherwise wraps or
  clips at real lengths.
- One control is drawn one way across the app: the kit's version, not a native one beside it.
- Distinct icons for distinct features (two modules once shared `waveform`).
- Marks on a lane (pins, banners, count badges) merge by their drawn width, and none overlaps on the densest real
  data. A merge gap smaller than the mark draws marks over each other (findings.md, 2026-11-10).
- A size threshold ("fold below", "stack below") lies inside the window's reachable sizes. One at or under the
  minimum size never fires.
- Room held so that nothing jumps (a row that keeps its height after an answer) holds content, never a blank.
- Text with controls in it (a sentence with time links) wraps word by word, with no line that holds one bracket.

## Widget and panel controls (2026-10-23 14:40)
- A text field inside a padded box: the whole box focuses the field (`.contentShape` + `.onTapGesture { focus = true }`
  on the box); a click beside or under the one-line field did nothing.
- A button that opened something closes it on a second click when what it opened is still on screen (a rail
  session's inbox, the inbox overview). A second click that does nothing reads as a dead control.
- A count leads to the list of exactly what it counts. "35 need you" over 4 rows, and "99+ unread" that opened one
  arbitrary session, are both defects: the count opens a list of every counted item (scrollable, filterable), and
  each item says which session it belongs to (name, project, short id) and how to get there.
- Every session row offers a way to its terminal: the cmux button with GenesisKit `CmuxSessionPanel` (focus, open
  in its last pane, choose a pane), one shared component in the hub and the widget.
- A list's filter and order live next to the list, with a settings shortcut that opens the page at the card and
  pulses it (`<page>#<anchor>` + `.nativeSettingsAnchor(id)`, GenesisKit `AttentionPulse`).
- One row style for every top-level item of a list. Sessions with sub-agents drew as disclosure headers and sessions
  without as plain rows, in one list: same row, a chevron only where there is something to fold, and selection, pin
  and cmux inside the row's own box.
- A scroll view reused for several sections (or sessions) gets an identity per content (`.id(section + key)`): it
  otherwise keeps the old offset, and a short section drew its rows over the header.

## Widget and panel controls, round 2 (2026-10-23 15:35)
- Hover on every control, shaped like the control: a circle bubble gets a ring (`WidgetBubbleChrome`), which pulses
  once on enter and settles. Opacity only, never a repeating animation.
- A filter bar and its headline sit outside the scroll view they filter, pinned under the tabs.
- A filter change in an open panel holds the panel's height (`WidgetModel.holdAgentFit`); folding a row or switching
  view releases it. An empty filter result must not collapse the panel.
- A header line under a title is the place for facts: agent · project · model · working / idle `LiveAgo` · ctx.
- Rows: last active and newest question or answer, both `LiveAgo`.
- The reply box sits where the reading happens (under the tabs), not at the foot of a tall panel.
- An attention flash is the border; a tint over a whole card reads as covered (the `AttentionPulse` default).
- An alert (sound, popup, auto-expand) has a setting each, a sound per kind with a play button, and flashes the
  session that caused it for `alertFlashSeconds`.
- A hover tooltip that duplicates a hover preview is off by default ("auto"), and the preview must open reliably:
  a control the pointer reaches inside a panel starts the panel's hover itself, since the panel's own hover fires
  only on crossing its edge.
- Two views of the same sessions (the rail bubbles and the hover list) read in one order; a bubble and its row sit
  at the same place. A sticky order that never moves is an option, not the default.
- A flash reaches every place the session shows, including a list the alert itself opened: such a list is built
  after the trigger changed, so it needs the flash start time, not only the trigger.

## Hit targets
- A clickable control is at least 22 by 22 pt including its padding; a smaller one states why in a comment.
- The hit area is at least the drawn shape. A small glyph gets the padding of a shared hover style (`.genHoverIcon`
  is a 22 pt circle); a row that acts takes clicks over its whole width and height (`.contentShape(Rectangle())`).
- Neighbours split the gap between them. A strip between two bubbles or two icons where a click does nothing is a
  dead zone: grow each target into half the gap, or move the spacing inside the targets.

## Keyboard
- Every list: Up and Down move the selection, Return opens it, Esc clears or closes. A list the user can only click
  is a defect, in a panel as much as in a window.
- Return picks the safe choice. In a dialog, a prompt or a card, the default button keeps the user's work (Keep,
  Cancel, Not now); Send, Delete, Approve and Discard are never on Return. Check what Return does when no field has
  focus.
- Esc closes every popup, sheet, card and overlay without acting, cancels an operation that is running, and in an
  edited text field puts the previous value back.
- Every action the mouse can start, the keyboard can start too. A view that acts only through `.onTapGesture` needs
  a Button or a key handler beside it.
- A surface that opens to be typed in (a composer, a search, a find bar, a prompt) focuses its field when it opens,
  without waiting for its animation to end.
- A control that takes keyboard focus shows a focus ring or a visible focused look; never remove the ring without
  one.
- A shortcut without a modifier (a bare letter or digit) never fires while a text field has focus, and the user can
  turn single-letter shortcuts off; a new shortcut prefers a modifier.
- When a sheet, popover or panel closes, focus returns to the control that opened it; after a delete it moves to a
  neighbour, never to nothing.
- A multi-line composer says which key sends (Return or ⌘Return) and which adds a line (⇧Return), in a hint beside
  the field.
- A control with a shortcut shows it in its tooltip ("Send (⌘↩)"); where the app has a menu bar, the shortcut is
  also a menu item.
- A search or filter field shows a clear button while it holds text, and Esc clears it.
- Shortcuts work wherever focus is inside the window or panel, not only when the root view has focus.
- A key that macOS defines keeps its meaning: ⌘H Hide, ⌘M Minimize, ⌘W Close, ⌘Q Quit, ⌘, Settings. One meaning per
  shortcut across all windows of the app.
- ⌘1 to ⌘9 switch tabs and modes, in their visible order.
- Hover never moves the keyboard selection. The pointer's highlight and the keyboard's selection are two states.

## VoiceOver
- Every icon-only control has a label (`IconButton` gives one); a decorative image is hidden.
- A status icon, badge or count that means something has a label too. `.instantTooltip` and `.help` set none: a
  meaning that lives only in a tooltip does not reach VoiceOver.
- A selected row, tab, filter or option says so (`.accessibilityAddTraits(.isSelected)` or a value), not only by a
  checkmark or a tint.
- An action that appears only on hover is also an `.accessibilityAction(named:)` on its row, or a context-menu item.
- A change that happens without the user's action is announced: an alert arrives, a send fails, recording starts or
  stops, a grant changes (`AccessibilityNotification.Announcement`, or
  `NSAccessibility.post(element:notification: .announcementRequested, userInfo:)` in AppKit).
- A row made of several texts reads as one element with its state (`.accessibilityElement(children: .combine)`).
- Colour is never the only signal: a state shown in colour also has a symbol or a word, and the view reads
  `accessibilityDifferentiateWithoutColor` where it can add one.
- The accessibility label matches the visible text and leaves out the control type ("Send", not "Send button").
- A control drawn from shapes or gestures has a role, a value and an action (`accessibilityAddTraits`,
  `accessibilityValue`, `accessibilityAction`).
- A view that faded out, has zero size or sits off screen is hidden from VoiceOver, and an exiting view ignores
  clicks.
- Translucency comes from system materials, not `Color.opacity` plus a blur, which ignores Reduce Transparency.
- A report of an accessibility change names the checks actually run, such as an authorized manual check or code audit,
  and their limits. Do not imply that an unrun manual check passed.
- VoiceOver reads in the visual order. Where a layout draws a later view first (a pinned header, a composer above
  its list), fix the order with `accessibilitySortPriority` or grouping.
- Custom colours have a stronger variant under Increase Contrast (`@Environment(\.colorSchemeContrast)`), above all
  faint text and hairlines.

## Feedback
- Every action answers within 100 ms: visible state change, sound for capture, progress for slow work.
- No spinner or skeleton for work under about 200 ms; after that, one spinner per section; a skeleton only for loads
  over about 500 ms. A placeholder has the size of what replaces it, so nothing moves when the data arrives.
- Anything the user waits on shows an error, a reason or a Cancel within about 10 s, not at a 30 s or 120 s process
  timeout.
- A success note fades after a few seconds (the hub's `NoticePill` is the model): at least 2 s, about 1 s plus 50 ms
  per word. An error stays until it is closed or until the same read or action succeeds. The success of something
  else never clears it, and an error of last night never stands beside data that loaded since (03e9e0976e, 09874c28c4).
- Notes stack, they do not replace each other: a new note joins GenesisKit `NoticeStack` beside the older ones, each
  with its own Undo and its own time (two quick answers keep two Undo buttons). Only a note about the same thing (a
  retry of one failure, a burst of one actor's decisions) takes the old note's place, by its id. Past the visible limit
  the older notes fold into "+N more".
- A success never gets a modal alert; a modal is for a decision or a failure the user must act on.
- The first frame of a window or panel uses the saved setting (size, look, tab), never a default that snaps to the
  saved one.
- The result of an action reaches the user where they are. When the view that started it is gone (a panel collapsed,
  a popover closed), a failure flashes the trigger and offers Retry, or posts a notification.
- A wait that blocks the user's agent (an approval, a decision) escalates: a sound when it arrives, a notification
  after a delay that is a setting.
- Every loading state ends in content, an empty state or an error; a skeleton after a failed read stays forever.
  A transient state ("Copied", "Saved") reverts by itself.
- On press, a control flips its own state in the same frame: disabled, label kept, width stable, a spinner inside,
  so a second press cannot start the action twice. A disabled control says why (a tooltip or a caption); a greyed
  control with no reason is a dead end.
- A bulk action ends with a result: how many worked, how many failed and which. It never completes silently.
- Say what is loading ("Reading the session"), not the bare word Loading. Past 5 to 10 s show progress and a Cancel;
  a longer job runs in the background and reports when it ends.
- Stale, partial or disconnected data looks different from live data and says when it was last updated.
- The primary action of a pane (Send, Apply, Save) has a shortcut, and the button or its tooltip shows it.

## Errors and recovery
- A failure state must fit the same window as the success state. A long error made an 848 pt window's split view 3,193 pt tall (485d28d73a). Test a real long error at the smallest window size and check that the first rows remain visible.
- Errors say what happened and what to do, in one sentence, with Retry where a retry can work, in a dialog when the
  user must act. Raw output (stderr, a stack, `localizedDescription`, "tools … did not finish within 15 s" from
  `ToolsBridge`) goes behind a Details disclosure: a timeout says what was not read and how old the shown data is.
  `FailureInline` with a `FailureReport` does this.
- The tone (success, warning, error) is stored with the message by the code that knows it. Picking a colour from
  words in the text is a defect: one message without the word shows a failure in green.
- A failure shows on the row, card or section that failed. It does not blank the pane, and a recoverable error never
  raises a modal.
- Each cause has its own text and its own next step: not installed, no receiver, refused, offline, timed out. One
  generic "failed" for all of them is a defect.
- A failed send keeps what the user wrote: the typed reply, the staged answers, the filters. Clear the input only
  after the receiver confirms.
- A failure is the app's problem, not the user's: no blame, no "you must", no "Something went wrong".
- A missing grant goes through `PermissionCenter` (GenesisKitBase `Permissions/`); test each path with
  `bun scripts/native/staging.ts deny <kind>`.

## Undo and destructive actions
- An asynchronous Undo owns its history step until the operation completes. A late callback lost a newer edit or crashed on an empty redo stack (ea1e4fdc37). Test success and failure after making another edit before completion.
- A frequent destructive action (dismiss, discard, remove, clear) gets Undo: a note with an Undo button for a few
  seconds, and ⌘Z. Undo beats a confirmation for things done many times a day.
- A rare, large one (delete a project, forget a key) asks first; its button is marked destructive and is not the
  default. It names the action and the object, with the count when it removes several ("Delete 3 drafts"), never
  OK, Yes or No.
- Every sheet, alert and multi-step flow has a visible Cancel besides Esc.
- A routine destructive action is a quiet secondary button, kept apart from the common action; each card, dialog or
  sheet has one primary action.
- A confirmation the user meets many times offers "Do not ask again", which persists and can be undone in settings.
- A sheet or panel with Cancel edits a draft: it writes on commit and restores on Cancel.
- Text the user typed survives a dismissal: a popover closed by an outside click, a panel that collapses, a row that
  scrolls away. Something the user staged (an image, a draft) is never dropped in a lazy row's `onDisappear`.

## Empty and loading states
- An empty pane says why it is empty and offers the next step as a button (`EmptyState(actionTitle:action:)`).
  Never tell the user to run a command where a button can do it.
- Loading, none yet, filtered out, permission missing and failed are different states with different text. Empty
  data behind a missing grant names the grant and opens its settings pane.
- An empty pane hides the filters, sort and tabs that would do nothing.
- A first run offers one suggested action, not a tour, and asks for a permission when it is first needed, not at
  launch.

## Motion and Reduce Motion
- Every animation honours Reduce Motion: fades stay, travel, scale, bounce and loops go. Use `GenMotion`, the shared
  styles or `@GenReduceMotion`; never pass a literal `false` where a component asks for the Reduce Motion state.
- That includes AppKit and Core Animation: `NSAnimationContext`, `animator()`, `CABasicAnimation` and hand-made
  timers that move a window read `NSWorkspace.shared.accessibilityDisplayShouldReduceMotion`.
- Under Reduce Motion, travel and scale become an instant change or a crossfade of 200 ms at most.
- Read Reduce Motion when you animate, never once into a `static let`; test it by switching it in System Settings
  while the app runs.
- Nothing waits on motion: a timer or a state change never assumes an animation ran or finished. When the motion is
  skipped, the flow still completes.
- Routine changes use `GenMotion` or another named curve: ease-out or a critically damped spring, no linear, no
  ease-in, no bounce on a functional control; a spring with overshoot is for a drag release or a one-shot moment.
  Hover and press take about 100 to 150 ms, other transitions 150 to 250 ms, an exit about 75% of its entrance.
- Animate opacity and transforms, not frame, padding or spacing. Do not animate frequent or keyboard-driven actions,
  or anything in settings: there, speed is the feature.
- An animation yields to new input; chain steps with the completion of `withAnimation`, not a delay. Never use the
  old `.animation(_:)` modifier without a `value:`.
- Nothing scales in from 0: start at 0.9 to 0.95 with a fade.
- A decorative loop (shimmer, pulse, breathing dot) stops when its view is hidden or idle, and goes still under
  Reduce Motion. A progress indicator keeps running under Reduce Motion: it carries meaning.
- An attention flash lasts 1 to 2 s and blinks at most 3 times a second; a burst of alerts gives one cue, not one
  per alert.

## Attention and notifications
- Ask for confirmation when approval arrives within the configured interval after the window appears. An accidental Touch ID or click approved unread requests (88ba68faae). The saved `approvals.confirmWithinMs` key is in milliseconds, defaults to 1,000 and uses 0 to disable the extra question. Hide password fallback while awaiting the final approval click (9d84d08365). Test early and late approvals, denial and 0.
- A notification that opens a window keeps focus until the target takes it. Giving focus back first left the opened window behind the terminal (323e9f75d0). Test an open action and a run-only action with a terminal in front.
- Anything that appears by itself (a popup, a HUD, a flash, a sound) can be closed without acting (× and Esc), says
  what caused it, and has its duration and its sound as settings.
- A notification is for something the user must act on, never for progress. No system notification for a session
  the user is looking at; never two for one unread item; group related ones.
- Every alert opens what it is about (its session, its composer) or says why it has no next action.
- A note's timer pauses while the pointer or focus is on it; a note never steals focus and has at most one action.
- Each alert kind has its own short sound (under 1 s), quiet by default; no sound for frequent or hover events. A
  master mute and quiet hours sit beside at most three category switches, not one switch per event.

## Counts, words and text
- Counts mean something: "99+ unread" made of weeks-old items is noise; age them out or let the user clear. A badge
  counts one kind of thing, the kind that needs the user, and reads the same as the same count on other surfaces.
  Never print a raw total of sessions. One numbering scheme per list.
- One word per concept on every surface: the row, the button, the settings card and the error say the same word.
- Option badges and the keys that pick them use the same symbols.
- Values from the data (a state, a kind, an id, a source, an error detail) are mapped to words before they reach a
  label or a tooltip; "CI: success" or a raw session id as a title is the data talking, not the app.
- A tooltip or caption says what happens, not which command runs. It is one or two short sentences, never repeats
  the visible label, and never holds something the user needs to finish the task.
- Truncated text shows its full text on hover; an error is never truncated. A short status is never cut at all: "up…"
  and "just…" say nothing, so it gets its own room or shorter words ("3m ago").
- In a one-line summary the part the reader came for (an answer, a result, a name) is its own text and never
  truncates; the context before it gives way first.
- Sentences that differ only in a time or a count are one sentence with the values as live chips, each under the
  line it belongs to.
- A reference to another row is that row's words, never its id ("Speaker range 1:45:15–1:53:22", not "i39"), and a
  click goes there. This holds for notices, tooltips and history lines, which are built from actions and events.
- When the nearest data is far from what was asked (the last frame of a capture that ended), the caption says how
  far.
- A button names its action in one to three words and keeps the verb through the flow; never OK, Yes or No.
- No em dash or en dash in a visible string: use a period, a comma, a colon or parentheses.
- An icon only where a standard glyph exists, in one symbol style and weight; an icon on every row is noise.
- Each state has one colour from one palette, the same on the rail, the inbox and the hub. Colour means state, never
  identity (a label's own look is the one exception, and it stays inside its chip: see "Any surface, native or web"). Numbers that change in place use `.monospacedDigit()`.
- Labels: sentence case, no ALL-CAPS titles (tiny kickers excepted), no instructions to run commands that
  do not exist, no hand-edit-this-JSON advice where a control belongs.
- Text the user must read is at least 11 pt and keeps 4.5:1 contrast against its real background. Faint 9 pt text
  (white at 40 to 50% on a dark fill) fails both.

## Settings
- Headless, snapshot and benchmark runs must not save the selected page or window frame, or start a widget (ad8607934c, a6fd2ac0df). Deliberate settings writes still use the real defaults. Check the saved page before and after a headless run.
- Every setting can be found: a search field once the window has more than a few pages.
- One setting, one place, one name and one range. A quick control elsewhere (a popover) writes the same key with the
  same words and the same choices.
- A sub-option is disabled (or hidden) while its parent switch is off or the permission it needs is missing, and
  says which.
- Settings pages are flat: a sidebar or tabs with sections, no push navigation.
- A group holds about seven rows and a page a handful of groups; per-event toggles fold into one choice.
- A text field commits on Return and on focus loss, and validates on commit, not on every keystroke.
- A number shows its unit in its control ("48 hours", "± 15 min": `KitNumberField`), so the row's sentence says only
  what the number decides, in one line. A card of more than four rows gives each row a glyph
  (`.nativeSettingsIcon`) and groups the rows under short headings; two numbers that work together get one small
  picture that follows them.
- A control that steps (a number field, a slider) writes once for each gesture, and two quick changes of one
  setting both arrive: press plus twice fast, then read the saved value.

## Real time and state
- New data appears without a reload; the view does not jump when it arrives.
- 🛑 The newest wins. A read, a reply or a save that started earlier never replaces a newer answer, a newer pick or
  typed text: compare a counter, the asked key or the stored revision before you write the state, and drop the late
  one (12 fixes since October, such as ad2da55eee, 93e6b15586, f5770478b4). Test it: hold the first of two calls back,
  let the second finish, then release the first.
- Every setting has a control, writes the key its reader reads, takes effect live and survives a restart.
- Reduce Motion and Reduce Transparency are honoured.

## Loading, swaps and diffs (2026-10-13 17:22)
- A pending lookup never shows its negative answer ("not in a git repository", "no results"): show nothing or a
  quiet placeholder until the answer is known. Keep "loading" and "none" as different states in the model.
- Switching what a pane shows (a tab, a session) keeps the old content on screen until the new one has rendered,
  then swaps with a short transition; never a blank frame in between. One generic container, used by every host.
- The window keeps its size and place across restarts; verify with a restart, not by reading the code.
- Diffs: a whole added or removed block gets a left strip, not a background; inside a changed line, highlight only
  the changed words (and keep the strip). No full-row backgrounds that read as odd/even striping in tables.
  `+N` green and `−N` red wherever counts appear.
- Choosers with more than a few items (commits, versions) are popovers with details and search, built when opened;
  never a system menu that builds every item up front.
- Segmented tabs animate the selection pill to the new segment and show a hover fill on inactive ones
  (`GenMotion`, instant under Reduce Motion).
- A list of changes offers "reveal the open file" and shows `+/−` per file and folder where the counts are known.
- A control that sits inside a scrolling list (a pill, a "Latest" button) is not the reader's own input: it must not
  trip the list's "the reader is scrolling or clicking" guards. Test it with a real posted click, not a direct call.
- Dense rows carry no instant tooltip each; the row's own text says it, and `.help` covers a cut-off path.
- A list of changes shows a file moved outside git (a folder moved by hand) as ONE rename, "old → new", in every view
  that lists changes (the sidebar, the hub review, the status bar's "Moved from"), never as a deletion plus a new file.
- "Last update" is one newest-first list across tracked edits and untracked files. Split sections each sorted on their
  own hid every new note under a five-hour-old edit.
- A long list of changes or files (long enough to scroll) with more than one section lets the user fold each
  section: a chevron on the heading, the outline keys (Left on a file keys its heading, Left folds an open heading,
  Right opens a folded one, Return toggles), Expanded/Collapsed for VoiceOver, and the fold survives a restart.
- A panel that follows the open tab keeps its last useful content when the new tab has none (a file outside any
  repository), instead of replacing it with "not in a git repository".
- A list of hosted projects quietly leaves out what is not hosted (a clone of a local folder, no remote); an error
  banner is for a project that should work and does not.

## Dragged edges and resizable panels (any window, 2026-10-29)
- The content of the dragged panel follows the pointer on every step; nothing in it is laid out in steps or buckets
  of the width, so its far side never jumps or gets cut. Judge it by frame captures of the far edge during a real
  drag, not by a per-step median.
- Only the dragged panel changes per step. Its neighbours keep their layout and the panel draws over them; they
  reflow once, at release, and hold their final size through the release animation.
- A release costs one reflow: no hitch after the mouse-up. The host of the panel reads none of the drag's state and
  none of the saved length in its body (the swift skill's performance.md, "The release re-runs no host body").
- A heavy list (markdown rows, a transcript) behind a dragged edge is laid out once at its largest size and only its
  clip moves; it is never hidden from accessibility for the drag, which rebuilds its nodes at release.
- A dense list beside or inside a dragged panel carries buttons, tooltips and links only on the hovered or selected
  row; the rest draw the same labels. With an accessibility client every control is walked per changed node.
- A test drive proves it hit the edge by the app's own log line, never by the pointer's coordinates, and waits for
  the mode's loads before it measures (the swift skill's `scripts/resize/`).
- The dev monitor stays quiet through a normal drag; a watcher that fires on normal use gets ignored, so its rule
  names the defect's shape (a see-saw), not a rate.

## Any surface, native or web (2026-12-15)

The short form of principles 14 to 28 in [genesiscz.md](genesiscz.md). Each line was a screenshot from the maintainer
about the work web; each holds for a native window too.

- **A name before an id.** Every person, session, agent, project and item shows a name first, with what tells two of
  them apart. The id is behind a copy control. No two rows differ only by an id or a hash.
- **Words of the user.** No label is a word of the schema ("Text", "body", "ref", a raw kind or state). A label that
  names an origin says the origin of what, and a click goes there.
- **Edit where it shows.** Every value that can change has its control on it (a pen, a click on the cell, a picker
  on the chip). A picker lists what exists, is searchable, shows what tells the choices apart, and takes a new value.
- **A cut value has its whole behind a hover**, and an address or an id also behind a copy control.
- **A link lands on the thing**, or on the list filtered to it with the filter shown as a chip that clears it. No
  link opens a whole list and leaves the row to be found.
- **One filter bar per family of lists**: the same controls, words and address parameters on each.
- **A list has a way to all of it**: the count shown and the count that exists, search, filters, a sort, more rows.
  No silent cap, and no "and 12 more" that is not a control. Look-alike rows carry what tells them apart.
- **An empty state does the next step** with a control, and names no step that a door (the CLI, the MCP tools, a
  handoff, the form, the native window) cannot do. Where a value is missing, the rows that lack it are listed with
  the control to give it.
- **A start screen is not empty**: last opened, newly added, changed lately and earlier searches are there before
  they type.
- **A view names its lens** (which date, which field) in words, lets them switch it, and says what the other lens
  cannot do and where the rows with no value went.
- **A time reads whole**: day and clock time together, a long day name with the short date, the exact time behind a
  relative one. Every time a thing has can be a column, shown and sorted.
- **Late, soon and stale have a tone and a second cue** (a glyph or words), from one shared rule, with the limits as
  settings. No view has a late rule of its own.
- **Their text is set apart from the app's words**: a body, a comment and a proof sit in their own container and
  scale, so a heading of theirs is never read as a section of the view.
- **One component, a variant per host.** Each host (page, dialog, side panel, peek) was looked at, at its real
  widths, and scrolls to its own last line.
- **Room follows content**: a column of fixed labels is as wide as its longest label, values get the rest. A grip
  resizes the whole and the width is kept per host; an inner grip moves only the split. The shared grip, not a new
  one.
- **A thing shows its family** in its own detail: the path above, its children folded with their count, each a link.
  A count beside them counts the same set as the rows under them.
- **A category value is a label** with one look on every face, from one component; the look is set in one settings
  place reached from the label, and generated (stable, never the alarm hue) when unset.
- **The note of an action** (a proof, a reason) shows in the thing's story with who and when, is markdown, links
  what it names, and can be corrected. A missing note is said, not left blank.
- **Sections are blocks**: a section that could help on a second screen is a component with its own data, count,
  empty text and "all" link, in the registry, and a setting picks the blocks of a screen.
- **Adopted everywhere.** A new shared piece (a name, a label, a time cell, a block) is used by every face that
  draws that thing, in the same change. Search for the old drawing and count what is left.
- **Many copies cost nothing**: with five copies open, one saved setting leaves one listener of each kind in each
  copy and no CPU a second later. A hidden copy does only what its title shows.

## Web dashboards (2026-12-15)

For `src/*/ui` (the work web, the dev dashboard). [web.md](web.md) says how to walk one on a sandbox store;
`scripts/web-scan.ts` lists the candidates in code.

- **Real links.** Everything that opens something is an anchor with an address (the router's `Link`): Cmd-click and
  middle click open a new tab, and "Copy link address" gives the address. A `div` or a button that navigates on click
  is a defect.
- **The view's state is its address**: the view, the filter, the sort, the lens, the open item. A reload and a pasted
  address give the same screen, and Back closes what the last click opened.
- **New is in reach.** Every list of things a person makes has a way to make one in it, with the context filled in
  (the project, the parent, the column, the day).
- **Typed text survives.** A comment draft, a title in a dialog, an edit of a field is still there after Escape, a
  click outside, a close of the panel and a reload, or the app asks before it throws it away. Type, close, open
  again: every input, every close path.
- **A failed write keeps the view.** With the server away, an action keeps the screen and the typed text, says what
  failed, and offers Retry. It never replaces the item with one red line, and the connection mark is not green.
- **A disabled button says why** (a tooltip or a line), and a refused action names the rule that refused it.
- **The console is clean** on every route: no error, no warning from the app's own code, no failed request.
- **Widths**: 1440, 1024, 720 and the narrow side panel. Nothing they need is cut, the page has no sideways scroll,
  a toolbar that does not fit folds into a menu (a sideways scroll with no sign hides controls).
- **A switch of view shows rows at once** from what is already loaded, and the list does not jump when fresh data
  arrives.
- **Counts side by side count one set**: a lane header and the board's total, "5/29" and the rows, a heading and its
  progress bar. A number carries its unit ("3 h", "5 items", "12 changes").
- **Remembered places exist**: a recent, a pinned or a saved address that no longer leads anywhere is removed or
  marked, never a dead row.
- **A hidden tab** keeps the count in its title true within the paced interval and sends no other request.
- **Every setting of the change** has a control on the settings page, acts at once in every open tab, and survives
  a reload. Each look (theme) was opened once.
- **Tokens only**: no raw hue, no pixel font size, no text in capitals.

