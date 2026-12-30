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

/** The places of those words in a command line. Flags stay: they say what was asked, and not about whom. */
export function privateArgIndexes(args: readonly string[]): ReadonlySet<number> {
    const from = args.findIndex((word, at) =>
        PRIVATE_COMMANDS.some(([group, command]) => word === command && args[at - 1] === group)
    );
    const after = from < 0 ? [] : args.flatMap((word, at) => (at > from && !word.startsWith("-") ? [at] : []));
    return new Set(after);
}
