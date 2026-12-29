# fable-replace: around an edit

What the tool does besides an edit: try a change, prove a test, answer merge conflicts. Each one is a call of its own.

- **Try a change:** `{ edits, temporarily: "bun test a.test.ts" }` applies the edits, runs the command and puts every file
  back, also after a crash. A file the command rewrote stays changed and is named in `blocked`. `temporarily: { command, expect: "fail" }` when the command must fail.
- **Prove a test:** `{ prove: { test: "<command>", without: ["src/a.ts"] } }` runs the test with the committed content of
  those files (it must fail) and with the current one (it must pass).
- **Merge conflicts:** `{ conflicts: true }` lists each block with an id, both sides and the symbol around it; an array of
  ids instead of `true` shows those uncut. Answer with
  `{ resolve: { "<id>": "ours" | "theirs" | "ours-then-theirs" | "theirs-then-ours" | { text } } }`, and put `edits` beside
  `resolve` for a line outside the blocks (a declaration that is now there twice). The answer names every line that no side
  kept in `lost`: read them. It stages nothing. In a rebase, "ours" is the branch you rebase onto.
