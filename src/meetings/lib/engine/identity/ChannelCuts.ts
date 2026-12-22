import { type MeetingItem, VOICE_JOIN } from "@genesiscz/utils/meetings/record";
import { activeSeatPeople, type MeetingSeats } from "@genesiscz/utils/meetings/seats";
import type { Seat } from "../../sound";
import { ATTENDANCE_CONFIDENCE } from "../../speaker-labels/seat";
import type { LineLabel } from "../../speaker-labels/types";
import { segmentLine, type TurnName, type TurnRefusal } from "../../voice-turns";
import { lendsItsName, type MainVoice, mainVoiceConfidence } from "./MainVoice";

/** One part of a line cut between the microphone and the call, heard on its own channel. */
export interface HeardPart {
    readonly side: Seat;
    readonly fromSec: number;
    readonly toSec: number;
    readonly fromWord: number;
    /** The group that speaks most of the part. Absent when its channel has no usable speech there. */
    readonly main?: MainVoice;
}

/** What each whole voice is called in this meeting. */
export type VoiceNamer = (group: string) => TurnName | undefined;

/** Where the cut stands in the saved range (`evidence.voiceTurns.placement`). */
export const CHANNEL_PLACEMENT = "channels";

/** `evidence.retired` of a name that a cut took the place of, and of a cut that a later run no longer makes. */
export const CHANNEL_CUT_RETIREMENT = "channel-cut";

/** The line that a range cuts between the channels, or undefined for any other item. */
export function channelCutLine(item: Pick<MeetingItem, "evidence">): number | undefined {
    const turns = item.evidence?.voiceTurns;
    const line = item.evidence?.transcriptLine;
    return typeof turns === "object" &&
        turns !== null &&
        "placement" in turns &&
        turns.placement === CHANNEL_PLACEMENT &&
        typeof line === "number"
        ? line
        : undefined;
}

/** The lines whose channel cut a person took back. They keep the name of the whole line. */
export function undoneCuts(items: readonly MeetingItem[]): ReadonlySet<number> {
    return new Set(
        items.flatMap((item) =>
            item.status === "rejected" && !item.evidence?.retired ? (channelCutLine(item) ?? []) : []
        )
    );
}

/** Sets aside each open cut that this run does not make again, so its line takes the one name of the run. */
export function retireStaleCuts(items: readonly MeetingItem[], labels: readonly LineLabel[]): void {
    const made = new Map(labels.map((label) => [label.index, label.turns && label.person]));
    for (const item of items) {
        const line = channelCutLine(item);
        if (item.kind !== "speaker-range" || item.status !== "suggested" || item.decision || line === undefined) {
            continue;
        }

        if (made.get(line) !== item.speaker) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: CHANNEL_CUT_RETIREMENT };
        }
    }
}

/** The only person of a seat, else the name of the voice that speaks most of the part. */
function nameOfPart(part: HeardPart, seats: MeetingSeats | undefined, nameOf: VoiceNamer): TurnName | undefined {
    const people = seats && activeSeatPeople({ seats, atSec: part.fromSec });
    const seated = part.side === "mic" ? people?.room : people?.remote.map((row) => row.name);
    if (seated?.length === 1) {
        return { person: seated[0]!, confidence: ATTENDANCE_CONFIDENCE, band: "sure" };
    }

    const name = part.main && lendsItsName(part.main) ? nameOf(part.main.group) : undefined;
    return name && { ...name, confidence: mainVoiceConfidence(name.confidence, part.main!) };
}

/**
 * The labels with every line that a room speaker and a call speaker share cut in two guesses (`channelCut`). It is the
 * cut of a line heard as several voices (`segmentLine`) with a better source: the recorder gives the word, and each
 * part is heard on its own channel. The cut takes the place of any one name of the line, because one name is wrong for
 * one of the parts. A line keeps its label when a part has no name or both parts have the same one.
 */
export function channelCutLabels(input: {
    labels: readonly LineLabel[];
    cuts: ReadonlyMap<number, readonly HeardPart[]>;
    seats?: MeetingSeats;
    nameOf: VoiceNamer;
    undone: ReadonlySet<number>;
    textOf: (index: number) => string;
}): { labels: LineLabel[]; refused: Partial<Record<TurnRefusal | "undone", number[]>> } {
    const byLine = new Map(input.labels.map((label) => [label.index, label]));
    const refused: Partial<Record<TurnRefusal | "undone", number[]>> = {};
    const refuse = (reason: keyof typeof refused, index: number) => {
        refused[reason] = [...(refused[reason] ?? []), index];
    };
    for (const [index, parts] of input.cuts) {
        if (input.undone.has(index)) {
            refuse("undone", index);
            continue;
        }

        const names = new Map(
            parts.flatMap((part, at) => {
                const name = nameOfPart(part, input.seats, input.nameOf);
                return name ? [[String(at), name] as const] : [];
            })
        );
        const cut = segmentLine({
            turns: parts.map(({ fromSec, toSec, fromWord }, at) => ({ fromSec, toSec, fromWord, group: String(at) })),
            names,
            text: input.textOf(index),
        });
        if ("refused" in cut) {
            refuse(cut.refused, index);
            continue;
        }

        byLine.set(index, {
            labeler: "voice",
            index,
            seat: parts[0]!.side,
            person: cut.segments.map((segment) => segment.person).join(VOICE_JOIN),
            score: cut.score,
            band: cut.band,
            reason: "named",
            reviewOnly: true,
            turns: { segments: cut.segments, placement: cut.placement },
        });
    }

    return { labels: [...byLine.values()].sort((a, b) => a.index - b.index), refused };
}
