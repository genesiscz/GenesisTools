import { logger } from "@genesiscz/utils/logger";
import type { SourceSettings } from "@genesiscz/utils/meetings/config";
import type { LiveRecording, MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { inRecordFolder } from "./sources";
import { type AutoRecording, meetingsOf, type SeenMeeting } from "./watch-auto";

const { log } = logger.scoped("meetings-watch");

/** A source the watcher follows: its autoRecord is on. */
export interface WatchedSource {
    id: MeetingSourceId;
    label: string;
    settings: SourceSettings["autoRecord"];
}

/** What each followed source says now. "unread": it could not be asked, which is not the end of its meeting. */
export type SourceLooks = ReadonlyMap<MeetingSourceId, LiveRecording | "unread" | null>;

export async function lookAtSources(
    sources: readonly WatchedSource[],
    live: (id: MeetingSourceId) => Promise<LiveRecording | null>
): Promise<SourceLooks> {
    return new Map(
        await Promise.all(
            sources.map(async ({ id }) => {
                const look = await live(id).catch((error: unknown) => {
                    log.warn({ error, source: id }, "the source's live recording does not read");
                    return "unread" as const;
                });
                return [id, look] as const;
            })
        )
    );
}

/**
 * The looks with each unseen meeting decided: it still runs until its source has not seen it for as long as the source
 * asks. `unseenSince` is the time to keep for the next look.
 */
export function settledLooks(
    looks: SourceLooks,
    auto: AutoRecording | undefined,
    now: number
): { looks: SourceLooks; unseenSince?: string } {
    const unseenSince = auto?.unseenSince ?? new Date(now).toISOString();
    const unseenMs = now - Date.parse(unseenSince);
    let waits = false;
    const settled = [...looks].map(([id, look]) => {
        if (!look || look === "unread" || !look.unseen) {
            return [id, look] as const;
        }

        waits = true;
        return [id, unseenMs >= look.unseen.endsAfterMs ? null : look] as const;
    });
    return { looks: new Map(settled), ...(waits && auto ? { unseenSince } : {}) };
}

/**
 * Whether the meeting of an auto recording still runs: a source that saw it still does. A provider that is at another
 * meeting now ends it, because only a provider can tell two calls in one app apart. A fresh sighting by a source that
 * the recording does not name yet counts too: that source may see the call first in the look in which the others stop.
 * A named source counts only by its id, because a source of the record folder can give a next call the same one.
 */
export function stillRuns(auto: AutoRecording, looks: SourceLooks, fresh: ReturnType<typeof freshMeetings>): boolean {
    const named = meetingsOf(auto);
    let runs = !auto.refreshUntil && fresh.some(({ source }) => !named.some((one) => one.sourceId === source.id));

    for (const { sourceId, sourceMeetingId } of named) {
        const look = looks.get(sourceId);

        if (look === "unread" || look?.sourceMeetingId === sourceMeetingId) {
            runs = true;
        } else if (look && !inRecordFolder(sourceId)) {
            return false;
        }
    }

    return runs;
}

/** The followed sources that see a meeting now whose live text or sound is recent, in the order of the registry. */
export function freshMeetings(
    sources: readonly WatchedSource[],
    looks: SourceLooks,
    now: number
): Array<{ source: WatchedSource; live: LiveRecording }> {
    return sources.flatMap((source) => {
        const live = looks.get(source.id);
        return live &&
            live !== "unread" &&
            !live.unseen &&
            now - Date.parse(live.liveChangedAt) <= source.settings.liveWithinSec * 1000
            ? [{ source, live }]
            : [];
    });
}

/**
 * The auto recording with the meetings that other sources see at the same time, so one call gives one recording. A
 * provider's meeting is linked to the record, and tried again at the next look when that fails. A source that detects
 * the call itself and sees another one now replaces its own entry.
 */
export async function withOtherSources(options: {
    auto: AutoRecording;
    fresh: ReturnType<typeof freshMeetings>;
    link: (meetingId: string, sourceRef: string) => Promise<unknown>;
}): Promise<AutoRecording> {
    const { auto, fresh, link } = options;
    let [first, ...also] = meetingsOf(auto);
    let changed = false;

    for (const { source, live } of fresh) {
        const known = [first, ...also].find((one) => one.sourceId === source.id);
        const same = known?.sourceMeetingId === live.sourceMeetingId;

        if (known && same && known.linked !== false) {
            continue;
        }

        const seen: SeenMeeting = { sourceId: source.id, sourceMeetingId: live.sourceMeetingId };

        if (!inRecordFolder(source.id)) {
            seen.linked =
                auto.meetingId !== undefined && (await linked(link, auto.meetingId, seen, known ? "debug" : "warn"));
        }

        if (known === first) {
            first = seen;
        } else {
            also = [...also.filter((one) => one !== known), seen];
        }

        changed ||= !same || seen.linked !== known?.linked;
    }

    return changed ? { ...auto, ...first, ...(also.length > 0 ? { also } : {}) } : auto;
}

async function linked(
    link: (meetingId: string, sourceRef: string) => Promise<unknown>,
    meetingId: string,
    seen: SeenMeeting,
    level: "warn" | "debug"
): Promise<boolean> {
    try {
        await link(meetingId, `${seen.sourceId}:${seen.sourceMeetingId}`);
        log.info({ meeting: meetingId, source: seen.sourceId }, "the source's meeting is linked to the recording");
        return true;
    } catch (error) {
        log[level]({ error, meeting: meetingId, ...seen }, "the source's meeting could not be linked; trying again");
        return false;
    }
}
