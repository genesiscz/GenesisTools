# Performance techniques

Each entry: the symptom you will see, why it happens, the fix, and the measurement that proved it.
The techniques are general; the "Measured" lines name where they were proved (details of that codebase
are in [genesistools.md](genesistools.md)). Add a new entry at the end of its section, with a date.

## Contents
- Animation: continuous animations · first loads and bulk changes
- Views and layout: custom `Layout` · width into state · dense lists and accessibility
- Web views: creation off the click path · scroll anchoring
- Data behind the UI: scope to what was asked · resident caches keyed by file identity · append-only
  files · stream, do not slurp · allocation · serial servers · wall time vs CPU · polling

## Animation

### Continuous animations belong to the render server, not to SwiftUI
- **Symptom:** an idle window costs CPU. `sample` shows `NSDisplayCycleFlush` → `layoutIfNeeded` and
  `CA::Transaction::commit` many times a second, with almost no app frames above them.
- **Why:** `.animation(.linear.repeatForever)`, `withAnimation(...repeatForever)`, `phaseAnimator` and
  `TimelineView(.animation)` are evaluated by SwiftUI in your process: every display frame re-runs the
  animatable attributes and lays the hosting view out. A 9 pt spinner keeps a whole window busy.
- **Fix:** an `NSViewRepresentable` that owns a layer and adds a `CABasicAnimation`
  (`repeatCount = .infinity`, `isRemovedOnCompletion = false`). Re-add it in `viewDidMoveToWindow`
  (a layer drops its animations when its view leaves a window). Drive on/off with a plain flag.
  Staggered effects: one `CAAnimationGroup` per dot with `beginTime = now + index × stagger` and
  `fillMode = .backwards`.
- **Measured:** A/B, one spinner in a small window, 15 s: 0.73 s CPU → 0.00 s. Three pulsing dots:
  0.74 s → 0.00 s. A widget app: 24.3% → 2.1% CPU (2026-10-08).

### Do not animate a first load or a bulk change
- `withAnimation(.spring)` around assigning a whole list builds an animated insertion (transition plus
  layout) for every row at once. Animate only a handful of changed rows in a list already on screen;
  a first load or a mostly-changed list appears without animation.
- **Measured:** a non-lazy list of PR threads, 1.4 s main-thread stall per open → no stall.

### A starting state belongs to the first body, not to `onChange(initial:)`
- **Symptom:** a view switch holds the main thread for about 100 ms more than its visible rows cost, and a section
  that should start folded is drawn open for one frame and then closes. The time does not grow with the window, does
  not change with plain-text rows, and goes to 0 with every animation off.
- **Why:** `onChange(of:initial: true)`, `onAppear` and `.task` run after the first body. A fold set there leaves one
  frame with the whole section: SwiftUI builds and lays out every row, and the fold that follows runs the removal
  transition (with its fade) over all of them.
- **Fix:** let the body compute the starting value. Keep the reader's choice in `@State` with the key it was set for
  (the project), return the starting value from a computed property while the key does not match, and write the
  reader's choice with the current key through a `Binding`. A reset sets the starting value for the new key.
- **Measured:** the hub's Work mode, a project with 60 handoffs, main-thread CPU in the 0.6 s after a switch, p50 of
  20 rounds: cold 215.6 ms → 86.4 ms, warm 201.1 ms → 65.6 ms (58eadc3d8e, `WORK_MODE_BENCH=1 bun run app:test --
  --filter HubWorkModeBench`, 2026-12-10). The regression test `testALongHandoffsSectionIsFoldedInTheFirstFrame`
  counts the rows built in the first frame.

## Views and layout

### A custom `Layout` must not measure what it already knows
- `subview.sizeThatFits(ProposedViewSize(width: nil, …))` sizes the whole subtree at its ideal width,
  and `place` with another proposal sizes it again. A fixed-width child is placed at its constant.

### Width read into state: whole points and a loop detector
- `onGeometryChange` writing a `CGFloat` into `@State` can feed back (wrap → height → scroller → width).
  Round to whole points, and count writes per second per label: past ~30/s at a constant window size,
  log it as a layout loop. A burst during a window-resize animation is expected.

### Dense lists and accessibility clients
- Any accessibility client (dictation, automation tools, an AI computer-use agent) makes SwiftUI walk
  every focusable responder per changed accessibility node: cost ∝ rows × controls per row × rows.
  Rows take values, not observable models; buttons, tooltips and hover sensors exist only on the
  hovered row. Measure clicks with an accessibility client attached; without one the numbers lie
  (2-18× lower).
- **The check lives in the components, not in the callers (2026-10-29 21:32).** A row sets its liveness once:
  `.liveRow(selected: selected || replying || expanded)` on its outer view (GenesisKitBase `Style/LiveRow.swift`:
  an `EnvironmentValues.rowLive`, the modifier tracks the pointer itself). `rowButton`, `IconButton`,
  `instantTooltip` (so every badge), `PathLabel`, `MenuButton`, `LiveButton`, the hub's `ExternalLink`, `CIBadge`,
  `PRStateIcon` and `PRReadinessBadge` read it and draw the same label with no responder in a resting row
  (`restingButton` keeps them pressable for VoiceOver and `tools control`). A row never writes `live ? x : nil`, an
  `interactive:` argument or an `if live { Button } else { Image }` of its own; a raw `Button` or `Toggle` is a
  `LiveButton`. Measured before the mechanism, with per-call gating of the same controls: the PRs sidebar drag
  stalls of 0.4 to 2.5 s gone, step p95 540 → 54 ms (40 rows × button + tooltip + link). The first version put a
  `live` parameter on every component and a `hovering` state in every row: five agents wrote the same twenty lines
  in fifteen rows, and Martin asked for the check inside the component (2026-10-29 21:30).
- Rules of the environment: it applies to what is INSIDE the modifier, so the row's own body still reads the
  parent's value (a piece of layout that differs by liveness is a small child view with
  `@Environment(\.rowLive)`); `.liveRow` goes outside the row's `rowButton` and tooltips; a control that must stay
  live in a resting row gets `.rowLive(true)`; a resting `IconButton` keeps the button's footprint (glyph + 3 pt),
  so nothing moves on hover; the hover fill appears on the next pointer move after the row turns live.
- A resting row must act on its first click without a preceding hover. A stationary pointer left inbox rows unresponsive (dafe8e779f). Give the resting label the same `.onTapGesture` action and test one click without a mouse move in a first-mouse-capable hosted window.
- A plain `VStack` is right for tens of rows when exact heights matter (anchoring that survives a width
  change); a lazy stack estimates rows above the viewport and moves the visible ones as it measures.
