---
status: Accepted
date: 2026-12-21
---

# After a recording the engine guesses by itself, in one queue on disk that every door can read

Nothing started the engine after a recording: 11 of the 13 newest meetings held no result. The owner asked for guesses
after each recording that wait while another recording runs or the Mac is on battery, for a place that shows the process,
its progress and its log, and for commands that say when they depend on it.

## Decision

1. **The run is `suggest`, never `finish`.** It uses the rules speakers, evidence and terms, in the mode saved on the
   meeting or its project, else `automatic`. It writes suggested items and applies none. `finish` publishes a document,
   so nothing starts it by itself. A meeting without a project or without seated people still runs, ends `done`, and
   says in its result (`notes`) and its log what was missing.
2. **The queue is files.** `meetings-cache/jobs/<id>.json` holds one job, its log and the process that runs it. Every
   change is one atomic write under one lock. The CLI reads the files, so it answers without the service. Only the
   Meetings service runs jobs, one at a time, and it shares a lane with voice learning, so two heavy passes never run
   together. The 50 newest finished jobs stay.
3. **Any end of a recording adds the job**: the recorder, `meeting.link`, `new --source`, `link`, and the watcher when
   it closes an interrupted recording. None of them depends on autostart. A second request joins the active job of the
   meeting.
4. **Who wakes a waiting job.** The service while it lives: it hears the jobs folder and the folder of live recordings,
   and looks once a minute for power and the transcript. A waiting job keeps the service from its idle exit for its
   first 30 minutes only. After that: the service's next start for any reason, the end of any other recording,
   `jobs start`, `jobs follow` and `--wait`, and the daemon. The daemon reads the jobs folder once a minute and starts
   the service only when the reason of a waiting job is over; a job older than an hour is looked at every ten minutes.
   So a job can wait a night without a process, and it is not lost.
5. **What a job waits for**, in this order: a recording (any on this Mac, also one that the transcript source makes),
   power, the transcript. Without a transcript for 48 hours it ends `cancelled` with that reason. A run that a person
   or an agent asked for waits for a recording and the transcript, never for power, because someone waits for it.
   Many meetings started at once are the exception (`jobs start --on-power`): nobody waits for each of them, so such a
   job runs only on power and after every other job, and a new recording is not held back for hours.
6. **A recording that starts during a run stops the run and puts the job back in the queue.** A pause would keep the
   memory and the worker processes of the run; a stop frees everything at once and costs only the time already spent. A
   run writes only at its end, so a stop leaves nothing half written.
7. **The run is its own process, with nice 10, and so is every worker it starts.** Its planning is seconds of
   JavaScript that would stop the service from answering. Darwin background was the first choice and was measured on
   one meeting of 17 minutes, at a load of 160 to 230: the planning got 0.5 s of CPU in four minutes, and the diarizer
   1.45 s in 231 s, while it is stopped after 240 s. With nice 10 the whole run took 61 s. The voice workers follow the
   saved `voice.compute.priority` (default `normal`), because a background pass over a meeting of one hour took 32
   minutes under load and a worker is stopped after 30. The cost: a run takes fast cores that nobody else uses.
8. **A person's edit wins.** `StaleSuggestionError` leads to one more try, then the job fails and says it wrote nothing.
   Nothing starts a failed job again by itself.
9. **A restart** continues a waiting job. A run whose process is gone reads as `waiting` the first time and as `failed`
   the second time, with the reason, in every reader, before anyone writes it down. (Until 2026-12-26 it failed the
   first time. See "A service that died during a run".)
10. **One table names the dependent commands** (`src/meetings/lib/engine-jobs/gate-table.ts`), and the command wiring
    applies it (`src/meetings/registrars.ts`). A reader prints one line on stderr and puts `job` into its `--json`; a
    command whose `--json` is a list keeps that shape and prints the job as JSON on stderr. A writer refuses with
    `job-running` while the job runs. `--wait` waits up to an hour. The service refuses the same writes.
11. **The settings** are `global.engine` and `projects.<name>.engine` with `afterRecording` (`guess`, `off`) and
    `onBattery` (`wait`, `run`). Each key resolves alone: project, global, default. A value this version does not know
    runs as the careful one (`off`, `wait`) and is named. `jobs.settings` answers the words of each setting and choice,
    so no window holds a list of its own.

## Rejected

- **A trigger in the watcher.** It runs only when autostart is on, and the owner has it off.
- **A service that stays up while a job waits.** A job on battery overnight would keep a process alive for hours.
- **The shared `JobRegistry` (`src/utils/jobs`).** It keeps jobs in the memory of one process. These must outlive it and
  be readable without it.
- **Darwin background for the sound work.** See 7: it yields so much on a busy Mac that the work never ends in time.
- **A sound or a popup at the end.** Guesses wait for a person; the row and the log are enough.
- **An automatic retry of a failed job.** A run that fails for its own reason would fail again on every start.
  Since 2026-12-22 one case is repeated once, inside the same job: a time limit stopped the analysis of the sound. The
  voices that were found are kept ([0097](0097-meetings-kept-detections.md)), so only the stopped work runs again.

## Consequences

- `words` in a job's result is `off` until the word witness joins the run.
- A store outside the normal home gets its job but starts no service by itself, so tests and probes stay quiet.
- The wait reason `project` is reserved and unused: a meeting without a project runs.

## A service that died during a run (2026-12-26 05:14)

Point 9 failed such a job at once, and nothing started it again. The service also dies for reasons that have nothing to
do with the job: a restart of the Mac, an update, a crash. The meeting then had no guesses until a person looked.

- The job goes back into the queue and starts from its first step, once. `cutOff` in the job counts the dead services. The
  second time it fails with the reason and the command, because a job that takes the service with it would loop.
- It waits like every job: for a recording, for power, for the transcript. The daemon starts the service for it (point 4).
- A run writes only at its end (point 6), so the second run finds nothing half written. The kept voices and the finished
  pieces of our own words are used again.
- A run that fails for its own reason is still not repeated.
