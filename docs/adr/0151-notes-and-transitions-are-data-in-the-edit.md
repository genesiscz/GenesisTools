---
status: Accepted
date: 2026-12-28 18:50
---

# Notes and transitions are data in the edit

A video made of many clips says who plays and who made the clip, in a note that comes and goes, and it goes from one clip to
the next. The owner showed the note he likes: a dark plate, a yellow bar on its left, a fat name and a smaller line under it.
The editor could draw none of that. Every line of a text had the same letters, a box had no bar and moved with its letters, and
a transition was one of three names that Swift knew.

## Decision

1. **A note is a text with a look** (ADR 0142), not an element of its own. The look got a few optional fields
   (`src/utils/recording-editor/text-look.ts`):
   - `rows`: what is different in the letters of one line, up to four. Row i is line i as it was typed, also when that line is
     broken. A line after the last row looks as the last row.
   - `box.bar`: a strip of colour on one side. It is there too when the box has no opacity, so a name with a line under it is
     the same thing without a plate.
   - `box.come` and `box.leave`: the box comes and goes apart from its letters, its bar first. Everything leaves the way it
     came, backwards: the last line, the first line, the plate, the bar.
   - `from`: the style of the library and its revision that this look is a copy of.
2. **An old look has none of these keys and is drawn by the code that drew it before.** Swift takes the new path only when a box
   has a bar, a way of its own or a paint for each row.
3. **Letters on their way are seen only inside the plate that is open so far**, or beside the bar when there is no plate. So a
   name rises out of the plate's edge, and the closing edge cuts it off.
4. **A transition is two sides of numbers** (`transitions/`): how the leaving and the coming picture fade, move, grow, turn and
   blur. Swift draws the numbers and knows no transition by its name. The three old kinds are rows of that table.
5. **A row of either table is one file** (`looks/notes/<id>.ts`, `transitions/<id>.ts`), and the index is generated.
6. **The room of rows and a bar is worked out in both languages** from the same fixture, as ADR 0142 says in point 5.

## Considered

- **A note as its own kind of element.** Rejected: a second way to draw text, and no tool that moves, times, keys or styles a
  text would know it.
- **A name for each transition in Swift.** Rejected for the reason of ADR 0142: a new look would be new code in two languages.
- **A new way to leave, "sink".** Rejected: an older app cannot read an edit with a word that it does not know, and it can read
  one with a key that it does not know. Letters whose box leaves by itself go back instead.

## Cost

- The layout of rows stands in two languages, and the fixture is written again after each change
  (`bun scripts/recorder/write-text-layout-cases.ts`).
- An app that is older than this decision draws a note as a plain text, and it loses the new keys when it saves the edit.
- A plate that moves is drawn anew for each of its frames, because its round corners stand on the moving edge.
- The leaving side of a transition is a still picture, so a long and slow one looks frozen.

## Not covered

The opacity of a box is mixed in linear light, as everything in the renderer. A black plate of 0.92 looks on snow as 70 % does in
a drawing tool. The numbers of the library take that into account, and a person who types 70 sees a lighter plate than he
expects.
