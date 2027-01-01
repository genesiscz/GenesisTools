---
status: Accepted
date: 2027-01-01 10:56
---

# The wake word is heard on this Mac only, behind a sound gate, and is off

A wake word means a microphone that stays open in a room. The dictation key opens it only while it is held.

## Decision

1. **The phrase is heard on this Mac only.** The listener's request always requires on-device recognition. A language
   without an on-device model cannot be picked. The words after the phrase go the way of the dictation setting: when
   that is Apple's server, the turn gets neither the sound the listener held nor the pre-roll of the dictation key.
2. **A sound gate stands before the recognizer.** Loudness alone decides whether recognition runs, so silence costs no
   recognition. A ring of a few seconds is the only sound held.
3. **No word from before the phrase leaves the listener.** The turn gets the held sound from the end of the phrase.
   The on-device recognizer gives the words' times only with its last result (a partial one carries zeros), so on a hit
   the listener ends the audio of the recognition and waits for that result, at most 1 s, while the ring goes on.
   Without a usable time the turn gets the sound from the moment of the hit on: a word of the same breath can be lost,
   and none can leak. As a second safety the phrase, or its last words, is cut from the start of the turn's text, near
   spellings of the last word included, before the text reaches the pill, the history or the state that the owner
   shares with other processes. The same phrase further on stays, with the words before it: the person dictates them.
   The turn's recognizer gets the phrase as a contextual string.
4. **What is written.** The listener writes no sound and no word to disk, to a log or to another process. Its status
   (off, resting and why, listening, heard) goes to `state.json` and the log. A turn it started is an ordinary
   dictation turn from there: its text, without the phrase, is shown, shared through `state.json` while it runs, and
   kept in the dictation history.
5. **Off by default.** It rests with the microphone closed while another process records (also another face of
   GenesisTools: `--mic`, a meeting, the recorder), while Voice Notes records, while the screen is locked or shows the
   screen saver, while the Mac or its screens sleep, while a dictation turn runs, and on battery unless the user says
   otherwise. When the microphone does not open, when recognition does not start or fails four times in a row before
   it gave words for ten seconds, or when macOS changes the audio engine, it rests, says why, and tries again with a pause that doubles
   up to 60 s.
6. **It does not rest while the Mac speaks.** There is no cheap sign of it: `tools say` keeps a log of its calls, not a
   live state (a speaker that dies leaves its row "started"), and the app itself synthesizes no speech. A spoken
   phrase can therefore start a turn.
7. **It does what the dictation key does**, through the same function, in the process that owns that key. It adds no way
   to send anything. With no key to let go, silence ends the turn.
8. **A recorded file can be run through it**: `GenesisTools --wake-file <file>` prints numbers only, never the words,
   and refuses without the Speech Recognition grant instead of asking.

## Considered and rejected

- A keyword model of another vendor or an open one: a new dependency and model files, for one phrase that Apple's
  recognizer already hears.
- The recognizer running all the time, with no gate: it costs processor time in a silent room.
- A listener in the settings window's process: the turn belongs to the dictation owner, and the sound of the same breath
  would have to cross processes.
