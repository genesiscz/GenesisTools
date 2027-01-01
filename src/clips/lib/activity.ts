import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { KickApiError } from "@app/video/kick/api";
import { TwitchApiError } from "@app/video/twitch/api";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { z } from "zod";
import { linkAt } from "./archive";
import type { Candidate, CandidatesFile } from "./candidates";
import { CANDIDATE_STATES, hasOldPlaces, PLACES_VERSION, readCandidates } from "./candidates";
import { isCandidatesOutdated, ratedWith } from "./chat-load";
import { type ChatEvent, readChatEvents } from "./chat-signal";
import { showsClippers } from "./clipper";
import { isDiskFull } from "./disk-full";
import { findCandidates, vodKey } from "./find";
import { MIN_LOUD_Z, MIN_REACTING, MIN_REACTION_Z, SILENT_DB } from "./find-score";
import { readJsonFile, writeJsonFile } from "./json-file";
import { type Loudness, loudnessSchema } from "./loudness";
import { readSignals, type SignalsFile } from "./measure/results";
import { byStep } from "./moment-order";
import { matcherFor } from "./moment-taste";
import { clipsDir } from "./paths";
import { trueWords } from "./reasons";
import { goodChat, madeFromChat, noteRecording, readRecording } from "./recording";
import { usualAndSpread } from "./signal";
import { SIGNAL_GROUPS } from "./signals/types";
import { vodSourceOf } from "./sites";
import { readSubEvents } from "./sub-events";
import { readViewerClips, type ViewerClips, viewerClipsSchema } from "./viewer-clips";
import { withoutStream } from "./viewer-moments";
import { StoppedError } from "./work-register";

const MIN_STEP_SEC = 10;
const MAX_POINTS = 600;
const SPIKE_LIMIT = 30;

export const LANE_IDS = ["chat", "laughs", "loudness", "clips", "subs"] as const;
export type LaneId = (typeof LANE_IDS)[number];

const LANE_LABELS: Record<LaneId, { label: string; unit: string }> = {
    chat: { label: "Chat", unit: "people" },
    laughs: { label: "Laughing", unit: "people" },
    loudness: { label: "Loudness", unit: "dB" },
    clips: { label: "Clips made", unit: "clips" },
    subs: { label: "Subs", unit: "subs and gifts" },
};

const laneSchema = z.object({
    id: z.enum(LANE_IDS),
    label: z.string(),
    unit: z.string(),
    /** One value per step, null where nothing was measured; null as a whole when the lane is missing. */
    values: z.array(z.number().nullable()).nullable(),
    /** Why the lane is not there. */
    missing: z.string().nullable(),
    note: z.string().nullable(),
    usual: z.number().nullable(),
    /** The line above which a step is a spike, by the rule that opens a candidate; null for a lane without one. */
    threshold: z.number().nullable(),
});
export type Lane = z.infer<typeof laneSchema>;

/** One signal of the streamer as a lane: its strongest moment in each step, 0..1. */
const signalLaneSchema = laneSchema.extend({ id: z.string(), group: z.enum(SIGNAL_GROUPS) });

const spikeSchema = z.object({
    number: z.number(),
    id: z.string(),
    /** The recording at this second at its site; only the page of the window gets it. */
    link: z.string().optional(),
    fromSec: z.number(),
    toSec: z.number(),
    score: z.number(),
    state: z.enum(CANDIDATE_STATES),
    summary: z.string(),
    chatPercent: z.number().nullable(),
    laughed: z.number().nullable(),
    clips: z.number().nullable(),
    subs: z.number().nullable(),
    reasons: z.array(z.string()),
});
export type Spike = z.infer<typeof spikeSchema>;

export const activitySchema = z.object({
    version: z.literal(1),
    /** The state of the chat file the lanes were drawn from (`chatStamp`); missing in files before 2026-12-28. */
    chatStamp: z.string().nullable().optional(),
    ...madeFromChat,
    /** `PLACES_VERSION` when the lanes were drawn; missing in files before 2026-12-28. */
    placesVersion: z.number().optional(),
    vod: z.object({
        id: z.string(),
        url: z.string(),
        site: z.enum(["twitch", "kick", "youtube"]),
        title: z.string(),
        streamer: z.string().nullable(),
        durationSec: z.number(),
    }),
    /** Its sentences count viewers only where the site names them. Missing before 2026-12-28: there they are clips. */
    countsPeople: z.literal(true).optional(),
    builtAt: z.string(),
    stepSec: z.number(),
    lanes: z.array(laneSchema),
    /** What the streamer himself did, when the recording was measured. They stand apart, because there are many of them. */
    signals: z.array(signalLaneSchema).default([]),
    clips: viewerClipsSchema.shape.clips,
    spikes: z.array(spikeSchema),
});
export type Activity = z.infer<typeof activitySchema>;

