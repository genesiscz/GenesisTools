# fable-replace: edit by name

A place that has a name needs no quote of its old text: a declaration (TypeScript, JavaScript, Swift, PHP) or a section
of a Markdown file.

```js
const before = await file("src/a.ts").text(); // as you read it; the variable is the proof
await replace({ file: "src/a.ts", symbol: "parseRow", part: "body", replace: "return split(line);", was: before });
// changes: ["src/a.ts parseRow (body): 28 lines became 1"], and a ⚠️ warning, because so much went away
```

## The parts of a declaration

```ts
/** What it does. */                doc        the comment above, `///` and `//` lines too
@logged                                        attributes and decorators: only `whole` holds them
export async function parseRow(     signature  from the first modifier to the text before the `{`
    line: string                    params     between the parentheses
): Row {
    return split(line);             body       between the braces
}                                   whole      all of it, comment and attributes too
```

- **`body` leaves the comment, the header and the braces.** Send only what goes between them; with braces around it, it is the
  same. The text takes the indentation of its place, so write it from column 0. Of `const f = (n) => n * 2` the body is `n * 2`.
- `doc` takes the whole comment with its marks. Of a declaration that has none, it adds one. `replace: ""` removes it.
- `whole` loses the comment and the attributes when your text has none. The answer warns and names them, also when you give the
  declaration a new name.
- A comment between the lines that your `body` or `whole` leaves out is quoted in the warning: `⚠️ a comment inside save is gone: "// Order matters here."`
  Put it back when it still holds. An empty text is a removal, so it gives no such warning.
- `part` has no default. A value (`const LIMIT = 3`) has only `signature`, `doc` and `whole`.
- **The name:** `parseRow`, or with what holds it: `Model.reset`, `api.save`, `Money::add`, `outer.inner`. A name at the top level wins
  over the same name inside of something. Declared more than once: the refusal lists the lines, and `at: <line>` picks one.
- `insertBefore: { symbol }` with `text` goes above the comment and the attributes, `insertAfter: { symbol }` below the end.

## `was`: a name matches whatever stands there

A quote fails when somebody changed the text. A name does not, so another agent's change inside the function would be lost.
A replace by name is refused without `was`, one of:

- the whole file as you read it. In a script that is a variable. Only the named place is compared, so a change elsewhere in
  the file does not matter;
- the text of the part;
- the token of it, eight characters: from `genesis_replace_find { cwd, file, symbol, part }`, which also gives the text, or
  from the refusal. `symbol` may be an array there: one call for all the functions you are about to change.

The refusal shows the lines that changed since. Put that change into your new text; never send the new token with the old text.

## A section of a Markdown file

- `{ file, heading: "## State", append: "- done" }` adds at the end of the section, below its sub-headings, and without an empty
  line when a list goes on.
- `part: "body"` is all below the heading, sub-headings too; `part: "whole"` is the heading as well. Both need `was`.
- `"State"` matches any level. A title that stands more than once takes its path: `"## Build > ### Options"`.
- A heading inside of a code fence or a comment is text.

## A refused batch: `retry` and `fix`

`missed` names each failed part by its place in the request, and shows the lines that stand there. Send only what changes:

```js
await replace({ retry: answer.retry, fix: { "[3].ops[1]": { find: "the right text" }, "[5]": { was: "3fa9c1d2" }, "[6]": null } });
```

An object sets its keys, `null` for a key removes it, `null` for a place drops that edit. The options (`dryRun`, `check`, …) are
those of this call. In a script you can also change the variable that holds the batch and send it again.
