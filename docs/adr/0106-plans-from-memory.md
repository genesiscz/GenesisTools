---
status: Accepted
date: 2026-12-22 08:15
---

# Do a goal again from the steps that did it, and ask the model only when they do not fit

Most of the time of a short drive is the wait for the first line of the model, 1 to 2 s. A person asks for the same few
things again and again, and an agent repeats one flow while it tests an app. The model then writes the same list.

A run that did its goal without a failed step now keeps its steps as one list. The next run of the same goal in the same
app takes it as the first reply. All rules of the hands stay: names are looked up in the window as it is now, a step
whose label the risk filter reads as risky still asks, and a switch is pressed only when it is as it was. The first step
that does not fit deletes the list and gives the window and the problem to the model, as in every other run
([0102](0102-live-step-queue.md)).

A list is right only for what the planner read when it wrote it: "open the newest invoice" is another button tomorrow.
So it is used in one of two cases:

- The window has exactly the same names, values and texts. One run with a proof in code is enough, or two equal lists
  without one.
- The window has other content, but the goal names everything the steps touch, the earlier run was proven, and this run
  has a proof at its end too.

The disadvantage is that a window with a clock or a counter rarely gets a hit without a proof. A looser comparison would
hit more often, and it would press a wrong button without anybody who looks. A map of all states of an app, with a
search for the way, needs the same comparison and is not built for that reason.

Lists with a typed text, a kept text or a place in a picture are not kept, so no message goes to the disk. A list with
`expect`, `when`, `scroll … until` or `window` is not kept either, because those lines hold text of the window. Only
the `expect` lines at the end of a run with a proof in code are left out and the rest is kept, because the proof decides
more than they do. The file holds names of controls and a digest of the goal, and only this user can read it. A list
that was not used for 90 days is not used again, and the next run that looks at the memory removes it. Saving
`control.memory off` deletes all of them at once. Measurements and tests do not use the memory.
