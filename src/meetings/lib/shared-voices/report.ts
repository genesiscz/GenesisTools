import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { resolveUnknownVoices } from "../engine/learning/guess-sources";
import { VoicesApart } from "./apart";
import { sharedVoiceOf, waitsElsewhere } from "./evidence";
import type { MeetingVoice } from "./read";
import { LEAST_ID_LENGTH, type UnknownVoices } from "./report-schema";
import { openVoices, settleSharedVoices, sharedGroups } from "./settle";

/** A voice id is a digest. These many characters are enough to name one voice of a store. */
const ID_LENGTH = 12;
const shortId = ({ voice }: Pick<MeetingVoice, "voice">) => voice.slice(0, ID_LENGTH);

/** The unknown people of several meetings and where each one speaks, whoever speaks in the most meetings first. */
export async function unknownVoices(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    meeting?: string;
}): Promise<UnknownVoices> {
    const { store, config, meeting } = options;
    const voices = await openVoices({ store, answered: true });
    const groups = sharedGroups(store, voices);
    const people = groups.map((group) => ({
        seat: group[0]!.seat,
        meetings: new Set(group.map((voice) => voice.meeting)).size,
        seconds: Math.round(group.reduce((sum, { seconds }) => sum + seconds, 0)),
        voices: group
            .toSorted((a, b) => b.seconds - a.seconds)
            .map((voice) => {
                const { question, person, finding } = voice;
                const record = store.read(voice.meeting);
                return {
                    id: shortId(voice),
                    meeting: voice.meeting,
                    title: record?.title ?? voice.meeting,
                    ...(record?.project ? { project: record.project } : {}),
                    shownAs: person ?? finding.shownAs ?? "nobody",
                    seconds: Math.round(voice.seconds),
                    lines: voice.lines,
                    atSec: voice.atSec,
                    ...(question ? { question: question.id } : {}),
                    state:
                        question?.status === "suggested"
                            ? ("asks" as const)
                            : question && waitsElsewhere(question)
                              ? ("waits" as const)
                              : ("none" as const),
                };
            }),
    }));
    return {
        setting: resolveUnknownVoices(config).value,
        people: people
            .filter((one) => meeting === undefined || one.voices.some((voice) => voice.meeting === meeting))
            .sort((a, b) => b.meetings - a.meetings || b.seconds - a.seconds),
        alone: voices.length - groups.flat().length,
    };
}

function voiceById(voices: readonly MeetingVoice[], id: string): MeetingVoice {
    const found = id.length < LEAST_ID_LENGTH ? [] : voices.filter(({ voice }) => voice.startsWith(id));
    if (found.length !== 1) {
        throw new Error(
            id.length < LEAST_ID_LENGTH
                ? `Give at least ${LEAST_ID_LENGTH} characters of the voice's id.`
                : `${found.length === 0 ? "No unknown voice has" : `${found.length} unknown voices have`} the id ${id}.`
        );
    }

    return found[0]!;
}

/**
 * A person says that a voice is not the one of the other meetings, or takes that back. Without `from` it is told apart
 * from everybody it was joined with. The questions follow at once: a voice that stands alone asks for itself again.
 */
export async function tellApart(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    voice: string;
    from?: readonly string[];
    undo?: boolean;
}): Promise<{ voice: string; from: string[]; changed: number }> {
    const { store, config, undo = false } = options;
    const voices = await openVoices({ store, answered: true });
    const voice = voiceById(voices, options.voice);
    const told = new VoicesApart(store.root);
    const linked = voice.question && sharedVoiceOf(voice.question)?.voices;
    const joined = sharedGroups(store, voices).find((group) => group.includes(voice)) ?? [];
    const from = options.from?.length
        ? options.from.map((id) => voiceById(voices, id))
        : undo
          ? voices.filter((other) => told.check()(voice, other))
          : voices.filter((other) => joined.includes(other) || linked?.some((one) => one.voice === other.voice));
    const others = from.filter((other) => other !== voice);
    if (others.length === 0) {
        throw new Error(
            undo
                ? `Nobody told the voice ${shortId(voice)} apart from another one.`
                : `The voice ${shortId(voice)} is joined with no voice of another meeting.`
        );
    }

    const changed = await told.set(voice, others, !undo);
    await settleSharedVoices({ store, config });
    return { voice: shortId(voice), from: others.map(shortId), changed };
}
