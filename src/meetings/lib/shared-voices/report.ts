import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { resolveUnknownVoices } from "../engine/learning/guess-sources";
import { type AfterOptions, queueOwedVoices } from "../engine-jobs/request";
import { VoiceRounds } from "../engine-jobs/voice-round";
import type { QuestionItem } from "../questions";
import { type VoicePlace, VoicesApart } from "./apart";
import { sharedVoiceOf, waitsElsewhere } from "./evidence";
import { type MeetingVoice, voicePlace } from "./read";
import { LEAST_ID_LENGTH, type UnknownVoices } from "./report-schema";
import { openVoices, rerunsIn, settleSharedVoices, sharedGroups } from "./settle";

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

function voiceById<T extends VoicePlace>(voices: readonly T[], id: string): T {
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
export async function tellApart(
    options: {
        store: MeetingStore;
        config: MeetingsConfig;
        voice: string;
        from?: readonly string[];
        undo?: boolean;
    } & Pick<AfterOptions, "jobs" | "rounds">
): Promise<{ voice: string; from: string[]; changed: number }> {
    const { store, config, undo = false } = options;
    const told = new VoicesApart(store.root);
    const { voice, others } = undo ? await statementsOf(store, told, options) : await joinedWith(store, options);
    if (others.length === 0) {
        throw new Error(
            undo
                ? `Nobody told the voice ${shortId(voice)} apart from another one.`
                : `The voice ${shortId(voice)} is joined with no voice of another meeting.`
        );
    }

    const changed = await told.set(voice, others, !undo);
    // The settlement leaves a voice alone that holds the answer of another meeting, so only a run of its own meeting
    // can take that name away. It is written down before a record is, as after the answer to a question.
    const rerun = rerunsIn(store, config);
    const again = new Set(
        [voice, ...others].flatMap(({ meeting, question }) =>
            question && sharedVoiceOf(question)?.askedIn?.answer !== undefined && rerun(meeting) ? [meeting] : []
        )
    );
    const rounds = options.rounds ?? new VoiceRounds();
    await rounds.owe([...again]);
    await settleSharedVoices({ store, config });

    if (again.size > 0) {
        const own = undo
            ? "A person joined a voice of this meeting with one of another meeting again."
            : "A person said that a voice of this meeting is not the one of another meeting.";
        await queueOwedVoices({
            store,
            rounds,
            // Also takes up what an earlier answer still owes.
            reasonOf: (meeting) =>
                again.has(meeting) ? own : "The question about a voice of this meeting was answered in another one.",
            after: { ...(options.jobs ? { jobs: options.jobs } : {}), config: { read: async () => config } },
        });
    }
    return { voice: shortId(voice), from: others.map(shortId), changed };
}

type Named = VoicePlace & { readonly question?: QuestionItem };

/**
 * The voices that the open ones are linked with and that are not open themselves: an answered voice has no open line
 * left, and its name is still in the other meetings.
 */
function linkedVoices(store: MeetingStore, open: readonly MeetingVoice[]): Named[] {
    const found = new Map<string, Named | undefined>();
    for (const { question } of open) {
        for (const { meeting, voice } of (question && sharedVoiceOf(question)?.voices) ?? []) {
            const key = `${meeting}/${voice}`;
            if (found.has(key) || open.some((one) => one.meeting === meeting && one.voice === voice)) {
                continue;
            }

            const record = store.read(meeting);
            found.set(key, record && voicePlace(record, voice));
        }
    }

    return [...found.values()].flatMap((place) => place ?? []);
}

/** The voice and the voices of other meetings that it is joined with now. */
async function joinedWith(store: MeetingStore, options: { voice: string; from?: readonly string[] }) {
    const open = await openVoices({ store, answered: true });
    const voices: Named[] = [...open, ...linkedVoices(store, open)];
    const voice = voiceById(voices, options.voice);
    const joined: readonly Named[] =
        sharedGroups(store, open).find((group) => group.some((one) => one === voice)) ?? [];
    // Only the question of an open voice is kept up to date, so only its links say who is linked now.
    const links = (one: Named, other: Named) =>
        open.some((item) => item === one) &&
        one.question !== undefined &&
        sharedVoiceOf(one.question)?.voices.some((member) => member.voice === other.voice) === true;
    const from = options.from?.length
        ? options.from.map((id) => voiceById(voices, id))
        : voices.filter((other) => joined.includes(other) || links(voice, other) || links(other, voice));
    return { voice, others: from.filter((other) => other !== voice) };
}

/**
 * The voices of a statement that is taken back. The printed command has to work after a later run named one of them, so
 * the known voices and the saved statements answer for an id too.
 */
async function statementsOf(
    store: MeetingStore,
    told: VoicesApart,
    options: { voice: string; from?: readonly string[] }
) {
    const current = await openVoices({ store, answered: true, known: true });
    const gone = new Map(
        told
            .places()
            .filter((place) => !current.some((one) => one.meeting === place.meeting && one.voice === place.voice))
            .map((place) => [`${place.meeting}/${place.voice}`, place])
    );
    const voices: Array<VoicePlace & { question?: QuestionItem }> = [...current, ...gone.values()];
    const voice = voiceById(voices, options.voice);
    const apart = told.check();
    const from = options.from?.length
        ? options.from.map((id) => voiceById(voices, id))
        : voices.filter((other) => apart(voice, other));
    return { voice, others: from.filter((other) => other !== voice) };
}
