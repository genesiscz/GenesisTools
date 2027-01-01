---
status: Accepted
date: 2026-12-28 07:37
---

# The look of a text is data in the edit, and the place it follows is another choice

The recording editor drew a text in two ways (on a plate or plain) and captions in three (`captionsStyle`). A new look
meant new code in Swift and a new value in two schemas. The clips need many looks, the owner's own ones too, and an
effect has to know how much room a text takes before anything is drawn.

## Decision

1. **A look is one object** (`TextLook`, `src/utils/recording-editor/text-look.ts`): letters, fill, edges, shadows, glow,
   box, how the words come and go, what happens to the word that is said, to the strongest word and to a shout, and the
   colours of two speakers. Swift draws whatever stands there and knows no look by its name.
2. **The edit holds the looks that it uses.** `project.looks` maps an id to a look. A text names one with `look`, the
   captions of the editor with `captionsLook`. When a text names a look of the library, the operation copies the row into
   the edit. So an edit keeps its picture when the library changes, and the app needs no copy of the library.
3. **The library is rows of data** (`looks/<group>.ts`), 33 of them. A person's own style is a look in a file of the
   clips (`caption-styles.json`) and travels the same way.
4. **Old edits look the same.** The loader turns `captionsStyle` into a look with the same colours and motion, in
   TypeScript and in Swift. `style` of a text stays and is used while the text names no look. The old karaoke keeps its
   own drawing path, because its glow could not be repeated to the pixel.
5. **The room of a text is worked out twice, by the same steps on the same numbers.** `text-layout.ts` and
   `TextCardLayout.swift` read the widths and heights of every letter from `text-fonts/fonts.json`, and one fixture with
   made-up texts holds them together. An effect asks TypeScript; the app draws with Swift.
6. **Where captions stand is not a part of the style.** `follow` (in place, on the seam, under the face, beside the
   speaker, behind the head, in the free room) is a control beside `style`. The path is worked out for the whole clip and
   stands in the edit as keys (`text.track`), so the app follows no face by itself.
7. **When a word is said is measured.** Word times of a caption track are corrected from the sound
   (`src/utils/audio/word-times.ts`), without a model.

## Considered

- **One more `captionsStyle` value for each look.** Rejected: 33 values with their numbers inside Swift, and nobody could
  change a colour.
- **A name only, and the library in the app.** Rejected: an edit would change its picture with the next version of the
  app, and an own style would have nowhere to stand.
- **Captions drawn in HTML and laid over the movie** (as several clip tools do). Rejected: a second renderer beside the
  editor's own, a slower export, and an effect still could not ask for the room of a text.
- **`follow` inside the look.** Rejected: 33 looks times 6 places, and a style would jump when a clip has no face.
- **Swift asks TypeScript for the layout, or the other way round.** Rejected: a preview draws at 60 frames a second, and
  the clips have to work without the app.

## Cost

A change of the layout is made in two languages, and the fixture has to be written again
(`bun scripts/recorder/write-text-layout-cases.ts`). The bundled fonts add 24 files to the app. An app that is older than
this decision draws a text with a look in the old way.

## Not covered

The recorder's window has no controls for looks yet, and its grip round a text still has the size of the old plate.
