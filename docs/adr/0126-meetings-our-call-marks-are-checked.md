---
status: Accepted
date: 2026-12-22 22:59
---

# A recording checks its own speaker marks, and keeps the shape of the call window

Our recorder reads from the call window who speaks and who is muted. The reader was built from synthetic windows, and
no real call had proved it. The proof was a command that a person had to run during a call. Nobody runs such a command,
and when a call app changes its class names, the marks stop without an error.

## Decision

1. **Every recording keeps the shape of the call window by itself** (`evidence/call-window-shape.json`): at most 8 trees
   and 2 MB. One at the start, one at the first mark, up to four while the call is heard and nobody is marked, and up to
   two of a window in which the reader finds no call. The last two kinds are what a repair needs.
2. **Nothing of the window's text reaches the disk.** `TreeMask` replaces every word that is no word of the call app,
   also inside a class name or an id ("avatar-alicesmith"), and leaves out every attribute that it does not know. The raw
   trees stay in memory, and each write masks all of them again: a later tree can show that an earlier class name holds a
   name. Words of code ("frame", "avatar") stay in class names, because a mark with a hole in its name cannot be found.
3. **While nobody is marked, the reader counts each class name with and without speech.** A new mark is there while the
   call is heard and gone while it is silent, so it comes first in the list. A tree alone does not show that.
4. **The reader keeps the loudness of both sides, one character a second** (`evidence/call-window-runs.json`). The levels
   that a recording had were one tenth of a second in thirty, too few to compare with marks. The same file says which
   ax-tool read, why it failed, and which apps used the microphone while no call was found.
5. **The check is a pure function with five verdicts:** `works`, `gaps`, `silent`, `unread`, `no-call`. It never says
   `works` without proof: no sound, or a call that nobody heard, is `gaps`. An app that is not known is `unread` with
   its name.
6. **It runs after each recording, and again in the engine's job,** when the speech is measured and another source may
   have marks. The job saves the result. The command (`meetings sources check`) reads the files, checks again and writes
   nothing, so a better check also judges old recordings.
7. **The trees go away with the pictures** (`capture.retentionDays`). The check does not need them.
   `sources.recorder.observe.keepShape` turns them off.

## What the sound can prove

Six real calls, with the marks that Wispr Flow had read and the loudness of our own tracks (2026-12-22): at most 3 % of
the speech had no mark, and at most 3 % of the marked time was silent. The limits are 15 %.

Then the sound was moved by five minutes, so every mark was at a wrong time. Three of the six calls looked worse: 7, 32
and 36 % of the compared seconds were wrong. The other three stayed under 5 %, because somebody spoke almost all the time.
So the check makes the same comparison with moved sound (`numbers.control`), and when that is as good, the text says that
the sound does not prove each mark. Only a second source compares the names.

## Rejected

- **The masked tree of every reading.** One tree of 3,000 nodes is about 275 KB, and a call has 3,600 readings an hour.
- **A mask that knows only the names of the people list.** When the parser is broken, that list is empty.
- **The saved verdict as the answer of the command.** It is from the end of the recording, before a second source had
  its marks.
- **A list of known call apps for `unread`.** An app that is missing there would be lost in silence. A list of apps that
  only listen (dictation, recorders) shows its error: the check names an app that is no call.

## Consequences

- A reading of a window with 3,000 nodes costs about 0.5 ms more. A write of 8 such trees takes about 70 ms, at most about
  ten times in a recording.
- A class name that holds a word of a message, and no word of code, is masked. A mark with such a name is found by its
  place in the tree and not by its name.
- A process without a bundle id is taken for a command line tool, so a call in a terminal program reads as `no-call`.

## The time between two calls is not a gap (added 2026-12-26 05:59)

The reader writes no row while it looks for a call. So a break between two calls in one recording looked the same as a
call that nobody read, and the check said that the window was read for a part of the time only.

The run of the reader now keeps the stretches of looks at which no app that can hold a call used a microphone
(`noCall` in `call-window-runs.json`). The check leaves those seconds out, unless the Mac played speech in them: an
app can give the microphone back while a call still runs. A run from before has no such list, and its time without a row
stays not read.
