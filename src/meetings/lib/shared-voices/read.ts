import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { KeptVoices } from "../engine/diarization/KeptDetections";
import type { AnonymousVoice } from "../engine/identity/SharedVoices";
import { type VoiceFinding, voiceFindingOf } from "../engine/words/finding";
import type { QuestionItem } from "../questions";
import type { Seat } from "../sound";
import type { VoicePlace } from "./apart";

/** A kept voice of a meeting with what the record says about it: its lines, its name or number, and its question. */
export interface MeetingVoice extends AnonymousVoice {
    readonly finding: VoiceFinding;
    /** The guess that its lines show. Absent: nothing names the voice, and they show its number. */
    readonly person?: string;
    readonly lines: number;
    /** The start of its longest line. */
    readonly atSec: number;
    /** Whether one of its lines holds a second of the meeting. */
    readonly speaksAt: (atSec: number) => boolean;
    /** The newest question about the whole voice, whatever its state. */
    readonly question?: QuestionItem;
}

interface RecordVoice {
    voice: string;
    seat: Seat;
    finding: VoiceFinding;
    person?: string;
    spans: Array<{ fromSec: number; toSec: number }>;
}

/** The voices that the open guesses of a record name by their id, with the seconds of their lines. */
function recordVoices(items: readonly MeetingItem[]): RecordVoice[] {
    const voices = new Map<string, RecordVoice>();
    for (const item of items) {
        const { voiceGroup, seat, endSec, mainVoice } = item.evidence ?? {};
        if (
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            typeof voiceGroup !== "string" ||
            (seat !== "mic" && seat !== "call")
        ) {
            continue;
        }

        const finding = voiceFindingOf(item.evidence);
        if (!finding) {
            continue;
        }

        const voice = voices.get(voiceGroup) ?? { voice: voiceGroup, seat, finding, spans: [] };
        voices.set(voiceGroup, voice);
        voice.spans.push({ fromSec: item.fromSec, toSec: typeof endSec === "number" ? endSec : item.toSec });
        // The name of a line that the voice only leads can come from the line's own evidence.
        if (mainVoice === undefined && item.speaker) {
            voice.person ??= item.speaker;
        }
    }

    return [...voices.values()];
}

/** Seconds that turns, in the order of their start, share with spans. */
function shared(turns: ReadonlyArray<{ fromSec: number; toSec: number }>, spans: RecordVoice["spans"]): number {
    let seconds = 0;
    for (const span of spans) {
        for (const turn of turns) {
            seconds += Math.max(0, Math.min(span.toSec, turn.toSec) - Math.max(span.fromSec, turn.fromSec));
        }
    }

    return seconds;
}

/** A kept voice belongs to the voice of the record, of its side, whose lines hold at least this part of its speech. */
const LEAST_SHARE = 0.5;

/**
 * The kept voices of a meeting under the ids that its record uses. The kept file has no such id, so a voice is found by
 * the time of its turns: the id whose lines hold most of its speech. A kept voice that no id fits is left out, and so is
 * an id whose voice is not kept.
 */
export function meetingVoices(
    record: Pick<MeetingRecord, "id" | "items">,
    recordings: readonly KeptVoices[]
): MeetingVoice[] {
    const known = recordVoices(record.items);
    if (known.length === 0) {
        return [];
    }

    const fits = recordings.flatMap((recording, at) => {
        const turnsOf = Map.groupBy(recording.turns, ({ group }) => group);
        return recording.voices.flatMap((kept) => {
            const turns = turnsOf.get(kept.group) ?? [];
            const spoken = turns.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
            // A recording of an unknown side fits no voice: its time alone would pair a microphone with the call.
            return known
                .filter((voice) => voice.seat === recording.seat)
                .map((voice) => ({
                    voice,
                    kept,
                    recording: String(at),
                    encoder: recording.encoder,
                    share: spoken > 0 ? shared(turns, voice.spans) / spoken : 0,
                }));
        });
    });
    const questions = new Map(
        record.items.flatMap((item) =>
            item.kind === "question" && voiceFindingOf(item.evidence) && typeof item.evidence?.voiceGroup === "string"
                ? [[item.evidence.voiceGroup, item] as const]
                : []
        )
    );
    const taken = new Set<unknown>();
    return fits
        .filter(({ share }) => share >= LEAST_SHARE)
        .sort((a, b) => b.share - a.share)
        .flatMap(({ voice, kept, recording, encoder }): MeetingVoice[] => {
            if (taken.has(voice) || taken.has(kept)) {
                return [];
            }

            taken.add(voice).add(kept);
            const longest = voice.spans.reduce((a, b) => (b.toSec - b.fromSec > a.toSec - a.fromSec ? b : a));
            const question = questions.get(voice.voice);
            return [
                {
                    meeting: record.id,
                    recording,
                    voice: voice.voice,
                    seat: voice.seat,
                    encoder,
                    vector: kept.vector,
                    seconds: kept.seconds,
                    finding: voice.finding,
                    ...(voice.person === undefined ? {} : { person: voice.person }),
                    lines: voice.spans.length,
                    atSec: longest.fromSec,
                    speaksAt: (atSec) => voice.spans.some((span) => span.fromSec <= atSec && atSec < span.toSec),
                    ...(question ? { question } : {}),
                },
            ];
        });
}

/**
 * Where a voice of a record speaks, also when all its lines are decided by now and it is no open voice any more. The
 * newest question about the whole voice comes with it.
 */
export function voicePlace(
    record: Pick<MeetingRecord, "id" | "items">,
    voice: string
): (VoicePlace & { readonly question?: QuestionItem }) | undefined {
    const spans: Array<{ fromSec: number; toSec: number }> = [];
    let question: QuestionItem | undefined;
    for (const item of record.items) {
        if (item.evidence?.voiceGroup !== voice) {
            continue;
        }

        if (item.kind === "speaker-range") {
            const { endSec } = item.evidence;
            spans.push({ fromSec: item.fromSec, toSec: typeof endSec === "number" ? endSec : item.toSec });
        } else if (item.kind === "question" && voiceFindingOf(item.evidence)) {
            question = item;
        }
    }

    if (spans.length === 0) {
        return undefined;
    }

    const longest = spans.reduce((a, b) => (b.toSec - b.fromSec > a.toSec - a.fromSec ? b : a));
    return {
        meeting: record.id,
        voice,
        atSec: longest.fromSec,
        speaksAt: (atSec) => spans.some((span) => span.fromSec <= atSec && atSec < span.toSec),
        ...(question ? { question } : {}),
    };
}
