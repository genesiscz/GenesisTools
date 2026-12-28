import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { IntervalIndex } from "@genesiscz/utils/array";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { sha256Json } from "@genesiscz/utils/hash";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore, type VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import { isRosterControl, joinsTwoPeople, nameKey, samePerson } from "@genesiscz/utils/meetings/people";
import { type KnownPerson, type PeopleDirectory, PeopleError } from "@genesiscz/utils/meetings/people-directory";
import type { DecisionActor, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import {
    joinAliases,
    joinedAway,
    meetingAddress,
    toJoinedSec,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { roomSeatNames, seatIntervalsFor } from "@genesiscz/utils/meetings/seats";
import type { VoiceProgress } from "@genesiscz/utils/meetings/voice";
import {
    type ConfirmedSampleInput,
    changeVoiceLearning,
    correctVoiceSample,
    groupedOwners,
    inScope,
    meetingVoiceOwner,
    oneSamplePerLine,
    ownerKey,
    predictionScope,
    previewVoiceCorrection,
    readVoiceLibrary,
    refused,
    type SampleId,
    sameLine,
    sourceForVoicePrint,
    type VoiceCorrection,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
    type VoiceSample,
    type VoiceScope,
    voiceLineKeys,
    voicesIn,
} from "@genesiscz/utils/meetings/voice-library";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { ItemChange, JournalEntry } from "./decision-actions";
import { judgeSamples } from "./engine/learning/doubtful-samples";
import { voiceGuessSource } from "./engine/learning/guess-sources";
import { heardSamples } from "./engine/learning/heard-samples";
import { samePerson as sameVoiceName } from "./engine/learning/heard-voice";
import { answerLineHasSeveralVoices, otherLineCheck, RecordingProfiles } from "./engine/learning/RecordingProfiles";
import { samePersonOwner } from "./engine/learning/voice-owners";
import { resolveMode } from "./engine/modes/resolve";
import { noteVoiceChange, VoiceRounds } from "./engine-jobs/voice-round";
import { meetingsNoting, undoNoted, withSavedRecords, writeNoted } from "./journaled-changes";
import { GUESS_LOST_NOTE, guessesOnSamples, openGuess } from "./lost-guesses";
import { OpenedMeeting } from "./opened-meeting";
import { owedFollows, oweFollow, paidFollow } from "./owed-follows";
import {
    type MeetingSound,
    measureSoundClock,
    meetingSound,
    readSoundInputs,
    type Seat,
    type SoundSlice,
} from "./sound";
import { clockOfSample, readSoundClock } from "./sound-clock";
import type { LinkedSource } from "./sources";
import { proposeSpeakerLabels } from "./speaker-labels";
import type { LineLabel } from "./speaker-labels/types";
import { embedSeatLines, voiceProgressForMeeting, voiceSignalForMeeting } from "./speaker-labels/voice";
import { runSuggest } from "./suggest-run";
import { correctTranscript } from "./transcript-corrections";
import {
    confirmsOnSamples,
    type LostSample,
    lostSamples,
    lostSoFar,
    reopenConfirm,
    SAMPLE_LOST_NOTE,
} from "./voice-confirms";
import { learntVoices } from "./voice-quality";
import { VOICE_PASS_HISTORY, voiceReadiness } from "./voice-readiness";
import type { VoicePrintChange } from "./voice-samples";

const { log } = logger.scoped("meetings-voices");

export interface VoicesAccess {
    store: MeetingStore;
    linkedSource?: (record: MeetingRecord) => LinkedSource | undefined;
    config?: () => Promise<MeetingsConfig>;
}

export interface VoiceSampleRow extends Omit<VoiceSample, "embedding" | "sourceSha" | "transferred"> {
    sample: number;
    /** The journal entry (`token`) and the item or assignment (`item`) its active learn receipt names, when it has one. */
    decision?: { token: string; item: string };
    words: string;
    title?: string;
    transferred: boolean;
    /** The other person this sample sounds like (`judgeSamples`): it supports no name until a person corrects it. */
    soundsLike?: string;
    /** Its answer was about other lines (`otherLineCheck`): it supports no name. */
    otherLine?: true;
    /** A person heard several voices on its line (`answerLineHasSeveralVoices`): it supports no name. */
    severalVoices?: true;
    /** How many heard samples it was compared with: those of `soundsLike`, else those of its own person, who it is near. */
    nearHeard?: number;
    /** A person played it and named its owner (`heardSamples`): neither mark above applies. */
    heard?: true;
    available: boolean;
}
export interface VoicePersonRow {
    project: string;
    projects: string[];
    person: string;
    owner: VoiceOwner;
    meetings: string[];
    samples: VoiceSampleRow[];
}
type Browse = { project?: string; scope?: VoiceScope; person?: string };

function explicitScope(options: Browse): VoiceScope {
    if (
        options.project !== undefined &&
        options.scope &&
        (options.scope.kind !== "project" || options.scope.project !== options.project)
    ) {
        throw new Error("Conflicting voice scopes.");
    }
    return (
        options.scope ??
        (options.project !== undefined ? { kind: "project", project: options.project } : { kind: "all" })
    );
}

function openedOf(access: VoicesAccess, record: MeetingRecord): OpenedMeeting {
    return OpenedMeeting.of(access.store, record, access.linkedSource?.(record));
}

/**
 * The record a meeting id names now, and the milliseconds the seconds saved with that id move by: a later recording's
 * old id that a join absorbed names the joined record (`meetingAddress`, the one resolver for saved ids).
 */
function addressOf(access: VoicesAccess, meeting: string): { record: MeetingRecord; offsetMs: number } {
    const address = meetingAddress(access.store, meeting);

    if (!address) {
        throw new Error(`No meeting "${meeting}".`);
    }

    return address;
}

function recordOf(access: VoicesAccess, meeting: string): MeetingRecord {
    return addressOf(access, meeting).record;
}

/** A sample's interval on the clock of the record that holds its meeting now. */
function onRecordClock<T extends { fromSec: number; toSec: number }>(sample: T, offsetMs: number): T {
    return offsetMs === 0
        ? sample
        : { ...sample, fromSec: toJoinedSec(sample.fromSec, offsetMs), toSec: toJoinedSec(sample.toSec, offsetMs) };
}

/** A meeting scope also takes the samples saved under the old ids of the recordings a join absorbed into it. */
function withJoinAliases(access: VoicesAccess, scope: VoiceScope): VoiceScope {
    if (scope.kind !== "meeting") {
        return scope;
    }

    const record = meetingAddress(access.store, scope.meeting)?.record;
    const aliases = record ? [...joinAliases(record).keys()] : [];
    return aliases.length > 0 ? { ...scope, meeting: record!.id, aliases } : scope;
}

/** The sound of a meeting as it lay when the sample was cut: our tracks can have moved since then. */
async function soundOfSample(opened: OpenedMeeting, sample: SampleId): Promise<MeetingSound> {
    const clock = readSoundClock(opened.store.folder(opened.record.id));
    const cut = clockOfSample(clock, sample);
    return cut === clock ? opened.sound() : meetingSound({ ...(await opened.soundInputs()), clock: cut });
}

/** Clock measurement belongs to an explicit writer; a preview keeps it in memory. */
export async function voiceReadMeeting(opened: OpenedMeeting): Promise<OpenedMeeting> {
    const inputs = await readSoundInputs(opened);
    let sound = meetingSound(inputs);

    if (!inputs.clock && inputs.tracks === "best" && sound.tracks.some((track) => track.clock === "stamp")) {
        const measured = await measureSoundClock(inputs);

        if (measured) {
            sound = meetingSound({ ...inputs, clock: measured.clock });
        }
    }

    // The base labeler measures and saves a stamp it sees. Its slice still refuses an unmeasured recorder track.
    const readOnly: MeetingSound = {
        tracks: sound.tracks.filter((track) => track.clock !== "stamp"),
        slice: sound.slice,
    };
    opened.sound = async () => readOnly;
    return opened;
}

/** The text spoken during an interval, from a time index built once per transcript. */
interface SpokenIndex {
    wordsBetween(fromSec: number, toSec: number): string;
}

function spokenIndex(transcript: ConstructorParameters<typeof TranscriptLines>[0]): SpokenIndex {
    const lines = new TranscriptLines(transcript);
    const index = new IntervalIndex<{ text: string; at: number }>();
    for (const [at, entry] of lines.entries.entries()) {
        const span = lines.span(at);
        if (span) {
            index.add(span.fromSec, span.toSec, { text: entry.text, at });
        }
    }

    return {
        wordsBetween: (fromSec, toSec) =>
            index
                .overlapping(fromSec, toSec)
                .sort((a, b) => a.at - b.at)
                .map((line) => line.text)
                .join(" "),
    };
}

/**
 * The corrected line for a source line: its source index first, then its unique id, and its start time only when
 * that time names a single corrected line.
 */
function correctedLineOf<T extends { sourceIndex?: number; id?: string; startSec?: number }>(
    entries: readonly T[]
): (index: number, entry: { id?: string; startSec?: number }) => T | undefined {
    const bySource = new Map<number, T>();
    const byId = new Map<string, T>();
    const byStart = new Map<number, T | null>();
    for (const current of entries) {
        if (current.sourceIndex !== undefined && !bySource.has(current.sourceIndex)) {
            bySource.set(current.sourceIndex, current);
        }

        if (current.id !== undefined && !byId.has(current.id)) {
            byId.set(current.id, current);
        }

        if (current.startSec !== undefined) {
            byStart.set(current.startSec, byStart.has(current.startSec) ? null : current);
        }
    }

    return (index, entry) =>
        bySource.get(index) ??
        (entry.id !== undefined ? byId.get(entry.id) : undefined) ??
        (entry.startSec !== undefined ? (byStart.get(entry.startSec) ?? undefined) : undefined);
}

export async function listProjectVoices(options: VoicesAccess & Browse) {
    const scope = withJoinAliases(options, explicitScope(options));
    const view = readVoiceLibrary();
    // A project listing groups owners by the people book's merges too: a merged name is one owner, as in every scope.
    const selected = voicesIn(view, scope).filter(
        (row) =>
            !options.person ||
            sameName(row.owner.name, options.person) ||
            row.samples.some((s) => sameName(s.owner.name, options.person!))
    );
    const records = options.store.listBounded({
        where: (record) =>
            scope.kind === "meeting"
                ? record.id === scope.meeting
                : scope.kind !== "project" || record.project === scope.project,
    }).records;
    const listed = new Map(records.map((record) => [record.id, record]));
    // A meeting the bounded listing did not enumerate (a linked folder) is read here; an unreadable record makes its
    // samples unavailable instead of failing the whole listing.
    const readUnlisted = (meeting: string): MeetingRecord | undefined => {
        try {
            return options.store.read(meeting);
        } catch (error) {
            log.debug({ error, meeting }, "voice sample record unreadable");
            return undefined;
        }
    };
    const sources = new Map<string, { record?: MeetingRecord; away?: ReturnType<typeof joinedAway> }>();
    /** The record that holds a sample's meeting. A sample saved under a later recording's old id is in the joined one. */
    const sourceOf = (meeting: string) => {
        let source = sources.get(meeting);
        if (!source) {
            const own = listed.get(meeting) ?? readUnlisted(meeting);
            const away = own ? undefined : joinedAway(options.store, meeting);
            source = { record: own ?? away?.record, away };
            sources.set(meeting, source);
        }

        return source;
    };
    const openedMeetings = new Map<string, OpenedMeeting>();
    const spokenIn = new Map<string, Promise<SpokenIndex>>();
    const people: VoicePersonRow[] = [];
    const directory = groupedOwners(view);
    const { library } = view;
    const same = sameVoiceName(view.merges);
    const heardIn = new Map<string, ReturnType<typeof heardSamples>>();
    const heard = new Set(
        library.samples.flatMap((sample) => {
            const { record } = sourceOf(sample.meeting);
            const named = record && (heardIn.get(record.id) ?? heardSamples(options.store, record.id));
            if (!record || !named) {
                return [];
            }

            heardIn.set(record.id, named);
            const person = named.get(sample.id);
            return person !== undefined && same(person, sample.owner.name) ? [sample.id] : [];
        })
    );
    const mixed = new Set(
        library.samples.flatMap((sample) => {
            const { record } = sourceOf(sample.meeting);
            return record && !heard.has(sample.id) && answerLineHasSeveralVoices(record, sample) ? [sample.id] : [];
        })
    );
    // Read from the whole library whatever the scope, and never saved: a correction or a new sample can change it.
    const isOfOtherLine = otherLineCheck(options.store);
    const judged = judgeSamples(
        library.samples.filter((sample) => !mixed.has(sample.id) && !refused(library, sample.source, sample.owner)),
        {
            same: samePersonOwner(view),
            heard: (sample) => heard.has(sample.id),
            otherLine: (sample) => {
                const { record } = sourceOf(sample.meeting);
                return !!record && !heard.has(sample.id) && isOfOtherLine(record, sample);
            },
        }
    );
    const decisions = new Map(
        view.library.receipts.flatMap((row) =>
            row.kind === "learn" && row.active !== false
                ? [[row.id, { token: row.token, item: row.item }] as const]
                : []
        )
    );
    for (const group of selected) {
        const samples: VoiceSampleRow[] = [];
        for (const [index, { sourceSha: _sha, ...sample }] of group.samples.entries()) {
            let words = "";
            let available = false;
            const { record, away } = sourceOf(sample.meeting);
            if (away) {
                // Listed under the joined record, on its clock.
                Object.assign(sample, onRecordClock(sample, away.part.offsetMs), { meeting: away.record.id });
            }
            if (record) {
                try {
                    const opened = openedMeetings.get(record.id) ?? openedOf(options, record);
                    openedMeetings.set(record.id, opened);
                    available = !!(await soundOfSample(opened, sample.id)).slice({ ...sample, purpose: "listen" });
                    // One time index per meeting: each sample visits only the lines around its interval.
                    let spoken = spokenIn.get(record.id);
                    if (!spoken) {
                        spoken = opened.meeting().then((meeting) => spokenIndex(meeting.transcript));
                        spokenIn.set(record.id, spoken);
                    }
                    words = (await spoken).wordsBetween(sample.fromSec, sample.toSec);
                } catch (error) {
                    log.debug({ error, meeting: sample.meeting }, "voice sample source unavailable");
                }
            }
            const decision = decisions.get(sample.id);
            const { soundsLike, otherLine, nearHeard } = judged.get(sample.id) ?? {};
            samples.push({
                ...sample,
                ...(decision ? { decision } : {}),
                ...(soundsLike ? { soundsLike: soundsLike.name } : {}),
                ...(otherLine ? { otherLine } : {}),
                ...(nearHeard ? { nearHeard } : {}),
                ...(mixed.has(sample.id) ? { severalVoices: true as const } : {}),
                ...(heard.has(sample.id) ? { heard: true as const } : {}),
                sample: index + 1,
                words,
                available,
                transferred: !!sample.transferred,
                title: record?.title,
            });
        }
        people.push({
            person: group.owner.name,
            owner: group.owner,
            projects: group.projects,
            project: group.projects.length === 1 ? group.projects[0]! : "",
            samples,
            meetings: [...new Set(samples.map((s) => s.meeting))],
        });
    }
    for (const record of records) {
        const names = new Set([
            ...record.participants.map((p) => p.name),
            ...roomSeatNames(record.seats),
            ...(record.seats?.remote.map((p) => p.name) ?? []),
        ]);
        for (const name of names) {
            if (isRosterControl(name) || joinsTwoPeople(name, [...names])) {
                continue;
            }

            if (options.person && !sameName(options.person, name)) {
                continue;
            }
            const ref = meetingVoiceOwner(record, name);
            const binding = directory.select(ref) ?? directory.binding(ref);
            let row = people.find((p) => (directory.select(p.owner) ?? directory.binding(p.owner)) === binding);
            if (!row) {
                row = {
                    person: name,
                    owner: ref,
                    project: record.project ?? "",
                    projects: [],
                    meetings: [],
                    samples: [],
                };
                people.push(row);
            }
            if (record.project && !row.projects.includes(record.project)) {
                row.projects.push(record.project);
            }
            if (!row.meetings.includes(record.id)) {
                row.meetings.push(record.id);
            }
        }
    }
    const { learnt } = await voiceQuality(options, view);
    const sorted = people.sort((a, b) => a.person.localeCompare(b.person));
    return { people: sorted, learnt, conflicts: view.conflicts, mergeHints: voiceMergeHints(sorted) };
}

/**
 * Two listed owners that look like one person while no people merge joins their voice samples: their names have the
 * same words (`sameName`), or one is a single word ("Example") that only the other one has (`maybe`). Two
 * addresses are two people. Samples follow an explicit merge only, so the listing names that merge.
 */
function voiceMergeHints(people: readonly VoicePersonRow[]) {
    const ref = (owner: VoiceOwner) => owner.email ?? owner.name;
    // A hint asks somebody to look, so some of the words are enough here, also when several owners have them.
    const same = sameName;
    const words = new Map(people.map(({ owner }) => [owner, nameKey(owner.name).split(" ")]));
    const twoAddresses = (a: VoiceOwner, b: VoiceOwner) =>
        !!a.email && !!b.email && a.email.toLowerCase() !== b.email.toLowerCase();
    /** The people with this one word in their name are one person, so the word can only mean them. */
    const onlyOneHas = (word: string, own: VoiceOwner) => {
        const others = people.filter(({ owner }) => owner !== own && words.get(owner)!.includes(word));
        return others.every(({ owner: a }) =>
            others.every(({ owner: b }) => same(a.name, b.name) && !twoAddresses(a, b))
        );
    };
    const alike = (a: VoiceOwner, b: VoiceOwner): { maybe?: true } | undefined => {
        if (twoAddresses(a, b)) {
            return undefined;
        }

        if (samePerson(a, b) || same(a.name, b.name)) {
            return {};
        }

        const [short, long] = words.get(a)!.length === 1 ? [a, b] : [b, a];
        const [word, ...rest] = words.get(short)!;
        return word && !rest.length && words.get(long)!.includes(word) && onlyOneHas(word, short)
            ? { maybe: true }
            : undefined;
    };
    return people.flatMap(({ owner: a }, index) =>
        people.slice(index + 1).flatMap(({ owner: b }) => {
            const found = alike(a, b);
            return found
                ? [
                      {
                          owners: [a, b] as [VoiceOwner, VoiceOwner],
                          command: toolCommand("meetings people merge", ref(a), ref(b), "--yes"),
                          ...found,
                      },
                  ]
                : [];
        })
    );
}

export async function voiceQuality(options: VoicesAccess & Browse, view = readVoiceLibrary()) {
    const scope = withJoinAliases(options, explicitScope(options));
    const directory = groupedOwners(view);
    const selected = options.person && directory.select({ name: options.person });
    const config = await (options.config?.() ?? new MeetingsConfigStore().read());
    const library = view.library;
    // Neighbors are measured in the same browsing scope, including when just one person's rows are requested.
    const learnt = learntVoices(
        {
            model: library.model,
            conflicts: view.conflicts,
            samples: oneSamplePerLine(library.samples).filter(
                (s) => inScope(s, scope) && !refused(library, s.source, s.owner)
            ),
        },
        { ...config.global.speakerLabels.voice, directory }
    ).filter(
        (group) =>
            !options.person ||
            (selected ? directory.binding(group.owner) === selected : sameName(group.owner.name, options.person))
    );
    return { learnt };
}

export async function previewVoices(
    options: VoicesAccess & { meeting: string; onProgress?: VoiceProgress; signal?: AbortSignal }
): Promise<{
    meeting: string;
    project?: string;
    lines: Array<LineLabel & { fromSec: number; toSec: number; text: string; current: string }>;
    refused?: { reason: string; hints: string[] };
}> {
    const record = recordOf(options, options.meeting);
    const { lines, enabled } = await previewRecording(options, record, openedOf(options, record));
    const result = { meeting: record.id, ...(record.project ? { project: record.project } : {}), lines };
    if (lines.length) {
        return result;
    }
    const { ready, seats, samples, hints } = voiceReadiness(record);
    const missing = [
        ...(!seats ? ["microphone seats"] : []),
        ...(!record.project
            ? ["a project"]
            : !ready && seats
              ? ["usable samples for each occupied input"]
              : !samples
                ? ["voice samples"]
                : []),
    ];
    if (missing.length) {
        return { ...result, refused: { reason: `Voice preview needs ${missing.join(" and ")}.`, hints } };
    }
    if (!enabled) {
        return { ...result, refused: { reason: "Voice labeling is disabled in the meeting settings.", hints: [] } };
    }
    return result;
}

/** `previewVoices` of one recording: its lines with the voice label the pass proposes and the speaker shown now. */
async function previewRecording(
    options: VoicesAccess & { onProgress?: VoiceProgress; signal?: AbortSignal },
    record: MeetingRecord,
    base: OpenedMeeting
) {
    const opened = await voiceReadMeeting(base);
    if (options.onProgress) {
        voiceProgressForMeeting.set(opened, options.onProgress);
    }

    if (options.signal) {
        voiceSignalForMeeting.set(opened, options.signal);
    }

    const config = await (options.config?.() ?? opened.config());
    const meeting = await opened.meeting();
    const lines = new TranscriptLines(meeting.transcript);
    const corrected = correctTranscript({
        record,
        transcript: meeting.transcript,
        config,
        format: "json",
        withSuggested: true,
    });
    const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels, undefined, {
        voiceOnly: true,
        applyAbove: config.global.suggest.applyAbove,
    });
    const currentSpeaker = correctedLineOf(corrected.entries);
    const proposals = labels
        .filter((label) => label.labeler === "voice")
        .flatMap((label) => {
            const span = lines.span(label.index);
            const entry = meeting.transcript[label.index];
            return span && entry
                ? [
                      {
                          ...label,
                          ...span,
                          text: entry.text,
                          current: currentSpeaker(label.index, entry)?.speaker ?? entry.speaker,
                      },
                  ]
                : [];
        });
    return { lines: proposals, enabled: config.global.speakerLabels.voice.enabled };
}

/** The naming pass's lock in the meeting's folder: one pass per meeting at a time, in every process. */
const NAMING_PASS_LOCK = "naming-pass.lock";
/** How long a pass waits for the one already running on its meeting. A cold pass embeds every line of the meeting. */
const NAMING_PASS_WAIT_MS = 10 * 60_000;

/**
 * The meeting's naming pass (the speaker suggestion pass), the one place every caller runs it: the service after new
 * voice samples, `voices apply` in the CLI, the window and the REPL. It runs once per meeting at a time across
 * processes: a second call waits for the running pass, then runs on the record and samples that pass left. Inside,
 * `runSuggest` plans from one snapshot, writes only while the record is still that snapshot and plans again when it
 * is not, and a pass that changes nothing leaves the file as it was.
 */
export async function applyVoices(
    options: VoicesAccess & { meeting: string; onProgress?: VoiceProgress; signal?: AbortSignal }
): Promise<{ meeting: string; added: number; warnings: string[] }> {
    const record = recordOf(options, options.meeting);
    // Without a project every saved voice is compared, so each name is a guess: the mode that only guesses (ADR 0096).
    const mode = record.project
        ? undefined
        : resolveMode({
              command: "finish",
              record,
              config: await (options.config?.() ?? openedOf(options, record).config()),
          }).mode;

    return withFileLock(
        join(options.store.folder(record.id), NAMING_PASS_LOCK),
        async () => {
            const result = await runSuggest({
                store: options.store,
                record,
                rules: ["speakers"],
                ...(mode ? { mode } : {}),
                ...(options.onProgress ? { onProgress: options.onProgress } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
            });
            return { meeting: record.id, added: result.fresh.length, warnings: result.warnings };
        },
        { timeoutMs: NAMING_PASS_WAIT_MS, ...(options.signal ? { signal: options.signal } : {}) }
    );
}

interface Selection extends Browse {
    sample?: number;
    id?: SampleId;
    planToken?: string;
}

function select(view: VoiceLibrarySnapshot, options: Selection, bulk: boolean) {
    const scope = explicitScope(options);
    if (options.id && options.sample !== undefined) {
        throw new Error("Choose a voice ID or a numbered sample.");
    }
    const person = options.person;
    if (!options.id && !person) {
        throw new Error("Choose a voice sample ID or a person.");
    }
    const selectionView = !options.id && options.project && !options.scope ? { ...view, merges: [] } : view;
    const groups = voicesIn(selectionView, scope).filter(
        (group) =>
            !person || sameName(group.owner.name, person) || group.samples.some((s) => sameName(s.owner.name, person))
    );
    if (!options.id && (groups.length > 1 || (options.sample !== undefined && scope.kind !== "project"))) {
        throw new Error("Ambiguous voice selection. Give a project and person, or select a sample ID.");
    }
    const samples = groups.flatMap((group) => group.samples);
    if (options.id) {
        const chosen = samples.find((s) => s.id === options.id);
        if (!chosen) {
            throw new Error("Stale voice sample selection.");
        }
        return [chosen];
    }
    if (bulk && options.sample === undefined) {
        if (!options.project && !options.scope) {
            throw new Error("Choose a scope for a bulk voice correction.");
        }
        return samples;
    }
    const index = options.sample ?? 1;
    if (
        !Number.isInteger(index) ||
        index < 1 ||
        !samples[index - 1] ||
        (scope.kind !== "project" && samples.length > 1)
    ) {
        throw new Error(`No unambiguous voice sample ${index} for this person in this scope.`);
    }
    return [samples[index - 1]!];
}

export async function voiceSample(
    options: VoicesAccess & Selection
): Promise<SoundSlice & { meeting: string; fromSec: number; toSec: number }> {
    const saved = select(readVoiceLibrary(), options, false)[0]!;
    const address = addressOf(options, saved.meeting);
    const record = address.record;
    const sample = onRecordClock(saved, address.offsetMs);
    const sound = await soundOfSample(openedOf(options, record), saved.id);
    const slice = sound.slice({ ...sample, purpose: "listen" });

    if (!slice) {
        throw new Error("This sample's track has no audible sound covering its time.");
    }

    if ((await sha256FileAsync(slice.path)) !== sample.sourceSha) {
        throw new Error("This sample's sound changed since it was confirmed; confirm a new sample.");
    }

    return { ...slice, meeting: record.id, fromSec: sample.fromSec, toSec: sample.toSec };
}

type Correction = ReturnType<typeof correctVoiceSample>;
type Affected = { meeting: string; item: string; fromSec: number; toSec: number; confirmed?: true };
/** The settings that say which samples a guess may count. A preview reads them once for the correction after it. */
export interface VoiceScopes {
    predictionScope?: "all" | "project";
    guessFrom?: VoiceGuessSource;
}
type CorrectionOptions = VoicesAccess &
    VoiceScopes & {
        planToken?: string;
        preview?: boolean;
        /** Who corrects, when the caller is not this process. */
        actor?: DecisionActor;
    };

/** What decides which names of a meeting rest on samples: one reading for all meetings. */
interface SampleReach {
    scope: "all" | "project";
    same: ReturnType<typeof samePersonOwner>;
    guesses: Pick<Parameters<typeof guessesOnSamples>[1], "names" | "usable">;
}

function sampleReach(options: VoicesAccess & VoiceScopes, view: VoiceLibrarySnapshot): SampleReach {
    const directory = groupedOwners(view);
    let usable: ReadonlySet<SampleId> | undefined;
    return {
        scope: options.predictionScope ?? predictionScope(),
        same: samePersonOwner(view),
        guesses: {
            names: (name, { owner }) =>
                sameName(name, owner.name) || directory.select({ name }) === directory.binding(owner),
            // Every meeting with samples is read for this, so it waits for a guess that depends on it. A caller that
            // does not say what may teach gets the widest answer: then a correction opens a guess too many.
            usable: ({ id }) => {
                usable ??= new Set(
                    RecordingProfiles.usable(options.store, options.guessFrom ?? "assignments").library.samples.map(
                        (sample) => sample.id
                    )
                );
                return usable.has(id);
            },
        },
    };
}

/** When a run of this meeting compared its voices last. Undefined: no run said so, and nothing is known. */
function comparedVoicesAt({ history }: MeetingRecord): string | undefined {
    return history.findLast((row) => row.change === VOICE_PASS_HISTORY)?.at;
}

/** The names that rest on the samples that a correction changes. A sample that somebody gains supported none of them. */
function impact(records: Iterable<MeetingRecord>, receipt: Correction, reach: SampleReach): Affected[] {
    const lost = lostSamples(receipt);
    const gone = new Set(lost.map(({ sample }) => sample.id));
    // A guess that was checked against a removed sample opens, also when the sample could not teach any more. The
    // engine's looks at the usable samples say which ones a guess could have counted.
    const rounds = new VoiceRounds();
    const looks = rounds.read();
    const usable = (sample: VoiceSample, record: MeetingRecord) =>
        (gone.has(sample.id) && rounds.supported(sample.id, comparedVoicesAt(record), looks)) ||
        reach.guesses.usable(sample, record);
    return namesOnSamples(
        records,
        { changed: receipt.before, lost },
        { ...reach, guesses: { ...reach.guesses, usable } }
    );
}

/** `changed`: the samples whose guesses are open now. `lost`: those that their person does not have any more. */
function namesOnSamples(
    records: Iterable<MeetingRecord>,
    { changed, lost }: { changed: readonly VoiceSample[]; lost: readonly LostSample[] },
    reach: SampleReach
): Affected[] {
    const by = { lost, scope: reach.scope, same: reach.same };
    return Array.from(records)
        .flatMap((record) => {
            // Under `all` a meeting without a project guesses from every sample too.
            if (!record.project && reach.scope !== "all") {
                return [];
            }

            const samples = changed.filter((s) => reach.scope === "all" || s.project === record.project);
            const guesses = guessesOnSamples(record, { ...reach.guesses, samples }).flatMap((item): Affected[] =>
                // It is open because of a correction, and the Undo of that one needs it in place.
                item.evidence?.note === SAMPLE_LOST_NOTE || item.evidence?.note === GUESS_LOST_NOTE
                    ? []
                    : [{ meeting: record.id, item: item.id, fromSec: item.fromSec, toSec: item.toSec }]
            );
            return [...guesses, ...reopenedIn(record, by)];
        })
        .sort(byMeetingAndItem);
}

function byMeetingAndItem(a: Affected, b: Affected): number {
    return a.meeting.localeCompare(b.meeting) || a.item.localeCompare(b.item);
}

/** The names of a meeting that an agent confirmed from the voice alone and that these lost samples could have given. */
function reopenedIn(
    record: MeetingRecord,
    by: { lost: readonly LostSample[]; scope: "all" | "project"; same: ReturnType<typeof samePersonOwner> }
): Affected[] {
    const lost = by.lost.filter(({ sample }) => by.scope === "all" || sample.project === record.project);
    return lost.length
        ? confirmsOnSamples(record, lost, by.same).map(({ id, fromSec, toSec }) => ({
              meeting: record.id,
              item: id,
              fromSec,
              toSec,
              confirmed: true,
          }))
        : [];
}

function correctionPlan(options: CorrectionOptions, view: VoiceLibrarySnapshot, action: VoiceCorrection) {
    const receipt = previewVoiceCorrection(view.library, action);
    const reach = sampleReach(options, view);
    const affected = impact(options.store.list(), receipt, reach);
    const ids = [...new Set([...receipt.before, ...receipt.after].map((s) => s.id))];
    const planToken = sha256Json([
        view.library.revision,
        receipt.requestDigest,
        receipt.addedRefusals.map((r) => r.source),
        ids,
        affected,
        reach.scope,
    ]);
    return { receipt, affected, reach, ids, planToken };
}

function noteOpened(options: {
    journal: import("./decision-journal").DecisionJournal;
    journaled: readonly JournaledMeeting[];
    token: string;
    actor: DecisionActor;
    reason: string;
}): void {
    const { journal, token, actor, reason } = options;

    for (const { meeting, changes, reopened } of options.journaled) {
        if (changes.length > 0) {
            const action = { kind: "voice-correction" as const, correction: token, retired: [], reopened };
            journal.note({ meeting, token, action, actor, reason, changes });
        }
    }
}

interface JournaledMeeting {
    meeting: string;
    changes: ItemChange[];
    reopened: string[];
}

/** Marks the affected guesses of one record as open and puts its affected confirms back to suggestions. */
function openAgain(record: MeetingRecord, affected: readonly Affected[]): string[] {
    const own = new Map(affected.flatMap((row) => (row.meeting === record.id ? [[row.item, row]] : [])));
    for (const item of record.items) {
        const row = item.kind === "speaker-range" ? own.get(item.id) : undefined;
        if (item.kind === "speaker-range" && row) {
            (row.confirmed ? reopenConfirm : openGuess)(item);
        }
    }

    return [...own.keys()];
}

async function applyCorrection(options: CorrectionOptions, view: VoiceLibrarySnapshot, action: VoiceCorrection) {
    const plan = correctionPlan(options, view, action);
    const { receipt, affected, ids, planToken } = plan;
    const result = { token: receipt.token, revision: receipt.revision, ids, affected, planToken };
    if (action.token && view.library.receipts.some((r) => r.kind === "correct" && r.token === action.token)) {
        return { ...result, ...receipt.impact, status: "applied" as const };
    }
    if (options.planToken && options.planToken !== planToken) {
        throw new Error("Stale voice correction preview. Preview again.");
    }
    if (options.preview) {
        return { ...result, status: "preview" as const };
    }
    // Loaded here: the decision journal imports this module's callers.
    const { DecisionJournal, callerActor, itemChanges } = await import("./decision-journal");
    const journal = new DecisionJournal({ store: options.store });
    const journaled: JournaledMeeting[] = [];
    await options.store.withRecords({
        ids: affected.map((row) => row.meeting),
        fn: async (records, update) => {
            if (!isDeepStrictEqual(impact(records.values(), receipt, plan.reach), affected)) {
                throw new Error("Stale voice proposal preview. Preview again.");
            }
            await withSavedRecords(options.store, records.keys(), async () => {
                for (const [meeting] of records) {
                    await update(
                        meeting,
                        { command: "voices correct", change: "open the guesses that rest on a changed voice sample" },
                        (record) => {
                            const before = structuredClone(record.items);
                            const reopened = openAgain(record, affected);
                            journaled.push({ meeting, reopened, changes: itemChanges(before, record.items) });
                        }
                    );
                }
                correctVoiceSample({
                    ...action,
                    token: receipt.token,
                    expectedRevision: view.library.revision,
                    expectedIds: ids,
                    impact: { affected, planToken },
                });
            });
        },
    });
    const actor = options.actor ?? callerActor();

    // One journal entry per meeting, under the correction's own token: the history names what is open again,
    // and `voices undo <token>` finds the entry to put it back.
    const reason = "a voice library correction changed whose samples these suggestions were made from";
    noteOpened({ journal, journaled, token: receipt.token, actor, reason });

    const undone =
        action.kind === "revert" &&
        view.library.receipts.find((one) => one.kind === "correct" && one.token === action.correction);
    const restored =
        undone && undone.kind === "correct"
            ? (
                  await undoNoted({
                      journal,
                      meetings: (undone.impact?.affected ?? []).map((row) => row.meeting),
                      token: undone.token,
                      kind: "voice-correction",
                      actor,
                  })
              ).restored
            : [];
    await noteVoiceChange({
        emptied: affected.map((row) => row.meeting),
        restored,
        ...(options.config ? { config: options.config } : {}),
    });
    return { ...result, ...(restored.length > 0 ? { restored } : {}), status: "applied" as const };
}

/**
 * A decision took voice samples back (the Undo of an answer, or another answer to the same question), or an Undo of that
 * Undo brought them back. The names of other meetings follow, as after a correction of the library: what rests on a lost
 * sample is open again, under the token of that decision, and its Undo puts it back. The meeting itself is left alone:
 * no recording is compared with its own samples, and the run after its answers reads it anyway. Never throws, because
 * the decision is saved: a follow-up that fails stays owed (`payOwedFollows`).
 */
export async function followSamples(options: FollowOptions): Promise<void> {
    await payOwedFollows(options);
    const { store: _store, config: _config, ...owed } = options;

    try {
        await follow(options);
    } catch (error) {
        log.warn(
            { error, meeting: options.entry.meeting },
            "the names that rest on a sample that was taken back stay as they are until a later decision"
        );
        await oweFollow({ ...owed, absent: owed.absent && [...owed.absent] }).catch((failed: unknown) => {
            log.warn({ error: failed, meeting: options.entry.meeting }, "the owed follow-up could not be written down");
        });
    }
}

/** Does the follow-ups that failed before. Never throws; one that fails again stays owed. */
export async function payOwedFollows(options: Pick<VoicesAccess, "store" | "config">): Promise<void> {
    const { store, config } = options;

    for (const owed of owedFollows()) {
        try {
            await follow({ ...owed, store, config, late: true });
            await paidFollow(owed.entry.token);
        } catch (error) {
            log.warn({ error, meeting: owed.entry.meeting }, "an owed follow-up failed again; it stays owed");
        }
    }
}

type FollowOptions = Pick<VoicesAccess, "store" | "config"> & {
    entry: JournalEntry;
    removed: VoiceSample[];
    added: number;
    /** The prints that an Undo could not put back (`VoiceTransition.notRestored`). */
    absent?: readonly VoicePrintChange[];
};

async function follow(options: FollowOptions & { late?: boolean }): Promise<void> {
    const { store, entry, removed, added, absent = [], late } = options;
    const kind = "voice-correction";
    const { DecisionJournal } = await import("./decision-journal");
    const journal = new DecisionJournal({ store });
    const undone = added > 0 && entry.action.kind === "revert" ? entry.action.token : undefined;
    const noted = undone ? meetingsNoting({ store, journal, token: undone, kind }) : [];
    const back = noted.filter((meeting) => meeting !== entry.meeting);
    const { restored } =
        undone && back.length > 0
            ? await undoNoted({
                  journal,
                  meetings: back,
                  token: undone,
                  kind,
                  actor: entry.actor,
                  keep: await stillLost({ ...options, journal, meetings: back, token: undone, absent }),
              })
            : { restored: [] };

    const view = readVoiceLibrary();
    const same = samePersonOwner(view);
    // The new answer can teach the same line for the same person again.
    const lost = removed.filter(
        (sample) =>
            !view.library.samples.some((row) => sameLine(row.source, sample.source) && same(row.owner, sample.owner))
    );
    const opened = lost.length > 0 ? await openNames({ ...options, lost, view, late }) : [];
    if (opened.length > 0 || restored.length > 0) {
        log.info({ meeting: entry.meeting, opened: opened.length, restored: restored.length }, "names followed");
        await noteVoiceChange({
            meeting: entry.meeting,
            at: entry.at,
            emptied: opened,
            restored,
            ...(options.config ? { config: options.config } : {}),
        });
    }
}

/** Per meeting, the names of the noted entry that rest on a print which stayed out: they are not put back. */
async function stillLost(options: {
    store: MeetingStore;
    config?: VoicesAccess["config"];
    journal: import("./decision-journal").DecisionJournal;
    meetings: readonly string[];
    token: string;
    absent: readonly VoicePrintChange[];
}): Promise<Map<string, Set<string>>> {
    const { store, journal, token, meetings } = options;
    const view = readVoiceLibrary();
    const same = samePersonOwner(view);
    const lost = options.absent.flatMap(({ before, id, project, person, owner = { name: person } }): VoiceSample[] => {
        if (!before || !id) {
            return [];
        }

        const source = sourceForVoicePrint(before);
        const held = view.library.samples.some((row) => sameLine(row.source, source) && same(row.owner, owner));
        return held ? [] : [{ ...before, id, project, owner, source, origin: "legacy", acquiredBy: "live" }];
    });
    const keep = new Map<string, Set<string>>();
    if (lost.length === 0) {
        return keep;
    }

    const { guesses, ...rest } = sampleReach({ store, ...(await voiceScopes(options)) }, view);
    // No library holds these, so nothing can say that they may not teach: a name too many stays open.
    const reach = { ...rest, guesses: { ...guesses, usable: () => true } };
    for (const meeting of meetings) {
        const record = store.read(meeting);
        const noted = journal
            .read(meeting)
            .find((one) => one.token === token && one.action.kind === "voice-correction");
        if (!record || !noted) {
            continue;
        }

        const earlier = new Map(noted.changes.map((change) => [change.id, change.before]));
        const items = record.items.map((item) => earlier.get(item.id) ?? item);
        const rows = namesOnSamples(
            [{ ...record, items }],
            { changed: lost, lost: lost.map((sample) => ({ sample })) },
            reach
        );
        keep.set(meeting, new Set(rows.map((row) => row.item)));
    }

    return keep;
}

/** Opens the names of other meetings that rest on these samples. Returns the meetings that it changed. */
async function openNames(options: {
    store: MeetingStore;
    config?: VoicesAccess["config"];
    entry: JournalEntry;
    lost: readonly VoiceSample[];
    view: VoiceLibrarySnapshot;
    /** An owed follow-up runs late, so the rounds since cannot say what counted then. */
    late?: boolean;
}): Promise<string[]> {
    const { store, entry, lost, view, late } = options;
    const rounds = new VoiceRounds();
    const looks = rounds.read();
    const counted = new Map(lost.map((sample) => [sample.id, late || rounds.counted(sample)]));
    const { guesses, ...rest } = sampleReach({ store, ...(await voiceScopes(options)) }, view);
    // The library does not hold these samples any more, so nothing can check them again.
    const usable = ({ id }: VoiceSample, record: MeetingRecord) =>
        counted.get(id) !== false || rounds.supported(id, comparedVoicesAt(record), looks);
    const reach = { ...rest, guesses: { ...guesses, usable } };
    const find = (records: MeetingRecord[]) =>
        namesOnSamples(records, { changed: lost, lost: lost.map((sample) => ({ sample })) }, reach);
    const affected = find(store.list().filter((record) => record.id !== entry.meeting));
    if (affected.length === 0) {
        return [];
    }

    const { changed } = await writeNoted({
        store,
        meetings: [...new Set(affected.map((row) => row.meeting))],
        command: "voices follow",
        change: "open the names that rest on a voice sample that was taken back",
        reason: "the answer that gave a voice sample was taken back in another meeting",
        token: entry.token,
        actor: entry.actor,
        // The names are looked for again in the locked record, so nothing here can be stale.
        check: () => {},
        mutate: (record, correction) => ({
            kind: "voice-correction",
            correction,
            retired: [],
            reopened: openAgain(record, find([record])),
        }),
    });
    return changed;
}

/** A migrated attachment only proves a channel span. Pin a transcript address when both the original
 * recording and exactly one complete line still match. Missing media never prevents a human rejection. */
async function resolveCorrectionSource(access: VoicesAccess, sample: VoiceSample) {
    if (sample.source.spanKey) {
        return sample.source;
    }
    let record: MeetingRecord | undefined;
    try {
        record = access.store.read(sample.meeting);
        // A sample of a recording a join absorbed keeps the source it was saved with: its line keys are its own.
    } catch (error) {
        log.debug({ error, meeting: sample.meeting }, "voice correction record unreadable");
    }
    if (!record) {
        return sample.source;
    }
    try {
        const opened = openedOf(access, record);
        const meeting = await opened.meeting();
        const lines = new TranscriptLines(meeting.transcript);
        const match = lines.at(sample.fromSec, (_line, i) => lines.end(i) === sample.toSec);
        if (match.kind === "found" && lines.entries[match.index]?.startSec === sample.fromSec) {
            const slice = (await soundOfSample(opened, sample.id)).slice({ ...sample, purpose: "listen" });
            if (slice?.track === sample.track && (await sha256FileAsync(slice.path)) === sample.sourceSha) {
                return sourceForVoicePrint(
                    sample,
                    voiceRootMeeting(access.store, record),
                    voiceLineKeys(meeting)[match.index]
                );
            }
        }
    } catch (error) {
        log.debug({ error, id: sample.id }, "original recording unavailable for transcript address");
    }
    return sample.source;
}

/** A correction error the caller can act on (a stale preview, a refusal) as its status; anything else is thrown. */
function correctionRefusal(error: unknown): { status: "stale" | "refused"; reason: string } {
    const reason = error instanceof Error ? error.message : String(error);
    if (
        !/^(Stale |Unknown voice correction|Voice sample refused|Voice attachment conflict|Correction token belongs)/.test(
            reason
        )
    ) {
        throw error;
    }
    return { status: reason.startsWith("Stale") ? "stale" : "refused", reason };
}

/** `VoiceScopes` as the config says them. */
export async function voiceScopes(options: Pick<VoicesAccess, "config">): Promise<Required<VoiceScopes>> {
    const config = await (options.config?.() ?? new MeetingsConfigStore().read());
    return {
        predictionScope: config.global.speakerLabels.voice.sampleScope,
        guessFrom: voiceGuessSource(config),
    };
}

/** What `voices recheck` found, or did: the confirms of agents that rest on samples a correction took from a person. */
export interface VoiceRecheck {
    status: "preview" | "applied";
    /** The samples that no longer belong to the person they had. */
    samples: number;
    affected: Affected[];
    people: Array<{ person: string; ranges: number; meetings: number }>;
    planToken: string;
    /** Applied only: `voices undo <token>` gives every confirm back. Absent when there was nothing to do. */
    token?: string;
    /** The folder with the records, journals and voice library as they were. */
    backup?: string;
}

/**
 * The rule of `impact` for the corrections of the past: a correction made before the rule left the names that agents had
 * confirmed from the voice. Reads only, until `apply`.
 */
export async function recheckVoiceConfirms(
    options: VoicesAccess & { apply?: boolean; planToken?: string; actor?: DecisionActor }
): Promise<VoiceRecheck> {
    const { store } = options;
    const view = readVoiceLibrary();
    const same = samePersonOwner(view);
    const lost = lostSoFar(view, same);
    const by = { lost, scope: (await voiceScopes(options)).predictionScope, same };
    const find = (records: Iterable<MeetingRecord>) =>
        Array.from(records)
            .flatMap((record) => reopenedIn(record, by))
            .sort(byMeetingAndItem);
    const records = new Map(store.list().map((record) => [record.id, record]));
    const affected = find(records.values());
    const byPerson = Map.groupBy(affected, ({ meeting, item }) => {
        const range = records.get(meeting)?.items.find((one) => one.id === item);
        return (range?.kind === "speaker-range" && range.speaker) || "";
    });
    const found = {
        samples: new Set(lost.map(({ sample }) => sample.id)).size,
        affected,
        people: [...byPerson]
            .map(([person, rows]) => ({
                person,
                ranges: rows.length,
                meetings: new Set(rows.map((row) => row.meeting)).size,
            }))
            .sort((a, b) => b.ranges - a.ranges || a.person.localeCompare(b.person)),
        planToken: sha256Json(["recheck", view.library.revision, affected]),
    };

    if (options.planToken && options.planToken !== found.planToken) {
        throw new Error("Stale voice recheck preview. Preview again.");
    }

    if (!options.apply || affected.length === 0) {
        return { status: options.apply ? "applied" : "preview", ...found };
    }

    const { token, backup } = await writeNoted({
        store,
        meetings: affected.map((row) => row.meeting),
        command: "voices recheck",
        change: "open the names that agents confirmed from lost samples",
        backupName: "voice-recheck",
        reason: "an agent confirmed these names from voice samples that were corrected later",
        actor: options.actor,
        check: (current) => {
            if (!isDeepStrictEqual(find(current.values()), affected)) {
                throw new Error("Stale voice recheck preview. Preview again.");
            }
        },
        mutate: (record, correction) => {
            const reopened = openAgain(record, affected);
            return { kind: "voice-correction", correction, retired: [], reopened };
        },
    });
    return { status: "applied", ...found, token, backup };
}

/** The Undo of a recheck: its token is in the journals only, because it changed no sample. */
async function undoRecheck(options: CorrectionOptions, view: VoiceLibrarySnapshot, token: string) {
    const { DecisionJournal, callerActor } = await import("./decision-journal");
    const journal = new DecisionJournal({ store: options.store });
    const kind = "voice-correction";
    const meetings = meetingsNoting({ store: options.store, journal, token, kind });

    if (meetings.length === 0) {
        return undefined;
    }

    const actor = options.actor ?? callerActor();
    const { restored } = options.preview
        ? { restored: [] }
        : await undoNoted({ journal, meetings, token, kind, actor });
    return {
        status: options.preview ? ("preview" as const) : ("applied" as const),
        token,
        revision: view.library.revision,
        ids: [],
        affected: [],
        planToken: sha256Json(["recheck-undo", token, meetings]),
        ...(restored.length > 0 ? { restored } : {}),
    };
}

export async function editVoice(options: CorrectionOptions & { action: VoiceCorrection; person?: string }) {
    try {
        const view = readVoiceLibrary();
        const reverts = options.action.kind === "revert" ? options.action.correction : undefined;
        const known = view.library.receipts.some((row) => row.kind === "correct" && row.token === reverts);
        const undone = reverts && !known ? await undoRecheck(options, view, reverts) : undefined;

        if (undone) {
            return undone;
        }

        let action = options.action;
        if (
            "id" in action &&
            !view.library.receipts.some((r) => r.kind === "correct" && r.token === options.action.token)
        ) {
            const id = action.id;
            const sample = view.library.samples.find((s) => s.id === id);
            if (sample) {
                action = { ...action, resolvedSource: await resolveCorrectionSource(options, sample) };
            }
        }
        if ("id" in action && options.person && !view.library.receipts.some((r) => r.token === action.token)) {
            select(view, { person: options.person, id: action.id }, false);
        }
        return await applyCorrection({ ...options, ...(await voiceScopes(options)) }, view, action);
    } catch (error) {
        return correctionRefusal(error);
    }
}

/**
 * Names the owner of a group of voice samples again, never with a wrong-person refusal. A target the people list knows
 * becomes a people merge of the two owners: the samples stay as they are, group under the target, and undo is
 * `people unmerge`. A new name re-keys every sample of the group as one voice correction, undone by `voices undo`.
 */
export async function renameVoiceOwner(
    options: CorrectionOptions & {
        from: VoiceOwner;
        to: VoiceOwner;
        token?: string;
        people: Pick<PeopleDirectory, "find" | "book">;
    }
) {
    const { from, to, people } = options;
    const view = readVoiceLibrary();
    const directory = groupedOwners(view);
    const fromRow = directory.select(from) ?? directory.binding(from);
    const toRow = directory.select(to) ?? directory.binding(to);
    // A raw owner key is exact: a roster spelling that `select` maps to the same name key is still another owner.
    if (ownerKey(from) === ownerKey(to) || (typeof fromRow === "object" && fromRow === toRow)) {
        return { status: "refused" as const, reason: `${from.name} and ${to.name} are one voice owner already.` };
    }

    const rowIds = (owner: VoiceOwner) =>
        voicesIn(view, { kind: "all" }, owner).flatMap((row) => row.samples.map((s) => s.id));
    const ids = rowIds(from);
    let known: KnownPerson | undefined;
    try {
        known = await people.find(to.email ?? to.name);
    } catch (error) {
        if (!(error instanceof PeopleError)) {
            throw error;
        }

        if (error.code === "ambiguous-person") {
            return { status: "refused" as const, reason: error.message };
        }
    }

    if (known) {
        // The target's address lets its addressed and name-only owners both join the merge.
        const target = to.email || !known.email ? to : { name: to.name, email: known.email };
        // The samples that change their row: a roster spelling the listing already shows in the target's row has none.
        const shown = new Set(rowIds(target));
        const moving = ids.filter((id) => !shown.has(id));
        const merges = people.book.read().merges;
        const planToken = sha256Json(["merge", from, target, moving, merges.map((merge) => merge.token)]);
        const outcome = { mechanism: "merge" as const, planToken, ids: moving, affected: [], from, to: target };
        if (options.planToken && options.planToken !== planToken) {
            return { status: "stale" as const, reason: "Stale voice rename preview. Preview again." };
        }

        if (options.preview) {
            return { status: "preview" as const, ...outcome };
        }

        const merge = await people.book.merge({ people: [from, target], name: to.name, token: options.token });
        return {
            status: "applied" as const,
            ...outcome,
            undo: { method: "people.unmerge" as const, token: merge.token },
        };
    }

    // A retry of an applied re-key: its samples left `from`, so the receipt answers, not a new action from no ids.
    // While `from` still holds samples, the token's receipt is another request (a few samples moved): the rename runs
    // with the token, and the correction refuses a token that names another request.
    const done =
        options.token && ids.length === 0
            ? view.library.receipts.find((receipt) => receipt.kind === "correct" && receipt.token === options.token)
            : undefined;

    if (done?.kind === "correct") {
        const same =
            done.before.every((sample) => ownerKey(sample.owner) === ownerKey(from)) &&
            done.after.every((sample) => ownerKey(sample.owner) === ownerKey(to));

        if (!same) {
            return { status: "refused" as const, reason: "Correction token belongs to a different request." };
        }

        return {
            status: "applied" as const,
            mechanism: "rekey" as const,
            token: done.token,
            revision: done.revision,
            ids: done.after.map((sample) => sample.id),
            affected: done.impact?.affected ?? [],
            planToken: done.impact?.planToken ?? "",
            from,
            to,
            undo: { method: "voices.undo" as const, token: done.token },
        };
    }

    if (!ids.length) {
        return {
            status: "refused" as const,
            reason: `${from.name} has no voice samples to rename, and the people list does not know ${to.name} to join them with.`,
        };
    }

    try {
        const action: VoiceCorrection = { kind: "rename", ids, to, ...(options.token ? { token: options.token } : {}) };
        const result = await applyCorrection({ ...options, ...(await voiceScopes(options)) }, view, action);
        const undo =
            result.status === "applied" ? { undo: { method: "voices.undo" as const, token: result.token } } : {};
        return { ...result, mechanism: "rekey" as const, from, to, ...undo };
    } catch (error) {
        return correctionRefusal(error);
    }
}

const removalPreviews = new WeakMap<Selection, string>();
export function planVoiceRemoval(options: VoicesAccess & Selection & VoiceScopes) {
    const view = readVoiceLibrary();
    const selected = select(view, options, true);
    const ids = selected.map((s) => s.id);
    const plan = ids.length ? correctionPlan(options, view, { kind: "remove", ids }) : undefined;
    if (plan) {
        removalPreviews.set(options, plan.planToken);
    }
    return {
        project: options.project ?? selected[0]?.project ?? "",
        person: options.person ?? selected[0]?.owner.name ?? "",
        removed: ids.length,
        affected: plan?.affected ?? [],
        ...(plan ? { ids, planToken: plan.planToken, revision: view.library.revision } : {}),
    };
}

export async function removeVoice(options: VoicesAccess & Selection & VoiceScopes) {
    const view = readVoiceLibrary();
    const selected = select(view, options, true);
    const ids = selected.map((s) => s.id);
    const planToken = options.planToken ?? removalPreviews.get(options);
    if (!ids.length && planToken) {
        throw new Error("Stale voice removal preview.");
    }
    if (explicitScope(options).kind === "all" && options.sample === undefined && !options.id && !planToken) {
        throw new Error("Preview the affected IDs before an all-project bulk removal.");
    }
    const receipt = ids.length
        ? await applyCorrection({ ...options, planToken }, view, { kind: "remove", ids })
        : undefined;
    return {
        project: options.project ?? selected[0]?.project ?? "",
        person: options.person ?? selected[0]?.owner.name ?? "",
        removed: ids.length,
        affected: receipt?.affected ?? [],
        ...(receipt ? { ids, token: receipt.token, revision: receipt.revision, planToken: receipt.planToken } : {}),
    };
}

export async function addVoiceSample(
    input: VoicesAccess & { meeting: string; fromSec: number; toSec: number; person: string; confirmed: boolean }
): Promise<{ samples: number; skipped?: string[] }> {
    // A later recording's old id and its own seconds name the joined record at the moved seconds.
    const address = meetingAddress(input.store, input.meeting);
    const options = address ? { ...onRecordClock(input, address.offsetMs), meeting: address.record.id } : input;
    if (
        !options.confirmed ||
        !Number.isFinite(options.fromSec) ||
        !Number.isFinite(options.toSec) ||
        options.fromSec < 0 ||
        options.toSec <= options.fromSec
    ) {
        throw new Error("Give a valid --from/--to interval and --confirmed after listening to this person.");
    }

    const record = recordOf(options, options.meeting);
    if (!record.project) {
        throw new Error("Choose a project before adding a voice sample.");
    }

    const opened = await voiceReadMeeting(
        OpenedMeeting.forChange(options.store, record, options.linkedSource?.(record))
    );
    const meeting = await opened.meeting();
    const root = voiceRootMeeting(options.store, record);
    const keys = voiceLineKeys(meeting);
    const lines = new TranscriptLines(meeting.transcript);
    const energy = await opened.energy();
    const evidence = await opened.evidence();
    const { lineEvidence } = await import("@genesiscz/utils/transcribe/evidence");
    const stays = (await opened.presence())?.filter((stay) => sameName(stay.name, options.person)) ?? [];
    const seated = record.seats && seatIntervalsFor(record.seats, options.person);
    const hasSavedSeat = Boolean(
        seated?.length || record.seats?.remote.some((row) => sameName(row.name, options.person))
    );
    const self = record.participants.some((person) => person.self && sameName(person.name, options.person));
    // Only lines inside the interval can be enrolled, so only lines that start in it are measured.
    const eligible = lineEvidence(
        [...lines.entries],
        evidence ?? { segments: [], speaking: [] },
        undefined,
        energy.share,
        { window: { fromSec: options.fromSec, toSec: options.toSec } }
    ).flatMap((line) => {
        const share = line.micShare ?? line.energyMic;
        if (share === undefined || share === 0.5 || line.startSec < options.fromSec || line.endSec > options.toSec) {
            return [];
        }
        const seat: Seat = share > 0.5 ? "mic" : "call";
        const present = stays.some((stay) => stay.fromSec <= line.startSec && line.endSec <= stay.toSec);
        const eligibleSeat = hasSavedSeat
            ? seated?.some(
                  (span) =>
                      span.side === seat && span.fromSec <= line.startSec && line.endSec <= (span.toSec ?? Infinity)
              ) &&
              (seat === "mic" || present)
            : record.seats && present && (self ? "mic" : "call") === seat;
        return eligibleSeat ? [{ index: line.index, fromSec: line.startSec, toSec: line.endSec, seat }] : [];
    });
    const embedded = await embedSeatLines({ lines: eligible, sound: await opened.sound() });
    const hashes = new Map<string, string>();
    const changes: ConfirmedSampleInput[] = [];
    for (const line of embedded) {
        const voice = line.channels[0];
        if (voice?.quality !== "ready") {
            continue;
        }
        const file = voice.source.audioPath;
        const key = `${file}\0${voice.source.size}\0${voice.source.mtimeMs}`;
        const sourceSha = hashes.get(key) ?? (await sha256FileAsync(file));
        hashes.set(key, sourceSha);
        const print = {
            meeting: record.id,
            sourceSha,
            seat: line.seat,
            track: line.track,
            fromSec: line.fromSec!,
            toSec: line.toSec!,
            embedding: voice.embedding,
            confirmedAt: new Date().toISOString(),
        };
        changes.push({
            project: record.project,
            owner: meetingVoiceOwner(record, options.person),
            model: voice.model,
            print,
            source: sourceForVoicePrint(print, root, keys[line.index]),
            origin: "enrol",
            acquiredBy: "manual",
        });
    }
    if (!changes.length) {
        throw new Error("No complete usable line of this person's seat in that interval; no sample was saved.");
    }
    const { results } = await options.store.withRecords({
        ids: [record.id],
        fn: async (records) => {
            if (!isDeepStrictEqual(record, records.get(record.id))) {
                throw new Error("The meeting changed while preparing the sample. Confirm its current interval.");
            }
            return changeVoiceLearning({ add: changes });
        },
    });
    const samples = results.filter((r) => r.status === "added").length;

    if (samples > 0) {
        await noteVoiceChange(options.config ? { config: options.config } : {});
    }

    const skipped = results.flatMap((r) =>
        r.status === "refused" ? [r.reason] : r.status === "added" ? [] : [r.status]
    );
    return { samples, ...(skipped.length ? { skipped } : {}) };
}
