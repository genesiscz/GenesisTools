---
status: Accepted
date: 2026-12-22 03:25
---

# Let the model write a list of named steps, and run it while the model writes

[0084](0084-live-vision.md) asks the model for one action for each picture. Every action then costs one model
call, one picture and one full check, so a task of five clicks waits five times for a model that needs one to two
seconds. The time goes into the loop and not into the model or the input.

A drive at pace `queue` runs two clocks. The planner reads the window once and writes a list, one step on each
line. The hands run a step as soon as its line is complete, while the model still writes the rest. A step that does
not fit the window holds the list: the rest of the reply is dropped, and the planner gets the reason and the new
window. Pace `step` keeps the loop of 0084. It stays the default for the on-device model, which picks from given
actions and does not write lists.

**A step names a control and never an address.** The planner sees names, roles, values and visible text. The hands
look the name up in the newest observation when its turn comes, so a step can name a control that an earlier step
brings up. A name that fits no control, or more than one, sends nothing. A number after a name counts only while the
number of controls with that name is the one the planner read.

**One reply holds the whole list.** A model that wants to see each result stops after every dialog, and each stop costs
a new call. In 51 passed bench tasks, 53% of the time was the wait for the first line of a second or a later reply. Most
of those replies said only `done`, or repeated a name that the goal already gave. So the planner writes on to `done`, and
a name of the goal may take 4 s to come up. The alternative was a second request that guesses the next list while the
first one runs. It costs tokens for each guess and saves less, because the wait it hides is mostly not needed.

**The check depends on what the step can break.** 0082 checks the whole window before each input. The queue has
three classes:

- *Free*: a press that no word of its label marks as risky, an arrow key, a scroll. The native worker checks only
  the element: the same window and process, no sheet or modal, the element alive, enabled and with the same role,
  label and identifier. The window is read again after two of them.
- *Edit*: a text in a field. The same element check, and the field must read back the exact text. The text must occur
  in the goal unless the caller allows more.
- *Final*: a step that sends, buys, deletes, signs, closes or is unknown. All earlier steps are checked, a person
  says yes to the real label of the control on screen, the window is read again, and the press runs through the full
  check of 0082.

`strict: true` gives every step the full check.

**A word list is the lowest net and not a boundary.** It can miss a label. It fails to the safe side for a script it
cannot read. The planner may ask for a confirm itself, and it can never remove one.

**Places are followed, and never guessed.** A dialog blocks its app, so the hands go to it. They go to a new window only
when it comes up right after a step of their own, and back when it closes. Another app needs its name in the `apps`
of the caller. A text that goes from one place to another stays in the hands: the planner reads its length only.

**A place counts while the picture around it stays the same.** `point` means a place in the picture that the planner
read. The hands compare the 24 points around it with the window as it is now, and a change elsewhere in the window does
not matter. Before, any change of a pixel made the place old, and a blinking cursor was enough.

**A goal that is one plain command needs no planner.** "Scroll down", "další karta" or the title of a menu item is a
whole phrase with one meaning, so a table answers it. The phrase must be the whole goal, and a name must be in the
window or in the menus. Everything else goes to the planner, and nothing was sent before. The alternative was a small
model that reads each phrase. The on-device model needs about 0.6 s for one choice, and the input itself takes 0.1 s.

**Every drive shows the same small window.** It says the step that runs, the next one and what the run waits for, and it
has a Stop button. The session opens it, not the command, so the CLI, MCP and speech cannot differ. It is a process of its
own that gets one JSON line for each change, so a run never waits for it, and a run under 0.7 s does not start it. Tests and
measurements do not get it. The notch widget was the other place for it. It needs the app to run, and this window needs
nothing but the native tool.

**No input is sent twice.** The hands try a step again only when the native side says that it never started. When
delivery is unknown, the run ends. When the user takes over, the clock of the run stops, the hands wait until the
window is quiet and then look again.

The main disadvantage: a free press no longer proves that the rest of the window is as observed. A page that swaps
the meaning of a button without a change of its name, role or identifier gets the press. Two such presses can run
before the next look. A caller that cannot accept this uses `strict: true` or pace `step`.
