# Testing the real app without touching the user

## Which build
- Test the REAL GenesisTools.app built from the checkout you changed (`bun run app`), so its real privacy grants
  apply. `bun run app:status` names the branch and commit installed.
- Widget and Clicky faces are gated: `bun scripts/native/staging.ts on|off|status|start` (defaults key
  `GenesisToolsStagingFaces` on com.genesiscz.genesistools). Other users never set it.
- The Preview bundle (`bun scripts/build-widget-preview.ts`) has its own bundle ID and state root
  (~/.genesis-tools/widget-preview/data); the real app's widget state is ~/.genesis-tools/hub/widget. Use the
  Preview for a parallel experiment on another display, never both on the same screen.
- `bun run app` reaps the widget face; restart it with `staging.ts start`.

## Driving without the pointer
- Headless, snapshot and benchmark runs open the requested page without saving the selected page or window frame and without starting a widget (ad8607934c, a6fd2ac0df). Deliberate settings writes still use real defaults. Preserve the starting environment when a rebuild reopens a face (1235b999ea). Check the saved page and widget state before and after a headless run.
- `bun scripts/native/widget-drive.ts [--preview] send "<command>"`: `expand <edge> [group]`,
  `module <id> <edge> [group]`, `hover|unhover <edge> [group]`, `collapse`, `leave`, `select <key>`,
  `inbox <edge> [group]`, `session <key> <edge> [group]`, `settings [page]`, `passive on|off`. On the user's screen send
  `passive on` before `expand`: an expanded panel otherwise takes the keyboard from the app in front.
- Change preferences through the widget's own door: `tools hub widget call --input <json>` with
  `{"action":"preferences","patch":{…}}` (e.g. `showWidget`).
- Settings window: the `--features --page <id>` face (`--clicky` is its old name); screenshot it with
  `tools control screenshot --app <pid> --path …` (no focus change).
- `tools control window --app <pid> --json` lists a face's windows; pick by PID, several faces share one bundle.

## Real-pointer drags of the hub's resize edges (2026-10-29 19:41)
- Scripts: `.claude/skills/swift/scripts/resize/` (`hub-drags.ts` every edge of the named modes, `drag-frames.ts` one
  drag with a window capture every 60 ms, `release-sample.ts` one drag with `sample` on the release, `sample-who.ts`
  to read a sample by frame family, `bench-summary.ts` for `--bench` JSON). They move the real pointer, so they run
  only inside `tools say "Stop touching"` … `tools say "Done"`, and the hub must be in front (`focusHub`).
- The edge is an accessibility element labelled "Resize <title>" (`tools control dump --app <pid>`), long and thin;
  drag along its frame. The proof is the hub's own `hub.resize <panel> a->b pt: N steps … step gap p50 p95` line and
  the `…release main busy` line after it; no line means the pointer hit something else (MISSED), not a free step.
- Let the mode load first. PRs shows its threads list up to 40 s after the switch (`prs.threads.show`, 0.7 to 1.5 s on
  the main thread) and renders readiness after that; a drag inside that window measures the load. A step gap p95
  of 400 ms with a `hub.mode.prs` or `prs.list.render` line in the same seconds is the load, not the resize.
- `HubMainBusy` is wall time on the main thread: at a load average of 36 the same release read 324 ms that read 302
  at 6. Note `uptime` with every run and rerun under 12 (`when-quiet`-style wait) before comparing.
