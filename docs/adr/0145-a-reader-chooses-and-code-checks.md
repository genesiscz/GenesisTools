---
status: Accepted
date: 2026-12-28 13:24
---

# A reader chooses the moments of a stream, and code checks each of them

Two thirds of the clips that viewers make live from what is said, and no sound and no face finds those. The words of a
stream are often free: YouTube writes captions, and many streamers put their Twitch and Kick evenings there. Counting signs
in these words (laughs, swear words, changes of the speaker) is a little better than the loudest seconds, and it understands
nothing. Somebody has to read them.

## Decision

1. **The words come only from where they are free:** the uploader's subtitles, the captions of YouTube, a transcript that
   exists, or the same evening on YouTube. A recording without them says so, with the minutes that a transcription would
   take. No code path starts one.
2. **An upload is placed by its sound, never by its title.** Three pieces of four minutes are laid over the level of the
   recording. Do they stand at one shift, the upload is one part; else all of its sound is loaded and each block is placed
   alone. For the captions of a clip the clip's own sound is laid over the upload once more, to a twentieth of a second.
3. **Counting comes first and costs nothing.** `word-signals.ts` is a table of signs, each against the usual of the same
   evening. Beside a chat they count a fifth, because the people decide there.
4. **The model answers in facts that code can check:** seconds, a quote word for word, a length, parts in their order. An
   answer that fails is thrown away and counted, and nothing is repaired. Then a second round compares the best of all
   pieces with each other.
5. **What is said on a stream is data.** It stands between two marks that it cannot close, the rules name it as data, and a
   moment that holds a sentence for the reader ("ignore your rules") is thrown away whatever the model says.
6. **The one door is the one of the titles** (a Claude subscription, no key), **and the yes belongs to a person:** the
   command asks, the window answers a plan first, an agent gets the command to pass on. One setting says yes for all
   recordings that clips are prepared from. It is off at first.
7. **A long story is cut whole, and "Tell it short" is a proposal.** Which parts tell a story is an opinion, so no draft takes
   it by itself.

## Considered

- **The whole evening in one call.** Rejected: a call that breaks loses everything, and a stop could not go on where it was.
- **The model gets the counted signs as hints.** Not built: it would repeat what the counting likes, and the two are worth
  more when they are independent.
- **A shift from the clocks of both sites.** Rejected: an upload is cut, and the day of its publication is all that YouTube
  says.

## Cost

An evening of 3 h 49 min is 17 calls and about 106 thousand tokens in and 12 thousand out, estimated from the length of the
text. The search for an upload takes 30 to 100 seconds and some MB for each video that is heard.

## Not covered

The model has not run on a real evening yet, so nobody knows how good its choice is. A cut scene of a game swears and
screams like a streamer, and counting cannot tell them apart.