- Build hundreds of heavy cards near the viewport. Building 116 cards at once stalled for 4.8 seconds (e58266530d), while batching all 219 still took 12 seconds with accessibility active (5df16d2a22). Build one screen beyond the viewport, append as needed for scrolling or find, count the full list in headers, and exclude folded cards from the budget (cf64283f37, 9e9d8a7888). Bench with accessibility enabled and a large folded group.
- What Apple documents behind these rules, and what stays our observation: [sources.md](sources.md) "How SwiftUI decides to re-run a body".

### Defer large recipient menus until the user opens them

- **Symptom:** a pane hangs before its opening animation starts, despite low idle CPU.
- **Why:** a SwiftUI menu Picker materializes AppKit menu items and their accessibility state while
  the containing pane is built. Sampling found `AppKitMenuCore.Child.value` and
  `AppKitPopUpAdaptor.updateMenu` on the main thread.
- **Fix:** keep the closed control cheap; construct a searchable chooser only on request. Reuse the
  shared agent-tree projection and roster rows, bound the first batch, and preserve exact child-agent
  identity. Keep the enclosing panel open while the chooser is presented.
- **Measured, 2026-10-08:** an actual hosted view with 800 recipients constructed native menus of
  1 and 801 items before the fix, versus only the unrelated 1-item menu afterward. The planted old
  implementation failed that regression. A synchronized old live opening delayed its first callback
  by 899 ms; three new openings measured 94.3 / 37.9 / 57.2 ms to first callback and 414.5 / 412.3 /
  411.4 ms total transition time. These are callback timings, not compositor frames or proof that
  search, selection and dismissal all work; verify those interactions separately.

### `@Observable` instead of `ObservableObject` for a window-wide model (2026-10-29 21:32)
- **Symptom:** every view that observes the hub model re-renders on every publish: 4 to 6 body runs per mode
  switch for the root, the mode rail and the session list; PR thread rows (each `@ObservedObject var store`) ran
  54 times for a 5-thread PR (`RenderProbe.hit` counts on the `slow-main` lines).
- **Why:** `@Published` publishes `objectWillChange` on every set, equal value included, and `@ObservedObject`
  re-renders on any publish, whatever the body reads. One mode switch sets 3 to 5 properties.
- **Fix:** `@Observable final class HubModel` (36 `@Published` dropped; the `$selectedID`-style publishers of the
  sub-models stay Combine for now): a body re-runs only when a property it read changes. `@ObservedObject var model`
  becomes `var model`, `@Bindable` where a `$binding` is taken, `withObservationTracking` for a recorder that
  watched the publishers (gotchas.md "Observation migration"). Rows that observed a store take values from the
  parent (one read per row) and are `Equatable` with `.equatable()`.
- **Measured (probe sweep, same Mac, load 11 to 20):** `hub.root.body` 3 to 5 → 1 per switch; mode.prs 394 →
  381 ms, mode.inbox 207 → 178, mode.timeline 243 → 188, mode.agents 234 → 193, mode.worktrees 292 → 253.
  `RenderProbe.watch` (which counted `objectWillChange`) has nothing to count on an `@Observable` model; the
  `bodies[…]` list on every busy line is the replacement.

### A dragged panel: one value per step, one leaf reads it (2026-10-29 19:41)
- **Symptom:** a sidebar drag costs 30 to 60 ms per step with an accessibility client; a drag of a list edge costs
  50 ms; the web view beside the panel goes blank while it resizes.
- **Why:** the host's body read the live width, so every step rebuilt the panel's content (closures and fresh
  `@State` objects never compare equal), re-ran the handle's gesture and accessibility modifiers, re-resolved every
  row's text for the accessibility client, and moved the neighbours, which laid out the whole window per step.
- **Fix:** the overlap model (GenesisKit `GenResize.swift`): only the dragged panel changes per step, drawn over its
  neighbour on an opaque backing; the neighbours keep their slot; one reflow at release. A step changes one value
  (`GenResizeDrag.live`, `@Observable`) and only `GenResizeReveal` reads it; the host builds content, handle and
  overlays once. A list of heavy rows is laid out once at its tallest and only the clip moves
  (`layout: { _ in tallest }`); a panel the reader wants to see more of reflows with the edge (`layout: { $0 }`).
- **Measured (HubBench, AX client, busy ms per step p50 / p90):** PRs sidebar 59.6 / 75.5 → 30.5 / 44.9, PR overview
  41.7 / 52.3 → 14.7 / 26.4, Sessions sidebar 30 / 34 → 16.7 / 24, Worktrees sidebar 37 / 43 → 17.7 / 21, PRs window
  sweep: a layout loop at 100% CPU (widths 302 to 308, exit 70) → 25 / 70. Real pointer, step gap p50 / p95 ms:
  Worktrees sidebar 20 / 25, Sessions 17 / 23, PR overview 15 / 29, PR threads list 31 / 34 → 10 / 17, Files 16 / 22.

### Do not quantize what a dragged edge shows
- Laying the content out in 12 pt buckets of the live width made p50 fall from 53 to 10 ms per step and left p90 at
  45: the saved steps were the ones that did nothing, and the far side jumped on every bucket change. A metric that
  can skip work lies in its median; report p90 and max with it, and look at frames of the edge.

### The release re-runs no host body either
- **Symptom:** a 105 to 334 ms hitch right after the mouse-up of a smooth drag.
- **Why:** the host's body read the saved width and the drag's `releasing` and `willCollapse`, so the release re-ran
  it up to three times, each re-rendering the whole panel content; an unused `@Environment` read of a per-drag flag
  did the same to the neighbour lists.
- **Fix:** the rest length lives in the drag object (`GenResizeDrag.rest`, read by the reveal), the z order and the
  collapse hint are leaf modifiers (`genResizeRaised`, `genResizeCollapseHint`), the handle picks its own collapse
  tint, and the neighbour holds its final size through the release animation, aligned away from the panel
  (`PaneHold` on `HubLiveResize.release`), so nothing reflows per frame. Remove every `@Environment` read a view does
  not use: it is a dependency all the same.
- **Measured (release main busy, real pointer):** Worktrees sidebar 275 → 35 ms, Files 266 → 48, Sessions 329 → 137,
  PR overview 112 → 85. The PR threads list stays at 300 to 420 ms: `sample` puts it in `NSHostingView.layout`
  (AttributeGraph updates and layout, no app frames), still open.

