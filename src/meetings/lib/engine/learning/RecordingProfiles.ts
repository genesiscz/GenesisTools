import { join } from "node:path";
import type { VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import {
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import {
    meetingVoiceOwner,
    readVoiceLibrary,
    type SampleId,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { recordPeople } from "../../listen-answers";
import { admitsGuess, isPersonOrigin } from "./guess-sources";
import { contradictingPerson } from "./heard-voice";
import { learningMaterialDigest, windowKey } from "./material";
import { type LearningProof, type LearningSupport, readLearningSnapshot } from "./profile-view";

function safeId(id: string) {
    return /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(id);
}

/** Read only existing decisions and their local receipts. No old audio is opened or reprocessed.
 * The actual matcher receives only the frozen profile subset. */
export class RecordingProfiles {
    static sources(store: MeetingStore, record: MeetingRecord) {
        if (!record.project) {
            return [];
        }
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
        return [...ids]
            .sort()
            .flatMap((id) => [
                store.path(id),
                join(store.folder(id), "decisions.ndjson"),
                join(store.folder(id), "voice-backfill.ndjson"),
            ]);
    }

    /** `guessFrom`: what the guess tier may learn besides answers (`meetings.voices.guessFrom`, `voiceGuessSource`). */
    static read(
        store: MeetingStore,
        record: MeetingRecord,
        policy: LearningSupport["policy"],
        guessFrom: VoiceGuessSource = "answers"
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
        const refusal = proofRefusal({ store, record, guessFrom });
        const refusals = new Map<SampleId, ProofRefusal>();
        for (const sample of view.library.samples) {
            const why = refusal(sample);
            if (why) {
                refusals.set(sample.id, why);
            }

            if (why && !GUESS_ONLY.has(why)) {
                continue;
            }

            (why ? guessProofs : proofs).push({
                id: sample.id,
                checkedAt,
                digest: learningMaterialDigest(sample, view.library.model),
                route: "verified",
                speech: "single",
            });
        }
        // Revalidate the actor, active receipt, exact after-image, vetoes and model before any vector can be read.
        const selection = { store, project, meeting: record.id, model: view.library.model, owners, policy };
        const strict = readLearningSnapshot({ ...selection, proofs, refusals, scope: "project", tier: "strict" });
        // The second tier, for guesses only: the same checks with the guess-only refusals waived, in every project.
        const guess = guessProofs.length
            ? readLearningSnapshot({ ...selection, proofs: [...proofs, ...guessProofs], scope: "all", tier: "guess" })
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
    /** The ear-named lines or most answers about the sample's voice name another person. */
    | "contradicted"
    | "later"
    | "other-project"
    | "later-and-other-project"
    /** A person enrolled the voice by hand (`voices add --confirmed`), and the owner admits enrolments as guesses. */
    | "hand-enrolled"
    /** A person named the line by ear (a line assignment), and the owner admits assignments as guesses. */
    | "ear-named";

/**
 * A human-confirmed sample refused only for these may support a guess (never an applied name, never learning): it
 * was confirmed after the scored meeting started, it belongs to another project, or its item was confirmed before the
 * clean-window key existed. A sample of the scored recording, an unconfirmed or contradicted item, and a sample the
 * strict validator refuses (mixed, disputed, unproven, without its receipt) stay out.
 */
const GUESS_ONLY: ReadonlySet<ProofRefusal> = new Set([
    "later",
    "other-project",
    "later-and-other-project",
    "clean-window-absent",
    "hand-enrolled",
    "ear-named",
]);

/** The refusal of a sample a person saved without an answered question, when the owner admits its origin. */
const PERSON_REFUSAL = { enrol: "hand-enrolled", assign: "ear-named" } as const satisfies Record<
    Parameters<typeof admitsGuess>[1],
    ProofRefusal
>;

/** The strict proof of a library sample for one meeting: the human confirmed its line in a clean window of an
 * earlier meeting of the same project. A second copy of this recording is never its own reference. */
function proofRefusal(options: {
    store: MeetingStore;
    record: MeetingRecord;
    guessFrom: VoiceGuessSource;
}): (sample: VoiceSample) => ProofRefusal | undefined {
    const { store, record, guessFrom } = options;
    const start = Date.parse(record.start);
    const root = voiceRootMeeting(store, record);
    const sources = new Set(
        Object.values(record.audio?.sources ?? {}).flatMap((source) => [
            source.sha256,
            ...(source.pieces ?? []).map((piece) => piece.sha256),
        ])
    );
    const priors = new Map<string, { record?: MeetingRecord; root?: string; items: Map<string, MeetingItem> }>();
    const prior = (id: string) => {
        let row = priors.get(id);
        if (!row) {
            const found = safeId(id) ? store.read(id) : undefined;
            row =
                found?.id === id
                    ? {
                          record: found,
                          root: voiceRootMeeting(store, found),
                          items: new Map(found.items.map((item) => [item.id, item])),
                      }
                    : { items: new Map() };
            priors.set(id, row);
        }

        return row;
    };
    const { merges } = new PeopleBook({ storage: store.storage }).read();
    return (sample) => {
        if (sample.meeting === record.id || sample.source.rootMeeting === root || sources.has(sample.sourceSha)) {
            return "same-recording";
        }

        const source = prior(sample.meeting);
        if (!source.record) {
            return "source-meeting-missing";
        }

        if (source.root === root) {
            return "same-recording";
        }

        // A hand enrolment or a line named by ear confirms no item, so it never proves a sample for the strict tier.
        // Where the owner admits its origin it supports guesses, and the guess tier's validator checks it.
        if (isPersonOrigin(sample.origin)) {
            return admitsGuess(guessFrom, sample.origin) ? PERSON_REFUSAL[sample.origin] : "item-not-confirmed";
        }

        const target = sample.question ? source.items.get(sample.question) : undefined;
        if (target?.status !== "confirmed") {
            return "item-not-confirmed";
        }

        // Before the window's own checks: a sample older than the window key supports guesses, a contradicted one nothing.
        if (contradictingPerson({ items: source.record.items, item: target.id, merges })) {
            return "contradicted";
        }

        const clean = target.evidence?.cleanWindow;
        if (!([0, 1] as const).some((channel) => clean === windowKey(sample, sample.source.lineKey, channel))) {
            return clean === undefined
                ? "clean-window-absent"
                : clean === false
                  ? "clean-window-false"
                  : "clean-window-other";
        }

        const later = !(Date.parse(sample.confirmedAt) < start) || !(Date.parse(source.record.start) < start);
        const other = sample.project !== record.project || source.record.project !== record.project;
        if (later && other) {
            return "later-and-other-project";
        }

        return other ? "other-project" : later ? "later" : undefined;
    };
}
