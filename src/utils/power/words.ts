import { formatDuration } from "@genesiscz/utils/format";
import type { SignalRead } from "@genesiscz/utils/macos/power";

/** `20:15`, local time. */
export function clock(at: number): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatWatts(watts: number | null): string {
    if (watts === null) {
        return "—";
    }

    return `${watts.toFixed(1)} W`;
}

export function formatMinutes(minutes: number | null): string {
    if (minutes === null) {
        return "—";
    }

    return formatDuration(minutes * 60_000, "ms", "hm-smart");
}

/** Why a signal has no value: "not read", "unknown (timeout)"; empty when it has one. */
export function readFailure<T>(read: SignalRead<T> | undefined): string {
    if (!read) {
        return "not read";
    }

    return read.ok ? "" : `unknown (${read.reason})`;
}