### A layout loop see-saws; a drag runs one way
- `LayoutLoopWatch` counted width writes per second and so named every sidebar drag a loop once the content reflowed
  per step (31 writes in a second, 374, 376, 377 …). A loop reverses direction on nearly every write (302, 308, 302);
  a drag there and back reverses at most a few times. The watch now needs 8 reversals in the window too
  (`LayoutLoopWatch.isLoop`, GenesisKitBase `PerfSpans.swift`). A view that only asks "is there room" writes a flag,
  not the width (`measuredWidth(_:narrowerThan:_:)`), so it re-renders at the crossing, not per point.

### Accessibility walks during a drag of a dense list (2026-10-29)
- **Symptom:** the PRs sidebar drag stalled 0.4 to 2.5 s while the Worktrees and Sessions sidebars did not.
- **Why:** the hang sample put 22 to 38% in `AccessibilityNode.updateFocusResponder` → `MultiViewResponder.visit`:
  each walk visits every responder of the window (100 to 300 ms with 40 PR rows, the threads list and the file
  sidebar on screen), a step that re-wraps titles invalidates nodes and triggers several, and every row carried a
  button, a tooltip, a CI link and badge tooltips at rest; the list also re-rendered on every publish of the models
  it observed.
- **Fix:** the dense-list rule above, applied: `PRRow` takes values (`Equatable`, `.equatable()`) and is live only
  while hovered or selected (`LiveButton`, `liveTooltip`, `restingButton` keeps it a button to VoiceOver).
- **Measured (real pointer, 45 s after the mode switch):** step gap p50 50 → 41 ms, p95 334 to 540 → 54, max 593
  to 717 → 58, release 459 to 608 → 90 ms, no stall. The Agents sidebar, whose rows were not touched then, cost
  119 ms per step; its rows got the same value-row change in bc9300fe09 (`.liveRow` in `HubAgents.swift` and
  `HubAgentProcs.swift`) and were not measured again.

### A control an agent drives owns its press in AppKit (2026-10-29)
- A window-addressed drag (`tools control act --action drag --background`: mouse events posted to the process, the
  pointer left alone) started a SwiftUI `DragGesture` only sometimes; an `NSView`'s `mouseDown`, `mouseDragged` and
  `mouseUp` take it every time. `GenResizeHandle`'s hit area is `GenResizeDragSurface` (`acceptsFirstMouse`,
  `mouseDownCanMoveWindow` false), which reports translations along its axis; the real pointer takes the same path.
  Verified by the hub's own `hub.resize` line: 60 posted steps, p50 27 ms per step, release 185 ms.

## Web views

### Never create a `WKWebView` on a click
- Creation starts a web content process synchronously on the main thread: 140 ms median, 371 ms p90,
  1.2 s max (130 creations in one day). Keep one **fresh** spare, made a moment after the last one was
  taken, and hand it out on the click. Never hand a used page to another document: pages keep state.
  A spare may become ready before anyone listens, so consumers must not depend on the ready event;
  queue content until the page says it is ready.
- **Measured:** session switches 100-240 ms of renderer creation → 0.0 ms.
- Every web content process is notified on a display change (`screenPropertiesChanged`, a synchronous
  wait on the main thread); keep the number of live web views small.

### Scroll inside a web view
- WebKit has no CSS scroll anchoring (`overflow-anchor` is ignored). A virtualizer that re-places items
  mid-scroll moves the content: anchor by hand (same element, same file moved by more than a few px →
  correct `scrollTop` by the delta). A refresh that arrives mid-scroll waits for the scroll to end.

## Data behind the UI

### Scope the computation to what was asked
- A per-row request ("what did this tool call change?") must not recompute the whole document. Compute
  only the part the request names, and still read what can feed it (a script written earlier and run
  now). Prove parity on real data (hundreds of cases, 0 differences) and plant a regression to prove
  the parity check catches. **Measured:** 2.5 s → 1.4 s CPU per new row on a 218 MB transcript.

### Index the bounded active slice before loading large bodies

- **Symptom:** requesting the latest 100 inbox records scans and sorts historical rows containing
  large answer bodies, delaying a native update even though only a small result is needed.
- **Fix:** use an index matching the active-row predicate and descending timestamp. In SQLite the
  measured case uses `ON entries(ts DESC) WHERE superseded_by IS NULL`. Inspect the production
  query's plan; a final bounded sort may remain without bringing back the historical full scan.
- **Measured, 2026-10-08:** three alternating pairs on fresh copies of one frozen database, 20 reads
  per arm, used median 488 ms CPU without the index and 6 ms with it (98.77% less). All six output
  hashes matched. Index creation took 0.353–0.380 ms on this fixture. A subsequent native inbox
  receipt applied in 198.279 ms; that single receipt is not a general 500 ms guarantee.
- Keep benchmarks isolated from the live database. Retain ordering and superseded-row exclusion
  tests, and show that removing the index fails the query-plan regression.

### A resident process remembers what did not change
- A path-only refresh must not rewrite a full review snapshot. The hub dirtied 2.1 GB in 4.5 hours across this and other unchanged writes (f275ef7e32). Save a full snapshot only after a full load, and check bytes written by an identical second poll.
- Key caches by **file identity**: inode + size + exact mtime (a float; a value rebuilt from an ISO
  string loses sub-millisecond precision and never matches), plus any side file it reads.
- Recompute only clock-dependent fields (running/stopped from "now") on a hit.
- Bound every cache (LRU: delete + set on hit, drop the oldest past a limit).
- **Measured:** an agents tree refresh 430 → 42 ms wall, 630 → 57 ms CPU; output identical.

### Append-only files: resume, never re-read
- A transcript or event log only grows. Keep what was computed up to a safe offset and process only the
  new bytes:
  - **Scans:** keep matches up to `size − window` (every match before it is whole); scan the short
    unfinished tail into a copy on each call and never keep it.
  - **Parsed records:** keep records of complete lines; parse an unfinished last line fresh each time.
  - **Guard:** start over on another inode, a shorter file, or changed bytes at the file's start or just
    before the kept offset (cheap protection against in-place rewrites; true mid-file edits are out of
    contract and documented as such).
  - Hold the state only for files large enough to matter, and only a few at a time (memory).
- **Measured:** a live 163 MB rollout, 175 ms → 28 ms per write; envelopes identical on 16 appends.

### Stream, do not slurp
- `readFileSync(path, "utf8")` of a 218 MB file became a 640 MB string (UTF-16 as soon as one character
  is not ASCII) before a line was looked at; reading 192 side files the same way, all at once, doubled
  it. Read lines in chunks, cut at newline **bytes** (a multi-byte character is never split), and read
  side files lazily (a generator per file). **Measured:** peak memory 2.6 GB → 1.2 GB, output
  byte-identical, same time. Memory pressure stalls the whole machine, not just your process.

