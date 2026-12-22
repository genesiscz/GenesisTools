import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { ownerKey, type VoiceSample, voicePrintSchema } from "@genesiscz/utils/meetings/voice-library";
import { journalVoices } from "../../voice-samples";
import { authorityAt } from "./authority";
import { CurrentLibrary } from "./CurrentLibrary";
import { learningMaterialDigest } from "./material";
import type { FrozenLearning } from "./profile-view";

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
            const rows = receipts.get(sample.id);
            const receipt = rows?.[0];
            if (
                rows?.length !== 1 ||
                receipt?.kind !== "learn" ||
                receipt.revision > view.library.revision ||
                sample.transferred ||
                receipt.project !== sample.project ||
                receipt.item !== sample.question ||
                ownerKey(sample.owner) !== ownerKey(receipt.owner) ||
                !isDeepStrictEqual(receipt.source, sample.source)
            ) {
                return "missing-receipt";
            }
            const claim = claimsByKey.get(claimKey(sample.meeting, receipt.item, receipt.token));
            if (claim?.disposition !== "confirmed" || (claim.origin !== "direct" && claim.origin !== "ratified")) {
                return claim?.disposition === "disputed" ? "disputed" : "inactive-authority";
            }
            const entry = entriesByKey.get(sha256Json([sample.meeting, receipt.token]));
            const print = voicePrintSchema.parse(sample);
            if (
                !entry ||
                entry.at !== sample.confirmedAt ||
                entry.action.kind !== sample.origin ||
                !journalVoices(entry, receipt.item, sample.project).some(
                    (row) =>
                        row.id === sample.id &&
                        row.model === input.model &&
                        ownerKey(row.owner ?? { name: row.person }) === ownerKey(sample.owner) &&
                        isDeepStrictEqual(row.after, print)
                )
            ) {
                return "unproven-source";
            }
            return undefined;
        };
    }
}
