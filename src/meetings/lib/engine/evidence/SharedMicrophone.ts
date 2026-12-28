import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { seatSpan } from "@genesiscz/utils/meetings/seats";
import {
    meetingVoiceOwner,
    predictionPrints,
    type VoiceLibrarySnapshot,
} from "@genesiscz/utils/meetings/voice-library";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { answeredVoices, rangeHolds, refusedFor } from "../identity/AnsweredVoices";
import { answeredShare, groupAnchors } from "../identity/GroupAnchors";
import { dotOf, type GroupName, poolVoice, unitOf } from "../identity/GroupNaming";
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
 * that such a voice speaks for the most part (then without `group`). `unclear`: no one clear voice, or a voice that may be
 * the owner on another microphone (then with `group`), so the owner is a guess. `unknown`: nothing says yet which of the voices is the owner.
 */
export interface MicrophoneLine extends Readonly<z.infer<typeof microphoneLine>> {
    /** Whom a person's answer about the voice of the line names, as a guess. Only on an `other` line. */
    readonly named?: NamedVoice;
}

export interface NamedVoice {
    readonly person: string;
    readonly confidence: number;
}

/** What the sound says of one whole voice at the microphone. */
export interface MicrophoneVoice {
    readonly voice: "owner" | "other" | "unknown";
    /** Who it is and why: the owner, or the person an answer gives. */
    readonly name?: Pick<GroupName, "confidence" | "basis"> & { readonly person: string };
}

/** A voice that a person must name, with the lines it speaks alone. */
export interface UnnamedVoice {
    readonly group: string;
    readonly seconds: number;
    readonly ownerKnown: boolean;
    /** The voice can be the owner's own, on another microphone. */
    readonly maybeOwner?: true;
    readonly lines: readonly Hearing[];
}

/** The owner on a microphone line that carries no clear voice, when several people use the microphone. */
export const UNCLEAR_VOICE_MAX = 0.5;
/**
 * The owner's own voice at the owner's microphone. On the owner's recordings 76 of 77 ear-named lines that this rule
 * leaves to the owner were the owner's (ADR 0090).
 */
export const OWNER_VOICE_CONFIDENCE = 0.95;
/** Under this much speech a group is a few words, whatever the time between them (`supportForRecord` asks the same). */
export const LASTING_SECONDS = 30;
/**
 * A voice is another person's when the owner's own voice is on the same recording, this near to the saved samples, and
 * the voice is so much farther from them. Of the voices that people judged, every one of 0.47 and more was another person's
 * or held two people, and the owner's second voice (another microphone) was at 0.35 at most (ADR 0090, 2026-12-23).
 * From `doubt` on, half of the judged voices were the owner's second voice and half another person's, so such a
 * voice is nobody's until somebody says so.
 */
const STRANGER = { own: 0.7, gap: 0.4, doubt: 0.2 } as const;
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
        // What this rule says is a guess, so a sample that may only support a guess counts too.
        view &&
        predictionPrints({ scope: "all", owners: [meetingVoiceOwner(input.record, selfName)], view, tier: "guess" });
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

interface MicrophoneInput {
    record: MeetingRecord;
    hearings: readonly Hearing[];
    /** Lines put on the microphone for a guess only (`RecordingReport.energyHearings`). They say nothing of a voice. */
    energyHearings?: readonly Hearing[];
    groups: readonly MicrophoneGroup[];
    transcript: readonly LineEvidence[];
    selfName: string;
    merges?: readonly PeopleMerge[];
}

/**
 * What the sound says of each voice of the microphone while no seat says who sits there. One voice alone is the owner,
 * as the channel says; of several, `SharedMicrophone` decides. Undefined with seats: they name the people there.
 */
export function microphoneVoices(input: MicrophoneInput): ReadonlyMap<string, MicrophoneVoice> | undefined {
    if (seated(input.record)) {
        return undefined;
    }

    const shared = SharedMicrophone.of(input);
    const alone: MicrophoneVoice = {
        voice: "owner",
        name: { person: input.selfName, confidence: OWNER_VOICE_CONFIDENCE, basis: "channel" },
    };
    return new Map(input.groups.map(({ group }) => [group, shared?.voices.get(group) ?? alone]));
}