### Directory walks: stat first, read only what changed
- A directory's mtime changes when an entry is added, removed or renamed. A resident process keeps each
  directory's sorted entries with its mtime and inode, `stat`s every directory on the next walk and reads
  only the changed ones. `stat` before `readdir`, so a change between them shows up as a newer mtime on
  the next walk. Measured: 3,942 directories, `readdir` 74 ms vs `stat` 6 ms; a repeat walk of 30k
  session files 259 → 74 ms CPU. Prove it with a test that adds, renames and removes between walks in
  one process, and a planted break (cache ignores mtime) that fails it.

### Do not allocate for the worst case on every call
- A zeroed 4 MB buffer per scan for files that needed a few hundred new bytes was the top self-time
  entry of a refresh. Size buffers to what is left to read; `allocUnsafe` when every used byte is read
  first.

### Serial servers turn one slow door into many slow calls
- A single-threaded server answers calls one after another: a 350 ms call took 1.28 s on average while
  waiting behind a 1.3 s one. Fix the slowest door first, then re-rank by total time.
- A process per call pays runtime startup and module loading (~240 ms CPU for Bun with many imports).
  Frequent calls belong in the resident server; its answer must be byte-identical to the CLI's
  (move the JSON-building code into the library first, compare outputs on real data).
- A shape the server does not accept silently falls back to a process: one unhandled flag that the
  caller always sends (`--provider`) sent every live-tail call to a process.

### Wall-time timers lie under concurrency and load
- `measureAsync` around one task inside a `Promise.all` measures wall time including the other tasks'
  turns. A walk read 3.4 s in a busy process and costs 107 ms alone. Rank by CPU (`process.cpuUsage()`
  deltas, a `--cpu-prof` run, `sample`), and note the machine's load average next to any number.

### System-wide observers do the least possible per event
- An observer of `NSWorkspace.didActivateApplicationNotification` runs on every app switch of the whole
  machine, in every process of your app that installed it. A `CGWindowListCopyWindowInfo` there (a
  WindowServer round trip building a dictionary per window) showed up in an idle app's samples. Gate the
  expensive part on whether this process can need the result now (here: only a process a link can
  reach needs the window stacking), and keep the check itself to a syscall or two.

### Polling watchers
- A safety refresh every 5 s that runs a full snapshot (~1 s CPU) averages ~20% of one core. Refresh on
  the event; keep the safety interval long and the safety check cheap.
- Gate every poll on whether anyone can see the window: `NSWindow.occlusionState` (one notification covers
  covered, minimized, hidden and another Space). Hidden, start no process; keep a kernel-pushed watcher and
  queue what it reports; shown, drain the queue once and re-ask only past the safety interval. A loop calls
  `await untilVisible()` before each round. **Measured (2026-10-10):** a hub left in its Agents mode ran
  `tools hub agents --json` ~60×/hour all night (714 runs, 56.5 s of main-thread renders in one day).
  A scripted off-screen run reads as covered (alpha 0): never gate it.

### A view that takes closures re-renders with its parent
- SwiftUI cannot compare closures, so a pane built with callbacks (`onShowChange: { … }`) runs its body on
  every update of the view around it, and everything below it diffs again. Wrap a heavy pane in an
  `Equatable` view that compares the values it shows (not the callbacks) and apply `.equatable()`. Pass a
  model a view only hands on as a plain `let`, not `@ObservedObject`: observing it re-runs the view on every
  publish of that model, including flags no view reads (a `loading` flipped twice per refresh).
- **Measured (2026-10-10, `GENESIS_RENDER_PROBE=1` + HubBench `agents`):** each Agents list refresh re-ran the
  open lead's whole transcript list (`list.body`); after, only the changed row and the cheap screen around it.

## Thumbnails (media stream, 2026-10-10)
Key the cache by file identity (`stat`: inode, size, mtime), bucket pixel sizes to powers of two of the screen scale, and decode off the main thread with `kCGImageSourceShouldCacheImmediately`, so the first draw never decodes on the main thread. Measured: a 5K screenshot 50–65 ms (was 114–130 ms), a cache hit ~25 µs.


## From the widget motion stream (2026-10-10, 417458101)
"a computed property that filters or searches ~1000 elements, read in a layout pass, is paid once per panel per frame; store it when its inputs change". The measured share here was 25% of busy main-thread time.

## From the GenesisKit markdown viewer (2026-10-13 17:22)

### Thousands of rows: fold, page, then lazy
- A git panel listed every untracked file of a notes vault (3,416 rows) and hung the key window (see gotchas.md).
  Fold untracked files under the shallowest folder that holds no other change (as `git status` does without
  `-uall`), show 100 rows per list with "Show more", and put the rows in a `LazyVStack`. **Measured:** first layout
  of the panel on the real 3,416-entry repository 0.039–0.053 s in a hosted window.

### Precompute sort keys; never derive lists in a body
- A comparator that recomputed a group's newest modification date on every comparison cost O(n log n × group size)
  (one folder held 2,786 files), and the panel's body re-ran it 5 times per tab switch because its parent
  re-rendered. Compute derived lists once per change of their inputs (status generation, dates, order, filter) in a
  model, with keys computed once per element, and let the body read the result.

### Count publishes as well as bodies
- `RenderProbe.watch(model, "name")` (GenesisKit `Perf/RenderProbeWatch.swift`) counts every `objectWillChange` as
  `publish.name`, next to the `RenderProbe.hit` body counts, so a summary says which model fired and which bodies
  ran because of it. **Measured (baseline, 2026-10-13):** one tab switch in the markdown viewer published the
  documents model 10 times and ran the git repository panel 5 times, the git sidebar 5, the status bar 4, each tab
  twice; 70–90 ms synchronous, 140–380 ms main-thread busy (`MainBusy.Meter`), load average 23, hosted window
  without an accessibility client. Recipe: the bench in genesistools.md.

### A fresh web view per tab is a blank frame per tab
- A pane keyed by `.id(document.id)` that owns a `WKWebView` creates the web view and loads the whole template
  (markdown-it, highlight.js, mermaid) on every tab switch and every Source → Split: creation on the main thread, then
  a blank page until the first render. Keep a warm spare and keep the old content on screen until the new page
  confirms its render (see "Never create a WKWebView on a click").

