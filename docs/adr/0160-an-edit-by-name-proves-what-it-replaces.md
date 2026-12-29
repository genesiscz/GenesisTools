---
status: Accepted
date: 2026-12-29 22:42
---

# An edit by name proves what it replaces

`genesis_replace` can replace a part of a declaration or a Markdown section by its name: `{ file, symbol: "parseRow", part: "body",
replace }`. In one build 66 agents cut such regions out with `indexOf` and `slice` in 226 scripts, because a quote of the whole old
text costs its tokens twice.

A quote has one property that a name lacks: it fails when somebody changed the text. A name always matches, so a second agent's
change inside the function is lost and the answer says ok.

## Decision

1. **A replace by name needs `was`, the caller's proof of the text it replaces.** Three forms, one meaning:
   - the whole file as the caller read it. The tool finds the same place in that text and compares only the place. In a script the
     file stands in a variable, so the proof costs no tokens;
   - the text of the place;
   - an eight-character token of that text, from `genesis_replace_find { file, symbol, part }` or from a refusal.
2. **A change elsewhere in the file is no conflict**, nor is a moved function, a line end or a trailing space. Only the named part counts.
3. **A refusal carries what the next call needs**: the lines that changed (then and now), or the text and its token when no proof was given.
4. **An insert and an append need no proof.** They take nothing away.
5. **The parts are fixed words** (`plugins/genesis-tools/skills/fable-replace/scripts/places.ts`): `body` is what stands between the braces;
   the braces, the header and the comment stay. `signature` is the header, from the first modifier to the text before the `{`. `params` is
   between the parentheses. `doc` is the comment above. `whole` is all of it, comment, attributes and decorators too. `part` has no default.
6. **The answer counts lines**: `parseRow (body): 28 lines became 9`. It warns with ⚠️ when a part of ten lines or more loses or gains more
   than two thirds, when `whole` drops the comment, and when the new text no longer declares the name.
7. TypeScript and JavaScript are read from the compiler's syntax tree, Swift and PHP from masked text. Any other language is refused.

## Considered

- **Trust the journal of the edit tool, or the hook log of changed files, to say that nobody else wrote.** Rejected: subagents of one
  session share its session id, and they are the ones that work side by side. A formatter and a person's editor leave no row either.
- **Skip the proof while the file equals `HEAD`.** Rejected: a commit of another agent since the read looks clean too.
- **A lock per file or symbol.** Rejected: an agent that dies keeps it, and a formatter does not ask.
- **The number of lines, or the first and the last line, as proof.** Rejected: a change of one line in the middle passes.
- **A default `part`.** Rejected: `whole` by default loses the comment, `body` by default surprises a caller who sent a whole function.

## Cost

A caller that brings no proof pays one refused call. It is small: the refusal is repaired with `retry` and `fix` (ADR 0161), so the new text is
not sent twice.