function seated({ seats }: MeetingRecord): boolean {
    return Boolean(seats?.room.length || seats?.microphones?.length);
}

const atMicrophone = (row: Hearing) => row.side === "mic" && row.kind !== "echo";

/** The microphone lines that one voice speaks alone, by voice. */
function linesAlone(hearings: readonly Hearing[]): Map<string, Hearing[]> {
    return Map.groupBy(
        hearings.filter((row) => atMicrophone(row) && row.group),
        (row) => row.group!
    );
}

/**
 * The voices beside the owner's own one, by the distance to the owner's samples: somebody else's, or `doubtful`. Such a
 * voice counts with few lines too: three people who said seven to ten lines each had the owner's name at 95 %.
 */
function voicesBesideOwner(
    groups: readonly MicrophoneGroup[],
    alone: ReadonlyMap<string, readonly Hearing[]>
): { owner: ReadonlySet<string>; strangers: ReadonlySet<string>; doubtful: ReadonlySet<string> } {
    const found = { owner: new Set<string>(), strangers: new Set<string>(), doubtful: new Set<string>() };
    const long = groups.filter(
        ({ group, seconds, owner }) => seconds >= LASTING_SECONDS && owner !== undefined && alone.has(group)
    );
    for (const voices of Map.groupBy(long, (row) => row.recording).values()) {
        const [own, ...rest] = voices.toSorted((a, b) => b.owner! - a.owner!);
        if (own!.owner! < STRANGER.own) {
            continue;
        }

        for (const { group, owner } of rest) {
            const gap = own!.owner! - owner!;
            if (gap >= STRANGER.doubt) {
                found.owner.add(own!.group);
                (gap >= STRANGER.gap ? found.strangers : found.doubtful).add(group);
            }
        }
    }

    return found;
}

/** What a run tells about `ownerIsNotAlone`. */
export const OWNER_NOT_ALONE =
    "The seats say that you were alone at your microphone, but another person speaks there too. This run did not use the seats of the room.";

/**
 * The seats put the owner at the microphone alone, and the sound hears somebody else there beside them. Then the seats
 * say nothing of who spoke: the run reads the meeting as one whose room nobody described, so no line of that voice
 * keeps the owner's name and one question asks who it is.
 */
export function ownerIsNotAlone(input: {
    record: Pick<MeetingRecord, "seats">;
    hearings: readonly Hearing[];
    groups: readonly MicrophoneGroup[];
    selfName: string;
    merges?: readonly PeopleMerge[];
}): boolean {
    const { seats } = input.record;
    const same = samePerson(input.merges ?? []);
    const people = [
        ...(seats?.room ?? []).map((row) => seatSpan(row).name),
        ...(seats?.microphones ?? []).flatMap((group) => group.people),
    ];
    return (
        people.length > 0 &&
        people.every((name) => same(name, input.selfName)) &&
        voicesBesideOwner(input.groups, linesAlone(input.hearings)).strangers.size > 0
    );
}

/**
 * Several people at one microphone that no seat describes. The channel says only that a line came from the
 * microphone, so without this rule every such line is the owner.
 */
export class SharedMicrophone {
    private constructor(
        private readonly lines: ReadonlyMap<number, MicrophoneLine>,
        readonly voices: ReadonlyMap<string, MicrophoneVoice>,
        /** The voices nobody named, the one with the most speech first. */
        readonly unnamed: readonly UnnamedVoice[]
    ) {}

