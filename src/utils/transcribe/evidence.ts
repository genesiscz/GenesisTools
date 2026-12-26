import { similarityScore } from "@genesiscz/utils/fuzzy-match";
import type { AcousticShare, EchoMetric } from "@genesiscz/utils/meetings/echo";
import type { VoiceMatch } from "@genesiscz/utils/meetings/voice";
import { TranscriptLines } from "./lines";
import { type Presence, sameName } from "./speakers";
import type { TranscriptEntry } from "./types";

/** A stretch of the recording and the audio channel it came from: the user's microphone, or the call's sound. */
export interface EvidenceSegment {
    startSec: number;
    endSec: number;
    channel: "mic" | "system";
    /** The name the meeting platform showed while it was said (weak: it lags a few seconds behind the voice). */
    liveName?: string;
    /** What the live recognizer heard, for the echo check. */
    text?: string;
    /** The live recognizer's voice id: its own clustering, separate from the refined transcript's speaker ids. */
    voiceId?: number;
    /**
     * Which connection of the recorder to its recognizer wrote the segment, from 0. Absent when the recording has one
     * connection. The recorder's clock is right again at a new one, and is at its worst just before it.
     */
    connection?: number;
}

/** Who the meeting platform showed as speaking (and muted) at one moment. */
export interface SpeakingObservation {
    tSec: number;
    speaking: string[];
    speakingUnknown?: boolean;
    reason?: string;
    validUntilSec?: number;
    /** The rest of a reading taken at this time, split off for a mute list: a line counts such a reading once. */
    continuesSec?: number;
    /** Who was muted; absent when the reading did not read the mute state (Teams leaves it out of most readings). */
    muted?: string[];
}

export const DEFAULT_MUTED_CARRY_SEC = 600;

/** A missing mute field is an unread roster. An explicit list replaces the last one. */
function muteIntervals(readings: SpeakingObservation[], carrySec: number) {
    type Span = { fromSec: number; toSec: number };
    const intervals = new Map<string, Span[]>();
    const active = new Map<string, Span>();
    const matches = (names: string[], name: string) => names.some((other) => other === name || sameName(other, name));
    const changes = readings.filter(
        (read) => read.muted !== undefined || (!read.speakingUnknown && read.speaking.length)
    );
    for (const read of changes.sort((a, b) => a.tSec - b.tSec)) {
        const speaking = read.speakingUnknown ? [] : read.speaking;
        for (const [name, span] of active) {
            if (matches(speaking, name) || (read.muted && !matches(read.muted, name)) || span.toSec < read.tSec) {
                span.toSec = Math.min(span.toSec, read.tSec);
                active.delete(name);
            }
        }
        for (const name of read.muted ?? []) {
            if (matches(speaking, name)) {
                continue;
            }
            const until = read.tSec + carrySec;
            const current = active.get(name) ?? [...active].find(([other]) => sameName(other, name))?.[1];
            if (current) {
                current.toSec = until;
            } else {
                const span = { fromSec: read.tSec, toSec: until };
                const prior = intervals.get(name) ?? [];
                prior.push(span);
                intervals.set(name, prior);
                active.set(name, span);
            }
        }
    }
    return (line: Span) => {
        const muted: string[] = [];
        for (const [name, spans] of intervals) {
            if (spans.some((span) => span.fromSec <= line.fromSec && line.toSec <= span.toSec)) {
                muted.push(name);
            }
        }
        return muted;
    };
}

/** The identity of the recording user in evidence: the microphone channel is always them. */
export const SELF = "self";

/** Two identities whose overlap differs by less than this share are a tie: the line has no winner. */
const TIE_SHARE = 0.001;
/** Teams' indicator is read about every 5 s, so a line also counts what it showed this long before it. */
const SPEAKING_LEAD_SEC = 1;

