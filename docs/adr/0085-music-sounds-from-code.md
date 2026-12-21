---
status: Accepted
date: 2026-12-21 23:30
---

# Make the sounds of a track in code, and state their levels

`tools music` could write a drum and bass sketch only with 48 MB of downloaded drum files and a break that was cut
from a 1969 record. A score could not be shared without them, the break had no clear licence, and each hit was the
same file. Its mixes were set by hand with a gain per part, so a new patch or another file moved the whole balance.

A part therefore names a source that a program plays: `drum` strikes a modelled voice, `break` records four bars of
a drummer in one room, `singer` sings one ARPABET syllable per note, and an oscillator can read a wavetable. Every
source takes a seed and repeats sample for sample. The `sample` and `soundfont` sources stay for files of your own.

Levels are data. A part or a bus states with `trim` where its stem must land, as loudness or as a peak, after its
chain of devices and before its lanes. `palette.ts` holds sounds that are already mixed that way. The numbers were
set against the average spectrum of five released tracks, which `tools music analyze` prints for any file. A style of
`tools music song` is one file that writes notes over a shared arrangement and a row in the `STYLES` table.

Stems render on worker threads and are summed in score order, so the thread count never changes the sound.

The alternatives were a larger sample library, which keeps the download and the licence question, and a neural
generator, which needs a model, does not repeat, and cannot be edited note by note. The price of this design is that
the drums and the voice sound like good machines and not like recordings. A speech recogniser reads slow, low lines
from the voice alone, and it does not read them under full drums. The balance is judged by measurement, so a person
still has to listen.
