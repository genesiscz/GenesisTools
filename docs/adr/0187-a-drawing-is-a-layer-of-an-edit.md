---
status: Accepted
date: 2027-01-02 00:28
---

# A drawing is a layer of an edit

The film of Readout plays a movie beside its curves, shows a chosen moment again slowly, and puts the value with its error
next to it. The window shows the same curves. Both need curves, outlines, gauges, texts and a countdown that follow the
time of the movie, and outlines that stay on a face while the picture zooms.

## Decision

1. **The film is an ordinary edit of the recorder** with the layer kind `drawing` (`src/utils/recording-editor/layers.ts`). Its
   file holds marks with their values over time (`src/utils/recording-editor/drawing.ts`).
2. **One painter draws it everywhere**: `GenesisKitEditing/Drawing`, in the window, a still and the export.
3. **Every number arrives as text.** The painter formats nothing, so a film cannot show a value without the words that the
   tool gave it.
4. **`clips` names the clips that a layer shows in.** Layers stand in the time of the source, and a replay plays the same
   seconds again. A clip that is split keeps its layers in both pieces. It works for every kind of layer.
5. **`on: "picture"` puts the outlines on the picture**, through the same map that the handles of the editor use, so they go
   with every zoom, frame and crop.
6. **No operation makes a drawing**, and the editor offers no other file for it: its numbers belong to what was measured. A
   person can move, hide and delete it.

A silent replay needs no field: below 0.25 the recorder plays no sound, so what is only seen plays at 0.24.

Main disadvantage: a drawing covers the canvas, so a click on the preview does not select it. It is chosen in the list of
layers.

## Considered

- **A renderer of its own.** Rejected: decoder, captions, sound at other speeds and export exist once, and its film could
  not be opened in the editor.
- **A transparent movie as a layer.** Rejected: 82 seconds are about 20 GB of raw pictures, and no value could be changed
  without a new movie.
- **Shapes and texts that the editor has.** Rejected: a curve of 1,000 values would be 1,000 things to undo.
