---
status: Accepted
date: 2026-12-31 18:43
---

# A text says how it is spoken, in one syntax for every voice

A voice-over sounded alike from the first sentence to the last, with gaps that nobody asked for. The owner wanted a syntax
in the text for cadence, pauses and emotion, controls for it in the windows, and a way for an agent to find it. Each
engine that we have takes something else: xAI has tags around the words, ElevenLabs v4 has words in square brackets, its
older models have one break tag, macOS has commands in double brackets, and the local model has numbers beside the text.

## Decision

1. **One syntax, in square brackets**: `[pause 0.5s]`, `[tight]`, `[slow]`, `[very sad]`, `[normal]`, and `*word*` for a
   stress. It is read once into plain data (`src/utils/ai/cues/read.ts`), and one table names every cue
   (`catalog.ts`). The terminal, the windows and the writer of scripts read that table.
2. **An engine says how it performs a cue** in `AITextToSpeechProvider.cues`. `marks`: it gets the whole text with its own
   marks in it. `takes`: each stretch is a take of its own, and we put the takes together with the pauses. An engine that
   says nothing has the pauses, because we make them.
3. **All speech goes through `speechEngineFor`, and that wraps every engine.** No caller knows of cues, and a text
   without one goes to the engine unchanged.
4. **What a voice cannot do is left out and said** in `TTSResult.note`. A word in brackets that is no cue is read aloud, as
   before, and the note names it. "[INFO]" and "[1]" are no cues and make no note.
5. **The local model gets measured doses.** `zonos3/cues.ts` holds how much of a control each cue is, from 276 takes. The
   file that follows them has 205 KB and is loaded by itself at the first cue. It is a part of its own, so a voice never
   stops because it is missing.
6. **A caption never shows a cue.** In a video that is made from a script the cues stand in `sayAs`. Whoever writes one
   into `say` means the voice, so it moves there. A yes to a sentence stays when only a cue changes, because the words are
   the same.

Main disadvantage: a text with cues is spoken in several takes by the local model, so the melody of a sentence does not go
over a cue that stands in its middle. The rules that an agent reads say so.

## Considered

- **SSML.** Rejected: nobody writes it by hand, ElevenLabs v4 and the local model do not read it, and one missing bracket
  makes the whole text invalid.
- **The marks of each engine as they are.** Rejected: a script would have to be written again for another voice, and a voice
  that does not know a mark reads it aloud.
- **A stress for the local voice, by its control or by capitals.** Rejected for now: in 96 takes the control
  moved a word by less than a semitone and by 2 dB at most, and not more with a higher dose. A word in capitals sounded
  like its spelled letters in 8 of 24.
- **Fields beside the text, one mood for each sentence.** Rejected: a pause and a whisper belong to a place in the text, and
  a text can be copied to another tool while fields cannot.
