---
status: Accepted
date: 2026-12-28 13:59
---

# A yes belongs to what is heard and to every file

ADR 0144 made a movie of the Studio known by its bytes. A second judge went around it from other sides. The voice said the
opposite of a green sentence. A voice of macOS went out as music, in a copy with 8 more bytes, and in a voice-over. A film under
a shot was exchanged after the yes. The green sign stood at "more dense" while the page said "less dense". Each of them had a
small repair of its own, and each repair would have left the next side open.

## Decision

1. **A yes to a sentence names everything it stands on** (`proofKey`): the written words, the spoken words, the claims, the
   quotes with what the pages say around them, what the pictures tell, the content of every file in it (own recording, film,
   found picture), and a sentence beside it that takes it back. The check answers the key, the yes carries it, and a yes for
   another key is refused. So nobody says yes to words that changed under his finger.
2. **A yes to the movie names everything beside its sentences** (`extras.ts`): the music, the made pictures and every change of
   the edit with the content of the files that it plays. One click after he watched it, and a new one after any change.
3. **The terms of a voice belong to its sound.** Every voice that a program makes here is remembered by an acoustic print
   (`sound-print.ts`, `ai/media/voices/`). Every file that is posted, added as a clip, taken as music, played by an edit or
   called an own recording is compared with them. A hit carries the licence and the label "made by AI" with it. When the voice
   was made for a video of the Studio, the file is a changed copy of that video and needs the eyes of a person.
4. **Green is a whole sentence of the page.** Both texts have the same words and amounts in the same order. Only articles and a
   round word before a number ("about") may be missing. Every other word more or less, also a small one, is for a reader. The
   sentence before and after it may not take it back.
5. **What code cannot compare says so** (`open`): an unknown unit, "500.000", a number that a page sets apart without a name for
   it, a formula, a worked out sum, an own recording. It is no fault and never green.

## Considered

- **A list of small words that count.** That is what failed: the list had "never" and not "less". Now the list names the words
  that do not count: six in English, and six more right before a number.
- **Refusing music with a voice in it.** Nobody can tell a song from speech without listening, so a person says yes once.
- **Only the hash of a file.** 8 more bytes make another file.
- **A model that hears whether a voice is synthetic.** It guesses, and it cannot say which licence the voice has.

## Measured, 2026-12-28

- 148 pairs of a page and a sentence, their right answers written before the code: 25 and 11 wrong greens before (English,
  Czech), 0 now. 5 and 6 right sentences wait for a reader. 68 more pairs written afterwards: 0 wrong greens, 3 yellow.
- Prints of 10 voices of macOS against 300 clips and voices of people (162 minutes): at most 8 equal pairs, 14 are needed. 80
  copies (other encodings, louder, 20 dB quieter, cut, under music): 78 found. The two others are the word "Hello" cut to 0.3
  seconds and under music as loud as itself. 0.3 seconds of work for a minute of sound.

## Cost

Every yes from before this change ends once, because its key names less. Nearly every sentence of a Czech video with English
pages stays yellow. A changed edit needs one more click before a post.

## Not covered

- A voice that somebody makes outside of these tools is in no list. As music, as a voice-over and as an own recording it still
  needs the yes of a person.
- A copy that plays faster or in another pitch: 11 of 20 were not found at 4 to 5 %.
- A copy without its sound.
- A program on the same account that writes the files by hand.
