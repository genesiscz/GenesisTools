import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import {
    meetingVoiceOwner,
    predictionPrints,
    type VoiceLibrarySnapshot,
} from "@genesiscz/utils/meetings/voice-library";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { answeredShare, groupAnchors } from "../identity/GroupAnchors";
import { dotOf, poolVoice, unitOf } from "../identity/GroupNaming";
import { lendsItsName, mainVoiceConfidence } from "../identity/MainVoice";
import type { GroupVoiceRow, Hearing } from "../input/RecordingObservations";
import { majority, samePerson, type Vote, voteOf } from "../learning/heard-voice";
import { persistent } from "./RecordingSupport";

/** One anonymous voice of the microphone. */
export interface MicrophoneGroup {
    readonly group: string;
    /** The piece of a joined recording. The groups of two pieces have different ids, also for one person. */
    readonly recording?: string;
    readonly seconds: number;
    /** The cosine between the group and the owner's saved samples. Absent when there is no sample to compare with. */
    readonly owner?: number;
}

const microphoneLine = z.object({
    voice: z.enum(["owner", "other", "unclear", "unknown"]),
    group: z.string().min(1).optional(),
});

/**
 * What the voices say of one microphone line. `owner`: the owner's voice. `other`: another person's voice, or a line
 * that such a voice speaks for the most part (then without `group`). `unclear`: no one clear voice, so the owner is a
 * guess. `unknown`: nothing says yet which of the voices is the owner.
 */
export interface MicrophoneLine extends Readonly<z.infer<typeof microphoneLine>> {
    /** Whom a person's answer about the voice of the line names, as a guess. Only on an `other` line. */
    readonly named?: NamedVoice;
}

export interface NamedVoice {
    readonly person: string;
    readonly confidence: number;
}

/** A voice that a person must name, with the lines it speaks alone. */
export interface UnnamedVoice {
    readonly group: string;
    readonly seconds: number;
    readonly ownerKnown: boolean;
    readonly lines: readonly Hearing[];
}

/** The owner on a microphone line that carries no clear voice, when several people use the microphone. */
export const UNCLEAR_VOICE_MAX = 0.5;
/** Under this much speech a group is a few words, whatever the time between them (`supportForRecord` asks the same). */
const LASTING_SECONDS = 30;
/** A group id is a SHA-256. Its start tells the voices of one meeting apart (`HeardVoice.group`). */
const GROUP_ID = 16;

export function voiceId(group: string): string {
    return group.slice(0, GROUP_ID);
}

/** What a run wrote on a range about the voice at the microphone (`evidence.microphoneVoice`), with a short group id. */
export function microphoneVoiceOf(item: Pick<MeetingItem, "evidence">): MicrophoneLine | undefined {
    return microphoneLine.safeParse(item.evidence?.microphoneVoice).data;
}

/** The microphone's groups against the owner's saved samples. The vectors stay out of the plan's inputs. */
export function microphoneGroups(input: {
    record: Pick<MeetingRecord, "calendar">;
    groups: Iterable<GroupVoiceRow>;
    selfName: string;
    /** Absent when the user turned the comparison of voices off. */
    view?: VoiceLibrarySnapshot;
}): MicrophoneGroup[] {
    const { view, selfName } = input;
    const prints =
        view && predictionPrints({ scope: "all", owners: [meetingVoiceOwner(input.record, selfName)], view });
    const pooled = prints && poolVoice(prints.samples.map(({ embedding }) => ({ vector: embedding, seconds: 1 })));
    const own = pooled && unitOf(pooled.vector);
    return [...input.groups].flatMap((row) => {
        if (row.seat !== "mic") {
            return [];
        }

        const vector = own && row.model === prints?.model ? unitOf(row.vector) : undefined;
        return [
            {
                group: row.group,
                ...(row.recording ? { recording: row.recording } : {}),
                seconds: row.seconds,
                ...(vector && vector.length === own!.length ? { owner: dotOf(vector, own!) } : {}),
            },
        ];
    });
}

/**
 * Several people at one microphone that no seat describes. The channel says only that a line came from the
 * microphone, so without this rule every such line is the owner.
 */
export class SharedMicrophone {
    private constructor(
        private readonly lines: ReadonlyMap<number, MicrophoneLine>,
        /** The voices nobody named, the one with the most speech first. */
        readonly unnamed: readonly UnnamedVoice[]
    ) {}