/**
 * What the page of a recording gets: each moment with the address of its second, and the names of the people who
 * clipped only when the streamer allows them.
 */
export function forRecordingPage(activity: Activity): Activity {
    const { streamer, url } = activity.vod;
    const isNamed = streamer !== null && showsClippers(streamer);
    return {
        ...activity,
        clips: isNamed ? activity.clips : activity.clips.map(({ by: _, ...clip }) => clip),
        spikes: activity.spikes.map((spike) => ({ ...spike, link: linkAt(url, spike.fromSec) })),
    };
}

export function activityPath(vodId: string): string {
    return join(clipsDir("vods", vodId), "activity.json");
}

/** The saved activity of a recording, or undefined when none was built. */
export function readActivity(vodId: string): Activity | undefined {
    const saved = readJsonFile(activityPath(vodId), activitySchema);
    const isOld = saved && hasOldPlaces({ site: saved.vod.site, placesVersion: saved.placesVersion });
    // The curve of a recording that is gone cannot be drawn again, so the old one is better than none.

    if (!saved || (isOld && !readRecording(vodId)?.goneAt)) {
        return undefined;
    }

    const inWords = (spike: Spike): Spike => ({ ...spike, reasons: spike.reasons.map(trueWords) });
    return saved.countsPeople ? saved : { ...saved, spikes: saved.spikes.map(inWords) };
}

/**
 * What he kept and skipped stands in the file of the moments. The curves were saved before that, so they learn it here.
 * The sentences lose the title of the stream, which stands over the page already.
 */
export function withDecisions(activity: Activity, candidates: readonly Pick<Candidate, "id" | "state">[]): Activity {
    const now = new Map(candidates.map(({ id, state }) => [id, state]));
    return {
        ...activity,
        spikes: activity.spikes.map((spike) => ({
            ...spike,
            state: now.get(spike.id) ?? spike.state,
            reasons: spike.reasons.flatMap((reason) => withoutStream(reason, activity.vod.title) ?? []),
        })),
    };
}

export interface ActivityInput {
    vod: Activity["vod"];
    /** The part of the recording that the chat covers, with its events; or why there is none. */
    chat: { events: ChatEvent[]; fromSec: number; toSec: number } | { missing: string };
    loudness: Loudness | { missing: string };
    subs: { atSec: number[] } | { missing: string };
    clips: ViewerClips | { missing: string };
    /** What was measured of the streamer; null when nobody did. */
    signals?: SignalsFile | null;
    candidates: readonly Candidate[];
}

const round = (value: number) => Math.round(value * 10) / 10;

export function stepFor(durationSec: number): number {
    return Math.max(MIN_STEP_SEC, Math.ceil(durationSec / MAX_POINTS / MIN_STEP_SEC) * MIN_STEP_SEC);
}

function missingLane(id: LaneId, reason: string): Lane {
    return { id, ...LANE_LABELS[id], values: null, missing: reason, note: null, usual: null, threshold: null };
}

/** A lane with its usual level and, when `rule` is given, the line that the opening rule draws on these values. */
function lane(
    id: LaneId,
    values: (number | null)[],
    { note = null, rule }: { note?: string | null; rule?: { z: number; floor: number; least?: number } } = {}
): Lane {
    const known = values.filter((value): value is number => value !== null && value > SILENT_DB);
    const stats = known.length > 0 ? usualAndSpread(known) : null;
    const threshold =
        rule && stats
            ? Math.max(rule.least ?? -Infinity, stats.usual + rule.z * Math.max(stats.spread, rule.floor))
            : null;
    return {
        id,
        ...LANE_LABELS[id],
        values,
        missing: null,
        note,
        usual: stats ? round(stats.usual) : null,
        threshold: threshold === null ? null : round(threshold),
    };
}

