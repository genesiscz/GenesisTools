import { isDeepStrictEqual } from "node:util";
import { isPersonActor } from "@genesiscz/utils/meetings/record";
import { type Origin, ownerKey, type VoiceSample, voicePrintSchema } from "@genesiscz/utils/meetings/voice-library";
import type { JournalEntry } from "../../decision-actions";
import { overriddenSince } from "../../speaker-assign";
import { journalVoices } from "../../voice-samples";
import { authorityAt } from "./authority";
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
        const entryOf = (sample: VoiceSample, receipt: LearnReceipt) =>
            journals.find((row) => row.meeting === sample.meeting && row.token === receipt.token);

        /** A person's answer or confirm: a confirmed authority claim and the journal entry with the sample's print. */
        const decided = (sample: VoiceSample) => {
            const receipt = learnReceipt(sample);
            if (!receipt) {
                return "missing-receipt";
            }

            const claim = claims.find(
                (row) => row.meeting === sample.meeting && row.item === receipt.item && row.token === receipt.token
            );
            if (claim?.disposition !== "confirmed" || (claim.origin !== "direct" && claim.origin !== "ratified")) {
                return claim?.disposition === "disputed" ? "disputed" : "inactive-authority";
            }

            const entry = entryOf(sample, receipt);
            if (
                !entry ||
                entry.at !== sample.confirmedAt ||
                entry.action.kind !== sample.origin ||
                !journaled(entry, sample, receipt.item)
            ) {
                return "unproven-source";
            }

            return undefined;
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
            const after = entry.assignments?.find((row) => row.id === receipt.item)?.after;
            const now = input.liveAssignments?.get(sample.meeting) ?? [];
            if (!after || !now.some((row) => isDeepStrictEqual(row, after)) || overriddenSince(now, after)) {
                return "assignment-changed";
            }

            return journaled(entry, sample, receipt.item) ? undefined : "unproven-source";
        };
        const byOrigin: Record<Origin, (sample: VoiceSample) => string | undefined> = {
            answer: decided,
            confirm: decided,
            legacy: decided,
            // `voices add` saves an enrolment only for a person, or after a person confirmed it (`confirmVoiceSample`).
            enrol: (sample) => (sample.acquiredBy === "manual" ? undefined : "unproven-source"),
            assign: assigned,
        };
        const guessTier = input.tier === "guess";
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
            // A sample a person saved without an answered question supports a guess and nothing else.
            if (isPersonOrigin(sample.origin) && !guessTier) {
                return "guess-only";
            }

            return byOrigin[sample.origin](sample);
        };
    }
}
