---
status: Accepted
date: 2027-01-01 09:21
---

# The wake word is heard on this Mac only, behind a sound gate, and is off

A wake word means a microphone that stays open in a room. The dictation key opens it only while it is held.

## Decision

1. **On this Mac only.** The listener's request always requires on-device recognition. A language without an on-device
   model cannot be picked. A turn that the user set to Apple's server gets none of the sound the wake word heard.
2. **A sound gate stands before the recognizer.** Loudness alone decides whether recognition runs, so silence costs no
   recognition. A ring of a few seconds is the only sound held. Nothing is written to disk, to a log or to another
   process.
3. **Off by default**, and it closes the microphone while another app uses it, while the screen is locked or asleep,
   while a dictation turn runs, and on battery unless the user says otherwise.
4. **It does what the dictation key does**, through the same function, in the process that owns that key. It adds no way
   to send anything. With no key to let go, silence ends the turn.

## Considered and rejected

- A keyword model of another vendor or an open one: a new dependency and model files, for one phrase that Apple's
  recognizer already hears.
- The recognizer running all the time, with no gate: it costs processor time in a silent room.
- A listener in the settings window's process: the turn belongs to the dictation owner, and the sound of the same breath
  would have to cross processes.
