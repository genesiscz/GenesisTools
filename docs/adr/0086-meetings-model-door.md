---
status: Accepted
date: 2026-12-21
---

# The meetings engine asks a language model through one door, on subscription accounts unless the owner allows more

The words of a meeting often name its voices: "Bob, can you take this?" and the next voice answers. Reading that well
needs a language model. The engine had no way to ask one that kept three promises: no surprise cost, a record of what
left the Mac, and the same behaviour when the work moves to a server later. `tools control` already had an account
policy, but inside its own folder.

## Decision

1. **One policy, shared.** `src/utils/ai/core/model-access.ts` holds the check of `tools control` (`off`,
   `subscriptions`, `all`), and both tools use it. Meetings start at `subscriptions`: an API account is refused by its
   provider plugin's kind, not by what its config entry says. The check runs before a credential is read and again
   right before the call, against the setting saved at that moment. Automatic choice never picks an API account, also
   with `all`; such an account must be named.
2. **A refusal is a value.** `askModel(task, scope)` in `src/meetings/lib/models/door.ts` answers `{ ok: true }` with
   the names, or `{ ok: false, code, text }`. The text of a refusal that a setting caused names the command that
   changes it. A caller goes on without the model.
3. **Settings on two axes.** `global.words` and `global.models` hold the general values, and the same groups under
   `projects.<name>` override each key alone. `resolveWords` and `resolveModels` answer each value with the level it
   came from. The groups are optional, so an old config reads as before and there is no migration. The values are saved
   as text: a value from a newer version survives this one, and runs as the careful side here (unknown access is off,
   an unknown place is a server that is not there, an unknown witness is the local rules, an unknown log is full).
4. **One worker, two places.** The question is a compute job of the kind `name-voices`
   (`src/meetings/lib/compute/voice-naming.ts`). `models.runs` chooses where it runs: `here` runs the worker in this
   process, `server` runs the same worker behind the compute exchange. No server is connected yet, so `server` answers
   `no-server`. A test drives the worker through the in-process exchange and gets the same names.
5. **A server gets the text and two closed lists.** It receives the system text, the prompt, the voice ids and the
   names, and no journal, decision or credential. It answers with positions in those lists, so it cannot return a name
   that was not sent. The transcript stands in the prompt as data, and an answer outside the lists is dropped and
   counted on both sides.
6. **The log is written before the text is sent.** Each call is one file in the meeting's `model-calls/` folder,
   readable by its owner only. It starts as `started`, and gets its outcome before the answer is used. A call whose
   log cannot be written sends nothing, and an answer that cannot be logged is not used. `models.log off` keeps the
   facts and leaves the texts out. The file goes away with the meeting.
7. **The service names the choices.** `models.settings` answers each setting with a title, one sentence and the values
   to pick from, so a window holds no list of its own (as in ADR 0081). The CLI and the REPL print the same report.

## Rejected

- A model call inside the words witness: every later caller would repeat the policy, the log and the server case.
- An enum in the config schema: a config that a newer version wrote would then fail to read as a whole.
- `subscriptions` with a fall back to an API account when every plan is full: that is the surprise cost.
- One log file per meeting: two calls at the same time would have to share it, and a broken line would hide the rest.

## Consequences

- `AccountExcerptRanker` keeps its own grant and stays unwired. It asks for one exact API route that a host approved,
  which the default here refuses. If the excerpt ranking is ever used, it should become a second task of this door and
  lose its own account code.
- Structured model calls now write a row to the AI usage ledger, as text calls did. Spend of other tools that use
  `callLLMStructured` becomes visible in `tools ai usage` from this change on.
- A call that ran on a server has no account and no tokens in its log, because the wire carries neither. Its `sent` is
  true from the moment the job is handed over, also when the server never started it.
- `meetings config set global.models.access <text>` accepts any text, and an unknown one means off. `meetings models
  set` refuses it and names the values.
- A meeting that is merged into another takes its call files into the merge backup, not into the kept meeting.