/** A replay that stops this long before the end of the chat's range did not say "nobody wrote" there. */
const REPLAY_GAP_SEC = 600;

/** The chat's range, cut at the last message when the site's replay ends long before the recording does. */
function chatRange(input: Extract<ActivityInput["chat"], { events: ChatEvent[] }>, stepSec: number) {
    const last = input.events.at(-1)?.atSec;

    if (last === undefined || input.toSec - last <= REPLAY_GAP_SEC) {
        return { toSec: input.toSec, endsAtSec: null };
    }

    // The range ends with the bucket of the last message; the bucket after it was not read.
    return { toSec: (Math.floor(last / stepSec) + 1) * stepSec, endsAtSec: last };
}

/** How many different people wrote in each step, and how many of them laughed. */
function chatLanes(input: ActivityInput["chat"], stepSec: number, steps: number): Lane[] {
    if ("missing" in input) {
        return [missingLane("chat", input.missing), missingLane("laughs", input.missing)];
    }

    const people = Array.from({ length: steps }, () => new Set<string>());
    const laughing = Array.from({ length: steps }, () => new Set<string>());

    for (const event of input.events) {
        const index = Math.floor(event.atSec / stepSec);

        if (index >= steps) {
            continue;
        }

        people[index].add(event.who);

        if (event.kinds.includes("laugh")) {
            laughing[index].add(event.who);
        }
    }

    const { toSec, endsAtSec } = chatRange(input, stepSec);
    const covered = (i: number) => (i + 1) * stepSec > input.fromSec && i * stepSec < toSec;
    let note: string | null = null;

    if (endsAtSec !== null) {
        note = `the chat replay ends at ${formatTimecode(endsAtSec)}`;
    } else if (input.fromSec > 0 || input.toSec < (steps - 1) * stepSec) {
        note = `the saved chat covers ${formatTimecode(input.fromSec)} to ${formatTimecode(input.toSec)} only`;
    }

    return [
        lane(
            "chat",
            people.map((set, i) => (covered(i) ? set.size : null)),
            {
                note,
                rule: { z: MIN_REACTION_Z, floor: 3 },
            }
        ),
        lane(
            "laughs",
            laughing.map((set, i) => (covered(i) ? set.size : null)),
            {
                note,
                rule: { z: MIN_REACTION_Z, floor: 1.5, least: MIN_REACTING },
            }
        ),
    ];
}

function loudnessLane(input: ActivityInput["loudness"], stepSec: number, steps: number): Lane {
    if ("missing" in input) {
        return missingLane("loudness", input.missing);
    }

    const values = Array.from({ length: steps }, (_, i) => {
        const slice = input.db.slice(
            Math.max(0, i * stepSec - input.fromSec),
            Math.max(0, (i + 1) * stepSec - input.fromSec)
        );
        return slice.length > 0 ? round(slice.reduce((max, db) => Math.max(max, db), -Infinity)) : null;
    });
    return lane("loudness", values, { rule: { z: MIN_LOUD_Z, floor: 3 } });
}

function countLane(
    id: LaneId,
    atSec: readonly number[],
    stepSec: number,
    steps: number,
    {
        note = null,
        fromSec = -Infinity,
        untilSec = Infinity,
    }: { note?: string | null; fromSec?: number; untilSec?: number } = {}
): Lane {
    const values: (number | null)[] = Array.from({ length: steps }, (_, i) =>
        (i + 1) * stepSec > fromSec && i * stepSec < untilSec ? 0 : null
    );

    for (const at of atSec) {
        const index = Math.floor(at / stepSec);

        if (index >= 0 && index < steps) {
            values[index] = (values[index] ?? 0) + 1;
        }
    }

    return { ...lane(id, values, { note }), usual: null };
}

function signalLanes({ signals }: SignalsFile, stepSec: number, steps: number): Activity["signals"] {
    return signals.map(({ id, title, group, missing, offBecause, spans }) => {
        const values = Array.from({ length: steps }, () => 0);

        for (const { peakSec, score } of spans) {
            const index = Math.min(steps - 1, Math.floor(peakSec / stepSec));
            values[index] = Math.max(values[index], score);
        }

        const about = { id, label: title, group, unit: "0 to 1", usual: null, threshold: null };
        return missing
            ? { ...about, values: null, missing, note: null }
            : { ...about, values, missing: null, note: offBecause };
    });
}

