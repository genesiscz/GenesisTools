import { alignScreenContext, type ScreenContextTimeline } from "../../screen-timeline";
import { sourceRefOf } from "../../sources";
import type { ContextReader } from "./ContextReader";
import type { MeetingContextInput, MeetingContextScreen } from "./observations";

export class StoredOcrReader implements ContextReader {
    readonly screen = true;
    read(
        input: MeetingContextInput,
        observationGroup: string
    ): {
        screen: MeetingContextScreen;
        timeline?: ScreenContextTimeline;
    } {
        const { screen: read } = input;
        if (!read) {
            return { screen: { kind: "unavailable", reason: "missing", frames: 0 } };
        }

        const ref = sourceRefOf(input.record);
        if (
            !Number.isFinite(read.clock.zeroMs) ||
            (read.clockUncertaintySec !== undefined &&
                (!Number.isFinite(read.clockUncertaintySec) || read.clockUncertaintySec < 0)) ||
            (read.meetingId !== undefined && read.meetingId !== input.record.id) ||
            (ref && ref.sourceMeetingId !== input.meeting.sourceMeetingId)
        ) {
            return { screen: { kind: "unavailable", reason: "unverified-clock", frames: read.rows.length } };
        }

        const timeline = alignScreenContext({ read, observationGroup });
        const { frames, pending, unbound, duplicates, observations } = timeline;
        if (observations.length) {
            return { screen: { kind: "ready", frames, pending, unbound, duplicates }, timeline };
        }

        return {
            screen: frames
                ? { kind: "unavailable", reason: "unbound", frames, pending, unbound, duplicates }
                : { kind: "unavailable", reason: "missing", frames: 0 },
        };
    }
}
