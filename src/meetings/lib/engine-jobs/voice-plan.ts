import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import {
    isPersonActor,
    type MeetingRecord,
    type MeetingStore,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import {
    readVoiceLibrary,
    type SampleId,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { KeptDetections, type KeptVoices } from "../engine/diarization/KeptDetections";
import { automated } from "../engine/evidence/automated";
import { VOICE_RULES } from "../engine/evidence/ProposalReconciler";
import { groupAnchors } from "../engine/identity/GroupAnchors";
import { SURE_CONFIDENCE } from "../engine/identity/GroupNaming";
import { nameGroupsByLibrary, openList } from "../engine/identity/LibraryNames";
import { voiceGuessSource } from "../engine/learning/guess-sources";
import { RecordingProfiles } from "../engine/learning/RecordingProfiles";
import { samePersonOwner } from "../engine/learning/voice-owners";
import { LISTED, possiblePeople } from "../engine/words/people";
import { OpenedMeeting } from "../opened-meeting";
import { resolveEngineRun } from "./setting";
import { changedAfter, type LeftOut, type UsableRow, type VoicePlan, type VoiceRound } from "./voice-round";

const { log } = logger.scoped("meetings-engine-jobs");

/** A person whose usable samples are not the ones of the last look. */
export interface ChangedVoice {
    owner: VoiceOwner;
    before: ReadonlySet<SampleId>;
    after: ReadonlySet<SampleId>;
    /** A sample that went away without a trace, so nothing can say how the voice sounded with it. */
    lostSound: boolean;
}

/** The library before and after the round. Only samples that may support a guess are in either. */
export interface VoiceChange {
    before: VoiceLibrarySnapshot;
    after: VoiceLibrarySnapshot;
    people: ChangedVoice[];
}

type SamePerson = (a: VoiceOwner, b: VoiceOwner) => boolean;

/** A name, and whether it shows plain or with its percentage. */
interface Named {
    person: string;
    sure: boolean;
}

/** A kept voice that the library named in another way before the round than now. */
interface RenamedVoice {
    recording: number;
    group: string;
    was?: Named;
    is?: Named;
}

type SourcePeople = ReadonlyArray<{ readonly name: string }>;

/** What the source of a meeting says: its lines, and who it names as people of the call. */
interface SourceLines {
    transcript: readonly TranscriptEntry[];
    participants: SourcePeople;
}

/** A line that a run may name, and the name that it shows now. */
interface OpenLine {
    fromSec: number;
    toSec: number;
    /** `held`: the source's label or the channel gives the name too, so it stays when the library gives none. */
    now?: Named & { held: boolean };
}

/** A voice with fewer lines to name than this is not worth a run, which decodes the whole sound. */
const MIN_OPEN_LINES = 3;

/**
 * What a round changed. The samples of before come from the library as it is now and from the images that its corrections
 * keep. Without an earlier look the samples saved since the round began are the new ones; a sample that the first round
 * took away is then not seen.
 */
export function voiceChange(options: {
    library: VoiceLibrarySnapshot;
    usable: VoiceLibrarySnapshot;
    known?: readonly UsableRow[];
    since: string;
}): VoiceChange {
    const { library, usable, since } = options;
    const { samples } = usable.library;
    const images = new Map<SampleId, VoiceSample>();
    for (const receipt of library.library.receipts) {
        for (const image of receipt.kind === "correct" ? [...receipt.before, ...receipt.after] : []) {
            images.set(image.id, image);
        }
    }

    for (const sample of library.library.samples) {
        images.set(sample.id, sample);
    }

    const known: readonly UsableRow[] =
        options.known ?? samples.filter(({ confirmedAt }) => Date.parse(confirmedAt) < Date.parse(since));
    const before = known.flatMap(({ id, owner }): VoiceSample[] => {
        const image = images.get(id);
        return image ? [{ ...image, owner }] : [];
    });
    const same = samePersonOwner(library);
    const people: Array<{ owner: VoiceOwner; before: Set<SampleId>; after: Set<SampleId>; lostSound: boolean }> = [];
    const personOf = (owner: VoiceOwner) => {
        const found = people.find((person) => same(person.owner, owner));
        const person = found ?? { owner, before: new Set(), after: new Set(), lostSound: false };
        if (!found) {
            people.push(person);
        }

        return person;
    };
    for (const { id, owner } of known) {
        const person = personOf(owner);
        person.before.add(id);
        person.lostSound ||= !images.has(id);
    }

    for (const { id, owner } of samples) {
        personOf(owner).after.add(id);
    }

    return {
        before: { ...usable, library: { ...usable.library, samples: before } },
        after: usable,
        people: people.filter((person) => person.before.symmetricDifference(person.after).size > 0),
    };
}

/**
 * Whose saved voices a run compares with the voices of this meeting, by the rule of the run itself
 * (`nameMeetingVoices`): the people somebody saw there, else everybody. In a project the people need seats, because the
 * comparison of lines looks at who sat where; without them such a run compares nobody.
 */
function comparedPeople(
    record: MeetingRecord,
    participants: SourcePeople = []
): readonly string[] | "everybody" | "nobody" {
    const { from, people } = possiblePeople({
        record,
        participants,
        project: [],
        excluded: () => false,
        personName: (name) => name,
    });

    if (!LISTED.has(from)) {
        return "everybody";
    }

    if (record.project && !record.seats) {
        return "nobody";
    }

    return [...people, ...(record.project ? record.participants : [])].map(({ name }) => name);
}

/**
 * The people whose voice the answers of this meeting name already. The engine names their voices from these answers and
 * not from the library (`nameGroupsByAnswers`), so a better sample from another meeting changes nothing for them.
 */
function answeredPeople(record: MeetingRecord): string[] {
    const lines = Map.groupBy(
        record.items.flatMap((item) =>
            item.kind === "speaker-range" &&
            item.status === "confirmed" &&
            item.speaker &&
            isPersonActor(item.decision?.actor?.kind)
                ? [item.speaker]
                : []
        ),
        (name) => name
    );
    return [...lines].flatMap(([name, own]) => (own.length >= groupAnchors.sureAnswers ? [name] : []));
}

/** The names that a meeting shows as guesses. */
function guessedPeople(record: MeetingRecord): string[] {
    return record.items.flatMap((item) =>
        item.kind === "speaker-range" && item.status === "suggested" && item.speaker ? [item.speaker] : []
    );
}

/**
 * The owner of a microphone that no seat describes. There a run compares its voices with the owner's samples first: the
 * nearest one is the owner, and no other voice takes that name (`SharedMicrophone`).
 */
function microphoneOwner({ seats, participants }: MeetingRecord): string | undefined {
    const seated = seats?.room.length || seats?.microphones?.length;
    return seated ? undefined : participants.find((person) => person.self)?.name;
}

/** The person of each kept voice and whether the name would show plain. Neither changes: a run changes no name. */
function namesOf(
    recordings: readonly KeptVoices[],
    options: { view: VoiceLibrarySnapshot; listed: readonly string[] | undefined; owner: string | undefined }
): Map<string, Named> {
    const { view, listed, owner } = options;
    const { model } = view.library;
    return new Map(
        recordings.flatMap(({ encoder, seat, voices }, recording) => {
            const names = nameGroupsByLibrary({
                groups: voices
                    .filter(({ seconds }) => seconds >= openList.minSeconds)
                    .map((voice) => ({
                        ...voice,
                        seat,
                        group: `${recording}/${voice.group}`,
                        ...(model.endsWith(`:${encoder}`) ? { model } : {}),
                    })),
                view,
                ...(listed ? { listed } : {}),
                personName: (name) => name,
            });
            const isOwner = (person: string | undefined) =>
                owner !== undefined && person !== undefined && sameName(person, owner);
            const nearest = names.filter(({ person }) => isOwner(person)).sort((a, b) => b.cosine - a.cosine)[0];
            return names.flatMap((name) =>
                name.person === undefined || (isOwner(name.person) && name !== nearest)
                    ? []
                    : [[name.group, { person: name.person, sure: name.confidence >= SURE_CONFIDENCE }] as const]
            );
        })
    );
}

/** The kept voices that the library names in another way with the samples of now. */
function renamedVoices(options: {
    recordings: readonly KeptVoices[];
    change: VoiceChange;
    listed: readonly string[] | undefined;
    owner: string | undefined;
    /** Whether a sample is of this same recording. It never names its own meeting. */
    own: (sample: VoiceSample) => boolean;
}): RenamedVoice[] {
    const { recordings, change, listed, owner, own } = options;
    const [before, after] = [change.before, change.after].map((view) =>
        namesOf(recordings, {
            view: { ...view, library: { ...view.library, samples: view.library.samples.filter((one) => !own(one)) } },
            listed,
            owner,
        })
    );
    return recordings.flatMap(({ voices }, recording) =>
        voices.flatMap(({ group }): RenamedVoice[] => {
            const [was, is] = [before, after].map((names) => names?.get(`${recording}/${group}`));
            return was?.person === is?.person && was?.sure === is?.sure ? [] : [{ recording, group, was, is }];
        })
    );
}

/**
 * The lines that a run may name: nobody decided them, and no agent or person wrote their guess. The rest keeps its name
 * whatever the library says. A label of the source that names somebody of the meeting is the name of its line, and a run
 * takes it away only for the voice of somebody else.
 */
function openLines(record: MeetingRecord, { transcript, participants }: SourceLines): OpenLine[] {
    const people = [...record.participants, ...participants];
    const lines = new TranscriptLines(transcript);
    const ranges = record.items.filter((item) => item.kind === "speaker-range" && item.status !== "rejected");
    return transcript.flatMap(({ speaker, startSec }, index): OpenLine[] => {
        const toSec = lines.end(index);
        if (startSec === undefined || toSec === undefined) {
            return [];
        }

        const covers = (row: { label: string; fromSec: number; toSec: number }) =>
            row.label === speaker && row.fromSec <= startSec && startSec <= row.toSec;
        const here = ranges.filter((item) => item.kind === "speaker-range" && covers(item));
        if (
            record.speakers.assignments?.some(covers) ||
            here.some((item) => item.status !== "suggested" || !automated(item))
        ) {
            return [];
        }

        const best = here
            .flatMap((item) => (item.kind === "speaker-range" && item.speaker ? [item] : []))
            .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
        const label = record.speakers.labels[speaker] ?? speaker;
        const now = best?.speaker
            ? {
                  person: best.speaker,
                  sure: (best.confidence ?? 0) >= SURE_CONFIDENCE,
                  held: best.rules.some((rule) => !VOICE_RULES.has(rule)),
              }
            : people.some(({ name }) => sameName(name, label))
              ? { person: label, sure: true, held: true }
              : undefined;
        return [{ fromSec: startSec, toSec, ...(now ? { now } : {}) }];
    });
}

/** What most open lines of a voice show now, or nothing when it has too few of them. */
function shownBy(voice: RenamedVoice, options: { recordings: readonly KeptVoices[]; lines: readonly OpenLine[] }) {
    const turns = options.recordings[voice.recording]!.turns.filter(({ group }) => group === voice.group);
    const said = options.lines.filter(({ fromSec, toSec }) => {
        const spoken = turns.reduce(
            (sum, turn) => sum + Math.max(0, Math.min(toSec, turn.toSec) - Math.max(fromSec, turn.fromSec)),
            0
        );
        return spoken > (toSec - fromSec) / 2;
    });
    if (said.length < MIN_OPEN_LINES) {
        return undefined;
    }

    const names = Map.groupBy(said, ({ now }) => now?.person);
    const [person, own] = [...names].sort((a, b) => b[1].length - a[1].length)[0]!;
    const most = (has: (now: OpenLine["now"]) => boolean | undefined) =>
        own.filter(({ now }) => has(now)).length > own.length / 2;
    return { person, sure: most((now) => now?.sure), held: most((now) => now?.held) };
}

/**
 * The people whose name a run would add to the lines or take from them. The seats, the call and the answers of a meeting
 * name voices too, so a line can read already what the library says only now.
 */
function namesThatChange(
    voices: readonly RenamedVoice[],
    options: {
        recordings: readonly KeptVoices[];
        lines: readonly OpenLine[];
        same: SamePerson;
        /** Whether the answers of this meeting name the voice of this person, before and after. */
        answered: (name: string) => boolean;
    }
): string[] {
    const { same, answered } = options;
    const is = (a: string | undefined, b: string | undefined) =>
        a === b || (a !== undefined && b !== undefined && same({ name: a }, { name: b }));
    return voices.flatMap((voice) => {
        const shown = shownBy(voice, options);
        const names = [voice.was?.person, voice.is?.person].filter((name) => name !== undefined);
        if (!shown || [...names, shown.person].some((name) => name !== undefined && answered(name))) {
            return [];
        }

        const stays = voice.is
            ? is(voice.is.person, shown.person) &&
              (voice.is.sure === shown.sure || (shown.held && shown.sure) || !is(voice.was?.person, voice.is.person))
            : shown.held || !is(voice.was?.person, shown.person);
        return stays ? [] : names;
    });
}

const UNREAD_REASON = "The lines of this meeting did not read when a voice changed, so it is compared now.";

/** Why the meeting runs, for a person who never opened it today. */
export function reasonText(people: readonly ChangedVoice[]): string {
    if (people.length === 0) {
        return "The correction of a voice sample left guesses open in this meeting.";
    }

    const names = people.map(({ owner }) => owner.name);
    const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more people`] : names;
    const list = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
    const better = people.every(({ before, after }) => before.isSubsetOf(after));
    const [voice, were] = names.length === 1 ? ["voice", "was"] : ["voices", "were"];
    return better
        ? `The ${voice} of ${list} got better in another meeting.`
        : `The ${voice} of ${list} ${were} corrected in another meeting.`;
}

/**
 * Which meetings a round of answers and corrections changes. It reads and changes nothing. The cheap questions come
 * first, and the last one is the comparison itself: the kept voices of the meeting are named once with the samples of
 * before the round and once with those of now, and the new name is compared with what the lines show. Only a meeting
 * where a name would change is worth a run, which decodes the whole sound again. A meeting where a correction opened guesses always runs, because only a run closes them.
 */
export async function planVoiceRound(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    round: VoiceRound;
    known?: readonly UsableRow[];
    /** The kept voices and the lines of a meeting; a test gives its own. */
    heard?: (record: MeetingRecord) => Promise<KeptVoices[]>;
    source?: (record: MeetingRecord) => Promise<SourceLines>;
}): Promise<VoicePlan> {
    const { store, config, round, known } = options;
    const heard = options.heard ?? ((record) => KeptDetections.of(store.folder(record.id)).heard());
    const source = options.source ?? ((record) => OpenedMeeting.of(store, record).meeting());
    const library = readVoiceLibrary();
    const change = voiceChange({
        library,
        usable: RecordingProfiles.usable(store, voiceGuessSource(config)),
        ...(known ? { known } : {}),
        since: round.since,
    });
    const same = samePersonOwner(library);
    const left: VoicePlan["left"] = {};
    const meetings: Array<VoicePlan["meetings"][number] & { start: string }> = [];
    const unread: string[] = [];
    const due = change.people.length > 0 || round.emptied?.length || round.unread?.length;
    for (const record of due ? store.list() : []) {
        const found = await runsAgain({ store, config, round, change, same, record, heard, source });
        if (typeof found === "string") {
            left[found] = (left[found] ?? 0) + 1;

            if (found === "lines-not-read") {
                unread.push(record.id);
            }
        } else {
            const waited = found.length === 0 && !round.emptied?.includes(record.id);
            meetings.push({
                meeting: record.id,
                reason: waited ? UNREAD_REASON : reasonText(found),
                start: record.start,
            });
        }
    }

    const plan: VoicePlan = {
        meetings: meetings
            .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
            .map(({ meeting, reason }) => ({ meeting, reason })),
        changed: change.people.map(({ before, after }) => ({ before: before.size, after: after.size })),
        left,
        usable: change.after.library.samples.map(({ id, owner }) => ({ id, owner })),
        ...(unread.length > 0 ? { unread } : {}),
    };
    log.info(
        { meetings: plan.meetings.length, changed: plan.changed, left },
        "looked for meetings a changed voice reaches"
    );
    return plan;
}

/** The changed people who can speak in a meeting, and everybody the run compares its voices with. */
function whoChangedHere(
    record: MeetingRecord,
    options: {
        change: VoiceChange;
        same: SamePerson;
        emptied: boolean;
        unread: boolean;
        participants?: SourcePeople;
    }
): { here: ChangedVoice[]; listed: readonly string[] | undefined; guessed: readonly string[] } | LeftOut {
    const { change, same, emptied, unread } = options;
    const compared = comparedPeople(record, options.participants);
    if (compared === "nobody" && !emptied) {
        return "nobody-compared";
    }

    const listed = compared === "everybody" ? undefined : compared === "nobody" ? [] : compared;
    const guessed = guessedPeople(record);
    const named = [...(listed ?? []), ...guessed];
    const here = change.people.filter(({ owner }) => !listed || named.some((name) => same({ name }, owner)));
    return here.length === 0 && !emptied && !unread ? "nobody-changed-here" : { here, listed, guessed };
}

/** The changed people that a run would name in another way here, or why the meeting stays as it is. */
async function runsAgain(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    round: VoiceRound;
    change: VoiceChange;
    same: SamePerson;
    record: MeetingRecord;
    heard: (record: MeetingRecord) => Promise<KeptVoices[]>;
    source: (record: MeetingRecord) => Promise<SourceLines>;
}): Promise<ChangedVoice[] | LeftOut> {
    const { store, config, round, change, same, record, heard, source } = options;

    if (resolveEngineRun({ record, config }).otherMeetings.value === "off") {
        return "off";
    }

    // The run after its own answers knew every sample already.
    const emptied = round.emptied?.includes(record.id) === true;
    // What changed for it is in the samples of an earlier look, so it runs once its lines read.
    const unread = round.unread?.includes(record.id) === true;
    if (!emptied && !changedAfter(round, record.id)) {
        return "answered-last";
    }

    // A copy exists to compare two ways of working on one recording, so its guesses are nobody's names.
    const root = rootOf(store, record);
    if (root !== record.id) {
        return "copy";
    }

    const recordings = await heard(record);
    if (recordings.length === 0) {
        return "voices-not-saved";
    }

    // The source of the lines can name more people than the record, and it says which lines nobody decided, so
    // no answer of "nothing to do" comes before it was read.
    let lines: OpenLine[] = [];
    let participants: SourcePeople | undefined;
    try {
        const read = await source(record);
        participants = read.participants;
        lines = openLines(record, read);
    } catch (error) {
        log.debug({ error, meeting: record.id }, "the lines of a meeting do not read, so no voice is looked at");
        if (!emptied) {
            return "lines-not-read";
        }
    }

    const ranged = record.items.some((item) => item.kind === "speaker-range");
    if (ranged && participants && lines.length === 0 && !emptied) {
        return "all-decided";
    }

    const found = whoChangedHere(record, { change, same, emptied, unread, participants });
    if (typeof found === "string") {
        return found;
    }

    const { here, listed, guessed } = found;
    const own = (sample: VoiceSample) => sample.meeting === record.id || sample.source.rootMeeting === root;
    const settled = answeredPeople(record);
    const answered = (name: string) => settled.some((one) => same({ name: one }, { name }));
    const voices = renamedVoices({ recordings, change, listed, owner: microphoneOwner(record), own });
    const hidden = here.filter(
        ({ owner, lostSound }) => lostSound && !answered(owner.name) && guessed.some((name) => same({ name }, owner))
    );
    const forced = emptied || unread;
    if (voices.length === 0 && hidden.length === 0 && !forced) {
        return "same-names";
    }

    const renamed = namesThatChange(voices, { recordings, lines, same, answered });
    if (renamed.length === 0 && hidden.length === 0 && !forced) {
        return "shown-already";
    }

    // A changed sample can also decide between two other people. Then everybody who changed here is the reason.
    const direct = here.filter((one) => hidden.includes(one) || renamed.some((name) => same({ name }, one.owner)));
    return direct.length > 0 ? direct : here;
}

function rootOf(store: MeetingStore, record: MeetingRecord): string | undefined {
    try {
        return voiceRootMeeting(store, record);
    } catch (error) {
        log.debug({ error, meeting: record.id }, "the origin of a copied record does not read; it does not run again");
        return undefined;
    }
}