function placeNote(placed: number, total: number): string {
    return total === 0 ? "no viewer has made a clip of this recording" : `${placed} of ${total} clips have a place`;
}

/** The best open moments, and every one that a person decided on: a skipped one can be taken back. */
function shownCandidates(candidates: readonly Candidate[]): Candidate[] {
    const best = [...candidates].sort(byStep());
    const open = best.filter((candidate) => candidate.state === "new").slice(0, SPIKE_LIMIT);
    return best.filter((candidate) => candidate.state !== "new" || open.includes(candidate));
}

/** The candidates of `find` as numbered spikes, best first, each with what happened in numbers. */
function spikesOf(input: ActivityInput, lanes: readonly Lane[], stepSec: number): Spike[] {
    const chatLane = lanes.find((item) => item.id === "chat");
    const usual = chatLane?.usual ?? null;

    return shownCandidates(input.candidates).map((candidate, i) => {
        const inside = (at: number) => at >= candidate.fromSec && at < candidate.toSec;
        const steps = chatLane?.values?.slice(
            Math.floor(candidate.fromSec / stepSec),
            Math.ceil(candidate.toSec / stepSec)
        );
        const peak = Math.max(0, ...(steps ?? []).map((value) => value ?? 0));
        const chatPercent = usual && peak ? Math.round((peak / usual - 1) * 100) : null;
        const laughed =
            "events" in input.chat
                ? new Set(
                      input.chat.events
                          .filter((event) => inside(event.atSec) && event.kinds.includes("laugh"))
                          .map((event) => event.who)
                  ).size
                : null;
        const clips = "clips" in input.clips ? input.clips.clips.filter((clip) => inside(clip.atSec)).length : null;
        const subs = "atSec" in input.subs ? input.subs.atSec.filter(inside).length : null;
        const parts = [
            chatPercent === null ? null : `chat ${chatPercent >= 0 ? "+" : ""}${chatPercent} %`,
            laughed ? `${laughed} ${laughed === 1 ? "person" : "people"} laughed` : null,
            clips ? `${clips} clip${clips === 1 ? "" : "s"}` : null,
            subs ? `${subs} sub${subs === 1 ? "" : "s"}` : null,
        ].filter((part) => part !== null);

        return {
            number: candidate.number ?? i + 1,
            id: candidate.id,
            fromSec: candidate.fromSec,
            toSec: candidate.toSec,
            score: candidate.score,
            state: candidate.state,
            summary: parts.length > 0 ? parts.join(", ") : (candidate.reasons[0] ?? ""),
            chatPercent,
            laughed,
            clips,
            subs,
            reasons: candidate.reasons,
        };
    });
}

/** The lanes and spikes of a recording from what was read of it. No file and no network. */
export function computeActivity(input: ActivityInput): Activity {
    const stepSec = stepFor(input.vod.durationSec);
    const steps = Math.max(1, Math.ceil(input.vod.durationSec / stepSec));
    const clips =
        "clips" in input.clips
            ? countLane(
                  "clips",
                  input.clips.clips.map((clip) => clip.atSec),
                  stepSec,
                  steps,
                  { note: placeNote(input.clips.clips.length, input.clips.total) }
              )
            : missingLane("clips", input.clips.missing);
    const subs =
        "atSec" in input.subs
            ? countLane("subs", input.subs.atSec, stepSec, steps, {
                  // The subs come from the same replay as the messages, so both its ends hold for them.
                  ...("events" in input.chat
                      ? { fromSec: input.chat.fromSec, untilSec: chatRange(input.chat, stepSec).toSec }
                      : {}),
              })
            : missingLane("subs", input.subs.missing);
    const lanes = [...chatLanes(input.chat, stepSec, steps), loudnessLane(input.loudness, stepSec, steps), clips, subs];

    return {
        version: 1,
        vod: input.vod,
        builtAt: new Date().toISOString(),
        stepSec,
        lanes,
        signals: input.signals ? signalLanes(input.signals, stepSec, steps) : [],
        clips: "clips" in input.clips ? input.clips.clips : [],
        spikes: spikesOf(input, lanes, stepSec),
    };
}

