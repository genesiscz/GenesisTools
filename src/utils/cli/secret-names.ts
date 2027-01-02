/**
 * Which names say that their value is a secret, for every place that stores a command line: the failures log
 * (`cli/failures/watch.ts`) and the start line of a process (`bun/process-mark.ts`).
 *
 * Imports nothing: `process-mark.ts` runs before every script and every test file.
 */
const SECRET_WORD = "(?:token|secret|password|passwd|api[-_]?key|auth|cookie|credential)";

/** `--token`, `--api-key`, `-x-auth`: a flag whose value is a secret. */
export const SECRET_FLAG = new RegExp(`^--?[\\w-]*${SECRET_WORD}[\\w-]*$`, "i");

/** A word that names a secret: a positional argument's declared name (`[secret]`), or `token` before its value. */
export const SECRET_NAME = new RegExp(SECRET_WORD, "i");

/** Commands whose other words are private, as the path of a recording of a voice: no stored command line holds them. */
const PRIVATE_COMMANDS: readonly (readonly [string, string])[] = [["voice", "learn"]];

/** Their flags with a value of their own. The word after one is that value, also when it begins with a dash. */
const PRIVATE_VALUES: ReadonlySet<string> = new Set(["--name"]);

/**
 * The places of those words in a command line, and where in the word the private part begins. A flag keeps its name, which
 * says what was asked and not about whom: only the value of `--name=Alice` is private.
 */
export function privateArgs(args: readonly string[]): ReadonlyMap<number, number> {
    const from = args.findIndex((word, at) =>
        PRIVATE_COMMANDS.some(([group, command]) => word === command && args[at - 1] === group)
    );
    const parts = new Map<number, number>();

    for (const [at, word] of args.entries()) {
        const isFlag = word.startsWith("-") && !PRIVATE_VALUES.has(args[at - 1] ?? "");
        const value = isFlag ? word.indexOf("=") + 1 : 0;
        const isPrivate = value > 0 || !isFlag;

        if (from >= 0 && at > from && isPrivate) {
            parts.set(at, value);
        }
    }

    return parts;
}
