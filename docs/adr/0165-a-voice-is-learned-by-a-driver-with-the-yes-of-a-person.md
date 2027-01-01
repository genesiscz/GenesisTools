---
status: Accepted
date: 2026-12-30 08:23
---

# A voice is learned by a driver, only from a prepared recording and only with the yes of a person

The owner wants videos that speak with his own voice, first with a model on his own Mac and later perhaps with a paid
service. The words are his: "maybe have it like drivers again".

## Evidence

- The speech engines of this repository already form a table: one row for each service, and a tool only calls `synthesize`.
  Nothing there could make a new voice.
- ZONOS3-Mini runs as one program without Python (MIT code, Apache 2.0 weights). Measured on 2026-12-30 with a synthetic
  recording of 13 s: the exact codes took 7.5 s and need 5.6 GB that can go afterwards; the fingerprint took 1.8 s on the
  GPU and 95.7 s on the processor with the same 192 numbers, and needs 45 MB.
- The program can make a take of 23 s for a sentence of 11 s. Its server has no idle limit and does not end with its owner.

## Decision

1. **Learning is an interface of its own (`VoiceLearner`), speaking stays the speech engine.** A service adds one file and
   one row in `learners.ts`, and one engine row for the sound. A learned voice is a voice of that engine.
2. **`learnVoice` is the only door.** It takes a consent that only `personConsent` makes. An agent cannot give it, and an
   object that was written by hand is refused.
3. **A learned voice is a folder**: `voice.json` (service, model, way, language, consent, the length and the hash of the
   recording) and the small files of the driver. The recording is not kept, and no log holds its name.
4. **A program that speaks is a child of the process that needs it**: this Mac only, a free port, a random token, ended
   after two quiet minutes, with its owner, and also when the owner is killed. It is never a daemon.
5. **Each take is measured against its words** and made again up to three times, one of a short text up to seven times. The best one is taken with a note when
   none fits, so a broken take is never silent.
6. **A video with such a voice says that the voice is made by AI**, as it does for the other synthetic voices.
7. **A service that learns is the second driver, and it is off until a person turns it on.** The first one is ElevenLabs.
   The consent then names the site that gets the recording (`sendsTo`), and the driver refuses one that names another
   site or none. The recording is sent once. A stop after that deletes the voice at the service again.
8. **A voice at a service has the same folder as one of this Mac**, with `held`: the account and the id that the service
   gave it. A video names it by those, so it is spoken and paid like each other voice of that account. To forget it
   deletes it at the service first; when that fails, the folder stays, so nothing is left there that nobody knows of.

Main disadvantage: the program is built from its source on the Mac that uses it, which needs Xcode tools and some minutes.
A ready file for other people is a separate decision, because it brings the licence texts of its parts with it.

## Considered

- **Turn the service on as soon as an account of it is there.** Rejected: an account that reads texts aloud is no yes to
  send somebody's voice away.
- **Learning as one more function of the speech engine.** Rejected: most engines cannot learn, and each caller would ask
  which ones can.
- **The Python server of the model.** Rejected: several gigabytes of packages for the same sound.
- **Keep the recording, so that a voice can be learned again with a better model.** Rejected: it is the speech of a
  person, and he still has it. The hash shows whether a file is the same one.
- **Start the program once and leave it running.** Rejected: 2.15 GB of memory for a voice that speaks some minutes a day.
