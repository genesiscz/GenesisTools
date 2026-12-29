---
status: Accepted
date: 2026-12-29 21:01
---

# One table of item keys for the work web and the hub

The work web and the Work screen of the hub act on the same items. Before this change each had its own keys: the web had
`a` for claim only, the hub had none on its list, and a key a hint showed could differ from the key that worked.

## Decision

1. **`WORK_KEYS` in `src/work/ui/lib/keys.ts` is the one list of item keys**: `s` the state menu, `a` the worker menu, Shift+D the
   due day, `t` and `l` the tags, `m` the move, Cmd+B the list or the board, Cmd+. the ref, `[` the sidebar. Every hint on a
   button comes from `keyHint(id)`, so a hint cannot name a key that does nothing.
2. **Claim has no key of its own.** `a` opens the worker menu with Me first, so `a` then Return claims. The setting `assignKey`
   (`menu` by default, `claim`) makes `a` claim at once.
3. **The hub uses the same letters** (`src/macos/GenesisKit/Sources/GenesisKit/Work/WorkScreenModel.swift`) and reads `assignKey` and
   `stateFollowUp` from the web settings document, so one choice holds on both surfaces.
4. **The state menu carries the proof.** A state that needs a proof or a reason asks for it inside the menu; `stateFollowUp: dialog`
   moves that step into the verb dialog.

## Considered

- **Linear's keys as they are.** Rejected for the copy key: Cmd+Shift+C opens the browser's element inspector, so the ref copy is Cmd+.
- **Cmd+B for the sidebar, as the shared sidebar has it.** Rejected in the work app, where Cmd+B switches the list and the board. The
  shared sidebar got a `shortcut` prop; the other dashboards keep Cmd+B.
- **A key set per surface.** Rejected: a person learns the keys once, and the hint on a button must hold in both places.

## Cost

The hub copies the letters by hand; no generator keeps the Swift table in step with `WORK_KEYS`. A new item key needs both files.