export interface LineEvidence {
    voice?: VoiceMatch;
    acoustic?: EchoMetric;
    acousticQuality?: EchoMetric["quality"] | "unknown";
    echoOfCall?: number;
    echoLagMs?: number;
    index: number;
    startSec: number;
    endSec: number;
    /** Where the source heard the line's words (`spokenSpan`). The sound outside it is a pause or somebody else. */
    spoken?: { fromSec: number; toSec: number };
    label: string;
    /** The line's own text: taken from its entry, never looked up by time (two lines can start in one second). */
    text: string;
    /** The share of the line's overlap with microphone segments; undefined when no segment overlaps. */
    micShare?: number;
    /** The identity with the most overlap: `self` (microphone) or the platform's name for the call sound. */
    winner?: string;
    /** The two biggest identities overlap the line equally, so it has no winner. */
    tie?: boolean;
    winnerShare?: number;
    /** The platform's name of the winning call-sound segment. */
    liveName?: string;
    /** How often each name was shown speaking during the line. */
    speaking: Record<string, number>;
    speakingUnknown?: boolean;
    /** Who was in the call at the line's start (with attendance). */
    present?: string[];
    /** The refined transcript's speaker id of the line. */
    refinedSpeakerId?: number;
    /** The live recognizer's voice id of the winning segment (its own clustering). */
    liveVoiceId?: number;
    /**
     * The highest text similarity between a microphone segment and a call-sound segment in the line: near 1 means the
     * microphone picked up the speakers (echo), so the microphone does not prove the user spoke.
     */
    echo?: number;
    /** People whose observed mute state covers the whole line. They cannot have spoken on the call channel. */
    muted?: string[];
    /**
     * The microphone channel's share of the audio energy in the line; undefined without audio, when quiet, or when the
     * recording's channel layout is unknown (calibrated per recording).
     */
    energyMic?: number;
    energyMicRaw?: number;
}

function plainText(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** The highest similarity between any microphone and any call-sound segment text overlapping the line. */
function echoScore(segments: EvidenceSegment[]): number | undefined {
    const mic = segments
        .filter((segment) => segment.channel === "mic" && segment.text)
        .map((segment) => plainText(segment.text!));
    const call = segments
        .filter((segment) => segment.channel === "system" && segment.text)
        .map((segment) => plainText(segment.text!));
    let best: number | undefined;

    for (const a of mic) {
        for (const b of call) {
            const score = similarityScore(a, b);
            best = best === undefined ? score : Math.max(best, score);
        }
    }

    return best;
}

/** A segment that only reaches this far into a line belongs to its neighbour: sources time lines in whole seconds. */
const EDGE_SEC = 0.2;

/**
 * The part of a line in which the source heard words: from the start of its first segment to the end of its last one. A
 * line ends where the next one starts, so a short sentence before a long pause holds the whole pause. Undefined when the
 * source kept no segment in it.
 */
export function spokenSpan<T extends { fromSec: number; toSec: number }>(
    segments: readonly Pick<EvidenceSegment, "startSec" | "endSec">[],
    { fromSec, toSec }: T
): { fromSec: number; toSec: number } | undefined {
    let from = Infinity;
    let to = -Infinity;

    for (const { startSec, endSec } of segments) {
        if (startSec < toSec - EDGE_SEC && endSec > fromSec + EDGE_SEC) {
            from = Math.min(from, startSec);
            to = Math.max(to, endSec);
        }
    }

    const span = { fromSec: Math.max(fromSec, from), toSec: Math.min(toSec, to) };
    return span.toSec > span.fromSec ? span : undefined;
}

/** Whether the spans, ordered by their start, together hold the whole of `span`. */
function measuredWhole(
    ordered: readonly { fromSec: number; toSec: number }[],
    { fromSec, toSec }: { fromSec: number; toSec: number }
): boolean {
    let through = fromSec;

    for (const span of ordered) {
        if (span.fromSec > through + EDGE_SEC) {
            break;
        }

        through = Math.max(through, span.toSec);
    }

    return through >= toSec - EDGE_SEC;
}

/**
 * The lines with the part in which their source heard words, for a clip that must not play the pause after them.
 * `covered` is the time the segments were measured over (absent: all of it). A line that is not measured whole keeps
 * its span, because unmeasured time is no silence.
 */
export function withSpokenParts(
    entries: readonly TranscriptEntry[],
    segments: readonly Pick<EvidenceSegment, "startSec" | "endSec">[],
    covered?: readonly { fromSec: number; toSec: number }[]
): TranscriptEntry[] {
    const measured = covered ? [...covered].sort((a, b) => a.fromSec - b.fromSec) : undefined;
    const lines = new TranscriptLines(entries);
    const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);
    let first = 0;

    return entries.map((entry, index) => {
        const span = lines.span(index);
        if (!span) {
            return entry;
        }

        // Lines of one second or an earlier one can follow, so only segments that ended a minute ago are left behind.
        while (first < sorted.length && sorted[first]!.endSec < span.fromSec - 60) {
            first++;
        }

        const near: typeof sorted = [];
        for (let at = first; at < sorted.length && sorted[at]!.startSec < span.toSec; at++) {
            near.push(sorted[at]!);
        }

        const spoken = !measured || measuredWhole(measured, span) ? spokenSpan(near, span) : undefined;
        return spoken ? { ...entry, spoken } : entry;
    });
}

