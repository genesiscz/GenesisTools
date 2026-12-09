// Times that stay current on screen: `liveAgo(at)` ("12s ago") and `liveLeft(until)` ("4m 05s") are the text to draw,
// and drawing one notes when that text next changes. `startLiveClock` checks once a second and redraws this plugin's
// views only when a drawn time has changed, so nothing redraws while no live time is on screen: a closed sidebar, a
// band whose times count in minutes. A redraw draws the times again, which notes the next change.
import { type Host, shortDuration } from "./shared";

const HOUR = 3_600_000;

/** When the earliest live time drawn since the last tick changes its text. */
let due: number | undefined;
let started = false;
/** `mods.live.seconds`: below this many ms a live time counts in seconds, above it in whole minutes. */
let secondsUnder = 60_000;

/** Sets `mods.live.seconds`: `always` counts in seconds at any length, `last-minute` only under a minute. */
export function setLiveSeconds(mode: "always" | "last-minute"): void {
    secondsUnder = mode === "always" ? Number.POSITIVE_INFINITY : 60_000;
}

function changesAt(at: number): void {
    due = due === undefined ? at : Math.min(due, at);
}

/** The ms until a `shortDuration` of `ms` that grows reads differently: the next second under an hour, else the next minute. */
function untilNextUp(ms: number): number {
    return ms < HOUR ? 1_000 - (ms % 1_000) : 60_000 - (ms % 60_000);
}

/** How long since `at`: `12s`, `4m 05s`, `1h 02m`; for a run time or an idle time, which take no "ago". */
export function liveSince(at: number, now = Date.now()): string {
    const ms = Math.max(0, now - at);

    // A time over a minute moves once a minute (`mods.live.seconds`): each change redraws every row of the transcript.
    if (ms >= secondsUnder && ms < HOUR) {
        changesAt(now + 60_000 - (ms % 60_000));
        return `${Math.floor(ms / 60_000)}m`;
    }

    changesAt(now + untilNextUp(ms));

    return shortDuration(ms);
}

/** `12s ago`, `4m 05s ago`, `1h 02m ago`; `unit: "minute"` gives `4m ago` and changes once a minute. */
export function liveAgo(at: number, options: { unit?: "second" | "minute"; now?: number } = {}): string {
    const now = options.now ?? Date.now();
    const ms = Math.max(0, now - at);

    if (options.unit === "minute") {
        changesAt(now + 60_000 - (ms % 60_000));
        return ms < 60_000 ? "just now" : `${shortDuration(ms).split(" ")[0]} ago`;
    }

    return `${liveSince(at, now)} ago`;
}

/**
 * Whole wall-clock minutes from `at` to now: `just now`, `4m ago`, `2h ago`. Every such text changes at the same
 * minute boundary, so a hundred rows drawn with it cost one redraw a minute, not one each at its own second.
 */
export function liveWallAgo(at: number, now = Date.now()): string {
    const minute = Math.floor(now / 60_000);
    const minutes = Math.max(0, minute - Math.floor(at / 60_000));
    changesAt((minute + 1) * 60_000);

    if (minutes < 1) {
        return "just now";
    }

    return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

/** What is left until `until`: `4m 05s`; `unit: "minute"` gives whole minutes rounded up, `5m`. */
export function liveLeft(until: number, options: { unit?: "second" | "minute"; now?: number } = {}): string {
    const now = options.now ?? Date.now();
    const ms = Math.max(0, until - now);

    if (options.unit === "minute") {
        changesAt(now + (ms % 60_000 || 60_000));
        return `${Math.ceil(ms / 60_000)}m`;
    }

    if (ms > secondsUnder) {
        // Whole minutes rounded up until the last minute, which counts in seconds.
        changesAt(now + Math.min(ms - secondsUnder, ms % 60_000 || 60_000));
        return `${Math.ceil(ms / 60_000)}m`;
    }

    changesAt(now + (ms % 1_000 || 1_000));

    return shortDuration(ms);
}

/** Once a second: when a drawn live time has changed, redraw. Started once per loaded module. */
export function startLiveClock(host: Host): void {
    if (started) {
        return;
    }

    started = true;
    host.every(1_000, () => {
        if (due !== undefined && Date.now() >= due) {
            due = undefined;
            host.redraw("live");
        }
    });
}

/** When the next redraw is due; a test reads it. */
export function liveDue(): number | undefined {
    return due;
}

/** Forgets the due time: a test starts over. */
export function forgetLive(): void {
    due = undefined;
    secondsUnder = 60_000;
}
