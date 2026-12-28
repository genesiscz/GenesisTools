import {
    type EvidenceSpan,
    type MeetingEvidence,
    SOURCE_FACTS,
    type SourceFact,
    type TranscriptSource,
} from "@genesiscz/utils/meetings/sources";
import type { LineShift } from "@genesiscz/utils/transcribe/line-places";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { answered, byTime, longSilences, united, validUntil } from "./evidence-sources";
import { pieceSpan, type Seat, type SoundTrack } from "./sound";
import type { MeetingSourcesReport, SourceFactReport, SourceReport } from "./source-report-schema";

/** What a report tells of each source. `live` is about a running call, so a saved meeting has nothing to say of it. */
export const REPORTED_FACTS = SOURCE_FACTS.filter((fact) => fact !== "live");
type ReportedFact = Exclude<SourceFact, "live">;

export interface ReportedSource {
    source: { id: string } & Pick<TranscriptSource, "label" | "facts">;
    ownsWords: boolean;
    evidence: MeetingEvidence | null;
    /** Why nothing of it could be read. */
    failure?: string;
    /** Its own tracks whose files are there. */
    tracks: readonly SoundTrack[];
    /** Where a side has no sound inside its files (`soundGaps`). */
    soundGaps?: Record<Seat, readonly EvidenceSpan[]>;
    /** What it knows of its microphones, in sentences: which ones it used and where one heard the person badly. */
    microphones?: readonly string[];
}

export interface SourceReportInput {
    meeting: string;
    lengthSec: number;
    /** The lines of the meeting; a text says why there are none. */
    lines:
        | {
              count: number;
              fromSec: number;
              toSec: number;
              /** Lines that the source wrote too early: moved to their time, or still at the old one (`held`). */
              shifts?: { lines: readonly LineShift[]; held: boolean };
          }
        | { missing: string };
    /** Why the call shows nobody as speaking and lists nobody; absent when it can. */
    noCallWindow?: string;
    sources: readonly ReportedSource[];
}

const LABELS: Record<ReportedFact, string> = {
    words: "Words",
    channels: "Microphone or call",
    speaking: "Speaking marks",
    participants: "People in the call",
    sound: "Sound",
};

/**
 * What a source writes as the reason of a failed read, in words. Each source keeps its own codes, and a code that is not
 * here reads as a read that failed, so a new source needs no entry.
 */
const READ_GAPS: Readonly<Record<string, string>> = {
    covered: "The call window was covered",
    source_occluded: "The call window was covered",
    hidden: "The call window was minimized or on another Space",
    source_hidden: "The call window was minimized or on another Space",
    "no-window": "The call window was not found",
    source_missing: "The call window was not found",
    "partial-tree": "The call window showed only a part of the call",
    partial_tree: "The call window showed only a part of the call",
    partial_coverage: "The call window showed only a part of the call",
    "no-marker": "The app marked nobody in a way that is known",
    indicator_unavailable: "The app marked nobody in a way that is known",
};
const READ_FAILED = "The read of the call window failed";
const NOT_READ = "Nothing was read";

/** Up to this share of the meeting may lack before a fact counts as incomplete: a start and an end are rarely exact. */
const TOLERATED_SHARE = 0.02;
const TOLERATED_SEC = 5;
/** Under this length minutes say too little. */
const SECONDS_BELOW_SEC = 300;

function lengthOf(spans: readonly EvidenceSpan[], lengthSec: number): number {
    const inside = spans.map(({ fromSec, toSec }) => ({
        fromSec: Math.max(0, fromSec),
        toSec: Math.min(lengthSec, toSec),
    }));
    return united(inside).reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
}

/** How the times of one meeting are said: a short one in seconds, every other in minutes. */
class Amounts {
    private readonly unit: { sec: number; name: string };

    constructor(readonly lengthSec: number) {
        this.unit = lengthSec < SECONDS_BELOW_SEC ? { sec: 1, name: "second" } : { sec: 60, name: "minute" };
    }

