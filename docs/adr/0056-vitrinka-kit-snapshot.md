---
status: Accepted
date: 2026-12-07
---

# Copy the vitrinka kit into the shared UI package and give it its look through tokens

The work dashboard needed a board, a tree, rows, a bulk bar and a record host, and vitrinka (another project of the
owner) has a props-only kit with exactly those. The owner decided on 2026-12-07 to "copy verbatim with headers", and
then about the look: "i dont want vitrinkaS' look verbatim, just the components aligned with what you wanted
designed ... make it easy to switch it / theme it ... maybe those components should be in like ui/vitrinka/*".

The kit is a snapshot in `src/utils/ui/vitrinka/` (the import closure of the components the dashboard uses). Every
file carries a provenance header with the source commit, the snapshot is one commit with no edit, and the
adaptations (imports, tokens) are a second commit, so a later reconcile against the source is a three-way merge.
The look is not in the components: `tokens.css` defines the kit's variables from the dashboard theme tokens, and
the same file gives vitrinka's own palette under `[data-look="vitrinka"]`, which a setting of the dashboard turns
on. `app-rules.css` is the verbatim copy of the kit's class rules; a correction that a host needs lives in
`host-rules.css`, loaded after it, and each rule there names what it corrects. The linter skips the folder.

Main disadvantage: about 80 copied files that this repository now maintains. A fix in the source reaches the copy
only through a reconcile, and a fix made here must be kept through the next one.

Rejected: vitrinka's look as it is (the owner wanted the dashboard's own quiet look, with the switch kept); the
components written again from scratch (more code and no path to the source's later fixes); the kit inside
`src/work/ui/` (the generic components are not about work items, and a second dashboard could not use them).
