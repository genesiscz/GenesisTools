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
