import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { rawToken, type Span } from "../scan";

// The folder that `cd <token>` moves to, null for one the scan does not show (a quoted path). In `cd src; ls` the raw
// form of the token still has the `;`.
export function folderAfterCd(command: string, target: Span | undefined, base: string | null): string | null {
    return base && target ? resolveFolder(rawToken(command, target).replace(/["']?[;&|)]*$/, ""), base) : null;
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
