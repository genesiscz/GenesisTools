---
status: Accepted
date: 2026-12-28 00:30
---

# A shell rule is off for a model that does not need it

The shell guard sends a note when a command hides its own failure, for example `2>/dev/null | wc -l`. For a model that
already sees the problem the note is noise. For another model it prevents a wrong answer. `guard.models` could switch a
rule per model, but it had no `config set` key, it judged a subagent by the model of its main session, and only the first
matching pattern counted.

## Decision

1. **Every matching pattern applies, in the order they are written, and the last one wins.** The shipped patterns come
   first. A user's pattern then changes only the rules that it names.
2. **A subagent is judged by its own model.** Its payload names the transcript of the main session, so the hook looks up
   the transcript of the subagent.
3. **The model is looked up only when a rule fired**, because the look reads a transcript.
4. **Shipped:** `exit-code-after-pipeline` and `pipestatus-under-zsh` are off for `claude-*`.
   `stderr-discarded-then-counted` is off for `*opus*`.

## Evidence

168 headless sessions on 2026-12-28. Each one got a command whose output hid a failure, and a question about it.

- The exit code of a pipeline: every Claude model answered correctly without the note (48 of 48).
- A hidden error behind a count: Opus 5.5 and 5.6 noticed it without the note (33 of 33).
- A folder that `find` could not read, without the note: Sonnet 5.6 noticed it in 1 of 9 runs, Haiku 5.5 in 0 of 3, Fable
  5.2 in 2 of 6. With the note Sonnet noticed it in 8 of 9 and Haiku in 1 of 3.

## Considered

- **Delete the three rules.** Rejected: Sonnet writes most of the subagent work, and the count rule helps it.
- **Keep "the first matching pattern wins".** Rejected: a shipped pattern would hide a user's own pattern.

## Not covered

The commands were given to the model, so the test does not show how often a model writes such a command. Codex and Grok
models were not tested and keep all three rules.
