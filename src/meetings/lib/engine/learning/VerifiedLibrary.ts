import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { sampleItemIn } from "@genesiscz/utils/meetings/join-items";
import { isPersonActor } from "@genesiscz/utils/meetings/record";
import { type Origin, ownerKey, type VoiceSample, voicePrintSchema } from "@genesiscz/utils/meetings/voice-library";
import type { JournalEntry } from "../../decision-actions";
import { overriddenSince } from "../../speaker-assign";
import { journalVoices } from "../../voice-samples";
import { authorityAt, type DecisionClaim } from "./authority";
import { CurrentLibrary } from "./CurrentLibrary";
import { isPersonOrigin } from "./guess-sources";
import { learningMaterialDigest } from "./material";
import type { FrozenLearning } from "./profile-view";

type LearnReceipt = Extract<FrozenLearning["view"]["library"]["receipts"][number], { kind: "learn" }>;

export class VerifiedLibrary extends CurrentLibrary {
    readonly needsJournal = true;
    readonly needsArchive = true;
    validator(input: FrozenLearning) {
        const { view, asOf, journals } = input;
        const proofs = Map.groupBy(input.proofs, (row) => row.id);
        const claims = authorityAt({
            journal: journals,
            asOf,
            ratifications: input.ratifications,
            liveItems: input.liveItems,
        });
        const claimKey = (meeting: string, item: string, token: string) => sha256Json([meeting, item, token]);
        const claimsByKey = new Map<string, (typeof claims)[number]>();
        for (const row of claims) {
            const key = claimKey(row.meeting, row.item, row.token);
            if (!claimsByKey.has(key)) {
                claimsByKey.set(key, row);
            }
        }
        const entriesByKey = new Map<string, (typeof journals)[number]>();
        for (const row of journals) {
            const key = sha256Json([row.meeting, row.token]);
            if (!entriesByKey.has(key)) {
                entriesByKey.set(key, row);
            }
        }
        const receipts = Map.groupBy(
            view.library.receipts.filter((r) => r.kind === "learn" && r.active !== false),
            (r) => (r.kind === "learn" ? r.id : "")
        );
        const learnReceipt = (sample: VoiceSample): LearnReceipt | undefined => {
            const rows = receipts.get(sample.id);
            const receipt = rows?.[0];
            return rows?.length === 1 &&
                receipt?.kind === "learn" &&
                receipt.revision <= view.library.revision &&
                !sample.transferred &&
                receipt.project === sample.project &&
                receipt.item === sample.question &&
                ownerKey(sample.owner) === ownerKey(receipt.owner) &&
                isDeepStrictEqual(receipt.source, sample.source)
                ? receipt
                : undefined;
        };
        // The entry wrote this very print for this sample, under the receipt's item.
        const journaled = (entry: JournalEntry, sample: VoiceSample, item: string) => {
            const print = voicePrintSchema.parse(sample);
            return journalVoices(entry, item, sample.project).some(
                (row) =>
                    row.id === sample.id &&
                    row.model === input.model &&
                    ownerKey(row.owner ?? { name: row.person }) === ownerKey(sample.owner) &&
                    isDeepStrictEqual(row.after, print)
            );
        };
        /** The meeting whose journal holds the sample's decision now, and the decided item there. */
        const homeOf = (sample: VoiceSample, item = sample.question ?? "") => {
            const record = input.joinedInto?.get(sample.meeting);
            return record
                ? { meeting: record.id, ...sampleItemIn(record, sample, item) }
                : { meeting: sample.meeting, item, moved: false };
        };
        const entryOf = (sample: VoiceSample, receipt: LearnReceipt) =>
            entriesByKey.get(sha256Json([homeOf(sample).meeting, receipt.token]));
        /** Why a claim gives no human authority. */
        const unauthorized = (claim: DecisionClaim | undefined) => {
            if (claim?.disposition === "confirmed" && (claim.origin === "direct" || claim.origin === "ratified")) {
                return undefined;
            }

            return claim?.disposition === "disputed" ? "disputed" : "inactive-authority";
        };

        /** A person's answer or confirm: a confirmed authority claim and the journal entry with the sample's print. */
        const decided = (sample: VoiceSample) => {
            const receipt = learnReceipt(sample);
            if (!receipt) {
                return "missing-receipt";
            }

            const home = homeOf(sample, receipt.item);
            const claim = claimsByKey.get(claimKey(home.meeting, home.item, receipt.token));
            const why = unauthorized(claim);
            if (why) {
                return why;
            }

            // A join moves the decision into the joined journal and leaves the print under the old meeting and item
            // id, so there the receipt alone ties the two (guess tier only: `joined-away`).
            const entry = entryOf(sample, receipt);
            if (
                !entry ||
                entry.at !== sample.confirmedAt ||
                entry.action.kind !== sample.origin ||
                (!home.moved && !journaled(entry, sample, receipt.item))
            ) {
                return "unproven-source";
            }

            return undefined;
        };
        /**
         * A sample whose first proof is gone: the old store kept no receipt, and a correction took the sample from the
         * decision that made it. The item must still be a person's confirmed decision, and a moved sample must stand
         * under its owner in the newest correction about it.
         */
        const stands = (sample: VoiceSample) => {
            if (sample.transferred) {
                const correction = view.library.receipts.findLast(
                    (row) => row.kind === "correct" && [...row.before, ...row.after].some((one) => one.id === sample.id)
                );
                const after =
                    correction?.kind === "correct" ? correction.after.find((one) => one.id === sample.id) : undefined;
                if (
                    !after ||
                    ownerKey(after.owner) !== ownerKey(sample.owner) ||
                    !isDeepStrictEqual(after.source, sample.source)
                ) {
                    return "missing-receipt";
                }
            }

            const home = homeOf(sample);
            return unauthorized(claims.find((row) => row.meeting === home.meeting && row.item === home.item));
        };
        /** A line a person named by ear: a person's assign entry whose assignment still stands as it gave it. */
        const assigned = (sample: VoiceSample) => {
            const receipt = learnReceipt(sample);
            if (!receipt) {
                return "missing-receipt";
            }

            const entry = entryOf(sample, receipt);
            if (
                !entry ||
                entry.copiedFrom ||
                entry.action.kind !== "assign" ||
                !isPersonActor(entry.actor.kind) ||
                entry.at !== sample.confirmedAt
            ) {
                return "unproven-source";
            }

            // An unassign, a new person for the line, or a later assignment over it retires the sample.
            const home = homeOf(sample, receipt.item);
            const after = entry.assignments?.find((row) => row.id === home.item)?.after;
            const now = input.liveAssignments?.get(home.meeting) ?? [];
            if (!after || !now.some((row) => isDeepStrictEqual(row, after)) || overriddenSince(now, after)) {
                return "assignment-changed";
            }

            // As for an answer: after a join the receipt alone ties the print to the moved entry.
            return home.moved || journaled(entry, sample, receipt.item) ? undefined : "unproven-source";
        };
        const guessTier = input.tier === "guess";
        const byOrigin: Record<Origin, (sample: VoiceSample) => string | undefined> = {
            answer: decided,
            confirm: decided,
            legacy: decided,
            // `voices add` saves an enrolment only for a person, or after a person confirmed it (`confirmVoiceSample`).
            enrol: (sample) => (sample.acquiredBy === "manual" ? undefined : "unproven-source"),
            assign: assigned,
            // Worked out from the record and its journal while it is read (`wholeVoicesOf`).
            voice: () => (guessTier ? undefined : "guess-only"),
        };
        return (sample: VoiceSample) => {
            const evidence = proofs.get(sample.id);
            const proof = evidence?.[0];
            if (
                !proof ||
                evidence?.length !== 1 ||
                proof.digest !== learningMaterialDigest(sample, input.model) ||
                !(Date.parse(proof.checkedAt) <= Date.parse(asOf))
            ) {
                return "missing-proof";
            }
            if (proof.route !== "verified" || proof.speech !== "single") {
                return proof.speech === "mixed" ? "mixed" : "unverified-audio";
            }
            if (guessTier && proof.heard) {
                return undefined;
            }

            // A sample a person saved without an answered question supports a guess and nothing else.
            if (isPersonOrigin(sample.origin) && !guessTier) {
                return "guess-only";
            }

            if (guessTier && !isPersonOrigin(sample.origin) && (sample.transferred || sample.origin === "legacy")) {
                return stands(sample);
            }

            return byOrigin[sample.origin](sample);
        };
    }
}
