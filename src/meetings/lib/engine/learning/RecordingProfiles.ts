import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingRecord, type MeetingStore, voiceRootMeeting } from "@genesiscz/utils/meetings/record";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import { meetingVoiceOwner, readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { recordPeople } from "../../listen-answers";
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

    static read(store: MeetingStore, record: MeetingRecord, policy: LearningSupport["policy"]) {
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
        const checkedAt = new Date().toISOString();
        const start = Date.parse(record.start);
        const root = voiceRootMeeting(store, record);
        const sources = new Set(
            Object.values(record.audio?.sources ?? {}).flatMap((source) => [
                source.sha256,
                ...(source.pieces ?? []).map((piece) => piece.sha256),
            ])
        );
        // Fail closed on missing decisions or projects. A second copy of this recording cannot be its own reference.
        const earlier = view.library.samples.filter(
            (sample) =>
                sample.project === project &&
                sample.meeting !== record.id &&
                sample.source.rootMeeting !== root &&
                !sources.has(sample.sourceSha) &&
                Date.parse(sample.confirmedAt) < start
        );
        for (const [id, samples] of Map.groupBy(earlier, (sample) => sample.meeting)) {
            if (!safeId(id)) {
                continue;
            }
            const prior = store.read(id);
            if (!prior || prior.id !== id || prior.project !== project || !(Date.parse(prior.start) < start)) {
                continue;
            }

            try {
                if (voiceRootMeeting(store, prior) === root) {
                    continue;
                }
            } catch (error) {
                // An old record with a broken copy history cannot prove it is another recording.
                logger.warn({ error, meeting: prior.id }, "prior voice profile excluded: lineage cannot be resolved");
                continue;
            }
            const items = new Map(prior.items.map((item) => [item.id, item]));
            for (const sample of samples) {
                const target = sample.question ? items.get(sample.question) : undefined;
                if (
                    target?.status !== "confirmed" ||
                    !([0, 1] as const).some(
                        (channel) => target.evidence?.cleanWindow === windowKey(sample, sample.source.lineKey, channel)
                    )
                ) {
                    continue;
                }
                proofs.push({
                    id: sample.id,
                    checkedAt,
                    digest: learningMaterialDigest(sample, view.library.model),
                    route: "verified",
                    speech: "single",
                });
            }
        }
        // Revalidate the actor, active receipt, exact after-image, vetoes and model before any vector can be read.
        return readLearningSnapshot({
            store,
            project,
            meeting: record.id,
            model: view.library.model,
            owners,
            policy,
            proofs,
            scope: "project",
        });
    }
}