    private count(sec: number): number {
        return Math.round(sec / this.unit.sec);
    }

    /** "9 minutes". */
    of(sec: number): string {
        const count = this.count(sec);
        return count === 0 ? `less than 1 ${this.unit.name}` : `${count} ${this.unit.name}${count === 1 ? "" : "s"}`;
    }

    /** "41 of 58 minutes", or "all 58 minutes". */
    share(sec: number): string {
        const [part, all] = [this.count(sec), this.count(this.lengthSec)];

        if (part >= all && this.isWhole(sec)) {
            return `all ${this.of(this.lengthSec)}`;
        }

        return `${part === 0 ? "less than 1" : part} of ${this.of(this.lengthSec)}`;
    }

    isWhole(sec: number): boolean {
        return this.lengthSec - sec <= Math.max(TOLERATED_SEC, this.lengthSec * TOLERATED_SHARE);
    }

    /** Whether a time is long enough for a sentence of its own. */
    tells(sec: number): boolean {
        return this.count(sec) > 0;
    }
}

/**
 * `spans`: where the source has the fact, so that two sources that fill each other's holes count as complete.
 * `seats`: the same for sound, where the microphone and the call each have to be complete by themselves.
 */
type FactBody = Omit<SourceFactReport, "fact" | "label"> & {
    spans?: readonly EvidenceSpan[];
    seats?: Record<Seat, readonly EvidenceSpan[]>;
};
type FactReader = (one: ReportedSource, input: SourceReportInput, amounts: Amounts) => FactBody;

const none = (text: string): FactBody => ({ state: "none", text });
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** How long each reason kept the speakers from being read, the longest first. */
function readGaps(evidence: MeetingEvidence, lengthSec: number): Array<{ reason: string; sec: number }> {
    const readings = byTime(evidence.speaking);
    const gaps = new Map<string, EvidenceSpan[]>();

    for (const [index, reading] of readings.entries()) {
        if (!reading.speakingUnknown) {
            continue;
        }

        const next = readings[index + 1]?.tSec ?? Number.POSITIVE_INFINITY;
        // A source that says where it read says also where its row ends; the others save changes, so a row holds on.
        const toSec = evidence.coverage?.speaking ? Math.min(next, validUntil(reading)) : next;
        const reason = reading.reason ? (READ_GAPS[reading.reason] ?? READ_FAILED) : NOT_READ;
        gaps.set(reason, [...(gaps.get(reason) ?? []), { fromSec: reading.tSec, toSec }]);
    }

    return [...gaps]
        .map(([reason, spans]) => ({ reason, sec: lengthOf(spans, lengthSec) }))
        .sort((a, b) => b.sec - a.sec);
}

const SIDES: Record<Seat, string> = { mic: "the microphone", call: "the call" };

function shiftSentence({ channel, lines, shiftSec }: LineShift, held: boolean, amounts: Amounts): string {
    const which = `${lines} lines of ${channel === "mic" ? SIDES.mic : SIDES.call}`;
    return held
        ? `${which} stand ${amounts.of(shiftSec)} before they were said, because the source lost sound. The next finish moves them.`
        : `${which} were written ${amounts.of(shiftSec)} too early, because the source lost sound, and stand where they were said.`;
}

/** The spans without the gaps in them. */
function without(spans: readonly EvidenceSpan[], gaps: readonly EvidenceSpan[]): EvidenceSpan[] {
    return gaps.reduce<EvidenceSpan[]>(
        (left, gap) =>
            left.flatMap(({ fromSec, toSec }) =>
                [
                    { fromSec, toSec: Math.min(toSec, gap.fromSec) },
                    { fromSec: Math.max(fromSec, gap.toSec), toSec },
                ].filter((part) => part.toSec > part.fromSec)
            ),
        [...spans]
    );
}

