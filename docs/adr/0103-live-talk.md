---
status: Accepted
date: 2026-12-22 06:48
---

# Hear a command with two recognizers, and start what is harmless before the sentence is final

A spoken command feels fast when something happens right after its last word. A recognizer is sure of a sentence only
after a longer silence, and a model needs one to two seconds for its first step. Both waits come one after the other
when the run starts at the final text.

`tools control talk` turns speech into text on this Mac and starts three things before the text is final:

- At the first word it opens the window in front and reads it.
- At the first short silence (130 ms) it takes the words as a guess. When they are a command that only moves the view
  ("scroll down"), the command runs.
- At the same silence, a longer sentence goes to the planner of [0102](0102-live-step-queue.md). The plan is written,
  and its steps wait. The final text (450 ms of silence) releases them when it is the same sentence, and drops them
  when it is not.

**Two recognizers listen for each language.** The one of the short silence is ended there to give its text at once.
An ended recognizer hears the rest of the sentence badly, so its words are used only for the guess. The other one
hears the whole sentence in peace and gives the final text. One recognizer for both needs was tried: a sentence with
a short pause in it came out broken.

**English and Czech run side by side, and the surer text wins.** Apple's recognizer for English says how sure it is,
and the one for Czech does not. The rule for that is in `HeardWords.swift` with its tests. The alternative was a switch
that the user sets. People who mix two languages in one session do not want one.

**New words go into the run under way.** They steer a run of the planner. A run that takes no new words ends first. The
word "stop" ends a run as soon as it is heard, before the sentence is final.

**One planner serves all commands.** Its conversation opens when `talk` starts, not at the first command. After 20 runs
a new conversation takes over, because the old one keeps every window it saw.

The speech never leaves the Mac, and no speech account is used. The words go to a model outside the Mac only as the goal
of a run, under the rules of [0083](0083-live-decisions.md).

The main disadvantage: "scroll down, no, scroll up" scrolls down first. The guess acts on words that the user then takes
back. This is why only a move of the view may start on a guess. A press, a text and a menu item always wait for the final
text.
