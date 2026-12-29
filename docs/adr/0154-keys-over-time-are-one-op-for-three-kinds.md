---
status: Accepted
date: 2026-12-28 23:17
---

# Keys over time are one op for texts, layers and zooms

A text and a layer had a path: places that an effect measured in the movie, for a thing that follows something. A person could not
set one, nothing could fade, grow or turn, and a zoom only came and went.

## Decision

1. **A key holds place, size, opacity and turn, and says how it is reached** (`src/utils/recording-editor/keys.ts`): softly, evenly
   or at once. What a key leaves out is the thing's own value, so an old edit reads as before. `keys.cases.json` gives the engine
   and the app the same numbers.
2. **Three ops serve all kinds**: `key`, `unkey` and `moveKey`, by the id of the thing. The words are the ones of the kind (`size`,
   `width`, `scale`). Two keys within 20 ms are one, because a playhead stands on a frame.
3. **Once a thing has keys, every change by hand is a key at the playhead.** A plain new place in the op of the kind ends the
   movement, as it did, and a plain size, opacity or turn takes that word out of the keys.
4. **A measured path stays apart from keys by hand** (`MotionTrack.isByHand`): it has many places, and says of none how it is
   reached. It shows no dots, and a new place by hand ends it.
5. **A zoom has keys inside its two ways.** It still grows and goes back as its page says, and the keys say how close it is and
   where it looks between them.

## Considered

- **A track per value** (one for the place, one for the opacity), as an editor for animation has it. Rejected: a person says "here it
  looks like this", four lanes for each thing would fill the timeline, and the edits on disk have one track.
- **An op per kind** (`textKey`, `layerKey`, `zoomKey`). Rejected: three times the same rules, and an agent would have to know the
  kind of an id.
- **A mode that records keys**, on or off. Rejected: the first key of a thing is that mode, and nobody can forget to leave it.
- **Free curves between keys.** Left out: the three eases that the engine has are in every page already.

## Cost

A value that one key says stands in every key of the thing, so a new size at one key does not reach the others. The own value of a thing
with keys is seen only where no key says it.
