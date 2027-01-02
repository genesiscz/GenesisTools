import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { formatTimecode } from "@genesiscz/utils/format";
import { type Candidate, type CandidatesFile, readCandidates } from "../candidates";
import { findCandidates } from "../find";
import { resolveSource } from "../prepare/source";
import { ensureRecording } from "../range-candidate";
import type { MomentsBy } from "../reader/moments";
import { planReading, readMoments, wordsOfRecording } from "../reader/read-moments";
import { readsByItself } from "../settings";
import { vodSourceOf } from "../sites";
import { streamTitle } from "../stream-title";
import { type FirstRequest, sendsOf } from "../titles";
import { openTitleDoor } from "../titles-door";
import { FIND_MS, round, within } from "./start";

export interface MomentRow {
    id: string;
    at: string;
    from: number;
    to: number;
    score: number;
    state: Candidate["state"];
    why: string;
    /** What a reader found in the words: the sentence that carries it, a hook, and the parts that tell it short. */
    told?: Candidate["told"];
}

export interface Moments {
    /** When the recording was searched; a kept search answers at once. */
    searched: string;
    recording: { url: string; title: string; streamer: string | null; length: string };
    /** Where the words of the recording come from, or that it has none and what a transcription would take. */
    words: string | null;
    moments: MomentRow[];
    more: number;
}

/** The moments of a recording that are worth a clip, the best first. */
export async function momentsOf(
    source: string,
    options: {
        from?: number;
        to?: number;
        limit?: number;
        by?: MomentsBy;
        upload?: string;
        again?: boolean;
        signal?: AbortSignal;
    } = {}
): Promise<Moments> {
    const { from = 0, to = Number.POSITIVE_INFINITY, limit = 10, by = "both", upload } = options;
    // One sense alone, and an upload that somebody names, are questions that the kept list does not answer.
    const again = options.again || by !== "both" || upload !== undefined;
    const signal = within(FIND_MS, options.signal);
    const inRange = ({ candidates }: CandidatesFile) =>
        candidates.filter((item) => item.state !== "dropped" && item.toSec > from && item.fromSec < to);
    const named = readCandidates(source);
    const url = named?.vod.url ?? (URL.canParse(source) ? source : (await resolveSource(source, signal)).from);
    const { site, id } = vodSourceOf(url);
    const known = again ? undefined : (named ?? readCandidates(`${site}-${id}`));
    const file =
        known && inRange(known).length > 0
            ? known
            : await findCandidates({
                  url,
                  fromSec: options.from,
                  toSec: options.to,
                  limit: Math.max(limit, 30),
                  ...{ by, upload },
                  sound: true,
                  signal,
              });
    const open = inRange(file);
    return {
        searched: formatLocalDateTimeStamp(file.foundAt, { seconds: false }),
        recording: {
            url: file.vod.url,
            title: streamTitle(file.vod.title),
            streamer: file.vod.streamer,
            length: formatTimecode(file.vod.durationSec),
        },
        words: file.words?.say ?? null,
        moments: open.slice(0, limit).map((item) => ({
            id: item.id,
            at: formatTimecode(item.fromSec),
            from: item.fromSec,
            to: item.toSec,
            score: round(item.score),
            state: item.state,
            why: item.reasons.join("; "),
            ...(item.told ? { told: item.told } : {}),
        })),
        more: Math.max(0, open.length - limit),
    };
}

export interface ReadAnswer {
    plan: string;
    /** What only the owner types, because it uses his Claude plan; null when he has said yes before. */
    command: string | null;
    /** Null while nobody has said yes. */
    read: Moments | null;
}

/**
 * Claude reads the words of a recording and chooses. A yes belongs to a person: he types the command once, or he switched
 * the reader on for every recording.
 */
export async function readFor(source: string, { signal: outer }: { signal?: AbortSignal } = {}): Promise<ReadAnswer> {
    const signal = within(FIND_MS, outer);
    const url = URL.canParse(source) ? source : (await resolveSource(source, signal)).from;
    const vodId = await ensureRecording(url, signal);
    const track = await wordsOfRecording(vodId, { search: true, signal });

    if (track.from === null) {
        throw new Error(track.say);
    }

    const plan = planReading(vodId, track);

    if (!plan.isDone && !(await readsByItself())) {
        return { plan: plan.say, command: toolCommand(`clips read ${url} --yes`), read: null };
    }

    const door = (first: FirstRequest) =>
        openTitleDoor({
            use: "read",
            purpose: `It reads the words of "${url}" and chooses the moments.`,
            sends: sendsOf(first),
            counted: plan.inputTokens + plan.outputTokens,
            startedBy: startedHere(),
            signal,
        });
    await readMoments({ vodId, track, signal, door });
    return { plan: plan.say, command: null, read: await momentsOf(url, { signal: outer }) };
}
