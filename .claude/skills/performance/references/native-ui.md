# Native UI cost: the instruments this skill adds to the swift skill

Start with the swift skill, in `.claude/skills/swift/references/`: `measuring.md` (`tools hub dev monitor`, `sample`,
HubBench) and `gotchas.md` (what a sample cannot name, the cost of HubBench's own client, wall time under load). The
TypeScript profilers do not see GenesisTools.app's main thread. This file holds only what those files do not.

## CPU per input event (2026-10-15, markdown viewer)

- Measure CPU per input event (`ps -o cputime` before and after N scripted events), not frame rate: it shows the cost
  even when frames are not dropped.
- Interleave the before and after builds, two rounds each, on a visible window; a hidden window is not drawn.
- `sample <pid> 5` during the scripted events, then count the main thread's `NSHostingView.layout` calls by stack
  depth: a layout at the window root every frame means something asks the whole window to lay out.
- Find who asks with a conditional breakpoint on `-[NSView setNeedsLayout:]` for that view's address, in a scratch
  app only (lldb on a user's app froze the Mac once).
- Price parts with an environment switch, not with rebuilds: one binary reads `EXP_*` flags that turn single
  modifiers off, so every variant runs interleaved from the same build. Remove the switch before committing.

## A stall that belongs to somebody else's request

A markdown window with 100 tabs (about 880 accessibility elements) held its main thread 785 ms inside
`NSHostingView.accessibilityHitTest`, answering an outside client's `CopyElementAtPosition`. Every window manager, screen
reader and `tools control see` pays that per query, so the number of views on screen is a performance budget. Count a
window's elements before you blame a click handler.

## A drag has two costs

- The step: the hub logs `hub.resize <panel> a->b pt: N steps, step gap p50 p95 max`. The release: `…release main busy
  N ms`, the main thread's busy time over the 600 ms after the mouse-up. Measure them apart. The swift skill's
  `scripts/resize/hub-drags.ts` drives the real pointer, and only a drag that the app logged counts.
- Group the main thread by family (`scripts/resize/sample-who.ts`): `GraphHost.flushTransactions` is body updates,
  `ViewGraph.updateOutputs` is layout, `AccessibilityNode.updateFocusResponder` → `MultiViewResponder.visit` is the
  responder walk of an accessibility client (100 to 300 ms each in a window with dense rows),
  `LazySubviewPlacements` is a lazy stack that places its rows again.

## The SwiftUI instrument from a script (2026-10-15)

- Record with Instruments launching the app, so it has full access:
  `xcrun xctrace record --template SwiftUI --time-limit 40s --output out.trace --env KEY=VALUE --launch -- <binary>`.
  Drive the input (for example `tools control scroll`) while it records. `--attach <pid>` also works.
- After "ending recording", xctrace keeps writing the trace for a minute or more: a 52 KB bundle that grows to 180 MB.
  Wait until no `xctrace record` process is left, or the export fails with "Document Missing Template Error".
- `xcrun xctrace export --input out.trace --toc` lists the tables (`swiftui-updates`, `swiftui-causes`,
  `hitches`, `time-profile`, ...). Export one with
  `--xpath '/trace-toc/run[@number="1"]/data/table[@schema="swiftui-updates"]'`. It can be 400 MB of XML: stream it
  (`xml.etree.ElementTree.iterparse`), and resolve `ref="N"` attributes to the element that carried `id="N"` earlier.
- Each update row has start, duration, view name, description, view hierarchy and root causes. Group by view and by
  root cause inside the time window of the input.
- What it showed on the markdown viewer's file tree:
  - Every view-body run belonged to a row that came into view; nothing outside the tree re-rendered during the scroll.
  - About a fifth of the SwiftUI update time was position bookkeeping: every hosted cell moves in the window on every
    frame, so its root transform, its hover regions (`.onHover`, a hover button style) and its focus region (a
    `Button`) recomputed per cell per frame. Fewer hover and focus regions per row means less of it.
  - "External: Time" as a root cause on a scrolling list is the frame clock, not a stray animation: turning
    animations off on cell reuse changed neither the count nor the CPU.
