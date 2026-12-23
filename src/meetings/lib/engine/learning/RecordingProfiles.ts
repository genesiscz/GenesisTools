import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import { sampleItemIn } from "@genesiscz/utils/meetings/join-items";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import {
    joinAliases,
    joinedAway,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    meetingRecordSchema,
    SOURCE_COPY_FOLDER,
    toJoinedSec,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import {
    meetingVoiceOwner,
    readVoiceLibrary,
    refused,
    type SampleId,
    type VoiceLibrarySnapshot,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { recordPeople } from "../../listen-answers";
import { VoicesApart } from "../../shared-voices/apart";
import { voicePlace } from "../../shared-voices/read";
import { copiedTranscript } from "../../sources";
import { standingAssignment } from "../../speaker-assign";
import { judgeSamples } from "./doubtful-samples";
import { admitsGuess, isPersonOrigin, type WholeVoiceTeachers } from "./guess-sources";
import { heardSamples } from "./heard-samples";
import { contradictingPerson, linesOfRange, samePerson, stretchLeavesLead } from "./heard-voice";
import { learningMaterialDigest, provesCut, stretchOf } from "./material";
import { type LearningProof, type LearningSupport, readLearningSnapshot, withWholeVoices } from "./profile-view";
import { samePersonOwner, seatSpellings } from "./voice-owners";
import { heardVoicesFile, NO_PROJECT, teachesAny, type WholeVoice, wholeVoicesOf } from "./whole-voices";

function safeId(id: string) {
    return /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(id);
}

/** Which whole voices of a project teach guesses, and its meetings guess from (`wholeVoiceTeachers`). */
export type TeachesWholeVoices = (project: string | undefined) => WholeVoiceTeachers;

const NOBODY_TEACHES: WholeVoiceTeachers = { answers: false, facts: false };

/** What a meeting of one project learns from the whole voices of a meeting of another: each side has to agree. */
function taughtBy(there: WholeVoiceTeachers, here: WholeVoiceTeachers): WholeVoiceTeachers {
    return {
        answers: here.answers && there.answers,
        facts: here.facts && there.facts,
        stranded: here.stranded === true && there.stranded === true,
    };
}

/** The whole voices of all meetings that a meeting of `project` may guess from. */
function wholeVoicesFor(
    store: MeetingStore,
    project: string | undefined,
    wholeVoices: TeachesWholeVoices
): WholeVoice[] {
    const here = wholeVoices(project);
    return teachesAny(here)
        ? store.list().flatMap((one) => wholeVoicesOf(store, one, taughtBy(wholeVoices(one.project), here)))
        : [];
}

/** Read only existing decisions and their local receipts. No old audio is opened or reprocessed.
 * The actual matcher receives only the frozen profile subset. */
export class RecordingProfiles {
    /**
     * The files that `read` rests on, so that a run whose guesses come from them can see that one changed. With
     * `wholeVoices` (as `read` takes it) these are also the voices and the answers of every meeting that teaches one.
     */
    static sources(store: MeetingStore, record: MeetingRecord, wholeVoices: TeachesWholeVoices = () => NOBODY_TEACHES) {
        const here = wholeVoices(record.project);
        const heard = teachesAny(here)
            ? store
                  .list()
                  .filter((one) => one.id !== record.id && teachesAny(taughtBy(wholeVoices(one.project), here)))
                  .map((one) => one.id)
                  .sort()
                  .flatMap((id) => [
                      store.path(id),
                      join(store.folder(id), "decisions.ndjson"),
                      heardVoicesFile(store, id),
                  ])
            : [];
        const ids = new Set(
            readVoiceLibrary()
                .library.samples.filter(
                    (sample) =>
                        sample.project === record.project &&
                        sample.meeting !== record.id &&
                        Date.parse(sample.confirmedAt) < Date.parse(record.start) &&
                        safeId(sample.meeting)
                )
                .map((sample) => sample.meeting)
        );
        const samples = [...ids]
            .sort()
            .flatMap((id) => [
                store.path(id),
                join(store.folder(id), "decisions.ndjson"),
                join(store.folder(id), SOURCE_COPY_FOLDER, "meeting.json"),
                join(store.folder(id), "voice-backfill.ndjson"),
            ]);
        return [...samples, ...heard];
    }

    /**
     * `guessFrom`: what the guess tier may learn besides answers (`meetings.voices.guessFrom`, `voiceGuessSource`).
     * `wholeVoices`: which whole voices of a project teach guesses, and its meetings guess from (`wholeVoiceTeachers`).
     * `taught`: those voices, from a caller that read them already.
     */
    static read(
        store: MeetingStore,
        record: MeetingRecord,
        policy: LearningSupport["policy"],
        guessFrom: VoiceGuessSource = "answers",
        wholeVoices: TeachesWholeVoices = () => NOBODY_TEACHES,
        taught?: readonly WholeVoice[]
    ) {
        const { project } = record;
        if (!project) {
            return;
        }
        const view = readVoiceLibrary();
        const owners = [
            ...new Set([
                ...recordPeople(record),
                ...roomSeatNames(record.seats),
                ...(record.seats?.remote ?? []).map((row) => row.name),
            ]),
        ].map((name) => meetingVoiceOwner(record, name));
        const proofs: LearningProof[] = [];
        const guessProofs: LearningProof[] = [];
        const checkedAt = new Date().toISOString();
        const proofOf = (sample: VoiceSample, model: string): LearningProof => ({
            id: sample.id,
            checkedAt,
            digest: learningMaterialDigest(sample, model),
            route: "verified",
            speech: "single",
            ...(refusals.get(sample.id) === "heard" ? { heard: true } : {}),
        });
        const { refusal, heard: wasHeard } = proofRefusal({ store, record, guessFrom });
        const refusals = new Map<SampleId, ProofRefusal>();
        /** The refusals that hold in both tiers. */
        const withheld = new Map<SampleId, ProofRefusal>();
        for (const sample of view.library.samples) {
            const why = refusal(sample);
            if (why) {
                refusals.set(sample.id, why);
            }

            if (why && !GUESS_ONLY.has(why)) {
                withheld.set(sample.id, why);
            }
        }

        // Only samples that may count judge another one: no sample of this recording, and none a person withdrew.
        const samePeople = samePersonOwner(view);
        const isOfOtherLine = (sample: VoiceSample) => refusals.get(sample.id) === "line-not-decided";
        let compared = view.library.samples.filter(
            (sample) =>
                (!withheld.has(sample.id) || isOfOtherLine(sample)) &&
                !refused(view.library, sample.source, sample.owner)
        );
        const judge = () => judgeSamples(compared, { same: samePeople, heard: wasHeard, otherLine: isOfOtherLine });
        let judged = judge();
        // The validator also refuses a sample that no person's decision stands behind any more. Such a sample must not
        // cost another one its place. The check reads journals, so it runs only when some sample is doubted.
        if ([...judged.values()].some(({ soundsLike }) => soundsLike)) {
            const { excluded } = readLearningSnapshot({
                store,
                project,
                meeting: record.id,
                model: view.library.model,
                owners: compared.map((sample) => sample.owner),
                policy,
                proofs: compared.map((sample) => proofOf(sample, view.library.model)),
                scope: "all",
                tier: "guess",
            });
            const unproven = new Set(excluded.filter(({ reason }) => NO_DECISION.has(reason)).map(({ id }) => id));
            if (unproven.size) {
                compared = compared.filter((sample) => !unproven.has(sample.id));
                judged = judge();
            }
        }

        for (const [id, { soundsLike, nearHeard, settled }] of judged) {
            if (soundsLike) {
                refusals.set(id, "sounds-like-another");
                withheld.set(id, "sounds-like-another");
            } else if (settled) {
                refusals.set(id, nearHeard ? "near-heard" : "heard");
                withheld.delete(id);
            }
        }

        const usable = compared.filter((sample) => !withheld.has(sample.id));
        const heard = (taught ?? wholeVoicesFor(store, project, wholeVoices)).filter(({ sample }) => !refusal(sample));
        const model = view.library.samples.length ? view.library.model : (heard[0]?.model ?? view.library.model);
        const voices = heard.flatMap((one) => (one.model === model ? [one.sample] : []));
        // The samples can doubt a whole voice. A whole voice never changes which samples count.
        const doubted = voices.length
            ? judgeSamples([...usable, ...voices], { same: samePeople, heard: wasHeard, otherLine: () => false })
            : undefined;
        for (const sample of voices) {
            if (doubted?.get(sample.id)?.soundsLike) {
                withheld.set(sample.id, "sounds-like-another");
            } else {
                guessProofs.push(proofOf(sample, model));
            }
        }

        // A whole voice and a stretch of the same voice are one sound, so the stretch steps back.
        const whole = voices.filter((sample) => !withheld.has(sample.id));
        for (const sample of usable) {
            const held =
                refusals.get(sample.id) === "stretch" &&
                whole.some(
                    (voice) =>
                        voice.sourceSha === sample.sourceSha &&
                        voice.seat === sample.seat &&
                        samePeople(voice.owner, sample.owner)
                );
            if (held) {
                refusals.set(sample.id, "in-whole-voice");
                withheld.set(sample.id, "in-whole-voice");
            }
        }

        for (const sample of view.library.samples) {
            if (withheld.has(sample.id)) {
                continue;
            }

            const why = refusals.get(sample.id);
            (why ? guessProofs : proofs).push(proofOf(sample, view.library.model));
        }
        // Revalidate the actor, active receipt, exact after-image, vetoes and model before any vector can be read.
        const selection = { store, project, meeting: record.id, model: view.library.model, owners, policy };
        const strict = readLearningSnapshot({ ...selection, proofs, refusals, scope: "project", tier: "strict" });
        // The second tier, for guesses only: the same checks with the guess-only refusals waived, in every project.
        const spellings = seatSpellings(withWholeVoices(view, { model, voices }), owners);
        const guess =
            guessProofs.length || spellings.length
                ? readLearningSnapshot({
                      ...selection,
                      proofs: [...proofs, ...guessProofs],
                      refusals: withheld,
                      model,
                      voices,
                      spellings,
                      scope: "all",
                      tier: "guess",
                  })
                : undefined;
        return {
            ...strict,
            guess: guess && {
                voiceLibrary: guess.voiceLibrary,
                eligible: guess.view.library.samples.length,
                exclusions: guess.exclusions,
            },
        };
    }

    /**
     * The guess tier with everybody in the library as a candidate, for a recording whose people nobody listed. The same
     * checks run, and the strict tier of this read is dropped: a sample found this way can never apply a name. The whole
     * voices of other meetings are candidates too, where the setting of this meeting's project, or the general one
     * without a project, says so.
     */
    static everybody(
        store: MeetingStore,
        record: MeetingRecord,
        policy: LearningSupport["policy"],
        guessFrom: VoiceGuessSource = "answers",
        wholeVoices: TeachesWholeVoices = () => NOBODY_TEACHES
    ) {
        const taught = wholeVoicesFor(store, record.project, wholeVoices);
        const names = new Set(
            [...readVoiceLibrary().library.samples, ...taught.map(({ sample }) => sample)].map(
                ({ owner }) => owner.name
            )
        );
        const listed: MeetingRecord = {
            ...record,
            // Every sample is one of another project, so none reaches the strict tier.
            project: NO_PROJECT,
            participants: [...record.participants, ...[...names].map((name) => ({ name, from: [] }))],
        };
        return this.read(store, listed, policy, guessFrom, wholeVoices, taught)?.guess;
    }

    /**
     * The library with only the samples that may support a guess somewhere, for a question about the library and not
     * about one recording. A recording of these samples still leaves its own ones out. Whole voices are not in it.
     */
    static usable(store: MeetingStore, guessFrom: VoiceGuessSource = "answers"): VoiceLibrarySnapshot {
        const now = new Date().toISOString();
        const nobody = meetingRecordSchema.parse({
            id: "no-project",
            title: "",
            start: now,
            createdAt: now,
            createdBy: "new",
        });
        const view = RecordingProfiles.everybody(store, nobody, "verified", guessFrom)?.voiceLibrary();
        if (view) {
            return view;
        }

        const empty = readVoiceLibrary();
        return { ...empty, library: { ...empty.library, samples: [] } };
    }
}

/** Why the library offers a sample no proof for this meeting. The date and the project are checked last, so a
 * sample refused only for them says so. */
export type ProofRefusal =
    | "same-recording"
    | "source-meeting-missing"
    | "item-not-confirmed"
    /** The item predates the clean-window key (2026-12-17): nothing measured the window when it was confirmed. */
    | "clean-window-absent"
    /** A correction of the transcript contradicted the window, or the window held more than the line's voice. */
    | "clean-window-false"
    | "clean-window-other"
    /** The answer was about other lines: it taught every line between its first and its last one until 2026-12-22. */
    | "line-not-decided"
    /** The sample is a part of its line, because the line is not one clean voice from end to end. */
    | "stretch"
    /** The person's whole voice on that side of the recording counts already, and it holds the sound of the stretch. */
    | "in-whole-voice"
    /** The ear-named lines or most answers about the sample's voice name another person. */
    | "contradicted"
    /** The sample's voice is nearer to another person's samples than to its own person's (`judgeSamples`). */
    | "sounds-like-another"
    /** A person said that the sample's voice is not the one of a voice in this meeting (`VoicesApart`). */
    | "told-apart"
    /** From the old store: no learn receipt, but its item is confirmed now and names the sample's person. */
    | "migrated"
    /** A correction gave the sample another owner than its item names. */
    | "moved"
    /** A join moved the sample's item: into the record that absorbed its recording, or to another item number. */
    | "joined-away"
    | "later"
    | "other-project"
    | "later-and-other-project"
    /** A person enrolled the voice by hand (`voices add --confirmed`), and the owner admits enrolments as guesses. */
    | "hand-enrolled"
    /** A person named the line by ear (a line assignment), and the owner admits assignments as guesses. */
    | "ear-named"
    /** A check doubts the sample, and a person who played it named its owner (`heardSamples`). */
    | "heard"
    /** A check doubts the sample, and it is nearest to the samples of its own person that somebody heard. */
    | "near-heard";

/**
 * A human-confirmed sample refused only for these may support a guess (never an applied name, never learning): it
 * was confirmed after the scored meeting started, it belongs to another project, its item was confirmed before the
 * clean-window key existed, it is only a stretch of its line, or its proof changed form (migrated, moved, joined away). A sample of the scored
 * recording, an unconfirmed or contradicted item, a sample that sounds like another person, and a sample the strict
 * validator refuses (mixed, disputed, unproven, without its receipt) stay out.
 */
const GUESS_ONLY: ReadonlySet<ProofRefusal> = new Set([
    "later",
    "other-project",
    "later-and-other-project",
    "clean-window-absent",
    "stretch",
    "migrated",
    "moved",
    "joined-away",
    "hand-enrolled",
    "ear-named",
    "heard",
    "near-heard",
]);

/**
 * Doubts about whose voice a sample holds. A person who played the sample settles them, also when the question that it
 * came from is open again.
 */
const DOUBTS: ReadonlySet<ProofRefusal> = new Set([
    "item-not-confirmed",
    "clean-window-false",
    "clean-window-other",
    "line-not-decided",
    "contradicted",
]);

/** The validator's reasons that say no person's decision stands behind a sample now (`VerifiedLibrary`). */
const NO_DECISION: ReadonlySet<string> = new Set([
    "inactive-authority",
    "disputed",
    "missing-receipt",
    "unproven-source",
    "assignment-changed",
]);

/** The refusal of a sample a person saved without an answered question, when the owner admits its origin. */
const PERSON_REFUSAL = { enrol: "hand-enrolled", assign: "ear-named" } as const satisfies Record<
    Parameters<typeof admitsGuess>[1],
    ProofRefusal
>;

/** The record that a sample came from, with what its checks read. */
interface SampleRecord {
    record: MeetingRecord;
    items: ReadonlyMap<string, MeetingItem>;
    /** The transcript on its own labels. Undefined when the record keeps no copy of its source. */
    transcript(): TranscriptLines | undefined;
}

function sampleRecord(store: MeetingStore, record: MeetingRecord): SampleRecord {
    let read: { lines?: TranscriptLines } | undefined;
    return {
        record,
        items: new Map(record.items.map((item) => [item.id, item])),
        transcript: () => {
            if (!read) {
                const entries = copiedTranscript(record, store);
                read = entries ? { lines: new TranscriptLines(entries) } : {};
            }

            return read.lines;
        },
    };
}

/**
 * Whether a question's answer decided the line at `atSec`. A question without targets decides its stretch. The seconds
 * of a range also hold lines of other labels, so the transcript says which lines are its own.
 */
function decidesAt({ items, transcript }: SampleRecord, target: MeetingItem, atSec: number): boolean {
    if (target.kind !== "question") {
        return true;
    }

    const ranges = target.decides.flatMap((id) => {
        const item = items.get(id);
        return item?.kind === "speaker-range" ? [item] : [];
    });
    if (!ranges.length) {
        return true;
    }

    const inside = ranges.some(
        ({ fromSec, toSec }) => atSec >= fromSec - LINE_AT_TOLERANCE_SEC && atSec <= toSec + LINE_AT_TOLERANCE_SEC
    );
    const lines = inside ? transcript() : undefined;
    if (!lines) {
        return inside;
    }

    const at = lines.at(atSec);
    const own = at.kind === "found" ? [at.index] : at.kind === "ambiguous" ? at.indexes : [];
    const decided = new Set(ranges.flatMap((range) => linesOfRange(range, lines)));
    // A source that times its lines anew leaves no line at the second: then the seconds alone answer.
    return !own.length || !decided.size || own.some((index) => decided.has(index));
}

/** A sample without its voice: where it was cut from and which decision taught it. */
type SampleSource = Omit<VoiceSample, "embedding">;

/**
 * Whether a sample holds a line that its answer did not decide. A proof names its line, so it needs no check. A move to
 * another person is no proof: a new name for a person moves every sample, and nobody hears them.
 */
function ofAnotherLine(
    source: SampleRecord,
    { sample, target }: { sample: SampleSource; target: MeetingItem }
): boolean {
    const offsetMs = joinAliases(source.record).get(sample.meeting) ?? 0;
    return !provenBy(target, sample) && !decidesAt(source, target, toJoinedSec(sample.fromSec, offsetMs));
}

/** Whether a sample of a record is one of a line that its answer did not decide (`line-not-decided`). */
export function otherLineCheck(store: MeetingStore): (record: MeetingRecord, sample: SampleSource) => boolean {
    const sources = new Map<string, SampleRecord>();
    return (record, sample) => {
        const source = sources.get(record.id) ?? sampleRecord(store, record);
        sources.set(record.id, source);
        const address = sample.question ? sampleItemIn(record, sample, sample.question) : undefined;
        const target = address && source.items.get(address.item);
        return target?.status === "confirmed" && ofAnotherLine(source, { sample, target });
    };
}

/**
 * Whether a person said that several voices speak on the line that this sample holds from end to end. A part of the
 * line was cut where one voice speaks alone, so the statement about the line says nothing against it.
 */
function ofSeveralVoices(
    { record, items }: { record: MeetingRecord; items: ReadonlyMap<string, MeetingItem> },
    { sample, target }: { sample: SampleSource; target: MeetingItem }
): boolean {
    if (stretchOf(target)) {
        return false;
    }

    const atSec = toJoinedSec(sample.fromSec, joinAliases(record).get(sample.meeting) ?? 0);
    const ranges = target.kind === "question" ? target.decides.flatMap((id) => items.get(id) ?? []) : [target];
    const labels = new Set(ranges.flatMap((item) => (item.kind === "speaker-range" ? [item.label] : [])));
    return [...labels].some(
        (label) => standingAssignment(record.speakers.assignments, { label, atSec })?.several === true
    );
}

/** Whether a sample of this record counts nowhere because a person heard several voices on its line. */
export function answerLineHasSeveralVoices(record: MeetingRecord, sample: SampleSource): boolean {
    const items = new Map(record.items.map((item) => [item.id, item]));
    const address = sample.question ? sampleItemIn(record, sample, sample.question) : undefined;
    const target = address && items.get(address.item);
    return target !== undefined && ofSeveralVoices({ record, items }, { sample, target });
}

function provenBy(target: MeetingItem, sample: SampleSource): boolean {
    const { lineKey } = sample.source;
    return ([0, 1] as const).some((channel) => provesCut(target, { cut: sample, lineKey, channel }));
}

function confirmedName(item: MeetingItem): string | undefined {
    return item.kind === "question" ? item.answer : item.kind === "speaker-range" ? item.speaker : undefined;
}

/** The voice that a sample was cut from. A whole voice names it, and another sample lies on one of its lines. */
function voiceOfSample({ record, items }: SampleRecord, sample: VoiceSample) {
    const atSec = toJoinedSec(sample.fromSec, joinAliases(record).get(sample.meeting) ?? 0);
    const group =
        sample.origin === "voice"
            ? SafeJSON.parse(sample.source.lineKey, { strict: true })[1]
            : [...items.values()].find(
                  (item) =>
                      item.kind === "speaker-range" &&
                      item.evidence?.seat === sample.seat &&
                      typeof item.evidence.voiceGroup === "string" &&
                      item.fromSec <= atSec &&
                      atSec < (typeof item.evidence.endSec === "number" ? item.evidence.endSec : item.toSec)
              )?.evidence?.voiceGroup;
    return typeof group === "string" ? voicePlace(record, group) : undefined;
}

/** The strict proof of a library sample for one meeting: the human confirmed its line in a clean window of an
 * earlier meeting of the same project. A second copy of this recording is never its own reference. */
function proofRefusal(options: { store: MeetingStore; record: MeetingRecord; guessFrom: VoiceGuessSource }): {
    refusal(sample: VoiceSample): ProofRefusal | undefined;
    heard(sample: VoiceSample): boolean;
} {
    const { store, record, guessFrom } = options;
    const start = Date.parse(record.start);
    const root = voiceRootMeeting(store, record);
    const sources = new Set(
        Object.values(record.audio?.sources ?? {}).flatMap((source) => [
            source.sha256,
            ...(source.pieces ?? []).map((piece) => piece.sha256),
        ])
    );
    interface Prior {
        source?: SampleRecord;
        root?: string;
        heard?: ReturnType<typeof heardSamples>;
    }
    const priors = new Map<string, Prior>();
    let listed: MeetingRecord[] | undefined;
    const prior = (id: string) => {
        let row = priors.get(id);
        if (!row) {
            const own = safeId(id) ? store.read(id) : undefined;
            const found =
                own ?? (safeId(id) ? joinedAway(store, id, () => (listed ??= store.list()))?.record : undefined);
            row = {};

            if (found && (!own || found.id === id)) {
                try {
                    row = {
                        source: sampleRecord(store, found),
                        root: voiceRootMeeting(store, found),
                    };
                } catch (error) {
                    // An old record with a broken copy history cannot prove it is another recording.
                    logger.warn(
                        { error, meeting: found.id },
                        "prior voice profile excluded: lineage cannot be resolved"
                    );
                }
            }

            priors.set(id, row);
        }

        return row;
    };
    const { merges } = new PeopleBook({ storage: store.storage }).read();
    const same = samePerson(merges);
    const toldApart = new VoicesApart(store.root).from(record.id);
    const heard = (sample: VoiceSample) => {
        const row = prior(sample.meeting);
        row.heard ??= row.source ? heardSamples(store, row.source.record.id) : new Map();
        const person = row.heard.get(sample.id);
        return person !== undefined && same(person, sample.owner.name);
    };
    const check = (sample: VoiceSample): ProofRefusal | undefined => {
        if (sample.meeting === record.id || sample.source.rootMeeting === root || sources.has(sample.sourceSha)) {
            return "same-recording";
        }

        const { source, root: sourceRoot } = prior(sample.meeting);
        if (!source) {
            return "source-meeting-missing";
        }

        if (sourceRoot === root) {
            return "same-recording";
        }

        const voice = toldApart && voiceOfSample(source, sample);
        if (voice && toldApart?.(voice)) {
            return "told-apart";
        }

        // The record's answers were read when the voice was, and only the guess tier reads it.
        if (sample.origin === "voice") {
            return undefined;
        }

        // A hand enrolment or a line named by ear confirms no item, so it never proves a sample for the strict tier.
        // Where the owner admits its origin it supports guesses, and the guess tier's validator checks it.
        if (isPersonOrigin(sample.origin)) {
            return admitsGuess(guessFrom, sample.origin) ? PERSON_REFUSAL[sample.origin] : "item-not-confirmed";
        }

        const address = sample.question ? sampleItemIn(source.record, sample, sample.question) : undefined;
        const target = address && source.items.get(address.item);
        if (target?.status !== "confirmed") {
            return "item-not-confirmed";
        }

        // Before the window's own checks: a sample older than the window key supports guesses, a contradicted one nothing.
        // A correction speaks for the owner it gave the sample, not for the person the item names.
        const answer = sample.transferred ? { person: sample.owner.name, act: `move:${sample.id}` } : undefined;
        if (contradictingPerson({ items: source.record.items, item: target.id, answer, merges })) {
            return "contradicted";
        }

        const migrated = sample.origin === "legacy" && !sample.transferred;
        // No receipt says which decision gave a migrated sample, so its item must still name the same person.
        if (migrated && !same(confirmedName(target) ?? "", sample.owner.name)) {
            return "contradicted";
        }

        const clean = target.evidence?.cleanWindow;
        const proven = provenBy(target, sample);
        if ((!proven && clean !== undefined) || stretchLeavesLead(source.record.items, target.id)) {
            return clean === false ? "clean-window-false" : "clean-window-other";
        }

        if (ofSeveralVoices(source, { sample, target })) {
            return "clean-window-false";
        }

        if (ofAnotherLine(source, { sample, target })) {
            return "line-not-decided";
        }

        if (sample.transferred || migrated || address?.moved) {
            return sample.transferred ? "moved" : migrated ? "migrated" : "joined-away";
        }

        if (!proven) {
            return "clean-window-absent";
        }

        if (stretchOf(target)) {
            return "stretch";
        }

        const later = !(Date.parse(sample.confirmedAt) < start) || !(Date.parse(source.record.start) < start);
        const other = sample.project !== record.project || source.record.project !== record.project;
        if (later && other) {
            return "later-and-other-project";
        }

        return other ? "other-project" : later ? "later" : undefined;
    };
    return {
        heard,
        refusal: (sample) => {
            const why = check(sample);
            // The owner's setting says whether a sample without a question may count, and a hearing does not change it.
            const asked = !isPersonOrigin(sample.origin);
            return why && asked && DOUBTS.has(why) && heard(sample) ? "heard" : why;
        },
    };
}
