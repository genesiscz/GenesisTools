---
status: Accepted
date: 2026-12-28 19:25
---

# An editor is a rail of tools, and a part of the app adds tools through a table

The owner called the page of a clip chaotic: a few choices, and no tool that you take, work with and swap, as the recording
editor has them. That editor had its ten tabs as one enum inside the recorder part. The panel of a tab was as high as the
picture beside it, so the transcript showed one line and the settings of an export were cut off.

## Decision

1. **The shell stands in GenesisKit** (`GenesisKitEditing/Tools/`): the signs, the page, the list of all tools and the places of
   the picture, the keys and the timeline (`ToolShell`, `ToolLayout`). The page is as high as the window. The recording editor
   and the clip editor both stand on it.
2. **Names stand once.** `ToolNames` has the name, the sign, the colour, the group and the order of every tool. A part gives
   pages and never names. The colour is the one of the sign, of the head of the page and of the blocks on the timeline.
3. **A tool is a value** (`EditorTool`): which kinds of element it owns, whether this edit has a use for it, what the edit has
   of it in words, its page and its list. `ToolTable` joins the lists of the parts and names every id and every kind that two
   tools claim, and a test asks that there is none.
4. **What is chosen opens the tool that owns it.** Escape chooses nothing, and a second Escape shows the list of all tools.
5. **The list of the elements is a view of its own.** An upright picture has room beside it, so the list stands there. A wide
   one has none, and the list comes last on the page.
6. **A part opens an edit for another part as a desk** (`EditorDesk`): the shared tools, the picture with its handles, the
   playhead, the steps back and the moment when everything is saved. The recorder part fills `EditorParts.openDesk` when the
   app starts. The window that shows the desk joins the tables.

## Considered

- **A simple page for a clip, with the recording editor behind a key.** The owner refused it. He wants the same hand in both.
- **Copies of the pages in the clips part.** Two sets of 78 controls drift apart.
- **The join of the tables in the host** (`Host/EditorTools.swift`, as the plan had it). The host links only
  `GenesisKitBase`, so that a build without parts stays small, and it cannot name an `EditorTool`.
- **The playhead as a value of the context.** Every page would draw 30 times a second. The context has the clock.

## Cost

- The clips part shows views of the recorder part, and two writers change one edit file. They meet through the watch of that
  file, and the window waits for `saved()` before the other one writes.
- In that window there is no recorder service, so every change is one command of `tools recorder apply`.
- The classic look keeps its ten tabs. Its views and the new pages share the controls, so a changed control is in both.
