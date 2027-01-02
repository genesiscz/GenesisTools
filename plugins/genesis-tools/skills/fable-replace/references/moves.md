# fable-replace: move, copy and split code

Blocks that travel between files, and a module that is renamed.

`<skill>` is the folder that holds SKILL.md. Keep the quotes around paths: an install path can contain spaces.

## Moving code between files

🛑 **Never retype a block to move it.** Deleting it here and typing it again there costs the body
twice and turns one transcription slip into a rewrite nobody reviewed. Name the block instead; the
text is cut and pasted byte for byte and is never authored again.

In JSON (the `genesis_replace` tool, `--edits`) a move is one item of `edits`, beside the other edits of the batch:

```js
await replace({ edits: [
    { move: { from: "src/a.ts", symbol: "notesDir" }, to: "src/b.ts" },
    { file: "src/b.ts", append: "export const LIMIT = 3;\n" }, // sees the block that the move pasted
] });
```

- Name the block by `symbol` (doc comment included), `lines: [12, 40]`, or `between: { start, end }` (a text of its first and
  of its last line). `sha256` and `expectStart` guard it.
- `at` is `"end"` (the default), `{ after: "<text>" }`, `{ before: "<text>" }` or `{ replace: "<symbol>" }`.
- **Imports follow by default** (TS/JS, Swift, PHP): `imports: "none"` turns that off, and the answer then warns with the
  files that need a change. In a large repository the search for importers takes seconds.
- `visibility: "widen"` exports what the moved code still needs from the source, or drops its `private` in Swift. Without
  it such a move is refused and the refusal names each one. A Swift name that is private only through
  `private extension` is refused also with widen: drop `private` from that extension first, or move both.
- **A member of a Swift type** goes into the `extension` of that type at the end of the target, else into a new one with
  the same `where`, access and attributes (`@MainActor`). A stored property, a case, an `override`, `deinit` and an initializer of a class that is not
  `convenience` cannot leave their type, so they are refused. The text form pastes the member as it is and warns.

From the CLI, a move is one marker:

```
@@ src/jev/commands/listen.ts
<<< move to=src/jev/lib/cli-output.ts symbol=parseEnum
>>>
```

From a script, `moves` names a block by `symbol`, `lines` or `between`. The CLI marker takes only
`symbol=` and `lines=`: a `between` anchor is free text with spaces, so it cannot be a marker
modifier, and `between=` fails as an unknown modifier.
`at=` takes `before` or `after`, and the body is then the anchor (`at=replace` is for a copy or move that swaps a target declaration; the body is its name). There is no `start`, because
the engine has no prepend op.

```ts
await run({
    moves: [
        // A whole declaration, doc comment included, appended to the target.
        { from: "src/jev/commands/listen.ts", to: "src/jev/lib/listen/dispatch.ts", symbol: "actOnSurface" },
        // A target that does not exist yet is created by its first move; createWith gives it a header.
        {
            from: "src/jev/commands/listen.ts",
            to: "src/jev/lib/listen/target.ts",
            symbol: "resolveListenTarget",
            createWith: 'import { frontmostTarget } from "@app/control/lib/decision/frontmost";\n',
        },
        // Not a single declaration: address it by line range or by the lines that bracket it.
        { from: "a.ts", to: "b.ts", lines: [1, 12] },
        { from: "a.ts", to: "b.ts", between: { start: "// MARK: - Trust", end: "// MARK: - Permissions" } },
        // Land it somewhere other than the end.
        { from: "a.ts", to: "b.ts", symbol: "helper", at: { after: "const PORT = 9222;" } },
    ],
});
```

What it does for you:

- `symbol` takes the **whole declaration plus the doc comment and the attributes or decorators
  directly above it** (`#[Attr]`, `@MainActor`, `@Component(...)`, multi-line ones included), and
  nothing after it. Works on TypeScript, Swift and PHP.
- `at=before` lands above the anchor's own doc comment and attributes, never between them and the
  line they document.
- The block is located by a scanner that **skips braces inside strings, template literals, line
  comments and block comments**. A naive depth count reads the `{` in `"a { b"` as an opening
  brace and swallows the rest of the file; that is the failure that makes an automated move
  untrustworthy, and `move-blocks.test.ts` pins it.
