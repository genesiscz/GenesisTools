import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const SAFE_WORD = /^[\w./:@=+-]+$/;
/** These run a script: the script's name says more than its path. */
const RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "php"]);

/** A file of code says what runs. Any other absolute path is a place, often a new one for each run. */
const CODE_FILE = /\.([cm]?[jt]sx?|php|swift)$/;

/** A URL, or `user:password@host`: it can hold a password, and a stream key is a part of its path. */
const CAN_HOLD_SECRET = /:\/\/|:[^/]*@/;

function shownWord(word: string): string[] {
    if (!isAbsolute(word)) {
        return [word];
    }

    return CODE_FILE.test(word) ? [basename(word)] : [];
}

/**
 * The first words of a command for a list: `jest src/a.test.ts`. Never the whole line, and no word with a space, a
 * quote or a value of an option in it: those can hold a secret.
 */
export function shownCommand(program: string, args: readonly string[]): string {
    const words = args.filter((word, at) => !word.startsWith("-") && !(args[at - 1] ?? "").startsWith("-"));
    const [first = "", ...rest] = words.filter(
        (word) => SAFE_WORD.test(word) && !word.includes("=") && !CAN_HOLD_SECRET.test(word)
    );
    const isScript = RUNNERS.has(program) && first.includes("/");
    const head = isScript ? [basename(first)] : [program, ...shownWord(first)];
    return [...head, ...rest.flatMap(shownWord)].filter(Boolean).slice(0, 3).join(" ").slice(0, 80);
}

/** A command line of the process list as the shims see it: `/usr/local/bin/node /x/bin/jest` is `node /x/bin/jest`. */
export function lineOfProcess(command: string): string {
    const [first = "", ...rest] = command.split(" ");
    const program = basename(first).replace(/^gt-.*$/, "bun");
    // SwiftPM replaces itself: `swift build` runs as `swift-build`.
    return [program.replace(/^swift-(build|test)$/, "swift $1"), ...rest].join(" ");
}

function flagValue(args: readonly string[], ...flags: string[]): string | undefined {
    const at = args.findIndex((word) => flags.includes(word.split("=")[0]));

    if (at === -1) {
        return undefined;
    }

    return args[at].includes("=") ? args[at].slice(args[at].indexOf("=") + 1) : args[at + 1];
}

/** The folder of the package that a command builds or tests: `--package-path` of SwiftPM, else where it runs. */
export const packageOf = (args: readonly string[], cwd: string): string =>
    resolve(cwd, flagValue(args, "--package-path") ?? ".");

/**
 * The package whose tree an app command of ours builds or tests, as its code names it to `withTurn`, or null for any
 * other command. Build and tests of one checkout get one key, wherever they are started from.
 */
function appTreeOf(args: readonly string[], cwd: string): string | null {
    const scriptAt = (end: string): string | undefined => args.find((arg) => `/${arg}`.endsWith(`/${end}`));

    if (scriptAt("scripts/native/swift-package.ts")) {
        return packageOf(args, cwd);
    }

    const catalog = scriptAt("scripts/native/kit-catalog.ts");

    if (catalog) {
        return resolve(cwd, dirname(catalog), "../../src/macos/GenesisKit");
    }

    const index = scriptAt("src/macos/index.ts");

    if (index && args.includes("permissions")) {
        return resolve(cwd, dirname(index), "GenesisTools");
    }

    const tools = scriptAt("tools");

    if (tools && args[args.indexOf("macos") + 1] === "permissions") {
        return resolve(cwd, dirname(tools), "src/macos/GenesisTools");
    }

    return null;
}

/**
 * The folder that a key of a folder stands for: the scratch folder of SwiftPM, because two trees of one package may
 * build side by side, for our app commands their package, else the folder in which the command runs.
 */
export function folderOf(program: string, args: readonly string[], cwd: string): string {
    if (program === "bun") {
        return appTreeOf(args, cwd) ?? cwd;
    }

    if (program !== "swift") {
        return cwd;
    }

    const scratch = flagValue(args, "--scratch-path", "--build-path");
    return scratch ? resolve(cwd, scratch) : join(packageOf(args, cwd), ".build");
}