### Page overlays: one column, union rectangles, a resize observer
- Change bars drawn as `::before` on each marked block land inside a list's indent (over the item numbers) and do not
  appear at all on table rows (a `tr` cannot hold a positioned pseudo-element). Draw them in one absolutely
  positioned layer inside the reading column: one bar per change spanning the union of its blocks' rectangles, all at
  one x, re-placed by a `ResizeObserver` on the article. For row-precise marks give markdown-it's `tr_open` a source
  line like the other block tokens.

## Second pass on the markdown viewer (2026-10-13 18:18)

### Sample from inside the bench
- `sample <pid>` from the shell missed the bench: the test prints its lines only at exit, so a shell loop that waits
  for the first line samples nothing. Start `/usr/bin/sample <getpid()> 8 -file <out>` with `Process` inside the bench
  (the markdown bench had a `BENCH_SAMPLE=<path>` switch for it, since removed; add the call while you measure), then rank the main thread's own frames. It named the costs at once:
  `MarkdownWebView.makeNSView` 182 of 466 samples (39%, the web view per tab), `GitRepoPanel.body` 55 (the fold and
  sorts in the body), `GitFileStateModel.state.setter` 67 (a publish that re-ran the panel).

### Results of the fixes (tab-switch bench, same notes, load average 17 to 25)
- Warm spare page (`MarkdownWebSpare`): synchronous part of a switch 30–98 ms, was 56–109 ms.
- Repository panel lists derived off the main thread (`GitRepoPanelLists`) and the group sort keyed once.
- `select` publishes 3 times, was 10.
- Keeping the old page until the new one renders (`GenRenderSwap`) doubles `md.pane` bodies during the swap (two panes
  observe the model for up to 0.6 s) and raised main-thread busy per switch to 267–324 ms; the longest pass stayed
  55–97 ms and no frame is blank. A pane that must not re-render while it leaves needs its own model.

