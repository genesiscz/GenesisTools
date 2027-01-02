---
status: Accepted
date: 2027-01-01 22:20
---

# The readers of a movie are a library of the kit

The sensors behind `--clips-scan` (faces, text, motion, sounds, beats, the cut-out and the measures) lived in the part
`clips`. A second product measures videos and must build without the Clips window. A part never imports another part, so
it could not use them there. The owner asked for a place from which more than one Swift part can use them.

## Decision

1. **The readers are the library `GenesisKitVideo`** of GenesisKit. It knows nothing of Clips: it takes a request and hands
   over JSON lines or values. Any part and any app that takes the kit can link it.
2. **The part `sensors` is only the door**: a face takes its arguments, starts the library and writes its lines. The scan
   stays a process of its own, so a model that hangs or crashes takes no window with it. The face keeps its name,
   `--clips-scan`, its arguments and its lines.
3. **`clips` requires `sensors`**, so a build with Clips still scans. `requires` adds no code link.
4. **A new pass over a movie (a laugh, a face, a movement) goes into the library**, not into a product's part.
5. **A type becomes `public` when a caller outside the library needs it.** Today these are the requests and their lines.
6. **The app is built from a tree that has both the Swift target and the row in `parts.ts`.** A build lists in its
   manifest only the parts that the table of its checkout knows. Without the row, the new table would refuse every scan
   until the next build.

Main disadvantage: a product that needs one reader compiles all of them, and each new caller makes more types `public`.

## Considered

- **The product starts the face of Clips.** Rejected: the product could not build without Clips.
- **The readers stay in the part `sensors`.** Rejected by the owner: then only that one process can use them, and no window,
  preview or other app can call one directly.
