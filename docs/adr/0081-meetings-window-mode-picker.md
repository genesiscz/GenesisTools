---
status: Accepted
date: 2026-12-20
---

# The Meetings window picks a mode from the service's own list, on the project summary and in the Context tab

ADR 0073 saved an engine mode on a project and on a meeting, but only the CLI and the REPL could read or change it. The
window's service door (`src/meetings/lib/service/api.ts`) had no method for it, and nothing outside the engine named
the modes in words a person can choose by.

## Decision

1. **The answer carries the choices.** `meeting.mode` and `projects.mode` (new methods of the service the window talks
   to) answer what `meetings mode --json` and `meetings projects mode --json` print. Both reports now carry `choices`,
   each mode's `id`, `title` and one-sentence `description`, and `defaults`, what each command runs when nothing is
   saved. The words live in `src/meetings/lib/engine/modes/choices.ts`, whose table must name every saved name, as the
   mode table must, or the type check fails. The window decodes the list and holds none of its own, so a new mode
   needs no Swift change. The CLI's project prompt shows the same descriptions. The change is additive: no saved shape
   changes, and the REPL doors (`meetings.projects.mode`, `meetings.open(id).mode`) return the same reports.
2. **The project's picker is a line of the project summary** above the project's meetings (`ProjectSummary` in
   `MeetingsRootView.swift`), under the rules and counts it already lists. "Default (…)" names what each command runs
   then.
3. **The meeting's picker is a line of the Context tab**, under its buttons. The header's wrapping line already holds
   the time, the badges, the project, the labels and the people, and an earlier audit cut it down to two rows; a menu
   with a help line and an error in place does not fit there. The Context tab holds what the meeting's suggestions
   read and its Thresholds link, so the setting that decides how the next suggest or finish reads the meeting sits with
   them. "Same as project (…)" names the mode the meeting inherits.
4. **A pick saves at once and runs nothing.** The help line says the next suggest or finish runs it, and that picking
   the old value undoes it (the methods are reversible). A refused save shows its sentence in place with the detail
   behind the pill's disclosure, and the menu goes back to the saved value.

## Rejected

- A Swift list of the four modes with their words: every new mode would need a Swift change and a second copy of the
  descriptions.
- A `MenuButton` chip in the meeting header, like the project picker: no room for the help line and the error, and the
  header's line would wrap to a third row.
- A separate `modes` method for the list: two reads for one picker, and a reader of the report would still not know
  what "default" runs.

## Consequences

- The meeting's picker reads again when the record's mode or project changes, and when the project summary saves the
  meeting's project a mode: the project's picker announces the save, and an open meeting of that project listens. A
  change of the project's mode by the CLI reaches an open meeting's picker only when the meeting is read again.
- Settings → Meetings → Projects has no mode control; the project summary in the window is the one place.
