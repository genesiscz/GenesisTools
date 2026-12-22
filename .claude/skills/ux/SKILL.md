---
name: ux
description: UX polish, audits and verification for everything a user sees in GenesisTools, the native macOS surfaces (the notch/side widget, Clicky, the Settings window, the hub, Meetings, the recorder and its picker, the permission and approval windows, the review window; src/macos/GenesisKit, src/macos/GenesisTools) and the web dashboards (src/*/ui, such as the work web and the dev dashboard). Use it whenever you design, change, review, audit or test anything a user sees or touches there, even if the request only says "find the UX bugs", "why is this so ugly", "hard to read", "what is this label", "this list has no filter", "polish this", "what would you change", "it jumps", "padding looks off", "the text is cut", "can't click it", "Cmd-click does not open a tab", "what I typed came back", "it takes my focus", "the tabs burn CPU", "the error is unreadable", "did not finish within 15 s", "the permission error is hidden", "the animation is janky", "keyboard does nothing", "VoiceOver", "make it shippable", "test every setting", "before/after screenshots" or "check the widget". It routes to a code audit with a scanner for Swift and one for TSX, the shippable checklist, live-testing recipes, motion checks and the ledger of past mistakes. Pair it with the swift skill (performance).
---

# UX for GenesisTools: the native app and the web dashboards

## Accessibility scope

Activating or testing VoiceOver or Full Keyboard Access, changing OS accessibility settings, and extended
accessibility-only work require the user's explicit confirmation for this task. A generic UX request, instruction
to run this skill, or request to complete every proposal or acceptance check is not that confirmation. Apply this
boundary to reviews, plans and delegated work too. Report the checks as unrun when confirmation is absent.

Keep existing accessibility IDs, labels, semantics and completed fixes. Routine code quality and ordinary authorized
keyboard interaction or AX-based computer control remain in scope; this boundary does not disable AX automation.

The bar is "shippable to someone who is not the author". Most defects found in this codebase were not hard
problems; they were affordances nobody exercised: an icon where a preview belonged, a row where only the
chevron reacted, a list whose last item was cut off, a permission error printed as grey text, an animation
that looked fine in code and showed an empty card for 130 ms on screen. So the work is mostly **using the
thing for real, frame by frame, and comparing it with the checklist**, then fixing the shape of the code.

## Reviewing or auditing a surface

Asked to review, audit or list what you would change: follow [references/audit.md](references/audit.md). It maps
the surface, walks the passes (pointer and targets, keyboard, VoiceOver, feedback and errors, undo and lost work,
empty states, motion, things that appear by themselves, counts and words, layout, windows and settings) with search
recipes, and
starts with what the shared components already do, so that no finding claims a defect they handle. Its first step
is `bun .claude/skills/ux/scripts/ux-scan.ts <files>`, which prints the candidates of every pass at once. Report what
the user meets, not code style.

A web dashboard (`src/*/ui`) has its own scanner (`bun .claude/skills/ux/scripts/web-scan.ts <folders>`), its own
passes in the same file and a live walk in [references/web.md](references/web.md). On either kind of surface a
finding names the screen, the element by the words on it, what it shows and what it should show; the report
section of audit.md has the test for "specific".

## The loop

1. **Search the ledger first** ([references/findings.md](references/findings.md)): each entry is a mistake made
   once, with how to see it and the fix. It is 90 KB, so never read it whole; search it by the words of your
   surface, gesture and component, and read the entries that match:
   `rg -n -i 'sidebar|drag' .claude/skills/ux/references/findings.md | cut -c1-160`.
2. **Run the real surface, not a mental model.** The real GenesisTools.app with its real grants, driven in the
   background so the user's pointer and windows are never touched: [references/live-testing.md](references/live-testing.md).
   A web dashboard runs on a sandbox store, on its own port, in the harness's own browser:
   [references/web.md](references/web.md).
3. **Walk the checklist** for every view you touch: [references/checklist.md](references/checklist.md), with the
   passes of [references/audit.md](references/audit.md) over your own diff. Print only the sections of your surface:
   `awk '/^## /{p=0} /^## (Affordance|Keyboard|Feedback|Errors|Undo|Empty|Counts|Real time|Any surface|Web dashboards)/{p=1} p' .claude/skills/ux/references/checklist.md`.
   That is the list for a web change. A native one needs every section but the last:
   `awk '/^## /{p=!/^## Web dashboards/} p' .claude/skills/ux/references/checklist.md`.
   The checklist covers the views of the requested change. A defect you see in another view is not yours to fix
   in this change: file it with `tools work spot "<title>" --type bug --where <file:line> --user-sees "<what the
   user sees>"`, and go on. A wider audit is a request of its own.
4. **Verify motion with instruments**, not with one screenshot: [references/motion.md](references/motion.md).
   Window frames from the window server, transition callbacks from the app, and only then a recording.
5. **Evidence in annotated pairs**: take both sides at one size, then let `tools control report` box the differences
   and write the note ([references/screenshots.md](references/screenshots.md)).
6. **Write down what was wrong on the first try** in the ledger, generically, with the commit.

## What the owner asks for, before they have to

Each line is something the owner had to ask for or report, so do these without being asked. The checklist has the rule and the
component for each. [references/genesiscz.md](references/genesiscz.md) has the principles behind them, with the
questions to ask of any view: read it before an audit or a redesign.

- Every clickable thing answers the pointer, in its own shape. Every count opens what it counts. Every session row
  offers its terminal and its inbox.
- A choice a user could want another way (a sound, a popup, a flash, a tooltip, a placement, an order) is a setting
  with your pick as its default (`.claude/rules/opinionated-settings.md`). Say which you added.
- A chime, a popup or a flash names what caused it, on that thing itself.
- Rows carry live times. A header says what the thing is: agent, project, model, working or idle, context size.
- Nothing jumps: not on a filter, a hover, a switch or new data, and not during a drag or at its release.
- A shown value never goes back: a late answer never replaces a newer one, a pick or typed text.
- The action sits where the reading happens, and a tooltip never stands in for the preview a hover should open.
- A decision and its side effects are one transaction, and suggested, confirmed and rejected differ in hue and
  glyph (genesiscz.md 6, 9 and 12a).

## Web dashboards (`src/*/ui`)

The same bar; the last two sections of the checklist have the lines (real links, the view in the address, typed text
that survives). A new shared piece is adopted by every face in the same change; `scripts/web-scan.ts` counts the
faces that did not. Test with five tabs and a hidden one ([references/web.md](references/web.md)), on a sandbox store
with more rows than any cap. Never write through the live dashboard, and never drive the owner's browser.

## Design authorities (load before a judgment call)

| Question | Load |
|---|---|
| Does this look like a native Mac app? Too many cards, fake glass, custom chrome? | `macos-golden-gate-design` |
| HIG: control choice, spacing, contrast, hit targets, sentence case | `apple-hig-expert` |
| Does this motion feel right (easing, duration, interruption, origin)? | `review-animations`: read its `SKILL.md` in `~/.claude/skills/`, because the Skill tool refuses it |
| SwiftUI API and state patterns | `swiftui-expert-skill` |
| Why is it slow, stalling, re-rendering, burning CPU? | repo `swift` skill |

## Codebase rules that are UX rules

- Generic pieces live in GenesisKit (one disclosure row, one permission dialog, one thumbnail view); never an
  app-local copy. Hover effect on every button, tooltip on every icon-only button, `.titlebarZone()` on every
  window root (.claude/rules/macos-app.md has the table).
- Data and caching belong on the TypeScript side; a view body only reads cached state.
- Staging surfaces (widget, Clicky) stay gated for other users: Preview bundle or `scripts/native/staging.ts on`.
