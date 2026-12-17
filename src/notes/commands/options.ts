import type { NoteWindow } from "../lib/compose";
import { parseDateOption } from "../lib/dates";

export interface WindowFlags {
    since?: string;
    fromLine?: string;
}

function parseLine(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const line = Number(value);

    if (!Number.isInteger(line) || line < 1) {
        throw new Error(`--from-line must be a whole number of 1 or more, got "${value}".`);
    }

    return line;
}

export function parseWindow(flags: WindowFlags): NoteWindow {
    return {
        since: flags.since ? parseDateOption(flags.since) : undefined,
        fromLine: parseLine(flags.fromLine),
    };
}