    /**
     * Undefined when the seats say who is at the microphone, or when one voice at most lasts on it and nothing that a
     * person said speaks against the owner (`doubtOfLone`).
     */
    static of(input: MicrophoneInput): SharedMicrophone | undefined {
        const { groups, selfName } = input;
        if (seated(input.record)) {
            return undefined;
        }

        const heard = input.hearings.filter(atMicrophone);
        const alone = linesAlone(input.hearings);
        const beside = voicesBesideOwner(groups, alone);
        const persists = ({ group, seconds }: MicrophoneGroup) =>
            seconds >= LASTING_SECONDS && persistent(alone.get(group) ?? []);
        const lasting = groups.filter(
            (row) =>
                beside.owner.has(row.group) ||
                beside.strangers.has(row.group) ||
                beside.doubtful.has(row.group) ||
                persists(row)
        );
        const same = samePerson(input.merges ?? []);
        const isOwner = (person: string) => same(person, selfName);
        const answers = namedVoices({ ...input, heard, same });
        const said = answeredVoices({
            items: input.record.items,
            hearings: heard,
            transcript: input.transcript,
            groups: groups.map((row) => row.group),
            same,
        });
        const about = new Set<string>();
        for (const [group, { person, confidence, whole }] of said) {
            if (whole && person !== undefined) {
                answers.set(group, { person, confidence });
                about.add(group);
            }
        }

        const refused = refusedFor(said, same);
        // A line that was confirmed earlier keeps its name, and no longer speaks for a voice that refused it since.
        for (const [group, { person }] of answers) {
            if (refused(group, person)) {
                answers.delete(group);
            }
        }

        const notOwner = new Set(groups.flatMap(({ group }) => (refused(group, selfName) ? [group] : [])));
        const lines = new Map<number, MicrophoneLine>();
        const all = new Map<string, MicrophoneVoice>();
        const open: UnnamedVoice[] = [];
        for (const [recording, voices] of Map.groupBy(lasting, (row) => row.recording)) {
            const own = groups.filter((row) => row.recording === recording);
            // A person's answer makes a voice the owner's however short it is. Only a voice that nobody named must last.
            const owners = own.flatMap(({ group }) => {
                const answer = answers.get(group);
                return answer && isOwner(answer.person) ? [group] : [];
            });
            const lone = voices.length === 1 ? voices[0]! : undefined;
            const doubt = lone && doubtOfLone(lone, { answers, about, notOwner, said: owners });
            if (lone && !doubt) {
                continue;
            }

            // Beside one lasting voice of somebody else, a short voice can be all that the owner said.
            const candidates = (lone ? own : voices).filter(({ group }) => !notOwner.has(group));
            const owned = new Set([...ownersVoices(candidates, answers, owners), ...owners]);
            const here = new Set(own.map((row) => row.group));
            // A voice with many lines of its own is another person's, however it sounds beside the owner's.
            const doubtful = new Set(
                own.flatMap((row) =>
                    (doubt === "unclear" && row === lone) ||
                    (beside.doubtful.has(row.group) && !answers.has(row.group) && !persists(row))
                        ? [row.group]
                        : []
                )
            );
            for (const row of own) {
                all.set(
                    row.group,
                    doubtful.has(row.group)
                        ? { voice: "unknown" }
                        : wholeVoice(row, owned, answers.get(row.group), selfName)
                );
            }

            const verdict = (row: Hearing, single: string | undefined): MicrophoneLine | undefined => {
                const clear = single ?? (row.main && lendsItsName(row.main) ? row.main.group : undefined);
                const group = clear ?? row.main?.group;
                if (group !== undefined && !here.has(group)) {
                    return undefined;
                }

                const answer = clear ? answers.get(clear) : undefined;
                const named =
                    answer && !isOwner(answer.person)
                        ? {
                              person: answer.person,
                              confidence: row.main
                                  ? mainVoiceConfidence(answer.confidence, { ...row.main, channel: row.channel })
                                  : answer.confidence,
                          }
                        : undefined;
                return clear !== undefined && doubtful.has(clear)
                    ? { voice: "unclear", ...(single ? { group: single } : {}) }
                    : lineOf({ single, clear, named }, owned);
            };
            for (const row of heard) {
                const line = verdict(row, row.group);
                if (line) {
                    lines.set(row.index, line);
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

            // Where the microphone is chosen for a guess only, another voice takes the owner's name away and may lend its own.
            // The owner's voice does not make him more certain there: the line stays as unclear as it was.
            for (const row of input.energyHearings ?? []) {
                const line = row.side === "mic" && row.kind !== "echo" ? verdict(row, undefined) : undefined;
                if (line?.voice === "other") {
                    lines.set(row.index, line);
                }
            }

            for (const { group, seconds } of voices) {
                // A voice that speaks no line alone has no clip to play, so nobody can be asked about it.
                const own = alone.get(group);
                if (own && !owned.has(group) && !answers.has(group)) {
                    open.push({
                        group,
                        seconds,
                        ownerKnown: owned.size > 0,
                        ...(doubtful.has(group) ? { maybeOwner: true } : {}),
                        lines: own,
                    });
                }
            }
        }

        open.sort((a, b) => b.seconds - a.seconds || a.group.localeCompare(b.group));
        return lines.size ? new SharedMicrophone(lines, all, open) : undefined;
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

/**
 * The one voice that lasts at a microphone is the owner's, as the channel says, until a person says something else: they
 * named it (`other`), or they gave another voice there to the owner (`unclear`). It keeps the owner when his samples match
 * it: one line of another voice can be in it. A person's name for one line stands against a weak match, and their answer
 * about the voice itself (`about`, `notOwner`) against every match.
 */
function doubtOfLone(
    { group, owner = -1 }: MicrophoneGroup,
    options: {
        answers: ReadonlyMap<string, NamedVoice>;
        about: ReadonlySet<string>;
        notOwner: ReadonlySet<string>;
        said: readonly string[];
    }
): "other" | "unclear" | undefined {
    const { answers, about, notOwner, said } = options;
    if (said.includes(group)) {
        return undefined;
    }

    if (about.has(group) || notOwner.has(group)) {
        return "other";
    }

    if (answers.has(group)) {
        return owner < STRANGER.own ? "other" : undefined;
    }

    return said.length > 0 && owner < groupAnchors.loneFloor ? "unclear" : undefined;
}

function wholeVoice(
    { group, owner }: MicrophoneGroup,
    owned: ReadonlySet<string>,
    answer: NamedVoice | undefined,
    selfName: string
): MicrophoneVoice {
    if (answer) {
        return { voice: owned.has(group) ? "owner" : "other", name: { ...answer, basis: "answered" } };
    }

    if (!owned.has(group)) {
        return { voice: owned.size ? "other" : "unknown" };
    }

    // Without a match with the saved samples this voice is only the last one left at the owner's microphone.
    const matched = owner !== undefined && owner >= groupAnchors.loneFloor;
    return {
        voice: "owner",
        name: {
            person: selfName,
            confidence: OWNER_VOICE_CONFIDENCE,
            ...(matched ? {} : { basis: "channel" }),
        },
    };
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
function namedVoices(input: {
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
            if (rangeHolds(item, line)) {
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
                              // One act on twenty lines is one answer, as `majority` counts it.
                              [...new Map(own.map((vote) => [`${vote.act}\n${vote.person}`, vote.person])).values()]
                          ),
                      ] as const,
                  ]
                : [];
        }),
        ...[...byEar].map(([group, people]) => [group, sure(people.at(-1)!, people)] as const),
    ]);
}

/**
 * The owner's voices that last: what a person said (`said`, short voices too), else the voice nearest to the saved
 * samples, else the last one left. A short piece that somebody gave to the owner may be cut from the nearest voice, so
 * that one stays. The last one left has only the elimination, and it ends once the owner has a voice.
 */
function ownersVoices(
    voices: readonly MicrophoneGroup[],
    answers: ReadonlyMap<string, NamedVoice>,
    said: readonly string[]
): ReadonlySet<string> {
    const lasting = voices.filter(({ group }) => said.includes(group));
    if (lasting.length) {
        return new Set(lasting.map(({ group }) => group));
    }

    const answered = voices.filter(({ group }) => answers.has(group));
    const left = voices.filter(({ group }) => !answers.has(group));
    const [nearest] = left.toSorted((a, b) => (b.owner ?? -1) - (a.owner ?? -1));
    if (nearest?.owner !== undefined && nearest.owner >= groupAnchors.loneFloor) {
        return new Set([nearest.group]);
    }

    const eliminates = said.length === 0 && answered.length > 0 && left.length === 1 && nearest?.owner === undefined;
    return new Set(eliminates ? [nearest!.group] : []);
}
