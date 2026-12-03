import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import {
    commandTokenIndex,
    commandWord,
    lastSimpleCommandOnLine,
    nextRawArgument,
    rawToken,
    type ShellScan,
    type Span,
    scanShell,
    splitPipeline,
    stripShellNoise,
    tokenize,
} from "@genesiscz/utils/shell/scan";
import { shellWordSpans } from "@genesiscz/utils/shell/words";
import { hookDiag } from "../log";

/**
 * Everything the hook reads OUT of a command's text: the directories it works in, and the
 * files it names. Both go through the scanner rather than a regex over the raw command,
 * because the scanner blanks quoted spans and heredoc bodies. Without that, the wrap-up
 * note's own text (which quotes worktree paths) would be read as paths the command touched.
 */

/**
 * The argument as a PLAIN path, or `null` when the shell would not read it that way.
 *
 * `rawToken` and `nextRawArgument` are naive quote matchers over raw text: they know nothing
 * about backslash escapes, command substitution, or adjacent quoted runs such as `'a'b'c'`.
 * Guessing there would hand a path the shell never meant to `git -C`. So anything with an
 * escape, an inner quote, a substitution or a variable is REFUSED. A missing path costs one
 * diff; a wrong path is a wrong answer.
 */
export function plainArgument(raw: string | null): string | null {
    if (!raw) {
        return null;
    }

    const quoted = /^(['"])(.*)\1$/.exec(raw);
    const value = quoted?.[2] ?? raw;

    if (value.length === 0 || value === "-" || /["'\\$`]/.test(value)) {
        return null;
    }

    return value;
}

/** `NAME=` at the head of a token: a shell assignment, never a path. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;
/** `NAME=value` in the original text: the value quoted whole, or unquoted up to the shell's next separator. */
const ASSIGNMENT_TEXT = /^([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|()<>'"]*)/;
/** Where the shell ends an unquoted word, whatever follows without a space. */
const WORD_END = /[;&|()<>]/;
const DECLARING = new Set(["export", "readonly", "declare", "typeset"]);
/** A bare variable reference, with or without braces. */
const VARIABLE = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/;

/**
 * The raw argument up to where the shell ends the word. `rawToken` and `nextRawArgument` read to the next space, so a
 * separator that touches the word comes along: `cd dir;`, `cd dir&& x`, `(cd dir)`, `a.ts|| exit`. Such a word names a
 * path that never exists, and the folder or the file went unwatched (2026-11-01: 743 calls began `cd <dir>;`). A
 * quoted word ends at its own quote and is returned whole.
 */
function shellWord(raw: string | null): string | null {
    if (!raw || raw.startsWith('"') || raw.startsWith("'")) {
        return raw;
    }

    const end = raw.search(WORD_END);

    return end === -1 ? raw : raw.slice(0, end) || null;
}

/**
 * The word a token starts, read from the original text with its quotes, up to the first separator that is shell code.
 * A token inside double quotes is the `$W` of `"$W/a;b"`: the scanner blanks the quoted `/a;b`, so that `;` is part of
 * the path. Cutting there, as `shellWord` does for a word whose quotes are gone, watched `/tmp/a` for a command that
 * named only `/tmp/a;b` (eve on #693, 2026-11-02). A separator is code when the scan kept it, or when it lies inside
 * or right after the token as its unit was scanned (a `bash -c` body, which the outer scan blanks whole).
 */
function codeWord(scanned: ShellScan, token: Span): string | null {
    const { command, cleaned } = scanned;
    const start = token.start > 0 && /["']/.test(command[token.start - 1] ?? "") ? token.start - 1 : token.start;
    const raw = /^\S+/.exec(command.slice(start))?.[0] ?? token.text;
    const tokenEnd = token.start + token.text.length;
    const closesBody =
        start === token.start && /["']/.test(command[tokenEnd] ?? "") && cleaned[tokenEnd] !== command[tokenEnd];
    const word = closesBody ? raw.slice(0, tokenEnd - start) : raw;

    for (let at = 0; at < word.length; at += 1) {
        const offset = start + at;

        if (WORD_END.test(word[at] ?? "") && (cleaned[offset] === command[offset] || offset <= tokenEnd)) {
            return word.slice(0, at) || null;
        }
    }

    return word;
}

/**
 * The value of `NAME=value` at `start` of the original text, as written (quotes kept), and where it ends. `text` is
 * `null` when the value is not one plain word (`V=a"b"`, `V=$(pwd)x`): it goes on past what the pattern read.
 */
function assignedText(command: string, start: number): { text: string | null; end: number } {
    const match = ASSIGNMENT_TEXT.exec(command.slice(start));
    const end = start + (match?.[0].length ?? 0);
    const next = command[end];

    if (!match || (next !== undefined && !/\s/.test(next) && !WORD_END.test(next))) {
        return { text: null, end };
    }

    return { text: match[2] ?? null, end };
}

function scan(command: string, what: string): ShellScan | null {
    try {
        return scanShell(command);
    } catch (err) {
        // A scanner that throws must not cost the capture its cwd root.
        hookDiag(`Could not scan the command for ${what}`, { err });
        return null;
    }
}

/**
 * Values the command assigns to ITSELF, so `P=/some/dir && cd "$P"` can be followed.
 *
 * 🛑 The command's own text is the only source. The environment is never read, because a
 * `$HOME` or a `$PWD` resolved from this process is not what the command saw, and a wrong
 * directory handed to `git -C` is a wrong answer rather than a missing one.
 *
 * Measured 2026-09-22: a `fable-replace` sweep written as `P=<worktree>` then `cd "$P"` left
 * the hook watching the session cwd, which was a DIFFERENT checkout, so two edited files
 * produced no diff at all. Assignments are the common shape for a long path.
 *
 * The callers walk the statements in order and apply each element's assignments AFTER reading
 * its arguments, so a `$V` means the value the shell had at that point: `V=/one; cat "$V/a";
 * V=/two; cat "$V/b"` names `/one/a` and `/two/b`. Only an element made of assignments alone
 * keeps them (`V=/x cat "$V"` sets V for that one command), and a value `plainArgument` does not
 * accept (`V=$(pwd)`) forgets the earlier one rather than keep a value the shell no longer has.
 *
 * A value may start with a variable the command set before it (`W=$S/worktrees/x`, also left to right in one
 * statement, `S=/a W=$S/b`): a `cd $W` after it was dropped, and a worktree's edit printed nothing (2026-11-01).
 */
function applyAssignments({
    command,
    tokens,
    known,
}: {
    command: string;
    tokens: Span[];
    known: Map<string, string>;
}): void {
    const assigned: Array<[string, string | null]> = [];
    // What the shell has assigned so far in this statement, which a later value may name.
    const scope = new Map(known);
    // `export P=/x` (and `readonly`, `declare`) sets P for the rest of the command as a bare assignment does.
    const declares = tokens.length > 0 && DECLARING.has(rawToken(command, tokens[0] as Span));

    // The end of the value read last: `W="$B/x"` scans as `W=` and `$B`, and `$B` is part of the value.
    let valueEnd = -1;

    for (const token of declares ? tokens.slice(1) : tokens) {
        if (token.start < valueEnd) {
            continue;
        }

        const raw = rawToken(command, token);
        const head = ASSIGNMENT.exec(raw);
        const name = head?.[1];

        if (declares && !head) {
            // `export P` or a flag (`declare -x`): no value here.
            continue;
        }

        if (!head || !name) {
            return;
        }

        // Read from the original text, which keeps the quotes `rawToken` strips and stops at a `;` that touches it.
        const { text, end } = assignedText(command, token.start);
        const plain = plainArgument(text);
        // A value with a space is never kept: bash splits an unquoted `$V` there, zsh does not, so a use cannot be read.
        // The shell expands the `~` of `W=~/x` when it assigns, so a later `cd $W` reads the value as it is.
        const value =
            text !== null && /\s/.test(text)
                ? null
                : plain !== null
                  ? homeOf(text, plain)
                  : expandVariable(text, scope);

        valueEnd = end;

        assigned.push([name, value]);

        if (value) {
            scope.set(name, value);
        } else {
            scope.delete(name);
        }
    }

    for (const [name, value] of assigned) {
        if (value) {
            known.set(name, value);
        } else {
            known.delete(name);
        }
    }
}

/**
 * The value of a `$NAME` the command set earlier, or `null`.
 *
 * Single quotes do not expand in shell, so `'$P'` is the literal text and must never be
 * substituted. Anything more involved than a bare reference (`${P:-/tmp}`, `$P/sub`) is
 * refused, for the same reason `plainArgument` refuses a substitution.
 */
function variableValue(raw: string | null, known: Map<string, string>): string | null {
    if (!raw) {
        return null;
    }

    const quoted = /^(['"])(.*)\1$/.exec(raw);

    if (quoted?.[1] === "'") {
        return null;
    }

    const match = VARIABLE.exec(quoted?.[2] ?? raw);
    const name = match?.[1] ?? match?.[2];

    return name ? (known.get(name) ?? null) : null;
}

/**
 * Long flags that hand a program the folder it works in, as the next word or after `=`: `bun --cwd`, `pnpm --dir`,
 * `make --directory`, `git --work-tree`, `gunicorn --chdir`, and a script's own `--root`.
 */
const DIR_FLAGS = new Set(["--cwd", "--dir", "--directory", "--root", "--chdir", "--workdir", "--work-tree"]);
/** `-C <folder>`: git, make, tar and pnpm work there. `grep -C 3` names a number, which no folder test passes. */
const SHORT_DIR_FLAG = "-C";

/**
 * A folder the command names, in order. `cd` moves the shell there. `flag` and `argument` hand it to the program of
 * their element: a folder flag (`--cwd <dir>`, `-C <dir>`), or an argument of a script runner, which counts only when
 * it is a folder inside a git repository (`programDirs`).
 */
interface DirTarget {
    kind: "cd" | "flag" | "argument";
    path: string;
    element?: number;
    git?: boolean;
}

/** Every folder target the command names, in order, read from the ORIGINAL text. */
function dirTargets(command: string, withPrograms = true): DirTarget[] {
    const targets: DirTarget[] = [];
    const scanned = scan(command, "the folders it works in");

    if (!scanned) {
        return targets;
    }

    const known = new Map<string, string>();

    for (const unit of scanned.units) {
        for (const statement of unit) {
            const elements = splitPipeline(statement);

            for (const element of elements) {
                const tokens = tokenize(element);
                const index = commandTokenIndex(tokens, scanned.command);
                const token = index === -1 ? undefined : tokens[index];
                const word = token ? commandWord(token.text) : "";

                if (token && word === "cd") {
                    const raw = shellWord(nextRawArgument(command, token.start + token.text.length));
                    // The shell expands `~` in `cd ~/x`; resolved against the cwd it named a folder that never exists.
                    // A variable's value was expanded when it was assigned (`applyAssignments`).
                    const target = wordValue(raw, known);

                    if (target) {
                        targets.push({ kind: "cd", path: target });
                    }
                } else if (token && withPrograms) {
                    programTargets({ scanned, element, token, known, script: INTERPRETER.test(word), into: targets });
                }

                // A pipeline stage runs in a subshell: its assignments end with it.
                if (elements.length === 1) {
                    applyAssignments({ command, tokens, known });
                }
            }
        }
    }

    return targets;
}

/** A word's plain value, `~` and the command's own variables expanded; null when the shell would read it otherwise. */
function wordValue(raw: string | null, known: Map<string, string>): string | null {
    const plain = plainArgument(raw);

    return plain !== null ? homeOf(raw, plain) : (variableValue(raw, known) ?? expandVariable(raw, known));
}

/**
 * The raw words after `from` up to the end of its element, quotes kept: `nextRawArgument` read one after another. The
 * scanner trims the quoted words it blanked off the element's end, so the end is found past them in the cleaned text,
 * and a newline ends the words, because what follows it (a heredoc body) is no argument.
 */
function rawWords(scanned: ShellScan, from: number, element: Span): string[] {
    const { command, cleaned } = scanned;
    let end = element.start + element.text.length;

    while (end < cleaned.length && (cleaned[end] === " " || cleaned[end] === "\t")) {
        end += 1;
    }

    return shellWordSpans(command.slice(from, end)).map((word) => command.slice(from + word.start, from + word.end));
}

/**
 * The folders one element hands its program: the value of each folder flag, and, for a script runner (`bun x.ts <dir>`),
 * every path-shaped argument, which `programDirs` keeps only when it is a folder inside a git repository. The words are read
 * from the original text one after another, because the scanner blanks a quoted word and leaves it no token: in
 * `bun '/x/renames.ts' '<checkout>'`, the checkout is the second quoted word in a row.
 */
function programTargets({
    scanned,
    element,
    token,
    known,
    script,
    into,
}: {
    scanned: ShellScan;
    element: Span;
    token: Span;
    known: Map<string, string>;
    script: boolean;
    into: DirTarget[];
}): void {
    const words = rawWords(scanned, token.start + token.text.length, element).map((word) => shellWord(word));
    // After a bare `--` the words are operands: `sed -i -- 's/a/b/' x.ts --cwd /other` names no working folder.
    let optionsEnded = false;

    for (let at = 0; at < words.length; at += 1) {
        const raw = words[at] ?? null;

        if (raw === null) {
            continue;
        }

        if (raw === "--") {
            optionsEnded = true;
            continue;
        }

        if (commandWord(token.text) === "git") {
            if (raw === "-c") {
                at += 1;
                continue;
            }
            if (!raw.startsWith("-")) {
                break;
            }
        }

        if (!optionsEnded && (DIR_FLAGS.has(raw) || raw === SHORT_DIR_FLAG)) {
            const value = wordValue(words[at + 1] ?? null, known);

            if (value) {
                into.push({
                    kind: "flag",
                    path: value,
                    element: element.start,
                    git: commandWord(token.text) === "git",
                });
            }

            at += 1;
            continue;
        }

        const eq = raw.indexOf("=");

        if (!optionsEnded && raw.startsWith("--") && eq > 0 && DIR_FLAGS.has(raw.slice(0, eq))) {
            const value = wordValue(raw.slice(eq + 1), known);

            if (value) {
                into.push({
                    kind: "flag",
                    path: value,
                    element: element.start,
                    git: commandWord(token.text) === "git",
                });
            }

            continue;
        }

        const value = script ? wordValue(raw, known) : null;

        if (value && pathShaped(value) && !value.startsWith("-")) {
            into.push({ kind: "argument", path: value });
        }
    }
}

/**
 * Every directory this command could have worked in: the session cwd, plus the target of
 * EVERY `cd` it names, relative ones included. The first entry is the session cwd and the last
 * is the folder the command ends in, so a folder it returns to (`cd sub && cd ..`) is named again
 * at the end.
 *
 * A directory that does not exist cannot be one the command changed, so it is dropped here.
 * That is also the backstop for a target the raw read got wrong in a way `plainArgument` did
 * not catch.
 */
export function commandDirs(command: string, cwd: string): string[] {
    return walkDirs(command, cwd, false).dirs;
}

/**
 * The folders the command hands a program to work in, which no `cd` reaches: the value of a folder flag
 * (`fable-replace --cwd <checkout>`, `git -C <checkout> apply`, `make -C <dir>`), and the repository of a folder given
 * to a script runner (`bun renames.ts <checkout>`, `bun x.ts <checkout>/packages/a`), as its top folder. Session a1523c66
 * on 2026-11-24 edited a second checkout both ways from a cwd in the first, and the hook watched only the first: the
 * `renames.ts` edit printed nothing.
 *
 * A relative value is read from the folder the command is in at that point, then from the cwd. A flag's value must be
 * a directory. An argument must be a folder inside a git repository, found by `stat` alone, and a folder inside a
 * repository the command already works in (an output folder, a cache) adds nothing, because each root costs a
 * `git rev-parse` and a `git status`. A non-script program's folder argument counts nowhere: on three days of real
 * commands (2026-11-25), 539 `find`, `tools hub link --repo` and `tools rm -n` calls would have watched 139 more
 * repositories for no edit. The cwd and the `cd` targets are left out: `commandDirs` has them.
 */
export function programDirs(command: string, cwd: string): string[] {
    const walked = walkDirs(command, cwd, true);

    return walked.programs.filter((dir) => !walked.dirs.includes(dir));
}

/**
 * The folders a call works in: `commandDirs`, then, for a command that may write, its `programDirs`. The pre phase takes
 * its roots and the bases of its named paths from here, and the post phase reads the named paths against them again.
 */
export function workDirs(command: string, cwd: string, readOnly: boolean): string[] {
    const walked = walkDirs(command, cwd, !readOnly);

    return [...walked.dirs, ...walked.programs.filter((dir) => !walked.dirs.includes(dir))];
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** `withPrograms: false` tests no program target, so a caller that wants only the `cd` folders pays no `stat` for them. */
function walkDirs(command: string, cwd: string, withPrograms: boolean): { dirs: string[]; programs: string[] } {
    const dirs = [cwd];
    const programs: string[] = [];
    // The repositories a script got a folder inside of, which the shell's own folders may already cover.
    const within: string[] = [];
    // A relative `cd` moves from wherever the PREVIOUS one landed: `cd packages && cd api` works
    // in `<cwd>/packages/api`, which resolving both against the session cwd never finds. The
    // session cwd stays the fallback for a `cd` that ran in a subshell, which the text alone
    // cannot always tell apart; a guess that does not exist is dropped below either way.
    let current = cwd;
    let previousElement: number | undefined;
    let gitCurrent = cwd;
    // `repositoryTop` stats and walks up to a `.git`: probe each candidate once per command, and stop at the first hit.
    const tops = new Map<string, string | null>();

    for (const target of dirTargets(command, withPrograms)) {
        const from = target.git && target.element === previousElement ? gitCurrent : current;
        previousElement = target.element;
        const candidates = isAbsolute(target.path)
            ? [target.path]
            : [...new Set([resolve(from, target.path), resolve(cwd, target.path)])];

        if (target.kind !== "cd") {
            if (!withPrograms) {
                continue;
            }

            const dir = target.kind === "flag" ? candidates.find(isDirectory) : firstRepositoryTop(candidates, tops);

            if (dir && target.git) {
                gitCurrent = dir;
            }
            if (dir && !programs.includes(dir)) {
                programs.push(dir);
            }

            if (dir && target.kind === "argument" && !candidates.includes(dir)) {
                within.push(dir);
            }

            continue;
        }

        const dir = candidates.find((candidate) => existsSync(candidate));

        if (!dir) {
            continue;
        }

        current = dir;

        if (!dirs.includes(dir)) {
            dirs.push(dir);
        }
    }

    if (dirs.at(-1) !== current) {
        dirs.push(current);
    }

    if (within.length === 0) {
        return { dirs, programs };
    }

    const watched = new Set(dirs.map(repositoryTop));

    return { dirs, programs: programs.filter((dir) => !(within.includes(dir) && watched.has(dir))) };
}

/** The top folder of the git repository that holds `dir`: the nearest folder up with a `.git`, by `stat` alone. */
/** The first candidate inside a repository gives the answer; each candidate is probed at most once per command. */
function firstRepositoryTop(candidates: readonly string[], tops: Map<string, string | null>): string | undefined {
    for (const candidate of candidates) {
        let top = tops.get(candidate);

        if (top === undefined) {
            top = repositoryTop(candidate);
            tops.set(candidate, top);
        }

        if (top !== null) {
            return top;
        }
    }

    return undefined;
}

function walkToGit(dir: string): string | null {
    for (let at = dir; ; at = dirname(at)) {
        if (existsSync(resolve(at, ".git"))) {
            return at;
        }

        if (dirname(at) === at) {
            return null;
        }
    }
}

function realOf(path: string): string | null {
    try {
        return realpathSync(path);
    } catch {
        return null;
    }
}

/**
 * The checkout that holds `dir`, found from its real path: a link into another checkout belongs to that checkout, not
 * to the one the link sits in. The answer keeps the caller's spelling when that spelling reaches the same checkout, so
 * a cwd behind a link (macOS /tmp) still matches the folders spelled from it.
 */
function repositoryTop(dir: string): string | null {
    if (!isDirectory(dir)) {
        return null;
    }

    const real = realOf(dir);
    const top = real ? walkToGit(real) : null;
    const spelled = walkToGit(dir);

    if (!top) {
        // A real path outside every checkout belongs to none, also when the link to it sits in one. The spelling
        // answers only when the real path is unknown.
        return real ? null : spelled;
    }

    return spelled && realOf(spelled) === top ? spelled : top;
}

/** `~` and `~/x` only. `~user` is a different lookup and is left alone. */
function expandHome(value: string): string {
    if (value === "~") {
        return homedir();
    }

    return value.startsWith("~/") ? resolve(homedir(), value.slice(2)) : value;
}

/**
 * `value`, the plain reading of the word `raw`, with a leading `~` read as the shell reads it: the home folder only
 * when the word was written unquoted and starts with it. `cd '~'`, `cd "~/work"` and `--out=~/x` name a folder called
 * `~`, and reading them as the home folder watched a repository the command never named (eve on #693, 2026-11-02).
 */
function homeOf(raw: string | null, value: string): string {
    return value === raw ? expandHome(value) : value;
}

/**
 * A flag's value when it carries one: `--out=/tmp/x` names `/tmp/x`. The flag itself never
 * names a path, so the part before `=` is dropped rather than tested.
 */
function flagValue(value: string): string {
    if (!value.startsWith("-")) {
        return value;
    }

    const eq = value.indexOf("=");

    return eq === -1 ? value : value.slice(eq + 1);
}

/**
 * A candidate only needs to LOOK like a path here; whether it exists is the caller's test.
 *
 * A URL is excluded because `https://host/p` resolves to a real-looking relative path. A
 * newline is excluded because a quoted argument that spans lines is prose, never a path: a
 * commit message or a heredoc-ish string, and reading one as a path only burns a slot.
 * A space is NOT excluded, because `/Users/x/My Notes/a.md` is a real path people pass.
 */
function pathShaped(value: string): boolean {
    return value.includes("/") && !value.includes("://") && !value.includes("\n");
}

/** `$NAME/rest` or `${NAME}/rest`: a variable reference, then a plain remainder. `$V}` and `${V` are not. */
const VARIABLE_PREFIX = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(\/[^"'\\$`]*)?$/;

/**
 * A path that starts with a variable the command set to a plain value earlier (`V=/vault; cat "$V/a.md"`).
 * The same rule as `variableValue`: only the command's own assignments, never the environment, and only
 * a plain remainder, so the result is what the shell saw. Long vault paths are written this way, and
 * refusing them left a sweep's files with no diff (2026-10-01).
 */
function expandVariable(raw: string | null, known: Map<string, string>): string | null {
    if (!raw || known.size === 0) {
        return null;
    }

    const quoted = /^(['"])(.*)\1$/.exec(raw);

    if (quoted?.[1] === "'") {
        return null;
    }

    const match = VARIABLE_PREFIX.exec(quoted?.[2] ?? raw);
    const name = match?.[1] ?? match?.[2];
    const base = name ? known.get(name) : undefined;

    return base ? base + (match?.[3] ?? "") : null;
}

/**
 * `token` is one shell word with its quotes, already cut where the shell ends it: the statement's `;` comes with its
 * last token (`perl -pi … a.ts; echo ok`), and `a.ts;` is a file that never exists, so the edit went unwatched
 * (2026-10-15, a background `perl -pi`).
 */
function add({
    into,
    token,
    bases,
    known = new Map(),
}: {
    into: string[];
    token: string | null;
    bases: string[];
    known?: Map<string, string>;
}): void {
    const plain = plainArgument(token) ?? expandVariable(token, known);

    if (plain === null) {
        return;
    }

    // `P=/some/dir` is an assignment, not an argument. Reading it as a path joined the whole
    // token onto the cwd and produced `<cwd>/P=/some/dir`, which can never exist and cost one
    // of the few named slots. The assignment itself is followed by `applyAssignments` instead.
    if (ASSIGNMENT.test(plain)) {
        return;
    }

    const value = homeOf(token, flagValue(plain));

    if (!pathShaped(value)) {
        return;
    }

    if (isAbsolute(value)) {
        if (!into.includes(value)) {
            into.push(value);
        }

        return;
    }

    // A relative path is read against every directory the command works in, because the `cd`
    // that selected one may sit in the same command. The first that exists wins; when none
    // does, the cwd reading is kept so a file the command CREATES is still watched.
    const resolved = bases.map((base) => resolve(base, value));
    const chosen = resolved.find((candidate) => existsSync(candidate)) ?? resolved[0];

    if (chosen && !into.includes(chosen)) {
        into.push(chosen);
    }
}

/**
 * The folder a `git -C <dir> …` element works in, or null. Git reads the element's relative paths
 * against it, so the session cwd, where the same relative path often exists too (a worktree and its
 * main checkout), must not win: `git -C $W add src/a.ts` watched the main checkout's `src/a.ts`,
 * and a merge there then rendered as this command's named edit (2026-10-15). Only the options
 * before the subcommand count, because `git commit -C <commit>` reuses a commit message.
 */
function gitDirectory({
    command,
    tokens,
    bases,
    known,
}: {
    command: string;
    tokens: Span[];
    bases: string[];
    known: Map<string, string>;
}): string | null {
    const index = commandTokenIndex(tokens, command);
    const word = index === -1 ? undefined : tokens[index];

    if (!word || commandWord(word.text) !== "git") {
        return null;
    }

    let dir: string | null = null;

    for (let at = index + 1; at < tokens.length; at += 1) {
        const token = tokens[at] as Span;
        const text = rawToken(command, token);

        if (text !== "-C" && text !== "-c") {
            if (text.startsWith("-")) {
                continue;
            }

            break;
        }

        const raw = nextRawArgument(command, token.start + token.text.length);
        const next = tokens[at + 1];

        // An unquoted value is the next token. A quoted one was blanked and has no token.
        if (next && raw !== null && rawToken(command, next) === raw) {
            at += 1;
        }

        if (text === "-c") {
            continue;
        }

        const word = shellWord(raw);
        const value = plainArgument(word) ?? variableValue(word, known) ?? expandVariable(word, known);

        if (!value) {
            return null;
        }

        // `git -C a -C b` works in `a/b`.
        const from: string[] = dir ? [dir] : bases;
        const candidates: string[] = isAbsolute(value) ? [value] : from.map((base) => resolve(base, value));
        dir = candidates.find((candidate) => existsSync(candidate)) ?? null;

        if (!dir) {
            return null;
        }
    }

    return dir;
}

/**
 * Absolute paths the command NAMES, plus relative ones resolved against `bases`.
 *
 * Two reads per token, because the two shapes need different handling. `rawToken` recovers an
 * unquoted token (`tee /tmp/x`), and `nextRawArgument` recovers the argument AFTER it, which
 * is how a quoted path is found at all: the scanner blanks a quoted span, so `"…/note.md"`
 * produces no token of its own.
 */
export function namedArguments(command: string, bases: string[]): string[] {
    const found = walkNamed({ command, bases, readings: false }).found;

    return [...new Set([...found, ...scriptPaths(command, bases)])];
}

const INTERPRETER = /^(?:python[0-9.]*|node|bun|deno|perl|ruby|php)$/;
const HEREDOC_OPENER = /<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/;
const INLINE_SCRIPT =
    /(?:^|[\s;&|(])(?:\S*\/)?(?:python[0-9.]*|node|bun|deno|perl|ruby|php)(?:\s+-[A-Za-z-]+)*?\s+(?:-c|-e|-r|--eval)\s+(['"])/g;
const SCRIPT_LITERAL = /(["'`])([^"'`\n]+)\1/g;

/**
 * Existing files named by a quoted literal (absolute, `~/`, or relative to one of `bases`) inside a
 * script an interpreter RUNS: the body of `python3 - <<'EOF'` (no script file, so the heredoc is the program) and the
 * argument of `-c`/`-e`/`-r`/`--eval`. The scanner blanks both, so `open(os.path.expanduser(
 * '~/.ssh/config'),'w')` in a heredoc edited a file outside every repository with no diff
 * (2026-10-20, session be21be54). A heredoc fed to a command with a script file (`bun cli.ts
 * <<'SPEC'`) stays data. Only files that exist now: a literal that names nothing (`"/api/x"`)
 * would only take one of the few named slots, and a creation found this way is not shown anyway.
 */
export function scriptPaths(command: string, bases: string[] = []): string[] {
    const found: string[] = [];
    let cleaned = command;

    try {
        cleaned = stripShellNoise(command);
    } catch (err) {
        // Without the scanner every character counts as code, which is how scripts were read before it was asked.
        hookDiag("Could not scan the command for script paths", { err });
    }

    for (const script of [...interpreterHeredocs(command, cleaned), ...inlineScripts(command, cleaned)]) {
        for (const match of script.matchAll(SCRIPT_LITERAL)) {
            const value = match[2] ?? "";

            if (/[$*?{}%\\]/.test(value) || value.includes("://")) {
                continue;
            }

            // `open('config.json')` names a file of the folder the command runs in. A relative literal with a
            // space or a leading dash is prose or a flag, never a path.
            const relativeOk = !/\s/.test(value) && !value.startsWith("-");
            const candidates =
                value.startsWith("/") || value.startsWith("~/")
                    ? [expandHome(value)]
                    : relativeOk
                      ? // The folder the command last `cd`-ed into first: `cd /other && python3 -c "open('x')"` runs there.
                        [...bases].reverse().map((base) => resolve(base, value))
                      : [];
            const path = candidates.find(isFile);

            if (path && !found.includes(path)) {
                found.push(path);
            }
        }
    }

    return found;
}

/**
 * A literal is any quoted text, so it can name a path the system refuses to stat: `/repo/package.json/x` is
 * ENOTDIR, a long one ENAMETOOLONG. `throwIfNoEntry` covers ENOENT only, and one such literal must not cost
 * the command every other path it names.
 */
function isFile(path: string): boolean {
    try {
        return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
    } catch (err) {
        hookDiag("Could not stat a path a script names", { err, path });
        return false;
    }
}

/**
 * Whether the character at `index` is shell code: the scanner blanks quoted spans, comments and heredoc bodies in
 * `cleaned` and keeps every offset. A `node -e '…'` example inside `cat > notes.md <<'SPEC'` is data, not a script.
 */
function isCode(command: string, cleaned: string, index: number): boolean {
    const char = command[index] ?? " ";

    return cleaned[index] === char && !/\s/.test(char);
}

function interpreterHeredocs(command: string, cleaned: string): string[] {
    const lines = command.split("\n");
    const bodies: string[] = [];
    const starts: number[] = [];

    lines.reduce((offset, line) => {
        starts.push(offset);
        return offset + line.length + 1;
    }, 0);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const opener = HEREDOC_OPENER.exec(line);
        const simple = opener ? lastSimpleCommandOnLine(line.slice(0, opener.index)) : "";
        const word = simple.trim() ? line.lastIndexOf(simple.trim(), opener?.index) : -1;

        if (!opener || !runsStdin(simple) || word < 0 || !isCode(command, cleaned, (starts[i] ?? 0) + word)) {
            continue;
        }

        const body: string[] = [];
        const delim = opener[3];
        let j = i + 1;

        for (; j < lines.length; j++) {
            const text = lines[j] ?? "";

            if ((opener[1] === "-" ? text.replace(/^\t+/, "") : text) === delim) {
                break;
            }

            body.push(text);
        }

        bodies.push(body.join("\n"));
        i = j;
    }

    return bodies;
}

/** `python3 -`, `node`, `env X=1 perl -w`: an interpreter whose arguments are all flags, so it reads its program from stdin. */
function runsStdin(simple: string): boolean {
    const words = simple.split(/\s+/).filter((word) => word && !ASSIGNMENT.test(word));

    if (words[0] === "env") {
        words.shift();
    }

    const program = words[0]?.split("/").pop() ?? "";

    return (
        INTERPRETER.test(program) && words.slice(1).every((word) => word.startsWith("-") && !/^-(c|e|r)$/.test(word))
    );
}

function inlineScripts(command: string, cleaned: string): string[] {
    const scripts: string[] = [];

    for (const match of command.matchAll(INLINE_SCRIPT)) {
        const program = (match.index ?? 0) + (/^[\s;&|(]/.test(match[0]) ? 1 : 0);

        if (!isCode(command, cleaned, program)) {
            continue;
        }

        const quote = match[1] ?? "'";
        const start = (match.index ?? 0) + match[0].length;
        let end = start;

        // A single-quoted span has no escapes in the shell; a double-quoted one ends at the first unescaped quote.
        while (end < command.length && command[end] !== quote) {
            end += quote === '"' && command[end] === "\\" ? 2 : 1;
        }

        // The interpreter receives the shell's decoded text: `"open(\"/tmp/x\")"` reaches python as `open("/tmp/x")`.
        const raw = command.slice(start, end);
        scripts.push(quote === '"' ? raw.replace(/\\(["\\$`])/g, "$1") : raw);
    }

    return scripts;
}

/**
 * What the relative paths of a `git -C <dir>` element name: `scoped`, read inside `<dir>`, and
 * `misread`, the same tokens read against each of `bases` the way a parser that ignores `-C`
 * reads them, minus every path the rest of the command names. `mentionsOf` reads tokens out of
 * the text with no statement structure, so it drops `misread` and adds `scoped`: through it,
 * `git -C /other add src/a.ts` still named `main/src/a.ts` (eve on #520, 2026-10-15).
 */
export function gitDirReadings(command: string, bases: string[]): { scoped: string[]; misread: string[] } {
    if (!command.includes("-C")) {
        return { scoped: [], misread: [] };
    }

    const walked = walkNamed({ command, bases, readings: true });
    const kept = new Set([...walked.found, ...walked.outside]);

    return { scoped: walked.scoped, misread: walked.misread.filter((path) => !kept.has(path)) };
}

interface Walked {
    found: string[];
    /** Relative tokens of `git -C` elements, read inside their folder. */
    scoped: string[];
    /** The same tokens read against every base. */
    misread: string[];
    /** Every other token read against every base, so a path named outside `git -C` is kept. */
    outside: string[];
}

function walkNamed({ command, bases, readings }: { command: string; bases: string[]; readings: boolean }): Walked {
    const walked: Walked = { found: [], scoped: [], misread: [], outside: [] };
    const scanned = scan(command, "named paths");

    if (!scanned) {
        return walked;
    }

    const known = new Map<string, string>();
    let current = bases[0];
    // The folders a `cd` that failed leaves the shell in: `cd ./missing || touch x` writes x where the shell was.
    // Only an `&&` right after the `cd` proves it moved, and drops them.
    let unmoved: string[] = [];
    let afterCd: number | null = null;

    for (const unit of scanned.units) {
        for (const statement of unit) {
            if (afterCd !== null) {
                if (command.slice(afterCd, statement.start).includes("&&")) {
                    unmoved = [];
                }

                afterCd = null;
            }

            const elements = splitPipeline(statement);

            for (const element of elements) {
                const tokens = tokenize(element);
                const gitDir = gitDirectory({ command, tokens, bases: current ? [current] : bases, known });
                const elementBases = current ? [...new Set([current, ...unmoved])] : bases;
                const program = tokens[commandTokenIndex(tokens, command)];
                const targets: DirTarget[] = [];
                if (program) {
                    programTargets({ scanned, element, token: program, known, script: false, into: targets });
                }
                const folder = targets.findLast((target) => target.kind === "flag");
                const programDir =
                    folder && program && commandWord(program.text) !== "git"
                        ? resolve(current ?? bases[0] ?? ".", folder.path)
                        : undefined;
                // A program's folder flag (`--root`, `--dir`) names a folder it may work in, not its cwd: an operand
                // such as `./local.md` can still resolve in the shell's cwd, so the flag's folder is one more base.
                const from = gitDir
                    ? [gitDir]
                    : programDir
                      ? [...new Set([programDir, ...elementBases])]
                      : elementBases;

                for (const token of tokens) {
                    for (const word of [
                        codeWord(scanned, token),
                        shellWord(nextRawArgument(command, token.start + token.text.length)),
                    ]) {
                        add({ into: walked.found, token: word, bases: from, known });

                        if (!readings) {
                            continue;
                        }

                        for (const base of bases) {
                            add({ into: gitDir ? walked.misread : walked.outside, token: word, bases: [base], known });
                        }

                        if (gitDir) {
                            add({ into: walked.scoped, token: word, bases: [gitDir], known });
                        }
                    }
                }

                if (elements.length === 1) {
                    if (program && commandWord(program.text) === "cd") {
                        const value = wordValue(
                            shellWord(nextRawArgument(command, program.start + program.text.length)),
                            known
                        );
                        if (value) {
                            unmoved = [...new Set([...(current ? [current] : bases), ...unmoved])];
                            current = resolve(current ?? bases[0] ?? ".", value);
                            afterCd = statement.start + statement.text.length;
                        }
                    }
                    applyAssignments({ command, tokens, known });
                }
            }
        }
    }

    return walked;
}
