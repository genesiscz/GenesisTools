---
status: Accepted
date: 2026-12-19
---

# One engine mode per project and meeting, resolved the same way by every command

`meetings suggest` ran the `legacy` mode and `meetings finish` ran `automatic`, each from a default written at its own
call site. The voice refresh and the enrolment ran `legacy` because they call `suggest`. One meeting could get its
speaker suggestions from one engine and its finished notes from another, and nothing said so. The owner asked on
2026-12-19 to set the mode "before working with the project the same way we assign it to the specific project so all
other steps know that".

## Decision

The mode varies on two axes, project and meeting, so it is saved on both. `projects.<name>.mode` in the meetings
config holds a project's mode. `mode` in `meeting.json` holds a meeting's own. Both are optional, so no loader needs a
migration, and a store with nothing saved runs exactly as before. The names come from one list in the shared package
(`MEETINGS_MODES`), and the engine's mode table must name each one, or the type check fails.

One function, `resolveMode` in `src/meetings/lib/engine/modes/resolve.ts`, decides the mode of every command: the
call's flag, else the meeting's mode, else its project's, else the command's own default (`MODE_DEFAULTS`: `suggest`
legacy, `finish` automatic). `runSuggest`, `previewSuggestions` and `finishMeeting` call it, so the voice refresh and
the enrolment, which run `suggest`, follow it too. `suggest` and `finish` print the mode they ran and where it came
from. A flag that replaces a different saved mode says so.

The mode is set where the project is set. When `resolveProject` makes a new project in a terminal, it asks the
project's mode; skipping keeps each command's default. `meetings projects mode <project> [mode]` and
`meetings mode <meeting> [mode]` read, save or clear it later. Their REPL twins are `meetings.projects.mode()` and
`meetings.open(id).mode()`. A meeting's mode is a setting, not a decision on its content, so it is written with a
history line but outside the decision journal; clearing it is its undo.

## Finish refuses a mode it cannot run

`legacy` and `guarded` bind the `authored` publication, whose `build` throws: an authored document is written only by
`meetings polish build`. A finish in such a mode would plan, then fail at publication. Supporting those modes in
`finish` would mean changing what a mode binds, which is outside this decision, and running `automatic` instead would
replace the saved mode in silence. So `finish` refuses a resolved `legacy` or `guarded` before it claims the intent
or writes anything, and the refusal names the commands that change the meeting's or the project's mode, or the
`--mode automatic` flag for one call. A review submission without `--mode` is allowed when the resolved mode is
`three-pass`; any other resolved mode refuses it.

The finish receipt carries no field for where the mode came from. Two requests with the same intent and the same
resolved mode must return the same receipt, whether or not the call named the mode. The CLI resolves the source again
to print it.

## Consequences

- A project that saves `automatic` makes `suggest` decode the recording, which costs time on every run.
- An older build drops the saved `mode` of a meeting when it rewrites that record, as with any field it does not know.
- The settings preview of thresholds (`previewSuggestionRuns`) plans in the mode of the meeting's next finish. It reads
  the recording once and never starts the detector, so a meeting that no finish has heard yet is previewed without voices.
- The Swift window has no picker for the mode yet; it is tracked as a work item.

## Update 2026-12-26: `suggest` runs `automatic` too

The default of `suggest` stayed `legacy` so that a store with nothing saved ran as before. By then every recording was
finished by `automatic`, so the button "Run the rules again" and the command `suggest` changed the engine of a finished
meeting. On one meeting of 274 lines this showed another name or number on 49 lines, and the open speaker questions
went from 5 to 41, with a limit of 12. With the mode saved as `automatic` the same run changed no line.

`MODE_DEFAULTS` now holds `automatic` for both commands. A saved mode and `--mode legacy` work as before. The cost is
that `suggest` reads the recording. The sound of a recording that the engine already heard comes from its cache.
