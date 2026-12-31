import { basename, join, resolve } from "node:path";

const SAFE_WORD = /^[\w./:@=+-]+$/;
/** These run a script: the script's name says more than its path. */
const RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "php"]);

/**
 * The first words of a command for a list: `jest src/a.test.ts`. Never the whole line, and no word with a space, a
 * quote or a value of an option in it: those can hold a secret.
 */
export function shownCommand(program: string, args: readonly string[]): string {
    const words = args.filter((word, at) => !word.startsWith("-") && !(args[at - 1] ?? "").startsWith("-"));
    const [first = "", ...rest] = words.filter((word) => SAFE_WORD.test(word) && !word.includes("="));
    const isScript = RUNNERS.has(program) && first.includes("/");
    const shown = isScript ? [basename(first), ...rest] : [program, first, ...rest];
    return shown.filter(Boolean).slice(0, 3).join(" ").slice(0, 80);
}

/** A command line of the process list as the shims see it: `/usr/local/bin/node /x/bin/jest` is `node /x/bin/jest`. */
export function lineOfProcess(command: string): string {
    const [first = "", ...rest] = command.split(" ");
    const program = basename(first).replace(/^gt-.*$/, "bun");
    // SwiftPM replaces itself: `swift build` runs as `swift-build`.
    return [program.replace(/^swift-(build|test)$/, "swift $1"), ...rest].join(" ");
}

/**
 * The folder that a key of a folder stands for: the scratch folder of SwiftPM, because two trees of one package may
 * build side by side, else the folder in which the command runs.
 */
export function folderOf(program: string, args: readonly string[], cwd: string): string {
    if (program !== "swift") {
        return cwd;
    }

    const value = (...flags: string[]): string | undefined => {
        const at = args.findIndex((word) => flags.includes(word.split("=")[0]));
        return at === -1
            ? undefined
            : args[at].includes("=")
              ? args[at].slice(args[at].indexOf("=") + 1)
              : args[at + 1];
    };
    const scratch = value("--scratch-path", "--build-path");
    return scratch ? resolve(cwd, scratch) : join(resolve(cwd, value("--package-path") ?? "."), ".build");
}