### Keep the old content until the new one has rendered
- `GenRenderSwap(value:id:timeout:)` (GenesisKit `Controls/GenRenderSwap.swift`): the old content stays on top while
  the new one builds underneath, then fades out in 0.14 s (at once under Reduce Motion). The content signals with the
  `ready` it is handed, or through `@Environment(\.genRenderReady)` deeper down: the markdown page after its render
  call returns, the transcript after its first layout. A content with nothing to wait for calls `ready` on appear; the
  timeout (0.6 s) covers one that never signals. The leaving copy must give up shared things (sheets, find panels,
  the window's web proxy): the viewer passes `leaving` to its pane.

## From the GenesisKit markdown viewer's file tree (2026-10-15 19:15)

Release check app, a 600-row tree, 360 wheel events through the window, CPU per event, two interleaved rounds each.

### A SwiftUI `LazyVStack` of rows costs about 12 to 17 ms per scroll event

- Every scroll frame re-laid out the visible rows, hashed and compared their ids, and walked every row's responders
  for accessibility focus. With 100 tabs open, each publish re-ran the tree and increased the cost.
- **Fix: an `NSTableView` whose cells host the SwiftUI row** (`MarkdownTreeTable`). Scrolling only moves the clip
  view; a row's SwiftUI view is built when its cell comes into view or its value changes. 16.7 / 17.1 → 5.7 / 5.6 ms
  (debug), 15.7 / 16.1 → 5.2 / 5.8 ms (release).
- Folder open/close: diff the old and new row keys and `insertRows`/`removeRows` with `.slideDown`/`.slideUp`
  (`MarkdownTreeTable.animate`); reload only when Reduce Motion is on or the change is large.
- Row ids that are long paths: hash once (`FileTreeRowKey`), never re-hash a `String` per comparison.

### A hosted cell's safe area lays out the whole window

- Each cell's `NSHostingView` re-evaluated its safe area on scroll, and the invalidation climbed to the table's own
  SwiftUI host, so every frame laid out the window root. `host.safeAreaRegions = []` in the cell: 5.2 / 5.8 → 4.4 /
  5.1 ms. Found by breaking on `-[NSView setNeedsLayout:]` for the root view in a scratch app (never on Martin's apps).

### A scrolling AppKit view inside any SwiftUI host makes that host lay out every frame

- Moving the table into its own `NSHostingView` gave nothing (that host laid out every frame instead). Laying the
  table's scroll view over the window's SwiftUI root, as a sibling of the root (`MarkdownWindowContentView` +
  `MarkdownOverlaySlot`), stopped the root's layout (500–570 → 98 samples) but saved only 13% (5.5 / 5.1 → 4.8 / 4.2
  ms): the rest is SwiftUI building rows as they scroll in. A table of AppKit rows measured 2.0 ms beside the root.
- Cost of the overlay: the window's content view is AppKit's, so focus and right-clicks behave differently (see
  gotchas.md). Do it only when the measured gain is worth it.

### Measure scroll cost on a visible window

- A window behind the desktop or at alpha 0 is not drawn, so its scroll cost reads near zero. Use a visible window on
  a second display (or a quiet moment), interleave the before and after builds, and report each round.
- Debug builds cost about 25% more than release here. Install a release build before judging lag (Genesis: `bun run start` in `GenesisPlayground/Genesis/apps/Genesis`;
  GenesisTools.app: `bun run app`).

### Divider drags: log, do not guess

- A resize that "is not 1:1" was not reproducible. The divider now logs one line per drag to the unified log
  (subsystem `genesiskit`): moves, pointer and divider travel, the largest gap, the overlay's drift from its slot.
  A drag that stops at the sidebar's maximum width (560 pt) looks like lag; check the clamp first.

### The installed app is the measurement that counts (2026-10-15 20:10)

- The same scripted scroll cost 4.2 to 4.8 ms per event in the check app and 8.1 ms in Martin's installed viewer
  (1720 × 1255 window, about 30 tabs, git marks, a large vault): at the 8.3 ms of one 120 Hz frame. A check app
  proves direction, not the user's number. Measure both: `ps -o cputime` of the app's pid around
  `tools control scroll --app <pid> --coords X,Y --direction down --pixels 3000 --time 1.5 --repeat 4 --alternate`.
- To find where the extra went, `/usr/bin/sample <pid> 5` during that scroll (read-only, safe on a user's app) and
  split `NSHostingView.layout` by its ancestors: 90 of 136 samples were inside the table's row cells, 15 in the window
  root. The rows' own SwiftUI hosting was the cost, not the git marks, the tab bar or tooltips.

### Price a SwiftUI row before you rewrite it in AppKit (2026-10-15 21:30)

Release check app, 600-row tree in an `NSTableView` whose cells host the row in an `NSHostingView`, 360 scripted wheel
events, ms of CPU per event, two interleaved rounds each:

| Cell | ms per event |
|---|---|
| Full SwiftUI row (Button, HStack, icons, git marks, `.contextMenu`, double-click gesture, hover style, hover preview) | 3.8–4.8 |
| The same row without `.contextMenu` / without the double-click gesture / without the hover style / without the hover preview | about 0.2–0.7 less each |
| The same row with all four off | 3.3 |
| A hosted SwiftUI `Text` only | 2.4–2.5 |
| A plain AppKit label (`NSTextField`) | 1.8–1.9 |

- Hosting itself is cheap: a hosted `Text` costs only about 0.6 ms more than an AppKit label. The cost is what the
  row carries. Per-row gestures, menus and hover styles each add a few tenths of a millisecond per scroll event.
- Body runs were not the problem: `RenderProbe` counted 519 row bodies for the whole scroll, one per row that came
  into view. `.equatable()` was already in place; removing an `AnyView` root changed nothing measurable.
- So the order is: count bodies (`RenderProbe` or `Self._printChanges()` in debug), then price each modifier by
  switching it off, then move per-row interaction to the container (one `menu(for:)`, one `doubleAction`, one tracking
  area), and only then consider AppKit cells.
- Research behind it (2026-10-15, three reports in the notes vault, Dev/Swift/Performance): Apple's WWDC22 10075
  documents one `NSHostingView` per cell with `rootView` updated on reuse; WWDC26 321 lists four lazy-stack rules
  (filter before the stack, keep unrelated environment reads out of row bodies, keep the row structure constant,
  avoid height changes after appear); a Stack Overflow answer (72070486) explains that a table asking each row for its
  height re-runs row bodies, so give rows a fixed height. Public case studies (kean.blog, troz.net) moved big lists to
  AppKit tables but published no per-row numbers.
## Third pass on the markdown viewer: the file tree "laggy" (2026-10-14 16:35)

Bench: `MarkdownTreeLagBenchTests` (genesistools.md), 24 tabs, the vault folder of the report, a hosted 1900×1150
window, load average 15 to 25. Stall reports from the real app showed 509 to 1268 ms on the main thread, all layout.

### A window root's hosting view must not size itself
- An `NSHostingView` with the default `sizingOptions` derives the window's min, max and intrinsic size from SwiftUI.
  On every update it sizes the WHOLE tree again (`NSHostingView.invalidateSizeConstraintsIfNecessary` →
  `minSize()` → `ViewGraph.sizeThatFits`): 1258 of 2133 layout samples for an update that changed one string. Set
  `sizingOptions = []` on a window's content and give the window an explicit `minSize` (the hub found the same in
  2026-09, `HubGlass`). **Measured:** 20 unrelated publishes 1104 to 1187 ms busy → 232 ms; the longest pass of a tab
  switch 621 to 827 ms → 112 to 156 ms.
- A frame-owned panel already did this; a plain `window.contentView = NSHostingView(rootView:)` is the trap. Build the
  content through one factory so tests host the same view the window does (`contentView(model:)`).
- The sizing it drops is real: the content held the window at 603 pt, 743 with three sidebars open. Measure that
  minimum per state with the standard sizing once, state it as a formula (`MarkdownWindowMinimum`), set
  `contentMinSize` when its inputs change and grow a narrower window, and test the formula against the measurement.

### A row list inside a view that observes a big model
- A tree view that observes a 30-property model walks its `ForEach` on every publish. `.equatable()` on each row skips
  the row's body, but the list still builds every visible row value. Move the list into an `Equatable` child that
  takes values (rows, selection, style, pulse, git marks) and compare those. **Measured (60 publishes):** 1214 ms →
  654 to 816 ms busy.
- Tabs the same: each tab observed the model, so one publish ran all 24 tab bodies (480 for 20 publishes). A tab now
  gets `active`, `preview` and its fill as values and observes only its document: 0 tab bodies for an unrelated
  publish, and only the changed tabs on a selection.

### Derived git marks off the main thread
- The file tree's marks (`GitTreeDecorationsModel.update`) were built from the whole repository status on the main
  thread, twice per refresh, plus two dictionary comparisons: 24% of the main thread in the tab-switch bench on a vault
  with 1,825 status entries, at every start, git change and move of the tree's root. Build and compare them on a
  utility queue and publish the result with a ticket. The folder walks also asked `String.count` per level of every
  entry; cutting at the last "/" in UTF-8 made one call 2.6 to 8.5 times faster (117 → 31 ms, debug), parity equal
  on three roots of the real vault.

### Count row construction, not only bodies
- A body probe (`tree.row`) cannot see a list that rebuilds its rows and then skips every body. A probe in the row's
  `init` (`tree.rowItem`) counts it, and it exists in the old code too, so a regression test can fail on the old
  version (`MarkdownWindowPublishCostTests`: 9 rows built and 9 tab bodies for 3 publishes before, 0 after).

## Fourth pass on the markdown viewer: bridged paths, N² tabs, web views on the click (2026-10-15 06:32)

Evidence: 38 stalls over 500 ms in one night (`~/.genesis/logs/hangs/stack-md-*.txt`). Each holds ONE sample taken as
the stall ended, so it names the pass (layout, a web view init, `setFrame`) and not its cause. The causes came from
the bench (`MarkdownTreeLagBenchTests`, now with `MARKDOWN_TREE_BENCH_TABS`, `MARKDOWN_TREE_BENCH_WRAP` and a
select-phase mark file for `sample`).

### Bridged strings in a model
- `URL.path`, `lastPathComponent` and Foundation listings return NSString-backed Strings when the path holds a
  non-ASCII letter ("Č"). `==`, hashing and searching walk them through CoreFoundation a character at a time
  (`_CFStringCheckAndGetCharacterAtIndex`, `_foreignIndex` in the stalls). Make a path native once where it enters a
  model (`String.nativeUTF8`, `makeContiguousUTF8()`). 636 vault paths: find one 0.42 → 0.02 ms, Set 1.42 → 0.36 ms.
- A computed `id { url.path }` builds that bridged string on every read; store it in `init`.
- `model.selected` (a search by id) asked once per tab made a tab bar pass N². Read it once per body.
- **Measured** (100 tabs, Wrap Tabs, debug, two interleaved rounds): 20 unrelated publishes 869 / 859 → 350 / 285 ms
  busy; 10 tab switches 1788 / 2420 → 1500 / 1259 ms.

### A web view per click
- The spare page is consumed by the first new pane and refilled 1.5 s later, so a burst of opened tabs built one
  `WKWebView` per pane on the main thread (580 to 1799 ms each). A page leaving the window now becomes the spare
  (`MarkdownWebSpare.recycle` from `dismantleNSView`). Reset what a pane sets only when it has one (marks, line
  highlight, column width); the render-tag check compares equality, so the old tag cannot confirm a new render.

### A value the reader changes while scrolling
- The page reports the heading on screen as the reader scrolls. As a `@Published` of the window-wide model, each
  report re-ran every body that observes the model (nine views). Give such a value its own `ObservableObject`, observed
  only by the view that shows it, and keep a forwarding property so the writers do not change (`MarkdownSectionSpy`).
- A body that parses the whole document (the outline) runs on every publish of a model it observes. Cache the result
  per text (`MarkdownOutlineCache`); comparing a string with the one it came from is cheap.
- **Measured** (100 tabs, outline open, a 164 KB note, debug, two rounds): 20 heading changes 1685 / 928 → 293 / 301
  ms busy, the longest pass 490 / 47 → 10 / 12 ms; tab switches 2372 / 1917 → 1176 / 1160 ms.

### A SwiftUI animation costs the whole graph it lives in
- Each frame of a SwiftUI animation re-renders the hosting view's graph, not just the view that moves. The viewer's
  0.14 s opacity fade of the old page (`GenRenderSwap`) re-rendered the whole window each frame: about 130 ms of main
  thread per tab switch, more than the switch itself.
- For a fade over a big window, let Core Animation draw it: change the content at once and add a `CATransition`
  (`.fade`) to the hosting view's layer in the same transaction (`GenRenderSwap(fade: .layer)`). Core Animation files
  a transition under `kCATransition` whatever key it is given.
- Measure at the user's pace: switches 0.1 s apart overlap their fades and hide the cost. **Measured** (100 tabs,
  10 switches 0.5 s apart, debug, busy ms): SwiftUI fade 2238 / 2208, no fade 938 / 901, Core Animation fade 925 / 925.

