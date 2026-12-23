---
status: Accepted
date: 2026-12-23 07:58
---

# A voice that holds two people is taken apart by the sound of its turns

The grouping gives each stretch of ten seconds up to three voices and then joins the voices of the whole recording. A
person who says a few sentences in a long meeting can end up inside the voice of somebody else. The voice then has one
name, and no rule about names can repair that: the witnesses name the bigger part, and the smaller one is wrong at the
same percentage.

It is not rare. Each voice with enough long turns was split into the two halves that fit its turns best. Of 155 long
voices 22 have halves with a cosine of 0.65 or less. People had named lines by ear in ten of those, and eight of the ten
hold two people. One voice of a colleague was 13 % somebody else.

## Decision

1. **`sortVoices`** (`src/meetings/lib/engine/diarization/VoiceParts.ts`) runs after the detection and before any line
   takes a voice. It hears the first six seconds of every turn of 2.5 seconds or more, with the model that grouped the
   voices.
2. **A turn that is clearly nearer to another voice moves there**, by the numbers of a line
   ([0129](0129-meetings-a-line-is-judged-by-its-own-sound.md)): a cosine of 0.5 to a voice of 30 seconds or more, and
   nearer than to its own by 0.1.
3. **A voice with 24 such turns or more is split in two.** The smaller half has at least five turns and a tenth of them.
   It becomes a voice of its own when the halves have a cosine of 0.65 or less and its turns hold together (0.65 to their
   mean). Turns that do not hold together are noise, or several people at once.
4. **The smaller half joins a voice that the recording has already**, when it has 0.6 to it and is nearer to it than to
   the other half by 0.05. The halves may then be as near as 0.7.
5. **A turn too short for the model follows the nearest turn of its voice**, within 10 seconds.
6. **The people still set the most voices** (`sortedVoiceBounds`): one more than the seats of the side. On the call
   everybody who joined counts too, because seats name only the people whom somebody wrote down. In one meeting the seats
   had three people on the call and seven had joined, so the voice of a fourth one stayed inside another.
7. **The detection itself is kept as it was heard.** The sorted voices stand beside it (`evidence/sorted-voices.json`)
   with the digest of the detection and of the rule, so a change of the rule needs no new detection. A comparison between
   meetings ([0123](0123-meetings-a-changed-voice-reaches-other-meetings.md),
   [0128](0128-meetings-one-question-for-a-voice-of-several-meetings.md)) reads the sorted voices.
8. **Only the modes that name whole voices do this**, because the others read no voice of a line.
9. **A name goes away with its voice** (`retireGoneVoices`). A later run can hear other voices, after this change or with
   new seats, and it says nothing about some lines. Such a line kept the guess of the earlier run, for a voice that no
   longer exists. Now a run that heard the side again sets these guesses aside, and they come back when a run hears the
   voice again. A guess with another reason beside the voice stays, and so does every decision. In the first four meetings
   that ran again, 24 of 2,482 guesses went away.

## Results

On 91 recorded tracks of the 48 judged meetings of [0129](0129-meetings-a-line-is-judged-by-its-own-sound.md) (the Mac,
2026-12-23) 11 voices are taken apart, in ten meetings. The new voices have 32 to 451 seconds.

- In four meetings the new voice is near the samples of one colleague (0.79 to 0.86). In three of them the rest of the
  voice is near those of another one (0.75 to 0.85).
- Three judged lines became right through it: one of 7 December (it had the name of the bigger part at 60 %), one of 23
  November (87 % for the wrong person), and, with everybody who joined the call counted (decision 6), one of 25 November
  (87 %). In that last meeting 31 lines have the name of the fourth person now, whom the call window had marked.
- One line of 11 November had the right name at 48 % and has none now.

## Rejected

- **A start from the lines that people named** (seeded groups): measured, no gain, and it needs answers.

## Consequences

- A person with two very different sounds (a headset, then the loudspeaker) can become two voices. Both can still get
  the same name, because a name is given to each voice.
- A voice of two people under the limits stays one, and the lines show it by a low nearness.