- The cut is **by content, not by line number**. If the file moved between locating and applying,
  the op MISSes and the batch fails instead of cutting whatever now sits at those lines.
- One blank line following the block comes with it, so repeated moves do not leave a widening gap.
- Moves run in the **same transaction** as `edits`: one backup, all-or-nothing, the same post-edit
  syntax check, the same report.

### Copying a block

A `copy` is a move without the cut: the block is pasted byte for byte and the source file is never
touched, so it takes a block out of a scratch file, a spike or another worktree's file without
retyping it. It goes through the same locate, paste, backup and syntax check as a move.

```
@@ /tmp/cc/proj/session/seat1/Parser.scratch.ts
<<< copy to=src/parser.ts symbol=parseHeader sha256=3b4db72634fd
>>>
```

- Dry-run first. The report names each copy as `copy <name> (<from>:<first>-<last>, sha256 <12 hex>)`, and
  the paste op's result (and its `--json` / MCP report entry) carries the same pin as a field:
  `pasted: { mode, from, lines: [first, last], sha256 }`, the full hash. A move's paste carries it too, `mode: "cut"`.
  Put that hash into `sha256=` (or `sha256` in a script `moves` entry with `mode: "copy"`): a line range
  that moved since you read the file then refuses the whole batch (exit 2) and names the block's
  first line, instead of pasting the wrong lines. The hash covers the block's lines joined by a newline,
  without a final newline, so `sed -n 'a,bp' | shasum -a 256` gives another value; take it from the dry run. A script may use `expectStart` (the block must start
  with this text) as a cheaper guard. The guards also work on a plain `move`.
- `at=replace` takes the target declaration's name as the body and swaps it, doc comment included. A
  script writes `at: { replace: { symbol } }` or `{ replace: { between: { start, end } } }`. The target
  must exist.
- `imports=fix` on a copy only adds the target's imports (TS/JS, Swift, PHP). It never edits the source or an
  importer, and `visibility=widen` is refused with a copy.
  - A name the block uses that stays in the source must be exported there, or copied along
    (`<<< copy … symbol=<helper> imports=fix`); the refusal prints that marker. In Swift a `private`
    helper is refused the same way, and a name of another or unknown module is a warning with that marker. A
    parameter or local of the same spelling hides a source name only inside its own scope. A function of the
    target answers for a source one only with the same parameter lists. Across modules the
    warning also names the internal declarations of the source module's other files.
  - The target's own import of a copied name from the source is dropped (TS `import { walk } from "./src"`,
    PHP `use App\Values\Money;`); an import of that name from anywhere else is refused.
  - A Swift copy whose name another file of the target's module already declares (the source among them), or a
    PHP copy inside one namespace, declares the same thing twice: a warning. So is a Swift copy by `lines=` of a
    declaration the target file itself holds (by `symbol=` the batch warns about it already).
  - A PHP name the block uses bare, from the source's own namespace, gets a `use` line when its class is found (in
    the source, or by the target's PSR-4 map). Found nowhere, it is a warning: in the target it means another class.
    A function or constant of the source's namespace that the block names bare gets `use function` or `use const`.
    A PHP constant keeps the case of its name: `use const A\mode;` is not the copied `const MODE`.
  - PHP code that means a source declaration or import of a name the target declares itself is refused, with the
    qualified name to write.
  - A relative import of the source (`./types` beside a scratch file) is re-pointed at the source's
    folder. When that path lands outside the project, the run warns: copy that file too, or point the
    import at the project's own module.
- `at=replace` with `imports=fix` also drops the target imports (TS/JS) and `use` entries (PHP) that only the
  old declaration used. Without `imports=fix` they stay, unused. Swift module imports always stay.
- The `genesis_replace` MCP tool takes a copy through its `spec` door, with the same markers. Only a move has a JSON form.
- The copies of one batch are independent: each reads the source as it was before the batch, so their order
  only sets the order of the blocks they append. A helper the refusal proposes can go before or after.