### Check the build configuration first
- The installed Genesis app at 04:01 was a DEBUG build (`start:debug` in the Genesis repo; same size as the worktree's debug product, no release
  product there). Before profiling a user's lag, compare the installed binary with the build products.

## Fifth pass on the markdown viewer: the git sidebar's repository list (2026-10-25 21:52)

Bench: `MarkdownRepoPanelBenchTests` (`MARKDOWN_REPO_BENCH=<repo>`, phases and sampling in its header), the vault
with 5,650 status entries, a hosted window, debug build, main-thread CPU medians of 4 interleaved rounds. Before the
work, the real release viewer spent 6.86 s of CPU on 360 scroll events (19 ms each, load 24 to 28), 4,609 of 7,421
samples in `MarkdownRootHostingView.layout`. Report: the notes vault's `2026-10-25-RepositoryPanel/` folder.

### A long list in a sidebar is an AppKit table of hosted cells
- A `LazyVStack` of 5,650 rows inside the window's SwiftUI root lays out through the root hosting view on every scroll
  step, and its estimated document height swung from 18,218 to 977,538 pt between steps. An `NSTableView` of
  `NSHostingView` cells over the sidebar (`MarkdownOverlaySlot`, `GitRepoTable`, the file tree's pattern) builds only
  the visible rows. **Measured:** scroll step 9.4 → 5.8 ms, with a folder open 12.2 → 4.0 ms. Pages ("Show more") go.
- Give the table ONE row height, measured once from a real row. A height per row made every refill ask each cell to
  measure itself.

### Never `reloadData()` a hosted-cell table for a content change
- `reloadData` re-runs the window's key-view loop for every row view (`_updateKeyViewLoopForRowView`, 1,159 samples)
  and moves every host into the window again (`NSHostingView.viewDidMoveToWindow`, 892). Insert and remove the changed
  rows (`noteNumberOfRowsChanged`, a set diff for small changes) and refill the visible row views in place
  (`enumerateAvailableRowViews`, set the cell's root view). **Measured:** sort 68 ms before the table, 195 ms with
  `reloadData`, 33 to 48 ms with refills. The diff algorithm was the first suspect and changed nothing: sample first.
- Keep what changes often (the open file's highlight) out of the value every cell reads. With the open file in the
  table's revision, a tab switch rebuilt every visible cell (+51 ms); refreshing only the two rows it moved between
  brought the switch to 74 ms (150 before, 142 before the table).

### Closures make a view unequal, focus modifiers rebuild the key-view loop
- Do not store a rarely changing list-wide value in every equatable row. One flip ran 212 card bodies (5df16d2a22). Pass a shared setting or mode through the environment to the leaf, keep frequently changing values out of environment keys, and count row bodies as described in `audit.md`.
- A view that takes closures never compares equal, so it runs again on every parent publish. Make the heavy child
  `Equatable` on what it shows (closures left out of `==`), apply `.equatable()`, and stop observing the window model
  in its parent (`MarkdownGitSidebar`, `GitRepoPanel`). **Measured:** an unrelated publish 22.9 → 8.6 ms.
- `.focusable()` on a container of many controls makes every render rebuild the window's key-view loop
  (`FocusBridge.updateDefaultKeyViewLoop`), even with keyboard navigation off. The table takes keys itself
  (`MarkdownTreeKeyTarget`); the container needs no focus modifier.

### A counter that wakes every follower
- `GitRepoModel.generation` bumped on every status read, every 3 s on a busy repository, so every follower re-read
  dates and re-derived its lists with nothing changed. Bump on a change; keep a separate `reads` counter for the one
  consumer that needs every read (file dates). **Measured:** refresh 134 → 28 to 43 ms.
- Index a value that a body looks up by key once, when the value is built off the main thread (`GitRepoStatus.byPath`),
  never with a linear search per row.

### Widget lessons from the same day (gt-native-ux, commit 574fc167ab)
- A `LazyVStack` in a `ScrollView` whose rows have very different heights (one open card among folded ones) can loop
  forever: the estimated document height changes (2646 → 2053 → 1406 pt on 11 cards) and the scroll offset chases it,
  99% CPU with no body evaluated. A bounded list (tens of rows) uses `VStack`; lazy is for long lists. Reproduce with
  `WidgetScrollReplayTests`, `GENESIS_WIDGET_REPLAY_FILTER` and `GENESIS_WIDGET_REPLAY_VISIBLE=1` (an occluded window
  skips display passes and hides the loop).
- `HangWatch.onSpin` recovers only a spin that returns to the run loop. A wedge inside one SwiftUI transaction (log
  line `main-thread WEDGED`) never reaches it, so the fix must be the root cause.

## A loaded Mac: subprocesses, timeouts and what the user keeps (2026-11-10 06:45)

Load 300 to 800 for hours, about 2,100 processes; `ps` hung up to 18.85 s and the hub server was silent for 222 s.
The full account is in `.claude/skills/performance/references/loaded-machine.md`. What it means for Swift code:

### Never launch `ps`, `lsof` or `pgrep` from the app
- **Symptom:** `app-perf.log` lines "ps ... did not exit within 3 s" in bursts; every reader of the process table
  waits together.
- **Fix:** read through libproc (`proc_listpids`, `proc_pidinfo`, `proc_pid_rusage`). The lint rule
  `swift-no-process-tool-spawn` (`scripts/ci/swift-lint-rules.ts`) fails a new launch. Two sites stay on its
  ratchet list: the load-top probe needs the CPU of other users' processes, and libproc answers EPERM for those
  (`fseventsd`); only the setuid `ps` reads them.
- **A probe that failed waits before it runs again.** The load-top probe ran once a minute after a stall and failed
  59 of 414 times in five days. It now waits 10 minutes after a failed `ps` (20481c31a6).

### A user action must not lose its input on a timeout
- **Symptom:** the widget showed "Sending…" for 4 minutes, and a picked decision with its note vanished. The write
  waited 120 s, the pick was hidden at 60 s, and the failure handler removed it at 120 s.
- **Fix:** a timeout keeps the input on screen with the reason and a Try again (68f926c887, write limit 30 s). Of
  624 widget calls in five days, 6 that answered took longer than 30 s. Pick a limit from such a distribution.
- **Rule:** a timeout change names what the user sees when it fires. The failure path never clears state the user
  typed or picked.

### One in flight per kind, and no second full wait
- A refresh that a change triggers runs one at a time; the newest ask follows the running one (570dcdae21). Before,
  each change of the watched sessions started one more `tools hub stuck check`.
- A server call that used its whole limit does not start the same call as a process (82e22216a8): 41 such
  processes were started and killed at once in five days.
- Every `Process` launch has a limit, also a "small" `git` read (b6835b4b39: 10 s, then the result of a failed
  `git`).
- A silent hub server differs from a slow call: `ToolsServerClient` sends one `{"op":"health"}` probe after a call
  has waited 5 s. No answer in 2 s cancels that call and falls back to a process (`HealthTiming`); an answer leaves
  the call waiting.

## The hub's Work list: a section of 169 rows with buttons (2026-12-02 20:55)

Bench: `HubWorkScrollBench` (`WORK_SCROLL_BENCH=1 bun run app:test -- --filter HubWorkScrollBench`; `WORK_SCROLL_LIVE=1` reads
the live service, `WORK_SCROLL_SAMPLE=<folder>` samples the bench itself, `WORK_SCROLL_SHOT=<png>` saves the top of the
list). The hub's `WorkMain` in the tests' invisible window, 57 handoffs and 169 spotted items with three lines and three
buttons each, debug build, main-thread CPU.

### A non-lazy section hit-tests every row on every wheel event
- The Spotted section was a plain `VStack` so that a routed row far below the fold had a place to scroll to. Every
  wheel event routed through `NSHostingView.hitTest` → `PlatformHitTestingManager` → `MultiViewResponder.containsGlobalPoints`
  over every responder of all 169 rows (430 of 676 main-thread samples), and every publish of the screen model updated
  the display list of every row (`DisplayList.ViewUpdater.updateInheritedView`). A `LazyVStack` builds the rows near
  the viewport; `ScrollViewReader.scrollTo` still reaches an unbuilt row by its `ForEach` ID. **Measured:** 130 wheel
  events 2134 → 477 ms (p50 15.7 → 2.1 ms), a publish with the same rows 41 → 8.6 ms.
- The cost: the lazy stack estimates the rows it has not built. On the live project (162 spotted) the document started
  at 42,109 pt and became the true 14,889 pt after one pass, so the scroller's thumb starts small and grows.

### A `@FocusState` in a row's button re-runs the button whenever focus changes anywhere
- The reason button kept the popover editor's `@FocusState`. Each row the lazy stack built moved the window's focus
  store, and every button on screen ran its body again: 4,255 button bodies for 161 rows built over one scroll. The
  editor now owns the focus state (`WorkReasonPrompt`): 161 bodies for 161 rows.

## The Clips editor: a page that is built whole (2026-12-29 21:20)

Bench: `bun scripts/native/clips-bench.ts --compare <other app> --only clips,tools,drag,slider --rounds 2`, two rounds of both
builds in turns, accessibility client on, load average 18 to 38. "Pass" is one pass of the run loop.

### Read what a long pass computed before you blame the page
- `BenchRun` keeps the longest passes of each step (`worst`): how long, how much of it the main thread computed, and which
  bodies it drew. The opening of the window is one pass of 1.3 to 4 s of which 104 to 135 ms are work. The rest waits for
  the window server (`SLSGetDisplaysWithUUID` under `NSHostingView.viewDidMoveToWindow`). `defer: true` and a plain content
  view under the hosting view changed nothing.
- The same pass is two to four times as long at a load of 60 to 110 as at 10. Compare builds in turns only.

### Build what a person looks at first, and the rest pass by pass
- `BuildTurns` (GenesisKitBase): `SwapsInTurn` keeps the old part until the new one has its turn, so nothing blinks;
  `PartsInTurns` builds the first sections at once and the others under them; `BuiltInTurn` holds a place with a ground.
- **Measured**, main-thread work of the longest pass, p50 and the worst of both rounds: the change of a tool 50 / 309 →
  27 / 104 ms, another clip 76 / 107 → 35 / 72 ms, a clip from the wall 67 / 91 → 46 / 50 ms. The sum does not fall: a
  change of a tool keeps the thread busy for 81 instead of 63 ms (p50), in more and shorter passes.
- Keeping the old clip's tree and changing its values was tried first: 80 → 64 ms for another clip, against 66 ms with parts
  in turns alone (one run each), and an old clip that stands under the name of the new one needs a guard at every action.

### Two traps of a queue of parts
- `.id(n).onAppear { }` fires once: the id is inside the modifier. `.onAppear { }.id(n)` fires for each `n`. With the first
  one every page stopped after its third section, and the bench looked better for it. Count what is built in the end.
- A part that waits on `DispatchQueue.main` never comes inside a loop that runs in a job of that queue (a panel opened from a
  task, `RunLoop.run` in an async test). Use a `Timer` in the common modes, and give every waiting loop of a test a limit.