/** The widest saved loudness of a recording; `find` writes `loudness-<from>-<to>.json`. */
function savedLoudness(dir: string): Loudness | null {
    const ranges = existsSync(dir)
        ? readdirSync(dir).flatMap((name) => {
              const match = /^loudness-(\d+)-(\d+)\.json$/.exec(name);
              return match ? [{ name, length: Number(match[2]) - Number(match[1]) }] : [];
          })
        : [];
    const widest = ranges.sort((a, b) => b.length - a.length)[0];
    return widest ? (readJsonFile(join(dir, widest.name), loudnessSchema) ?? null) : null;
}

/** The seconds that a saved chat file covers, from its name (`chat.jsonl` or `chat-<from>-<to>.jsonl`). */
function coveredBy(path: string, durationSec: number): { fromSec: number; toSec: number } {
    const match = /^chat-(\d+)-(\d+)\.jsonl$/.exec(basename(path));
    return match ? { fromSec: Number(match[1]), toSec: Number(match[2]) } : { fromSec: 0, toSec: durationSec };
}

async function viewerClipsOf(file: CandidatesFile, signal?: AbortSignal): Promise<ActivityInput["clips"]> {
    const { site, id } = file.vod;

    if (site === "youtube") {
        return { missing: "YouTube gives no list of the clips that viewers made of a video" };
    }

    try {
        const target = vodSourceOf(file.vod.url);
        return await readViewerClips({ site, vodId: target.id, dir: clipsDir("vods", id), signal });
    } catch (error) {
        signal?.throwIfAborted();
        return { missing: `the clip list could not be read (${String(error)})` };
    }
}

/** Finds the moments again. When the site does not answer, the ones that are saved stay; when it says 404, it is gone. */
async function foundAgain(
    url: string,
    saved: CandidatesFile | undefined,
    signal?: AbortSignal
): Promise<CandidatesFile> {
    try {
        return await findCandidates({ url, limit: SPIKE_LIMIT, sound: true, signal });
    } catch (error) {
        signal?.throwIfAborted();

        // Nobody looked, so the old moments must not pass for the ones of today.
        if (!saved || error instanceof StoppedError || isDiskFull(error)) {
            throw error;
        }

        if ((error instanceof TwitchApiError || error instanceof KickApiError) && error.status === 404) {
            const { id, site, title, streamer, durationSec } = saved.vod;
            noteRecording({ id, url, site, title, streamer, durationSec, goneAt: new Date().toISOString() });
        }

        out.log.warn(`The moments could not be found again (${String(error)}); the saved ones stay`);
        return saved;
    }
}

/** Reads the caches of `find` for a recording (running it first when there are none) and saves `activity.json`. */
export async function buildActivity({ url, signal }: { url: string; signal?: AbortSignal }): Promise<Activity> {
    const key = vodKey(vodSourceOf(url));
    let file = readCandidates(key);

    if (!file || isCandidatesOutdated(file)) {
        out.log.info(
            file ? "What was found is out of date; rating the moments again" : "Nothing is cached; running find first"
        );
        file = await foundAgain(url, file, signal);
    }

    const { vod } = file;
    const dir = clipsDir("vods", vod.id);
    const chatPath = goodChat(vod)?.path ?? null;
    const noChat = vod.site === "youtube" ? "the YouTube chat replay is not read" : "no chat is saved";
    const loudness = savedLoudness(dir);
    const rated = ratedWith(vod);
    const activity = computeActivity({
        vod: {
            id: vod.id,
            url: vod.url,
            site: vod.site,
            title: vod.title,
            streamer: vod.streamer,
            durationSec: vod.durationSec,
        },
        chat: chatPath
            ? {
                  events: readChatEvents(chatPath, matcherFor(vod.streamer)),
                  ...coveredBy(chatPath, vod.durationSec),
              }
            : { missing: noChat },
        loudness: loudness ?? {
            missing:
                vod.site === "youtube"
                    ? "the sound of a YouTube video is not measured"
                    : "no sound was measured; run find without --no-sound",
        },
        subs: readSubEvents(vod.site, chatPath),
        clips: await viewerClipsOf(file, signal),
        signals: readSignals(vod.id) ?? null,
        candidates: file.candidates,
    });
    return writeJsonFile(activityPath(vod.id), activitySchema, {
        ...activity,
        ...rated,
        countsPeople: true,
        placesVersion: PLACES_VERSION,
    });
}