const READERS: Record<ReportedFact, FactReader> = {
    words: ({ ownsWords }, { lines, sources }, amounts) => {
        const { lengthSec } = amounts;

        if ("missing" in lines) {
            return none(lines.missing);
        }

        if (!ownsWords) {
            const owner = sources.find((one) => one.ownsWords)?.source.label;
            return none(owner ? `The transcript has the words of ${owner}.` : "It gave no words.");
        }

        const { count, fromSec, toSec, shifts } = lines;

        if (count === 0) {
            return { ...none("The transcript is empty."), count };
        }

        const all = `${count} ${count === 1 ? "line" : "lines"}, from ${formatClock(Math.max(0, fromSec))} to ${formatClock(toSec)}.`;
        const moved = shifts?.lines.map((one) => shiftSentence(one, shifts.held, amounts)) ?? [];
        return {
            state: shifts?.held ? "part" : "whole",
            count,
            coveredSec: lengthOf([{ fromSec, toSec }], lengthSec),
            text: [all, ...moved].join(" "),
        };
    },
    channels: ({ evidence }, _input, amounts) => {
        const spans = evidence ? answered(evidence, "channels", amounts.lengthSec) : [];
        const coveredSec = lengthOf(spans, amounts.lengthSec);
        return coveredSec === 0
            ? none("Not measured for this meeting.")
            : {
                  state: amounts.isWhole(coveredSec) ? "whole" : "part",
                  coveredSec,
                  spans,
                  text: `Known for ${amounts.share(coveredSec)}.`,
              };
    },
    speaking: ({ evidence }, { noCallWindow }, amounts) => {
        const { lengthSec } = amounts;

        if (!evidence?.speaking.length) {
            return none(noCallWindow ?? "Not read in this meeting.");
        }

        const silences = longSilences(evidence, lengthSec);
        const spans = answered(evidence, "speaking", lengthSec);
        const coveredSec = lengthOf(spans, lengthSec);
        const known = [
            ...readGaps(evidence, lengthSec),
            { reason: "No new mark was saved", sec: lengthOf(silences, lengthSec) },
        ];
        const rest = lengthSec - coveredSec - known.reduce((sum, { sec }) => sum + sec, 0);
        const gaps = [...known, { reason: "Nobody looked at the call window", sec: rest }]
            .filter(({ sec }) => amounts.tells(sec))
            .sort((a, b) => b.sec - a.sec);
        const isWhole = amounts.isWhole(coveredSec);
        return {
            state: coveredSec === 0 ? "none" : isWhole ? "whole" : "part",
            coveredSec,
            spans,
            text: [
                coveredSec > 0 ? `Read for ${amounts.share(coveredSec)}.` : "Never read.",
                ...(isWhole ? [] : gaps.map(({ reason, sec }) => `${reason} for ${amounts.of(sec)}.`)),
            ].join(" "),
        };
    },
    participants: ({ evidence }, { noCallWindow }) => {
        const count = evidence?.participants?.length ?? 0;
        return count === 0
            ? none(noCallWindow ?? "Nobody was read from the call.")
            : { state: "whole", count, text: `${count} ${count === 1 ? "person" : "people"}.` };
    },
    sound: ({ tracks, soundGaps }, _input, amounts) => {
        const spans = (seat: Seat) =>
            without(
                tracks.filter((track) => track.seat === seat).flatMap((track) => track.pieces.map(pieceSpan)),
                soundGaps?.[seat] ?? []
            );
        const seats = { mic: spans("mic"), call: spans("call") };
        const sides = [
            { name: SIDES.mic, sec: lengthOf(seats.mic, amounts.lengthSec) },
            { name: SIDES.call, sec: lengthOf(seats.call, amounts.lengthSec) },
        ];
        const [mic, call] = sides.map(({ sec }) => amounts.share(sec));
        const kept = sides.filter(({ sec }) => sec > 0);
        const coveredSec = Math.min(...sides.map(({ sec }) => sec));

        const holes = (["mic", "call"] as const).flatMap((seat) =>
            united(soundGaps?.[seat] ?? []).map(
                ({ fromSec, toSec }) =>
                    `The file has no sound of ${SIDES[seat]} from ${formatClock(Math.max(0, fromSec))} to ${formatClock(Math.min(toSec, amounts.lengthSec))}.`
            )
        );
        // A side that its file lacks over the whole meeting is said too, with its times.
        if (kept.length === 0) {
            return none(["None on this Mac.", ...holes].join(" "));
        }

        const text =
            kept.length === 1
                ? `Only ${kept[0]!.name}, for ${amounts.share(kept[0]!.sec)}.`
                : mic === call
                  ? `The microphone and the call, for ${mic}.`
                  : `The microphone for ${mic}, the call for ${call}.`;
        return {
            state: amounts.isWhole(coveredSec) ? "whole" : "part",
            coveredSec: kept.length === 1 ? kept[0]!.sec : coveredSec,
            seats,
            text: [text, ...holes].join(" "),
        };
    },
};

