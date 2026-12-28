# Walking a web dashboard

For `src/*/ui` (the work web, the dev dashboard). The code audit ([audit.md](audit.md), `scripts/web-scan.ts`) names
suspects; this file is the live part. The rules of [live-testing.md](live-testing.md) about the user's screen hold
here too: never take their focus, their pointer or their browser.

## Which server, which store, which browser

- The live dashboard runs from the main checkout, on the real store. Never write a test item through it and never
  restart it for a test. The work web serves a build: a commit in the main checkout shows there within a minute of use,
  after the tab's "New version: reload"; an edit without a commit does not show.
- A walk writes, so it runs on a sandbox: a home under the session's scratch folder
  (`GENESIS_TOOLS_HOME=/tmp/cc/<project>/<session>/home`), seeded through the worktree's own CLI
  (`./tools work add …`), and a server from the worktree on its own port:
  `GENESIS_TOOLS_HOME=<home> WORK_UI_PORT=3178 ./tools work dashboard up --foreground --port 3178 --no-open`.
  Read the first screen's data before you trust it: a sandbox that shows the real projects is not a sandbox.
- Seed for the defects you look for, with invented names: more rows than any cap (a list cut at 60 needs 200),
  three levels of parents, every state and severity, several items with the same title, overdue and due-today days,
  a very long title, a body with headings of its own, a proof that names a merge request and a commit, an item
  given to a session, a second project. A store of ten clean rows finds nothing.
- One dev server and one browser at a time: each dev server watches the whole source tree (five of them with a
  browser attached ran this Mac out of vnodes), and each browser launch copies about 1.4 GB. Agents that only write
  code start neither.
- The sandbox is driven with the harness's own browser (the playwright MCP). The owner's browser is read-only for
  an agent: `scripts/web-tabs.ts` and `tools chrome-devtools eval` may read a tab. Nothing clicks, types, navigates
  or reloads there without their word.

## The walk

For each route, with the seeded store and again with an empty one:

1. Open it by its address. Read the console and the failed requests; anything from the app's own code is a finding.
2. Read every word: each label, count, time and name, with principles 14, 15, 18 and 21 as questions.
3. Click every link once, and once with Cmd held (a new tab must open). Go back: is the last place still there?
4. For every input: type, then leave by each close path (Escape, a click outside, the close button, a reload). Is
   the text there when you come back?
5. For every value: try to change it where it shows.
6. Resize to 1440, 1024, 720 and the narrow panel, with a full-page picture of each. Open every host of the detail
   (page, dialog, drawer, peek) and scroll each to its last line.
7. Stop the server, try one write, start it again: what did the screen keep, and what did it say?
8. Reload on every state you reached: does the address bring it back?

Each defect gets an id (`W-01`), the route, the element by its words, what it showed (quoted), a picture and the
code line: the report shape of [audit.md](audit.md#3-report). The note and its pictures go to the notes folder of the
project, not into the repository. At the end, list what the walk did not cover; that list is the next walk.

## The many-copies pass

1. Open five tabs of the dashboard on different routes.
2. Count the listeners of each. Page JavaScript cannot count listeners; the DevTools command line can:
   - a browser with a debug port: `bun .claude/skills/ux/scripts/web-tabs.ts listeners --port <n> --match <host:port>`;
   - the harness's browser: run code with a DevTools session of the page,
     `const cdp = await page.context().newCDPSession(page)`, then `cdp.send("Runtime.evaluate", { expression,
     includeCommandLineAPI: true, returnByValue: true })` with an expression that maps
     `getEventListeners(window)` to counts.
   Browser extensions add listeners of their own (a wallet, a dark mode): compare a tab with itself over time, not
   with zero.
3. Change one setting in one tab. Count again in every tab: each number is what it was. Change it ten times: still.
4. Send the change many times without a hand. In one tab:
   `for (let i = 0; i < 50; i++) window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }))`,
   then count again. A count that grows with each event is the defect of 2026-12-15 ([findings.md](findings.md)).
5. Read the CPU of each tab's process a second later (the browser's own task manager, or `tools doctor cpu`): idle.

## A tab that does not answer

`Runtime.evaluate` waits for the main thread, so it never returns on a tab that spins. The debugger stops the thread
wherever it is: `bun .claude/skills/ux/scripts/web-tabs.ts pause --port <n> --target <id>` samples the stack a few
times (`Debugger.pause`, the call frames, `Debugger.resume`). The frames that repeat in every sample name the loop.
A hung tab cannot be repaired from outside. When the cause is known, ask before you reload the owner's tab.

## The hidden-tab pass

1. Two tabs. The first is hidden while the second is in front (`document.visibilityState` reads `hidden`).
2. Write through the sandbox CLI (`GENESIS_TOOLS_HOME=<home> ./tools work add …`).
3. Read the hidden tab's `document.title` after the paced interval: its count is the new one.
4. Count the hidden tab's requests in that time: only what the title needs.
5. Bring it to the front: it reads once and shows the change, and the list does not jump.
