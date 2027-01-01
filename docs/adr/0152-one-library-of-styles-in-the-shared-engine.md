---
status: Accepted
date: 2026-12-28
---

# One library of styles in the shared engine

The clips kept the caption styles of a person in a file of their own. The recording editor needed the same styles for its
texts and notes, and an agent needed to list them on the command line, without a window.

## Decision

1. **The library lives in the shared engine** (`src/utils/recording-editor/style-library/`) and keeps own styles under
   `toolDataDir("styles")`. Built-in styles are code and cannot be changed. "Copy" makes an own style that says from
   which one it came.
2. **A style is a union by kind** (text, transition and the like). A text style says what it is for. There is one person on
   a Mac, so a style has no account.
3. **The old file of the clips is handed over once.** `caption-styles.json` stays for an older build, and a command that
   only reads never writes the hand-over.
4. **An edit keeps its own copy** (ADR 0142). The copy says which style and which revision it is, so a window can offer the
   newer one.

Main disadvantage: an edit can hold an older copy than the library, and it stays so until the person takes the newer one.

## Considered

- **The library in the clips, with the recorder calling it.** Rejected: shared code would import a tool.
- **The library inside the app.** Rejected: the command line and agents work without the app.
