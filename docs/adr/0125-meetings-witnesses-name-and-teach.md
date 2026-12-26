---
status: Accepted
date: 2026-12-22 23:27
---

# The facts of a meeting name its voices, and such a voice teaches the guesses of other meetings

A voice got its name from saved samples, from the words, or from a person. A meeting often knows more than that: the call
window marks who speaks, the list of people says who was muted or away, and the seats say who sat at the microphone. The
engine used two of these facts as weak guesses (the display of the call, [0088](0088-meetings-words-witness-and-agreement.md),
and the source's own names). So with an empty library nearly every voice asked "Who is it?", also the only other person
of a call.

## Decision

1. **One file for each witness, one interface, one table** (`engine/identity/witnesses/`). A witness is a pure function
   from the facts of a meeting to "this voice is, or is not, this person". The row in `registry.ts` says what it may do
   and holds its measured share. A new witness is one file and one row.
2. **What a witness may do comes from its measured share.** From 95 % of 15 or more judged voices it names alone. From
   80 % its name is a guess that asks. A test compares the table with these two limits.
3. **Two witnesses that rest on different facts and agree name the voice together**, and the percentage rises. Two that
   read the same fact count once: the source program builds its names from the call window, so `transcript` adds nothing
   to `one-speaker`. Two that disagree name nobody, and the question shows both people.
4. **`muted` and `not-here` only take a guess away.** An answer and a sure match with a saved voice stand against every
   witness.
5. **`left-over` only proposes.** It reads the names of the other voices, so it would carry their errors on. The lines
   keep their number, and the question says the name.
6. **A voice that the facts name for sure teaches**, as a whole voice of [0094](0094-meetings-whole-voice-of-an-answer.md)
   does: guesses only, worked out at each read, never in the library's file, and never support for an applied name. It
   stops when the seats, the people or the attendance of its meeting change, or when an answer gives the voice to
   somebody else. An answer about the same person comes first.
7. **A voice of the facts is compared only with voices of its own side.** In the first replay one such voice of the call
   named a stranger at a microphone, and 16 lines of one meeting became wrong.
8. **The first meeting costs one click.** When the facts name the person for sure and the library has no sample of them,
   the engine asks once: "This is the only voice at your microphone for 12 minutes. Is it you?" The answer
   saves the sound of the clip. Without a clean clip it asks nothing, because the answer would teach nothing. These
   questions stand after the open voices.
9. **One setting, `meetings.voices.witnesses`**: `teach` (the default), `name` or `off`, one value for every meeting. `off`
   runs exactly the code from before.
10. **Every place says the reason**: `meetings show`, the reason of each line in the window and in `rows`, the raw evidence and
    the question. A name that only a fact gives no longer reads "Sounds like".

`alone` never comes from the channel: it needs one person in the seats and one lasting voice at the microphone
([0090](0090-meetings-voices-at-a-shared-microphone.md)).

## Measured

25 meetings of the owner's store with 83 voices of 30 seconds or more, of which 48 were judged by ear. "Blind" counts the
voices that a person judged without a name on the page. The other judged voices are weaker truth, because the page
showed a name first. "Sound" counts voices without an ear that a sure match with saved samples names.

| Witness | speaks of | right by ear | of these blind | right by sound | may |
| --- | --- | --- | --- | --- | --- |
| `one-speaker` | 23 | 17 of 17 | 4 of 4 | 1 of 1 | name |
| `mostly-one-speaker` | 6 | 4 of 5 | 1 of 1 | | guess |
| `alone` | 9 | 3 of 3 | 1 of 1 | 4 of 4 | guess |
| `call-of-two` | 4 | 2 of 2 | | | guess |
| `owner-label` | 7 | 4 of 4 | 1 of 1 | 1 of 1 | guess |
| `transcript` | 13 | 10 of 10 | 2 of 2 | | guess |
| `muted` (pairs of a voice and a person) | 41 | 21 of 21 | 3 of 3 | 8 of 8 | take away |
| `not-here` (pairs) | 13 | 11 of 11 | 1 of 1 | | take away |
| `left-over` | 2 | none judged | | | propose |
| `left-over`, one judged name hidden at a time | 11 | 11 of 11 | | | |

**`one-speaker` is the only one that names alone, and 100 % is too good for it.** Its limits were chosen on these voices: at a
part of 0.80 it is right on 19 of 20, at 0.85 on 17 of 17. With the limits chosen without the tested meeting it is right on
20 of 22 voices, with two halves on 20 of 21, and with early against late meetings on 18 of 19. So a new meeting should
expect 91 to 95 %. The one wrong voice at 0.80 was a person who spoke from the account of somebody else.

**Blind replay in date order**, with the engine's own naming functions on the saved voices of these meetings and 296 judged
lines. Nobody answers a question in it.

| Library at the start | setting | right | wrong | no name | questions | long voices without a name |
| --- | --- | --- | --- | --- | --- | --- |
| empty | `off` | 208 | 16 | 72 | 73 | 23 |
| empty | `name` | 215 | 15 | 66 | 67 | 17 |
| empty | `teach` | 215 | 15 | 66 | 58 | 17 |
| today's | `off` | 250 | 18 | 28 | 49 | 11 |
| today's | `name` | 252 | 18 | 26 | 38 | 9 |
| today's | `teach` | 252 | 18 | 26 | 37 | 9 |

- No meeting has more wrong lines or fewer right lines with `name` or `teach` than with `off`.
- The aim was half of the voices without a name. It is 6 of 23 with an empty library and 2 of 11 with today's.
- `teach` names no line more than `name`. It asks less, because the guesses in later meetings become sure. That is
  why it is the default.
- 9 of the 25 meetings have no saved voice vectors. Samples and taught voices do nothing there, so the replay shows less
  of both than a new meeting would.
- A question is counted for each voice of a minute or more that is open or waits for a first sample. The engine
  asks fewer: it has a budget, and it asks for a first sample only with a clean clip.

## Rejected

- **`left-over` as a name.** It named one voice in the replay with an empty library, and the voice was right. But one judged
  line of it was a short answer of somebody else, so one line went from no name to a wrong one.
- **"I am Alice" in the words.** No transcript of the store has it with a name that can be used.
- **The first voice after somebody unmutes.** 4 of 13 were right.
- **Marks on voices at the microphone.** A mark comes up to two seconds late and stays, so it also falls on whoever
  answers in the room. None of the judged ones was right.
- **The only person who is not muted.** It spoke of one voice.
- **Somebody muted in the call while another voice speaks in the room.** It can be them, at the owner's microphone. It spoke
  of one voice.
- **A second voice of a person who has a name here already.** Two voices of one person had a likeness of 0.92, 0.36 and
  0.33, and two people had up to 0.65.
- **The only voice at the microphone is the owner, without seats.** 12 of 12 were right, but 0090 says why the channel is no
  proof of a person, and the rule for a shared microphone covers the case already.

## Consequences

- A meeting without a project neither teaches nor uses a taught voice, as with whole voices.
- A meeting from before this change teaches after its next run of guesses. Nothing hears a recording for it.
- A finish or a run starts again when another meeting that teaches changes during it, as with whole voices.
- A new fact in one meeting starts no run in another one ([0123](0123-meetings-a-changed-voice-reaches-other-meetings.md)
  looks at samples only).
- `left-over` does not see a name that only the words give, because the words are read after the facts.
- The people who mute or share one account are the weak point of the call window. A changed call app stops the marks, and then
  the witnesses that read it say nothing.

## Note, 2026-12-23 00:55: a meeting without a project teaches and guesses too

The first line of the consequences no longer holds. A voice that the facts of a meeting without a project name for sure
teaches, and such a meeting guesses from taught voices, always with the basis `everybody`
([0128](0128-meetings-one-question-for-a-voice-of-several-meetings.md) has the numbers). The side rule of point 7 holds
there too.

## Note, 2026-12-23 01:04: a new fact reaches the older meetings

The consequence "a new fact in one meeting starts no run in another one" no longer holds. After the run of a new recording,
and after a meeting got its project, the voices that its facts name are compared with the open voices of all other
meetings, by the rule for a shared voice (90 %, 0128). A meeting where such a voice shows another name or none compares its
kept voices again (`engine.otherMeetings`). No other run does this, so two meetings never start each other in turn. On the
owner's store 53 voices are named by facts, 57 voices of other meetings are open, and 8 meetings would run again.

## An answer and a fact for one person (2026-12-23 08:32)

An answer stood against every witness, and it also stood alone: the facts never touched it. A voice with one or two lines
that a person named shows 67 or 75 %, and it asks who it is. The same voice without any answer shows 95 % when the call marks
one speaker, and it asks nothing. So an answer made the engine less sure. Two real meetings asked for that reason.

**A fact that names the same person raises the number of an answered voice**, by decision 3. It adds nothing else: the
voice still teaches through its answers. A fact for somebody else changes nothing, as before.

## A call of two needs one voice of the call, and no lasting one at the microphone (2026-12-23 09:22)

`call-of-two` asked for exactly one lasting voice at the microphone. Since a line is also judged by its own sound
([0129](0129-meetings-a-line-is-judged-by-its-own-sound.md)), a doubtful line proves no voice, so a microphone voice with
few lines may no longer last. One real call of two lost its fact that way: the microphone held two voices of 79 and 57
seconds, and neither lasted any more. The call had taught the voice of the other person to a second meeting, and 245
lines there lost their name.

**The witness now needs somebody who speaks for 30 seconds at the microphone, and at most one voice that lasts there.** Without
any speech at the microphone the owner can be the voice of the call. Two lasting voices there are one person more than
the list holds. On the 65 meetings with kept voices this brings the lost fact back and adds no other.

## Update 2026-12-26 04:43: lines that somebody named also ask for a first sample

A voice asked for the first sample of its person only when the facts of the meeting name it. A name that a person gave to
single lines names the whole voice too, but it may teach no sound: an assignment teaches none by default (ADR 0079). One
colleague stood on 1,882 lines of nine meetings, named by hand in five of them, and no later meeting could recognise that
voice. Such a voice now asks once as well, under the same two limits: a minute of speech, and a clean clip to teach.