    /** Undefined when the seats say who is at the microphone, or when one voice at most lasts on it. */
    static of(input: {
        record: MeetingRecord;
        hearings: readonly Hearing[];
        groups: readonly MicrophoneGroup[];
        transcript: readonly LineEvidence[];
        selfName: string;
        merges?: readonly PeopleMerge[];
    }): SharedMicrophone | undefined {
        const { record, groups, selfName } = input;
        if (record.seats?.room.length || record.seats?.microphones?.length) {
            return undefined;
        }

        const heard = input.hearings.filter((row) => row.side === "mic" && row.kind !== "echo");
        const alone = Map.groupBy(
            heard.filter((row) => row.group),
            (row) => row.group!
        );
        const lasting = groups.filter(
            ({ group, seconds }) => seconds >= LASTING_SECONDS && persistent(alone.get(group) ?? [])
        );
        const same = samePerson(input.merges ?? []);
        const answers = answeredVoices({ ...input, heard, same });
        const lines = new Map<number, MicrophoneLine>();
        const open: UnnamedVoice[] = [];
        for (const [recording, voices] of Map.groupBy(lasting, (row) => row.recording)) {
            if (voices.length < 2) {
                continue;
            }

            const isOwner = (person: string) => same(person, selfName);
            const owned = ownersVoices(voices, answers, isOwner);
            const here = new Set(groups.flatMap((row) => (row.recording === recording ? [row.group] : [])));
            for (const row of heard) {
                const clear = row.group ?? (row.main && lendsItsName(row.main) ? row.main.group : undefined);
                const group = clear ?? row.main?.group;
                if (group === undefined || here.has(group)) {
                    const answer = clear ? answers.get(clear) : undefined;
                    const named =
                        answer && !isOwner(answer.person)
                            ? {
                                  person: answer.person,
                                  confidence: mainVoiceConfidence(answer.confidence, row.group ? 1 : row.main!.share),
                              }
                            : undefined;
                    lines.set(row.index, lineOf({ single: row.group, clear, named }, owned));
                }
            }

            // A line nobody measured is as unclear as one without a voice. In a joined recording its piece is not known.
            if (groups.every((row) => row.recording === recording)) {
                const measured = new Set(input.hearings.map((row) => row.index));
                for (const { index } of input.transcript) {
                    if (!measured.has(index)) {
                        lines.set(index, lineOf({}, owned));
                    }
                }
            }

            for (const { group, seconds } of voices) {
                if (!owned.has(group) && !answers.has(group)) {
                    open.push({ group, seconds, ownerKnown: owned.size > 0, lines: alone.get(group)! });
                }
            }
        }

        open.sort((a, b) => b.seconds - a.seconds || a.group.localeCompare(b.group));
        return lines.size ? new SharedMicrophone(lines, open) : undefined;
    }

    at(index: number): MicrophoneLine | undefined {
        return this.lines.get(index);
    }

    /** The owner spoke neither a line of another voice nor, while his voice is unknown, any line. */
    excludesOwner(index: number): boolean {
        const voice = this.at(index)?.voice;
        return voice === "other" || voice === "unknown";
    }
}

function lineOf(
    { single, clear, named }: { single?: string; clear?: string; named?: NamedVoice },
    owned: ReadonlySet<string>
): MicrophoneLine {
    // A line that a voice speaks for the most part has no group: an answer about that voice decides only the lines it
    // speaks alone, and lends this one its name as a guess.
    const group = single ? { group: single } : {};
    if (clear && owned.has(clear)) {
        return { voice: "owner", group: clear };
    }

    if (named) {
        return { voice: "other", ...group, named };
    }

    if (!owned.size) {
        return { voice: "unknown", ...group };
    }

    return clear ? { voice: "other", ...group } : { voice: "unclear" };
}

/**
 * Whom the decisions of a person give each voice of the microphone, and how sure that makes the rest of the voice's
 * lines. A line named by ear counts before an answer.
 */
function answeredVoices(input: {
    record: MeetingRecord;
    heard: readonly Hearing[];
    transcript: readonly LineEvidence[];
    same: ReturnType<typeof samePerson>;
}): Map<string, NamedVoice> {
    const source = new Map(input.transcript.map((line) => [line.index, line]));
    const decided = input.record.items.flatMap((item) => {
        const vote = voteOf(item);
        return vote && item.kind === "speaker-range" ? [{ item, vote }] : [];
    });
    const votes = new Map<string, Vote[]>();
    const byEar = new Map<string, string[]>();
    for (const row of input.heard) {
        if (row.earNamed && row.main) {
            byEar.set(row.main.group, [...(byEar.get(row.main.group) ?? []), row.earNamed]);
        }

        const line = source.get(row.index);
        if (!row.group || !line) {
            continue;
        }

        for (const { item, vote } of decided) {
            const address = item.evidence?.transcriptLine;
            if (
                item.label === line.label &&
                item.fromSec <= line.startSec &&
                item.toSec >= line.startSec &&
                (item.fromSec !== item.toSec || typeof address !== "number" || address === line.index)
            ) {
                votes.set(row.group, [...(votes.get(row.group) ?? []), vote]);
            }
        }
    }

    const sure = (person: string, people: readonly string[]) => ({
        person,
        confidence: answeredShare(people.filter((other) => input.same(other, person)).length, people.length),
    });
    return new Map([
        ...[...votes].flatMap(([group, own]) => {
            const person = majority(own, input.same);
            return person
                ? [
                      [
                          group,
                          sure(
                              person,
                              own.map((vote) => vote.person)
                          ),
                      ] as const,
                  ]
                : [];
        }),
        ...[...byEar].map(([group, people]) => [group, sure(people.at(-1)!, people)] as const),
    ]);
}

/** The owner's voices: what a person said, else the voice nearest to the saved samples, else the last one left. */
function ownersVoices(
    voices: readonly MicrophoneGroup[],
    answers: ReadonlyMap<string, NamedVoice>,
    isOwner: (person: string) => boolean
): ReadonlySet<string> {
    const answered = voices.filter(({ group }) => answers.has(group));
    const said = answered.filter(({ group }) => isOwner(answers.get(group)!.person));
    if (said.length) {
        return new Set(said.map(({ group }) => group));
    }

    const left = voices.filter(({ group }) => !answers.has(group));
    const [nearest] = left.toSorted((a, b) => (b.owner ?? -1) - (a.owner ?? -1));
    if (nearest?.owner !== undefined && nearest.owner >= groupAnchors.loneFloor) {
        return new Set([nearest.group]);
    }

    return new Set(answered.length && left.length === 1 && nearest?.owner === undefined ? [nearest!.group] : []);
}