/** The facts that come out of the source's evidence; its words and its tracks load without it. */
const NEEDS_EVIDENCE: ReadonlySet<SourceFact> = new Set(["channels", "speaking", "participants"]);

/** A fact that a meeting without a call window cannot have, so its absence is no hole. */
const NEEDS_CALL_WINDOW: ReadonlySet<SourceFact> = new Set(["speaking", "participants"]);

function summaryOf(sources: readonly SourceReport[], incomplete: readonly ReportedFact[]): string {
    const owner = sources.find((one) => one.ownsWords);
    const others = sources.filter((one) => one !== owner).map((one) => one.label);
    return [
        owner ? `Words from ${owner.label}.` : "No words yet.",
        ...(others.length > 0 ? [`${owner ? "Also" : "There is"}: ${others.join(", ")}.`] : []),
        ...(incomplete.length > 0
            ? [`Not complete: ${incomplete.map((fact) => LABELS[fact].toLowerCase()).join(", ")}.`]
            : []),
    ].join(" ");
}

/**
 * Which sources a meeting has, which one gave the words, and how much of the meeting each one saw, in words for a
 * person. Every text comes from the source's own label and facts, so a new source is told without a change here. It
 * reads what was saved and measures nothing.
 */
export function describeSources(input: SourceReportInput): MeetingSourcesReport {
    const amounts = new Amounts(input.lengthSec);
    const covered = new Map<ReportedFact, EvidenceSpan[]>();
    const seats: Record<Seat, EvidenceSpan[]> = { mic: [], call: [] };
    const sources = input.sources.map((one): SourceReport => {
        const facts = REPORTED_FACTS.map((fact): SourceFactReport => {
            const {
                spans,
                seats: heard,
                ...body
            }: FactBody = one.failure && NEEDS_EVIDENCE.has(fact)
                ? none(sentence(`Not read: ${one.failure}`))
                : one.source.facts.includes(fact)
                  ? READERS[fact](one, input, amounts)
                  : none(`${one.source.label} cannot tell this.`);

            if (fact === "sound" && one.microphones?.length) {
                body.text = [body.text, ...one.microphones].join(" ");
            }

            covered.set(fact, [...(covered.get(fact) ?? []), ...(spans ?? [])]);
            seats.mic.push(...(heard?.mic ?? []));
            seats.call.push(...(heard?.call ?? []));
            return { fact, label: LABELS[fact], ...body };
        });
        return { id: one.source.id, label: one.source.label, ownsWords: one.ownsWords, facts };
    });
    const incomplete = REPORTED_FACTS.filter(
        (fact) =>
            !(input.noCallWindow && NEEDS_CALL_WINDOW.has(fact)) &&
            !sources.some((one) => one.facts.some((row) => row.fact === fact && row.state === "whole")) &&
            !(fact === "sound" ? [seats.mic, seats.call] : [covered.get(fact) ?? []]).every((spans) => {
                const sec = lengthOf(spans, input.lengthSec);
                // A short meeting is within the tolerance with nothing at all.
                return sec > 0 && amounts.isWhole(sec);
            })
    );
    return {
        meeting: input.meeting,
        lengthSec: Math.round(input.lengthSec),
        sources,
        incomplete,
        summary: summaryOf(sources, incomplete),
    };
}