- A copy reads its source as it is before the batch: an edit of the source earlier in the same spec
  does not reach the copy, and a `sha256=` pins the pre-batch text. Copy in one run, edit in the next.
- The hash covers the bytes as they are: a CRLF file hashes with its `\r` kept. The paste takes the
  target's line endings, so a CRLF block lands as LF in an LF file. The import edits of `imports=fix`
  keep a CRLF file CRLF.
- The run warns when the target already declares the copied symbol (add `at=replace`), or when one
  batch pastes the same block twice into one target.
- A copy never crosses git refs: read that ref's file into a scratch folder first.

It refuses rather than guesses: an unknown symbol, a symbol declared more than once in the file, a
line range outside the file, a marker that never appears, or `from` equal to `to` all fail
pre-flight with the reason. A declaration named by symbol that shares its last line with other code
(`export const a = 1; export const b = 2;`) is refused too, for a move, a copy, a replace and
`delete symbol=`: whole-line edits would take that code along. So is a declaration that starts in the
middle of a line (`b` above), two moves that cut the same line, and a batch that names one file by
two paths (a hard link or a symlink). A block ends at its closing `}` or at its first `;` outside
brackets, so a comment after it on the line is fine. Without a `;` (Swift, TypeScript without
semicolons) a declaration ends with its line, unless the line ends in an operator or the next line
starts with one (`.then(…)`, `+ b`, `as const`): a value goes on after its `}` that way too.

### Splitting a file: `imports=fix`

Without it, a move carries text only: the block arrives without what it used to reach for, the
source keeps imports nothing uses, and every importer of a moved export still points at the old
module. With `imports=fix` (script: `imports: "fix"`) one spec does the whole split:

```
@@ src/api/utils.ts
<<< move to=src/api/utils-complex.ts symbol=defineQuery imports=fix
>>>
<<< move to=src/api/utils-complex.ts lines=109-467 imports=fix
>>>
```

- **The target** gains the imports its new code uses. A relative path is recomputed from the
  target's folder; a package or alias path is kept. A declaration that stays behind and is exported
  is imported back from the source.
- **The source** drops each import binding that only the moved code used: a named one, a default or
  namespace binding (`import D, { a }` keeps `{ a }`), and in PHP a `use function` or `use const`. A
  binding that was already unused stays, so the diff holds only what the move caused. A moved export the remaining
  code still uses is imported from the target.
- **Every importer** in the repository (`git ls-files`) follows its moved names. A statement whose
  every name moved keeps its line and changes only the module path. A mixed statement splits, and
  the new line goes into its import group in alphabetical order by module path. `export * from`
  the source gains `export * from` the target.
- Module paths follow each file's own style: relative, a tsconfig `paths` alias, or a `baseUrl`
  path, read from the nearest `tsconfig.json` (its `extends` chain included).
- An import list wraps when it is wider than the formatter's `lineWidth` (biome or prettier JSON
  config). Without an active formatter, a statement keeps its own layout.
- A target that does not exist is created, so `create` (for a header) plus the moves into the same
  file is one spec, however the two paths are spelled.

**Every refusal and every warning carries its fix**: the spec text to paste (a marker with one
more modifier, a second move, or an ordinary op). Paste it and run again; a warning whose op is in
the spec is no longer printed, so a clean run means every case was handled.

- Refused, with the fix: a block that holds an import statement (fix: the `lines=` range without
  them) or an `export default`; a declaration that must cross the cut but is not exported (fix:
  `visibility=widen`, or move it along); `imports=fix` on some moves out of a file but not all.
- An import whose bindings all leave goes, unless its module runs code when it loads (a top-level
  `register();`, `if (…) {…}`, `module.exports = …`, a decorator, `export default make()`, a top-level
  `await`, a variable whose initializer calls something such as `export const installed =
  registry.set("ready", true);`, or reads a property, which can run a getter, a class with a `static` block,
  a `static` field that calls something or a member decorator, or a stylesheet): then it stays as `import "./register";`, so the code
  still runs. A project module it loads in turn counts too (`facade.ts` importing a `setup.ts` that runs
  `register();`). A bare line keeps its attributes (`with { type: "css" }`). A type import, a JSON
  module, a package imported by name and a module of declarations, literals and inline functions only
  are dropped. An importer re-pointed to a module that imports the old one itself gets no bare line: the
  new module loads the old one. A statement left with inline `type` names only gets a bare line beside it,
  because a transpiler drops a type-only import.
