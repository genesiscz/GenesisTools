---
status: Accepted
date: 2026-12-22 15:45
---

# A spoken command may go to the apps that it names

`tools control talk` worked in the app in front, and `--apps` named the others before the first word. The first person
who tried it said "Open Brave", then "Show me the tabs in Brave", and both failed: nobody thinks of a flag while they
speak.

The sentence is now the permission. "Open Brave" brings the app to the front or starts it, without a model. For a longer
sentence the run may go to every app that the sentence names, when the model plans ahead. Apple's on-device model keeps
the run in the app in front. With `--share-window` and such a model, the model reads the windows of those apps too.
Another app stays closed to the run, and so do the apps in `control.privateApps`.

A name counts as people say it: without the maker, without "Browser" or "(Beta)", and in one or two words. Many names are
also plain words, and "show me the messages" must not send private messages to a model. So such a name, and that of an app
without a window on the screen, counts only after a word that leads to a place: "open", "in", "to", and the same in Czech.
"Open the calendar" can also mean a tab of the window in front. A model that sees both decides that.

Alternatives: a question on the screen for each new app asks for something the user just said. All open apps in the list
for the model gives it windows that nobody spoke of.

`drive` keeps `--apps`. Its goal is often written by an agent, and text from an agent is not the word of the user.

The disadvantage: a word that is heard wrong can name an app that the user did not mean. The run then reads that window,
and a step whose label the risk filter reads as risky still asks first.
