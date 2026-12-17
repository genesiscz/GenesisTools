---
name: notes
description: Read Apple Notes with their pasted images using `tools notes`. Use whenever the user points at an Apple Note ("my note", "the note called X", "feedback in Notes with screenshots"). Never read a note with osascript `plaintext of note`: it drops every image and leaves a U+FFFC character. Triggers on "apple notes", "read my note", "screenshots in my note", "note with images".
---

# `tools notes`: Apple Notes with the images

`osascript` `plaintext of note` returns one U+FFFC where each pasted image was. You miss every screenshot. Use `tools notes`.

```bash
tools notes list --query "<text>"                 # id, title, folder, modified, attachment count
tools notes show "<title|id>"                     # text with [image N: <abs path>] markers on the originals, writes nothing
tools notes export "<title|id>" --out <dir>       # the same text, images copied to <dir>, markers on the copies
tools notes show "<title|id>" --since 2026-12-08  # only the part with newer attachments
tools notes show "<title|id>" --from-line 40      # from a line of the note text
```

- Read each `[image N: path]` file with the Read tool. The marker sits where the image sits in the note.
- Use `export` when the files must leave the Notes container (to attach them, or when reading the original fails).
- Order comes from the note body, not from creation time.
- If `list` or `show` fails or returns nothing, run `tools macos permissions`: Full Disk Access may be missing.
- It never changes Notes.app. Only `export` writes, and only into its output folder. Full reference: `tools notes --readme`.
