import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { activeSeatPeople } from "@genesiscz/utils/meetings/seats";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { Seat } from "../../sound";
import type { LineLabel } from "../../speaker-labels/types";
import { groupAnchors } from "../identity/GroupAnchors";
import type { VoiceNames } from "../words/VoiceNames";
import { LASTING_SECONDS, type MicrophoneGroup, UNCLEAR_VOICE_MAX } from "./SharedMicrophone";

/**
 * Why the name that the source program wrote on a line is only a guess. `other-voice`: the voice of the line is
 * somebody else's. `weak-voice`: it is this person's, but it says too little on this line. `no-voice`: several people
 * use the microphone, and no voice of the line is known.
 */
export type SourceDoubtReason = "other-voice" | "weak-voice" | "no-voice";

export interface SourceDoubt {
    readonly reason: SourceDoubtReason;
    /** Whom the line shows as a guess: the person of the voice, or else the source's own name. */
    readonly person: string;
    readonly confidence: number;
}

/** `evidence.retired` of a guess about a source name that a later run does not make again. */
export const SOURCE_NAME_RETIREMENT = "source-name";

interface SourceNameInput {
    readonly record: Pick<MeetingRecord, "seats" | "speakers">;
    readonly lines: ReadonlyArray<{ readonly index: number; readonly label: string; readonly startSec: number }>;
    /** The people of the meeting. A label that names none of them is not a name. */
    readonly people: readonly string[];
    readonly labels: readonly LineLabel[];
    /** Whether two names stand for one person of the meeting. */
    readonly same: (name: string, other: string) => boolean;
    readonly voices: Pick<VoiceNames, "voices" | "lines">;
    readonly microphone: readonly MicrophoneGroup[];
    readonly sideOf: (index: number) => Seat | "mixed" | "unknown" | undefined;
    readonly applyAbove: number;
}

/**
 * The microphone's voices that are not proven to be the owner's while no seat says who sits there: every one except
 * the voice nearest to the owner's saved samples. The microphone alone names them after its owner, and so does the
 * source program: that is one witness twice. Empty without a second lasting voice or without a match.
 */
function unprovenVoices(groups: readonly MicrophoneGroup[]): { several: boolean; voices: ReadonlySet<string> } {
    const voices = new Set<string>();
    let several = false;
    for (const own of Map.groupBy(groups, (group) => group.recording).values()) {
        if (own.filter((group) => group.seconds >= LASTING_SECONDS).length < 2) {
            continue;
        }

        several = true;
        const [nearest] = own.toSorted((a, b) => (b.owner ?? -1) - (a.owner ?? -1));
        if ((nearest?.owner ?? -1) < groupAnchors.loneFloor) {
            continue;
        }

        for (const { group } of own) {
            if (group !== nearest!.group) {
                voices.add(group);
            }
        }
    }

    return { several, voices };
}

/**
 * The lines on which the name of the source program is not a fact. The program puts its account's owner on every line
 * it takes for the microphone, so the name is one witness. Of 144 lines that a person judged by ear and whose voice is
 * somebody else's, the source was right on 3 and the voice on 119. Where the voice agrees and is worth a plain name on
 * the line, the source was right on 78 of 87, and under that on 3 of 8 (ADR 0121).
 */
export function sourceDoubts(input: SourceNameInput): ReadonlyMap<number, SourceDoubt> {
    const { record, voices, applyAbove } = input;
    const labels = new Map(input.labels.map((label) => [label.index, label]));
    const seated = Boolean(record.seats?.room.length || record.seats?.microphones?.length);
    const alone = seated ? undefined : unprovenVoices(input.microphone);
    const doubts = new Map<number, SourceDoubt>();
    for (const { index, label: source, startSec } of input.lines) {
        // A person who named the label named its lines.
        if (Object.hasOwn(record.speakers.labels, source) || !input.people.some((name) => input.same(name, source))) {
            continue;
        }

        const label = labels.get(index);
        // A cut has its own rule, and so does a name that does not come from the voice of the line.
        if (
            label?.turns ||
            (label?.person !== undefined && label.voiceGroup === undefined && label.ownSound === undefined)
        ) {
            continue;
        }

        const heard = label?.person;
        const confidence = label?.score ?? 0;
        if (heard !== undefined && !input.same(heard, source)) {
            doubts.set(index, { reason: "other-voice", person: heard, confidence });
            continue;
        }

        const several = alone
            ? alone.several
            : activeSeatPeople({ seats: record.seats!, atSec: startSec }).room.length > 1;
        if (!several || input.sideOf(index) === "call") {
            continue;
        }

        const voice = voices.lines.get(index);
        const proven = heard !== undefined && !(voice !== undefined && alone?.voices.has(voice));
        if (!proven) {
            doubts.set(index, { reason: "no-voice", person: source, confidence: UNCLEAR_VOICE_MAX });
        } else if (confidence < applyAbove) {
            doubts.set(index, { reason: "weak-voice", person: source, confidence });
        }
    }

    return doubts;
}

/** The line of an open guess about a source name, or undefined for any other item. */
export function sourceDoubtLine(item: Pick<MeetingItem, "kind" | "status" | "evidence" | "decision">) {
    const line = item.evidence?.transcriptLine;
    return item.kind === "speaker-range" &&
        item.status === "suggested" &&
        !item.decision &&
        item.evidence?.sourceDoubt !== undefined &&
        typeof line === "number"
        ? line
        : undefined;
}

/** Sets aside each open guess about a source name that this run does not make again, so the line shows the name. */
export function retireStaleDoubts(items: readonly MeetingItem[], doubts: ReadonlyMap<number, SourceDoubt>): void {
    for (const item of items) {
        const line = sourceDoubtLine(item);
        if (line === undefined || item.kind !== "speaker-range") {
            continue;
        }

        const now = doubts.get(line);
        // The voice pass renames its own guess in place.
        const renamed = now?.reason === "other-voice" && item.evidence?.sourceDoubt === "other-voice";
        if (!renamed && !(now && item.speaker && sameName(now.person, item.speaker))) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: SOURCE_NAME_RETIREMENT };
        }
    }
}
