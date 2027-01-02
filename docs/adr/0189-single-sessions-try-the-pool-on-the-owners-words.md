---
status: Accepted
date: 2027-01-02 07:00
---

# Single sessions try the pool on the owner's words, and a watcher sees how a job ends

Only a person at a terminal installs `tools pool` or switches it on (0177). Its owner wrote to an agent, away from the Mac:
"turn it on now and test it on two random sessions". No supported way did that: the switch is for all sessions, and the
install changes shell files. Also, the length of a job was known to a minute only, because the shim becomes the command and
nobody saw its end.

## Decision

1. **A trial is one file for one session**, `~/.genesis-tools/pool/trial/<session>`, while the pool stays off for all others.
   The shim looks only whether the file is there. The file has an end, and the first look after it removes the file.
2. **An agent may start a trial, and only a trial.** It needs the owner's exact words and the session in which they stand.
   The words are looked up in messages that the user wrote there in the last 48 hours, at most two sessions have a trial at
   once, and it lasts 48 hours at most. `tools pool` shows the words beside each trial. `install`, `yield` and `on` refuse
   an agent as before.
3. **A trial writes no shell file.** It writes the front and the shims. Whoever starts the heavy commands of these sessions,
   such as a queue, puts the folder first on PATH. The shims do nothing for a session without a trial.
4. **A watcher of 5 MB waits in the kernel for the end of each job** and writes the time and the wait status. It is a Perl
   script, because Perl is on every Mac. Without it the length is that of the next look, and the outcome `unknown`.
5. **`pool.run` is the length of each job**, with its repository, folder, first words and outcome. The app builds write it also
   while the pool is off. `tools pool times` reads it together with `check.run`, which the gates of `tools power` write for each
   test run, type check and hook of this repository. A check below a job of the pool is counted once.
6. **Nothing steps back in a mode without a limit on what one can feel** (`away`). The first hour of the trial had a video job
   at `utility` that its caller stopped after 4 minutes on a full Mac, and no person was there to gain from it.

Main disadvantage: words in a transcript prove what the owner wrote, not that they meant this command. So the words stand in
the status, the trial is small, and it ends by itself.

## Considered

- **A `--quote` for `install` and `on`.** Rejected: both reach every session and last until somebody ends them.
- **The state for all sessions, with a list of sessions that are left out.** Rejected: a session that starts later has the pool
  without anybody's word.
- **The shim stays as the parent of the command and waits for it.** Rejected: it would have to pass on signals, the terminal and
  the job control, which `exec` gives for nothing (0177, 1).
- **Times from the transcripts of the agents.** Rejected: a call holds several commands and the wait in a queue, and a command in
  the background has no end there.
