---
status: Accepted
date: 2026-12-30 18:42
---

# Learned voices belong to the AI layer and have one window, which every tool opens

A voice could be learned only inside Clips: a sheet over a video, and a job of the Clips service. The owner wants to
learn it once and also hear it from `tools say`: "it can be completely separate window which will just let me learn the
voice for tools say also, not just clips. clips just use that".

## Decision

1. **The voices, their settings and the answers to a person live in `src/utils/ai/voices/`.** Clips and `tools say` read
   the same folder of voices. Neither has a copy of the learning code.
2. **The window is a part of its own (`Parts/Voices`, the face `--voices`).** It is a client of one area of the app
   service, `voices`: the state, learn, stop, listen, use for a profile, forget, the parts of a model, and a service on or
   off. A part never imports another part, so Clips opens the window through a launcher of the host and
   reads the voices again when its own window is in front again.
3. **The commands exist once** (`registerVoiceCommands`). `tools say voice` and `tools clips studio voice` are the same.
4. **A profile of `tools say` names a learned voice like any other voice.** What it spoke with before stands in the settings
   of the voices, so a profile can go back, and a voice that is forgotten gives each profile its earlier voice. The
   drivers load only for a call that needs them.
5. **The service decides who is an agent, not the caller.** The learning action asks what process stands at the other end
   of the connection, so an agent cannot make a voice by saying that it is a person.
6. **The window records to memory.** The recording becomes a file only while the voice is made, readable by its owner
   only, and it is deleted when the call ends, also after a refusal.
7. **The page of a new voice names who learns it.** The model of this Mac stands with its ways, and a service that is off
   stands below it with the site it would send to and a button. At first it was named on the page of the services only,
   and the owner could not tell which one had learned his voice. Turning it on chooses nothing and sends nothing.
8. **A model describes itself, in parts.** The learner of this Mac owns a `VoiceModel`: its maker, licence, size, languages
   and page, and its parts, each one a set of files that is loaded, chosen and taken away by itself. The window, the
   terminal and the learning read that one table, so a second model is a folder with its own table and one row in
   `learners.ts`. What a person chose is saved by model and then by part. The full-size decoder of ZONOS3-Mini is such a
   part and no model of its own, because the learned voices are the same with it. The program gets the one decoder that
   is used, so the other one costs no memory. A part that is missing is never an error for a voice: it speaks with the
   ordinary sound.

Main disadvantage: a person who makes a video leaves Clips for another window, and Clips does not show how far the
learning is.

## Considered

- **The page in the window of Clips, with `tools say` as a second user of it.** Rejected: Clips is not installed for
  everyone, and a voice for messages has nothing to do with a video.
- **A page of the settings window.** Rejected: a recording with a level, a text to read and a stop is a task, not a setting.
- **A list of models that cannot run here yet, such as ZONOS3-Small with 41 GB.** Rejected: a row with a key that loads
  something nobody can use is worse than no row.
- **Learning as a job that goes on when the window is closed.** Rejected: it takes seconds to some minutes, and the consent
  belongs to the person in front of the window. A close asks first, and a stop leaves nothing behind.
