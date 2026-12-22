---
status: Accepted
date: 2026-12-22 08:02
---

# Give each process that takes pictures at the same time a program path of its own

macOS knows a capture client by the path of its program. Two sessions of `ax-tool` run from one path, and they push each
other out of the capture service: with two that took a picture every 60 ms, all 30 requests were lost. So two agents
could not work at the same time as soon as one of them looked at a picture.

A command that can take a picture now takes a free slot first. Slot 0 is the program itself, and each other slot is a
kept clone of it. A process that finds slot 0 in use continues in the clone, as the same process with the same input and
output. The lock of a slot ends with its process. With two and with four sessions no request was lost, and macOS asked
for no new grant, because the app launcher stays responsible for the process.

The disadvantage is a second path for the same program in the temporary folder, and twelve sessions at most before two
of them share a path again. The clones stay there on purpose. macOS checks a new program for longer than a look takes, and
its checker crashed when such a file went away right after the start. A recorder runs for minutes, so it still makes a
copy for itself and deletes it (`RecorderExecutable`).

A lock around each request was not enough, because the clients stay connected between two requests. One capture process
for all sessions would also work. It needs a protocol, a lifetime and a place for the pictures, and when it ends all
sessions lose their eyes.
