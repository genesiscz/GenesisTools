---
status: Accepted
date: 2026-12-28 13:42
---

# A shot of the Studio is a scene as data: a place, actors and a camera

The Studio drew a shot with one of twelve drawings, each a slide on a plain ground: round badges, two arrows, a slider. Two
whole scripts looked like icon slides, with the lower half empty and the same pink ground five times. A new drawing for each
sentence is no way out, because a writer (a model) can only choose what is there.

## Decision

1. **A scene is one more drawing, with the id `scene`.** Its values name a place, up to eight actors with their acts, one
   movement of the camera, labels, and at most one plain drawing in front (`board`). So everything that knows drawings (the
   proof key, the parts on the disk, the sounds, the window, the agent door) knows scenes without a change. The twelve
   drawings stay, because videos use them.
2. **Three tables, one file for each entry:** `scenes/places` (a class with layers and named spots), `scenes/actors` (a class
   with a body, a face and a `paint`) and `scenes/acts.ts` (what an act does to the state of an actor). The guide of the
   writer is made from these tables, so a new place is a file and a line, and no prompt changes.
3. **A place has named spots and no numbers.** A model puts an actor "on the water, left", never at x 250. A spot carries its
   depth, its size, whether one stands or floats there, and what stands in front of it. No spot of a plain view is behind
   the captions (a test).
4. **Time is a second of the shot or a word of the sentence.** `{ "word": 5 }` follows the voice. The key of a part holds only
   the words that the scene waits for, on whole frames, so another voice draws only what it moves.
5. **The state of an actor is a pure function of the time.** Carrying, pushing and following are worked out from the acts of
   both actors for each picture, so a still at any moment is the picture of the movie.
6. **Code plays a scene before anybody sees it** (`scenes/check.ts`): ten looks a second for faces behind captions, behind
   others, under a label or cut by the edge, labels that flash, more than three at once, and 2.5 s without an event. The
   writer gets each fault as a sentence. What stays after the last try is mended without touching what the actors do.
7. **Every text and number of a scene is in `says()`,** also the floors of a tower and the percent in a glass, so the check
   of ADR 0144 holds them against the pages. Only the camera is looks.

## Considered

- **More drawings of the old kind.** Rejected: each one shows one thing, and the video stays a row of slides.
- **Free coordinates for the writer.** Rejected: a model places things over captions and over each other, and nothing tells it
  which layer is in front.
- **A picture per layer, moved and scaled.** Rejected for the layers: a scaled full layer takes 6.5 ms and gets soft, a flat
  shape drawn anew takes 0.5 to 1.5 ms and stays sharp. The sky behind everything does not move, so it is painted once.
- **An animation library or a web page as the renderer.** Rejected: a second look, a browser in the build, and no pure still.

## Cost

A picture of 1080x1920 takes 5 to 11 ms of one core (median of 25 shots 8.4 ms, measured on 2026-12-28 on an M4 Max at a load
of 20), a slide takes 6.3 ms. That is 3 to 7 times faster than real time, and the ten times that were wished are not reached:
nearly all of it is the filling of large shapes. About 6,000 lines are new. A person who edits a scene by hand edits JSON,
because the window has no editor of its own for it.
