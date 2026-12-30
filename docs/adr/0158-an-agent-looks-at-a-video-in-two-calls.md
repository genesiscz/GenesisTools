---
status: Accepted
date: 2026-12-29 17:27
---

# An agent looks at a video in two calls: its facts with a plan, then pictures

An agent that saves a video cannot know what is in it. The owner asked that the download gives the path, the length, the
size and the other facts, and that the output itself names the next call, which cuts the video into pictures. He also found
the limits of the frames engine strange: 10 minutes at most, at least one frame a second.

## Evidence

- One engine cut frames already (`prepareVideoEvidence`), for `tools video frames` and for the hub's widget. It had no MCP
  tool and no REPL method, and its CLI printed the whole manifest, several hundred lines for a short clip.
- It refused a video of 38 minutes, also for a range of one minute in it. A third limit, 1 GiB of raw pixels, stopped 1080p
  after 129 frames, which is 64 seconds at two a second.
- Without the limits the same engine took 26 s for that video at one frame each 10 seconds and 37 s at one each second
  (430x270, 2026-12-29).

## Decision

1. **Facts first, with a plan.** `videoFacts` reads length, size, frame rate, codec and sound, and plans the densest rate at
   which the whole video fits in 8 sheets, because an agent can look at about that many pictures in one go.
2. **Whoever saves a video names the next call**, in the words of the door that was used: a command in a shell, a tool call
   over MCP, an object in JSON and in the REPL. `tools x media` is the first one.
3. **One described method cuts the pictures** (`video.sheets`), for the CLI, MCP and the REPL. It returns paths and times,
   not the manifest.
4. **No limit on length or rate that a real video can reach.** The free disk is the limit: the frames may fill half of it,
   and a run that needs more is refused before it starts.
5. **Progress is told in steps** to a terminal, to a log, and to an MCP client that asks for it.

Main disadvantage: a whole long video is decoded twice, once for the times of its frames and once for the pictures. Seeking
would be faster, but it gives wrong times in movies with an uneven frame rate, and the times are what an agent cites.

## Considered

- **Cut every saved video at once.** Rejected: a long video costs half a minute and hundreds of files, and often one look at
  the text of the post is enough.
- **A flag on the download that cuts too.** Left out: the agent would choose a rate before it knows the length.
- **A second engine for agents.** Rejected: the widget and the recorder use the same one, and its labels and times are tested.