- **Without the user's pointer** (the overlay cursor, window-addressed events): the hub window exceeds the snapshot
  limit, so observe one element, then act on it with element-scoped revalidation (the hub repaints its live times):
  `tools control see --app <pid> --query "Resize Worktrees"` (the row's `index` and `targetKey`), then
  `tools control act --app <pid> --snapshot <token> --element <index> --action drag --to <x,y> --duration 1
  --background --revalidate-scope element --target-key <key>`, within the snapshot's `expiresInSeconds`. The proof
  is the same `hub.resize` line. A SwiftUI `DragGesture` took such a drag only sometimes (a fresh key window);
  GenesisKit's handle takes it through an AppKit view (`GenResizeDragSurface`, `acceptsFirstMouse`), so every panel
  on the engine resizes this way.

## Watching
- `tools hub dev monitor` under the Monitor tool; filter out timers another stream owns, keep stalls/crashes.
- A stall that hits every process at once with a load average of 30+ is the machine, not your view.

## Input on the user's screen (2026-10-14)
- 🛑 Never `tools control click`: it brings the app to the front and moves the real pointer, and an agent's call is
  refused with `user_active` while the user works. Press by label, one control at a time:
  `tools control press --app <app> --desc <label>` (or `--id`), an accessibility press that leaves the pointer alone.
  It sends no mouse event, so it proves the action, not the hit area.
- To test the hit area, a drag or a scroll: `tools control see`, then `tools control act … --action click|drag|scroll
  --background` (window-addressed events; the blue cursor shows them, `tools control --note "<why>" act …` labels it).
  `drag` takes `--allow-outside` when the path or the window leaves the snapshot.
- Text: `act --action type --text … --no-activate` into the focused field. `--action set` writes `AXValue`, which a
  SwiftUI field's binding never sees.
- Never an own `CGEvent` poster on the HID tap, never System Events keystrokes or menu clicks. If `tools control` lacks
  the action, ask for it. The macos-control skill has every verb and refusal.
- Read the target's frame right before the press. A press on empty screen lands in whatever window is behind.
- Reproduce a click bug the way the user clicked: a real press, hold and small drag differs from an accessibility
  press (the viewer's dead clicks needed the hold). Keep it inside the app under test.
- Never attach a debugger to the user's running app, and never poll in a loop without a sleep: both froze the Mac.
  For "clicks do nothing", ship a diagnostic build that logs every mouse down and up with the hit view and the
  window's key, active, modal and sheet state, then read `log show --predicate 'subsystem == "genesiskit"'`.
- A window with `sharingType = .none` (screen-effect panels, the camera bubble) is invisible to every capture; check
  its bounds with `CGWindowListCopyWindowInfo` instead of trusting an empty screenshot.
- Turn back off whatever you turned on for a test (a setting, a preview) and say so in the report.
- A click delivered in the background to an inactive window is no proof that clicks work or fail: it arrives with
  key and active false, and macOS may use it to activate the window only. Prove a dead-click bug from the app's own
  press and action log, or with the window key while the user agrees to give up focus.
- A window whose text changes live (a "saved 1 min ago" status) makes `tools control act` refuse as stale. Pass the
  row's `--target-key <stableKey> --revalidate-scope element` from the same `see`.
- Never sweep a grid of coordinates over a real window: a sweep hits the side-effect buttons (Obsidian, Editor) and
  opens dialogs and files in the user's apps.
- When a whole window stops reacting, first read its unified log for an exception (`command log show --predicate
  'processID == <pid>' --last 10m | rg -i "exception|raise"`), then theorise.

## A window on a sandbox home (2026-11-10)

For a window that talks to a service of its own (Meetings), a live check on copied data:

- 🛑 **A live hub on a sandbox home still uses the owner's hub settings** (2026-12-16). `GENESIS_TOOLS_HOME` moves the
  stores and the service, not `UserDefaults`: the hub's panel widths, its window frame and its last project are per
  app. A live window (`open -n -g --env GENESIS_TOOLS_HOME=… -a GenesisTools.app --args --hub … --no-activate
  --headless`) changed `panel.work.inspector.width` and `NSWindow Frame GenesisToolsHub` of the owner's own hub, and
  `CFFIXED_USER_HOME` did not stop it. Only `--snapshot` and `--bench` runs isolate them (`HubDefaults.isolate()`,
  `request.isScripted`). So a panel width, a picker or a draft is checked in a live window only with the owner's
  consent, with the keys read before the run and written back after it. Without that consent, use off-screen
  `--snapshot` runs and list the rest as not run.
- 🛑 **A background press can still bring the app to the front.** In the same check a background click on a name in
  the Work inspector and an accessibility press on a list row each made the live hub the front app
  (`frontmostChanged: true` in the answer of `tools control act`), and one of them moved the window to another
  display. Read `frontmostChanged` after every act. At the first `true`, hide the app and stop driving that window.
- A check that needs the keyboard (a popover picker, an inline edit, Esc in a sheet) or a hover cannot run without
  the owner's focus or pointer. Plan it as a kit test (the picker's order and keys, the drafts store), and say in the
  report that the running app did not show it.
- The home goes through a SHORT path: `GENESIS_TOOLS_HOME` under `/tmp/cc/<project>/<session>/…` gives a service
  socket path over 104 bytes, which a Unix socket cannot hold. The client now connects through a short link, but any
  other tool that opens the socket may not; a symlink such as `/tmp/cc/<project>/lf-<session prefix>` to the home
  keeps every path short.
- `GENESIS_TOOLS_BIN=<worktree>/tools` makes the app start the worktree's service, not the main checkout's.
- Off-screen pictures: `<build>/GenesisTools --meetings --width 1400 --height 900 --snapshot <png> --meeting <id>
  --tab items`, with `--play '{"kind":"item","id":"i12"}'` for the playing dock. Keep one script that also appends
  each command to a `capture.txt` beside the pictures.
- Before trusting a picture, read the sandbox's `logs/app-perf.log` for the fallback line "the command answers it"
  and for "meetings.window: Live updates off", which the window writes when it shows that detail text after the
  grace period (also visible in the picture, or with `tools control see`). On its fallback path the window draws
  less and proves nothing about the service path.
- Take the "before" pictures before the first build of the change, or keep a copy of the old executable. On
  2026-11-10 the old executable was unusable once the change's first test build had run (a new modification time,
  and the system killed it at start), so the "before" pictures had to come from an older run with other row states.
- A popover is a window of its own: observe and capture that window, not the main one. When `type --no-activate`
  cannot enter the text, ask the user before you bring the app to the front and type with real keys: that takes their
  keyboard focus.