- Warned, with the op: a name reached through a namespace import (`U.moved`: a second namespace
  import plus a `regex` op), a string path in a call (`import("…")`, `jest.mock("…")`), two files
  that now import each other (moves into a third file).

`visibility=widen` lets the move change visibility instead of refusing: in TypeScript it adds
`export`; in Swift it drops `private`/`fileprivate` inside a module, and across modules makes the
moved type and its members `public`.

**Swift.** Swift imports modules, not names. Inside one module the target gets the source's
module imports as written (`@testable import App` stays `@testable`) and nothing else changes. An
import under `#if` is not copied: it is a warning whose op copies the whole `#if` block. Across
modules (read from `Package.swift`, custom `path:` included) every user of a moved declaration
gains `import <Module>`, the moved API needs `public`, a struct built from outside gets a proposed
`public init`, and every module that gains the import without depending on the target module is a
warning with the `Package.swift` op. The same warning comes when the target gains a source import of
another module of the package that the target's module does not depend on. Moved code that names a declaration of a module the target
cannot see is a WARNING, not a refusal, with the moves that would fix it: an implicit `self`
member reads the same as a top-level name, so only the compiler can tell. Run the build in
`--verify`. Source imports stay: Swift does not fail on an unused import.

**PHP.** A method moved between classes carries the `use` lines it needs and the source drops the
ones it no longer needs. A class that changes namespace (PSR-4 from `composer.json`) is followed
everywhere: `use` lines re-pointed, group `use A\{B, C}` split, same-namespace users given a `use`
line, `\Old\Ns\Class` in code rewritten, and a class name in a string (a config) warned with its
op. A moved `function` or top-level `const` is followed the same way through `use function` and
`use const`. Classes, functions and constants are separate PHP namespaces: when the source namespace keeps
another kind by the moved name, only `\Old\Ns\Name` in a position of the moved kind is rewritten, and the
other spellings are a warning, as is one inside a string. A new file starts with `<?php`, the source's `declare(strict_types=1)` and its PSR-4
namespace; a class in a file of another name is warned (PSR-4 would not load it).

**How it reads the code.** TypeScript and JavaScript go through the TypeScript compiler's parser
when a GenesisTools checkout is found: exact import spans in any formatting, exact declarations,
and scope-aware use (a parameter or local that shadows an import no longer keeps it). The plugin
copy finds the checkout through `GENESIS_TOOLS_PATH`, then `~/.genesis-tools/install.json` (every
`tools` run keeps it current, `tools update` included), then its own folder, then Claude's
directory marketplace, then `tools` on PATH (`plugins/genesis-tools/lib/locate-genesis-tools.ts`).
Without a checkout it reads with patterns and prints one warning with the install command.
`FABLE_REPLACE_PARSER=text` forces the pattern reader. Swift and PHP are read with patterns.

It is not a type checker: Swift's implicit `self`, for one, stays a compiler question. Every doubt
keeps an import, because a spare import fails a lint and a missing one fails the build. Run the
typechecker or the build in `--verify`.

## Renames: the two forks

- **Renaming a PUBLIC API:** the `export { old }` barrel line is in scope, rename it and its
  consumers, the old name should disappear.
- **Renaming an INTERNAL helper that a barrel still publishes as `old`:** alias on the way in
  (`import { newName as old }`), keep `export { old }` exactly, leave the barrel's consumers
  untouched. A blanket regex rename silently breaks this contract.

The two look identical in a grep and want opposite edits. Grep for `export {` before any
blanket rename, and say in the sweep which fork you chose. If the brief does not say, ask.

Several symbols in overlapping file sets: build one file list per symbol from `countMatches`
(a listed file that lacks the symbol is a MISS), and wrap the batch in `mergeFileEdits` so a
shared file is not "listed twice". `sameOpsAcross` carries ONE op list and therefore ONE
`expect`; the moment per-file counts differ, build the edits from the counts map instead.
