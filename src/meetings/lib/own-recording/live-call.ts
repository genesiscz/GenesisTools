import { withTimeout } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { isMeetingPlatformId, type MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { LiveRecording } from "@genesiscz/utils/meetings/sources";
import { MEETING_PLATFORMS } from "../platforms";
import { readRecorderState } from "../recorder-shared";
import { meetingsOf, readAuto, WATCH_INTERVAL_MS } from "../watch-auto";
import { type CallApp, CallWindowError, type CallWindowPort, callApps, callFactsOf, firstCall } from "./call-window";
import { type CallSight, lastCallSight } from "./readings";

const { log } = logger.scoped("meetings-live-call");

/** The window is gone and no known app uses the microphone: two looks of the watcher must say so. */
const GONE_FOR_MS = WATCH_INTERVAL_MS;
/** Nobody can say anything of the window, so only the microphone decides, and a muted app may have given it back. */
const UNKNOWN_FOR_MS = 60_000;
/** An ax-tool that is being compiled answers after a minute; a look must not hold the other sources that long. */
const MICROPHONE_ANSWER_MS = 10_000;

/** The call an auto recording belongs to. */
export interface FollowedCall {
    id: string;
    startedAt: string;
    platform: MeetingPlatformId;
    pid: number;
    /** What the reader beside the recording says of its window now; "unread" when none runs. */
    sight: CallSight;
    /** Whether this look may read the window itself when no reader did. */
    mayLook: boolean;
}

const callId = (app: CallApp) => `${app.platform}-${app.pid}`;

const warned = new Set<string>();

/** A missing grant or ax-tool is the same at every look: one warning a process for each kind. */
function noteFailure(error: unknown): void {
    const code = error instanceof CallWindowError ? error.code : "unavailable";
    log[warned.has(code) ? "debug" : "warn"]({ error, code }, "the running call cannot be looked for");
    warned.add(code);
}

/** The window as this look reads it, for a call with no reader beside it (stopped by hand, or paused). */
async function sightNow(port: CallWindowPort, call: FollowedCall): Promise<CallSight> {
    const { observer } = MEETING_PLATFORMS[call.platform];

    // A browser's tree is large, so it is read only while the browser uses a microphone.
    if (!observer || observer.url) {
        return "unread";
    }

    try {
        const tree = await port.tree({ pid: call.pid });
        const gone = tree.complete ? "gone" : "unread";
        return callFactsOf(observer, tree) ? "seen" : gone;
    } catch (error) {
        if (error instanceof CallWindowError && error.code === "no-process") {
            return "gone";
        }

        noteFailure(error);
        return "unread";
    }
}

/**
 * The call that runs now, for the autostart.
 *
 * A call STARTS when an app of a known platform uses a microphone. It ENDED when no known app uses one AND its window
 * is gone, both for two looks of the watcher. The microphone alone is no proof of the end: an app may give it back
 * while the user is muted, and a recording that stops then loses the rest of the meeting. So the window counts too,
 * covered or minimized as well. When nobody read the window, the microphone decides alone after a longer time. What
 * could not be asked is not an end either.
 */
export async function liveCall(options: {
    port: CallWindowPort;
    now: number;
    followed?: FollowedCall;
}): Promise<LiveRecording | null> {
    const { port, now, followed } = options;
    const at = new Date(now).toISOString();
    const same = followed && {
        sourceMeetingId: followed.id,
        title: "",
        startedAt: followed.startedAt,
        liveChangedAt: at,
    };
    let apps: CallApp[] | undefined;

    try {
        apps = callApps(await withTimeout(port.inputs(), MICROPHONE_ANSWER_MS));
    } catch (error) {
        noteFailure(error);
    }

    if (followed && same) {
        // Also when the reader says "gone": a browser shows only the page of its active tab, so a call in another tab
        // is not in the tree, and the recording must not end while its app still uses the microphone.
        if (apps?.some((app) => callId(app) === followed.id)) {
            return same;
        }

        const sight =
            followed.sight === "unread" && followed.mayLook && apps ? await sightNow(port, followed) : followed.sight;

        // With no answer about the microphone nothing says that the call ended, whatever the window shows.
        if (sight === "seen" || !apps) {
            return same;
        }

        const other = await otherCall(port, apps, at);
        return other ?? { ...same, unseen: { endsAfterMs: sight === "gone" ? GONE_FOR_MS : UNKNOWN_FOR_MS } };
    }

    return otherCall(port, apps ?? [], at);
}

async function otherCall(port: CallWindowPort, apps: readonly CallApp[], at: string): Promise<LiveRecording | null> {
    try {
        const app = await firstCall(port, apps);
        return app ? { sourceMeetingId: callId(app), title: "", startedAt: at, liveChangedAt: at } : null;
    } catch (error) {
        noteFailure(error);
        return null;
    }
}

/** The call of the running auto recording, as the watcher saved it, with what its reader saw last. */
export async function followedCall(store: MeetingStore, now: number): Promise<FollowedCall | undefined> {
    const auto = readAuto(store);

    if (!auto || auto.refreshUntil) {
        return undefined;
    }

    const id = meetingsOf(auto).find((one) => one.sourceId === "recorder")?.sourceMeetingId;
    const [, platform, pid] = id?.match(/^(.+)-(\d+)$/) ?? [];

    if (!id || !platform || !isMeetingPlatformId(platform)) {
        return undefined;
    }

    const { observe } = (await new MeetingsConfigStore(store.storage).read()).sources.recorder;
    const { running, state } = readRecorderState(store);
    // A paused recording has no reader, and the last row of its file looks like the end of the call.
    const read = observe.enabled && running && state?.meetingId === auto.meetingId && !state?.paused;
    return {
        id,
        startedAt: auto.startedAt,
        platform,
        pid: Number(pid),
        sight: read && auto.meetingId ? lastCallSight(store.folder(auto.meetingId), { platform, now }) : "unread",
        mayLook: observe.enabled,
    };
}
