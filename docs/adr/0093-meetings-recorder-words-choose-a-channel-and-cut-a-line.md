---
status: Accepted
date: 2026-12-22
---

# The words the recorder wrote per channel choose a channel for a guess, and cut a line that two people share

The recorder writes the microphone and the call down by themselves. The engine read only the times and the channel of
these segments, never their words. Two gaps came from that.

- A line whose segment times and sound disagree has no channel (`channelFor` answers `mixed`).
  [0092](0092-meetings-energy-moves-segments-and-chooses-a-channel-for-guesses.md) lets a clear sound choose one for a
  guess. On seven benchmark meetings 459 of 850 such lines were still blank and heard on no channel.
- The transcript of the source joins short turns. In 86 lines of a blind replay a person in the room and a person on the
  call both speak, and the whole line shows one name.

## Decision

### The words choose a channel, for a guess

1. **The words judge first, the sound second** (`guessSideFor`). A line counts for a channel by the share of its words
   that the near segments of that channel hold, in order (`channelWords`). A clear answer is 60 % on one channel and 30
   points more than on the other. At least 3 words are needed.
2. **When clear words and a clear sound disagree, the line is not heard.** No hearing is better than a wrong one.
3. **The way is the one of 0092 and nothing else changes.** The hearing stands in `energyHearings`, so it teaches no
   voice, supports no applied name and mutes nobody. `Hearing.channel` and `evidence.chosenBy` name the source, `words`
   or `energy`, and each source has its own measured factor (`CHANNEL_CONFIDENCE`): 0.96 and 0.92.

### The words cut a line, where the sound shows it too

4. **`channelCut` gives the word and the second where the other person starts.** Each part needs 3 words that only its
   own channel wrote down, at most 1 word may contradict the cut, and the sound must move from the first channel to the
   second. Among equal cuts the one after a sentence end wins.
5. **It is one more source of the cut of [0078](0078-meetings-voice-turns-cut-a-line.md)**, placement `channels`.
   Each part is heard on its own channel. Its name is the only person of that seat, else the name of the voice that
   speaks most of the part. The line keeps its index, and the parts are `segments` of its one range, so no journal
   entry, ledger row or saved question moves.
6. **The cut takes the place of any one name of the line**, also of an applied one, because one name is wrong for one of
   the parts. The parts are guesses for review. A line keeps its one name when a part has no name or both have the same,
   and when a person or an agent stated a name that the cut does not hear.
7. **It can be undone, and turned off.** A rejected cut is never made again on that line. A name that a cut replaced
   comes back when a later run makes no cut (`evidence.retired: "channel-cut"`). `words.cutLines` (global and per
   project) is `on` in the mode that names whole voices, and `off` in the others.

## Results

The scripts and saved results are in the local folder `experiments/2026-12-22-p14/` of the meetings benchmarks. All ran
on the Mac.

**The channel of a line** (`item1.ts`, seven meetings, 850 lines without a channel). Sound alone leaves 578 of them
open. Words first leave 329 open: words choose 368, the sound chooses 153, and 12 are refused because the two disagree.
Of the lines without a name, 459 were open and 248 are.

**How often each source is right** (`policy.ts`, lines with a certain channel). Clear words are right on 107 of 111
lines (0.96) and clear sound on 74 of 80 (0.92).

| Lines, words clear, a person said who spoke | By ear, right / wrong | By the record, right / wrong |
|---|---|---|
| No channel by segments and sound | 2 / 1 | 7 / 1 |
| Not the owner's own voice | 28 / 1 | 186 / 3 |

**The cut** (`cutcheck.ts`, 26,469 lines). 403 lines are cut. For 348 of them a rule that reads only the words gives the
same word. 52 cuts stand in the middle of a sentence. With the segments moved by three minutes, 19 cuts are left: that
is the rate by chance.

**A blind replay of the seven meetings** (`replay.ts`, `sample.ts` and `finish.ts score`, commit 1f19be016a against
2defb77e5c). The newer commit also holds 0094, 0095 and 0096, so the table is the sum of all of them. The words and
the cut make the change in the first four rows.

| Seven meetings | Before | After |
|---|---|---|
| Lines without a name | 1,022 | 794 |
| Of these, lines without a channel | 539 | 334 |
| Lines shown in parts | 0 | 127 |
| Lines of two people with one name | 125 | 30 |
| Truth by ear, right / wrong / no name | 114 / 6 / 1 | 115 / 6 / 0 |
| Truth by the record, right / wrong / no name | 179 / 40 / 24 | 185 / 41 / 17 |
| Questions | 21 | 19 |

Of the 127 cut lines, the words of the segments support 119, contradict 1 and leave 7 open. The cut took the place of 7
of 681 applied names, and no other applied name changed. The record truth here leaves out each line that only a copied
answer named.

## Rejected

- **Trust 1 or 2 words.** On lines whose channel is certain, the clear words name the other channel on 93 of 782 lines
  of 1 or 2 words, on 39 of 779 of 3 to 5, and on 18 of 3,852 longer ones.
- **Let the words change `channelFor`.** A certain channel gives samples and applied names. Truth covers too few lines
  without a channel to prove the words for that.
- **One factor, or a flag beside `channel`.** The two sources are right at different rates, and a third source would need
  a second flag.
- **Cut where only the words show two people.** With the segments moved by three minutes, words alone still find cuts
  by chance. With the sound as second witness 19 of 403 are left.
- **Cut with two words in each part** (measured on the 365 lines judged by ear, 2026-12-22). Of the 101 lines where a
  person heard both sides, two words cut 4: three with several people and one with a single person, which gets worse.
  Three words cut one of them, and it is right. On all 18,723 lines of these meetings two words make 57 more cuts, and
  15 of the 290 are still there with the segments moved by three minutes. With three words 1 of 233 is.
- **Cut by the sound or by the diarizer's turns alone.** Neither knows the word. A cut by the share of time stands in the
  middle of a sentence on most of these lines.
- **Give each part its own line.** Everything that a meeting saves is keyed on the source line.

## Consequences

- A line where only the words show two people keeps one name.
- The part of a voice that nobody can name is not shown: the line keeps its one name.
- The answer "several voices" uses the same cut (`splitQuestion`). Where `channelCut` refuses a line, the words of the
  parts still follow the share of the time.
