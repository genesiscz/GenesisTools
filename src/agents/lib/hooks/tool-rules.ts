// Shell guard rules about GenesisTools' own commands. They sit here and not in src/utils/shell/rules, because those
// modules are copied into another repo where `tools` names a different binary.

import { isAbsolute } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { scratchRootNames } from "@genesiscz/utils/rm/scratch-dirs";
import { SHELL_RULES, type ShellMatch, type ShellRule } from "@genesiscz/utils/shell/rules";
import {
    commandTokenIndex,
    commandWord,
    originalSlice,
    RESERVED_PREFIX,
    type ShellScan,
    type Span,
    splitPipeline,
    tokenize,
    wordsFrom,
} from "@genesiscz/utils/shell/scan";

/** `tools rm` or `src/rm/index.ts` in a scanned statement: the words after it are the CLI's arguments. */
const RM_CLI = /(?:^|[\s;&|(])((?:\S*\/)?tools\s+rm|\S*[\\/]rm[\\/]index\.ts)(?=\s|$)/g;
/** The root flags that take the next word as their value (`--reason "two words"`, `--keep 1d`). */
const RM_VALUE_FLAGS: ReadonlySet<string> = new Set(["--reason", "--keep"]);
/**
 * The verbs that let a request through, trust a folder, or change settings, word by word. Each runs only with an
 * operand: alone or with help first, Commander prints the help or the verb asks for an id.
 */
const RM_USER_VERBS: ReadonlyArray<readonly string[]> = [
    ["approve"],
    ["roots", "add"],
    ["config", "set"],
    ["profile", "set"],
    ["profile", "remove"],
];

/**
 * Whether the words after `tools rm`, as the shell passes them, run a verb that is the person's. Root flags may stand
 * before the verb, and Commander still runs it (`tools rm -v approve x`, `tools rm -- approve x`): `--reason` and
 * `--keep` with their value, any other `-` word. `drain --now` ends every batch's grace period (it deletes what a person
 * approved with "Move to the trash" and other sessions' batches at once).
 */
function runsUserVerb(args: string[]): boolean {
    let at = 0;

    while (at < args.length && /^-./.test(args[at])) {
        at += RM_VALUE_FLAGS.has(args[at]) ? 2 : 1;
    }

    const rest = args.slice(at);

    if (rest[0] === "drain") {
        return rest.some((word) => /^--now(?:=|$)/.test(word));
    }

    const verb = RM_USER_VERBS.find((words) => words.every((word, k) => rest[k] === word));
    const operand = verb ? rest[verb.length] : undefined;
    return operand !== undefined && operand !== "--help" && operand !== "-h";
}

/** `tools rm approve <one id>` in the statement, for the suggestion: the agent's verb with the same id. */
const RM_APPROVE_ONE = /((?:^|[\s;&|(])(?:\S*\/)?tools\s+rm\s+)approve(\s+[a-z0-9]{4,12})(?=\s*(?:$|[;&|)]))/;

export const rmUserVerbs: ShellRule = {
    id: "rm-user-verbs",
    kind: "destructive",
    title: `${toolCommand("rm")} approve, roots add, config set, profile set/remove and drain --now are the user's to run, never an agent's`,
    severity: "block",
    why:
        `\`${toolCommand("rm")}\` lets an agent delete presets, its own scratch and its own files; anything else becomes a request ` +
        "the USER decides. `approve` is the person's verb: run by a person, it may take a typed code on their terminal. " +
        "`ask` is the agent's verb: it only opens the person's approval window (Touch ID through GenesisTools.app, armed " +
        "by a click, or the macOS dialog) and never approves by itself. `roots add` trusts a whole folder, `config set` " +
        "moves the trash the drain empties, and `drain --now` ends the restore window of every batch in the trash (the " +
        "ones a person approved too): those are the person's as well.",
    wrong: `${toolCommand("rm")} approve k7m2qd`,
    right: `${toolCommand("rm")} ask k7m2qd`,
    evidence:
        "Martin, 2026-10-27: agents delete their own things freely, and anything more is confirmed by the user with " +
        "a command the agent cannot run.",
    detect(scan): ShellMatch | null {
        // The scanned statements find the command: quoted text is blanked there (except a body the shell runs, such as
        // bash -c '...'), so a script or a message that only mentions the verb is not blocked. Its arguments are read
        // from the original command: the scan blanks a quoted operand or verb too (`approve 'k7m2qd'`), and the shell
        // runs it the same.
        for (const statements of scan.units) {
            for (const statement of statements) {
                for (const match of statement.text.matchAll(RM_CLI)) {
                    const end = statement.start + (match.index ?? 0) + match[0].length;

                    if (!runsUserVerb(wordsFrom(scan, end).words)) {
                        continue;
                    }

                    const index = end - (match[1] ?? "").length;
                    const one = RM_APPROVE_ONE.exec(scan.command);
                    const suggestion = one ? scan.command.replace(RM_APPROVE_ONE, "$1ask$2") : undefined;
                    return {
                        matched: originalSlice(scan, index, statement.start + statement.text.length),
                        index,
                        ...(suggestion ? { suggestion } : {}),
                    };
                }
            }
        }

        return null;
    },
};

/** `rm() { … }` or `function rm`: a bare `rm` after it is that function, not the program. */
const RM_FUNCTION = /(?<=^|[\s;&|({])(?:function\s+rm\b|rm\s*\(\s*\))/g;
/** What removes that function again. */
const RM_UNSET = /(?<=^|[\s;&|({])(?:unset|unfunction|unhash\s+-f|disable\s+-f)(?:\s+[\w-]+)*?\s+rm(?![\w./-])/g;
/** Words after which a statement may not run at all. */
const MAY_NOT_RUN = /(?:&&|\|\||\b(?:then|else|do))$/;

/** The subshells and function bodies open at `at`, outermost first. What is defined in one is gone after it. */
function scopesAt(text: string, at: number): number[] {
    const open: Array<number | null> = [];

    for (let i = 0; i < at; i++) {
        if (text[i] === "(") {
            open.push(i);
        } else if (text[i] === "{") {
            // A group `{ …; }` runs in this shell; a function body does not until it is called.
            open.push(/(?:\)|\bfunction\s+[\w-]+)\s*$/.test(text.slice(Math.max(0, i - 80), i)) ? i : null);
        } else if (text[i] === ")" || text[i] === "}") {
            open.pop();
        }
    }

    return open.filter((scope) => scope !== null);
}

/** Whether the `rm` at `start` is a shell function: its own definition, or one still in place there. */
function isRmFunction(text: string, start: number): boolean {
    const scopes = scopesAt(text, start);
    const reaches = (at: number) => scopesAt(text, at).every((scope, k) => scopes[k] === scope);
    const unsets = [...text.matchAll(RM_UNSET)].map((match) => match.index);

    return [...text.matchAll(RM_FUNCTION)].some((definition) => {
        const at = definition.index;

        if (at <= start && start < at + definition[0].length) {
            return true;
        }

        return (
            at < start &&
            !MAY_NOT_RUN.test(text.slice(0, at).trimEnd()) &&
            reaches(at) &&
            !unsets.some((unset) => unset > at && unset < start && reaches(unset))
        );
    });
}

/** Every path is `/dev/null` or under it, where nothing can be: the call deletes nothing. */
function onlyDevNull(words: readonly string[]): boolean {
    const end = words.indexOf("--");
    const options = end === -1 ? words : words.slice(0, end);
    const operands = [...options.filter((word) => !word.startsWith("-")), ...(end === -1 ? [] : words.slice(end + 1))];
    const paths = operands.filter(
        (word, k, all) => !REDIRECT.test(word) && !/^(?:\d|&)?>>?\|?$/.test(all[k - 1] ?? "")
    );
    return paths.length > 0 && paths.every((path) => /^\/dev\/null(?:\/|$)/.test(path));
}

/** A bare `rm` (or `xargs rm`): no undo, and no check of what it deletes. */
export const rmUseToolsRm: ShellRule = {
    id: "rm-use-tools-rm",
    kind: "destructive",
    title: `rm deletes with no undo and no check of what it deletes; ${toolCommand("rm")} moves it aside first`,
    severity: "block",
    why:
        "`rm -rf` on a wrong path (an empty variable, a typo, a worktree with uncommitted work) is gone for good. " +
        `\`${toolCommand("rm")}\` refuses system folders, home and the current folder, refuses tracked or uncommitted git work ` +
        "unless the user confirms, moves what it deletes into a trash that drains in the background, and keeps a " +
        `ledger, so \`${toolCommand("rm")} restore\` can undo a mistake during the grace period.`,
    wrong: "rm -rf node_modules dist",
    right: `${toolCommand("rm")} node_modules dist`,
    evidence:
        "Martin's AGENTS.md bans rm (move aside instead), and the permission hook denied it with no replacement " +
        `until ${toolCommand("rm")} (2026-10-27).`,
    detect(scan): ShellMatch | null {
        for (const statements of scan.units) {
            for (const statement of statements) {
                if (!/\brm\b/.test(statement.text)) {
                    continue;
                }

                for (const element of splitPipeline(statement)) {
                    const tokens = tokenize(element);
                    const cmd = commandTokenIndex(tokens, scan.command);

                    if (cmd === -1) {
                        continue;
                    }

                    const word = commandWord(tokens[cmd].text);
                    // `commandTokenIndex` skips wrappers with their options (`xargs -n 1 rm`, `sudo rm`), so the
                    // command word is what runs: `xargs git rm` is git.
                    const rmAt = word === "rm" ? cmd : -1;

                    if (rmAt === -1) {
                        continue;
                    }

                    const start = tokens[rmAt].start;
                    const token = tokens[rmAt].text;
                    const bare = tokens.slice(0, rmAt).every((before) => RESERVED_PREFIX.has(before.text));
                    // The definition itself (`rm()`), or a call of the function: a wrapper or a path runs the program.
                    if (/^rm\(/.test(token) || (bare && token === "rm" && isRmFunction(scan.cleaned, start))) {
                        continue;
                    }

                    if (bare && onlyDevNull(wordsFrom(scan, start + token.length).words)) {
                        continue;
                    }

                    const matched = originalSlice(scan, start, element.start + element.text.length);
                    const corrected = matched.replace(
                        /^(?:\S*\/)?rm((?:\s+-\S+)*)(\s+--)?\s+/,
                        `${toolCommand("rm")} `
                    );
                    const suggestion =
                        word === "rm" && corrected !== matched
                            ? scan.command.slice(0, start) + corrected + scan.command.slice(start + matched.length)
                            : undefined;
                    return { matched, index: start, suggestion };
                }
            }
        }

        return null;
    },
};

/** The agent scratch roots directly in /tmp: never loose themselves. */
const SCRATCH_ROOT_NAMES = scratchRootNames();
const TEMP_CHILD = /^(?:\/private)?\/tmp\/([^/]+)\/?$|^\$\{?TMPDIR\}?\/([^/]+)\/?$/;
/** The first 8 characters of a session id, the short form agents write by mistake. */
const SHORT_SESSION_ID = /^[0-9a-f]{8}$/i;
const CC_SCRATCH = /^(?:\/private)?\/tmp\/cc\/[^/]+\/([^/]+)/;
const REDIRECT = /^(?:\d|&)?>>?\|?/;

/**
 * A path `tools rm` will not delete without asking: a file or folder directly in the temp root, or one under
 * `/tmp/cc/<project>/` whose session level is a shortened session id. A folder with a name of its own there is shared
 * by several agents on purpose, so it is not loose.
 */
function isLooseScratch(path: string): boolean {
    const child = TEMP_CHILD.exec(path);

    if (child) {
        return !SCRATCH_ROOT_NAMES.has(child[1] ?? child[2] ?? "");
    }

    const level = CC_SCRATCH.exec(path)?.[1];
    return level !== undefined && SHORT_SESSION_ID.test(level);
}

function unquote(arg: string): string {
    return arg.replace(/^(["'])(.*)\1$/, "$2");
}

/**
 * Where a pipeline element ends in the original command: the scanner blanks quoted text and trims the element, so a
 * trailing quoted argument lies past `element.text`, in the blanked run before the next separator.
 */
function elementEnd(scan: ShellScan, element: Span): number {
    let end = element.start + element.text.length;

    while (end < scan.cleaned.length && /\s/.test(scan.cleaned[end])) {
        end++;
    }

    return end;
}

/** The arguments of one pipeline element as typed (quotes kept), after `from`: the scanner blanks a quoted one. */
function rawArgsAfter(scan: ShellScan, from: number, end: number): Array<{ text: string; index: number }> {
    const out: Array<{ text: string; index: number }> = [];
    const re = /'[^']*'|"[^"]*"|\S+/g;
    const text = scan.command.slice(from, end);
    let m = re.exec(text);

    while (m) {
        out.push({ text: m[0], index: from + m.index });
        m = re.exec(text);
    }

    return out;
}

/** The paths one pipeline element writes: redirect targets, `-o`/`--output` values, and `tee` or `mkdir` arguments. */
function writeTargets(scan: ShellScan, element: Span): Array<{ text: string; index: number }> {
    const tokens = tokenize(element);
    const end = elementEnd(scan, element);
    const targets: Array<{ text: string; index: number }> = [];
    const cmd = commandTokenIndex(tokens, scan.command);
    const word = cmd === -1 ? "" : commandWord(tokens[cmd].text);

    for (const [i, token] of tokens.entries()) {
        const op =
            REDIRECT.exec(token.text)?.[0] ?? (token.text === "-o" || token.text === "--output" ? token.text : "");
        const attached = token.text.startsWith("--output=")
            ? token.text.slice("--output=".length)
            : token.text.slice(op.length);

        if (op === "" && !token.text.startsWith("--output=")) {
            continue;
        }

        if (attached.startsWith("&")) {
            continue;
        }

        if (attached !== "") {
            targets.push({ text: attached, index: token.start + token.text.length - attached.length });
            continue;
        }

        const [next] = rawArgsAfter(scan, token.start + token.text.length, tokens[i + 1]?.start ?? end);
        const value = next ?? rawArgsAfter(scan, token.start + token.text.length, end)[0];

        if (value) {
            targets.push(value);
        }
    }

    if (word === "tee" || word === "mkdir") {
        for (const arg of rawArgsAfter(scan, tokens[cmd].start + tokens[cmd].text.length, end)) {
            if (!arg.text.startsWith("-") && !REDIRECT.test(arg.text)) {
                targets.push(arg);
            }
        }
    }

    return targets.map((target) => ({
        text: unquote(target.text),
        index: target.index + (target.text !== unquote(target.text) ? 1 : 0),
    }));
}

/** A file or folder written directly in /tmp, or in a /tmp/cc folder named with a shortened session id: tools rm asks for it later. */
export const tmpLooseScratch: ShellRule = {
    id: "tmp-loose-scratch",
    // The kind only decides whether a long command softens a block; this rule never blocks.
    kind: "misread",
    title: `write scratch to /tmp/cc/<project>/<full session id>/, so ${toolCommand("rm")} deletes it without asking`,
    severity: "context",
    why:
        `\`${toolCommand("rm")}\` deletes inside this session's scratch folder without asking only when its name is ` +
        "the FULL session id. A file directly in /tmp, or in a /tmp/cc folder named with a shortened id, " +
        "becomes a request the user must approve later, and an agent cannot clean up after itself.",
    wrong: "curl -sS https://example.com/a.json -o /tmp/a.json",
    right: "curl -sS https://example.com/a.json -o /tmp/cc/shop/aaaaaaaa-1111-4111-8111-111111111111/a.json",
    evidence:
        "2026-11-01: 5 of 24 open rm requests were loose /tmp files, and 4 (395 MB) were scratch folders named " +
        "with the 8-character session prefix.",
    detect(scan): ShellMatch | null {
        for (const statements of scan.units) {
            for (const statement of statements) {
                for (const element of splitPipeline(statement)) {
                    const loose = writeTargets(scan, element).find((target) => isLooseScratch(target.text));

                    if (loose) {
                        return { matched: loose.text, index: loose.index };
                    }
                }
            }
        }

        return null;
    },
};

const TOOLS_RM = /(?:^|[\s;&|(])(?:\S*\/)?tools\s+rm\b|[\\/]rm[\\/]index\.ts\b/;
const IN_CC_SCRATCH = /^(?:\/private)?\/tmp\/cc\//;

/** `mv <path outside scratch> /tmp/cc/...` next to `tools rm`: moving a path into scratch skips the user. */
export const rmMvIntoScratch: ShellRule = {
    id: "rm-mv-into-scratch",
    kind: "destructive",
    title: `run ${toolCommand("rm")} on the original path; moving it into scratch skips the user`,
    severity: "warn",
    why:
        `\`${toolCommand("rm")}\` deletes inside a session's scratch without asking because the session made what is ` +
        "there. A path moved in from elsewhere was not made by the session, so deleting it there skips the user's " +
        "check that the rule table would have asked for, and the user's work can go with it.",
    wrong:
        "mv ~/Downloads/old-build /tmp/cc/shop/aaaaaaaa-1111-4111-8111-111111111111/ && " +
        `${toolCommand("rm")} /tmp/cc/shop/aaaaaaaa-1111-4111-8111-111111111111/old-build`,
    right: `${toolCommand("rm")} ~/Downloads/old-build`,
    evidence: "2026-11-01: a session moved a folder it did not make into its scratch and deleted it there.",
    detect(scan): ShellMatch | null {
        const statements = scan.units.flat();

        if (!statements.some((statement) => TOOLS_RM.test(statement.text))) {
            return null;
        }

        const cwdInScratch = scan.cwd !== undefined && IN_CC_SCRATCH.test(`${scan.cwd}/`);

        for (const statement of statements) {
            for (const element of splitPipeline(statement)) {
                const tokens = tokenize(element);
                const cmd = commandTokenIndex(tokens, scan.command);

                if (cmd === -1 || commandWord(tokens[cmd].text) !== "mv") {
                    continue;
                }

                const end = elementEnd(scan, element);
                const args = rawArgsAfter(scan, tokens[cmd].start + tokens[cmd].text.length, end).filter(
                    (arg) => !arg.text.startsWith("-")
                );
                const destination = args.at(-1);
                const sources = args.slice(0, -1).map((arg) => unquote(arg.text));
                const outside = (path: string) =>
                    !IN_CC_SCRATCH.test(path) && (isAbsolute(path) || path.startsWith("~") || !cwdInScratch);

                if (destination && IN_CC_SCRATCH.test(unquote(destination.text)) && sources.some(outside)) {
                    const index = tokens[cmd].start;
                    return { matched: scan.command.slice(index, destination.index + destination.text.length), index };
                }
            }
        }

        return null;
    },
};

export const GENESIS_TOOLS_RULES: readonly ShellRule[] = [rmUserVerbs, rmUseToolsRm, tmpLooseScratch, rmMvIntoScratch];

/** Every rule the guard runs before custom ones: the shared registry plus GenesisTools' own. */
export const BUILT_IN_RULES: readonly ShellRule[] = [...SHELL_RULES, ...GENESIS_TOOLS_RULES];
