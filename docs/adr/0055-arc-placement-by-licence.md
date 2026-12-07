---
status: Accepted
date: 2026-12-07
---

# Place Arc components by their licence and theme them through renamed variables

The owner chose Arc (uiarc.dev), free and Pro, for the work dashboard on 2026-12-07 ("free and pro"), and said where
the free components go: "the arc ui components can go to the src/utils/ui/arc/... if you need to build custom
wrappers around those you can put it in src/utils/ui/arc/custom/...". Two facts shaped the rest. The Arc Pro licence
allows Pro source in an end product and forbids it in a UI kit or a library, and `src/utils/` is the shared
`@genesiscz/utils` package. Arc and the shadcn theme both define `--accent`, `--background`, `--foreground` and
`--border`, with a different meaning for `--accent`.

Free (MIT) items live in `src/utils/ui/arc/<item>/` beside Arc's licence text; hand-written wrappers live in
`src/utils/ui/arc/custom/`, which the linter checks while it skips the installed files. Pro items live in
`src/work/ui/arc-pro/<item>/` with a notice that they are under the Arc Pro licence, never under `src/utils/`. A
component enters the repository only through `scripts/ui/arc-add.ts`: it reads the registry item, takes the tier
from the catalog, renames every Arc variable to `--arc-<name>`, places the files by tier and records the item in
`src/utils/ui/arc/arc.lock.json`; a second run changes nothing. Arc's own foundation file is not imported:
`src/utils/ui/arc/tokens.css` gives every `--arc-*` value from the theme tokens, so the three dashboard themes
repaint Arc components too. The Pro token is read from the secret store at install time and is never in a file, a
commit or a log.

Main disadvantage: a second dashboard that wants a Pro component cannot import it from the shared package; it needs
its own copy or a move of the Pro folder to a place outside `src/utils/`. A reinstall overwrites an edit made in
an installed file, so a correction belongs in a wrapper or in the host's stylesheet.

Rejected: Arc's foundation stylesheet as it ships (its variable names collide with the theme's); the shadcn CLI as
the installer (no rename step, no tier check); Pro source in `src/utils/ui/arc/` (the shared package is a library
in the sense of the licence).