function timedLines(entries: TranscriptEntry[], window?: { fromSec: number; toSec: number }) {
    const lines = new TranscriptLines(entries);
    return entries.flatMap((entry, at) => {
        if (
            window &&
            (entry.startSec === undefined || entry.startSec < window.fromSec || entry.startSec > window.toSec)
        ) {
            return [];
        }

        const span = lines.span(at);
        return span ? [{ entry, span, index: at }] : [];
    });
}

function channelOverlap(segments: EvidenceSegment[], span: { fromSec: number; toSec: number }) {
    const overlap = new Map<string, { sec: number; liveName?: string; voiceId?: number; longest: number }>();
    const touching: EvidenceSegment[] = [];

    for (const segment of segments) {
        const sec = Math.min(span.toSec, segment.endSec) - Math.max(span.fromSec, segment.startSec);

        if (sec <= 0) {
            continue;
        }

        touching.push(segment);
        const identity = segment.channel === "mic" ? SELF : (segment.liveName ?? "?");
        const seen = overlap.get(identity);
        const longer = sec > (seen?.longest ?? 0);
        overlap.set(identity, {
            sec: (seen?.sec ?? 0) + sec,
            liveName: segment.liveName ?? seen?.liveName,
            voiceId: longer ? segment.voiceId : seen?.voiceId,
            longest: longer ? sec : (seen?.longest ?? 0),
        });
    }

    const total = [...overlap.values()].reduce((sum, value) => sum + value.sec, 0);
    return { overlap, touching, total, micShare: total > 0 ? (overlap.get(SELF)?.sec ?? 0) / total : undefined };
}

/** A seat uses the line's calibrated energy. A quiet or uncalibrated line falls back to capture segments. */
export function lineChannelShares({
    entries,
    segments,
    energy,
}: {
    entries: TranscriptEntry[];
    segments: EvidenceSegment[];
    energy?: AcousticShare;
}) {
    return timedLines(entries).map(({ span, index }) => {
        const energyMic = energy?.(span.fromSec, span.toSec) ?? energy?.raw?.(span.fromSec, span.toSec);
        return { index, ...span, energyMic, share: energyMic ?? channelOverlap(segments, span).micShare };
    });
}

export function presentAt(presence: Presence[], startSec: number): string[] {
    return [
        ...new Set(
            presence.filter((stay) => startSec >= stay.fromSec && startSec < stay.toSec).map((stay) => stay.name)
        ),
    ];
}

