import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { nextRawArgument, type Span } from "../scan";

// The folder that the `cd` at token `cd` moves to, read as typed because the scan blanks a quoted path. Null for one the
// guard cannot know: no argument, an expansion, or a path of joined pieces (`"a"/b`, `my\ lib`).
export function folderAfterCd(command: string, cd: Span, base: string | null): string | null {
    const from = cd.start + cd.text.length;
    const raw = nextRawArgument(command, from);

    if (!base || raw === null) {
        return null;
    }

    const quoted = /^(["'])([\s\S]*)\1$/.exec(raw);

    if (quoted) {
        const end = command.indexOf(raw, from) + raw.length;
        const isWhole = /^(?:$|[\s;&|)])/.test(command.slice(end));
        return isWhole && quoted[2] ? resolveFolder(quoted[2], base) : null;
    }

    const path = /^[^;&|()<>]*/.exec(raw)?.[0] ?? "";
    return path === "" || /["'\\]/.test(path) ? null : resolveFolder(path, base);
}

// A folder argument as the shell would read it, against `base`. Null when it
// holds an expansion the guard cannot know (`$dir`, `$(…)`, `-`).
export function resolveFolder(argument: string, base: string): string | null {
    const home = argument.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());

    if (home === "-" || home.includes("$") || home.includes("`")) {
        return null;
    }

    return isAbsolute(home) ? home : resolve(base, home);
}