/** E1 channel, E3 speaking indicator and E4 live name for every timed line, plus E2 attendance when given. */
export function lineEvidence(
    entries: TranscriptEntry[],
    evidence: { segments: EvidenceSegment[]; speaking: SpeakingObservation[]; mutedCarrySec?: number },
    presence?: Presence[],
    energyMicShare?: AcousticShare,
    /** Only the lines that start in this window are measured; each keeps its index in the whole transcript. */
    options: { window?: { fromSec: number; toSec: number } } = {}
): LineEvidence[] {
    const mutedDuring = muteIntervals(evidence.speaking, evidence.mutedCarrySec ?? DEFAULT_MUTED_CARRY_SEC);
    return timedLines(entries, options.window).map(({ entry, span, index }) => {
        const startSec = entry.startSec!;
        const { toSec: endSec } = span;
        const spoken = entry.spoken ?? spokenSpan(evidence.segments, span);
        const { fromSec, toSec } = spoken ?? span;
        const { overlap, touching, total, micShare } = channelOverlap(evidence.segments, span);
        const echo = echoScore(touching);
        const energyMic = energyMicShare?.(fromSec, toSec);
        const energyMicRaw = energyMicShare?.raw?.(fromSec, toSec);
        const acoustic = energyMicShare?.acoustic?.(fromSec, toSec);
        // A saved match is keyed by the whole line.
        const voice = energyMicShare?.voice?.(span.fromSec, endSec);

        const ranked = [...overlap.entries()].sort((a, b) => b[1].sec - a[1].sec);
        const tie = ranked.length > 1 && total > 0 && (ranked[0]![1].sec - ranked[1]![1].sec) / total < TIE_SHARE;
        const [winner, best] = tie ? [] : (ranked[0] ?? []);
        const speaking: Record<string, number> = {};
        const count = (names: string[]) => {
            for (const name of names) {
                speaking[name] = (speaking[name] ?? 0) + 1;
            }
        };

        const readings: SpeakingObservation[] = [];

        // A split reading counts once, whichever of its parts the line meets first: all carry the time it was taken.
        const counted = new Set<number>();
        const countOnce = ({ tSec, continuesSec, speaking }: SpeakingObservation) => {
            const takenSec = continuesSec ?? tSec;

            if (!counted.has(takenSec)) {
                counted.add(takenSec);
                count(speaking);
            }
        };

        for (const observation of evidence.speaking) {
            if (observation.tSec >= startSec - SPEAKING_LEAD_SEC && observation.tSec < endSec) {
                if (!observation.speakingUnknown) {
                    countOnce(observation);
                }
                readings.push(observation);
            }
        }

        const atStart = evidence.speaking.findLast((observation) => observation.tSec <= startSec);

        const validAtStart = atStart && startSec < (atStart.validUntilSec ?? atStart.tSec + 10);
        if (atStart && validAtStart) {
            if (!atStart.speakingUnknown && !readings.includes(atStart)) {
                countOnce(atStart);
            }

            if (!readings.includes(atStart)) {
                readings.push(atStart);
            }
        }

        const muted = mutedDuring(span);

        return {
            index,
            startSec,
            endSec,
            ...(spoken ? { spoken } : {}),
            label: entry.speaker,
            text: entry.text,
            ...(micShare !== undefined ? { micShare } : {}),
            ...(winner && best ? { winner, winnerShare: best.sec / total } : {}),
            ...(tie ? { tie: true } : {}),
            ...(winner && winner !== SELF && best?.liveName ? { liveName: best.liveName } : {}),
            speaking,
            speakingUnknown:
                !validAtStart ||
                atStart?.speakingUnknown === true ||
                readings.some((reading) => reading.speakingUnknown),
            ...(presence ? { present: presentAt(presence, startSec) } : {}),
            ...(entry.speakerId !== undefined ? { refinedSpeakerId: entry.speakerId } : {}),
            ...(best?.voiceId !== undefined ? { liveVoiceId: best.voiceId } : {}),
            ...(echo !== undefined ? { echo } : {}),
            ...(energyMic !== undefined ? { energyMic } : {}),
            ...(energyMicRaw !== undefined ? { energyMicRaw } : {}),
            ...(acoustic ? { acoustic, echoOfCall: acoustic.echoOfCall, echoLagMs: acoustic.lagMs } : {}),
            acousticQuality: acoustic?.quality ?? "unknown",
            ...(voice ? { voice } : {}),
            ...(muted.length ? { muted } : {}),
        };
    });
}

/** How many lines of each label each identity won: the label-by-identity table. */
export function labelIdentityTable(lines: LineEvidence[]): Map<string, Map<string, number>> {
    const table = new Map<string, Map<string, number>>();

    for (const line of lines) {
        const row = table.get(line.label) ?? new Map<string, number>();
        const identity = line.winner ?? (line.tie ? "tie" : "?");
        row.set(identity, (row.get(identity) ?? 0) + 1);
        table.set(line.label, row);
    }

    return table;
}
